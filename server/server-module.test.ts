// ЗАМКИ GCY3.6 (план gnauralcity, GCY-D25): СЕРВЕРНЫЙ МОДУЛЬ КОМПОНЕНТА — `createGnauralServerModule`.
//
// L2 — «пути D25 обслуживает модуль». Ручки компонента (`/api/audio/*`, `/api/project-settings`,
// `/api/new-project-defaults`, `/api/projects*`, `/api/fs/info`, `/api/ui-diag`) отвечает модуль, всё
// прочее — `null`: ручки хоста (логи и архив MindWave), админ-ручки каркаса, хвост 404 для `/api` (он с
// GCY3.6 у каркаса, HostKitCore/server/start.ts) и статика. Модуль, ответивший на чужой путь, съел бы ручки
// соседнего модуля; модуль, промолчавший на свой, отдал бы его хвосту 404. Ответы на отказах — побайтно те,
// что отдавал `MindWaveCore/server/server.ts` до переезда (тексты ручек не менялись, GCY-D12).
//
// L3 — «события сессии». Подписчики загрузки расписания (у MindWave — архив сеансов) получают СЫРОЕ
// событие движка раньше, чем клиентам уходит слитое с секцией голосов `audio_schedule_loaded`; отписка
// работает; прочие события сессии уходят в канал текстом `JSON.stringify` (как `toJson` хоста).
//
// Без сети и без звука: модуль зовётся через свой `fetch` с поддельным сервером (адрес клиента), сессия —
// настоящая, на месте `Bun.spawn` фальшивый движок (`gnaural-fake-engine.ts`). Корень данных, каталог
// рантайма, заборчик и каталог диагностики — во временном каталоге: модуль не трогает ни
// `%LOCALAPPDATA%`, ни `server/var` хоста.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { HostServerInstance } from "../../HostKitCore/server/start"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import { EXAMPLES_ROOT, installFakeEngine, waitFor, type FakeEngine } from "./gnaural-fake-engine"
import { createGnauralSettingsStore } from "./gnaural-settings"
import { checkNewProjectDefaults } from "./noname-template"
import type { AudioScheduleLoadedEvent } from "./protocol"
import { createGnauralServerModule, type GnauralServerModule } from "./server-module"

const root = mkdtempSync(join(tmpdir(), "gcy36-module-"))
const runtimeDir = join(root, "runtime")
const diagnosticsDir = join(root, "diag")
const filesDir = join(root, "files")
const userDataRoot = join(root, "userdata")
for (const dir of [runtimeDir, diagnosticsDir, filesDir, userDataRoot]) mkdirSync(dir, { recursive: true })
cpSync(join(EXAMPLES_ROOT, "circle"), join(filesDir, "circle"), { recursive: true })
const FIXTURE = join(filesDir, "circle", "circle.gnaural")

const published: string[] = []
let gnaural: GnauralServerModule

beforeAll(() => {
  // Хранилище настроек — как его отдаёт хост (GCY-D24): корень данных уже указывает во временный каталог,
  // иначе модуль посчитал бы кэш от %LOCALAPPDATA%.
  const settings = createGnauralSettingsStore({ runtimeDir, checkNewProjectDefaults })
  settings.write({ userDataRoot, newProjectDefaults: null })
  gnaural = createGnauralServerModule({
    runtimeDir,
    diagnosticsDir,
    userDataRootName: "GnauralModuleTest",
    writeFenceRoot: filesDir,
    dev: false,
    publish: (aText) => {
      published.push(aText)
    },
    settings,
  })
})

afterAll(async () => {
  await gnaural?.dispose?.()
  rmSync(root, { recursive: true, force: true })
})

const serverFrom = (aAddress: string): HostServerInstance =>
  ({ requestIP: () => ({ address: aAddress, family: "IPv4", port: 50000 }) }) as unknown as HostServerInstance

const LOOPBACK = serverFrom("127.0.0.1")

const call = async (
  aMethod: string,
  aPath: string,
  aBody?: unknown,
  aServer: HostServerInstance = LOOPBACK,
): Promise<Response | null> => {
  const init: RequestInit = { method: aMethod }
  if (aBody !== undefined) {
    init.body = typeof aBody === "string" ? aBody : JSON.stringify(aBody)
    init.headers = { "content-type": "application/json" }
  }
  const fetch = gnaural.fetch
  if (fetch === undefined) throw new Error("у модуля нет fetch")
  return await fetch(new Request(`http://127.0.0.1:3391${aPath}`, init), aServer)
}

const answer = async (aMethod: string, aPath: string, aBody?: unknown): Promise<string> => {
  const response = await call(aMethod, aPath, aBody)
  if (response === null) return `${aMethod} ${aPath} → null`
  return `${aMethod} ${aPath} → ${response.status} ${await response.text()}`
}

describe("L2: пути D25 обслуживает модуль, чужие — null", () => {
  test("форма модуля: имя, fetch, dispose и (GCY3.7) ws с заявкой; временного моста нет", () => {
    expect(gnaural.name).toBe("gnaural")
    expect(typeof gnaural.fetch).toBe("function")
    expect(typeof gnaural.dispose).toBe("function")
    expect(typeof gnaural.ws.claims).toBe("function")
    expect(typeof gnaural.ws.open).toBe("function")
    expect(typeof gnaural.ws.message).toBe("function")
    expect(typeof gnaural.ws.close).toBe("function")
    expect(typeof gnaural.api.onTransportCommand).toBe("function")
    expect("bridge" in gnaural).toBe(false)
    expect(gnaural.fsBrowserUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
  })

  test("отказы ручек компонента — побайтно прежние (те же тексты, что были в server.ts)", async () => {
    const answers = []
    for (const [method, path, body] of [
      ["GET", "/api/projects/info?id=nope-0123abcd"],
      ["GET", "/api/projects/undo-log?id=nope-0123abcd"],
      ["GET", "/api/projects/undo-log/append"],
      ["POST", "/api/projects/undo-log/append", {}],
      ["POST", "/api/projects/undo-log/append", "{nope"],
      ["POST", "/api/projects/rename", {}],
      ["POST", "/api/projects/reveal", { id: "nope-0123abcd" }],
      ["PUT", "/api/projects"],
      ["DELETE", "/api/audio/cache"],
      ["GET", "/api/audio/file"],
      ["GET", "/api/audio/file?format=mp3&path=x"],
      ["GET", "/api/audio/schedule"],
      ["GET", "/api/audio/clip-summary"],
      ["GET", "/api/audio/clip-summary?path=x.txt"],
      ["GET", `/api/audio/clip-summary?path=${encodeURIComponent(FIXTURE)}`],
      ["POST", "/api/audio/clip-summary"],
      // pcm-viz PCV3.3 (PCV-D21): уровни набора голосов — только расписание и только непустой набор.
      ["GET", "/api/audio/solo-levels?solo=1"],
      ["GET", `/api/audio/solo-levels?path=${encodeURIComponent(FIXTURE)}`],
      ["GET", `/api/audio/solo-levels?path=${encodeURIComponent(FIXTURE)}&solo=a,1`],
      ["GET", "/api/audio/solo-levels?path=x.txt&solo=1"],
      ["POST", "/api/audio/solo-levels"],
      ["POST", "/api/audio/voice-mute", { path: "x", items: [] }],
      ["POST", "/api/audio/voice-mute", { path: "x", items: [{ voiceIndex: -1, muted: true }] }],
      ["POST", "/api/audio/schedule/voice-state", {}],
      ["GET", "/api/audio/editor"],
      ["POST", "/api/audio/editor/save", {}],
      ["POST", "/api/audio/editor/validate", {}],
      ["DELETE", "/api/ui-diag"],
      ["PUT", "/api/ui-diag", { recording: false }],
      ["PATCH", "/api/project-settings", {}],
      ["GET", "/api/new-project-defaults"],
      ["POST", "/api/new-project-defaults"],
    ] as const) {
      answers.push(await answer(method, path, body))
    }
    expect(answers).toEqual([
      "GET /api/projects/info?id=nope-0123abcd → 404 {\"error\":\"Project not found\"}",
      "GET /api/projects/undo-log?id=nope-0123abcd → 404 {\"error\":\"Project not found\"}",
      "GET /api/projects/undo-log/append → 405 {\"error\":\"Method not allowed\"}",
      "POST /api/projects/undo-log/append → 400 {\"error\":\"id must be provided as a string\"}",
      "POST /api/projects/undo-log/append → 400 {\"error\":\"Invalid JSON body\"}",
      "POST /api/projects/rename → 400 {\"error\":\"id and newName must be provided as strings\"}",
      "POST /api/projects/reveal → 404 {\"error\":\"Project not found\"}",
      "PUT /api/projects → 405 {\"error\":\"Method not allowed\"}",
      "DELETE /api/audio/cache → 400 {\"error\":\"DELETE requires one of: all=1, source, or cacheFile\"}",
      "GET /api/audio/file → 400 {\"error\":\"path query parameter is required\"}",
      "GET /api/audio/file?format=mp3&path=x → 400 {\"error\":\"format must be wav or flac\"}",
      "GET /api/audio/schedule → 400 {\"error\":\"path query parameter is required\"}",
      "GET /api/audio/clip-summary → 400 {\"error\":\"path query parameter is required\"}",
      "GET /api/audio/clip-summary?path=x.txt → 403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}",
      `GET /api/audio/clip-summary?path=${encodeURIComponent(FIXTURE)} → 400 {\"error\":\"clip summary is for audio clips (.wav, .flac), not schedules\"}`,
      "POST /api/audio/clip-summary → 405 {\"error\":\"Method not allowed\"}",
      "GET /api/audio/solo-levels?solo=1 → 400 {\"error\":\"path query parameter is required\"}",
      `GET /api/audio/solo-levels?path=${encodeURIComponent(FIXTURE)} → 400 {\"error\":\"solo query parameter must be a non-empty list of voice ids\"}`,
      `GET /api/audio/solo-levels?path=${encodeURIComponent(FIXTURE)}&solo=a,1 → 400 {\"error\":\"solo query parameter must be a non-empty list of voice ids\"}`,
      "GET /api/audio/solo-levels?path=x.txt&solo=1 → 403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}",
      "POST /api/audio/solo-levels → 405 {\"error\":\"Method not allowed\"}",
      "POST /api/audio/voice-mute → 200 {\"applied\":0}",
      "POST /api/audio/voice-mute → 400 {\"error\":\"items must be {voiceIndex: int >= 0, muted: boolean}\"}",
      "POST /api/audio/schedule/voice-state → 400 {\"error\":\"path and integer voiceId are required\"}",
      "GET /api/audio/editor → 400 {\"error\":\"path query parameter is required\"}",
      "POST /api/audio/editor/save → 400 {\"error\":\"path, content, and expectedModifiedAtMs are required\"}",
      "POST /api/audio/editor/validate → 400 {\"error\":\"path and content are required\"}",
      "DELETE /api/ui-diag → 405 {\"error\":\"Method not allowed\"}",
      "PUT /api/ui-diag → 409 {\"error\":\"The trail is always on here\"}",
      "PATCH /api/project-settings → 400 {\"error\":\"userDataRoot must be provided as a string\"}",
      "GET /api/new-project-defaults → 200 {\"defaults\":null}",
      "POST /api/new-project-defaults → 405 {\"error\":\"Method not allowed\"}",
    ])
  })

  test("успешные ответы семей D25: проекты, настройки, кэш, fs/info, след ui-diag", async () => {
    expect(await answer("GET", "/api/projects")).toBe("GET /api/projects → 200 {\"projects\":[]}")

    const settings = await call("GET", "/api/project-settings")
    expect(settings?.status).toBe(200)
    expect(await settings?.json()).toEqual({ userDataRoot, effectiveUserDataRoot: userDataRoot })

    const cache = await call("GET", "/api/audio/cache")
    expect(cache?.status).toBe(200)
    expect(cache?.headers.get("content-type")).toBe("application/json; charset=utf-8")

    const info = await call("GET", "/api/fs/info")
    expect(info?.status).toBe(200)
    expect(await info?.json()).toEqual({ available: true, url: gnaural.fsBrowserUrl, providers: ["local"], platform: process.platform })

    // След пишется в каталог диагностики, который дал хост (GCY-D26), — не в server/var хоста.
    expect(await answer("POST", "/api/ui-diag", { lines: ["gcy36-l2 trail line"] })).toBe("POST /api/ui-diag → 200 {\"written\":1}")
    // Дозапись в лог идёт цепочкой без ожидания (ui-diag-log.ts) — ждём условие, а не время.
    const trail = join(diagnosticsDir, "ui-diag.log")
    await waitFor(() => existsSync(trail) && readFileSync(trail, "utf8").includes("gcy36-l2 trail line"), "строка следа дописана в каталог диагностики модуля")
  })

  test("чужие пути — null: логи и архив хоста, админ-ручки каркаса, неизвестный /api (хвост 404 — у каркаса), статика", async () => {
    const foreign = [
      ["GET", "/api/logs"],
      ["GET", "/api/logs/1"],
      ["GET", "/api/logs/1/events"],
      ["GET", "/api/logs/1/chart"],
      ["GET", "/api/log-settings"],
      ["PATCH", "/api/log-settings"],
      ["GET", "/api/admin/bun-actions"],
      ["POST", "/api/admin/bun-actions/restart-bun"],
      ["GET", "/api"],
      ["GET", "/api/nope"],
      ["GET", "/api/audio/nope"],
      ["GET", "/api/audio/schedule/nope"],
      ["GET", "/api/projects/a/b/c"],
      ["GET", "/api/fs"],
      ["GET", "/api/fs/info/x"],
      ["GET", "/"],
      ["GET", "/index.html"],
      ["GET", "/apix"],
    ] as const
    const answers = []
    for (const [method, path] of foreign) answers.push(await answer(method, path))
    expect(answers).toEqual(foreign.map(([method, path]) => `${method} ${path} → null`))
  })

  test("loopback-охранник: чужой адрес не видит файловый браузер и байты файлов; прочие ручки отвечают", async () => {
    const lan = serverFrom("192.168.1.20")
    const info = await call("GET", "/api/fs/info", undefined, lan)
    expect(await info?.text()).toBe("{\"available\":false,\"url\":null,\"providers\":[]}")
    for (const path of ["/api/audio/file?path=x", "/api/audio/schedule?path=x", "/api/audio/clip-summary?path=x", "/api/audio/solo-levels?path=x&solo=1"]) {
      const response = await call("GET", path, undefined, lan)
      expect(`${path} → ${response?.status} ${await response?.text()}`)
        .toBe(`${path} → 403 {"error":"Audio file access is restricted to same-machine (loopback) callers"}`)
    }
    expect((await call("GET", "/api/projects", undefined, lan))?.status).toBe(200)
  })

  // F-0099 (QA-I80, LGT-D2): охранник узнаёт ручку тем же разбором пути в сегменты, что и маршрутизатор.
  // Пока он сравнивал `url.pathname` строкой, лишний слэш вёл к той же ручке мимо него: чужой адрес получал
  // байты файла вместо 403. Здесь — настоящий WAV в корне доступа, чтобы обход был виден по ответу.
  test("F-0099: лишние слэши не обходят охранник — чужому адресу 403 на любом написании, loopback — как по точному пути", async () => {
    const wav = Buffer.alloc(52)
    wav.write("RIFF", 0); wav.writeUInt32LE(44, 4); wav.write("WAVE", 8); wav.write("fmt ", 12)
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24)
    wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(8, 40)
    const wavPath = join(filesDir, "f0099.wav")
    writeFileSync(wavPath, wav)
    const spellings = (aRoute: string): string[] => [
      `/api/${aRoute}`,
      `/api/${aRoute}/`,
      `/api/${aRoute}//`,
      `/api/${aRoute.replace("/", "//")}`,
      `/api//${aRoute}`,
      `//api/${aRoute}`,
    ]
    const lan = serverFrom("192.168.1.20")
    const show = async (aResponse: Response | null): Promise<string> => {
      if (aResponse === null) return "null"
      const type = aResponse.headers.get("content-type") ?? ""
      const body = type.startsWith("audio/") ? `<${(await aResponse.arrayBuffer()).byteLength} bytes ${type}>` : await aResponse.text()
      return `${aResponse.status} ${body}`
    }
    const guarded = "403 {\"error\":\"Audio file access is restricted to same-machine (loopback) callers\"}"
    const cases = [
      { route: "audio/file", query: `?path=${encodeURIComponent(wavPath)}`, lan: guarded, loopback: "200 <52 bytes audio/wav>" },
      { route: "audio/schedule", query: `?path=${encodeURIComponent(join(filesDir, "f0099.gnaural"))}`, lan: guarded, loopback: "404 {\"error\":\"Audio file not found\"}" },
      // pcm-viz PCV1.1 (PCV-D3): сводка клипа отдаёт данные файла — она за тем же охранником.
      { route: "audio/clip-summary", query: `?path=${encodeURIComponent(join(filesDir, "pcv11-absent.wav"))}`, lan: guarded, loopback: "404 {\"error\":\"Audio file not found\"}" },
      // pcm-viz PCV3.3 (PCV-D21): уровни набора голосов — огибающая звука расписания, за тем же охранником.
      { route: "audio/solo-levels", query: `?path=${encodeURIComponent(join(filesDir, "pcv33-absent.gnaural"))}&solo=1`, lan: guarded, loopback: "404 {\"error\":\"Audio file not found\"}" },
      {
        route: "fs/info",
        query: "",
        lan: "200 {\"available\":false,\"url\":null,\"providers\":[]}",
        loopback: `200 {"available":true,"url":"${gnaural.fsBrowserUrl}","providers":["local"],"platform":"${process.platform}"}`,
      },
    ]
    const actual: string[] = []
    const expected: string[] = []
    for (const { route, query, lan: lanAnswer, loopback: loopbackAnswer } of cases) {
      for (const path of spellings(route)) {
        actual.push(`LAN ${path} → ${await show(await call("GET", `${path}${query}`, undefined, lan))}`)
        expected.push(`LAN ${path} → ${lanAnswer}`)
        actual.push(`loopback ${path} → ${await show(await call("GET", `${path}${query}`))}`)
        expected.push(`loopback ${path} → ${loopbackAnswer}`)
      }
    }
    expect(actual).toEqual(expected)
  })

  test("публичный API: корни доступа — заборчик хоста; статус сессии — простой", async () => {
    expect(await gnaural.api.getAccessRoots()).toEqual([filesDir])
    expect(gnaural.api.getStatus().transportState).toBe("idle")
    expect(gnaural.api.getLoadedSchedule()).toBeNull()
  })
})

describe("L3: события сессии — подписчики загрузки расписания раньше публикации", () => {
  let engine: FakeEngine | null = null
  afterEach(() => {
    // Упавший посреди тест оставил бы живой фальшивый процесс — и dispose модуля ждал бы его выхода вечно.
    engine?.killProcess()
    engine?.restore()
    engine = null
  })

  const SCHEDULE = {
    title: "gcy36", author: "l3", description: "d", totalTimeSec: 10, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 0, voices: [],
  }

  test("сырое событие — подписчику первым; клиенту — одно слитое audio_schedule_loaded; отписка работает", async () => {
    engine = installFakeEngine()
    engine.openAckGate()
    configureDiagnosticsDir(diagnosticsDir)

    const order: string[] = []
    const seen: AudioScheduleLoadedEvent[] = []
    const scheduleLoadedPublished = (): string[] =>
      published.filter((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_schedule_loaded")
    const unsubscribe = gnaural.api.onScheduleLoaded((aEvent) => {
      seen.push(aEvent)
      order.push(`listener (опубликовано schedule_loaded: ${scheduleLoadedPublished().length})`)
    })

    published.length = 0
    await gnaural.api.start(FIXTURE, [filesDir])
    engine.emitLoadedSchedule(FIXTURE, SCHEDULE)
    await waitFor(() => scheduleLoadedPublished().length === 1, "слитое audio_schedule_loaded опубликовано")
    order.push(`publish (опубликовано schedule_loaded: ${scheduleLoadedPublished().length})`)

    expect(order).toEqual(["listener (опубликовано schedule_loaded: 0)", "publish (опубликовано schedule_loaded: 1)"])
    expect(seen.length).toBe(1)
    expect(seen[0]!.type).toBe("audio_schedule_loaded")
    expect(seen[0]!.filePath).toBe(FIXTURE)
    expect(seen[0]!.schedule.title).toBe("gcy36")
    expect(typeof seen[0]!.loadedAtMs).toBe("number")

    // Каждое событие ушло текстом JSON.stringify — тем же, что давал toJson хоста.
    for (const text of published) {
      expect(JSON.stringify(JSON.parse(text))).toBe(text)
    }
    const merged = JSON.parse(scheduleLoadedPublished()[0]!) as AudioScheduleLoadedEvent
    expect(merged.filePath).toBe(FIXTURE)
    expect(merged.schedule.title).toBe("gcy36")
    expect(published.some((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_status")).toBe(true)

    // Отписка: следующая загрузка слушателю не приходит, клиентам — приходит.
    unsubscribe()
    engine.emitLoadedSchedule(FIXTURE, { ...SCHEDULE, title: "second" })
    await waitFor(() => scheduleLoadedPublished().length === 2, "второе audio_schedule_loaded опубликовано")
    expect(seen.length).toBe(1)

    gnaural.api.stop()
    await waitFor(
      () => published.some((aText) => {
        const event = JSON.parse(aText) as { type?: string; transportState?: string }
        return event.type === "audio_status" && event.transportState === "idle"
      }),
      "сессия вернулась в простой",
    )
    // Фальшивый движок на `quit` сам не умирает: добиваем его, иначе dispose модуля в afterAll ждал бы
    // выхода процесса вечно (`GnauralSession.dispose` ждёт `exited`).
    const exitsBefore = published.filter((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_exit").length
    engine.killProcess()
    await waitFor(
      () => published.filter((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_exit").length > exitsBefore,
      "процесс фальшивого движка завершён",
    )
  })
})

// GCY3.7 (GCY-D25), замок L-W3 (проводка модуля): ws-часть модуля смонтирована на ТЕХ ЖЕ экземплярах, что и
// публичный API, и команды транспорта из ws доходят до подписчиков `api.onTransportCommand` — синхронно,
// раньше движка; вызовы самого API командами не считаются. Поведение веток по отдельности — server-ws.test.ts.
describe("L-W3: ws модуля и подписка на команды транспорта", () => {
  let engine: FakeEngine | null = null
  afterEach(() => {
    engine?.killProcess()
    engine?.restore()
    engine = null
  })

  const sent: string[] = []
  const socket = {
    data: { kind: "ui", clientIp: "127.0.0.1" },
    send: (aText: string) => {
      sent.push(aText)
    },
  } as unknown as Parameters<GnauralServerModule["ws"]["message"]>[0]

  test("заявка модуля — его годные команды и спектрограмма; ЭЭГ-режимы и негодное — не его", () => {
    expect(gnaural.ws.claims({ type: "audio_stop" })).toBe(true)
    expect(gnaural.ws.claims({ type: "spectrogram:close", requestId: "r" })).toBe(true)
    expect(gnaural.ws.claims({ type: "audio_alpha_relaxation_stop" })).toBe(false)
    expect(gnaural.ws.claims({ type: "audio_start", filePath: "" })).toBe(false)
    expect(gnaural.ws.claims({ type: "replay_stop" })).toBe(false)
  })

  test("open шлёт статус сессии модуля; audio_start/audio_stop по ws — подписчику, синхронно и раньше движка; API — не команда", async () => {
    engine = installFakeEngine()
    engine.openAckGate()
    configureDiagnosticsDir(diagnosticsDir)

    sent.length = 0
    published.length = 0
    gnaural.ws.open(socket)
    expect(sent).toEqual([JSON.stringify(gnaural.api.getStatus())])

    const heard: string[] = []
    const unsubscribe = gnaural.api.onTransportCommand((aCommand) => {
      heard.push(`${aCommand} (команд движку: ${engine!.commands().length})`)
    })

    const starting = gnaural.ws.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE }))
    // Синхронно: подписчик услышал команду, пока обработчик ещё не дошёл до своего первого `await`.
    expect(heard).toEqual(["start (команд движку: 0)"])
    await starting
    await waitFor(() => engine!.commands().includes("load"), "движок получил load")

    const stopping = gnaural.ws.message(socket, JSON.stringify({ type: "audio_stop" }))
    expect(heard.length).toBe(2)
    expect(heard[1]!.startsWith("stop ")).toBe(true)
    await stopping
    await waitFor(() => engine!.commands().includes("stop"), "движок получил stop")

    // Вызовы публичного API — не команды транспорта: подписчик их не слышит.
    // Запуск от API доходит до движка `load`-ом ИЛИ одним `start`: если ack на первый `load` успел раньше
    // ws-стопа, файл у движка уже загружен и сессия идёт быстрой веткой `canStartLoadedFileDirectly`, где
    // `load` слать нельзя. Какая ветка — решает момент доставки ack-а, а не проверяемое правило (F-0119:
    // под Bun 1.4.5 ack приходит раньше, и ожидание именно `load` краснело 3/3). Считаются только команды
    // после снимка — до вызова API их там нет, проверка сама собой не проходит.
    const commandsBefore = engine.commands().length
    await gnaural.api.start(FIXTURE, [filesDir])
    await waitFor(
      () => engine!.commands().slice(commandsBefore).some((aCommand) => aCommand === "load" || aCommand === "start"),
      "движок получил запуск от API (load или start быстрой ветки)",
    )
    gnaural.api.stop()
    expect(heard.length).toBe(2)

    unsubscribe()
    await gnaural.ws.message(socket, JSON.stringify({ type: "audio_stop" }))
    expect(heard.length).toBe(2)

    gnaural.ws.close(socket)
    await waitFor(
      () => published.some((aText) => {
        const event = JSON.parse(aText) as { type?: string; transportState?: string }
        return event.type === "audio_status" && event.transportState === "idle"
      }),
      "сессия вернулась в простой",
    )
    const exitsBefore = published.filter((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_exit").length
    engine.killProcess()
    await waitFor(
      () => published.filter((aText) => (JSON.parse(aText) as { type?: string }).type === "audio_exit").length > exitsBefore,
      "процесс фальшивого движка завершён",
    )
  })
})

// analysis-memory AMS1.2 (F-0131, AMS-D2, AMS-D4): ручка настройки памяти анализов спектра — модуль её отвечает,
// проверка формы строгая (400 со словами), ответ — из хранилища, запись — в файл настроек компонента.
describe("AMS1.2: /api/analysis-memory", () => {
  test("GET — умолчания; PUT вне границ — 400; PUT годного — 200 и файл; GET — записанное; прочие методы — 405", async () => {
    expect(await answer("GET", "/api/analysis-memory")).toBe(
      "GET /api/analysis-memory → 200 {\"analysisMemory\":{\"keepClosedShown\":false,\"budgetGb\":3}}",
    )
    const refusal = "400 {\"error\":\"analysis memory: budgetGb must be an integer from 1 to 64\"}"
    for (const budgetGb of [0, 65, 2.5, "10"]) {
      expect(await answer("PUT", "/api/analysis-memory", { analysisMemory: { keepClosedShown: false, budgetGb } })).toBe(
        `PUT /api/analysis-memory → ${refusal}`,
      )
    }
    expect(await answer("PUT", "/api/analysis-memory", { analysisMemory: { budgetGb: 4 } })).toBe(
      "PUT /api/analysis-memory → 400 {\"error\":\"analysis memory: keepClosedShown must be a boolean\"}",
    )
    expect(await answer("PUT", "/api/analysis-memory", {})).toBe(
      "PUT /api/analysis-memory → 400 {\"error\":\"analysis memory: settings must be an object\"}",
    )
    expect(await answer("PUT", "/api/analysis-memory", { analysisMemory: { keepClosedShown: true, budgetGb: 10 } })).toBe(
      "PUT /api/analysis-memory → 200 {\"analysisMemory\":{\"keepClosedShown\":true,\"budgetGb\":10}}",
    )
    const file = JSON.parse(readFileSync(join(runtimeDir, "var", "gnaural-settings.json"), "utf8")) as Record<string, unknown>
    expect(file.analysisMemory).toEqual({ keepClosedShown: true, budgetGb: 10 })
    expect(file.userDataRoot).toBe(userDataRoot) // корень не тронут
    expect(await answer("GET", "/api/analysis-memory")).toBe(
      "GET /api/analysis-memory → 200 {\"analysisMemory\":{\"keepClosedShown\":true,\"budgetGb\":10}}",
    )
    expect(await answer("POST", "/api/analysis-memory", {})).toBe("POST /api/analysis-memory → 405 {\"error\":\"Method not allowed\"}")
    // Вернуть умолчание: прочие тесты файла читают тот же стор.
    expect((await call("PUT", "/api/analysis-memory", { analysisMemory: { keepClosedShown: false, budgetGb: 3 } }))?.status).toBe(200)
  })
})
