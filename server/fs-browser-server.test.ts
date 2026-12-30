// FB1.5 (file-browser plan, FB-D2): the loopback file-browse server — a real round-trip over
// 127.0.0.1 (roots -> list -> stat), CORS + OPTIONS, unknown-provider / unknown-route handling, and
// the isLoopbackAddress helper the main server uses to gate /api/fs/info.

import { existsSync } from "node:fs"
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { createFsProviderRegistry, type FsProviderRegistry } from "./fs-browser-provider"
import { FS_CREATE_DIR_FAILURES } from "./protocol"
import { createLocalFsProvider, LOCAL_FS_PROVIDER_ID } from "./fs-browser-local"
import {
  createFsBrowserHandler,
  ensureLoopbackNoProxy,
  FS_NOT_LOOPBACK_REASON,
  isLoopbackAddress,
  isLoopbackOrigin,
  startFsBrowserServer,
  type FsBrowserServer,
} from "./fs-browser-server"
import { configureDiagnosticsDir } from "./diagnostics-dir"

// The dev machine may set HTTP_PROXY=http://127.0.0.1:2080; without this, Bun's fetch would route
// our loopback requests through it and get ECONNRESET/502. Same fix the server uses at startup.
ensureLoopbackNoProxy()

let browser: FsBrowserServer
let treeRoot: string
let registry: FsProviderRegistry
// GCY3.5 (gnauralcity, GCY-D26): fs-browser.log goes to the diagnostics directory the HOST configures
// (diagnostics-dir.ts) — unset, a write throws. This suite gets its own temp one; before the move the
// log sat at import.meta.dir/var, so this suite appended to the owner's live
// MindWaveCore/server/var/fs-browser.log.
let diagDir: string

beforeAll(async () => {
  diagDir = await mkdtemp(join(tmpdir(), "fs-browser-diag-"))
  configureDiagnosticsDir(diagDir)
  treeRoot = await mkdtemp(join(tmpdir(), "fs-browser-srv-"))
  await mkdir(join(treeRoot, "sub"), { recursive: true })
  await writeFile(join(treeRoot, "clip.wav"), Buffer.alloc(64, 1))

  registry = createFsProviderRegistry()
  registry.register(createLocalFsProvider())
  browser = startFsBrowserServer(registry)
})

afterAll(async () => {
  browser.stop()
  await rm(treeRoot, { recursive: true, force: true }).catch(() => undefined)
  await rm(diagDir, { recursive: true, force: true }).catch(() => undefined)
})

const q = (path: string): string => encodeURIComponent(path)

describe("startFsBrowserServer (FB1.3/FB1.4)", () => {
  test("binds to 127.0.0.1", () => {
    expect(browser.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  test("round-trip: /fs/roots -> /fs/list -> /fs/stat", async () => {
    const rootsRes = await fetch(`${browser.url}/fs/roots?provider=${LOCAL_FS_PROVIDER_ID}`)
    expect(rootsRes.status).toBe(200)
    const rootsBody = (await rootsRes.json()) as { roots: unknown[] }
    expect(Array.isArray(rootsBody.roots)).toBe(true)
    expect(rootsBody.roots.length).toBeGreaterThan(0)

    const listRes = await fetch(`${browser.url}/fs/list?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(treeRoot)}`)
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { entries: { name: string }[] }
    expect(listBody.entries.some((e) => e.name === "clip.wav")).toBe(true)
    expect(listBody.entries.some((e) => e.name === "sub")).toBe(true)

    const statRes = await fetch(`${browser.url}/fs/stat?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(join(treeRoot, "clip.wav"))}`)
    expect(statRes.status).toBe(200)
    const statBody = (await statRes.json()) as { exists: boolean; isFile: boolean; size: number }
    expect(statBody.exists).toBe(true)
    expect(statBody.isFile).toBe(true)
    expect(statBody.size).toBe(64)
  })

  // OG1.2 (origin-guard, OG-D5): CORS не `*`, а отражённый СВОЙ Origin (с `vary: origin`); без Origin
  // (не-браузерный клиент) разрешать некому — заголовка нет.
  test("reflects a loopback page's Origin in CORS (not *) and handles OPTIONS preflight", async () => {
    const res = await fetch(`${browser.url}/fs/roots?provider=${LOCAL_FS_PROVIDER_ID}`, { headers: { origin: "http://localhost:3300" } })
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3300")
    expect(res.headers.get("vary")).toBe("origin")

    const plain = await fetch(`${browser.url}/fs/roots?provider=${LOCAL_FS_PROVIDER_ID}`)
    expect(plain.status).toBe(200)
    expect(plain.headers.get("access-control-allow-origin")).toBeNull()

    const preflight = await fetch(`${browser.url}/fs/list`, { method: "OPTIONS", headers: { origin: "http://127.0.0.1:3391" } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3391")
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET")
  })

  test("rejects an unknown provider and an unknown route", async () => {
    const badProvider = await fetch(`${browser.url}/fs/roots?provider=nope`)
    expect(badProvider.status).toBe(400)

    const badRoute = await fetch(`${browser.url}/nope?provider=${LOCAL_FS_PROVIDER_ID}`)
    expect(badRoute.status).toBe(404)
  })

  test("requires a path for /fs/list and /fs/stat", async () => {
    const noPath = await fetch(`${browser.url}/fs/list?provider=${LOCAL_FS_PROVIDER_ID}`)
    expect(noPath.status).toBe(400)
  })
})

// --- NP7.16 (NP-D47): POST /fs/mkdir — «Создать папку» in the folder picker ---------------------

const mkdirUrl = (aParent: string, aName: string, aProvider = LOCAL_FS_PROVIDER_ID): string =>
  `${browser.url}/fs/mkdir?provider=${aProvider}&path=${q(aParent)}&name=${q(aName)}`

interface RefusalBody {
  readonly error?: unknown
  readonly reason?: unknown
}

/** Every `reason` the server answered a refusal with — checked against the shared list below. */
const observedReasons: string[] = []
const reasonOf = async (aResponse: Response): Promise<unknown> => {
  const reason = ((await aResponse.json()) as RefusalBody).reason
  if (typeof reason === "string") observedReasons.push(reason)
  return reason
}

describe("POST /fs/mkdir (NP7.16, NP-D47)", () => {
  test("creates the folder: 201, the new folder's FsEntry, reflected CORS — the UI's exact request", async () => {
    // EXACTLY what the UI sends (fs-browser-api.ts createDir): POST, no body, no custom header — a
    // simple cross-origin request that a browser never preflights (it does send the page's Origin).
    const res = await fetch(mkdirUrl(treeRoot, "Новая NP716"), { method: "POST", headers: { origin: "http://localhost:3300" } })
    expect(res.status).toBe(201)
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3300")
    const entry = (await res.json()) as { name: string; path: string; isDir: boolean; kind: string }
    expect(entry).toMatchObject({ name: "Новая NP716", path: join(treeRoot, "Новая NP716"), isDir: true, kind: "dir" })
    expect(existsSync(join(treeRoot, "Новая NP716"))).toBe(true)
  })

  test("refusals carry the provider's reason and the matching status — and create nothing", async () => {
    const before = (await readdir(treeRoot)).sort()

    const taken = await fetch(mkdirUrl(treeRoot, "sub"), { method: "POST" })
    expect(taken.status).toBe(409)
    expect(await reasonOf(taken)).toBe("exists")

    // Measured: Bun's mkdir would CREATE «CON» literally — the server must refuse it itself. Elsewhere CON is a plain name.
    const device = await fetch(mkdirUrl(treeRoot, process.platform === "win32" ? "CON" : ".."), { method: "POST" })
    expect(device.status).toBe(400)
    expect(await reasonOf(device)).toBe("invalid-name")

    const gone = await fetch(mkdirUrl(join(treeRoot, "gone"), "x"), { method: "POST" })
    expect(gone.status).toBe(404)
    expect(await reasonOf(gone)).toBe("parent-missing")

    const noPath = await fetch(`${browser.url}/fs/mkdir?provider=${LOCAL_FS_PROVIDER_ID}&name=x`, { method: "POST" })
    expect(noPath.status).toBe(400)
    expect(await reasonOf(noPath)).toBe("invalid-path")

    const noName = await fetch(`${browser.url}/fs/mkdir?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(treeRoot)}`, { method: "POST" })
    expect(noName.status).toBe(400)
    expect(await reasonOf(noName)).toBe("invalid-name")

    expect((await readdir(treeRoot)).sort()).toEqual(before)
  })

  test("every reason the live server answered with is in the SHARED list the UI classifies by (protocol.ts, NP-D48)", () => {
    // The compiler ties the server to the TYPE (CREATE_DIR_STATUS is a Record over FsCreateDirFailure);
    // this ties what it actually SENDS to the runtime list the UI matches `reason` against.
    expect(observedReasons.length).toBeGreaterThan(0)
    const shared = new Set<string>(FS_CREATE_DIR_FAILURES)
    expect(observedReasons.filter((aReason) => !shared.has(aReason))).toEqual([])
    // The gate's own refusal is deliberately NOT a provider reason (the UI shows it as «other»).
    expect(shared.has(FS_NOT_LOOPBACK_REASON)).toBe(false)
  })

  test("a write answers POST only, a read answers GET only", async () => {
    const getMkdir = await fetch(mkdirUrl(treeRoot, "via-get"))
    expect(getMkdir.status).toBe(405)
    expect(existsSync(join(treeRoot, "via-get"))).toBe(false)

    const postList = await fetch(`${browser.url}/fs/list?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(treeRoot)}`, { method: "POST" })
    expect(postList.status).toBe(405)
  })

  test("the preflight advertises POST (a client that does send one is not refused)", async () => {
    // A browser's preflight always carries the page's Origin (OG1.2: the grant is for that Origin).
    const preflight = await fetch(`${browser.url}/fs/mkdir`, { method: "OPTIONS", headers: { origin: "http://localhost:9000" } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST")
  })

  test("a page from ANOTHER machine's origin may not create folders; a loopback page may", async () => {
    const foreign = await fetch(mkdirUrl(treeRoot, "from-the-internet"), {
      method: "POST",
      headers: { origin: "https://example.com" },
    })
    expect(foreign.status).toBe(403)
    expect(((await foreign.json()) as RefusalBody).reason).toBe(FS_NOT_LOOPBACK_REASON)
    expect(existsSync(join(treeRoot, "from-the-internet"))).toBe(false)

    // The same request from the dev UI's own origin goes through — the gate has a «yes» as well.
    const local = await fetch(mkdirUrl(treeRoot, "from-the-dev-ui"), {
      method: "POST",
      headers: { origin: "http://localhost:9000" },
    })
    expect(local.status).toBe(201)
    expect(existsSync(join(treeRoot, "from-the-dev-ui"))).toBe(true)
  })

  test("a NON-LOOPBACK caller is refused by the write gate — the handler the server runs", async () => {
    // (the caller's ADDRESS — defense in depth; the page's Origin and the Host name are the guard of
    // OG1.2 below, on every route)
    // The 127.0.0.1 bind never lets such a caller reach the socket (see the next test), so the gate
    // is driven through the very handler startFsBrowserServer() dispatches to, with the address the
    // socket would have reported.
    const handler = createFsBrowserHandler(registry)
    const request = (aName: string): Request =>
      new Request(`http://127.0.0.1/fs/mkdir?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(treeRoot)}&name=${q(aName)}`, { method: "POST" })

    for (const remote of ["192.168.1.20", "10.0.0.5", null]) {
      const refused = await handler(request("from-the-lan"), remote)
      expect({ remote, status: refused.status }).toEqual({ remote, status: 403 })
      expect(((await refused.json()) as RefusalBody).reason).toBe(FS_NOT_LOOPBACK_REASON)
    }
    expect(existsSync(join(treeRoot, "from-the-lan"))).toBe(false)

    // Teeth: the same handler, the same request, a loopback caller — created.
    const allowed = await handler(request("from-loopback"), "127.0.0.1")
    expect(allowed.status).toBe(201)
    expect(existsSync(join(treeRoot, "from-loopback"))).toBe(true)
  })

  test("QF3 (F-0071): outside the sandbox write fence — 403 with the provider reason «access», nothing created", async () => {
    // The provider the server registers when HK_WRITE_FENCE is set (server.ts), behind the very
    // handler the browse server dispatches to. The UI names «access» «нет прав на запись в эту папку».
    const fence = join(treeRoot, "fence")
    await mkdir(fence, { recursive: true })
    const fenced = createFsProviderRegistry()
    fenced.register(createLocalFsProvider({ writeFenceRoot: fence }))
    const handler = createFsBrowserHandler(fenced)
    const request = (aParent: string, aName: string): Request =>
      new Request(`http://127.0.0.1/fs/mkdir?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(aParent)}&name=${q(aName)}`, { method: "POST" })

    const outside = await handler(request(treeRoot, "outside-the-fence"), "127.0.0.1")
    expect(outside.status).toBe(403)
    expect(await reasonOf(outside)).toBe("access")
    expect(existsSync(join(treeRoot, "outside-the-fence"))).toBe(false)

    const inside = await handler(request(fence, "inside-the-fence"), "127.0.0.1")
    expect(inside.status).toBe(201)
    expect(existsSync(join(fence, "inside-the-fence"))).toBe(true)
  })

  test("the browse server is not reachable on this machine's LAN address at all (FB-D2 bind)", async () => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((aInfo) => aInfo !== undefined && aInfo.family === "IPv4" && !aInfo.internal)
    if (lan === undefined) {
      console.warn("· fs-browser: no non-loopback IPv4 interface — the bind is checked by the URL only")
      return
    }
    // Raw TCP, not fetch: fetch would go through HTTP_PROXY for a non-loopback host and report the
    // proxy's answer instead of the socket's.
    const outcome = await new Promise<string>((aResolve) => {
      const socket = connect({ host: lan.address, port: browser.port })
      const done = (aWhat: string): void => {
        socket.destroy()
        aResolve(aWhat)
      }
      socket.setTimeout(3000, () => done("timeout"))
      socket.once("connect", () => done("connected"))
      socket.once("error", (aError: NodeJS.ErrnoException) => done(aError.code ?? "error"))
    })
    expect({ address: lan.address, connected: outcome === "connected" }).toEqual({ address: lan.address, connected: false })
  })
})

// OG1.2 (origin-guard, OG-D5, F-0105): тот же охранник, что у каркаса сервера хоста
// (`foreignRequestRefusal`, HostKitCore/server/loopback.ts), — на КАЖДОМ маршруте, чтения и
// предварительный запрос включительно. До OG1.2 чтения не охранялись и отвечали `CORS *`: страница
// любого сайта, узнавшая порт, читала списки папок машины.
describe("foreign pages and host names (OG1.2, F-0105)", () => {
  const readUrls = (): string[] => [
    `${browser.url}/fs/roots?provider=${LOCAL_FS_PROVIDER_ID}`,
    `${browser.url}/fs/list?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(treeRoot)}`,
    `${browser.url}/fs/stat?provider=${LOCAL_FS_PROVIDER_ID}&path=${q(join(treeRoot, "clip.wav"))}`,
    `${browser.url}/fs/clientlog?msg=hello`,
  ]

  test("a page from another site may not READ: 403 «not-loopback», no CORS grant", async () => {
    for (const origin of ["https://example.com", "http://evil.test:3392", "null", "http://127.0.0.1.example.com"]) {
      for (const url of readUrls()) {
        const res = await fetch(url, { headers: { origin } })
        const label = `${origin} ${new URL(url).pathname}`
        expect(`${label}: ${res.status}`).toBe(`${label}: 403`)
        expect({ label, cors: res.headers.get("access-control-allow-origin") }).toEqual({ label, cors: null })
        expect(((await res.json()) as RefusalBody).reason).toBe(FS_NOT_LOOPBACK_REASON)
      }
    }
  })

  test("its preflight is refused too: 403, no CORS grant", async () => {
    const preflight = await fetch(`${browser.url}/fs/mkdir`, { method: "OPTIONS", headers: { origin: "https://example.com" } })
    expect(preflight.status).toBe(403)
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("a loopback page on any port READS, with its own Origin reflected", async () => {
    for (const origin of ["http://localhost:9000", "http://127.0.0.1:3391", "http://[::1]:3300"]) {
      for (const url of readUrls()) {
        const res = await fetch(url, { headers: { origin } })
        const label = `${origin} ${new URL(url).pathname}`
        expect(`${label}: ${res.status}`).toBe(`${label}: 200`)
        expect({ label, cors: res.headers.get("access-control-allow-origin") }).toEqual({ label, cors: origin })
      }
    }
  })

  test("a foreign Host name (DNS rebinding) is refused on reads and the write — the handler the server runs", async () => {
    const handler = createFsBrowserHandler(registry)
    for (const host of ["evil.test:3391", "rebind.test"]) {
      for (const url of readUrls()) {
        const refused = await handler(new Request(url, { headers: { host } }), "127.0.0.1")
        const label = `${host} ${new URL(url).pathname}`
        expect(`${label}: ${refused.status}`).toBe(`${label}: 403`)
        expect(((await refused.json()) as RefusalBody).reason).toBe(FS_NOT_LOOPBACK_REASON)
      }
      const write = await handler(new Request(mkdirUrl(treeRoot, "via-rebind"), { method: "POST", headers: { host } }), "127.0.0.1")
      expect({ host, status: write.status }).toEqual({ host, status: 403 })
    }
    expect(existsSync(join(treeRoot, "via-rebind"))).toBe(false)

    // Teeth: the same handler and request with the server's own host name — answered.
    const own = await handler(new Request(readUrls()[0] ?? "", { headers: { host: `127.0.0.1:${browser.port}` } }), "127.0.0.1")
    expect(own.status).toBe(200)
  })
})

describe("isLoopbackOrigin (NP7.16 write gate)", () => {
  test("pages served from this machine pass; any other site — and a look-alike name — does not", () => {
    for (const origin of ["http://localhost:9000", "http://127.0.0.1:3300", "http://[::1]:3300", "http://127.5.6.7"]) {
      expect({ origin, ok: isLoopbackOrigin(origin) }).toEqual({ origin, ok: true })
    }
    for (const origin of ["https://example.com", "http://192.168.1.20:9000", "http://127.0.0.1.example.com", "http://localhost.example.com", "null", ""]) {
      expect({ origin, ok: isLoopbackOrigin(origin) }).toEqual({ origin, ok: false })
    }
  })
})

describe("isLoopbackAddress (FB-D2 gate)", () => {
  test("accepts loopback forms and rejects LAN/remote", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("::1")).toBe(true)
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("192.168.1.20")).toBe(false)
    expect(isLoopbackAddress("10.0.0.5")).toBe(false)
    expect(isLoopbackAddress(null)).toBe(false)
  })
})
