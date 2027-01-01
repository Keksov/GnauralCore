// ui-profiles UIP2.1 (UIP-D3, UIP-D4): the view profiles — the document and the shapes of `/api/ui-profiles*`.
// What the values mean is the page's business (`ui/ui-profiles/ui-profile.ts`); the server keeps them as they are.

/** A view profile: key name without the host's prefix → the string the key holds in the browser's storage. */
export interface UiProfile {
  readonly name: string
  /** ISO time of saving. */
  readonly savedAt: string
  readonly values: Readonly<Record<string, string>>
}

/** Why a file is not taken for a profile: another kind of file, or one written by a newer program. */
export type UiProfileRefusal = 'not-a-profile' | 'newer-version'

export interface UiProfileListEntry {
  readonly name: string
  /** null — the file could not be understood, `problem` says why. */
  readonly savedAt: string | null
  readonly problem: UiProfileRefusal | 'unreadable' | null
}

/** The profile a new installation starts with (UIP-D9): none here / there is one / declared, but it cannot be read. */
export type UiProfileDefaultState = 'none' | 'ready' | 'unreadable'

/** GET /api/ui-profiles */
export interface UiProfileListResponse {
  readonly profiles: readonly UiProfileListEntry[]
  readonly default: UiProfileDefaultState
}

/** GET /api/ui-profiles/file?name= */
export interface UiProfileResponse {
  readonly profile: UiProfile
}

/** GET /api/ui-profiles/default */
export type UiProfileDefaultResponse =
  | { readonly state: 'ready'; readonly profile: UiProfile }
  | { readonly state: 'none' | 'unreadable' }

/** POST /api/ui-profiles/save — 409 when the name is taken and `overwrite` is not set. */
export interface UiProfileSaveRequest {
  readonly profile: UiProfile
  readonly overwrite: boolean
}

/** POST /api/ui-profiles/rename — 409 when the new name is taken. */
export interface UiProfileRenameRequest {
  readonly name: string
  readonly newName: string
}
