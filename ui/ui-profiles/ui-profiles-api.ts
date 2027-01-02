// ui-profiles UIP3.2 (UIP-D4): the client of `/api/ui-profiles*`. Every refusal is told by the caller in the interface's
// words; which requests may be sent twice is stated per method (request-idempotency.test.ts, request-failure-voice.test.ts).
import { requestJson } from '../project-api'
import type {
  UiProfile, UiProfileDefaultResponse, UiProfileListResponse, UiProfileResponse, UiViewSwitchRequest, UiViewSwitchResult,
  UiViewSwitchSettleRequest, UiViewSwitchState,
} from '../protocol'
import { CALLER_TELLS, idempotent, longWork, notIdempotent } from '../resilient-request'

const read = <T>(aPath: string): Promise<T> => requestJson<T>(aPath, { method: 'GET', cache: 'no-store' }, idempotent(CALLER_TELLS))
const post = (aBody: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(aBody) })

export const uiProfilesApi = {
  fetchUiProfiles: (): Promise<UiProfileListResponse> => read('/api/ui-profiles'),

  fetchDefaultUiProfile: (): Promise<UiProfileDefaultResponse> => read('/api/ui-profiles/default'),

  fetchUiProfile: async (aName: string): Promise<UiProfile> =>
    (await read<UiProfileResponse>(`/api/ui-profiles/file?name=${encodeURIComponent(aName)}`)).profile,

  /** Without `aOverwrite` a second sending would meet the file of the first and ask about replacing it. */
  saveUiProfile: async (aProfile: UiProfile, aOverwrite: boolean): Promise<UiProfile> =>
    (await requestJson<UiProfileResponse>('/api/ui-profiles/save', post({ profile: aProfile, overwrite: aOverwrite }),
      aOverwrite ? idempotent(CALLER_TELLS) : notIdempotent(CALLER_TELLS))).profile,

  /** UIP-D17: this becomes the default view. */
  saveDefaultUiProfile: async (aProfile: UiProfile): Promise<UiProfile> =>
    (await requestJson<UiProfileResponse>('/api/ui-profiles/default', post({ profile: aProfile }), idempotent(CALLER_TELLS))).profile,

  /** UIP-D17: the program's default view instead of the person's own. Sent twice, the second answers 404 — to the caller that is done. */
  removeOwnDefaultUiProfile: (): Promise<void> =>
    requestJson<void>('/api/ui-profiles/default', { method: 'DELETE' }, idempotent(CALLER_TELLS)),

  /** Sent twice, the second finds no profile of the old name. */
  renameUiProfile: async (aName: string, aNewName: string): Promise<UiProfile> =>
    (await requestJson<UiProfileResponse>('/api/ui-profiles/rename', post({ name: aName, newName: aNewName }), notIdempotent(CALLER_TELLS))).profile,

  /** Sent twice, the second answers 404 — to the caller that is a profile deleted. */
  deleteUiProfile: async (aName: string): Promise<void> => {
    await requestJson<null>(`/api/ui-profiles?name=${encodeURIComponent(aName)}`, { method: 'DELETE' }, idempotent(CALLER_TELLS))
  },

  // UIP3.3: applying a profile and going back. The work is as long as there are projects.
  fetchUiViewSwitch: (): Promise<UiViewSwitchState> => read('/api/ui-profiles/switch'),

  /** Sent twice, the second meets the copy of the first: «not finished». */
  beginUiViewSwitch: (aRequest: UiViewSwitchRequest): Promise<UiViewSwitchResult> =>
    requestJson('/api/ui-profiles/switch', post(aRequest), notIdempotent(CALLER_TELLS)),

  resumeUiViewSwitch: (): Promise<UiViewSwitchResult> =>
    requestJson('/api/ui-profiles/switch/resume', post({}), longWork(CALLER_TELLS)),

  giveBackUiView: (): Promise<UiViewSwitchResult> =>
    requestJson('/api/ui-profiles/switch/give-back', post({}), longWork(CALLER_TELLS)),

  settleUiViewSwitch: async (aRequest: UiViewSwitchSettleRequest): Promise<void> => {
    await requestJson<null>('/api/ui-profiles/switch/settle', post(aRequest), idempotent(CALLER_TELLS))
  },
}
