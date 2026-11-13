// file-switch-render SWR3.2 (F-0107, QA-I84): the session's limits do not evict the analyses of the
// file on screen.
//
// Measured on the owner's screen (Gnauralcity, 2026-10-27): a 73-minute schedule (778 MB of decoded
// samples per analysis) shows four spectrogram graphs, but the session's 3 GB budget held three such
// analyses — the fourth open evicted one of the file's OWN graphs, whose next tile came back «no active
// analysis; send spectrogram:open first». The worker now decodes a file ONCE for all its analyses and says
// so in `samplesKey`; the budget counts those samples once.
//
// And a second way in, opened by SWR1.2: an abandoned file's render now finishes AFTER the shown file
// is drawn. Registered with a fresh LRU age, its analyses pushed the shown file's graphs out past the
// count cap. An analysis is as old as the open that asked for it.
//
// No Gnaural.exe and no worker: the source and the worker are stand-ins. The worker answers the way the
// real one does since SWR3.1 — one `samplesKey` per decoded (content, channel).

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

/** The owner's schedule.gnaural: 4410 s at 44.1 kHz — 778 MB of float samples per decoded channel. */
const LONG_SEC = 4410
const SHORT_SEC = 60
const WINDOWS = [1024, 2048, 4096, 8192] as const

interface Render {
  readonly filePath: string
  readonly finish: () => void
}

const controlledSource = (): { source: SpectrogramAudioSource; renders: Render[] } => {
  const renders: Render[] = []
  const fake = {
    acquire: (aFilePath: string): Promise<SpectrogramWavHandle> =>
      new Promise<SpectrogramWavHandle>((aResolve) => {
        renders.push({
          filePath: aFilePath,
          finish: () =>
            aResolve({
              wavPath: `${aFilePath}.wav`,
              fileKind: "wav",
              rendered: false,
              // The file's own mtime: a later open of the same graph then finds this analysis warm by
              // revision (IR8.9) exactly as in the app — that is the path the client's second open takes.
              mtimeMs: statSync(aFilePath).mtimeMs,
              contentHash: `hash:${aFilePath}`,
              release: async () => undefined,
            }),
        })
      }),
    dispose: async () => undefined,
  }
  return { source: fake as unknown as SpectrogramAudioSource, renders }
}

/** Answers at once; a file's duration comes from its name; one samplesKey per decoded file. */
const sharingWorker = (): SpectrogramWorkerManager => {
  const fake = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        const input = String(aCommand.input)
        const window = Number(aCommand.window)
        const durationS = basename(input).startsWith("long") ? LONG_SEC : SHORT_SEC
        return {
          ok: true,
          sampleRate: 44100,
          windowSize: window,
          hopSize: 512,
          fftLength: window,
          zeroPaddingFactor: 1,
          binCount: window / 2 + 1,
          frameCount: Math.floor((durationS * 44100 - window) / 512) + 1,
          durationS,
          channelCount: 1,
          data: "magnitude",
          fscale: "linear",
          scale: "db",
          startHz: 0,
          stopHz: 22050,
          mode: "mono",
          samplesKey: `${input}#0`,
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  return fake as unknown as SpectrogramWorkerManager
}

/** Real (empty) files: the warm lookup stats them. The stand-in source never reads them. */
const filesDir = mkdtempSync(join(tmpdir(), "swr32-eviction-"))
afterAll(() => rmSync(filesDir, { recursive: true, force: true }))
const fileFor = (aName: string): string => {
  const path = join(filesDir, aName)
  writeFileSync(path, "", { flag: "a" })
  return path
}

const newSession = (): { session: SpectrogramSession; renders: Render[] } => {
  const { source, renders } = controlledSource()
  const session = new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: fileFor(aMessage.filePath ?? ""), fileKind: "wav" }),
    audioSource: source,
    workerManager: sharingWorker(),
    ownsDependencies: false,
  })
  return { session, renders }
}

const settle = async (): Promise<void> => {
  for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
}

const waitForRenders = async (aRenders: Render[], aCount: number): Promise<void> => {
  for (let k = 0; k < 200 && aRenders.length < aCount; k += 1) await settle()
  expect(aRenders.length).toBe(aCount)
}

let requestSeq = 0

/** Open one graph per analysis window; resolves to the replies, in WINDOWS order. */
const openGraphs = (aSession: SpectrogramSession, aFilePath: string): Promise<SpectrogramServerMessage>[] =>
  WINDOWS.map((aWindow) =>
    aSession.handle({
      type: "spectrogram:open",
      requestId: `open-${(requestSeq += 1)}`,
      filePath: aFilePath,
      window: aWindow,
      hop: 512,
    }),
  )

const analysisIdOf = (aReply: SpectrogramServerMessage): string => {
  if (aReply.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(aReply)}`)
  return aReply.analysis.analysisId
}

/** What each graph's next tile request hears about its analysis: "alive" or the error text. */
const tileVerdicts = async (aSession: SpectrogramSession, aIds: readonly string[]): Promise<string[]> => {
  const verdicts: string[] = []
  for (const analysisId of aIds) {
    const reply = await aSession.handle({
      type: "spectrogram:point-query",
      requestId: `point-${(requestSeq += 1)}`,
      analysisId,
      timeSec: 1,
      frequencyHz: 100,
    })
    // Strict: only a real point answer counts — any other reply (an invalid request included) is not
    // a live analysis, or this would pass by itself.
    verdicts.push(reply.type === "spectrogram:point" ? "alive" : reply.type === "spectrogram:error" ? reply.error : reply.type)
  }
  return verdicts
}

// F-0118 (analysis-count-shown ACS1.1, ACS-D1): the count cap (six per file, ET-D24) chose its victim among the analyses
// of the SAME file, shown or not — on the owner's ForestMeditation the seventh spectrogram graph (overall spectrum per
// channel + the lanes' solo spectra) evicted the overall spectrum L, still on screen. A schedule: every solo set is its
// own analysis.
const scheduleSession = (): SpectrogramSession =>
  new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: fileFor(aMessage.filePath ?? ""), fileKind: "gnaural" }),
    audioSource: {
      acquire: async (aFilePath: string): Promise<SpectrogramWavHandle> => ({
        wavPath: `${aFilePath}.wav`, fileKind: "wav", rendered: false, mtimeMs: statSync(aFilePath).mtimeMs,
        contentHash: `hash:${aFilePath}`, release: async () => undefined,
      }),
      dispose: async () => undefined,
    } as unknown as SpectrogramAudioSource,
    workerManager: sharingWorker(),
    ownsDependencies: false,
  })
/** The owner's screen: the mix (overall spectrum) first, then six lanes' solo spectra. */
const SEVEN_GRAPHS: readonly (readonly number[] | undefined)[] = [undefined, [15, 27, 29, 30], [15, 29, 30], [1], [2], [3], [4]]
const openSolo = async (aSession: SpectrogramSession, aFile: string, aSolo: readonly number[] | undefined): Promise<string> =>
  analysisIdOf(await aSession.handle({
    type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aFile, window: 2048, hop: 512,
    ...(aSolo === undefined ? {} : { soloVoiceIds: [...aSolo] }),
  }))

describe("the count cap spares the shown file (F-0118)", () => {
  test("seven spectrogram graphs of the shown file: every analysis stays alive", async () => {
    const session = scheduleSession()
    try {
      const ids: string[] = []
      for (const solo of SEVEN_GRAPHS) ids.push(await openSolo(session, "short-forest.gnaural", solo))
      expect(await tileVerdicts(session, ids)).toEqual(Array(SEVEN_GRAPHS.length).fill("alive"))
    } finally {
      await session.dispose()
    }
  })

  test("once the file goes to the background, the cap holds again: its oldest analysis yields", async () => {
    const session = scheduleSession()
    try {
      const ids: string[] = []
      for (const solo of SEVEN_GRAPHS) ids.push(await openSolo(session, "short-left.gnaural", solo))
      // Another file is opened: the first one is background now, seven analyses over a cap of six.
      await openSolo(session, "short-next.gnaural", undefined)
      expect(await tileVerdicts(session, ids)).toEqual(["no active analysis; send spectrogram:open first", ...Array(6).fill("alive")])
    } finally {
      await session.dispose()
    }
  })
})

describe("the session keeps the analyses a graph on screen asks for (F-0107)", () => {
  test("four graphs of one 73-minute file all stay alive: their samples are counted once", async () => {
    const { session, renders } = newSession()
    try {
      const replies = openGraphs(session, "long-schedule")
      await waitForRenders(renders, WINDOWS.length)
      for (const render of renders) render.finish()
      const ids = (await Promise.all(replies)).map(analysisIdOf)
      expect(await tileVerdicts(session, ids)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })

  test("an abandoned file whose renders finish late does not push the shown file's graphs out", async () => {
    const { session, renders } = newSession()
    try {
      // The abandoned file: four graphs asked for first, renders still running.
      const abandoned = openGraphs(session, "short-abandoned")
      await waitForRenders(renders, WINDOWS.length)
      // The shown file: four graphs, rendered at once, drawn (each asks for its tiles).
      const shown = openGraphs(session, "short-shown")
      await waitForRenders(renders, 2 * WINDOWS.length)
      for (const render of renders.slice(WINDOWS.length)) render.finish()
      const shownIds = (await Promise.all(shown)).map(analysisIdOf)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
      // Only now the abandoned renders end: eight analyses, the cap is six.
      for (const render of renders.slice(0, WINDOWS.length)) render.finish()
      // A late open that misses the warm analysis renders again (in the app: from the WAV cache) —
      // finish whatever render appears until every abandoned open is answered.
      let answered = false
      void Promise.all(abandoned).then(() => {
        answered = true
      })
      for (let k = 0; k < 50 && !answered; k += 1) {
        await settle()
        for (const render of renders) render.finish()
      }
      expect(answered).toBe(true)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })

  test("a second open of an abandoned graph, decided late by the warm analysis, does not make it younger than the shown file", async () => {
    // As the client sends it (scenario-analysis-eviction, 2026-10-27): each abandoned file is opened
    // twice for ONE analysis — the panel's and the waveform's. The second waits in its key's chain and
    // is decided only after the render, by the warm analysis; that late hit made the abandoned analysis
    // the youngest, and the shown file's panel analysis was evicted instead.
    const { session, renders } = newSession()
    const openOne = (aFile: string): Promise<SpectrogramServerMessage> =>
      session.handle({ type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aFile, window: 2048, hop: 512 })
    try {
      const abandoned: Promise<SpectrogramServerMessage>[] = []
      for (const file of ["short-a1", "short-a2", "short-a3"]) abandoned.push(openOne(file), openOne(file))
      await waitForRenders(renders, 3) // the second open of each waits in its chain: no render yet
      const shown = openGraphs(session, "short-shown-c")
      await waitForRenders(renders, 3 + WINDOWS.length)
      for (const render of renders.slice(3)) render.finish()
      const shownIds = (await Promise.all(shown)).map(analysisIdOf)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
      // The abandoned renders end: 3 + 4 = 7 analyses, the cap is six — one must go, and not the shown's.
      let answered = false
      void Promise.all(abandoned).then(() => {
        answered = true
      })
      for (let k = 0; k < 50 && !answered; k += 1) {
        for (const render of renders) render.finish()
        await settle()
      }
      expect(answered).toBe(true)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })
})
