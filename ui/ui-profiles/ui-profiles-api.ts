// ui-profiles UIP3.2 (UIP-D4): the client of `/api/ui-profiles*`. Every refusal is told by the caller in the interface's
// words; which requests may be sent twice is stated per method (request-idempotency.test.ts, request-failure-voice.test.ts).
import { requestJson } from '../project-api'
import type { UiProfile, UiProfileDefaultResponse, UiProfileListResponse, UiProfileResponse } from '../protocol'
import { CALLER_TELLS, idempotent, notIdempotent } from '../resilient-request'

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

  /** Sent twice, the second finds no profile of the old name. */
  renameUiProfile: async (aName: string, aNewName: string): Promise<UiProfile> =>
    (await requestJson<UiProfileResponse>('/api/ui-profiles/rename', post({ name: aName, newName: aNewName }), notIdempotent(CALLER_TELLS))).profile,

  /** Sent twice, the second answers 404 — to the caller that is a profile deleted. */
  deleteUiProfile: async (aName: string): Promise<void> => {
    await requestJson<null>(`/api/ui-profiles?name=${encodeURIComponent(aName)}`, { method: 'DELETE' }, idempotent(CALLER_TELLS))
  },
}
