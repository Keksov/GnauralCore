// ui-profiles UIP2.1 (UIP-D4, UIP-D9): `/api/ui-profiles*` — the list, one profile, the default one, save, rename, delete.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, isInvalidJsonBodyError, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import { checkUiProfileBody } from "../../ui/ui-profiles/profile-file"
import type { UiProfileResponse } from "../protocol"
import { checkUiViewSwitchRequest, type UiViewSwitch } from "../ui-view-switch"
import { UiProfileStoreError, type UiProfileStore } from "../ui-profile-store"
import { gnauralSettingsFailure } from "./route-errors"
import { errorText, readStringFields, refuse, withErrors, type Route, type RouteHandler } from "./route-kit"

export interface UiProfileRoutesDeps {
  readonly uiProfiles: UiProfileStore
  readonly uiViewSwitch: UiViewSwitch
}

const mapError = (aError: unknown): Response => {
  if (aError instanceof UiProfileStoreError) return errorResponse(aError.status, aError.message)
  if (isInvalidJsonBodyError(aError)) return errorResponse(400, aError.message)
  return gnauralSettingsFailure(aError) ?? errorResponse(500, errorText(aError, "View profile request failed"))
}

const nameOf = (aUrl: URL): string => aUrl.searchParams.get("name") ?? refuse(400, "name is required")
/** `{ profile }` of a request; null — another shape. */
const profileOf = (aBody: unknown): UiProfileResponse["profile"] | null => (isRecord(aBody) ? checkUiProfileBody(aBody.profile) : null)
const badProfile = (): Response => errorResponse(400, "profile must have a name, savedAt and values")
const answer = (aProfile: UiProfileResponse["profile"]): Response => jsonResponse({ profile: aProfile } satisfies UiProfileResponse)

export const createUiProfileRoutes = ({ uiProfiles, uiViewSwitch }: UiProfileRoutesDeps): readonly Route[] => {
  const handler = (aHandler: RouteHandler): RouteHandler => withErrors(mapError, aHandler)
  return [
    {
      path: "ui-profiles",
      methods: {
        GET: handler(async () => jsonResponse(await uiProfiles.list())),
        DELETE: handler(async ({ url }) => {
          await uiProfiles.remove(nameOf(url))
          return new Response(null, { status: 204 })
        }),
      },
    },
    { path: "ui-profiles/file", methods: { GET: handler(async ({ url }) => answer(await uiProfiles.read(nameOf(url)))) } },
    {
      path: "ui-profiles/default",
      methods: {
        GET: handler(async () => jsonResponse(await uiProfiles.readDefault())),
        // UIP-D17
        POST: handler(async ({ request }) => {
          const profile = profileOf(await parseJsonBody(request))
          return profile === null ? badProfile() : answer(await uiProfiles.saveDefault(profile))
        }),
        DELETE: handler(async () => {
          await uiProfiles.removeOwnDefault()
          return new Response(null, { status: 204 })
        }),
      },
    },
    {
      path: "ui-profiles/save",
      methods: {
        POST: handler(async ({ request }) => {
          const body = await parseJsonBody(request)
          const profile = profileOf(body)
          if (profile === null) return badProfile()
          return answer(await uiProfiles.save(profile, (body as Record<string, unknown>).overwrite === true))
        }),
      },
    },
    {
      path: "ui-profiles/rename",
      methods: {
        POST: handler(async ({ request }) => {
          const body = await readStringFields(request, ["name", "newName"], "name and newName must be provided as strings")
          return answer(await uiProfiles.rename(body.name, body.newName))
        }),
      },
    },
    // UIP2.2: applying a profile and going back — ui-view-switch.ts.
    {
      path: "ui-profiles/switch",
      methods: {
        GET: handler(async () => jsonResponse(await uiViewSwitch.state())),
        POST: handler(async ({ request }) => {
          const body = checkUiViewSwitchRequest(await parseJsonBody(request))
          if (body === null) return errorResponse(400, "scope, target and previous are required")
          return jsonResponse(await uiViewSwitch.begin(body))
        }),
      },
    },
    { path: "ui-profiles/switch/resume", methods: { POST: handler(async () => jsonResponse(await uiViewSwitch.resume())) } },
    { path: "ui-profiles/switch/give-back", methods: { POST: handler(async () => jsonResponse(await uiViewSwitch.giveBack())) } },
    {
      path: "ui-profiles/switch/settle",
      methods: {
        POST: handler(async ({ request }) => {
          const { outcome, takenAt } = await readStringFields(request, ["outcome", "takenAt"], "outcome and takenAt must be provided as strings")
          if (outcome !== "applied" && outcome !== "returned") return errorResponse(400, "outcome must be applied or returned")
          await uiViewSwitch.settle(outcome, takenAt)
          return new Response(null, { status: 204 })
        }),
      },
    },
  ]
}
