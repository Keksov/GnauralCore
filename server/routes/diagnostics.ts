// IR6.1: client diagnostics sink -> server/var/ui-diag.log. Instrumentation only; see ui-diag-log.ts.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, isInvalidJsonBodyError, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import type { GnauralSettingsStore } from "../gnaural-settings"
import { setUiDiagRecording, uiDiagAppend, uiDiagReset, uiDiagState } from "../ui-diag-log"
import { gnauralSettingsFailure } from "./route-errors"
import { errorText, withErrors, type Route } from "./route-kit"

export interface DiagnosticsRoutesDeps {
  readonly gnauralSettings: GnauralSettingsStore
}

export const createDiagnosticsRoutes = ({ gnauralSettings }: DiagnosticsRoutesDeps): readonly Route[] => [
  {
    path: "ui-diag",
    methods: {
      // GRL2.4: the switch of the trail in an installed package; a workspace always writes it and refuses.
      GET: async () => jsonResponse(uiDiagState()),
      PUT: withErrors((aError) => gnauralSettingsFailure(aError) ?? errorResponse(400, errorText(aError, "Invalid trail payload")), async ({ request }) => {
        const body = await parseJsonBody(request)
        if (!isRecord(body) || typeof body.recording !== "boolean") return errorResponse(400, "recording must be a boolean")
        if (!uiDiagState().onRequest) return errorResponse(409, "The trail is always on here")
        setUiDiagRecording(gnauralSettings.updateDetailedTrail(body.recording))
        return jsonResponse(uiDiagState())
      }),
      POST: async ({ request }) => {
        let body: unknown
        try {
          body = await parseJsonBody(request)
        } catch (error) {
          // GAF-D5: до GAF2.2 битое тело уходило исключением мимо ручки (500 от Bun).
          if (isInvalidJsonBodyError(error)) return errorResponse(400, error.message)
          throw error
        }
        if (!isRecord(body)) return errorResponse(400, "body must be an object")
        if (body.reset === true) uiDiagReset()
        const lines = Array.isArray(body.lines) ? body.lines.filter((aLine): aLine is string => typeof aLine === "string") : []
        return jsonResponse({ written: uiDiagAppend(lines) })
      },
    },
  },
]
