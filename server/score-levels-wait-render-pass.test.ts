// ЗАМОК score-levels-wait SLW1.4 (F-0144; SLW-D5, D6, D9, D11–D18): ход, застой, повтор и остановка рендеров — по
// НАСТОЯЩЕЙ цепочке. Настоящие: `SpectrogramAudioSource` (полный рендер `.sp-`, куски `--range`), кэш рендеров
// `spectrogramWavCache` и экспорт (`createAudioRenderer`), единый пропуск `createRenderPass`, служба уровней, ручки
// `/api/audio/*`, ws-часть модуля и сессия спектрограммы. Подставлены только процесс движка (`Bun.spawn` — стенд
// `installFakeRenderEngine`, SLW-D17) с его гашением (`killTree` стенда) и часы пропуска; порог застоя — настоящий
// `RENDER_STALL_MS`, проверка застоя зовётся рукой (`checkStalls` — то, что делает таймер раз в `STALL_CHECK_MS`; что
// таймер её зовёт сам — отдельный тест). Кто ждёт процессор — тоже подставное (`waiters`); по умолчанию никто.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAudioRenderer } from "./audio-render"
import { installFakeRenderEngine, writeFakeEngineWav, type FakeRenderEngine, type FakeRenderProcess } from "./gnaural-fake-engine"
import { RENDER_STOPPED_CODE, SOLO_LEVELS_POLL_MS, type AudioSoloLevelsResponse, type RenderStatusEvent, type SpectrogramServerMessage } from "./protocol"
import {
  RENDER_STALL_MS,
  RenderStalledError,
  RenderStoppedError,
  STALL_CHECK_MS,
  createRenderPass,
  type RenderProgress,
} from "./render-pass"
import { createGnauralApiHandler } from "./server-routes"
import { createGnauralWsHandler } from "./server-ws"
import { createSoloLevelsService, soloLevelsFromWav } from "./solo-levels"
import { SpectrogramAudioSource } from "./spectrogram-audio-source"
import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import { SpectrogramSession } from "./spectrogram-session"
import { FIRST_ATTEMPT_TIMEOUT_MS } from "../ui/resilient-request"

/** Удержание ручки уровней в тесте (настоящее время; умолчание 1 000 — отдельный тест). */
const P = 120
const RATE = 44100

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))
const until = async (aCondition: () => boolean, aWhat: string, aMs = 3000): Promise<void> => {
  const deadline = Date.now() + aMs
  while (!aCondition()) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${aWhat}`)
    await sleep(3)
  }
}
/** Отказ, ожидаемый, пока тест ждёт другое: обработчик вешается сразу, иначе Bun считает отказ необработанным. */
const failure = (aPromise: Promise<unknown>): Promise<unknown> =>
  aPromise.then(
    () => new Error("ожидался отказ, а пришёл результат"),
    (aError: unknown) => aError,
  )
/** Строки stdout стенда читаются асинхронно: дать им дойти до задания. */
const drain = (): Promise<void> => sleep(15)

const scheduleXml = (aVolume = 0.5): string => {
  const voice = (id: number): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono>` +
    `<entries><entry duration="30" basefreq="${200 + id * 50}" beatfreq="6" volume_left="0.5" volume_right="0.5"/>` +
    `<entry duration="30" basefreq="${210 + id * 50}" beatfreq="7" volume_left="${id === 0 ? aVolume : 0.5}" volume_right="0.5"/></entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>slw14</title><loops>1</loops>' +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0) + voice(1) + voice(2) + "</gnaural>"
  )
}

let engine: FakeRenderEngine
const dirs: string[] = []
beforeEach(() => {
  engine = installFakeRenderEngine()
})
afterEach(() => {
  engine.restore()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const rig = (aOptions: { readonly stallCheckMs?: number; readonly waiters?: () => ReadonlySet<number> | null } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "slw14-"))
  dirs.push(dir)
  const clock = { t: 1_000_000 }
  const now = (): number => clock.t
  const events: RenderStatusEvent[] = []
  const lines: string[] = []
  const deletedSources: string[] = []
  const cacheDir = join(dir, "cache")
  const pass = createRenderPass({
    killTree: engine.killTree,
    lowerDelayMs: 0,
    setPriority: () => undefined,
    diag: (aLine) => lines.push(aLine),
    now,
    publish: (aEvent) => events.push(aEvent),
    // Проверка застоя — рукой (`stall()`), кроме теста таймера.
    stallCheckMs: aOptions.stallCheckMs ?? 3_600_000,
    waiters: aOptions.waiters ?? (() => new Set()),
  })
  const renderer = createAudioRenderer({
    gnauralExePath: "fake-gnaural.exe",
    gnauralCwd: dir,
    audioRenderCacheDir: cacheDir,
    audioConversionCacheDir: join(dir, "conv"),
    audioCacheManifest: {
      record: async () => undefined,
      deleteBySource: async (aSource: string) => {
        deletedSources.push(aSource)
        rmSync(cacheDir, { recursive: true, force: true })
        return { deleted: 0, failed: [] }
      },
    } as never,
    projectVoiceMuteMap: async () => new Map(),
    projectTempDir: async () => null,
    fallbackDurationSec: () => null,
    renderPass: pass,
  })
  const makeSource = (aOwner?: string): SpectrogramAudioSource =>
    new SpectrogramAudioSource({
      gnauralExePath: "fake-gnaural.exe",
      gnauralCwd: dir,
      tempRoot: dir,
      wavCache: renderer.spectrogramWavCache,
      renderPass: renderer.chunkRenderPass,
      ...(aOwner === undefined ? {} : { renderDemand: { control: renderer.renderDemand, owner: aOwner } }),
      diag: (aLine) => lines.push(aLine),
    })
  const makeLevels = (aSource: SpectrogramAudioSource, aRead?: typeof soloLevelsFromWav) =>
    createSoloLevelsService({
      acquire: (aFile, aSolo, aAcquireOptions) => aSource.acquire(aFile, "gnaural", aSolo, aAcquireOptions ?? {}),
      workKey: async (aFile, aSolo) => aSource.gnauralContentHashFor(await aSource.peekRenderInput(aFile, aSolo), aSolo),
      pollMs: P,
      now,
      diag: (aLine) => lines.push(aLine),
      ...(aRead === undefined ? {} : { readLevels: aRead }),
    })
  const writeSchedule = (aName: string, aVolume = 0.5): string => {
    const path = join(dir, `${aName}.gnaural`)
    writeFileSync(path, scheduleXml(aVolume))
    return path
  }
  /** Застой текущего пульса: часы на порог вперёд и одна проверка (то, что делает таймер). */
  const stall = (): void => {
    clock.t += RENDER_STALL_MS
    pass.checkStalls()
  }
  const spawned = async (aCount: number): Promise<FakeRenderProcess> => {
    await until(() => engine.processes().length >= aCount, `процесс №${aCount}`)
    return engine.processes()[aCount - 1]!
  }
  return { dir, clock, now, events, lines, deletedSources, cacheDir, pass, renderer, makeSource, makeLevels, writeSchedule, stall, spawned }
}

const isPending = (aResponse: AudioSoloLevelsResponse): aResponse is Extract<AudioSoloLevelsResponse, { pending: true }> =>
  aResponse.pending === true

describe("SLW-D6/D9: константы", () => {
  test("порог застоя 10 000 мс, проверка раз в 1 000 мс, удержание уровней 1 000 мс", () => {
    expect(RENDER_STALL_MS).toBe(10_000)
    expect(STALL_CHECK_MS).toBe(1_000)
    expect(SOLO_LEVELS_POLL_MS).toBe(1_000)
  })
})

describe("SLW-D5/D6/D11: ход уровней — удержание ≤ P, одна работа и один ждущий на ключ", () => {
  test("ответы держатся ≤ P; ход и serial монотонны; присоединившийся из ВТОРОГО экземпляра источника видит тот же ход; ждущий один при любом числе опросов", async () => {
    const r = rig()
    const file = r.writeSchedule("a")
    const levels = r.makeLevels(r.makeSource())
    const ask = async (): Promise<{ readonly answer: AudioSoloLevelsResponse; readonly ms: number }> => {
      const t0 = Date.now()
      const answer = await levels.get(file, [0])
      return { answer, ms: Date.now() - t0 }
    }
    const first = await ask()
    expect(first.ms).toBeLessThan(P + 150)
    expect(isPending(first.answer) && first.answer.progress).toEqual({ phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null })
    const proc = await r.spawned(1)

    // Второй экземпляр источника (сокет графиков) за тем же набором — присоединяется к тому же заданию.
    const seenByJoiner: RenderProgress[] = []
    const joiner = r.makeSource("socket-2").acquire(file, "gnaural", [0], {
      activate: true,
      signal: new AbortController().signal,
      onProgress: (aProgress) => seenByJoiner.push(aProgress),
    })
    await until(() => r.pass.waiterCount() === 2, "второй ждущий присоединился")

    const serials: number[] = []
    for (let serial = 1; serial <= 4; serial += 1) {
      proc.pulse({ stage: "synth", done: serial * 1000, total: 4096 * 4, serial, what: `voice #0 id=0 v0` })
      await drain()
      const polled = await ask()
      expect(polled.ms).toBeLessThan(P + 150)
      if (!isPending(polled.answer)) throw new Error("ожидалось «ещё считается»")
      expect(polled.answer.progress?.phase).toBe("rendering")
      expect(polled.answer.progress?.attempt).toBe(1)
      expect(polled.answer.progress?.total).toBe(4096 * 4)
      serials.push(polled.answer.progress?.serial ?? -1)
    }
    expect(serials).toEqual([1, 2, 3, 4])
    expect(seenByJoiner.map((p) => p.serial)).toEqual([1, 2, 3, 4])
    // Пять опросов — один процесс, ждущих в пропуске двое (служба уровней одна на ключ + графики).
    expect(engine.processes().length).toBe(1)
    expect(r.pass.waiterCount()).toBe(2)
    expect(r.lines.filter((l) => l.startsWith("source acquire") && l.includes("solo=0")).length).toBe(2) // служба + графики

    await proc.finish(RATE)
    const handle = await joiner
    expect(existsSync(handle.wavPath)).toBe(true)
    await handle.release()
  })

  test("фазы rendering → reading; уровни приходят не позже P после конца чтения", async () => {
    const r = rig()
    const file = r.writeSchedule("b")
    let releaseRead: () => void = () => undefined
    const readGate = new Promise<void>((aResolve) => {
      releaseRead = aResolve
    })
    const levels = r.makeLevels(r.makeSource(), async (aWav, aOnProgress) => {
      aOnProgress?.(3, 10)
      await readGate
      return await soloLevelsFromWav(aWav, aOnProgress)
    })
    expect(isPending(await levels.get(file, [1]))).toBe(true)
    await (await r.spawned(1)).finish(RATE)
    const reading = await levels.get(file, [1])
    expect(isPending(reading) && reading.progress).toEqual({ phase: "reading", done: 3, total: 10, serial: 3, attempt: 1, stall: null })
    const held = levels.get(file, [1])
    await sleep(10)
    const readEnd = Date.now()
    releaseRead()
    const answer = await held
    expect(isPending(answer)).toBe(false)
    expect(Date.now() - readEnd).toBeLessThan(P)
    expect(r.lines.some((l) => l.startsWith("solo-levels рендер") && l.includes("ms="))).toBe(true)
    expect(r.lines.some((l) => l.startsWith("solo-levels чтение") && l.includes("ms="))).toBe(true)
  })
})

describe("SLW-D9: застой при живом спросе — погашен и повторён, ждущие ждут", () => {
  test("дерево погашено, временного файла нет, попытка 2 (новый pid); retrying с предметом; попытка 2 дошла — уровни и cleared", async () => {
    const r = rig()
    const file = r.writeSchedule("c")
    const levels = r.makeLevels(r.makeSource())
    expect(isPending(await levels.get(file, [2]))).toBe(true)
    const first = await r.spawned(1)
    await Bun.write(first.outPath, "partial")
    first.pulse({ stage: "synth", done: 4096, total: 40960, serial: 7, what: "voice #2 id=2 v2" })
    await drain()
    r.stall()
    const second = await r.spawned(2)
    expect(engine.killedPids()).toEqual([first.pid])
    expect(first.killed()).toBe(true)
    await until(() => !existsSync(first.outPath), "временный файл попытки 1 удалён")
    expect(second.pid).not.toBe(first.pid)
    expect(second.range).toBeNull()
    const retrying = r.events.find((e) => e.state === "retrying")
    expect(retrying).toMatchObject({ type: "render_status", state: "retrying", stage: "synth", what: "voice #2 id=2 v2", attempt: 1, pid: first.pid, serial: 7, done: 4096, total: 40960, kind: "full", set: "solo:2", filePath: file })
    expect(r.lines.some((l) => l.includes("рендер завис") && l.includes("serial=7") && l.includes("stage=synth") && l.includes("what=voice #2 id=2 v2") && l.includes("attempt=1"))).toBe(true)
    expect(r.lines.some((l) => l.includes(`процесс pid=${first.pid} попытка=1`))).toBe(true)
    expect(r.lines.some((l) => l.includes(`процесс pid=${second.pid} попытка=2`))).toBe(true)

    const during = await levels.get(file, [2])
    expect(isPending(during) && during.progress).toMatchObject({ phase: "rendering", attempt: 2, stall: { attempt: 1, stage: "synth", what: "voice #2 id=2 v2" } })

    await second.finish(RATE)
    let answer = await levels.get(file, [2])
    for (let k = 0; k < 5 && isPending(answer); k += 1) answer = await levels.get(file, [2])
    expect(isPending(answer)).toBe(false)
    expect(r.events.at(-1)).toEqual({ type: "render_status", state: "cleared", filePath: file, keys: [retrying!.state === "cleared" ? "" : retrying!.key], redraw: false })
    expect(engine.processes().length).toBe(2)
  })

  test("строки пульса прекратились после первой — застой по таймеру через RENDER_STALL_MS + ≤ STALL_CHECK_MS", async () => {
    const r = rig()
    const file = r.writeSchedule("d")
    const levels = r.makeLevels(r.makeSource())
    await levels.get(file, [0])
    const proc = await r.spawned(1)
    proc.pulse({ stage: "load", serial: 0, what: "schedule d.gnaural" })
    await drain()
    let waited = 0
    while (!proc.killed() && waited < 3 * RENDER_STALL_MS) {
      r.clock.t += STALL_CHECK_MS
      waited += STALL_CHECK_MS
      // Опрос держит зрителя живым (как клиент раз в P).
      void levels.get(file, [0])
      r.pass.checkStalls()
    }
    expect(proc.killed()).toBe(true)
    expect(waited).toBeGreaterThanOrEqual(RENDER_STALL_MS)
    expect(waited).toBeLessThanOrEqual(RENDER_STALL_MS + STALL_CHECK_MS)
    await r.spawned(2)
  })

  test("таймер сам зовёт проверку застоя (без ручного вызова)", async () => {
    const r = rig({ stallCheckMs: 10 })
    const file = r.writeSchedule("e")
    const levels = r.makeLevels(r.makeSource())
    await levels.get(file, [0])
    const proc = await r.spawned(1)
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.clock.t += RENDER_STALL_MS
    await until(() => proc.killed(), "таймер погасил зависший процесс", 2000)
    await r.spawned(2)
  })

  test("кусок: попытка 1 погашена, попытка 2 дошла — присоединившийся получил окно попытки 2, отказа попытки 1 никто не видел", async () => {
    const r = rig()
    const file = r.writeSchedule("f")
    const source = r.makeSource()
    const out = join(r.dir, "chunk-1.wav")
    const signal = new AbortController().signal
    const creator = source.renderRangeToWav(file, [1], 10, 12, out, { signal })
    const first = await r.spawned(1)
    const joiner = source.renderRangeToWav(file, [1], 10, 12, out, { signal })
    await until(() => r.pass.waiterCount() === 2, "к куску присоединились")
    first.pulse({ stage: "synth", serial: 3, what: "voice #1 id=1 v1" })
    await drain()
    r.stall()
    const second = await r.spawned(2)
    expect(second.range).toEqual([10, 12]) // повтор — куском, без отката на полный
    expect(second.outPath).toBe(out)
    expect(r.events.find((e) => e.state === "retrying")).toMatchObject({ kind: "chunk", rangeSec: [10, 12], set: "solo:1" })
    await second.finish(12345)
    const [a, b] = await Promise.all([creator, joiner])
    expect(a).toEqual({ firstFrame: 10 * RATE, frameCount: 12345 })
    expect(b).toEqual(a)
  })
})

describe("SLW-D9: кого не судят", () => {
  test("фоновый спрос — не гасится; спрос стал живым — отсчёт с этого момента", async () => {
    const r = rig()
    const file = r.writeSchedule("g")
    const source = r.makeSource("socket-1")
    const acquired = source.acquire(file, "gnaural", [0], { activate: true, signal: new AbortController().signal })
    const proc = await r.spawned(1)
    source.setFileDemand(file, "background")
    proc.pulse({ stage: "synth", serial: 2, what: "x" })
    await drain()
    r.clock.t += 3 * RENDER_STALL_MS
    r.pass.checkStalls()
    expect(proc.killed()).toBe(false)
    source.setFileDemand(file, "active") // вернулись к вкладке
    r.clock.t += RENDER_STALL_MS - 1
    r.pass.checkStalls()
    expect(proc.killed()).toBe(false)
    r.clock.t += 1
    r.pass.checkStalls()
    expect(proc.killed()).toBe(true)
    const second = await r.spawned(2)
    await second.finish(RATE)
    await (await acquired).release()
  })

  test("стадия generator не судится; старый движок (ни строки пульса) не судится, ход null", async () => {
    const r = rig()
    const fileA = r.writeSchedule("h1")
    const fileB = r.writeSchedule("h2")
    const levels = r.makeLevels(r.makeSource())
    await levels.get(fileA, [0])
    await levels.get(fileB, [0])
    const gen = await r.spawned(1)
    const old = await r.spawned(2)
    gen.pulse({ stage: "generator", serial: 5, what: "generator h1.gnaural" })
    await drain()
    r.clock.t += 5 * RENDER_STALL_MS
    r.pass.checkStalls()
    expect(gen.killed()).toBe(false)
    expect(old.killed()).toBe(false)
    const oldAnswer = await levels.get(fileB, [0])
    expect(isPending(oldAnswer) && oldAnswer.progress).toEqual({ phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null })
    // После генератора — снова load: отсчёт с момента смены стадии, а не с последнего serial до генератора.
    gen.pulse({ stage: "load", serial: 5, what: "schedule h1.gnaural" })
    await drain()
    r.pass.checkStalls()
    expect(gen.killed()).toBe(false)
    await gen.finish(RATE)
    await old.finish(RATE)
  })
})

// ЗАМОК load-aware-deadlines LAD2.2 (F-0151, QA-I122; LAD-D1, LAD-D8): исправный рендер без процессора — не зависший.
// До правки счётчик, простоявший 10 с, означал гашение и запуск с нуля, и под нагрузкой рендер не кончался.
describe("LAD2.2: рендеру не хватает процессора", () => {
  /** Проверка раз в секунду подставного времени, как делает таймер; опрос держит зрителя живым. */
  const run = async (aRig: ReturnType<typeof rig>, aPoll: () => void, aSeconds: number, aStop: () => boolean = () => false): Promise<number> => {
    for (let i = 1; i <= aSeconds; i += 1) {
      aRig.clock.t += STALL_CHECK_MS
      aPoll()
      await sleep(0) // служба уровней отмечает зрителя не в том же такте
      aRig.pass.checkStalls()
      if (aStop()) return i * STALL_CHECK_MS
    }
    return aSeconds * STALL_CHECK_MS
  }
  const startOne = async (aName: string, aWaiters: () => ReadonlySet<number> | null) => {
    const r = rig({ stallCheckMs: 1_000, waiters: aWaiters })
    // Период настоящий: по нему пропуск решает, кого спрашивать. Часы пропуска подставные, лишний тик ничего не меняет.
    const file = r.writeSchedule(aName)
    const levels = r.makeLevels(r.makeSource())
    const polls: Promise<unknown>[] = []
    const poll = (): void => void polls.push(levels.get(file, [0]).catch(() => undefined))
    /** Довести рендер и дождаться уровней: опросы теста не должны пережить его каталог. */
    const settle = async (aProcess: FakeRenderProcess): Promise<void> => {
      await aProcess.finish(RATE)
      await Promise.all(polls)
      await until(() => !r.pass.waiterCount(), "ждущих не осталось")
      while (isPending(await levels.get(file, [0])));
    }
    await levels.get(file, [0])
    const proc = await r.spawned(1)
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    return { r, proc, poll, settle }
  }

  test("40 с в очереди к процессору — та же попытка и тот же процесс; очередь кончилась — рендер доходит", async () => {
    let starving: ReadonlySet<number> = new Set()
    const { r, proc, poll, settle } = await startOne("lad1", () => starving)
    starving = new Set([proc.pid])
    await run(r, poll, 40)
    expect(proc.killed()).toBe(false)
    expect(engine.processes().length).toBe(1)
    expect(r.events).toEqual([])
    const held = r.lines.filter((l) => l.includes("ждёт процессор"))
    expect(held.length).toBe(1)
    expect(held[0]).toContain(`pid=${proc.pid} `)

    starving = new Set()
    proc.pulse({ stage: "synth", serial: 2, what: "x" })
    await drain()
    expect(r.lines.filter((l) => l.includes("дождался процессора") && l.includes("стоял ms=40000")).length).toBe(1)
    await run(r, poll, 9)
    expect(proc.killed()).toBe(false)
    await settle(proc)
    expect(r.lines.some((l) => l.startsWith("render завершён") && !l.includes("попытка="))).toBe(true)
    expect(engine.processes().length).toBe(1)
  })

  test("LAD-D10: ход говорит «ждёт процессор», пока рендер стоит без него, и перестаёт, когда рендер пошёл", async () => {
    let starving: ReadonlySet<number> = new Set()
    const { r, proc, poll, settle } = await startOne("lad6", () => starving)
    const levels = r.makeLevels(r.makeSource("socket-2")) // второй ждущий того же рендера
    const file = join(r.dir, "lad6.gnaural")
    const waits = async (): Promise<boolean | undefined> => {
      const answer = await levels.get(file, [0])
      if (!isPending(answer)) throw new Error("ожидалось «ещё считается»")
      return answer.progress?.waitsForCpu
    }
    expect(await waits()).toBeUndefined()
    starving = new Set([proc.pid])
    await run(r, poll, 1) // стоит секунду — это обычный промежуток между строками пульса
    expect(await waits()).toBeUndefined()
    await run(r, poll, 1)
    expect(await waits()).toBe(true)
    // Строка пульса без движения ничего не снимает, движение — снимает сразу, не дожидаясь проверки.
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    expect(await waits()).toBe(true)
    proc.pulse({ stage: "synth", serial: 2, what: "x" })
    await drain()
    expect(await waits()).toBeUndefined()
    // Процессор дали, а счётчик ещё стоит — надпись уходит по проверке.
    await run(r, poll, 3)
    expect(await waits()).toBe(true)
    starving = new Set()
    await run(r, poll, 1)
    expect(await waits()).toBeUndefined()
    await settle(proc)
  })

  test("LAD-D10: процессора не дали с самого начала, ни одной строки пульса — «ждёт процессор»", async () => {
    let starving: ReadonlySet<number> = new Set()
    const r = rig({ stallCheckMs: 1_000, waiters: () => starving })
    const levels = r.makeLevels(r.makeSource())
    const file = r.writeSchedule("lad7")
    await levels.get(file, [0])
    const proc = await r.spawned(1)
    starving = new Set([proc.pid])
    r.clock.t += 2 * STALL_CHECK_MS
    r.pass.checkStalls()
    const answer = await levels.get(file, [0])
    expect(isPending(answer) && answer.progress?.waitsForCpu).toBe(true)
    await proc.finish(RATE)
    while (isPending(await levels.get(file, [0])));
  })

  test("процессор освободился, а счётчик стоит — застой в прежний срок", async () => {
    let starving: ReadonlySet<number> = new Set()
    const { r, proc, poll, settle } = await startOne("lad2", () => starving)
    starving = new Set([proc.pid])
    await run(r, poll, 30)
    starving = new Set()
    const judged = await run(r, poll, 30, () => proc.killed())
    expect(proc.killed()).toBe(true)
    // До двух первых секунд застоя засчитаны без вопроса о процессоре.
    expect(judged).toBeGreaterThanOrEqual(RENDER_STALL_MS - 2 * STALL_CHECK_MS)
    expect(judged).toBeLessThanOrEqual(RENDER_STALL_MS)
    expect(r.lines.some((l) => l.includes("рендер завис") && /без процессора ms=\d{5}/u.test(l))).toBe(true)
    await settle(await r.spawned(2))
  })

  test("ждут процессор другие, а этот — нет (завис на занятой машине): срок прежний", async () => {
    const { r, proc, poll, settle } = await startOne("lad3", () => new Set([1, 2, 3]))
    expect(await run(r, poll, 30, () => proc.killed())).toBe(RENDER_STALL_MS)
    expect(r.lines.some((l) => l.includes("ждёт процессор"))).toBe(false)
    await settle(await r.spawned(2))
  })

  test("узнать не удалось — обычные часы, а не вечное ожидание", async () => {
    const { r, proc, poll, settle } = await startOne("lad4", () => null)
    expect(await run(r, poll, 30, () => proc.killed())).toBe(RENDER_STALL_MS)
    await settle(await r.spawned(2))
  })

  test("стоял сам сервер — это время рендеру не в счёт: строки пульса ещё не прочитаны", async () => {
    const r = rig({ stallCheckMs: 10 })
    const file = r.writeSchedule("lad5")
    const signal = new AbortController().signal
    const acquired = r.makeSource("socket-1").acquire(file, "gnaural", [0], { activate: true, signal })
    const proc = await r.spawned(1)
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.clock.t += RENDER_STALL_MS
    Bun.sleepSync(1_100) // тик таймера опоздает больше чем на секунду
    await sleep(60)
    expect(proc.killed()).toBe(false)
    r.clock.t += RENDER_STALL_MS
    await until(() => proc.killed(), "дальше срок обычный")
    await (await r.spawned(2)).finish(RATE)
    await (await acquired).release()
  })
})

describe("SLW-D9/D12: живой зритель", () => {
  test("опросов нет дольше FIRST_ATTEMPT_TIMEOUT_MS — застой гасит без повтора, работа снята; новый опрос — новая работа", async () => {
    const r = rig()
    const file = r.writeSchedule("i")
    const levels = r.makeLevels(r.makeSource())
    await levels.get(file, [0])
    const proc = await r.spawned(1)
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.clock.t += FIRST_ATTEMPT_TIMEOUT_MS + 1
    r.pass.checkStalls()
    expect(proc.killed()).toBe(true)
    await sleep(30)
    expect(engine.processes().length).toBe(1) // повтора нет
    expect(r.events.filter((e) => e.state === "retrying")).toEqual([])
    expect(r.lines.some((l) => l.includes("рендер завис") && l.includes("погашен без повтора"))).toBe(true)
    // Работа снята: новый опрос заводит новую, с новым процессом.
    expect(isPending(await levels.get(file, [0]))).toBe(true)
    const again = await r.spawned(2)
    await again.finish(RATE)
  })

  test("закрытие сокета при неотозванном signal — не зритель; переоткрытие анализа (предикат) — зритель", async () => {
    const r = rig()
    const file = r.writeSchedule("j")
    const tab = r.makeSource("socket-1")
    const tabWait = failure(tab.acquire(file, "gnaural", [0], { activate: true, signal: new AbortController().signal }))
    const proc = await r.spawned(1)
    // Рядом ждёт фоновый рендер проигрывателя без зрителя (держит обычный приоритет — рендер судится).
    const background = failure(r.makeSource().acquire(file, "gnaural", [0]))
    await until(() => r.pass.waiterCount() === 2, "фоновый присоединился")
    tab.dropDemands() // сокет закрылся
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    expect(proc.killed()).toBe(true)
    expect(await tabWait).toBeInstanceOf(RenderStalledError)
    expect(await background).toBeInstanceOf(RenderStalledError)
    expect(engine.processes().length).toBe(1)

    // Переоткрытие анализа ждёт пользователь — предикат зрителя.
    const reopen = r.makeSource().acquire(file, "gnaural", [1], { viewer: () => true })
    const p1 = await r.spawned(2)
    p1.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    const p2 = await r.spawned(3)
    await p2.finish(RATE)
    await (await reopen).release()
  })

  test("фоновый рендер после заплатки — не зритель: его отказ «завис без зрителя» никто не показывает (событий нет)", async () => {
    const r = rig()
    const file = r.writeSchedule("k")
    const background = r.makeSource().acquire(file, "gnaural", [2])
    const proc = await r.spawned(1)
    proc.pulse({ stage: "load", serial: 0, what: "clip rain.flac" })
    await drain()
    r.stall()
    await expect(background).rejects.toBeInstanceOf(RenderStalledError)
    expect(r.events).toEqual([])
  })

  test("экспорт с разорванным HTTP — не зритель; здоровый экспорт после обрыва доходит до кэша на обычном приоритете", async () => {
    const r = rig()
    const file = r.writeSchedule("l")
    const gone = new AbortController()
    gone.abort()
    const stalled = r.renderer.createAudioFileResponse(file, "gnaural", "flac", false, gone.signal)
    const proc = await r.spawned(1)
    expect(proc.argv).toContain("-o")
    expect(proc.range).toBeNull()
    proc.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    await expect(stalled).rejects.toBeInstanceOf(RenderStalledError)
    expect(engine.processes().length).toBe(1)

    const healthy = r.renderer.createAudioFileResponse(file, "gnaural", "flac", false, gone.signal)
    const second = await r.spawned(2)
    second.pulse({ stage: "synth", serial: 1, what: "x" })
    await second.finish(RATE)
    const response = await healthy
    expect(response.status).toBe(200)
    expect(readdirSync(r.cacheDir).some((n) => n.endsWith(".flac") && !n.includes(".tmp"))).toBe(true)
  })

  test("настоящий Bun.serve: клиент обрывает запрос — request.signal отозван на сервере (предпосылка предиката экспорта)", async () => {
    let serverSignal: AbortSignal | null = null
    let release: () => void = () => undefined
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (aRequest) => {
        serverSignal = aRequest.signal
        await new Promise<void>((aResolve) => {
          release = aResolve
        })
        return new Response("late")
      },
    })
    try {
      const client = new AbortController()
      const done = fetch(`http://127.0.0.1:${server.port}/api/audio/file?path=x`, { signal: client.signal }).catch(() => "aborted")
      await until(() => serverSignal !== null, "запрос дошёл до сервера")
      expect(serverSignal!.aborted).toBe(false)
      client.abort()
      await until(() => serverSignal!.aborted, "сервер увидел обрыв", 3000)
      release()
      expect(await done).toBe("aborted")
    } finally {
      release()
      server.stop(true)
    }
  })
})

describe("SLW-D12: каждый потребитель — повтор тем же видом", () => {
  test("экспорт: застой — повтор экспортом; «Остановить всё» — HTTP 409 { error, code, key }; новый запрос — отказ без запуска", async () => {
    const r = rig()
    const file = r.writeSchedule("m")
    const handler = createGnauralApiHandler({
      getAudioAccessRoots: async () => [r.dir],
      createAudioFileResponse: r.renderer.createAudioFileResponse,
    } as never)
    const url = `http://127.0.0.1/api/audio/file?path=${encodeURIComponent(file)}&format=flac`
    const pending = handler(new Request(url))
    const first = await r.spawned(1)
    first.pulse({ stage: "synth", serial: 4, what: "voice #1 id=1 v1" })
    await drain()
    r.stall()
    const second = await r.spawned(2)
    expect(second.range).toBeNull()
    expect(second.outPath.endsWith(".flac")).toBe(true) // тот же вид — экспорт
    expect(r.events.find((e) => e.state === "retrying")).toMatchObject({ kind: "export" })
    expect(r.renderer.renderStatus.stopAll()).toBe(1)
    const response = (await pending)!
    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: string; code: string; key: string }
    expect(body.code).toBe(RENDER_STOPPED_CODE)
    expect(body.key.endsWith(".flac")).toBe(true)
    expect(second.killed()).toBe(true)
    const again = (await handler(new Request(url)))!
    expect(again.status).toBe(409)
    expect(engine.processes().length).toBe(2)
  })

  test("однопетлевой путь `.sl-`: застой — повтор тем же путём, рендер дошёл", async () => {
    const r = rig()
    const file = r.writeSchedule("n")
    const live = new AbortController()
    const response = r.renderer.createAudioFileResponse(file, "gnaural", "wav", true, live.signal)
    const first = await r.spawned(1)
    expect(first.outPath.includes(".sl-")).toBe(true)
    first.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    const second = await r.spawned(2)
    expect(second.outPath.includes(".sl-")).toBe(true)
    await second.finish(RATE)
    expect((await response).status).toBe(200)
  })

  test("уровни: «остановлено» — ручка отвечает 409 { error, code, key }", async () => {
    const r = rig()
    const file = r.writeSchedule("o")
    const handler = createGnauralApiHandler({
      getAudioAccessRoots: async () => [r.dir],
      soloLevels: r.makeLevels(r.makeSource()),
    } as never)
    const url = `http://127.0.0.1/api/audio/solo-levels?path=${encodeURIComponent(file)}&solo=1`
    expect((await handler(new Request(url)))!.status).toBe(200) // «ещё считается»
    const first = await r.spawned(1)
    first.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    await r.spawned(2)
    r.renderer.renderStatus.stopAll()
    const stopped = (await handler(new Request(url)))!
    expect(stopped.status).toBe(409)
    expect(await stopped.json()).toMatchObject({ code: RENDER_STOPPED_CODE })
  })
})

describe("SLW-D13/D14: «Остановить всё», отметки и их снятие", () => {
  test("ждущие (уровни и присоединившийся спектр) получают RenderStoppedError; stopped; отказ без запуска; файл кэша — без отказа; «Запустить снова» — cleared и запуск", async () => {
    const r = rig()
    const file = r.writeSchedule("p")
    const levels = r.makeLevels(r.makeSource())
    await levels.get(file, [0])
    const first = await r.spawned(1)
    const spectrum = r.makeSource("socket-2").acquire(file, "gnaural", [0], { activate: true, signal: new AbortController().signal })
    await until(() => r.pass.waiterCount() === 2, "спектр присоединился")
    first.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    const second = await r.spawned(2)
    expect(r.renderer.renderStatus.stopAll()).toBe(1)
    expect(second.killed()).toBe(true)
    await expect(spectrum).rejects.toBeInstanceOf(RenderStoppedError)
    await expect(levels.get(file, [0])).rejects.toBeInstanceOf(RenderStoppedError)
    const stoppedEvent = r.events.find((e) => e.state === "stopped")
    expect(stoppedEvent).toMatchObject({ state: "stopped", attempt: 2, pid: second.pid, kind: "full", set: "solo:0" })
    const key = stoppedEvent!.state === "stopped" ? stoppedEvent!.key : ""
    await sleep(30)
    expect(engine.processes().length).toBe(2) // повтора нет
    // Отказ сразу, без запуска движка — и у нового открытия графиков.
    await expect(r.makeSource("socket-3").acquire(file, "gnaural", [0], { activate: true })).rejects.toBeInstanceOf(RenderStoppedError)
    expect(engine.processes().length).toBe(2)
    expect(r.renderer.renderStatus.snapshot().map((e) => e.state)).toEqual(["stopped"])

    // Тот же ключ уже в кэше (кто-то отрендерил до остановки) — файл, без отказа.
    await writeFakeEngineWav(key, RATE)
    const cached = await r.makeSource().acquire(file, "gnaural", [0])
    expect(cached.wavPath).toBe(key)
    await cached.release()
    rmSync(key)

    expect(r.renderer.renderStatus.restartAll()).toBe(1)
    expect(r.events.at(-1)).toEqual({ type: "render_status", state: "cleared", filePath: file, keys: [key], redraw: false })
    const restarted = r.makeSource().acquire(file, "gnaural", [0])
    const third = await r.spawned(3)
    await third.finish(RATE)
    await (await restarted).release()
  })

  test("новый отпечаток (правка) — запускает и снимает отметки файла с прежним; соседний кусок той же правки и экспорт в другой формат — не снимают", async () => {
    const r = rig()
    const file = r.writeSchedule("q")
    const source = r.makeSource()
    // Кусок 10–12 завис и остановлен.
    const out1 = join(r.dir, "q-chunk-1.wav")
    const chunk = source.renderRangeToWav(file, [1], 10, 12, out1, { signal: new AbortController().signal })
    const c1 = await r.spawned(1)
    c1.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    await r.spawned(2)
    r.renderer.renderStatus.stopAll()
    await expect(chunk).rejects.toBeInstanceOf(RenderStoppedError)
    const clearedBefore = r.events.filter((e) => e.state === "cleared").length
    // Тот же кусок при новом открытии (новая папка) — отказ без запуска.
    await expect(source.renderRangeToWav(file, [1], 10, 12, join(r.dir, "q-chunk-2.wav"), { signal: new AbortController().signal }))
      .rejects.toBeInstanceOf(RenderStoppedError)
    expect(engine.processes().length).toBe(2)
    // Соседний кусок той же правки — свой ключ, запускается, отметку не снимает.
    const neighbour = source.renderRangeToWav(file, [1], 20, 22, join(r.dir, "q-chunk-3.wav"), { signal: new AbortController().signal })
    await (await r.spawned(3)).finish(RATE)
    await neighbour
    // Экспорт в другой формат — та же ревизия файла, отметку не снимает.
    const exported = r.renderer.createAudioFileResponse(file, "gnaural", "wav", false)
    await (await r.spawned(4)).finish(RATE)
    expect((await exported).status).toBe(200)
    expect(r.events.filter((e) => e.state === "cleared").length).toBe(clearedBefore)
    expect(r.renderer.renderStatus.snapshot().map((e) => e.state)).toEqual(["stopped"])

    // Правка файла — новая ревизия: запрос запускает, отметка прежней ревизии снята, cleared.
    writeFileSync(file, scheduleXml(0.75))
    const edited = source.renderRangeToWav(file, [1], 10, 12, join(r.dir, "q-chunk-4.wav"), { signal: new AbortController().signal })
    const c5 = await r.spawned(5)
    expect(r.events.at(-1)).toMatchObject({ state: "cleared", filePath: file, redraw: false })
    expect(r.renderer.renderStatus.snapshot()).toEqual([])
    await c5.finish(RATE)
    await edited
  })

  test("два зависших ключа (кусок и полный) — оба погашены и отмечены, здоровый рядом не тронут; «Запустить снова» — cleared по обоим", async () => {
    const r = rig()
    const file = r.writeSchedule("s")
    const source = r.makeSource()
    const live = { signal: new AbortController().signal }
    const full = failure(source.acquire(file, "gnaural", [0], live))
    const pFull = await r.spawned(1)
    const chunk = failure(source.renderRangeToWav(file, [1], 5, 7, join(r.dir, "s-chunk.wav"), live))
    const pChunk = await r.spawned(2)
    const healthy = source.acquire(file, "gnaural", [2], live)
    const pHealthy = await r.spawned(3)
    pFull.pulse({ stage: "synth", serial: 1, what: "a" })
    pChunk.pulse({ stage: "synth", serial: 1, what: "b" })
    await drain()
    r.clock.t += RENDER_STALL_MS
    pHealthy.pulse({ stage: "synth", serial: 9, what: "c" }) // здоровый движется
    await drain()
    r.pass.checkStalls()
    await r.spawned(5)
    expect(r.renderer.renderStatus.stopAll()).toBe(2)
    expect(await full).toBeInstanceOf(RenderStoppedError)
    expect(await chunk).toBeInstanceOf(RenderStoppedError)
    expect(pHealthy.killed()).toBe(false)
    expect(r.renderer.renderStatus.snapshot().map((e) => e.state)).toEqual(["stopped", "stopped"])
    const keys = r.renderer.renderStatus.snapshot().map((e) => (e.state === "cleared" ? "" : e.key)).sort()
    r.renderer.renderStatus.restartAll()
    const cleared = r.events.filter((e) => e.state === "cleared").flatMap((e) => (e.state === "cleared" ? e.keys : [])).sort()
    expect(cleared).toEqual(keys)
    await pHealthy.finish(RATE)
    await (await healthy).release()
  })
})

describe("SLW-D18: «Перерисовать всё»", () => {
  test("файл A: его рендеры погашены (и здоровые), отметки сняты, кэш удалён, cleared с redraw; зависший рендер файла B не тронут", async () => {
    const r = rig()
    const fileA = r.writeSchedule("A")
    const fileB = r.writeSchedule("B")
    const source = r.makeSource()
    const live = { signal: new AbortController().signal }
    // A: остановленный ключ (набор 0) и здоровый идущий рендер (набор 1).
    const a0 = source.acquire(fileA, "gnaural", [0], live)
    const pa0 = await r.spawned(1)
    pa0.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    await r.spawned(2)
    r.renderer.renderStatus.stopAll()
    await expect(a0).rejects.toBeInstanceOf(RenderStoppedError)
    const a1 = failure(source.acquire(fileA, "gnaural", [1], live))
    const pa1 = await r.spawned(3)
    // B: зависает и повторяется.
    const b0 = source.acquire(fileB, "gnaural", [0], live)
    const pb0 = await r.spawned(4)
    pb0.pulse({ stage: "synth", serial: 1, what: "y" })
    await drain()
    r.stall()
    const pb1 = await r.spawned(5)

    await r.renderer.renderStatus.redraw(fileA)
    expect(pa1.killed()).toBe(true)
    expect(String(await a1)).toMatch(/redraw/)
    expect(r.deletedSources).toEqual([fileA])
    const redraw = r.events.at(-1)
    expect(redraw).toMatchObject({ state: "cleared", filePath: fileA, redraw: true })
    expect(redraw?.state === "cleared" ? redraw.keys.length : 0).toBe(2)
    expect(pb1.killed()).toBe(false)
    expect(r.renderer.renderStatus.snapshot()).toMatchObject([{ state: "retrying", filePath: fileB }])
    await pb1.finish(RATE)
    await (await b0).release()
  })
})

describe("SLW-D15: ws — снимок на открытии и команды", () => {
  const socketOf = () => {
    const sent: string[] = []
    return { sent, socket: { send: (aText: string) => sent.push(aText), data: { clientIp: "127.0.0.1" } } }
  }
  const handlerOf = (r: ReturnType<typeof rig>) =>
    createGnauralWsHandler({
      audioSession: { getStatus: () => ({ type: "audio_status", transportState: "idle", renderState: "idle" }) },
      getAudioAccessRoots: async () => [r.dir],
      renderStatus: r.renderer.renderStatus,
    } as never)

  test("снимок retrying и stopped — после audio_status; при нуле состояний — только audio_status; событие несёт всю диагностику", async () => {
    const r = rig()
    const ws = handlerOf(r)
    const empty = socketOf()
    ws.open(empty.socket as never)
    expect(empty.sent.map((s) => (JSON.parse(s) as { type: string }).type)).toEqual(["audio_status"])

    const file = r.writeSchedule("t")
    const source = r.makeSource()
    const live = { signal: new AbortController().signal }
    const stopped = source.acquire(file, "gnaural", [0], live)
    const p1 = await r.spawned(1)
    p1.pulse({ stage: "synth", done: 10, total: 100, serial: 1, what: "x" })
    await drain()
    r.stall()
    await r.spawned(2)
    r.renderer.renderStatus.stopAll()
    await expect(stopped).rejects.toBeInstanceOf(RenderStoppedError)
    const retrying = source.acquire(file, "gnaural", [1], live)
    const p3 = await r.spawned(3)
    p3.pulse({ stage: "load", done: 0, total: 100, serial: 2, what: "clip rain.flac" })
    await drain()
    r.stall()
    await r.spawned(4)

    const opened = socketOf()
    ws.open(opened.socket as never)
    const messages = opened.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
    expect(messages.map((m) => `${m.type}:${m.state ?? ""}`)).toEqual(["audio_status:", "render_status:stopped", "render_status:retrying"])
    for (const field of ["key", "filePath", "set", "kind", "stage", "what", "attempt", "stalledSec", "elapsedSec", "pid", "serial", "done", "total", "atMs"]) {
      expect(messages[2]).toHaveProperty(field)
    }
    expect(messages[2]).toMatchObject({ pid: p3.pid, serial: 2, stage: "load", what: "clip rain.flac", attempt: 1, total: 100 })
    ;(await r.spawned(4)).finish(RATE)
    await (await retrying).release()
  })

  test("render_stop_all / render_restart_all / render_redraw — по одной строке [ui:ws], заявлены модулем", async () => {
    const r = rig()
    const ws = handlerOf(r)
    const file = r.writeSchedule("u")
    const { socket } = socketOf()
    const logged: string[] = []
    const original = console.log
    console.log = (...aArgs: unknown[]) => {
      logged.push(aArgs.map(String).join(" "))
    }
    try {
      for (const message of [{ type: "render_stop_all" }, { type: "render_restart_all" }, { type: "render_redraw", filePath: file }]) {
        expect(ws.claims(message)).toBe(true)
        await ws.message(socket as never, JSON.stringify(message))
      }
    } finally {
      console.log = original
    }
    expect(logged.filter((l) => l.startsWith("[ui:ws] "))).toEqual(["[ui:ws] render_stop_all", "[ui:ws] render_restart_all", "[ui:ws] render_redraw"])
    expect(r.deletedSources).toEqual([file])
    expect(ws.claims({ type: "render_redraw" })).toBe(false) // без пути — не заявлено (хосту — invalid-message)
  })
})

describe("SLW-D13/D16: спектр — «остановлено» с кодом в ws; кусок не откатывается на полный", () => {
  const sessionRig = (r: ReturnType<typeof rig>, aFile: string) => {
    const worker = {
      send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
        if (aCommand.cmd === "open-analysis") {
          const window = Number(aCommand.window)
          return {
            ok: true, sampleRate: RATE, windowSize: window, hopSize: 512, fftLength: window, zeroPaddingFactor: 1,
            binCount: window / 2 + 1, frameCount: Math.floor((60 * RATE - window) / 512) + 1,
            durationS: 60, channelCount: 1, data: "magnitude", fscale: "linear", scale: "db",
            startHz: 0, stopHz: 22050, mode: "mono", samplesKey: `c:${String(aCommand.tileContentHash)}#0`,
          } as WorkerResponse
        }
        return { ok: true } as WorkerResponse
      },
      shutdown: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: aFile, fileKind: "gnaural" }),
      audioSource: r.makeSource("socket-s"),
      workerManager: worker as unknown as SpectrogramWorkerManager,
      ownsDependencies: false,
      chunkTempDir: join(r.dir, "chunk-temp"),
      chunkCacheDir: join(r.dir, "chunk-cache"),
      diag: (aLine) => r.lines.push(aLine),
    })
    let seq = 0
    const open = (aSolo: readonly number[]): Promise<SpectrogramServerMessage> =>
      session.handle({ type: "spectrogram:open", requestId: `o${(seq += 1)}`, window: 2048, hop: 512, soloVoiceIds: [...aSolo] })
    return { session, open }
  }

  test("полный рендер остановлен — spectrogram:error с code и key", async () => {
    const r = rig()
    const file = r.writeSchedule("v")
    const s = sessionRig(r, file)
    const reply = s.open([0])
    const p1 = await r.spawned(1)
    p1.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    await r.spawned(2)
    r.renderer.renderStatus.stopAll()
    const message = await reply
    expect(message).toMatchObject({ type: "spectrogram:error", code: RENDER_STOPPED_CODE })
    expect(message.type === "spectrogram:error" ? message.key : "").toBe(r.renderer.renderStatus.snapshot()[0]?.state === "stopped" ? (r.renderer.renderStatus.snapshot()[0] as { key: string }).key : "?")
    await s.session.dispose()
  })

  test("кусок заплатки: застой — повтор куском; «Остановить всё» — отказ открытия с кодом, без отката на полный; прочий сбой куска — откат на полный", async () => {
    const r = rig()
    const file = r.writeSchedule("w")
    const s = sessionRig(r, file)
    // Первое открытие: полный рендер набора, анализ жив.
    const first = s.open([0])
    await (await r.spawned(1)).finish(60 * RATE)
    expect((await first).type).toBe("spectrogram:opened")
    // Локальная правка → заплатка куском.
    writeFileSync(file, scheduleXml(0.9))
    const patched = s.open([0])
    const c1 = await r.spawned(2)
    expect(c1.range).not.toBeNull()
    c1.pulse({ stage: "synth", serial: 1, what: "x" })
    await drain()
    r.stall()
    const c2 = await r.spawned(3)
    expect(c2.range).toEqual(c1.range) // повтор куском
    r.renderer.renderStatus.stopAll()
    const reply = await patched
    expect(reply).toMatchObject({ type: "spectrogram:error", code: RENDER_STOPPED_CODE })
    await sleep(50)
    expect(engine.processes().length).toBe(3) // полного рендера после остановки нет
    expect(engine.processes().every((p, i) => i === 0 || p.range !== null)).toBe(true)

    // Прочий сбой куска (другая правка): откат на полный, как до SLW1.4.
    r.renderer.renderStatus.restartAll()
    writeFileSync(file, scheduleXml(0.3))
    const fallback = s.open([0])
    const c3 = await r.spawned(4)
    expect(c3.range).not.toBeNull()
    c3.fail(1, "boom")
    const full = await r.spawned(5)
    expect(full.range).toBeNull()
    await full.finish(60 * RATE)
    expect((await fallback).type).toBe("spectrogram:opened")
    await s.session.dispose()
  })
})
