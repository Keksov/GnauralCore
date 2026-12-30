// QF3 (F-0067): THE name rule of this server — the one question «may this be ONE file or folder name
// on this OS?», asked by every server write that names something on the owner's disk:
//   * «Создать папку» in the file browser (fs-browser-local.ts createDir, NP7.16 / NP-D47);
//   * «Переименовать» — the new document name (project-store.ts requireRenameFileName);
//   * «Сохранить как» — the copy's name AND every folder on its path, since the copy creates the
//     missing ones itself (project-store.ts requireCopyTargetPath).
// Before QF3 the rule lived inside the browser provider and the two project handles kept their own
// partial copies: rename refused «a?b» by its own character set but accepted «CON.gnaural», copy
// accepted both. One module now, with no side effects on load (the browser provider created
// server/var when imported until GCY3.5 — not something the project store should drag along).
//
// THE NAME IS CHECKED HERE, NOT LEFT TO THE OS. Measured on this machine (Bun 1.3.13, Windows 11,
// a plain non-recursive mkdir, NP7.16): `mkdir(<dir>\CON)` and `mkdir(<dir>\td.)` both SUCCEED and
// create those names literally — Bun addresses the path with the long-path prefix, which switches off
// the Win32 name normalization. The result is a folder Explorer can neither open nor delete. Only a
// few rules surface as an OS error at all (`a?b` → EINVAL), so the full Windows rule lives here. The
// UI checks the same rule first (GnauralCore/ui/composables/project-name-rules.ts) so the owner reads
// the cause before pressing anything; this one is the safety net behind it.
//
// On Linux and macOS only what those systems themselves refuse is refused: «/», NUL and the length (Linux counts it
// in bytes; measured on macOS: 200 Cyrillic letters pass, 256 do not).
import { HOST_PATHS, type PathPlatform } from "./path-platform"

/** Characters Windows refuses in a file or folder name (control bytes are checked by code). The
 *  project store also sanitizes its folder slugs by this very set (project-store.ts projectSlug). */
export const WINDOWS_FORBIDDEN_NAME_CHARS: ReadonlySet<string> = new Set(["<", ">", ":", '"', "/", "\\", "|", "?", "*"])

/** MS-DOS device names, refused in every folder and with any extension. Classic Win32 maps «CON.txt»
 *  to the console as well; measured on THIS machine (Windows 10.0.26200, NP7.2) Bun creates
 *  «CON.gnaural» as an ordinary file that reads back byte for byte. Refused anyway: the UI refuses
 *  these names (project-name-rules.ts), and the server keeps ONE rule with it (QF3, F-0067). */
const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
])

/** The limit of ONE name: 255 UTF-16 units on NTFS/Win32 and macOS, 255 bytes of UTF-8 on Linux. */
export const LOCAL_NAME_MAX_LENGTH = 255

/**
 * Why `aName` is not ONE legal file or folder name on this OS — or null when it is. On Windows a file
 * name and a folder name obey one rule. English, for the log and the error body only; no UI shows it
 * (the browser names the cause from its `reason`, the project form from the status, in their locale).
 *
 * The name says «folder» for history (NP7.16 wrote it for «Создать папку»; the UI test comments and
 * the browser's locks know it by this name) — since QF3 it judges document names too.
 */
export const localFolderNameProblem = (aName: string, aPaths: PathPlatform = HOST_PATHS): string | null => {
  if (aName === "") return "the name is empty"
  if (aName === "." || aName === "..") return "the name is a relative path segment"
  if (aPaths.nameLengthInBytes) {
    if (Buffer.byteLength(aName) > LOCAL_NAME_MAX_LENGTH) return `the name is longer than ${LOCAL_NAME_MAX_LENGTH} bytes`
  } else if (aName.length > LOCAL_NAME_MAX_LENGTH) {
    return `the name is longer than ${LOCAL_NAME_MAX_LENGTH} characters`
  }

  if (!aPaths.windows) {
    return aName.includes("/") || aName.includes("\0") ? "the name contains a path separator or NUL" : null
  }

  for (const char of aName) {
    if (char.charCodeAt(0) < 0x20) return `the name contains the control character 0x${char.charCodeAt(0).toString(16)}`
    if (WINDOWS_FORBIDDEN_NAME_CHARS.has(char)) return `the name contains the forbidden character ${char}`
  }
  // Win32 silently strips a trailing dot/space; through the long-path prefix it does not, and the
  // name would then be unreachable for every ordinary program.
  if (aName.endsWith(".") || aName.endsWith(" ")) return "the name ends with a dot or a space"
  const firstDot = aName.indexOf(".")
  const base = firstDot < 0 ? aName : aName.slice(0, firstDot)
  if (WINDOWS_RESERVED_NAMES.has(base.toUpperCase())) return `${base} is a reserved device name`

  return null
}
