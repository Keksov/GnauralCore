// QF3 (F-0071): the sandbox write fence for the server's WRITES into the owner's file space.
//
// `MW_WRITE_FENCE` (ui-fuzz UF1.2, UF-D4d) is set only by the uitest sandbox (uitest/src/sandbox.ts)
// and names the ONE folder a run may write into: a fuzz or AI run walks the live UI, and «Сохранить
// как» with a typed full path or «Создать папку» in the browser would otherwise land in the owner's
// own folders. Unset in normal operation — then nothing here refuses anything.
//
// Reading and the editor's write-through were fenced from the start (server.ts getAudioAccessRoots →
// resolveAllowedAudioFilePath). The project copy, the project rename and the browser's mkdir were not
// (measured by NP7.2: 200 / 200 / 201 outside the fence, 403 for reading the very same folder), nor
// was the switch of the user-data root in Settings (measured by the QF3 critic: a root outside the
// fence took the projects tree with it). They ask THIS module, and it judges containment with the
// SAME function the read gate uses
// (isPathInsideBase — including its bare-drive fix), so «inside the fence» means one thing on both
// sides.
//
// What differs from the read gate is the canonical form, and it has to: a write target usually does
// NOT exist yet (the copy, the new folder, the folders the copy creates on its way), and realpath of
// a missing path fails — the read gate then falls back to the bare resolved path, which is fine for a
// file that must exist anyway, but would let `<fence>\<junction to elsewhere>\new.gnaural` through.
// So the nearest EXISTING ancestor is resolved through realpath and the not-yet-existing tail is
// appended to it: a link inside the fence that leads out of it is judged by where it really leads.
import { realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import { isPathInsideBase } from "./audio-file-utils"

/** `aPath` with every existing part resolved through realpath; the missing tail is kept as written. */
const canonicalizeWriteTarget = (aPath: string): string => {
  const resolved = resolve(aPath)
  const missingTail: string[] = []
  let probe = resolved

  for (;;) {
    try {
      // realpathSync, not the async one: async fs.realpath strips the separator of a drive root
      // («D:\» → «D:»), the sync one keeps it (memory async-realpath-strips-drive-root-sep).
      return join(realpathSync(probe), ...missingTail)
    } catch {
      const parent = dirname(probe)
      // Not even the volume root exists (a drive letter that is not there): nothing to resolve.
      if (parent === probe) {
        return resolved
      }
      missingTail.unshift(basename(probe))
      probe = parent
    }
  }
}

/**
 * May the server write `aPath` under the fence `aFenceRoot`? An empty root means «no fence» (normal
 * operation, MW_WRITE_FENCE unset) and allows everything — the behaviour before QF3, unchanged.
 */
export const isInsideWriteFence = (aFenceRoot: string, aPath: string): boolean => {
  if (aFenceRoot.trim() === "") {
    return true
  }

  return isPathInsideBase(canonicalizeWriteTarget(aFenceRoot.trim()), canonicalizeWriteTarget(aPath))
}

/**
 * QF3 (critic's remark 2): why PATCH /api/project-settings may NOT switch the user-data root to
 * `aUserDataRoot` under the fence — or null when it may. Everything the project store writes lives
 * under that root (the projects tree a migration copies over, noname in `documents/`, every project
 * folder and journal), so a root led out of the fence is every one of those writes led out with it —
 * through a field and a button of the live Settings tab, which fuzz and the AI layer do press.
 *
 * The empty string (back to the default root) is always allowed: the default is derived from
 * LOCALAPPDATA, which the sandbox itself points into the sandbox (uitest/src/sandbox.ts) — that is
 * where noname lives in a run that never touches the setting. Without a fence nothing is refused.
 */
export const userDataRootFenceProblem = (aFenceRoot: string, aUserDataRoot: string): string | null => {
  if (aUserDataRoot.trim() === "" || isInsideWriteFence(aFenceRoot, aUserDataRoot)) {
    return null
  }

  return `userDataRoot is outside the sandbox write fence (MW_WRITE_FENCE): ${aUserDataRoot}`
}
