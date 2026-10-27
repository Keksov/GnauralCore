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

import { describe, expect, test } from "bun:test"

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
              mtimeMs: 1,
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
        const durationS = input.startsWith("long") ? LONG_SEC : SHORT_SEC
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

const newSession = (): { session: SpectrogramSession; renders: Render[] } => {
  const { source, renders } = controlledSource()
  const session = new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: aMessage.filePath ?? "", fileKind: "wav" }),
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
      await Promise.all(abandoned)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })
})
