// ЗАМКИ GCY3.7 (план gnauralcity, GCY-D25), L-W3: ws-ЧАСТЬ СЕРВЕРНОГО МОДУЛЯ (`server-ws.ts`) — аудио-команды и
// спектрограмма канала `/ws/ui`, переехавшие из диспетчера хоста MindWave.
//
// Что запирается, и почему каждое — по отдельности:
//   * ЗАЯВКА — по форме, а не по префиксу: годные аудио-команды компонента и годная спектрограмма — да;
//     ЭЭГ-режимы (протокол BodyMonitorCore), негодное `audio_*`, чужое — нет. Ошибись заявка в сторону
//     «да» — хост перестал бы отвечать `invalid-message` на негодное (T-83, S7) и обслуживать ЭЭГ-режимы.
//   * ПЕРЕВОРОТ `releaseTempFile` (F-0044): `audio_start`/`audio_stop` сообщают о команде транспорта
//     первой строкой ветки — после строки `[ui:ws]` и ДО `beginStart`/`stop`; остальные ветки — нет.
//   * СТРОКА ЛОГА `[ui:ws] <type>` — ровно одна на аудио-команду, до действия, и ни одной на спектрограмму:
//     по ней сценарии uitest (T-71…T-79, T-83) считают, что дошло до сервера.
//   * ОТКАЗ подписчика команды не гасится: клиенту `audio_error`, команда не исполняется.
//   * open — статус сессии; close — снимает подписку на расписание ИМЕННО этого сокета.
//   * ОКНО F-0042 (путь 5) у `audio_start` — теперь в модуле: стоп в том же тике отменяет запуск целиком.
//     Сквозной замок через каркас и хост — T-69 (`MindWaveCore/server/audio-start-cancel.test.ts`).
//
// Без звука и без сети: сессия — шпион или настоящая на фальшивом движке (`gnaural-fake-engine.ts`).

import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { HostSocket } from "../../HostKitCore/server/start"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import { FIXTURE_A, FIXTURE_B, makeHarness, restoreInstalledEngine, waitFor } from "./gnaural-fake-engine"
import type { GnauralSession } from "./gnaural-session"
import type { StartAbsenceClock } from "./page-absence"
import {
  createGnauralWsHandler,
  createTransportCommandHub,
  isGnauralWsMessage,
  type GnauralTransportCommand,
  type GnauralWsContext,
} from "./server-ws"

beforeAll(() => {
  // Спектрограмма пишет в общий журнальный след; без каталога запись — громкий отказ (GCY-D26).
  configureDiagnosticsDir(mkdtempSync(join(tmpdir(), "gcy37-server-ws-diag-")))
})

afterEach(() => {
  restoreInstalledEngine()
})

interface FakeSocket {
  readonly socket: HostSocket
  readonly sent: string[]
}

const fakeSocket = (aClientIp = "127.0.0.1"): FakeSocket => {
  const sent: string[] = []
  const socket = { data: { kind: "ui", clientIp: aClientIp }, send: (aText: string) => { sent.push(aText) } } as unknown as HostSocket
  return { socket, sent }
}

/** Шпион сессии и окружения: все вызовы — в одну упорядоченную ленту вместе со строками лога. */
const spyStand = (aOptions: {
  readonly onCommand?: (aCommand: GnauralTransportCommand) => void
  readonly transportState?: string
  readonly startPageAbsenceClock?: StartAbsenceClock
} = {}) => {
  const trace: string[] = []
  const session = {
    getStatus: () => ({ type: "audio_status", transportState: aOptions.transportState ?? "idle", renderState: "idle" }),
    beginStart: () => {
      trace.push("beginStart")
      return 7
    },
    start: async (aFilePath: string, aRoots?: readonly string[], aToken?: number, aStartedBy?: string, aStartSec?: number) => {
      trace.push(
        `start ${aFilePath} roots=${JSON.stringify(aRoots)} token=${String(aToken)} by=${String(aStartedBy)}` +
          (aStartSec === undefined ? "" : ` at=${aStartSec}`),
      )
    },
    stop: () => trace.push("stop"),
    pause: () => trace.push("pause"),
    resume: () => trace.push("resume"),
    seek: (aSec: number) => trace.push(`seek ${aSec}`),
    setVolume: (aLeft: number, aRight: number) => trace.push(`setVolume ${aLeft} ${aRight}`),
  } as unknown as GnauralSession
  const context: GnauralWsContext = {
    audioSession: session,
    getAudioAccessRoots: async () => ["R:\\roots"],
    scheduleWatcher: {
      watch: (aPath) => trace.push(`watch ${aPath}`),
      unwatch: (aPath) => trace.push(`unwatch ${aPath}`),
    },
    spectrogramWavCache: (() => { throw new Error("не должен зваться") }) as never,
    spectrogramTileCacheDir: "",
    spectrogramChunkCacheDir: "",
    projectVoiceMuteMap: async () => new Map(),
    projectTempDir: async () => null,
    fallbackDurationSec: () => null,
    startPageAbsenceClock: aOptions.startPageAbsenceClock,
    emitTransportCommand: (aCommand) => {
      trace.push(`emit ${aCommand}`)
      aOptions.onCommand?.(aCommand)
    },
  }
  return { trace, handler: createGnauralWsHandler(context) }
}

/** Перехват console.log на время вызова: строки — в ту же ленту. */
const withLog = async (aTrace: string[], aRun: () => Promise<void>): Promise<void> => {
  const realLog = console.log
  console.log = (...aArgs: unknown[]) => {
    aTrace.push(`log ${aArgs.join(" ")}`)
  }
  try {
    await aRun()
  } finally {
    console.log = realLog
  }
}

describe("L-W3: заявка модуля", () => {
  test("годные аудио-команды компонента и годная спектрограмма — заявлены", () => {
    for (const value of [
      { type: "audio_start", filePath: "x.gnaural" },
      { type: "audio_start", filePath: "x.gnaural", startSec: 0 },
      { type: "audio_start", filePath: "x.gnaural", startSec: 12.5 },
      { type: "audio_stop" },
      { type: "audio_pause" },
      { type: "audio_resume" },
      { type: "audio_seek", positionSec: 0 },
      { type: "audio_set_volume", left: 0, right: 1 },
      { type: "audio_subscribe_schedule", filePath: null },
      { type: "audio_page_closing" },
      { type: "spectrogram:open", requestId: "r" },
      { type: "spectrogram:close", requestId: "" },
    ]) {
      expect([value.type, isGnauralWsMessage(value)]).toEqual([value.type, true])
    }
  })

  test("ЭЭГ-режимы, негодное, чужое и не-записи — не заявлены (остаются хосту)", () => {
    for (const value of [
      { type: "audio_alpha_relaxation_start", durationMin: 1 },
      { type: "audio_alpha_relaxation_stop" },
      { type: "audio_sleep_drowse_start", durationMin: 1 },
      { type: "audio_sleep_drowse_stop" },
      { type: "audio_start", filePath: "" },
      { type: "audio_start", filePath: "x.gnaural", startSec: -1 },
      { type: "audio_start", filePath: "x.gnaural", startSec: "3" },
      { type: "audio_start", filePath: "x.gnaural", startSec: null },
      { type: "audio_seek", positionSec: -1 },
      { type: "audio_set_volume", left: 2, right: 0 },
      { type: "audio_subscribe_schedule", filePath: "" },
      { type: "audio_nope" },
      { type: "spectrogram:open" },
      { type: "replay_stop" },
      { type: "bodymonitor_stdio_start" },
      { type: "ui_echo", requestId: "" },
      null,
      [],
      "audio_stop",
    ]) {
      expect([JSON.stringify(value), isGnauralWsMessage(value)]).toEqual([JSON.stringify(value), false])
    }
  })

  test("ws-часть заявляет именно этим предикатом", () => {
    expect(spyStand().handler.claims).toBe(isGnauralWsMessage)
  })
})

describe("L-W3: ветки аудио-команд — порядок побочных эффектов", () => {
  test("audio_start: лог → команда транспорта → beginStart → start с корнями, токеном и «client» (ET-D20)", async () => {
    const { trace, handler } = spyStand()
    const { socket, sent } = fakeSocket()
    await withLog(trace, () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: "C:\\a.gnaural" })))
    expect(trace).toEqual([
      "log [ui:ws] audio_start",
      "emit start",
      "beginStart",
      "start C:\\a.gnaural roots=[\"R:\\\\roots\"] token=7 by=client",
    ])
    expect(sent).toEqual([])
  })

  test("ET3.4 (ET-D3): audio_start с позицией вкладки — startSec доходит до start пятым доводом", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog(trace, () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: "C:\\b.gnaural", startSec: 42 })))
    expect(trace.at(-1)).toBe("start C:\\b.gnaural roots=[\"R:\\\\roots\"] token=7 by=client at=42")
  })

  test("audio_start: команда транспорта и beginStart — синхронно, до первого await обработчика", () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    const realLog = console.log
    console.log = () => undefined
    try {
      void handler.message(socket, JSON.stringify({ type: "audio_start", filePath: "C:\\a.gnaural" }))
    } finally {
      console.log = realLog
    }
    expect(trace).toEqual(["emit start", "beginStart"])
  })

  test("audio_stop: лог → команда транспорта → stop", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog(trace, () => handler.message(socket, JSON.stringify({ type: "audio_stop" })))
    expect(trace).toEqual(["log [ui:ws] audio_stop", "emit stop", "stop"])
  })

  test("pause, resume, seek, set_volume, subscribe — без команды транспорта, строка лога одна", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog(trace, async () => {
      await handler.message(socket, JSON.stringify({ type: "audio_pause" }))
      await handler.message(socket, JSON.stringify({ type: "audio_resume" }))
      await handler.message(socket, JSON.stringify({ type: "audio_seek", positionSec: 3 }))
      await handler.message(socket, JSON.stringify({ type: "audio_set_volume", left: 0.5, right: 0.25 }))
      await handler.message(socket, JSON.stringify({ type: "audio_subscribe_schedule", filePath: "C:\\s.gnaural" }))
    })
    expect(trace).toEqual([
      "log [ui:ws] audio_pause", "pause",
      "log [ui:ws] audio_resume", "resume",
      "log [ui:ws] audio_seek", "seek 3",
      "log [ui:ws] audio_set_volume", "setVolume 0.5 0.25",
      "log [ui:ws] audio_subscribe_schedule", "watch C:\\s.gnaural",
    ])
  })

  test("отказ подписчика команды не гасится: audio_error отправителю, команда не исполняется", async () => {
    const { trace, handler } = spyStand({ onCommand: () => { throw new Error("подписчик упал") } })
    const { socket, sent } = fakeSocket()
    await withLog(trace, () => handler.message(socket, JSON.stringify({ type: "audio_stop" })))
    expect(trace).toEqual(["log [ui:ws] audio_stop", "emit stop"])
    expect(sent).toEqual([JSON.stringify({ type: "audio_error", message: "подписчик упал" })])
  })

  test("спектрограмма: строки [ui:ws] нет, ответ — тому же сокету (не-loopback отвергнут)", async () => {
    const { trace, handler } = spyStand()
    const { socket, sent } = fakeSocket("192.168.1.5")
    await withLog(trace, () => handler.message(socket, JSON.stringify({ type: "spectrogram:open", requestId: "s1", filePath: "C:\\a.gnaural" })))
    expect(trace).toEqual([])
    expect(sent).toEqual([JSON.stringify({
      type: "spectrogram:error",
      requestId: "s1",
      error: "spectrogram access is restricted to same-machine (loopback) callers",
    })])
    handler.close(socket)
  })
})

describe("L-W3: открытие и закрытие сокета", () => {
  test("open шлёт статус сессии тому же сокету, побайтно JSON.stringify(getStatus())", () => {
    const { handler } = spyStand()
    const { socket, sent } = fakeSocket()
    handler.open(socket)
    expect(sent).toEqual([JSON.stringify({ type: "audio_status", transportState: "idle", renderState: "idle" })])
  })

  // ET1.1: замысел прежнего замка прежний — close снимает подписки ИМЕННО этого сокета, повторный close
  // ничего не делает. Менялась только семантика подписки: раньше второй путь ЗАМЕНЯЛ первый (снимался один
  // a2), теперь пути копятся, и close снимает все пути сокета в порядке подписки (a, затем a2).
  test("close снимает подписки на расписание именно этого сокета; повторный close — ничего", async () => {
    const { trace, handler } = spyStand()
    const a = fakeSocket()
    const b = fakeSocket()
    await withLog([], async () => {
      await handler.message(a.socket, JSON.stringify({ type: "audio_subscribe_schedule", filePath: "C:\\a.gnaural" }))
      await handler.message(b.socket, JSON.stringify({ type: "audio_subscribe_schedule", filePath: "C:\\b.gnaural" }))
      await handler.message(a.socket, JSON.stringify({ type: "audio_subscribe_schedule", filePath: "C:\\a2.gnaural" }))
    })
    trace.length = 0
    handler.close(a.socket)
    handler.close(a.socket)
    expect(trace).toEqual(["unwatch C:\\a.gnaural", "unwatch C:\\a2.gnaural"])
    handler.close(b.socket)
    expect(trace).toEqual(["unwatch C:\\a.gnaural", "unwatch C:\\a2.gnaural", "unwatch C:\\b.gnaural"])
  })

  test("подписчики хаба: по порядку подписки, отписка работает", () => {
    const hub = createTransportCommandHub()
    const heard: string[] = []
    const off1 = hub.subscribe((aCommand) => heard.push(`1 ${aCommand}`))
    hub.subscribe((aCommand) => heard.push(`2 ${aCommand}`))
    hub.emit("start")
    off1()
    hub.emit("stop")
    expect(heard).toEqual(["1 start", "2 start", "2 stop"])
  })
})

// ET1.1 (ET-D23): сокет наблюдает НЕСКОЛЬКО файлов (вкладки редактора). Подписка добавляет путь,
// `audio_unsubscribe_schedule` снимает один, `filePath: null` — все пути сокета, закрытие — все пути сокета.
describe("ET1.1: многопутевая подписка сокета на расписания", () => {
  const A = "C:\\p\\a.gnaural"
  const B = "C:\\p\\b.gnaural"
  const subscribe = (aHandler: ReturnType<typeof spyStand>["handler"], aSocket: HostSocket, aPath: string | null) =>
    aHandler.message(aSocket, JSON.stringify({ type: "audio_subscribe_schedule", filePath: aPath }))
  const unsubscribe = (aHandler: ReturnType<typeof spyStand>["handler"], aSocket: HostSocket, aPath: string) =>
    aHandler.message(aSocket, JSON.stringify({ type: "audio_unsubscribe_schedule", filePath: aPath }))

  test("два пути одного сокета наблюдаются оба, второй не снимает первый", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog(trace, async () => {
      await subscribe(handler, socket, A)
      await subscribe(handler, socket, B)
    })
    expect(trace).toEqual([
      "log [ui:ws] audio_subscribe_schedule", `watch ${A}`,
      "log [ui:ws] audio_subscribe_schedule", `watch ${B}`,
    ])
  })

  test("повтор подписки на тот же путь не удваивает наблюдение; одна отписка снимает его целиком", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, socket, A)
      await subscribe(handler, socket, A)
    })
    expect(trace).toEqual([`watch ${A}`])
    await withLog([], () => unsubscribe(handler, socket, A))
    expect(trace).toEqual([`watch ${A}`, `unwatch ${A}`])
  })

  test("отписка снимает только свой путь; неизвестный путь — no-op; строка лога одна на отписку", async () => {
    const { trace, handler } = spyStand()
    const { socket } = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, socket, A)
      await subscribe(handler, socket, B)
    })
    trace.length = 0
    await withLog(trace, () => unsubscribe(handler, socket, A))
    expect(trace).toEqual(["log [ui:ws] audio_unsubscribe_schedule", `unwatch ${A}`])
    trace.length = 0
    await withLog(trace, async () => {
      await unsubscribe(handler, socket, A)
      await unsubscribe(handler, socket, "C:\\p\\never.gnaural")
    })
    expect(trace).toEqual(["log [ui:ws] audio_unsubscribe_schedule", "log [ui:ws] audio_unsubscribe_schedule"])
    // B осталась: закрытие снимает ровно её.
    trace.length = 0
    handler.close(socket)
    expect(trace).toEqual([`unwatch ${B}`])
  })

  test("отписка одного сокета не трогает наблюдение того же пути другим сокетом", async () => {
    const { trace, handler } = spyStand()
    const a = fakeSocket()
    const b = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, a.socket, A)
      await subscribe(handler, b.socket, A)
    })
    expect(trace).toEqual([`watch ${A}`, `watch ${A}`])
    await withLog([], () => unsubscribe(handler, b.socket, B))
    expect(trace).toEqual([`watch ${A}`, `watch ${A}`])
    await withLog([], () => unsubscribe(handler, b.socket, A))
    expect(trace).toEqual([`watch ${A}`, `watch ${A}`, `unwatch ${A}`])
  })

  test("filePath: null снимает ВСЕ пути этого сокета и не трогает чужой", async () => {
    const { trace, handler } = spyStand()
    const a = fakeSocket()
    const b = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, a.socket, A)
      await subscribe(handler, a.socket, B)
      await subscribe(handler, b.socket, A)
    })
    trace.length = 0
    await withLog([], () => subscribe(handler, a.socket, null))
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`])
    // Повтор — no-op; чужая подписка жива и снимается закрытием её сокета.
    await withLog([], () => subscribe(handler, a.socket, null))
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`])
    handler.close(a.socket)
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`])
    handler.close(b.socket)
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`, `unwatch ${A}`])
  })

  test("close снимает все пути этого сокета и не трогает чужой", async () => {
    const { trace, handler } = spyStand()
    const a = fakeSocket()
    const b = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, a.socket, A)
      await subscribe(handler, a.socket, B)
      await subscribe(handler, b.socket, B)
    })
    trace.length = 0
    handler.close(a.socket)
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`])
    handler.close(b.socket)
    expect(trace).toEqual([`unwatch ${A}`, `unwatch ${B}`, `unwatch ${B}`])
  })

  test.if(process.platform !== "linux")("releaseScheduleWatchers: путь в другом регистре снимается у ВСЕХ сокетов, прочие пути остаются", async () => {
    const { trace, handler } = spyStand()
    const a = fakeSocket()
    const b = fakeSocket()
    await withLog([], async () => {
      await subscribe(handler, a.socket, A)
      await subscribe(handler, a.socket, B)
      await subscribe(handler, b.socket, "C:\\P\\A.GNAURAL")
    })
    trace.length = 0
    handler.releaseScheduleWatchers("c:\\p\\a.gnaural")
    expect(trace).toEqual([`unwatch ${A}`, "unwatch C:\\P\\A.GNAURAL"])
    // Освобождённое не снимается повторно закрытием; остаток — только B первого сокета.
    handler.close(a.socket)
    handler.close(b.socket)
    expect(trace).toEqual([`unwatch ${A}`, "unwatch C:\\P\\A.GNAURAL", `unwatch ${B}`])
    // Неизвестный путь — no-op.
    handler.releaseScheduleWatchers("C:\\p\\none.gnaural")
    expect(trace.length).toBe(3)
  })

  test("заявка и гард: годная отписка заявлена, null / пусто / без пути / не строка — нет", () => {
    expect(isGnauralWsMessage({ type: "audio_unsubscribe_schedule", filePath: A })).toBe(true)
    for (const value of [
      { type: "audio_unsubscribe_schedule", filePath: null },
      { type: "audio_unsubscribe_schedule", filePath: "" },
      { type: "audio_unsubscribe_schedule", filePath: "   " },
      { type: "audio_unsubscribe_schedule" },
      { type: "audio_unsubscribe_schedule", filePath: 5 },
    ]) {
      expect([JSON.stringify(value), isGnauralWsMessage(value)]).toEqual([JSON.stringify(value), false])
    }
    // Форма `null` у подписки остаётся годной (замок гардов MindWave; смысл — «снять все»).
    expect(isGnauralWsMessage({ type: "audio_subscribe_schedule", filePath: null })).toBe(true)
  })
})

describe("L-W3: окно F-0042 (путь 5) у audio_start — в модуле", () => {
  const harnessHandler = () => {
    const harness = makeHarness()
    const handler = createGnauralWsHandler({
      audioSession: harness.session,
      getAudioAccessRoots: async () => [join(FIXTURE_A, "..")],
      scheduleWatcher: { watch: () => undefined, unwatch: () => undefined },
      spectrogramWavCache: (() => { throw new Error("не должен зваться") }) as never,
      spectrogramTileCacheDir: "",
      spectrogramChunkCacheDir: "",
      projectVoiceMuteMap: async () => new Map(),
      projectTempDir: async () => null,
      fallbackDurationSec: () => null,
      emitTransportCommand: () => undefined,
    })
    return { harness, handler }
  }

  test("контроль: без гонки запуск доходит до движка", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await withLog([], () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_A })))
    const deadline = Date.now() + 5000
    while (!harness.engine.commands().includes("load") && Date.now() < deadline) {
      await new Promise((aResolve) => setTimeout(aResolve, 5))
    }
    expect(harness.engine.commands()[0]).toBe("load")
  })

  test("стоп в том же тике отменяет запуск целиком: движку ничего, процесс не поднят", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await withLog([], async () => {
      const starting = handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_A }))
      const stopping = handler.message(socket, JSON.stringify({ type: "audio_stop" }))
      await Promise.allSettled([starting, stopping])
    })
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    expect(harness.engine.commands()).toEqual([])
    expect(harness.engine.spawnCount()).toBe(0)
    expect(harness.published()).not.toContain("loading")
    expect(harness.published()).not.toContain("playing")
  })
})

describe("ET1.3 (ET-D20): audio_status.startedBy — кто запустил движок", () => {
  const harnessHandler = () => {
    const harness = makeHarness()
    harness.engine.openAckGate()
    const handler = createGnauralWsHandler({
      audioSession: harness.session,
      getAudioAccessRoots: async () => [join(FIXTURE_A, "..", "..")],
      scheduleWatcher: { watch: () => undefined, unwatch: () => undefined },
      spectrogramWavCache: (() => { throw new Error("не должен зваться") }) as never,
      spectrogramTileCacheDir: "",
      spectrogramChunkCacheDir: "",
      projectVoiceMuteMap: async () => new Map(),
      projectTempDir: async () => null,
      fallbackDurationSec: () => null,
      emitTransportCommand: () => undefined,
    })
    return { harness, handler }
  }

  /** Последний опубликованный сессией audio_status. */
  const lastStatus = (aHarness: ReturnType<typeof makeHarness>) => {
    const statuses = aHarness.events().filter((aEvent) => aEvent.type === "audio_status")
    return statuses[statuses.length - 1] as { filePath?: string; transportState: string; startedBy?: string }
  }

  const waitPlaying = (aHarness: ReturnType<typeof makeHarness>, aFilePath: string) =>
    waitFor(
      () => lastStatus(aHarness)?.transportState === "playing" && lastStatus(aHarness)?.filePath === aFilePath,
      `играет ${aFilePath}`,
    )

  test("до первого запуска поля нет (в снимке при открытии сокета тоже)", () => {
    const { harness, handler } = harnessHandler()
    const { socket, sent } = fakeSocket()
    expect(harness.session.getStatus().startedBy).toBeUndefined()
    handler.open(socket)
    expect(JSON.parse(sent[0])).not.toHaveProperty("startedBy")
  })

  test("старт клиентом (audio_start по ws): статус и снимок при открытии сокета несут «client»", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await withLog([], () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_A })))
    await waitPlaying(harness, FIXTURE_A)
    expect(harness.session.getStatus().startedBy).toBe("client")
    expect(lastStatus(harness).startedBy).toBe("client")
    const late = fakeSocket()
    handler.open(late.socket)
    expect(JSON.parse(late.sent[0])).toMatchObject({ transportState: "playing", filePath: FIXTURE_A, startedBy: "client" })
  })

  test("старт хостом (session.start без довода — путь API модуля): «host», в снимке тоже", async () => {
    const { harness, handler } = harnessHandler()
    await harness.session.start(FIXTURE_A, [join(FIXTURE_A, "..", "..")])
    await waitPlaying(harness, FIXTURE_A)
    expect(lastStatus(harness).startedBy).toBe("host")
    const late = fakeSocket()
    handler.open(late.socket)
    expect(JSON.parse(late.sent[0])).toMatchObject({ filePath: FIXTURE_A, startedBy: "host" })
  })

  test("перезапуск: хост играл A, клиент стартует B — после перезапуска «client»; прежний A до этого остаётся «host»", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await harness.session.start(FIXTURE_A, [join(FIXTURE_A, "..", "..")])
    await waitPlaying(harness, FIXTURE_A)
    expect(lastStatus(harness).startedBy).toBe("host")

    const publishedBefore = harness.events().length
    await withLog([], () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_B })))
    await waitPlaying(harness, FIXTURE_B)
    expect(lastStatus(harness).startedBy).toBe("client")
    // Во время `stopping` ещё виден прежний файл A — и его запустил хост; метка не перескочила раньше файла.
    const during = harness.events().slice(publishedBefore).filter((aEvent) => aEvent.type === "audio_status") as Array<{
      filePath?: string
      startedBy?: string
    }>
    for (const status of during) {
      expect([status.filePath, status.startedBy]).toEqual(
        status.filePath === FIXTURE_A ? [FIXTURE_A, "host"] : [FIXTURE_B, "client"],
      )
    }
    expect(during.some((aStatus) => aStatus.filePath === FIXTURE_A)).toBe(true)
  })

  test("перезапуск обратный: клиент играл A, хост стартует B — после перезапуска «host»", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await withLog([], () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_A })))
    await waitPlaying(harness, FIXTURE_A)
    expect(lastStatus(harness).startedBy).toBe("client")

    await harness.session.start(FIXTURE_B, [join(FIXTURE_A, "..", "..")])
    await waitPlaying(harness, FIXTURE_B)
    expect(lastStatus(harness).startedBy).toBe("host")
  })

  test("быстрая ветка (тот же загруженный файл после стопа): метка берётся из нового запроса", async () => {
    const { harness, handler } = harnessHandler()
    const { socket } = fakeSocket()
    await harness.session.start(FIXTURE_A, [join(FIXTURE_A, "..", "..")])
    await waitPlaying(harness, FIXTURE_A)
    harness.session.stop()
    await waitFor(() => lastStatus(harness).transportState === "idle", "стоп дошёл до idle")
    await withLog([], () => handler.message(socket, JSON.stringify({ type: "audio_start", filePath: FIXTURE_A })))
    await waitPlaying(harness, FIXTURE_A)
    expect(lastStatus(harness).startedBy).toBe("client")
  })
})

// F-0186: последнюю страницу закрыли — звук останавливается; выгруженная браузером вкладка его не трогает.
describe("F-0186: звук без единой страницы", () => {
  /** Стенд с ручными часами: `expire()` — срок вышел; `clocks()` — сколько часов сейчас идёт. */
  const stand = (aTransportState = "playing", aOnCommand?: () => void) => {
    const running = new Set<() => void>()
    const spy = spyStand({
      transportState: aTransportState,
      onCommand: aOnCommand,
      startPageAbsenceClock: (aOnExpired) => {
        running.add(aOnExpired)
        return () => { running.delete(aOnExpired) }
      },
    })
    const say = (aSocket: HostSocket, aMessage: object) => withLog([], () => spy.handler.message(aSocket, JSON.stringify(aMessage)))
    return {
      ...spy,
      clocks: () => running.size,
      expire: () => withLog([], async () => { for (const fire of [...running]) { running.delete(fire); fire() } }),
      goodbye: (aSocket: HostSocket) => say(aSocket, { type: "audio_page_closing" }),
      say,
    }
  }

  test("страница попрощалась и закрылась, срок вышел — команда stop подписчикам и стоп движка", async () => {
    const page = fakeSocket().socket
    const s = stand()
    s.handler.open(page)
    await s.goodbye(page)
    expect(s.clocks()).toBe(0) // человек ещё может остаться: сокет открыт
    s.handler.close(page)
    expect(s.trace).toEqual([])
    expect(s.clocks()).toBe(1)
    await s.expire()
    expect(s.trace).toEqual(["emit stop", "stop"])
  })

  test("вкладку выгрузил браузер (сокет закрылся молча) — звук играет дальше", () => {
    const page = fakeSocket().socket
    const s = stand()
    s.handler.open(page)
    s.handler.close(page)
    expect(s.clocks()).toBe(0)
  })

  test("перезагрузка: страница вернулась до срока — часы сняты; вернулась и молча пропала — новых нет", async () => {
    const [before, after] = [fakeSocket().socket, fakeSocket().socket]
    const s = stand()
    s.handler.open(before)
    await s.goodbye(before)
    s.handler.close(before)
    expect(s.clocks()).toBe(1)
    s.handler.open(after)
    expect(s.clocks()).toBe(0)
    s.handler.close(after)
    expect(s.clocks()).toBe(0)
  })

  test("закрыли окно панели, главная страница открыта — ничего; её прощание не переходит на главную", async () => {
    const [main, panel] = [fakeSocket().socket, fakeSocket().socket]
    const s = stand()
    s.handler.open(main)
    s.handler.open(panel)
    await s.goodbye(panel)
    s.handler.close(panel)
    expect(s.clocks()).toBe(0)
    s.handler.close(main)
    expect(s.clocks()).toBe(0)
  })

  test("человек остался на странице (ответил «Отмена»): следующее её сообщение снимает прощание", async () => {
    const page = fakeSocket().socket
    const s = stand()
    s.handler.open(page)
    await s.goodbye(page)
    await s.say(page, { type: "audio_subscribe_schedule", filePath: null })
    s.handler.close(page)
    expect(s.clocks()).toBe(0)
  })

  test("идёт загрузка — стоп; пауза и простой — не трогаются", async () => {
    for (const [state, expected] of [["loading", ["emit stop", "stop"]], ["paused", []], ["idle", []], ["stopping", []]] as const) {
      const page = fakeSocket().socket
      const s = stand(state)
      s.handler.open(page)
      await s.goodbye(page)
      s.handler.close(page)
      await s.expire()
      expect([state, s.trace]).toEqual([state, [...expected]])
    }
  })

  test("подписчик команды отказал — звук всё равно остановлен", async () => {
    const page = fakeSocket().socket
    const s = stand("playing", () => { throw new Error("подписчик упал") })
    s.handler.open(page)
    await s.goodbye(page)
    s.handler.close(page)
    const realError = console.error
    console.error = () => undefined
    try { await s.expire() } finally { console.error = realError }
    expect(s.trace).toEqual(["emit stop", "stop"])
  })
})
