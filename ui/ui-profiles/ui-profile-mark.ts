// ui-profiles (UIP-D10, UIP-D12): what the program remembers of view profiles in this browser.
import { viewKey, type ViewKeyName } from '../view-keys'

/**
 * No mark — a profile has never been considered.
 * - `applied` — the view in force came from a profile (UIP-D12);
 * - `offer` — the default profile could not be read at the first start, it is to be offered until the person answers;
 * - `declined` — the person chose to be without one: said «no» to the offer or went back to the program's own view.
 */
export type UiProfileMark = 'applied' | 'offer' | 'declined'
export const UI_PROFILE_MARK_NAME = 'ui-profile-mark' satisfies ViewKeyName

export function setUiProfileMark(aMark: UiProfileMark): void {
  localStorage.setItem(viewKey(UI_PROFILE_MARK_NAME), aMark)
}

export function isUiProfileApplied(): boolean {
  try {
    return localStorage.getItem(viewKey(UI_PROFILE_MARK_NAME)) === ('applied' satisfies UiProfileMark)
  } catch {
    return false // no storage — no profile either
  }
}
