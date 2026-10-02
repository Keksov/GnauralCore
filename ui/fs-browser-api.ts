// file-browser (FB2.1): client for the universal file-open dialog. Two origins are involved:
//  - /api/fs/info is served by the MAIN server (relative path, covered by the Vite dev proxy) and
//    tells us whether the loopback browse server is available + its absolute URL.
//  - /fs/roots|/fs/list|/fs/stat live on the loopback-only server (FB-D2), a DIFFERENT origin, so we
//    call them with an ABSOLUTE url built from info.url. That server sends permissive CORS.
//  - NP7.16 (NP-D47): POST /fs/mkdir — the browser's only write («Создать папку» in the folder
//    picker). Sent the same way as every GET here: no body, no custom header — a SIMPLE cross-origin
//    request, never preflighted (see requestJson below for why that matters on WebView2).
import type { FsEntry, FsInfoResponse, FsRootsResponse, ListDirResult, StatResult } from '@protocol'
// NP7.16 (NP-D48): the create-folder failure set is a RUNTIME value, and the `@protocol` alias exists
// only for Vite/vue-tsc — `bun test` does not resolve it (measured: `import * as p from '@protocol'` in
// a GnauralCore test fails to load; every other `@protocol` import here is type-only and erased). So
// the value comes by its real path — the very file the alias points at, one module either way.
import { FS_CREATE_DIR_FAILURES, type FsCreateDirFailure } from '../../SharedPasCore/ts/protocol'

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

/**
 * NP7.16: a refusal of the loopback server, with what the client needs to NAME it: the HTTP status
 * and, where the server sends one, its `reason` (create-folder refusals). `message` is still the
 * server's own text — for the console, never for the owner.
 */
export class FsApiError extends Error {
  readonly status: number
  readonly reason: string | null

  constructor(aMessage: string, aStatus: number, aReason: string | null) {
    super(aMessage)
    this.name = 'FsApiError'
    this.status = aStatus
    this.reason = aReason
  }
}

/**
 * NP7.16 (NP-D47, NP-D48): why «Создать папку» failed — the words the dialog has for it: the server's
 * own vocabulary (`FsCreateDirFailure`, SHARED with the server in protocol.ts — one list, no copy)
 * plus two causes only the client can see: an old server that has no such route, and no answer at all.
 */
export type FsCreateFolderFailure = FsCreateDirFailure | 'route-missing' | 'network'

/**
 * A failed createDir → its cause. The server's `reason` decides when it is one of ours; a server
 * without the route answers POST with 405 (its old dispatcher refused every non-GET); a fetch that
 * never got an answer — a TypeError in every browser, an abort on our own timeout — is the network.
 * Anything else (an unknown reason, the write gate's «not-loopback», unparsable JSON) is `other`:
 * the dialog must not echo a text it does not understand.
 */
export function classifyCreateFolderFailure(aError: unknown): FsCreateFolderFailure {
  if (aError instanceof FsApiError) {
    const known = FS_CREATE_DIR_FAILURES.find((aKind) => aKind === aError.reason)
    if (known !== undefined) return known
    if (aError.status === 405) return 'route-missing'
    return 'other'
  }
  if (aError instanceof TypeError) return 'network'
  if (isRecord(aError) && aError.name === 'AbortError') return 'network'

  return 'other'
}

function parseJsonText(text: string, errorMessage: string): unknown {
  if (text === '') {
    return null
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(errorMessage)
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: 'no-store',
    // No default 'content-type': every fs call is body-less (GETs, and since NP7.16 the one POST
    // /fs/mkdir — a body-less POST is just as «simple»), so it is meaningless — and on a
    // cross-origin GET (dev UI :9000 -> loopback fs server) a non-simple content-type forces a CORS
    // *preflight* (OPTIONS). That preflighted request intermittently stalls in the WebView2 network
    // stack and never reaches the server (the "hourglass forever" bug, diagnosed 2026-07-22 via
    // var/fs-browser.log: a stuck /fs/list had no server REQ line, while the header-less beacon to the
    // same origin always got through). Sending no custom header keeps every fs call a *simple*
    // cross-origin GET — exactly like that beacon, which never hangs.
    headers: {
      ...(init?.headers ?? {}),
    },
  })

  const text = await response.text()
  const payload = parseJsonText(text, `Invalid JSON response from ${url}`)

  if (!response.ok) {
    const reason = isRecord(payload) && typeof payload.reason === 'string' ? payload.reason : null
    if (isRecord(payload) && typeof payload.error === 'string') {
      throw new FsApiError(payload.error, response.status, reason)
    }

    throw new FsApiError(`Request failed with status ${response.status}`, response.status, reason)
  }

  return payload as T
}

// Strip a trailing slash so `${base}/fs/...` never doubles up.
const normalizeBase = (baseUrl: string): string => {
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
}

export const fsBrowserApi = {
  // Discovery on the main server. available:false means this client is not on the loopback host.
  fetchInfo(signal?: AbortSignal): Promise<FsInfoResponse> {
    return requestJson<FsInfoResponse>('/api/fs/info', { method: 'GET', signal })
  },

  listRoots(baseUrl: string, provider: string, signal?: AbortSignal): Promise<FsRootsResponse> {
    const search = new URLSearchParams({ provider })
    return requestJson<FsRootsResponse>(`${normalizeBase(baseUrl)}/fs/roots?${search.toString()}`, {
      method: 'GET',
      signal,
    })
  },

  listDir(
    baseUrl: string,
    provider: string,
    path: string,
    options?: { readonly showHidden?: boolean },
    signal?: AbortSignal,
  ): Promise<ListDirResult> {
    const search = new URLSearchParams({ provider, path })
    if (options?.showHidden === true) {
      search.set('hidden', '1')
    }
    return requestJson<ListDirResult>(`${normalizeBase(baseUrl)}/fs/list?${search.toString()}`, {
      method: 'GET',
      signal,
    })
  },

  stat(baseUrl: string, provider: string, path: string, signal?: AbortSignal): Promise<StatResult> {
    const search = new URLSearchParams({ provider, path })
    return requestJson<StatResult>(`${normalizeBase(baseUrl)}/fs/stat?${search.toString()}`, {
      method: 'GET',
      signal,
    })
  },

  /**
   * NP7.16 (NP-D47): create ONE folder `name` directly inside the existing folder `parent`; resolves
   * to the new folder's entry. Everything rides in the query and there is NO body and NO header:
   * POST without them is a simple request, and a preflight is exactly what stalls in WebView2.
   */
  createDir(baseUrl: string, provider: string, parent: string, name: string, signal?: AbortSignal): Promise<FsEntry> {
    const search = new URLSearchParams({ provider, path: parent, name })
    return requestJson<FsEntry>(`${normalizeBase(baseUrl)}/fs/mkdir?${search.toString()}`, {
      method: 'POST',
      signal,
    })
  },
} as const
