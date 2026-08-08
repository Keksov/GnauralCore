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
//  - failures are ignored: a file that cannot be deleted is not worth failing an open over.
import { readdir, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"

/** `.solo-`/`.solor-` (GnauralCore render inputs), `.sl-`/`.pm-` (MindWaveCore single-loop / mute). */
const RENDER_TEMP = /^\.(solo|solor|sl|pm)-\d+-[0-9a-f-]{36}\.gnaural$/i

/** A render this old is not in flight; two minutes is far past any single render's temp lifetime. */
export const STALE_RENDER_TEMP_MS = 2 * 60 * 1000

export interface SweptTemps {
  readonly removed: number
  readonly freedBytes: number
}

/**
 * Remove stale render working copies from the directory of `aSchedulePath`. Safe to call on every
 * open: it reads one directory and touches nothing that is not ours.
 */
export async function sweepStaleRenderTemps(
  aSchedulePath: string,
  aNowMs: number,
  aGraceMs: number = STALE_RENDER_TEMP_MS,
): Promise<SweptTemps> {
  const dir = dirname(aSchedulePath)
  let removed = 0
  let freedBytes = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!RENDER_TEMP.test(name)) continue
    const path = join(dir, name)
    const info = await stat(path).catch(() => null)
    if (info === null || !info.isFile()) continue
    if (aNowMs - info.mtimeMs < aGraceMs) continue // in flight — leave it alone
    if (!(await rm(path, { force: true }).then(() => true, () => false))) continue
    removed += 1
    freedBytes += info.size
  }
  return { removed, freedBytes }
}
