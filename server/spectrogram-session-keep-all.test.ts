// editor-tabs ET4.4 (ET-D4 «Держит всё», ET-D13, ET-D24): сессия спектрограммы держит анализы НЕСКОЛЬКИХ
// вкладок сразу.
//
//   * предел числа анализов — на ФАЙЛ (6), а не на сокет: три файла по четыре графика живут вместе;
//     лишний анализ файла уступает давнейший анализ ТОГО ЖЕ файла;
//   * общий сторож памяти — предел байт по различным копиям звука (SWR-D14); жертва сверх него — давний
//     анализ ФОНОВОГО файла (показанный — файл последнего открытия сессии); показанный не вытесняется никогда;
//   * часы простоя — по файлу: работа над одной вкладкой не держит фоновую работу другой;
//   * группы подготовки звука — по файлу: «mix» двух вкладок — две работы, волна одного файла не сбрасывает
//     идущую волну другого.
//
// Без Gnaural.exe и воркера — подставные источник и воркер (как в spectrogram-session-eviction.test.ts).

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

/** 4410 с при 44.1 кГц — 778 МБ на расшифрованный канал; четыре таких файла не помещаются в 3 ГБ. */
const LONG_SEC = 4410
const SHORT_SEC = 60
/** 20000 с — 3.5 ГБ одной копией: один показанный файл сам перебирает бюджет 3 ГБ. */
const HUGE_SEC = 20000
const WINDOWS = [1024, 2048, 4096, 8192] as const

const instantSource = (aDemands: string[]): SpectrogramAudioSource => {
  const fake = {
    acquire: async (aFilePath: string): Promise<SpectrogramWavHandle> => ({
      wavPath: `${aFilePath}.wav`,
      fileKind: "wav",
      rendered: false,
      mtimeMs: statSync(aFilePath).mtimeMs,
      contentHash: `hash:${aFilePath}`,
      release: async () => undefined,
    }),
    setFileDemand: (aFilePath: string, aState: string): void => {
      aDemands.push(`${basename(aFilePath)}:${aState}`)
    },
    dispose: async () => undefined,
  }
  return fake as unknown as SpectrogramAudioSource
}

const sharingWorker = (): SpectrogramWorkerManager => {
  const fake = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        const input = String(aCommand.input)
        const window = Number(aCommand.window)
        const name = basename(input)
        const durationS = name.startsWith("huge") ? HUGE_SEC : name.startsWith("long") ? LONG_SEC : SHORT_SEC
        return {
          ok: true, sampleRate: 44100, windowSize: window, hopSize: 512, fftLength: window, zeroPaddingFactor: 1,
          binCount: window / 2 + 1, frameCount: Math.floor((durationS * 44100 - window) / 512) + 1, durationS,
          channelCount: 1, data: "magnitude", fscale: "linear", scale: "db", startHz: 0, stopHz: 22050, mode: "mono",
          samplesKey: `${input}#0`,
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  return fake as unknown as SpectrogramWorkerManager
}

const filesDir = mkdtempSync(join(tmpdir(), "et44-keep-all-"))
afterAll(() => rmSync(filesDir, { recursive: true, force: true }))
const fileFor = (aName: string): string => {
  const path = join(filesDir, aName)
  writeFileSync(path, "", { flag: "a" })
  return path
}

interface Harness {
  readonly session: SpectrogramSession
  readonly diag: string[]
  readonly demands: string[]
  readonly soundPrep: { ready: number; total: number }[]
}

const newSession = (): Harness => {
  const diag: string[] = []
  const demands: string[] = []
  const soundPrep: { ready: number; total: number }[] = []
  const session = new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: fileFor(aMessage.filePath ?? ""), fileKind: "wav" }),
    audioSource: instantSource(demands),
    workerManager: sharingWorker(),
    ownsDependencies: false,
    diag: (aLine) => diag.push(aLine),
    onSoundPrep: (aMessage) => soundPrep.push({ ready: aMessage.ready, total: aMessage.total }),
  })
  return { session, diag, demands, soundPrep }
}

let requestSeq = 0

const openGraphs = async (aSession: SpectrogramSession, aName: string, aWindows: readonly number[] = WINDOWS): Promise<string[]> => {
  const ids: string[] = []
  for (const window of aWindows) {
    const reply = await aSession.handle({ type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aName, window, hop: 512 })
    if (reply.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(reply)}`)
    ids.push(reply.analysis.analysisId)
  }
  return ids
}

const alive = async (aSession: SpectrogramSession, aIds: readonly string[]): Promise<boolean[]> => {
  const verdicts: boolean[] = []
  for (const analysisId of aIds) {
    const reply: SpectrogramServerMessage = await aSession.handle({
      type: "spectrogram:point-query", requestId: `point-${(requestSeq += 1)}`, analysisId, timeSec: 1, frequencyHz: 100,
    })
    verdicts.push(reply.type === "spectrogram:point")
  }
  return verdicts
}

const evictedFiles = (aDiag: readonly string[]): string[] =>
  aDiag.filter((aLine) => aLine.startsWith("analysis evicted")).map((aLine) => /file=(\S+)/.exec(aLine)?.[1] ?? "?")

describe("ET4.4: предел числа анализов — на файл", () => {
  test("три файла по четыре графика держатся вместе (12 анализов; прежний предел 6 на сокет выбросил бы шесть)", async () => {
    const h = newSession()
    try {
      const a = await openGraphs(h.session, "short-a")
      const b = await openGraphs(h.session, "short-b")
      const c = await openGraphs(h.session, "short-c")
      expect(await alive(h.session, [...a, ...b, ...c])).toEqual(Array(12).fill(true))
      expect(evictedFiles(h.diag)).toEqual([])
    } finally {
      await h.session.dispose()
    }
  })

  // analysis-count-shown ACS-D1 (F-0118, владелец «Чинить сейчас»): у ПОКАЗАННОГО файла предел числа не вытесняет —
  // седьмой график спектра выбрасывал общий спектр L на экране. Предел действует на файл, ушедший в фон.
  test("седьмой анализ показанного файла никого не вытесняет; ушедший в фон файл отдаёт давнейший свой, соседний не тронут", async () => {
    const h = newSession()
    try {
      const other = await openGraphs(h.session, "short-other")
      const own = await openGraphs(h.session, "short-own", [512, 1024, 2048, 4096, 8192, 16384, 32768])
      expect(await alive(h.session, other)).toEqual([true, true, true, true])
      expect(await alive(h.session, own)).toEqual(Array(7).fill(true))
      expect(evictedFiles(h.diag)).toEqual([])
      expect(h.diag.some((aLine) => aLine.includes("analysis count over cap, shown file kept file=short-own analyses=7"))).toBe(true)
      // Третий файл открыт — «short-own» в фоне: семь анализов при пределе шесть, уступает давнейший его же.
      await openGraphs(h.session, "short-next", [2048])
      expect(await alive(h.session, own)).toEqual([false, true, true, true, true, true, true])
      expect(await alive(h.session, other)).toEqual([true, true, true, true])
      expect(evictedFiles(h.diag)).toEqual(["short-own"])
    } finally {
      await h.session.dispose()
    }
  })
})

describe("ET4.4: бюджет байт — жертва давний фоновый файл, показанный не вытесняется никогда", () => {
  test("четыре длинных файла (4 × 778 МБ > 3 ГБ): уходит давнейший фоновый, показанный (последний) жив целиком", async () => {
    const h = newSession()
    try {
      const l1 = await openGraphs(h.session, "long-1")
      const l2 = await openGraphs(h.session, "long-2")
      const l3 = await openGraphs(h.session, "long-3")
      const l4 = await openGraphs(h.session, "long-4")
      expect(await alive(h.session, l4)).toEqual([true, true, true, true]) // показанный
      expect(await alive(h.session, l1)).toEqual([false, false, false, false]) // давнейший фоновый — целиком (копия одна)
      expect(await alive(h.session, [...l2, ...l3])).toEqual(Array(8).fill(true))
      expect(new Set(evictedFiles(h.diag))).toEqual(new Set(["long-1"]))
    } finally {
      await h.session.dispose()
    }
  })

  test("вернулись к давнему файлу (открыт снова — показан): жертвой становится следующий фоновый, не он", async () => {
    const h = newSession()
    try {
      const l1 = await openGraphs(h.session, "long-1")
      const l2 = await openGraphs(h.session, "long-2")
      const l3 = await openGraphs(h.session, "long-3")
      const again = await openGraphs(h.session, "long-1") // возврат на вкладку 1: тёплое попадание, показан
      expect(again).toEqual(l1)
      const l4 = await openGraphs(h.session, "long-4")
      expect(await alive(h.session, l4)).toEqual([true, true, true, true])
      expect(await alive(h.session, l2)).toEqual([false, false, false, false])
      expect(await alive(h.session, [...l1, ...l3])).toEqual(Array(8).fill(true))
    } finally {
      await h.session.dispose()
    }
  })

  test("показанный не вытесняется, даже если фоновых не осталось: бюджет превышен — в следе сказано, никто не вытеснен", async () => {
    const h = newSession()
    try {
      // Один огромный файл (3.5 ГБ одной копией) сам перебирает бюджет; фоновых нет — жертвы нет.
      const shown = await openGraphs(h.session, "huge-1")
      expect(await alive(h.session, shown)).toEqual([true, true, true, true])
      expect(evictedFiles(h.diag)).toEqual([])
      expect(h.diag.some((aLine) => aLine.startsWith("analysis budget exceeded, only shown files left"))).toBe(true)
    } finally {
      await h.session.dispose()
    }
  })

  test("открытие другого файла переводит прежний показанный в фон и для учёта спроса рендера (ET4.3)", async () => {
    const h = newSession()
    try {
      await openGraphs(h.session, "short-a", [2048])
      await openGraphs(h.session, "short-b", [2048])
      await openGraphs(h.session, "short-a", [2048])
      // ET5.1: открытие ставит своему файлу «живой» спрос сразу, прежний показанный уходит в фон.
      expect(h.demands).toEqual(["short-a:active", "short-a:background", "short-b:active", "short-b:background", "short-a:active"])
      // Освобождённый файл (закрытая вкладка) открытием другого файла не «воскресает» в фон.
      await h.session.handle({ type: "spectrogram:release-file", requestId: "rel", filePath: fileFor("short-a"), reason: "closed" })
      await openGraphs(h.session, "short-c", [2048])
      expect(h.demands.filter((aDemand) => aDemand.startsWith("short-a"))).toEqual(["short-a:active", "short-a:background", "short-a:active", "short-a:closed"])
    } finally {
      await h.session.dispose()
    }
  })
})

describe("ET4.4: часы простоя и подготовка звука — по файлу", () => {
  test("работа над файлом B не держит ожидание тишины файла A", async () => {
    const h = newSession()
    const internals = h.session as unknown as {
      noteFileActivity(aPath: string): void
      waitQuiet(aQuietMs: number, aFilePath?: string): Promise<void>
    }
    try {
      internals.noteFileActivity("A.gnaural")
      const started = Date.now()
      const busyB = setInterval(() => internals.noteFileActivity("B.gnaural"), 10)
      await internals.waitQuiet(120, "A.gnaural")
      clearInterval(busyB)
      const waited = Date.now() - started
      expect(waited).toBeGreaterThanOrEqual(100)
      expect(waited).toBeLessThan(600)
      // Контроль: тишина ВСЕЙ сессии (без файла) по-прежнему считает любое сообщение.
      internals.noteFileActivity("A.gnaural")
    } finally {
      await h.session.dispose()
    }
  })

  test("«mix» двух файлов — две работы; закончившаяся волна одного файла не сбрасывает идущую другого", async () => {
    const h = newSession()
    const internals = h.session as unknown as {
      beginSoundPrep(aRevKey: string, aSolo: string, aFilePath: string): void
      soundPrep: Map<string, { done: boolean }>
      publishSoundPrep(): void
    }
    try {
      internals.beginSoundPrep("rev-a", "mix", "A.gnaural")
      internals.beginSoundPrep("rev-b", "mix", "B.gnaural")
      expect(h.soundPrep.at(-1)).toEqual({ ready: 0, total: 2 })
      // A готов; новая правка A начинает новую волну A, а работа B остаётся в счёте.
      internals.soundPrep.get("rev-a")!.done = true
      internals.publishSoundPrep()
      expect(h.soundPrep.at(-1)).toEqual({ ready: 1, total: 2 })
      internals.beginSoundPrep("rev-a2", "mix", "A.gnaural")
      expect(h.soundPrep.at(-1)).toEqual({ ready: 0, total: 2 })
      expect(internals.soundPrep.has("rev-b")).toBe(true)
    } finally {
      await h.session.dispose()
    }
  })
})
