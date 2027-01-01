// ui-profiles UIP3.1 (UIP-D9, UIP-D10): the view a new installation starts with.
//
// The host calls this in its boot file BEFORE the component's plugin is installed and waits: every store and panel reads
// its settings once, when it is first used, so the values must be in the storage by then. Hence the names are made by the
// host's function, handed over here — the plugin has not been told of it yet.
//
// The default profile is laid out by itself once: on a storage that holds neither the mark nor a single value of the
// view. Whoever already has a view keeps it. When the file is declared but could not be had, the program opens with its
// own view and the mark says «offer»: a silent second try would wipe what the person has set up since.
import { startPatientTimer } from '../../../HostKitCore/ui/app/patient-timer'

import type { UiProfile, UiProfileDefaultResponse } from '../protocol'
import type { HostKeyFunction, ViewKeyName } from '../view-keys'
import { checkUiProfileBody } from './profile-file'
import { PROFILE_KEY_NAMES } from './profile-keys'
import { cleanUiProfileValues, layOutUiProfile } from './ui-profile'

/**
 * What the program remembers of profiles in this browser; no mark — a profile has never been considered.
 * - `applied` — the view in force came from a profile (UIP-D12);
 * - `offer` — the default profile could not be read at the first start, it is to be offered until the person answers;
 * - `declined` — the person answered «no».
 */
export type UiProfileMark = 'applied' | 'offer' | 'declined'
export const UI_PROFILE_MARK_NAME = 'ui-profile-mark' satisfies ViewKeyName

/** How long the first frame may wait: the page has just come from the same server. */
const LOAD_TIMEOUT_MS = 5_000

let offered: UiProfile | null = null

/** The default profile to offer the person, read at this start; null — nothing to offer. */
export const startUiProfileOffer = (): UiProfile | null => offered

/** Throws when there is no intelligible answer. A server of an older build has no such route: it has no profile either. */
async function fetchDefault(): Promise<UiProfileDefaultResponse> {
  const controller = new AbortController()
  const cancel = startPatientTimer(() => controller.abort(new Error('no answer in time')), LOAD_TIMEOUT_MS)
  try {
    const response = await fetch('/api/ui-profiles/default', { cache: 'no-store', signal: controller.signal })
    if (response.status === 404) return { state: 'none' }
    if (!response.ok) throw new Error(`status ${response.status}`)
    const body = await response.json() as { readonly state?: unknown, readonly profile?: unknown } | null
    if (body?.state === 'none' || body?.state === 'unreadable') return { state: body.state }
    const profile = body?.state === 'ready' ? checkUiProfileBody(body.profile) : null
    if (profile === null) throw new Error('an answer of another shape')
    return { state: 'ready', profile }
  } finally {
    cancel()
  }
}

/** See the head of the file. A profile that could not be had is no error: the program opens with its own view. */
export async function loadStartUiProfile(aHostKey: HostKeyFunction): Promise<void> {
  offered = null
  const markKey = aHostKey(UI_PROFILE_MARK_NAME)
  const mark = localStorage.getItem(markKey)
  const isNew = mark === null && PROFILE_KEY_NAMES.every((aName) => localStorage.getItem(aHostKey(aName)) === null)
  if (!isNew && mark !== ('offer' satisfies UiProfileMark)) return

  const setMark = (aMark: UiProfileMark): void => localStorage.setItem(markKey, aMark)
  try {
    const answer = await fetchDefault()
    if (!isNew) {
      if (answer.state === 'ready') offered = answer.profile
      if (answer.state === 'none') localStorage.removeItem(markKey)
    } else if (answer.state === 'ready') {
      for (const [name, value] of layOutUiProfile(cleanUiProfileValues(answer.profile.values), null, () => crypto.randomUUID())) {
        if (value !== null) localStorage.setItem(aHostKey(name), value)
      }
      setMark('applied')
    } else if (answer.state === 'unreadable') {
      setMark('offer')
    }
  } catch (error) {
    console.warn('[ui-profiles] the default view profile was not read', error)
    if (isNew) setMark('offer')
  }
}
