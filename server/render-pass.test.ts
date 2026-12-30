// editor-tabs ET4.3 (ET-D8, SWR-D4/D5/D6): приоритет рендера и обрыв брошенного в ЕДИНОМ ПРОПУСКЕ.
//
// Без Gnaural.exe и без ОС: `setPriority` и обрыв дерева процесса — заглушки, а «процесс» — замыкание
// рендера, которое ждёт теста (`finish`) или обрыва (заглушка обрыва «убивает» его, как taskkill).
// Что запирается:
//   * живой спрос -> обычный приоритет; вкладка в фон -> idle, не брошенный, не обрывается, доходит до кэша;
//   * вкладка закрыта / сокет закрыт -> брошенный; третий брошенный обрывает СТАРЕЙШЕГО по началу рендера:
//     дерево по PID, временный WAV удалён, кэш не тронут, ждущие получают отказ; остальные два идут;
//   * новый живой спрос на фоновый/брошенный -> обычный приоритет и выход из числа брошенных;
//   * проигрыватель — всегда живой спрос, даже когда все вкладки освободили файл;
//   * повторное открытие того же пути (сохранение: другая ревизия) рендер не бросает;
//   * рендер с живым спросом потолком не ограничен и не обрывается никогда;
//   * след (SWR-D6): понижение, возврат, обрыв — файл, PID, сколько рендер уже шёл;
//   * SRD1.1 (F-0130): отозванный ждущий (прежний набор соло) выбывает из расчёта — рендер без ждущих брошен и под
//     потолком, хоть вкладка и живая; второй ждущий того же рендера свой спрос сохраняет.

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RenderAbortedError, createRenderPass, type RenderDemand, type RenderPass } from "./render-pass"

const OWNER = "socket-1"
const tab = (aFileKey: string, aOwner: string = OWNER): RenderDemand => ({ kind: "tab", owner: aOwner, fileKey: aFileKey })
const PLAYER: RenderDemand = { kind: "player" }

let dir = ""
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "render-pass-test-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})


interface Started {
  readonly name: string
  readonly pid: number
  readonly cachePath: string
  readonly tempPath: string
  /** Ожидание ждущего: резолвится путём кэша, отказом — ошибкой. */
  readonly result: Promise<string>
  /** Процесс «породился»: PID дошёл до пропуска. */
  readonly spawned: Promise<void>
  /** Процесс дорендерил: переименование temp -> кэш, как в настоящем замыкании. */
  readonly finish: () => void
}

interface Rig {
  readonly pass: RenderPass
  readonly priorities: Array<{ pid: number; level: string }>
  readonly killed: number[]
  readonly lines: string[]
  /**
   * Запустить рендер «файла»: PID выдаётся по порядку (101, 102…), временный WAV существует, кэш пишется при
   * `finish`. Вкладка (`tab`) по умолчанию «живая» — как открытие, которое сделало `acquire({activate})`;
   * `activate: false` — рендер рождается без живого спроса.
   */
  readonly start: (aName: string, aDemand: RenderDemand, aActivate?: boolean, aSignal?: AbortSignal) => Started
}

const makeRig = (aLowerDelayMs = 0): Rig => {
  const priorities: Array<{ pid: number; level: string }> = []
  const killed: number[] = []
  const lines: string[] = []
  const gates = new Map<number, { finish: () => void; die: () => void }>()
  let clock = 1000
  let nextPid = 100
  const pass = createRenderPass({
    lowerDelayMs: aLowerDelayMs,
    setPriority: (aPid, aLevel) => {
      priorities.push({ pid: aPid, level: aLevel })
    },
    killTree: async (aPid) => {
      killed.push(aPid)
      gates.get(aPid)?.die() // настоящий taskkill: процесс умирает, замыкание рендера видит отказ
    },
    diag: (aLine) => lines.push(aLine),
    now: () => (clock += 10),
  })
  const start = (aName: string, aDemand: RenderDemand, aActivate = true, aSignal?: AbortSignal): Started => {
    if (aDemand.kind === "tab" && aActivate) pass.control.setFileState(aDemand.owner, aDemand.fileKey, "active")
    const pid = (nextPid += 1)
    const cachePath = join(dir, `${aName}.wav`)
    const tempPath = join(dir, `.tmp-${aName}.wav`)
    let markSpawned: () => void = () => undefined
    const spawned = new Promise<void>((aResolve) => {
      markSpawned = aResolve
    })
    const result = pass.renderOnce(cachePath, { demand: aDemand, label: `${aName}.gnaural`, signal: aSignal }, async (aJob) => {
      aJob.setTempWav(tempPath)
      await writeFile(tempPath, "partial")
      const gate = new Promise<void>((aResolve, aReject) => {
        gates.set(pid, { finish: aResolve, die: () => aReject(new Error("process killed")) })
      })
      gate.catch(() => undefined)
      aJob.onSpawn(pid)
      markSpawned()
      await gate
      if (aJob.isAborted()) throw new RenderAbortedError(aName)
      await writeFile(cachePath, "wav")
      await unlink(tempPath)
    })
    result.catch(() => undefined) // отказ оборванного тест читает сам, где ждёт его
    return { name: aName, pid, cachePath, tempPath, result, spawned, finish: () => gates.get(pid)?.finish() }
  }
  return { pass, priorities, killed, lines, start }
}

/** Дождаться условия (запись temp-файла и вызовы заглушек идут через файловую систему). */
const until = async (aCondition: () => boolean): Promise<void> => {
  for (let k = 0; k < 400 && !aCondition(); k += 1) await new Promise((aResolve) => setTimeout(aResolve, 5))
  expect(aCondition()).toBe(true)
}

const outcomeOf = (aPromise: Promise<unknown>): Promise<unknown> => aPromise.then(() => "ok", (aError: unknown) => aError)

describe("linux-macos LMX7.5: вне Windows понижение с задержкой — вернуть приоритет там нельзя", () => {
  const DELAY_MS = 40
  const pause = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

  test("спрос пропал и вернулся раньше срока — процесс не тронут", async () => {
    const rig = makeRig(DELAY_MS)
    const a = rig.start("a", tab("fileA"))
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "background")
    rig.pass.control.setFileState(OWNER, "fileA", "active")
    await pause(DELAY_MS * 3)
    expect(rig.priorities).toEqual([])
    expect(rig.lines.filter((aLine) => aLine.includes("idle"))).toEqual([])
    a.finish()
    await a.result
  })

  test("спроса нет дольше срока — понижен один раз; пропажа после возврата отсчитывается заново", async () => {
    const rig = makeRig(DELAY_MS)
    const a = rig.start("a", tab("fileA"))
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "background")
    expect(rig.priorities).toEqual([])
    await until(() => rig.priorities.length > 0)
    expect(rig.priorities).toEqual([{ pid: a.pid, level: "idle" }])
    expect(rig.lines.filter((aLine) => aLine.includes("понижен до idle (фон)")).length).toBe(1)
    rig.pass.control.setFileState(OWNER, "fileA", "active")
    expect(rig.priorities.at(-1)).toEqual({ pid: a.pid, level: "normal" })
    a.finish()
    await a.result
  })

  test("рендер кончился раньше срока — вышедший процесс не трогают", async () => {
    const rig = makeRig(DELAY_MS)
    const a = rig.start("a", tab("fileA"))
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "background")
    a.finish()
    await a.result
    await pause(DELAY_MS * 3)
    expect(rig.priorities).toEqual([])
  })
})

describe("ET4.3: единый пропуск — приоритет по спросу", () => {
  test("1. живой спрос — обычный; вкладка в фон — idle, не брошенный, не обрывается, доходит до кэша", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    await a.spawned
    expect(rig.priorities).toEqual([]) // активная вкладка: обычный приоритет с первой до последней секунды

    rig.pass.control.setFileState(OWNER, "fileA", "background")
    expect(rig.priorities).toEqual([{ pid: a.pid, level: "idle" }])
    expect(rig.pass.stats()).toEqual({ inFlight: 1, abandoned: 0 })

    // Сколько бы ни было фоновых — потолок их не считает и не обрывает.
    const others = ["b", "c", "d"].map((aName) => rig.start(aName, tab(`file-${aName}`)))
    for (const job of others) {
      await job.spawned
      rig.pass.control.setFileState(OWNER, `file-${job.name}`, "background")
    }
    expect(rig.pass.stats()).toEqual({ inFlight: 4, abandoned: 0 })
    expect(rig.killed).toEqual([])

    const all = [a, ...others]
    for (const job of all) job.finish()
    expect(await Promise.all(all.map((aJob) => aJob.result))).toEqual(all.map((aJob) => aJob.cachePath))
    expect(existsSync(a.cachePath)).toBe(true) // фоновый рендер дошёл до кэша
    expect(rig.killed).toEqual([])
    expect(rig.pass.stats().inFlight).toBe(0)
  })

  test("2. вкладка закрыта и закрытие сокета — брошенный; третий обрывает старейшего, два других идут", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    const b = rig.start("b", tab("fileB"))
    const c = rig.start("c", tab("fileC"))
    await Promise.all([a.spawned, b.spawned, c.spawned])

    rig.pass.control.setFileState(OWNER, "fileA", "closed") // вкладка закрыта
    expect(rig.pass.stats()).toEqual({ inFlight: 3, abandoned: 1 })
    expect(rig.priorities).toEqual([{ pid: a.pid, level: "idle" }])
    rig.pass.control.dropOwner(OWNER) // закрылся сокет: B и C остались без спроса
    // B стал брошенным вторым, C — третьим: обрывается старейший по началу рендера — A.
    expect(await outcomeOf(a.result)).toBeInstanceOf(RenderAbortedError)
    expect(rig.killed).toEqual([a.pid])
    expect(existsSync(a.tempPath)).toBe(false) // временный WAV удалён
    expect(existsSync(a.cachePath)).toBe(false) // кэш не тронут
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 2 })

    // Двое других продолжают и доходят до кэша.
    b.finish()
    c.finish()
    expect(await b.result).toBe(b.cachePath)
    expect(await c.result).toBe(c.cachePath)
    expect(existsSync(b.cachePath) && existsSync(c.cachePath)).toBe(true)
    expect(rig.killed).toEqual([a.pid])
  })

  test("2б. все ждущие оборванного рендера получают отказ; возврат к файлу рендерит заново", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    const aSecond = rig.pass.renderOnce(a.cachePath, { demand: tab("fileA", "socket-2"), label: "a.gnaural" }, async () => {
      throw new Error("второй ждущий не запускает свой рендер")
    })
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "closed") // у A ни одного живого спроса: брошен (1)
    const b = rig.start("b", tab("fileB"), false) // рождён брошенным (2)
    const c = rig.start("c", tab("fileC"), false) // третий -> A оборван
    expect(await outcomeOf(a.result)).toBeInstanceOf(RenderAbortedError)
    expect(await outcomeOf(aSecond)).toBeInstanceOf(RenderAbortedError)
    expect(rig.killed).toEqual([a.pid])

    // Возврат к оборванному файлу: запись из карты убрана — это НОВЫЙ рендер со своим процессом.
    const again = rig.start("a", tab("fileA"))
    await again.spawned
    expect(again.pid).not.toBe(a.pid)
    again.finish()
    expect(await again.result).toBe(a.cachePath)
    b.finish()
    c.finish()
    await Promise.all([b.result, c.result])
  })

  test("3. новый живой спрос на фоновый и на брошенный рендер возвращает обычный приоритет", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    const b = rig.start("b", tab("fileB"))
    await Promise.all([a.spawned, b.spawned])
    rig.pass.control.setFileState(OWNER, "fileA", "background")
    rig.pass.control.setFileState(OWNER, "fileB", "closed")
    expect(rig.priorities).toEqual([{ pid: a.pid, level: "idle" }, { pid: b.pid, level: "idle" }])
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 1 })

    // Вернулись к файлу B: тот же путь кэша, новое открытие с живым спросом (другой сокет тоже подходит).
    rig.pass.control.setFileState("socket-2", "fileB", "active")
    const joined = rig.pass.renderOnce(b.cachePath, { demand: tab("fileB", "socket-2"), label: "b.gnaural" }, async () => {
      throw new Error("не запускается: рендер уже идёт")
    })
    expect(rig.priorities.at(-1)).toEqual({ pid: b.pid, level: "normal" })
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 0 })

    // И на фоновый A — живой спрос в том же сокете.
    rig.pass.control.setFileState(OWNER, "fileA", "active")
    expect(rig.priorities.at(-1)).toEqual({ pid: a.pid, level: "normal" })

    a.finish()
    b.finish()
    expect(await a.result).toBe(a.cachePath)
    expect(await b.result).toBe(b.cachePath)
    expect(await joined).toBe(b.cachePath)
    expect(rig.killed).toEqual([])
  })

  test("4. спрос проигрывателя держит обычный приоритет, когда все вкладки освободили файл", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    const player = rig.pass.renderOnce(a.cachePath, { demand: PLAYER, label: "a.gnaural" }, async () => {
      throw new Error("не запускается: рендер уже идёт")
    })
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "closed")
    rig.pass.control.dropOwner(OWNER)
    expect(rig.priorities).toEqual([]) // проигрыватель ждёт — понижать нельзя
    expect(rig.pass.stats()).toEqual({ inFlight: 1, abandoned: 0 })

    // Рендер, начатый самим проигрывателем, не бывает брошенным, пока проигрыватель его ждёт.
    const own = rig.start("own", PLAYER)
    await own.spawned
    rig.pass.control.dropOwner(OWNER)
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 0 })
    expect(rig.priorities).toEqual([])

    a.finish()
    own.finish()
    expect(await a.result).toBe(a.cachePath)
    expect(await player).toBe(a.cachePath)
    expect(await own.result).toBe(own.cachePath)
    expect(rig.killed).toEqual([])
  })

  test("5. повторное открытие того же пути (сохранение: другая ревизия) рендер не бросает", async () => {
    const rig = makeRig()
    // Ревизия 1 файла идёт; пришло сохранение — открытие ревизии 2 того же файла (другой путь кэша),
    // состояние спроса файла по-прежнему «живое»; `start` повторно оживляет его, как acquire({activate}).
    const rev1 = rig.start("rev1", tab("fileA"))
    await rev1.spawned
    const rev2 = rig.start("rev2", tab("fileA"))
    await rev2.spawned
    expect(rig.priorities).toEqual([])
    expect(rig.pass.stats()).toEqual({ inFlight: 2, abandoned: 0 })
    expect(rig.killed).toEqual([])
    rev1.finish()
    rev2.finish()
    expect(await rev1.result).toBe(rev1.cachePath)
    expect(await rev2.result).toBe(rev2.cachePath)
  })

  test("6. рендеры с живым спросом потолком не ограничены и не обрываются никогда", async () => {
    const rig = makeRig()
    const live = ["a", "b", "c", "d", "e"].map((aName) => rig.start(aName, tab(`file-${aName}`)))
    await Promise.all(live.map((aJob) => aJob.spawned))
    // Брошенные рядом с ними потолок исполняют — но не трогают живых.
    const dead = ["x", "y", "z"].map((aName) => rig.start(aName, tab(`file-${aName}`, "other"), false))
    await Promise.all(dead.map((aJob) => aJob.spawned))
    await until(() => rig.killed.length === 1)
    expect(rig.killed).toEqual([dead[0]!.pid])
    expect(rig.pass.stats()).toEqual({ inFlight: 7, abandoned: 2 })
    expect(rig.priorities.filter((aEntry) => live.some((aJob) => aJob.pid === aEntry.pid))).toEqual([])
    for (const job of live) job.finish()
    for (const job of dead.slice(1)) job.finish()
    for (const job of live) expect(await job.result).toBe(job.cachePath)
    expect(rig.killed).toEqual([dead[0]!.pid])
  })

  test("7. след (SWR-D6): понижение, возврат и обрыв называют файл, PID и сколько рендер шёл", async () => {
    const rig = makeRig()
    const a = rig.start("a", tab("fileA"))
    await a.spawned
    rig.pass.control.setFileState(OWNER, "fileA", "background")
    rig.pass.control.setFileState(OWNER, "fileA", "active")
    rig.pass.control.setFileState(OWNER, "fileA", "closed")
    const b = rig.start("b", tab("fileB"), false)
    const c = rig.start("c", tab("fileC"), false)
    await Promise.all([b.spawned, c.spawned])
    await outcomeOf(a.result)
    const has = (aPattern: RegExp): boolean => rig.lines.some((aLine) => aPattern.test(aLine))
    expect(has(/render понижен до idle \(фон\) файл=a\.gnaural pid=101 ms=\d+/)).toBe(true)
    expect(has(/render обычный приоритет \(спрос\) файл=a\.gnaural pid=101 ms=\d+/)).toBe(true)
    expect(has(/render понижен до idle \(брошен\) файл=a\.gnaural pid=101 ms=\d+/)).toBe(true)
    expect(has(/render ОБОРВАН брошенный \(третий\) файл=a\.gnaural pid=101 ms=\d+/)).toBe(true)
    // Рендер, рождённый уже брошенным, понижается в момент появления процесса.
    expect(has(/render понижен до idle \(брошен\) файл=b\.gnaural pid=102 ms=\d+/)).toBe(true)
    b.finish()
    c.finish()
    await Promise.all([b.result, c.result])
  })

  test("8. обрыв до появления процесса: PID приходит позже — дерево гасится сразу", async () => {
    const killed: number[] = []
    const pass = createRenderPass({ setPriority: () => undefined, killTree: async (aPid) => { killed.push(aPid) } })
    let spawn: (aPid: number) => void = () => undefined
    let abortedAtSpawn = false
    const result = pass.renderOnce(join(dir, "late.wav"), { demand: tab("late") }, async (aJob) => {
      await new Promise<void>((aResolve) => {
        spawn = (aPid) => {
          aJob.onSpawn(aPid)
          abortedAtSpawn = aJob.isAborted()
          aResolve()
        }
      })
    })
    // Ни у кого нет живого спроса: первый, p и q — брошенные, q — третий -> первый оборван ещё без PID.
    const others = ["p", "q"].map((aName) => pass.renderOnce(join(dir, `${aName}.wav`), { demand: tab(aName) }, () => new Promise<void>(() => undefined)))
    others.forEach((aPromise) => aPromise.catch(() => undefined))
    expect(await outcomeOf(result)).toBeInstanceOf(RenderAbortedError)
    expect(killed).toEqual([])
    spawn(777)
    expect(abortedAtSpawn).toBe(true)
    expect(killed).toEqual([777])
  })
})

// solo-render-demand SRD1.1 (F-0130, SRD-D1–D3): спрос — у открытия, а не у файла. Вкладка показывает файл
// («живая»), но открытие, которое клиент отозвал (перебито новым набором соло, график закрыт), из расчёта уровня
// выбывает: рендер, которого больше не ждёт никто, — брошенный (idle, потолок SWR-D5), а обещание отозванного
// сразу отвергается RenderWithdrawnError. До SRD1.1 пять смен соло при открытой вкладке давали пять «живых»
// рендеров без потолка (в T-05 — до 19 одновременно).
const isWithdrawn = (aOutcome: unknown): boolean => aOutcome instanceof Error && aOutcome.name === "RenderWithdrawnError"

describe("SRD1.1: отзыв ждущего — рендер прежнего набора соло, которого никто не ждёт, брошен", () => {
  test("1. пять наборов соло одной живой вкладки, четыре прежних отозваны: живой один, брошенных два, старейшие оборваны", async () => {
    const rig = makeRig()
    const sets = ["mix", "s046", "s0469", "s469", "s46912"]
    const controllers = sets.map(() => new AbortController())
    const jobs = sets.map((aName, aIndex) => rig.start(aName, tab("forest"), true, controllers[aIndex]!.signal))
    await Promise.all(jobs.map((aJob) => aJob.spawned))
    expect(rig.pass.stats()).toEqual({ inFlight: 5, abandoned: 0 })

    // Клиент перебивает каждое прежнее открытие новым: отзывы по порядку.
    for (const controller of controllers.slice(0, 4)) controller.abort()

    for (const job of jobs.slice(0, 4)) expect(isWithdrawn(await outcomeOf(job.result))).toBe(true)
    // Третий брошенный обрывает старейшего, четвёртый — следующего: оборваны mix и s046.
    await until(() => rig.killed.length === 2)
    expect(rig.killed).toEqual([jobs[0]!.pid, jobs[1]!.pid])
    expect(rig.pass.stats()).toEqual({ inFlight: 3, abandoned: 2 })
    // Отозванные понижены до idle; живой (последний набор) — обычный приоритет всё время.
    expect(rig.priorities.map((aEntry) => aEntry.pid).sort()).toEqual(jobs.slice(0, 4).map((aJob) => aJob.pid).sort())
    expect(rig.priorities.every((aEntry) => aEntry.level === "idle")).toBe(true)
    // След называет отзыв.
    expect(rig.lines.some((aLine) => /render ждущий отозван \(осталось 0\) файл=mix\.gnaural pid=101 ms=\d+/.test(aLine))).toBe(true)

    // Брошенные досчитывают до кэша (как фон), живой — тоже.
    for (const job of jobs.slice(2)) job.finish()
    expect(await jobs[4]!.result).toBe(jobs[4]!.cachePath)
    await until(() => existsSync(jobs[2]!.cachePath) && existsSync(jobs[3]!.cachePath))
    expect(existsSync(jobs[0]!.cachePath) || existsSync(jobs[1]!.cachePath)).toBe(false)
    await until(() => rig.pass.stats().inFlight === 0)
  })

  test("2. два ждущих одного рендера: отзыв одного не понижает рендер, второй получает путь кэша", async () => {
    const rig = makeRig()
    const first = new AbortController()
    const second = new AbortController()
    const a = rig.start("a", tab("forest"), true, first.signal)
    const aSecond = rig.pass.renderOnce(a.cachePath, { demand: tab("forest"), label: "a.gnaural", signal: second.signal }, async () => {
      throw new Error("второй желающий не должен запускать свой рендер")
    })
    await a.spawned
    first.abort()
    expect(isWithdrawn(await outcomeOf(a.result))).toBe(true)
    expect(rig.priorities).toEqual([]) // второй ждущий жив — рендер обычный
    expect(rig.pass.stats()).toEqual({ inFlight: 1, abandoned: 0 })
    expect(rig.pass.waiterCount()).toBe(1)
    a.finish()
    expect(await aSecond).toBe(a.cachePath)
    expect(rig.killed).toEqual([])
  })

  test("3. отзыв после завершения рендера — ничего: путь уже отдан, следа и пересчёта нет", async () => {
    const rig = makeRig()
    const controller = new AbortController()
    const a = rig.start("a", tab("forest"), true, controller.signal)
    await a.spawned
    a.finish()
    expect(await a.result).toBe(a.cachePath)
    controller.abort()
    expect(rig.lines.some((aLine) => aLine.includes("отозван"))).toBe(false)
    expect(rig.pass.stats()).toEqual({ inFlight: 0, abandoned: 0 })
  })

  test("4. открытие, отозванное до вызова, рендер не запускает и не присоединяется к идущему", async () => {
    const rig = makeRig()
    const controller = new AbortController()
    controller.abort()
    let produced = false
    const early = rig.pass.renderOnce(join(dir, "early.wav"), { demand: tab("forest"), label: "early.gnaural", signal: controller.signal }, async () => {
      produced = true
    })
    expect(isWithdrawn(await outcomeOf(early))).toBe(true)
    expect(produced).toBe(false)
    expect(rig.pass.stats()).toEqual({ inFlight: 0, abandoned: 0 })

    const a = rig.start("a", tab("forest"))
    await a.spawned
    const late = rig.pass.renderOnce(a.cachePath, { demand: tab("forest"), signal: controller.signal }, async () => undefined)
    expect(isWithdrawn(await outcomeOf(late))).toBe(true)
    expect(rig.pass.waiterCount()).toBe(1)
    a.finish()
    expect(await a.result).toBe(a.cachePath)
  })
})
