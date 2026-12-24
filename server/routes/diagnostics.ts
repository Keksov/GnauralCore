// IR6.1: client diagnostics sink -> server/var/ui-diag.log. Instrumentation only; see ui-diag-log.ts.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, isInvalidJsonBodyError, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import { uiDiagAppend, uiDiagReset } from "../ui-diag-log"
import type { Route } from "./route-kit"

export const createDiagnosticsRoutes = (): readonly Route[] => [
  {
    path: "ui-diag",
    methods: {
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
