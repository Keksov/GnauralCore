// editor-tabs ET1.2 (ET-D24): «освободить анализы файла» — `spectrogram:release-file`.
//
// Фоновая или закрытая вкладка редактора отдаёт серверу память своего файла. `spectrogram:close` для
// этого не годится: он держит анализ тёплым (SF7.3), освобождают только вытеснение и закрытие сокета.
// Что запирается:
//   * освобождение закрывает в воркере КАЖДЫЙ анализ пути (микс, соло, другие параметры) и не трогает
//     анализы других файлов; пути сравниваются правилом идентичности проекта (регистр, разделители);
//   * общая копия звука файла (F-0107, SWR-D12) уходит с последним из его анализов — подставной воркер
//     считает ссылки на копию так же, как настоящий;
//   * открытие этого файла, пришедшее ДО освобождения и ещё ждущее рендер вне очереди (SWR1.2), анализ
//     не регистрирует — иначе освобождённое вернулось бы поздним открытием (третий путь F-0107, SWR3.3);
//     то же — открытие, ждавшее в цепочке своего графика; открытие ПОСЛЕ освобождения — обычное;
//   * `spectrogram:sound-prep` называет файлы волны (ET-D13: сама волна по файлам не делится).
//
// Без Gnaural.exe и без воркера: источник и воркер — подставные, рендер кончается, когда велит тест.

import { describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import { isSpectrogramClientMessage, type SpectrogramServerMessage, type SpectrogramSoundPrepMessage } from "./protocol"

const PARAMS = { window: 2048, hop: 512 } as const
const A = "C:\\tabs\\A.wav"
const B = "C:\\tabs\\B.wav"

interface Render {
  readonly filePath: string
  readonly finish: () => void
}

/**
 * Источник: рендер ждёт теста (`manual`) или отвечает сразу. Хэндл несёт путь в `wavPath`, а содержимое —
 * в `contentHash`: подставной воркер по нему заводит общую копию звука.
 */
const fakeSource = (aManual: boolean): { source: SpectrogramAudioSource; renders: Render[]; released: string[] } => {
  const renders: Render[] = []
  const released: string[] = []
  const handleOf = (aFilePath: string): SpectrogramWavHandle => ({
    wavPath: `${aFilePath}.wav`,
    fileKind: "wav",
    rendered: false,
    mtimeMs: 1,
    contentHash: `hash:${aFilePath}`,
    release: async () => {
      released.push(aFilePath)
    },
  })
  const fake = {
    acquire: (aFilePath: string): Promise<SpectrogramWavHandle> =>
      aManual
        ? new Promise<SpectrogramWavHandle>((aResolve) => {
            renders.push({ filePath: aFilePath, finish: () => aResolve(handleOf(aFilePath)) })
          })
        : Promise.resolve(handleOf(aFilePath)),
    dispose: async () => undefined,
  }
  return { source: fake as unknown as SpectrogramAudioSource, renders, released }
}

/**
 * Воркер со счётом ссылок на общую копию звука, как у настоящего с SWR3.1: копия — одна на содержимое
 * (`tileContentHash`) и канал, заводится первым анализом и уходит с последним закрытым.
 */
const sharingWorker = (): {
  manager: SpectrogramWorkerManager
  opened: string[]
  closed: string[]
  copyRefs: Map<string, number>
  copiesFreed: string[]
} => {
  const opened: string[] = []
  const closed: string[] = []
  const copyRefs = new Map<string, number>()
  const copiesFreed: string[] = []
  const copyOf = new Map<string, string>()
  const fake = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        const analysisId = String(aCommand.analysisId)
        const samplesKey = `c:${String(aCommand.tileContentHash)}#0`
        opened.push(String(aCommand.input))
        copyOf.set(analysisId, samplesKey)
        copyRefs.set(samplesKey, (copyRefs.get(samplesKey) ?? 0) + 1)
        return {
          ok: true,
          sampleRate: 44100,
          windowSize: Number(aCommand.windowSize ?? 2048),
          hopSize: 512,
          fftLength: 2048,
          zeroPaddingFactor: 1,
          binCount: 1025,
          frameCount: 86,
          durationS: 1,
          channelCount: 1,
          data: "magnitude",
          fscale: "linear",
          scale: "db",
          startHz: 0,
          stopHz: 22050,
          mode: "mono",
          samplesKey,
        } as WorkerResponse
      }
      if (aCommand.cmd === "close-analysis") {
        const analysisId = String(aCommand.analysisId)
        closed.push(analysisId)
        const samplesKey = copyOf.get(analysisId)
        if (samplesKey !== undefined) {
          copyOf.delete(analysisId)
          const left = (copyRefs.get(samplesKey) ?? 1) - 1
          if (left === 0) {
            copyRefs.delete(samplesKey)
            copiesFreed.push(samplesKey)
          } else {
            copyRefs.set(samplesKey, left)
          }
        }
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  return { manager: fake as unknown as SpectrogramWorkerManager, opened, closed, copyRefs, copiesFreed }
}

const newSession = (aManual: boolean) => {
  const { source, renders, released } = fakeSource(aManual)
  const worker = sharingWorker()
  const diag: string[] = []
  const soundPrep: SpectrogramSoundPrepMessage[] = []
  const session = new SpectrogramSession({
    // Подставной путь не stat'ится — короткий путь «тёплого по ревизии» (IR8.9) не вмешивается.
    resolveSource: async (aMessage) => ({ filePath: aMessage.filePath ?? "", fileKind: "wav" }),
    audioSource: source,
    workerManager: worker.manager,
    ownsDependencies: false,
    diag: (aLine) => diag.push(aLine),
    onSoundPrep: (aMessage) => soundPrep.push(aMessage),
  })
  return { session, renders, released, worker, diag, soundPrep }
}

let requestSeq = 0
const open = (
  aSession: SpectrogramSession,
  aFilePath: string,
  aExtra: { readonly window?: number; readonly soloVoiceIds?: readonly number[] } = {},
): Promise<SpectrogramServerMessage> =>
  aSession.handle({
    type: "spectrogram:open",
    requestId: `open-${++requestSeq}`,
    filePath: aFilePath,
    ...PARAMS,
    ...(aExtra.window === undefined ? {} : { window: aExtra.window }),
    ...(aExtra.soloVoiceIds === undefined ? {} : { soloVoiceIds: aExtra.soloVoiceIds }),
  })

const release = (aSession: SpectrogramSession, aFilePath: string): Promise<SpectrogramServerMessage> =>
  aSession.handle({ type: "spectrogram:release-file", requestId: `release-${++requestSeq}`, filePath: aFilePath })

const settle = async (): Promise<void> => {
  for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
}

const waitForRenders = async (aRenders: Render[], aCount: number): Promise<void> => {
  for (let k = 0; k < 200 && aRenders.length < aCount; k += 1) await settle()
  expect(aRenders.length).toBe(aCount)
}

const analysisIdOf = (aMessage: SpectrogramServerMessage): string => {
  if (aMessage.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(aMessage)}`)
  return aMessage.analysis.analysisId
}

describe("ET1.2: spectrogram:release-file закрывает анализы файла насовсем", () => {
  test("все анализы пути закрыты в воркере, чужой файл не тронут; ответ называет число", async () => {
    const { session, released, worker } = newSession(false)
    try {
      const a1 = analysisIdOf(await open(session, A))
      const a2 = analysisIdOf(await open(session, A, { soloVoiceIds: [1] }))
      const a3 = analysisIdOf(await open(session, A, { window: 4096 }))
      const b1 = analysisIdOf(await open(session, B))
      expect(worker.opened.length).toBe(4)
      released.length = 0

      const reply = await release(session, A)
      expect(reply).toMatchObject({ type: "spectrogram:file-released", filePath: A, released: 3 })
      expect([...worker.closed].sort()).toEqual([a1, a2, a3].sort())
      expect(worker.closed).not.toContain(b1)
      // Хэндл источника у каждого анализа свой (рендер-кэш считает ссылки) — отпущены все три.
      expect(released).toEqual([A, A, A])

      // Контроль: B жив — повторное открытие отвечает тёплым анализом, воркер не открывает новый.
      expect(analysisIdOf(await open(session, B))).toBe(b1)
      expect(worker.opened.length).toBe(4)
      // A освобождён насовсем — повторное открытие идёт в воркер заново.
      await open(session, A)
      expect(worker.opened.length).toBe(5)
    } finally {
      await session.dispose()
    }
  })

  test("общая копия звука файла уходит с последним анализом; копия чужого файла остаётся", async () => {
    const { session, worker } = newSession(false)
    try {
      await open(session, A)
      await open(session, A, { window: 4096 })
      await open(session, B)
      const copyA = `c:hash:${A}#0`
      const copyB = `c:hash:${B}#0`
      // Два анализа A читают ОДНУ копию (как у настоящего воркера с SWR3.1).
      expect(worker.copyRefs.get(copyA)).toBe(2)

      await release(session, A)
      expect(worker.copiesFreed).toEqual([copyA])
      expect(worker.copyRefs.has(copyA)).toBe(false)
      expect(worker.copyRefs.get(copyB)).toBe(1)
    } finally {
      await session.dispose()
    }
  })

  test.if(process.platform === "win32")("путь сравнивается правилом идентичности проекта: другой регистр и разделители — тот же файл", async () => {
    const { session, worker } = newSession(false)
    try {
      await open(session, A)
      const reply = await release(session, "c:/TABS/a.WAV")
      expect(reply).toMatchObject({ type: "spectrogram:file-released", released: 1 })
      expect(worker.closed.length).toBe(1)
      // Неизвестный файл — не ошибка: закрывать нечего.
      expect(await release(session, "C:\\tabs\\never.wav")).toMatchObject({ released: 0 })
    } finally {
      await session.dispose()
    }
  })

  test("открытие, ждущее рендер вне очереди, после освобождения анализ НЕ регистрирует", async () => {
    const { session, renders, released, worker, diag } = newSession(true)
    try {
      const replyA = open(session, A)
      const replyB = open(session, B)
      await waitForRenders(renders, 2)

      // Освобождение не ждёт рендер (он вне очереди): ответ приходит, пока рендер A идёт.
      expect(await release(session, A)).toMatchObject({ type: "spectrogram:file-released", released: 0 })

      renders.find((aRender) => aRender.filePath === A)!.finish()
      const answerA = await replyA
      expect(answerA.type).toBe("spectrogram:error")
      expect((answerA as { error: string }).error).toContain("file released")
      // В воркер не ушло ничего, хэндл рендера отпущен, в следе сказано почему.
      expect(worker.opened).toEqual([])
      expect(released).toEqual([A])
      expect(diag.some((aLine) => aLine.startsWith("open dropped: file released file=A.wav"))).toBe(true)

      // Контроль: открытие ДРУГОГО файла, шедшее одновременно, регистрируется как обычно.
      renders.find((aRender) => aRender.filePath === B)!.finish()
      expect((await replyB).type).toBe("spectrogram:opened")
      expect(worker.opened).toEqual([`${B}.wav`])

      // Открытие A, пришедшее ПОСЛЕ освобождения, — новый запрос: открывается.
      const again = open(session, A)
      await waitForRenders(renders, 3)
      renders[2]!.finish()
      expect((await again).type).toBe("spectrogram:opened")
      expect(worker.opened).toEqual([`${B}.wav`, `${A}.wav`])
    } finally {
      await session.dispose()
    }
  })

  test("открытие, ждавшее в цепочке своего графика, после освобождения тоже не регистрирует", async () => {
    const { session, renders, worker } = newSession(true)
    try {
      const first = open(session, A)
      await waitForRenders(renders, 1)
      // Тот же график (путь, параметры, соло) — ждёт в цепочке ключа, до решения не дошёл.
      const second = open(session, A)
      await settle()
      expect(renders.length).toBe(1)

      await release(session, A)
      renders[0]!.finish()
      expect((await first).type).toBe("spectrogram:error")
      expect((await second).type).toBe("spectrogram:error")
      expect(renders.length).toBe(1) // второе не дошло даже до рендера
      expect(worker.opened).toEqual([])
    } finally {
      await session.dispose()
    }
  })

  test("гард: release-file с путём годен; без пути, с пустым или не строкой — нет", () => {
    expect(isSpectrogramClientMessage({ type: "spectrogram:release-file", requestId: "r", filePath: A })).toBe(true)
    for (const value of [
      { type: "spectrogram:release-file", requestId: "r" },
      { type: "spectrogram:release-file", requestId: "r", filePath: "" },
      { type: "spectrogram:release-file", requestId: "r", filePath: "  " },
      { type: "spectrogram:release-file", requestId: "r", filePath: null },
      { type: "spectrogram:release-file", filePath: A },
    ]) {
      expect([JSON.stringify(value), isSpectrogramClientMessage(value)]).toEqual([JSON.stringify(value), false])
    }
    // Прочие типы — как были: requestId и тип.
    expect(isSpectrogramClientMessage({ type: "spectrogram:close", requestId: "r", analysisId: "x" })).toBe(true)
  })
})

describe("ET1.2: spectrogram:sound-prep называет файлы волны", () => {
  // Волну заводит заплатка или фоновый рендер (beginSoundPrep); их путь к этой точке — отдельные замки
  // (SA3.1). Здесь — только форма сообщения, поэтому точка входа зовётся напрямую.
  type SoundPrepDriver = { beginSoundPrep(aRevKey: string, aSolo: string, aFilePath: string): void }

  test("волна из двух файлов — оба пути; новая волна после ГОТОВ — только её файл", async () => {
    const { session, soundPrep } = newSession(false)
    try {
      const driver = session as unknown as SoundPrepDriver
      driver.beginSoundPrep("rev-a-mix", "mix", A)
      driver.beginSoundPrep("rev-b-1", "1", B)
      expect(soundPrep.map(({ ready, total, filePaths }) => ({ ready, total, filePaths }))).toEqual([
        { ready: 0, total: 1, filePaths: [A] },
        { ready: 0, total: 2, filePaths: [A, B] },
      ])
      // Тот же файл двумя наборами — путь один.
      driver.beginSoundPrep("rev-a-2", "2", A)
      expect(soundPrep.at(-1)!.filePaths).toEqual([A, B])

      // Волна закончилась целиком — следующая правка начинает новую, и в ней только её файл.
      const entries = (session as unknown as { soundPrep: Map<string, { done: boolean }> }).soundPrep
      for (const entry of entries.values()) entry.done = true
      driver.beginSoundPrep("rev-b-mix", "mix", B)
      expect(soundPrep.at(-1)).toMatchObject({ ready: 0, total: 1, filePaths: [B] })
    } finally {
      await session.dispose()
    }
  })
})
