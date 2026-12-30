// editor-tabs ET4.3 (ET-D8, SWR-D4/D5): спрос вкладки доходит до единого пропуска по настоящей цепочке
// SpectrogramAudioSource -> wavCache (createAudioRenderer) -> renderPass, а PID порождённого процесса — от
// рендера (крючок `onSpawn`) до `setPriority`/обрыва. Без Gnaural.exe: рендер подставной, `setPriority` и
// обрыв дерева — заглушки в пропуске. Юниты самого пропуска — render-pass.test.ts.
//
// Запирается то, чего юниты пропуска не видят:
//   * `acquire({ activate })` оживляет спрос, `setFileDemand` его меняет, `dropDemands` снимает;
//   * PID из рендера источника достигает пропуска (приоритет idle целится в него);
//   * повторное открытие того же файла (`activate`) не бросает рендер и возвращает обычный приоритет;
//   * спрос без `renderDemand` (старое поведение) и вызов кэша без `demand` — проигрыватель, обычный приоритет.

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAudioRenderer } from "./audio-render"
import { RenderAbortedError, createRenderPass } from "./render-pass"
import { SpectrogramAudioSource, type GnauralRenderFn } from "./spectrogram-audio-source"

let dir = ""
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "render-priority-test-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const until = async (aCondition: () => boolean): Promise<void> => {
  for (let k = 0; k < 400 && !aCondition(); k += 1) await new Promise((aResolve) => setTimeout(aResolve, 5))
  expect(aCondition()).toBe(true)
}

const makeRig = () => {
  const priorities: Array<{ pid: number; level: string }> = []
  const killed: number[] = []
  const gates = new Map<number, { finish: () => void; die: () => void }>()
  const spawned: Array<{ pid: number; input: string; out: string }> = []
  let nextPid = 500
  const renderPass = createRenderPass({
    lowerDelayMs: 0,
    setPriority: (aPid, aLevel) => {
      priorities.push({ pid: aPid, level: aLevel })
    },
    killTree: async (aPid) => {
      killed.push(aPid)
      gates.get(aPid)?.die()
    },
  })
  const renderer = createAudioRenderer({
    gnauralExePath: "",
    gnauralCwd: dir,
    audioRenderCacheDir: join(dir, "cache"),
    audioConversionCacheDir: join(dir, "conv"),
    audioCacheManifest: { record: async () => undefined } as never,
    projectVoiceMuteMap: async () => new Map(),
    projectTempDir: async () => null,
    fallbackDurationSec: () => null,
    renderPass,
  })
  // «Процесс»: сообщает PID крючком, пишет частичный WAV и ждёт теста (finish) или обрыва (die).
  const renderGnaural: GnauralRenderFn = async (aInput, aOut, _aExtra, aHooks) => {
    const pid = (nextPid += 1)
    const gate = new Promise<void>((aResolve, aReject) => {
      gates.set(pid, { finish: aResolve, die: () => aReject(new Error("process killed")) })
    })
    gate.catch(() => undefined)
    await writeFile(aOut, "partial")
    spawned.push({ pid, input: aInput, out: aOut })
    aHooks?.onSpawn?.(pid)
    await gate
    await writeFile(aOut, "wav")
  }
  const makeSource = (aOwner: string | null) =>
    new SpectrogramAudioSource({
      wavCache: renderer.spectrogramWavCache,
      renderGnaural,
      statFile: async () => ({ mtimeMs: 1 }),
      ...(aOwner === null ? {} : { renderDemand: { control: renderer.renderDemand, owner: aOwner } }),
    })
  const newFile = async (aName: string): Promise<string> => {
    const path = join(dir, `${aName}.gnaural`)
    await writeFile(path, `<gnaural><name>${aName}</name></gnaural>`)
    return path
  }
  const finish = (aPid: number): void => gates.get(aPid)?.finish()
  return { renderPass, renderer, makeSource, newFile, priorities, killed, spawned, finish }
}

describe("ET4.3: спрос вкладки и PID — по настоящей цепочке источника звука", () => {
  test("PID рендера достигает пропуска: фон -> idle по этому PID, возврат (activate) -> обычный", async () => {
    const rig = makeRig()
    const source = rig.makeSource("socket-1")
    const file = await rig.newFile("a")

    const acquired = source.acquire(file, "gnaural", [], { activate: true })
    await until(() => rig.spawned.length === 1)
    const { pid } = rig.spawned[0]!
    expect(rig.priorities).toEqual([]) // показанная вкладка: обычный приоритет

    source.setFileDemand(file, "background") // ET4.1 шлёт release-file при уходе в фон
    expect(rig.priorities).toEqual([{ pid, level: "idle" }])
    expect(rig.renderPass.stats()).toEqual({ inFlight: 1, abandoned: 0 })

    // Вернулись к файлу: новое открытие с activate присоединяется к идущему рендеру (одного процесса — достаточно).
    const second = source.acquire(file, "gnaural", [], { activate: true })
    expect(rig.priorities.at(-1)).toEqual({ pid, level: "normal" })
    // Второе открытие доходит до пропуска через несколько await: ждём, пока оно ПРИСОЕДИНИЛОСЬ — иначе
    // рендер мог успеть кончиться, и оно (законно) запустило бы свой, который тест не завершает.
    await until(() => rig.renderPass.waiterCount() === 2)
    expect(rig.spawned.length).toBe(1)

    rig.finish(pid)
    const [first, again] = await Promise.all([acquired, second])
    expect(existsSync(first.wavPath)).toBe(true) // кэш получил готовый звук
    expect(first.wavPath).toBe(again.wavPath)
    await first.release()
    await again.release()
  })

  test("закрыта вкладка / закрыт сокет — брошен; третий брошенный обрывает старейшего по PID", async () => {
    const rig = makeRig()
    const source = rig.makeSource("socket-1")
    const files = await Promise.all(["a", "b", "c"].map((aName) => rig.newFile(aName)))
    // По одному и в порядке: «старейший» — тот, чей рендер начался раньше, а до пропуска открытия идут через
    // несколько await, и одновременный запуск не гарантирует ни порядок рендеров, ни порядок PID.
    const opens: Array<ReturnType<typeof source.acquire>> = []
    for (const file of files) {
      opens.push(source.acquire(file, "gnaural", [], { activate: true }))
      await until(() => rig.spawned.length === opens.length)
    }
    const outcomes = opens.map((aPromise) => aPromise.then(() => "ok", (aError: unknown) => aError))
    const pids = rig.spawned.map((aEntry) => aEntry.pid)

    source.setFileDemand(files[0]!, "closed")
    expect(rig.renderPass.stats()).toEqual({ inFlight: 3, abandoned: 1 })
    source.dropDemands() // сокет закрылся: оставшиеся два остались без спроса
    expect(await outcomes[0]).toBeInstanceOf(RenderAbortedError)
    expect(rig.killed).toEqual([pids[0]!])
    expect(existsSync(rig.spawned[0]!.out)).toBe(false) // временный WAV оборванного удалён

    rig.finish(pids[1]!)
    rig.finish(pids[2]!)
    const survivors = await Promise.all([opens[1]!, opens[2]!])
    for (const handle of survivors) {
      expect(existsSync(handle.wavPath)).toBe(true)
      await handle.release()
    }
  })

  test("рендер другого сокета держит обычный приоритет, пока его вкладка показывает файл", async () => {
    const rig = makeRig()
    const one = rig.makeSource("socket-1")
    const two = rig.makeSource("socket-2")
    const file = await rig.newFile("shared")

    const first = one.acquire(file, "gnaural", [], { activate: true })
    await until(() => rig.spawned.length === 1)
    const second = two.acquire(file, "gnaural", [], { activate: true }) // тот же звук: ждёт чужой рендер
    await until(() => rig.renderPass.waiterCount() === 2)
    one.setFileDemand(file, "closed")
    one.dropDemands()
    expect(rig.priorities).toEqual([]) // у второго окна вкладка жива
    expect(rig.renderPass.stats()).toEqual({ inFlight: 1, abandoned: 0 })

    two.setFileDemand(file, "background")
    expect(rig.priorities).toEqual([{ pid: rig.spawned[0]!.pid, level: "idle" }])
    rig.finish(rig.spawned[0]!.pid)
    for (const handle of await Promise.all([first, second])) await handle.release()
  })

  test("acquire без activate состояние не оживляет: достройка освобождённого файла остаётся брошенной", async () => {
    const rig = makeRig()
    const source = rig.makeSource("socket-1")
    const file = await rig.newFile("bg")
    source.setFileDemand(file, "closed")
    const pending = source.acquire(file, "gnaural", []) // фоновая достройка / пересбор — не открытие
    await until(() => rig.spawned.length === 1)
    expect(rig.priorities).toEqual([{ pid: rig.spawned[0]!.pid, level: "idle" }])
    expect(rig.renderPass.stats()).toEqual({ inFlight: 1, abandoned: 1 })
    rig.finish(rig.spawned[0]!.pid)
    await (await pending).release()
  })

  test("без renderDemand и вызов кэша без demand — проигрыватель: обычный приоритет, ничего не понижается", async () => {
    const rig = makeRig()
    const source = rig.makeSource(null)
    const file = await rig.newFile("legacy")
    const pending = source.acquire(file, "gnaural", [], { activate: true })
    await until(() => rig.spawned.length === 1)
    source.setFileDemand(file, "closed") // нет учёта спроса — молчаливый no-op
    source.dropDemands()
    expect(rig.priorities).toEqual([])
    expect(rig.renderPass.stats()).toEqual({ inFlight: 1, abandoned: 0 })
    rig.finish(rig.spawned[0]!.pid)
    await (await pending).release()
  })
})

// solo-render-demand SRD1.2 (F-0130, SRD-D4): сигнал отзыва открытия идёт по НАСТОЯЩЕЙ цепочке
// acquire -> createEntry -> wavCache (createAudioRenderer) -> renderOnce: отозванный acquire отвергается
// RenderWithdrawnError и ссылку на запись кэша не берёт; рендер без ждущих — брошенный (idle по его PID) и
// доходит до кэша; следующее открытие того же набора берёт готовый WAV без второго процесса.
describe("SRD1.2: отзыв открытия по настоящей цепочке источника звука", () => {
  test("отозванный acquire: RenderWithdrawnError, рендер брошен (idle по PID), кэш потом отдаёт WAV без второго рендера", async () => {
    const rig = makeRig()
    const source = rig.makeSource("socket-1")
    const file = await rig.newFile("forest")
    const cancel = new AbortController()

    const acquired = source.acquire(file, "gnaural", [0], { activate: true, signal: cancel.signal })
    acquired.catch(() => undefined)
    await until(() => rig.spawned.length === 1)
    const { pid } = rig.spawned[0]!
    expect(rig.priorities).toEqual([]) // живая вкладка, живой ждущий — обычный

    cancel.abort() // spectrogram:cancel-open
    const outcome = await acquired.then(() => "ok", (aError: unknown) => aError)
    expect(outcome instanceof Error && outcome.name === "RenderWithdrawnError").toBe(true)
    expect(rig.priorities).toEqual([{ pid, level: "idle" }]) // вкладка жива, но ждать этот рендер некому
    expect(rig.renderPass.stats()).toEqual({ inFlight: 1, abandoned: 1 })

    rig.finish(pid)
    await until(() => rig.renderPass.stats().inFlight === 0)
    // Следующее открытие того же набора: готовый WAV из кэша, второго процесса нет; ссылка — только его.
    const again = await source.acquire(file, "gnaural", [0], { activate: true })
    expect(existsSync(again.wavPath)).toBe(true)
    expect(rig.spawned.length).toBe(1)
    expect(rig.killed).toEqual([])
    await again.release()
  })
})
