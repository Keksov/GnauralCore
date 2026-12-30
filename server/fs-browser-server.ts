// FB1.3/FB1.4 (file-browser plan, FB-D2): the file-browse capability lives on its OWN Bun.serve
// bound to 127.0.0.1, so it is unreachable over the LAN — this is the security boundary the owner
// chose (a separate loopback bind, not a per-request remote-address check). Transport is plain HTTP
// REST (GET /fs/roots, /fs/list, /fs/stat), matching the existing audio HTTP endpoints. CORS was
// permissive (`*`) on the reasoning that only same-machine browsers can reach this port — but every
// web page open in such a browser is one of them (OG1.2 below).
//
// NP7.16 (NP-D47): the first WRITE — POST /fs/mkdir («Создать папку» in the folder picker). Reads
// keep the FB-D2 boundary as it was; the write additionally checks, per request, that the caller is
// loopback AND that a browser caller's page is a loopback page (Origin). The bind already keeps the
// LAN out — the remote-address check is defense in depth, the same layering the main server keeps
// for its audio endpoints (AC3.2). The Origin check closes the one door the bind leaves open: any
// web page in the owner's browser may send a simple cross-origin POST to 127.0.0.1, and a page from
// the internet must not be able to create folders on this disk.
//
// OG1.2 (origin-guard, OG-D5, F-0105): the same door was open for READS — CORS `*` let any web page
// that found the port read this machine's folder listings. Now EVERY route (reads, the write, the
// client beacon, the preflight) first passes the host server's own guard (`foreignRequestRefusal`,
// HostKitCore/server/loopback.ts: a loopback Host name, and a loopback page's Origin when there is
// one), and CORS grants only the caller's own loopback Origin, reflected, instead of `*`.

import { FsCreateDirError, type FsCreateDirFailure, type FsProviderRegistry } from "./fs-browser-provider"
import { fsLog, FS_SLOW_MS } from "./fs-browser-log"
import { foreignRequestRefusal, isLoopbackAddress } from "../../HostKitCore/server/loopback"

export interface FsBrowserServer {
  readonly port: number
  readonly url: string
  stop(): void
}

// GCY1.7 (gnauralcity, GCY-D4): `ensureLoopbackNoProxy` и `isLoopbackAddress` — общие сетевые
// охранники каркаса сервера, переехали в HostKitCore/server/loopback.ts вместе со своими
// комментариями (F-0012 — там). Реэкспорт оставлен, чтобы потребители этого файла (server.ts,
// ui-ws-handler.ts) и его тест не менялись. С GCY3.5 (файл переехал в GnauralCore/server) хост берёт
// охранники у HostKitCore напрямую; реэкспортом пользуется только тест этого файла.
// OG1.1 (origin-guard, OG-D3): `isLoopbackOrigin` (NP7.16) переехал туда же, тело побайтно, — им
// судит каждый запрос и каркас сервера хоста; реэкспорт — для теста этого файла.
export { ensureLoopbackNoProxy, isLoopbackAddress, isLoopbackOrigin } from "../../HostKitCore/server/loopback"

const CORS_HEADERS: Record<string, string> = {
  // NP7.16: POST for /fs/mkdir. The UI sends it as a SIMPLE request (no body, no custom header), so
  // a browser never preflights it — see the WebView2 preflight stall in GnauralCore/ui/fs-browser-api.ts.
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
}

/**
 * OG1.2 (OG-D5): CORS for THIS caller. A request that reached here passed the guard, so its Origin (if
 * any) is a loopback page — that Origin, reflected, is the only one granted; no Origin (a non-browser
 * client) needs no grant. `vary: origin` always: the answer depends on who asks.
 */
const withCors = (aResponse: Response, aRequest: Request): Response => {
  aResponse.headers.set("vary", "origin")
  const origin = aRequest.headers.get("origin")
  if (origin !== null && foreignRequestRefusal(aRequest) === null) {
    aResponse.headers.set("access-control-allow-origin", origin)
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      aResponse.headers.set(name, value)
    }
  }
  return aResponse
}

const jsonResponse = (aData: unknown, aStatus = 200): Response => {
  return new Response(JSON.stringify(aData), {
    status: aStatus,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

/** `reason` rides along only on refusals that have one (NP7.16: create-folder and its gate). */
const errorResponse = (aStatus: number, aMessage: string, aReason?: string): Response => {
  return jsonResponse(aReason === undefined ? { error: aMessage } : { error: aMessage, reason: aReason }, aStatus)
}

const requirePath = (aUrl: URL): string | null => {
  const path = aUrl.searchParams.get("path")
  if (path === null || path.trim() === "") {
    return null
  }
  return path
}

/** NP7.16: the HTTP status of each create-folder refusal. The UI decides by `reason`; the status
 *  only has to be honest for anything else that looks at the response (logs, devtools). */
const CREATE_DIR_STATUS: Readonly<Record<FsCreateDirFailure, number>> = {
  "invalid-name": 400,
  "invalid-path": 400,
  exists: 409,
  access: 403,
  "parent-missing": 404,
  unavailable: 404,
  other: 500,
}

/** NP7.16: the gate's own refusal — not a provider failure, so not in FsCreateDirFailure. */
export const FS_NOT_LOOPBACK_REASON = "not-loopback"

/** Routes that WRITE answer POST only; every other route reads and answers GET only. */
const WRITE_ROUTES: ReadonlySet<string> = new Set(["mkdir"])

/**
 * One request → one Response, given the caller's address as the socket saw it. Exported so the
 * gate can be tested with an address the loopback bind would never let through — the server's own
 * fetch() calls exactly this function (AGENTS.md QA rule 8: the test makes the production move).
 */
export type FsBrowserHandler = (aRequest: Request, aRemoteAddress: string | null) => Promise<Response>

export const createFsBrowserHandler = (aRegistry: FsProviderRegistry): FsBrowserHandler => {
  const route = createFsBrowserRoutes(aRegistry)
  return async (aRequest, aRemoteAddress) => {
    // OG1.2 (OG-D5): the guard comes before EVERYTHING, the preflight included — a foreign page gets
    // neither an answer nor a CORS grant (withCors grants nothing to it either).
    const refusal = foreignRequestRefusal(aRequest)
    if (refusal !== null) {
      fsLog(`REFUSED ${aRequest.method} ${new URL(aRequest.url).pathname}: ${refusal.header} ${JSON.stringify(refusal.value)} is not loopback`)
      return withCors(errorResponse(403, refusal.message, FS_NOT_LOOPBACK_REASON), aRequest)
    }
    if (aRequest.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), aRequest)
    }
    return withCors(await route(aRequest, aRemoteAddress), aRequest)
  }
}

/** Routing of a request that passed the guard; CORS is added by the handler above. */
const createFsBrowserRoutes = (aRegistry: FsProviderRegistry): FsBrowserHandler => {
  return async (aRequest, aRemoteAddress) => {
    const url = new URL(aRequest.url)
    const segments = url.pathname.split("/").filter(Boolean)
    const route = segments.length === 2 && segments[0] === "fs" ? (segments[1] ?? "") : ""
    const isWrite = WRITE_ROUTES.has(route)

    if (aRequest.method !== (isWrite ? "POST" : "GET")) {
      return errorResponse(405, "Method not allowed")
    }

    if (segments[0] !== "fs") {
      return errorResponse(404, "Not found")
    }

    // FB-diag: the UI beacons here when a listing is slow/stuck, so its side of the timeline lands in
    // the SAME var/fs-browser.log next to the server's. No provider needed — handle before the lookup.
    if (route === "clientlog") {
      fsLog(`CLIENT ${url.searchParams.get("msg") ?? ""}`)
      return jsonResponse({ ok: true })
    }

    // NP7.16: the write gate comes BEFORE anything else looks at the request. Its Origin half moved to
    // the guard of every route (OG1.2, createFsBrowserHandler); the caller's ADDRESS stays here as
    // defense in depth (OG-D4).
    if (isWrite && !isLoopbackAddress(aRemoteAddress)) {
      fsLog(`WRITE refused ${url.pathname}: caller ${JSON.stringify(aRemoteAddress)} is not loopback`)
      return errorResponse(403, "File-browse writes are allowed to loopback callers only", FS_NOT_LOOPBACK_REASON)
    }

    const providerId = url.searchParams.get("provider") ?? ""
    const provider = aRegistry.get(providerId)
    if (provider === undefined) {
      return errorResponse(400, `Unknown provider: ${providerId || "(none)"}`)
    }

    // NP7.16 (NP-D47): create ONE folder `name` inside the folder `path` («Создать папку»). The name
    // is taken verbatim — what arrives is exactly what would be created, and the provider judges it.
    if (route === "mkdir") {
      const parent = requirePath(url)
      if (parent === null) {
        return errorResponse(400, "path query parameter is required", "invalid-path")
      }
      const name = url.searchParams.get("name") ?? ""
      try {
        const entry = await provider.createDir(parent, name)
        fsLog(`MKDIR created ${JSON.stringify(entry.path)}`)
        return jsonResponse(entry, 201)
      } catch (error) {
        if (error instanceof FsCreateDirError) {
          fsLog(`MKDIR refused reason=${error.reason} ${error.message}`)
          return errorResponse(CREATE_DIR_STATUS[error.reason], error.message, error.reason)
        }
        const message = error instanceof Error ? error.message : "Create-folder request failed"
        fsLog(`MKDIR failed ${message}`)
        return errorResponse(500, message, "other")
      }
    }

    try {
      if (route === "roots") {
        return jsonResponse({ provider: provider.id, roots: await provider.listRoots() })
      }

      if (route === "list") {
        const path = requirePath(url)
        if (path === null) {
          return errorResponse(400, "path query parameter is required")
        }
        const showHidden = url.searchParams.get("hidden") === "1"
        return jsonResponse(await provider.listDir(path, { showHidden }))
      }

      if (route === "stat") {
        const path = requirePath(url)
        if (path === null) {
          return errorResponse(400, "path query parameter is required")
        }
        return jsonResponse(await provider.stat(path))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "File-browse request failed"
      return errorResponse(500, message)
    }

    return errorResponse(404, "Not found")
  }
}

/** `aPort` 0 — any free one; a fixed one is for a browser that comes through an ssh tunnel (see GnauralServerHost). */
export const startFsBrowserServer = (aRegistry: FsProviderRegistry, aPort = 0): FsBrowserServer => {
  let requestSeq = 0

  // The actual routing — returns a Response. Wrapped by fetch() below with start/slow/done logging so
  // a request that HANGS (the hourglass bug) is on record even though it never resolves or throws.
  const dispatch = createFsBrowserHandler(aRegistry)

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: aPort,
    // FB-diag fix (2026-07-22): the ROOT of the "folder open sticks on the hourglass" bug is stale
    // keep-alive socket reuse. Bun's default idleTimeout is 10s, so an idle browser<->fs-server
    // keep-alive socket is closed server-side after 10s; if the user then opens the NEXT folder (a very
    // common >10s gap) the browser reuses that just-closed socket and the request vanishes — it never
    // reaches this fetch handler (no REQ line) and the client fetch hangs. Holding idle sockets for the
    // max (255s) keeps them alive across normal navigation gaps so the browser doesn't reuse a dead one.
    // The client's timeout+retry (stores/fs-browser.ts) stays as the safety net.
    idleTimeout: 255,
    async fetch(aRequest, aServer) {
      const url = new URL(aRequest.url)
      // The beacon endpoint logs itself (as CLIENT ...); don't also wrap it in REQ start/done noise.
      // Preflights (answered by the handler since OG1.2) were never logged either.
      const quiet = url.pathname.endsWith("/clientlog") || aRequest.method === "OPTIONS"
      const reqId = ++requestSeq
      const startedAt = Date.now()
      const qProvider = url.searchParams.get("provider")
      const qPath = url.searchParams.get("path")
      const qName = url.searchParams.get("name")
      const label =
        `#${reqId} ${aRequest.method} ${url.pathname}` +
        `${qProvider !== null ? ` provider=${qProvider}` : ""}` +
        `${qPath !== null ? ` path=${JSON.stringify(qPath)}` : ""}` +
        `${qName !== null ? ` name=${JSON.stringify(qName)}` : ""}`
      // NP7.16: the address the SOCKET saw — the write gate in the handler judges it.
      const remoteAddress = aServer.requestIP(aRequest)?.address ?? null

      // START is logged BEFORE any await, so a request that then hangs forever is already on record —
      // exactly the case we were blind to (the hourglass bug leaves a start with no matching done).
      if (!quiet) {
        fsLog(`REQ start ${label}`)
      }
      let settled = false
      const watchdog = setInterval(() => {
        if (!settled && !quiet) {
          fsLog(`REQ SLOW ${label} — still no response after ${Date.now() - startedAt}ms`)
        }
      }, FS_SLOW_MS)
      // Never let the watchdog alone keep the process alive.
      ;(watchdog as unknown as { unref?: () => void }).unref?.()

      try {
        const response = await dispatch(aRequest, remoteAddress)
        if (!quiet) {
          fsLog(`REQ done ${label} status=${response.status} ms=${Date.now() - startedAt}`)
        }
        return response
      } catch (error) {
        const message = error instanceof Error ? error.message : "File-browse request failed"
        fsLog(`REQ throw ${label} ms=${Date.now() - startedAt} error=${message}`)
        return withCors(errorResponse(500, message), aRequest)
      } finally {
        settled = true
        clearInterval(watchdog)
      }
    },
  })

  const port = server.port
  if (port === undefined) {
    throw new Error("File-browse server failed to bind to a port")
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    stop() {
      server.stop(true)
    },
  }
}
