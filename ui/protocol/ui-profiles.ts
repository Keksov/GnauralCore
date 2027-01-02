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
  /** UIP-D17: the default one is the person's own, saved over the program's. */
  readonly defaultIsOwn: boolean
}

/** GET /api/ui-profiles/file?name= */
export interface UiProfileResponse {
  readonly profile: UiProfile
}

/** GET /api/ui-profiles/default; POST puts a profile in its place (`{ profile }`), DELETE brings the program's own back (UIP-D17). */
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

// --- UIP2.2 (UIP-D5, UIP-D6, UIP-D7): applying a profile and going back ---------------------------------

/** Key name without the host's prefix → the stored string: a whole common view, more than a profile may hold. */
export type UiViewValues = Readonly<Record<string, string>>

/** What is being applied; `name` null — the view the program itself starts with. */
export interface UiViewSwitchTarget {
  readonly name: string | null
  readonly values: UiViewValues
}

/** POST /api/ui-profiles/switch — 409 while an earlier application is not finished. */
export type UiViewSwitchRequest = {
  readonly target: UiViewSwitchTarget
  /** The common view in force now, to come back to. */
  readonly previous: UiViewValues
} & (
  /** UIP-D15: the project gets `ownView` as its own view, the common one stays. A project that refuses is an error. */
  | { readonly scope: 'project'; readonly projectId: string; readonly ownView: UiViewValues }
  | { readonly scope: 'all' | 'none' }
)

/** Also the answer of `switch/resume` and `switch/give-back`. */
export interface UiViewSwitchResult {
  /** Names the copy for `switch/settle`. */
  readonly takenAt: string
  /** Projects left as they were: held, unreadable, read-only, deleted, renamed. */
  readonly skipped: number
}

/** GET /api/ui-profiles/switch */
export type UiViewSwitchState =
  | { readonly state: 'none' }
  | {
    /** An interrupted application, or one that can be undone. */
    readonly state: 'unfinished' | 'finished'
    readonly takenAt: string
    readonly target: UiViewSwitchTarget
    readonly previous: UiViewValues
    /** UIP-D15: it was applied to one project; the common view has not changed and there is nothing of it to put back. */
    readonly commonKept: boolean
  }

/** POST /api/ui-profiles/switch/settle — the page has come up with the new view or with the previous one. */
export interface UiViewSwitchSettleRequest {
  readonly outcome: 'applied' | 'returned'
  readonly takenAt: string
}
