import { dirname, isAbsolute, resolve } from 'node:path'

import { packagedProgramPath } from './packaged-binaries'
import { workerPlatformDir } from './platform-dir'

export interface GnauralExecutablePathInfo {
  readonly gnauralCwd: string
  readonly gnauralExePath: string
}

/** Папка сборки в cli/build (LMX-D2): имена платформ — те же, что у воркера спектра; под Windows осталось прежнее `x64`. */
export const gnauralBuildDirName = (aPlatform: string = process.platform, aArch: string = process.arch): string =>
  aPlatform === 'win32' ? 'x64' : workerPlatformDir(aPlatform, aArch)

export const gnauralExecutableName = (aPlatform: string = process.platform): string => aPlatform === 'win32' ? 'Gnaural.exe' : 'Gnaural'

const DEFAULT_GNAURAL_EXE_PATH = resolve(import.meta.dir, '..', 'cli', 'build', gnauralBuildDirName(), gnauralExecutableName())

const normalizeOverridePath = (aValue: string | undefined): string | null => {
  if (aValue === undefined) {
    return null
  }

  const trimmed = aValue.trim()
  if (trimmed === '') {
    return null
  }

  return isAbsolute(trimmed) ? trimmed : resolve(trimmed)
}

export const resolveGnauralExecutablePath = (): GnauralExecutablePathInfo => {
  const gnauralExePath = packagedProgramPath('gnaural', gnauralExecutableName())
    ?? normalizeOverridePath(process.env.GNAURAL_EXE)
    ?? DEFAULT_GNAURAL_EXE_PATH

  return {
    gnauralCwd: dirname(gnauralExePath),
    gnauralExePath,
  }
}