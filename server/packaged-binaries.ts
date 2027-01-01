// gnauralcity-release GRL2.1 (GRL-D6, GRL-D7): where an installed package keeps our two programs, the engine and the
// spectrum worker: `<bin>/gnaural/` and `<bin>/spectrumcore/`, each with its own libraries next to it.
//
// The host names `<bin>` once, before anything asks for a program (GnauralServerHost.binDir). While it is named, it is
// the only place: no environment variable and no neighbouring developer's build can replace what the user installed,
// and a missing program is an error about the package, not a reason to look elsewhere. Not named — a workspace, and the
// resolvers (gnaural-path.ts, spectrogram-bridge.ts) work as before.
//
// A leaf on purpose: gnaural-path.ts is in the UI tests' type program.

import { isAbsolute, join } from "node:path"

export type PackagedProgram = "gnaural" | "spectrumcore"

let binDir: string | null = null

/** The folder of the package's programs; `null` — there is no package. */
export const configurePackagedBinDir = (aBinDir: string | null): void => {
  if (aBinDir !== null && !isAbsolute(aBinDir)) {
    throw new Error(`configurePackagedBinDir: an absolute path is needed, got ${JSON.stringify(aBinDir)}`)
  }
  binDir = aBinDir
}

/** The program's path in the package, whether it is there or not; `null` — there is no package. */
export const packagedProgramPath = (aProgram: PackagedProgram, aExeName: string): string | null =>
  binDir === null ? null : join(binDir, aProgram, aExeName)
