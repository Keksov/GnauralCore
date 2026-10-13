// FB1.2 (file-browser plan, FB-D1/FB-D3): the local-filesystem provider. All Windows-vs-POSIX
// difference (drive letters vs '/', known folders, mounted volumes) is confined here — the dialog
// UI only ever consumes listRoots()/listDir()/stat() — and, since NP7.16 (NP-D47), createDir() for
// «Создать папку» in the folder picker. Full-machine read is intentional; the safety boundary is the
// separate 127.0.0.1 bind (FB-D2), not a path sandbox. Paths are canonicalized on stat to avoid
// symlink surprises.

import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises"
import { homedir, platform } from "node:os"
import { basename, dirname, extname, isAbsolute, join, parse, resolve } from "node:path"

import {
  FsCreateDirError,
  type FileSourceProvider,
  type FsCreateDirFailure,
  type FsEntry,
  type FsRoot,
  type ListDirOptions,
  type ListDirResult,
  type StatResult,
} from "./fs-browser-provider"
import { fsLog, FS_SLOW_MS } from "./fs-browser-log"
import { localFolderNameProblem } from "./local-name-rule"
import { isInsideWriteFence } from "./write-fence"

export const LOCAL_FS_PROVIDER_ID = "local"

const isWindows = platform() === "win32"

// Lowercased extension without the leading dot; "" when there is none.
const extNoDot = (aName: string): string => {
  const ext = extname(aName)
  return ext === "" ? "" : ext.slice(1).toLowerCase()
}

// dirname() at a root is a fixed point: dirname("C:\\")==="C:\\", dirname("/")==="/". Detect that to
// return parent=null at a root boundary.
const parentOf = (aPath: string): string | null => {
  const parent = dirname(aPath)
  return parent === aPath ? null : parent
}

const statToEntry = async (aPath: string, aName: string, aIsSymlink: boolean): Promise<FsEntry | null> => {
  try {
    // stat() follows symlinks, so a link to a dir/file is classified by its target.
    const st = await stat(aPath)
    const isDir = st.isDirectory()
    const isFile = st.isFile()
    if (!isDir && !isFile) {
      return null
    }

    return {
      name: aName,
      path: aPath,
      isDir,
      isSymlink: aIsSymlink,
      size: isDir ? 0 : st.size,
      mtimeMs: st.mtimeMs,
      ext: isDir ? "" : extNoDot(aName),
      kind: isDir ? "dir" : "file",
    }
  } catch {
    // Broken symlink or an entry we cannot stat (permissions) — drop it from the listing.
    return null
  }
}

// --- NP7.16 (NP-D47): «Создать папку» ----------------------------------------------------------
//
// The NAME rule (which names Windows refuses, and why the server checks them instead of the OS)
// lives in local-name-rule.ts since QF3 (F-0067): the project store's rename and copy ask the very
// same function. createDir below is its first user; the browser's locks stay in fs-browser-local.test.ts.

/**
 * An OS failure of mkdir → the provider's closed vocabulary. ENOENT alone cannot tell «the parent
 * folder is gone» from «the whole drive is gone» (measured: mkdir on a missing drive letter answers
 * ENOENT, exactly like a missing parent; a dead UNC share answers EUNKNOWN), so every failure that
 * is not an outright verdict is settled by asking whether the VOLUME ROOT itself is still there.
 */
const classifyMkdirFailure = async (aError: unknown, aTarget: string): Promise<FsCreateDirFailure> => {
  const code = (aError as { code?: unknown } | null)?.code
  switch (code) {
    case "EEXIST":
      return "exists"
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "access"
    case "EINVAL":
      return "invalid-name"
  }
  const volumeRoot = parse(aTarget).root
  const volumeThere = volumeRoot !== "" && (await stat(volumeRoot).then(() => true, () => false))
  if (!volumeThere) return "unavailable"
  if (code === "ENOENT" || code === "ENOTDIR") return "parent-missing"

  return "other"
}

// Windows drive letters: probe A: .. Z: in parallel and keep the ones that stat.
const listWindowsDrives = async (): Promise<FsRoot[]> => {
  const letters = Array.from({ length: 26 }, (_unused, index) => String.fromCharCode(65 + index))
  const probes = await Promise.all(
    letters.map(async (letter): Promise<FsRoot | null> => {
      const path = `${letter}:\\`
      try {
        await stat(path)
        return { id: `${letter}:`, label: `${letter}:\\`, path, kind: "drive" }
      } catch {
        return null
      }
    }),
  )
  return probes.filter((root): root is FsRoot => root !== null)
}

// Best-effort mounted volumes: /Volumes (macOS), /media/<user> and /mnt (Linux). Missing dirs are
// silently skipped.
const listPosixVolumes = async (): Promise<FsRoot[]> => {
  const containers = [
    "/Volumes",
    join("/media", basename(homedir())),
    "/mnt",
  ]

  const groups = await Promise.all(
    containers.map(async (container): Promise<FsRoot[]> => {
      let names: string[]
      try {
        names = await readdir(container)
      } catch {
        return []
      }
      const mounted = await Promise.all(
        names.map(async (name): Promise<FsRoot | null> => {
          const path = join(container, name)
          try {
            if (!(await stat(path)).isDirectory()) {
              return null
            }
            return { id: path, label: name, path, kind: "volume" }
          } catch {
            return null
          }
        }),
      )
      return mounted.filter((root): root is FsRoot => root !== null)
    }),
  )

  const seen = new Set<string>()
  return groups.flat().filter((root) => {
    if (seen.has(root.id)) {
      return false
    }
    seen.add(root.id)
    return true
  })
}

// Home plus a couple of well-known subfolders, when they exist. Shared by both OS families.
const listKnownFolders = async (): Promise<FsRoot[]> => {
  const home = homedir()
  const candidates: readonly { readonly path: string; readonly label: string; readonly kind: FsRoot["kind"] }[] = [
    { path: home, label: "Home", kind: "home" },
    { path: join(home, "Desktop"), label: "Desktop", kind: "known" },
    { path: join(home, "Documents"), label: "Documents", kind: "known" },
    { path: join(home, "Downloads"), label: "Downloads", kind: "known" },
  ]

  const resolved = await Promise.all(
    candidates.map(async (candidate): Promise<FsRoot | null> => {
      try {
        if (!(await stat(candidate.path)).isDirectory()) {
          return null
        }
        return { id: candidate.path, label: candidate.label, path: candidate.path, kind: candidate.kind }
      } catch {
        return null
      }
    }),
  )
  return resolved.filter((root): root is FsRoot => root !== null)
}

export interface LocalFsProviderOptions {
  /** QF3 (F-0071): the sandbox write fence (MW_WRITE_FENCE). Set — createDir refuses any folder
   *  outside it as «access»; unset or empty — no fence (normal operation). Reads are not fenced here:
   *  the browser lists the whole machine by design (FB-D2), only its one write is. */
  readonly writeFenceRoot?: string
}

export const createLocalFsProvider = (aOptions: LocalFsProviderOptions = {}): FileSourceProvider => {
  const writeFenceRoot = aOptions.writeFenceRoot ?? ""

  return {
    id: LOCAL_FS_PROVIDER_ID,

    async listRoots() {
      const known = await listKnownFolders()
      if (isWindows) {
        const drives = await listWindowsDrives()
        // Known folders first (Home/Desktop/...), then drives.
        return [...known, ...drives]
      }

      const volumes = await listPosixVolumes()
      const posixRoot: FsRoot = { id: "/", label: "/", path: "/", kind: "root" }
      return [posixRoot, ...known, ...volumes]
    },

    async listDir(aPath, aOptions?: ListDirOptions) {
      const dirPath = resolve(aPath)
      const showHidden = aOptions?.showHidden === true
      const startedAt = Date.now()

      // FB-diag: readdir() itself can block on a wedged directory handle / dead mount. Watch it so we
      // can tell "the directory enumeration hung" apart from "one entry's stat() hung" below. The IIFE
      // keeps `dirents` a properly-typed const while guaranteeing the watchdog is always cleared.
      const readdirWatch = setInterval(() => {
        fsLog(`listDir READDIR still blocked path=${JSON.stringify(dirPath)} after ${Date.now() - startedAt}ms`)
      }, FS_SLOW_MS)
      ;(readdirWatch as unknown as { unref?: () => void }).unref?.()
      const dirents = await (async () => {
        try {
          return await readdir(dirPath, { withFileTypes: true })
        } finally {
          clearInterval(readdirWatch)
        }
      })()

      // FB-diag: the per-entry stat() phase is WHERE the intermittent hang lives — statToEntry -> stat()
      // follows reparse points / cloud placeholders / symlinks, any of which can block for minutes with
      // no timeout. Track which entries are still outstanding and name them periodically, so next time
      // the hourglass sticks the log says EXACTLY which path's stat() is wedged.
      const pending = new Set<string>()
      const statWatch = setInterval(() => {
        if (pending.size > 0) {
          const sample = [...pending].slice(0, 10)
          fsLog(
            `listDir STAT still pending path=${JSON.stringify(dirPath)} ` +
              `outstanding=${pending.size}/${dirents.length} after ${Date.now() - startedAt}ms ` +
              `waiting=${JSON.stringify(sample)}${pending.size > sample.length ? " (+more)" : ""}`,
          )
        }
      }, FS_SLOW_MS)
      ;(statWatch as unknown as { unref?: () => void }).unref?.()

      try {
        const entries = await Promise.all(
          dirents.map(async (dirent): Promise<FsEntry | null> => {
            if (!showHidden && dirent.name.startsWith(".")) {
              return null
            }
            const entryPath = join(dirPath, dirent.name)
            pending.add(entryPath)
            const entryStart = Date.now()
            try {
              return await statToEntry(entryPath, dirent.name, dirent.isSymbolicLink())
            } finally {
              pending.delete(entryPath)
              const took = Date.now() - entryStart
              if (took >= FS_SLOW_MS) {
                // A single entry that DID eventually resolve but was slow — the smoking gun even when
                // it doesn't hang forever.
                fsLog(`listDir STAT slow entry=${JSON.stringify(entryPath)} took=${took}ms`)
              }
            }
          }),
        )

        const result: ListDirResult = {
          path: dirPath,
          parent: parentOf(dirPath),
          entries: entries.filter((entry): entry is FsEntry => entry !== null),
        }
        const totalMs = Date.now() - startedAt
        if (totalMs >= FS_SLOW_MS) {
          fsLog(`listDir done path=${JSON.stringify(dirPath)} entries=${result.entries.length} ms=${totalMs}`)
        }
        return result
      } finally {
        clearInterval(statWatch)
      }
    },

    async stat(aPath) {
      const requested = resolve(aPath)
      // Canonicalize (FB-D2): follow symlinks to their real target when it exists.
      let canonical = requested
      try {
        canonical = await realpath(requested)
      } catch {
        canonical = requested
      }

      try {
        const st = await stat(canonical)
        return {
          path: canonical,
          exists: true,
          isDir: st.isDirectory(),
          isFile: st.isFile(),
          size: st.isDirectory() ? 0 : st.size,
          mtimeMs: st.mtimeMs,
        }
      } catch {
        // Distinguish a dangling entry that lstat can still see from a truly absent path.
        try {
          await lstat(requested)
        } catch {
          return { path: requested, exists: false, isDir: false, isFile: false, size: 0, mtimeMs: 0 }
        }
        return { path: requested, exists: false, isDir: false, isFile: false, size: 0, mtimeMs: 0 }
      }
    },

    // NP7.16 (NP-D47): ONE folder in an EXISTING parent — mkdir without `recursive`, so a parent that
    // vanished under the dialog is reported as such instead of being silently re-created.
    async createDir(aParent, aName) {
      const problem = localFolderNameProblem(aName)
      if (problem !== null) {
        throw new FsCreateDirError("invalid-name", `Cannot create folder ${JSON.stringify(aName)}: ${problem}`)
      }
      // A relative parent would resolve against the SERVER's working directory — not a place the
      // owner can have meant (the same reasoning as the copy target in project-store).
      if (!isAbsolute(aParent)) {
        throw new FsCreateDirError("invalid-path", `Cannot create folder: the parent ${JSON.stringify(aParent)} is not an absolute path`)
      }

      const target = join(resolve(aParent), aName)
      // QF3 (F-0071): in the uitest sandbox the folder must stay inside its fence — the same refusal
      // the OS gives a folder we may not write to, so the UI names it «нет прав на запись».
      if (!isInsideWriteFence(writeFenceRoot, target)) {
        throw new FsCreateDirError("access", `Cannot create folder ${JSON.stringify(target)}: outside the sandbox write fence (MW_WRITE_FENCE)`)
      }
      try {
        await mkdir(target)
      } catch (error) {
        const reason = await classifyMkdirFailure(error, target)
        const detail = error instanceof Error ? error.message : String(error)
        throw new FsCreateDirError(reason, `Cannot create folder ${JSON.stringify(target)}: ${detail}`)
      }

      // The folder exists now; describe it exactly like a listing would. A stat that fails right
      // after a successful mkdir (it was removed in between) still reports what was created.
      return (
        (await statToEntry(target, aName, false)) ?? {
          name: aName,
          path: target,
          isDir: true,
          isSymlink: false,
          size: 0,
          mtimeMs: 0,
          ext: "",
          kind: "dir",
        }
      )
    },
  }
}
