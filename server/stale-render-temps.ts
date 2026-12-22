// F-0011 (owner 2026-08-08: «Почини F-0011»): collect the render pipeline's own leftovers.
//
// A render cannot use the OS temp directory: Gnaural resolves preparse generators and PCM files
// relative to the schedule's own directory, so the working copy is written NEXT TO the source
// (`.solo-<pid>-<uuid>.gnaural` and friends) and deleted in a `finally`. That `finally` does not run
// when the process is killed mid-render — which is exactly what happens when the app is closed while
// the graphs are still rendering, and what every uitest run does to its sandbox server. Measured:
// ~14 such files next to the owner's ForestMeditation.gnaural, and the corpus grew new ones on
// nearly every run.
//
// The sweep is deliberately narrow, because it deletes files in the OWNER's own folder:
//  - only OUR prefixes, and only with the exact `<prefix>-<digits>-<uuid>.gnaural` shape;
//  - NOT the editor's atomic-save temp (`.<name>.gnaural.tmp-<uuid>.gnaural`): that one can hold a
//    save that has not been renamed into place yet, and losing it would lose an edit;
//  - only files older than the grace period, so a render in flight (its own or another process's)
//    is never touched;
//  - never a copy whose server is still ALIVE, however old it is (load-aware-deadlines LAD2.5): on a machine short of
//    processor time a render may stand for minutes, and deleting the copy its engine has not read yet would fail it.
//    A live server deletes its own copies in the `finally`; this sweep is for the dead ones;
//  - failures are ignored: a file that cannot be deleted is not worth failing an open over.
import { readdir, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"

import { liveProcessStartStamp } from "./process-identity"

/** `.solo-`/`.solor-` (GnauralCore render inputs), `.sl-`/`.pm-` (MindWaveCore single-loop / mute). */
const RENDER_TEMP = /^\.(?:solo|solor|sl|pm)-(\d+)-[0-9a-f-]{36}\.gnaural$/i

/** Younger than this — in flight; older — see `ownerIsAlive`. */
export const STALE_RENDER_TEMP_MS = 2 * 60 * 1000

export interface SweptTemps {
  readonly removed: number
  readonly freedBytes: number
}

/**
 * Remove stale render working copies from the directory of `aSchedulePath`. Safe to call on every
 * open: it reads one directory and touches nothing that is not ours.
 *
 * project-temp-files PTF2.2 (PTF-D4): since the copies moved into `<project>/tmp`, that directory is
 * swept too when the caller passes it. The SOURCE directory keeps being swept regardless — copies
 * left there by earlier versions (and by the fallback path when a file has no project yet) are
 * exactly what F-0011 was about.
 */
export async function sweepStaleRenderTemps(
  aSchedulePath: string,
  aNowMs: number,
  aGraceMs: number = STALE_RENDER_TEMP_MS,
  aExtraDir: string | null = null,
): Promise<SweptTemps> {
  const first = await sweepDir(dirname(aSchedulePath), aNowMs, aGraceMs)
  if (aExtraDir === null) return first
  const second = await sweepDir(aExtraDir, aNowMs, aGraceMs)
  return { removed: first.removed + second.removed, freedBytes: first.freedBytes + second.freedBytes }
}

/** FILETIME (100 ns since 1601) of the Unix epoch, ms. */
const FILETIME_EPOCH_MS = 11_644_473_600_000

/** Is the server that wrote this copy still running? Born after the copy — another process got its pid. */
const ownerIsAlive = (aPid: number, aWrittenAtMs: number): boolean => {
  const born = liveProcessStartStamp(aPid)
  return born !== null && Number(born) / 10_000 - FILETIME_EPOCH_MS <= aWrittenAtMs
}

async function sweepDir(dir: string, aNowMs: number, aGraceMs: number): Promise<SweptTemps> {
  let removed = 0
  let freedBytes = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const owner = RENDER_TEMP.exec(name)
    if (owner === null) continue
    const path = join(dir, name)
    const info = await stat(path).catch(() => null)
    if (info === null || !info.isFile()) continue
    if (aNowMs - info.mtimeMs < aGraceMs) continue // in flight — leave it alone
    if (ownerIsAlive(Number(owner[1]), info.mtimeMs)) continue
    if (!(await rm(path, { force: true }).then(() => true, () => false))) continue
    removed += 1
    freedBytes += info.size
  }
  return { removed, freedBytes }
}
