import { realpathSync } from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import type { AudioFileKind } from "./protocol"

const AUDIO_FILE_EXTENSIONS = new Map<string, AudioFileKind>([
  [".wav", "wav"],
  [".flac", "flac"],
  [".gnaural", "gnaural"],
])

export interface ResolvedAudioFile {
  readonly filePath: string
  readonly fileKind: AudioFileKind
}

const sanitizeAsciiFilename = (aFileName: string): string => {
  const normalized = aFileName
    .replace(/[\r\n]+/g, " ")
    .replace(/["\\]/g, "_")
    .replace(/[^\x20-\x7E]/g, "_")
    .trim()

  return normalized === "" ? "download" : normalized
}

const encodeDispositionFilename = (aFileName: string): string => {
  const normalized = aFileName.replace(/[\r\n]+/g, " ").trim() || "download"

  return encodeURIComponent(normalized).replace(/[!'()*]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  })
}

export const buildInlineContentDisposition = (aFileName: string): string => {
  const asciiFileName = sanitizeAsciiFilename(aFileName)
  const utf8FileName = encodeDispositionFilename(aFileName)
  return `inline; filename="${asciiFileName}"; filename*=UTF-8''${utf8FileName}`
}

export const getAudioFileKind = (aPath: string): AudioFileKind | null => {
  return AUDIO_FILE_EXTENSIONS.get(extname(aPath).toLowerCase()) ?? null
}

/** The path with its links resolved. A missing file has no real path of its own, but its folder has: compared raw with a
 *  root whose real path differs (macOS: /var is a link to /private/var) it would read as «outside», 403 instead of 404. */
const canonicalizePathForCheck = (aPath: string): string => {
  try {
    return realpathSync(aPath)
  } catch {
    const path = resolve(aPath)
    const parent = dirname(path)
    return parent === path ? path : join(canonicalizePathForCheck(parent), basename(path))
  }
}

// A Windows drive root can reach here as a BARE drive letter ("D:") — node's async fs.realpath strips
// the trailing separator from "D:\" (realpathSync keeps it), and callers realpath their roots. path
// .relative then treats "D:" as the drive-RELATIVE current dir, not the drive root, so containment is
// misjudged and EVERY file on that drive reads as "outside" (the "History directory would be created
// outside the allowed roots" 403). Normalize a bare drive to its root before comparing. The pattern is
// Windows-only; on POSIX it never matches, so this is a no-op there.
const toContainmentBase = (aBasePath: string): string =>
  /^[A-Za-z]:$/.test(aBasePath) ? `${aBasePath}\\` : aBasePath

// QF3 (critic's remark 6): «outside» is a leading `..` SEGMENT, not any name that starts with two
// dots — `relative()` of `<base>\..x\y` is `..x\y`, a folder INSIDE the base, and the old
// `startsWith("..")` refused it (reads and, since QF3, the sandbox's writes). `..` alone and
// `..\…` (or `../…`) still leave the base, exactly as before.
const leavesBase = (aRelativePath: string): boolean => /^\.\.(?:[\\/]|$)/.test(aRelativePath)

export const isPathInsideBase = (aBasePath: string, aCandidatePath: string): boolean => {
  const relativePath = relative(toContainmentBase(aBasePath), aCandidatePath)
  return relativePath === "" || (!leavesBase(relativePath) && !isAbsolute(relativePath))
}

// access-preset-root AR2.1 (AR-D2): the allow-set is either a restriction or absent.
//   - aAllowedRoots === null  => UNRESTRICTED: any path with a supported audio extension is allowed
//     (the default now that the server is loopback-only, AR-D1; the OS enforces real permissions).
//   - aAllowedRoots is an array => RESTRICT: allow only files resolving inside one of these roots
//     (this is how a configured presetRoot narrows access, AR-D3). An EMPTY array stays deny-all — it
//     is NOT the same as unrestricted, so an unpopulated restrict-list can never silently open the box.
// (Supersedes audio-panel-cleanup AC3.1's whole-machine fs-browser root set as the audio allow-list.)
export const resolveAllowedAudioFilePath = (
  aRequestedPath: string,
  aAllowedRoots: readonly string[] | null,
): ResolvedAudioFile | null => {
  const resolvedPath = resolve(aRequestedPath)

  const fileKind = getAudioFileKind(resolvedPath)
  if (fileKind === null) {
    return null
  }

  if (aAllowedRoots !== null) {
    const canonicalResolvedPath = canonicalizePathForCheck(resolvedPath)
    const allowedRoots = aAllowedRoots
      .map((rootPath) => canonicalizePathForCheck(resolve(rootPath)))
      .filter((rootPath, index, rootPaths) => {
        return rootPath !== "" && rootPaths.indexOf(rootPath) === index
      })

    if (allowedRoots.length === 0) {
      return null
    }

    const isAllowed = allowedRoots.some((rootPath) => isPathInsideBase(rootPath, canonicalResolvedPath))
    if (!isAllowed) {
      return null
    }
  }

  return {
    filePath: resolvedPath,
    fileKind,
  }
}