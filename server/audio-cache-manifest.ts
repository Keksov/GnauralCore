// GT6.1 (owner req. 13, GT-D11): a manifest for the audio output cache.
//
// The server caches gnaural->WAV renders (tmp/audio-render, incl. the single-loop variant) and
// audio conversions (tmp/audio-conversion). The cache key is a one-way sha1(path+size+mtime+kind+
// discriminator) — there is no reverse cache->source mapping. So on every cache write we record a
// manifest entry {cacheFile, sourcePath, kind, discriminator, bytes, createdAt}; the UI (GT6.2)
// then shows the total size, a per-source breakdown, and can delete by entry / by source / all.
// Files present in the cache dirs but absent from the manifest (older builds) are reported as
// "orphans" (unknown source).

import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"

export interface CacheManifestEntry {
  readonly cacheFile: string
  readonly sourcePath: string
  readonly kind: string
  readonly discriminator: string
  readonly bytes: number
  readonly createdAt: string
}

export interface CacheSummaryEntry {
  readonly cacheFile: string
  readonly kind: string
  readonly discriminator: string
  readonly bytes: number
  readonly createdAt: string | null
}

export interface CacheSummarySource {
  readonly sourcePath: string
  readonly sourceName: string
  readonly totalBytes: number
  readonly entries: CacheSummaryEntry[]
}

export interface CacheSummary {
  readonly totalBytes: number
  readonly sources: CacheSummarySource[]
  readonly orphanBytes: number
  readonly orphans: CacheSummaryEntry[]
}

const isInside = (aBase: string, aTarget: string): boolean => {
  const base = resolve(aBase)
  const target = resolve(aTarget)
  return target === base || target.startsWith(base + sep)
}

export class AudioCacheManifest {
  private readonly entries = new Map<string, CacheManifestEntry>() // key = resolved cacheFile
  private readonly ready: Promise<void>
  private writeChain: Promise<void> = Promise.resolve()

  public constructor(
    private readonly manifestPath: string,
    private readonly cacheDirs: readonly string[],
  ) {
    this.ready = this.load()
  }

  private async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.manifestPath, "utf8")) as unknown
      if (Array.isArray(parsed)) {
        for (const raw of parsed) {
          if (raw !== null && typeof raw === "object" && typeof (raw as { cacheFile?: unknown }).cacheFile === "string") {
            const e = raw as CacheManifestEntry
            const key = resolve(e.cacheFile)
            this.entries.set(key, { ...e, cacheFile: key })
          }
        }
      }
    } catch {
      // no manifest yet / unreadable -> start empty
    }
  }

  private async persist(): Promise<void> {
    this.writeChain = this.writeChain.then(
      async () => {
        try {
          await mkdir(dirname(this.manifestPath), { recursive: true })
          await writeFile(this.manifestPath, JSON.stringify([...this.entries.values()], null, 2))
        } catch {
          // storage failure -> keep the in-memory manifest; retried on the next write
        }
      },
      () => undefined,
    )
    await this.writeChain
  }

  /** Record (or refresh) a cache file's provenance. Call after the file is finalized; never throws. */
  public async record(cacheFile: string, sourcePath: string, kind: string, discriminator: string): Promise<void> {
    await this.ready
    const key = resolve(cacheFile)
    let bytes = 0
    try {
      bytes = (await stat(key)).size
    } catch {
      // file vanished between finalize and record — still record with 0 bytes; summary reconciles
    }
    this.entries.set(key, { cacheFile: key, sourcePath, kind, discriminator, bytes, createdAt: new Date().toISOString() })
    await this.persist()
  }

  /** Scan the cache dirs, join with the manifest, group by source; unknown files become orphans. */
  public async summary(): Promise<CacheSummary> {
    await this.ready
    // The map value ACCUMULATES totalBytes (summed in the loop below), so it needs a mutable copy of
    // the readonly CacheSummarySource DTO; a mutable object is assignable back to the readonly type on
    // return (see `sources` below).
    const bySource = new Map<string, { -readonly [K in keyof CacheSummarySource]: CacheSummarySource[K] }>()
    const orphans: CacheSummaryEntry[] = []
    let totalBytes = 0
    let orphanBytes = 0
    const seen = new Set<string>()

    for (const dir of this.cacheDirs) {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (name.startsWith(".")) continue // temp / in-progress files
        const full = resolve(join(dir, name))
        let fileStat
        try {
          fileStat = await stat(full)
        } catch {
          continue
        }
        if (!fileStat.isFile()) continue
        seen.add(full)
        totalBytes += fileStat.size
        const entry = this.entries.get(full)
        if (entry !== undefined) {
          const src = bySource.get(entry.sourcePath) ?? {
            sourcePath: entry.sourcePath,
            sourceName: basename(entry.sourcePath),
            totalBytes: 0,
            entries: [],
          }
          src.entries.push({ cacheFile: full, kind: entry.kind, discriminator: entry.discriminator, bytes: fileStat.size, createdAt: entry.createdAt })
          src.totalBytes += fileStat.size
          bySource.set(entry.sourcePath, src)
        } else {
          orphans.push({ cacheFile: full, kind: name.split(".").pop() ?? "", discriminator: "", bytes: fileStat.size, createdAt: null })
          orphanBytes += fileStat.size
        }
      }
    }

    // prune manifest entries whose file no longer exists on disk
    for (const key of [...this.entries.keys()]) if (!seen.has(key)) this.entries.delete(key)

    const sources = [...bySource.values()].sort((a, b) => b.totalBytes - a.totalBytes)
    return { totalBytes, sources, orphanBytes, orphans }
  }

  /** Resolve + confirm a cache file is inside one of the managed cache dirs (path-traversal guard). */
  private guard(cacheFile: string): string | null {
    const key = resolve(cacheFile)
    return this.cacheDirs.some((dir) => isInside(dir, key)) ? key : null
  }

  /** Delete one cache file (must be inside a cache dir). null — the path is outside the cache dirs. */
  public async deleteEntry(cacheFile: string): Promise<CacheDeleteResult | null> {
    await this.ready
    const key = this.guard(cacheFile)
    if (key === null) return null
    const result = new CacheDeleteTally()
    await this.removeFile(key, result)
    await this.persist()
    return result.done()
  }

  /** Delete every cache file whose manifest source == sourcePath. */
  public async deleteBySource(sourcePath: string): Promise<CacheDeleteResult> {
    await this.ready
    const targets = [...this.entries.values()].filter((e) => e.sourcePath === sourcePath)
    const result = new CacheDeleteTally()
    for (const e of targets) {
      const key = this.guard(e.cacheFile)
      if (key === null) continue
      await this.removeFile(key, result)
    }
    await this.persist()
    return result.done()
  }

  /** Delete all cache files in the managed dirs (except temp files and subfolders — the summary does
   *  not show those either). The manifest keeps only the entries of files that could not be deleted. */
  public async clearAll(): Promise<CacheDeleteResult> {
    await this.ready
    const result = new CacheDeleteTally()
    for (const dir of this.cacheDirs) {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (name.startsWith(".")) continue
        const full = resolve(join(dir, name))
        const isFile = await stat(full).then((s) => s.isFile(), () => false)
        if (!isFile) continue
        await this.removeFile(full, result)
      }
    }
    // Entries whose files are gone from disk (deleted above or earlier) are dropped; the entries of
    // files that are still there keep their source, so the summary keeps showing them where they were.
    const kept = new Set(result.failed.map((f) => f.cacheFile))
    for (const key of [...this.entries.keys()]) if (!kept.has(key)) this.entries.delete(key)
    await this.persist()
    return result.done()
  }

  /**
   * QF11 (F-0078): the delete is reported, not swallowed. `rm(…, { force: true })` hides only ENOENT
   * (already gone — that IS deleted); a file held by another program (EBUSY/EPERM on Windows — a player
   * or an editor opened it without delete sharing) stays on disk. Before QF11 the rejection was dropped
   * and the manifest entry deleted anyway: the route answered «deleted», and the still-present file moved
   * from its source to the orphans. Now the entry goes only with its file, and the failure carries the fs
   * code — the client names the reason from it (project-name-rules.ts, `fileSystemReason`).
   */
  private async removeFile(aKey: string, aTally: CacheDeleteTally): Promise<void> {
    try {
      await rm(aKey, { force: true })
    } catch (error) {
      const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : ""
      console.warn(`[audio-cache] not deleted (${code || "no code"}): ${aKey}`, error instanceof Error ? error.message : error)
      aTally.failed.push({ cacheFile: aKey, code })
      return
    }
    this.entries.delete(aKey)
    aTally.deleted += 1
  }
}

/** One cache file the delete could not remove, and why (the fs error code, "" when there was none). */
export interface CacheDeleteFailure {
  readonly cacheFile: string
  readonly code: string
}

/** QF11 (F-0078): what a cache delete actually did — the route returns it as is. */
export interface CacheDeleteResult {
  readonly deleted: number
  readonly failed: readonly CacheDeleteFailure[]
}

class CacheDeleteTally {
  public deleted = 0
  public readonly failed: CacheDeleteFailure[] = []

  public done(): CacheDeleteResult {
    return { deleted: this.deleted, failed: [...this.failed] }
  }
}

/**
 * wave-spectrum-cache WC3.1: bound a cache directory's size. When the directory's files exceed
 * aMaxBytes, delete the oldest (by mtime) until the total is within budget. Used for the worker's
 * spectrogram-overview tile cache, which grows one .tileblob at a time and is not provenance-tracked.
 * Skips dotfiles (in-progress temps), never throws (a missing dir / vanished file is a no-op).
 */
export async function pruneDirectoryToBudget(
  aDir: string,
  aMaxBytes: number,
): Promise<{ readonly removed: number; readonly freedBytes: number }> {
  let files: { path: string; size: number; mtimeMs: number }[]
  try {
    const names = await readdir(aDir)
    files = []
    for (const name of names) {
      if (name.startsWith(".")) continue
      const full = join(aDir, name)
      try {
        const info = await stat(full)
        if (info.isFile()) files.push({ path: full, size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        // vanished between readdir and stat — ignore
      }
    }
  } catch {
    return { removed: 0, freedBytes: 0 } // directory does not exist yet
  }

  let total = files.reduce((aSum, aFile) => aSum + aFile.size, 0)
  if (total <= aMaxBytes) {
    return { removed: 0, freedBytes: 0 }
  }

  files.sort((aLeft, aRight) => aLeft.mtimeMs - aRight.mtimeMs) // oldest first
  let removed = 0
  let freedBytes = 0
  for (const file of files) {
    if (total <= aMaxBytes) break
    try {
      await rm(file.path, { force: true })
      total -= file.size
      freedBytes += file.size
      removed += 1
    } catch {
      // could not remove (locked?) — skip and keep going
    }
  }
  return { removed, freedBytes }
}
