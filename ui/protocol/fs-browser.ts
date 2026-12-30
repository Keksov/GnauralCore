// gnauralcity GCY3.1 (GCY-D23): часть протокола GnauralCore (точка входа — `./index.ts`) —
// файловый браузер — формы ответов сервера просмотра и причины отказа «Создать папку».
// Перенесено из прежнего общего `SharedPasCore/ts/protocol.ts` без изменения кода.

// file-browser (FB-D1): shared shapes for the universal file-open dialog. The server's
// FileSourceProvider produces these; the UI consumes them too. Defined once here so
// server and UI never drift. Provider methods/registry stay server-side (fs-browser-provider.ts).
export type FsEntryKind = 'dir' | 'file'

export interface FsEntry {
  readonly name: string
  readonly path: string
  readonly isDir: boolean
  readonly isSymlink: boolean
  readonly size: number
  readonly mtimeMs: number
  readonly ext: string
  readonly kind: FsEntryKind
}

export type FsRootKind = 'drive' | 'root' | 'home' | 'known' | 'volume'

export interface FsRoot {
  readonly id: string
  readonly label: string
  readonly path: string
  readonly kind: FsRootKind
}

export interface ListDirResult {
  readonly path: string
  readonly parent: string | null
  readonly entries: readonly FsEntry[]
}

export interface StatResult {
  readonly path: string
  readonly exists: boolean
  readonly isDir: boolean
  readonly isFile: boolean
  readonly size: number
  readonly mtimeMs: number
}

// Envelope for GET /fs/roots on the loopback browse server (FB-D2).
export interface FsRootsResponse {
  readonly provider: string
  readonly roots: readonly FsRoot[]
}

// GET /api/fs/info on the main server: advertises the loopback browse server, only to loopback
// callers (FB-D2). Remote callers get available:false / url:null.
export interface FsInfoResponse {
  readonly available: boolean
  readonly url: string | null
  readonly providers: readonly string[]
  /** `process.platform` of the server: the paths of the documents are its paths (LMX-D17). An older server is silent. */
  readonly platform?: string
}

// NP7.16 (NP-D47, NP-D48): why the loopback browse server refused POST /fs/mkdir («Создать папку» in
// the folder picker). The server sends it as `reason` next to `error`; the UI names the cause in its
// own locale and never shows the server's text. One list for both sides — every provider maps its
// own failures onto it (MindWaveCore/server/fs-browser-local.ts), the UI classifies by it
// (GnauralCore/ui/fs-browser-api.ts).
//  * invalid-name   — not ONE legal folder name (rule of the provider's OS);
//  * invalid-path   — the parent is not an absolute path the provider can address;
//  * exists         — a folder OR a file with that name is already there;
//  * access         — the parent may not be written to (EACCES/EPERM/EROFS);
//  * parent-missing — the parent folder is gone (or is a file now), its volume is still there;
//  * unavailable    — the volume itself is not reachable (unplugged drive, dead network share);
//  * other          — anything else; the raw text stays in the server log.
export type FsCreateDirFailure =
  | 'invalid-name'
  | 'invalid-path'
  | 'exists'
  | 'access'
  | 'parent-missing'
  | 'unavailable'
  | 'other'

export const FS_CREATE_DIR_FAILURES: readonly FsCreateDirFailure[] = [
  'invalid-name',
  'invalid-path',
  'exists',
  'access',
  'parent-missing',
  'unavailable',
  'other',
]
