// editor-tabs ET4.3 (ET-D8, SWR-D4): что сессия спектрограммы говорит единому пропуску о спросе вкладки.
//
//   * открытие файла оживляет спрос вкладки (`acquire(..., { activate: true })`), фоновая достройка и пересбор — нет;
//   * `spectrogram:release-file` с причиной «background» (или без причины — старый клиент) переводит спрос
//     файла в «фон», с причиной «closed» — в «закрыт»; чужой файл не трогается;
//   * закрытие сессии (сокета) снимает все спросы (`dropDemands`);
//   * гард протокола принимает `reason` только из двух слов.
//
// Источник звука и воркер — подставные (как в spectrogram-session-release-file.test.ts): без Gnaural.exe.

import { describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { FileDemandState } from "./render-pass"
import type { SpectrogramAcquireOptions, SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import { isSpectrogramClientMessage } from "./protocol"

const PARAMS = { window: 2048, hop: 512 } as const
const A = "C:\\tabs\\A.wav"
const B = "C:\\tabs\\B.wav"

const newSession = (aRenderGate?: Promise<void>) => {
  const acquires: Array<{ filePath: string; options: SpectrogramAcquireOptions | undefined }> = []
  const demands: Array<{ filePath: string; state: FileDemandState }> = []
  let dropped = 0
  const handleOf = (aFilePath: string): SpectrogramWavHandle => ({
    wavPath: `${aFilePath}.wav`,
    fileKind: "wav",
    rendered: false,
    mtimeMs: 1,
    contentHash: `hash:${aFilePath}`,
    release: async () => undefined,
  })
  const source = {
    acquire: async (aFilePath: string, _aKind: string, _aSolo: unknown, aOptions?: SpectrogramAcquireOptions) => {
      acquires.push({ filePath: aFilePath, options: aOptions })
      if (aRenderGate !== undefined) await aRenderGate // «рендер идёт»
      return handleOf(aFilePath)
    },
    setFileDemand: (aFilePath: string, aState: FileDemandState) => {
      demands.push({ filePath: aFilePath, state: aState })
    },
    dropDemands: () => {
      dropped += 1
    },
    dispose: async () => undefined,
  } as unknown as SpectrogramAudioSource
  const worker = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        return {
          ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048, zeroPaddingFactor: 1,
          binCount: 1025, frameCount: 86, durationS: 1, channelCount: 1, data: "magnitude", fscale: "linear",
          scale: "db", startHz: 0, stopHz: 22050, mode: "mono", samplesKey: `c:${String(aCommand.tileContentHash)}#0`,
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  } as unknown as SpectrogramWorkerManager
  const session = new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: aMessage.filePath ?? "", fileKind: "wav" }),
    audioSource: source,
    workerManager: worker,
    ownsDependencies: false,
  })
  return { session, acquires, demands, dropped: () => dropped }
}

let requestSeq = 0
const open = (aSession: SpectrogramSession, aFilePath: string) =>
  aSession.handle({ type: "spectrogram:open", requestId: `open-${++requestSeq}`, filePath: aFilePath, ...PARAMS })

const release = (aSession: SpectrogramSession, aFilePath: string, aReason?: "background" | "closed") =>
  aSession.handle({
    type: "spectrogram:release-file",
    requestId: `release-${++requestSeq}`,
    filePath: aFilePath,
    ...(aReason === undefined ? {} : { reason: aReason }),
  })

describe("ET4.3: сессия спектрограммы -> спрос вкладки в едином пропуске", () => {
  test("открытие оживляет спрос вкладки (activate)", async () => {
    const { session, acquires } = newSession()
    await open(session, A)
    expect(acquires.map((aEntry) => ({ filePath: aEntry.filePath, activate: aEntry.options?.activate }))).toEqual([
      { filePath: A, activate: true },
    ])
    // SRD-D4 (F-0130): у каждого открытия — свой сигнал отзыва спроса (spectrogram:cancel-open), ещё не сработавший.
    expect(acquires[0]!.options?.signal).toBeInstanceOf(AbortSignal)
    expect(acquires[0]!.options?.signal?.aborted).toBe(false)
  })

  test("release-file без причины и с «background» — фон, с «closed» — закрыта; чужой файл не трогается", async () => {
    const { session, demands } = newSession()
    await open(session, A)
    await open(session, B)

    await release(session, A) // старый клиент: причины нет
    await release(session, A, "background")
    await release(session, A, "closed")
    expect(demands).toEqual([
      // ET5.1: открытие — сразу «живой» спрос своего файла; ET4.4: открытие B переводит показанный A в фон.
      { filePath: A, state: "active" },
      { filePath: A, state: "background" },
      { filePath: B, state: "active" },
      { filePath: A, state: "background" },
      { filePath: A, state: "background" },
      { filePath: A, state: "closed" },
    ])
    // Чужой файл освобождения не трогают: у B только его открытие.
    expect(demands.filter((aEntry) => aEntry.filePath === B)).toEqual([{ filePath: B, state: "active" }])
  })

  test("открытие после освобождения — новое открытие, оно снова оживляет спрос", async () => {
    const { session, acquires } = newSession()
    await open(session, A)
    await release(session, A, "background")
    await open(session, A)
    expect(acquires.map((aEntry) => aEntry.options?.activate)).toEqual([true, true])
  })

  test("закрытие сессии снимает все спросы сокета", async () => {
    const { session, dropped } = newSession()
    await open(session, A)
    expect(dropped()).toBe(0)
    await session.dispose()
    expect(dropped()).toBe(1)
    await session.dispose() // повторное закрытие ничего не добавляет
    expect(dropped()).toBe(1)
  })

  test("гард: reason — только «background»/«closed» или его нет", () => {
    const base = { type: "spectrogram:release-file", requestId: "r", filePath: A }
    expect(isSpectrogramClientMessage(base)).toBe(true)
    expect(isSpectrogramClientMessage({ ...base, reason: "background" })).toBe(true)
    expect(isSpectrogramClientMessage({ ...base, reason: "closed" })).toBe(true)
    for (const bad of ["Closed", "", "abandoned", 1, null, true, {}]) {
      expect(isSpectrogramClientMessage({ ...base, reason: bad })).toBe(false)
    }
  })

  test("ET5.1: возврат на вкладку, пока рендер её файла идёт, сразу возвращает «живой» спрос (не после рендера)", async () => {
    // Найдено замком scenario-et-f0106-tabs: открытие возврата ждёт в цепочке своего ключа ревизии, пока
    // кончится рендер прежнего открытия, а спрос ставил только acquire — после конца рендера.
    let finishRender = (): void => undefined
    const gate = new Promise<void>((aResolve) => { finishRender = aResolve })
    const { session, demands } = newSession(gate)
    const first = open(session, A)
    for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
    await release(session, A, "background") // вкладка ушла в фон, рендер идёт
    const again = open(session, A) // возврат: ждёт в цепочке ключа
    for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
    const forA = demands.filter((aEntry) => aEntry.filePath === A).map((aEntry) => aEntry.state)
    expect(forA.at(-1)).toBe("active") // ДО конца рендера
    expect(forA).toContain("background")
    finishRender()
    await Promise.all([first, again])
  })
})
