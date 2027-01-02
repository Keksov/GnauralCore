// ui-profiles UIP3.3 (UIP-D5): the view handed over from a page that is about to reload to the page that comes up. The old
// one cannot write it into the storage itself — its stores would answer with the values they hold; the new one writes it
// before the first setting is read. Kept in sessionStorage: it belongs to this page and no other.
import { cleanUiProfileValues, layOutUiProfile, type UiProfileValues } from './ui-profile'
import { PROFILE_KEY_NAMES } from './profile-keys'
import { UI_PROFILE_MARK_NAME, type UiProfileMark } from './ui-profile-mark'
import { profileViewKey, viewKey, type HostKeyFunction, type ViewKeyName } from '../view-keys'

const PENDING_NAME = 'ui-profile-switch' satisfies ViewKeyName

/** What is told and settled once the page has come up. */
export interface ArrivedView {
  readonly outcome: 'applied' | 'returned'
  /** The server's name of the copy of the previous view. */
  readonly takenAt: string
  /** The profile's name; null — the program's own view. */
  readonly name: string | null
  /** Projects left with a view of their own. */
  readonly skipped: number
}

/** The common view in force as it lies in the storage, the mark with it: what «Return the previous view» brings back. */
export function readCommonView(): UiProfileValues {
  const view: Record<string, string> = {}
  for (const name of [...PROFILE_KEY_NAMES, UI_PROFILE_MARK_NAME]) {
    const value = localStorage.getItem(profileViewKey(name))
    if (value !== null) view[name] = value
  }
  return view
}

/** The mark that goes with the values. There always is one: a storage without it would take the default profile by itself. */
function markOf(aArrived: ArrivedView, aValues: UiProfileValues): string {
  if (aArrived.outcome === 'returned') return aValues[UI_PROFILE_MARK_NAME] ?? ('declined' satisfies UiProfileMark)
  return aArrived.name === null ? 'declined' satisfies UiProfileMark : 'applied' satisfies UiProfileMark
}

function planOf(aArrived: ArrivedView, aValues: UiProfileValues): (readonly [string, string | null])[] {
  const plan = layOutUiProfile(
    cleanUiProfileValues(aValues), localStorage.getItem(viewKey('spectrogram-user-presets')), () => crypto.randomUUID(),
  )
  return [...plan, [UI_PROFILE_MARK_NAME, markOf(aArrived, aValues)]]
}

/**
 * Hand `aValues` over to the page that comes up. Null (UIP-D15) — the common view and its mark stay as they are: it was
 * all about one project, and the server has done it. Throws when the browser's storage refuses.
 */
export function handOverView(aArrived: ArrivedView, aValues: UiProfileValues | null): void {
  sessionStorage.setItem(viewKey(PENDING_NAME), JSON.stringify({
    arrived: aArrived, plan: aValues === null ? [] : planOf(aArrived, aValues),
  }))
}

let arrived: ArrivedView | null = null

/** At the start of a page, before anything is read: lay out what the page before it handed over. False — there was nothing. */
export function takeOverView(aHostKey: HostKeyFunction): boolean {
  arrived = null
  const key = aHostKey(PENDING_NAME)
  const raw = sessionStorage.getItem(key)
  if (raw === null) return false
  sessionStorage.removeItem(key)
  const pending = JSON.parse(raw) as { readonly arrived: ArrivedView, readonly plan: readonly (readonly [string, string | null])[] }
  for (const [name, value] of pending.plan) {
    if (value === null) localStorage.removeItem(aHostKey(name))
    else localStorage.setItem(aHostKey(name), value)
  }
  arrived = pending.arrived
  return true
}

/** The view this page has come up with, once: whoever asks settles it with the server and tells the person. */
export function takeArrivedView(): ArrivedView | null {
  const taken = arrived
  arrived = null
  return taken
}
