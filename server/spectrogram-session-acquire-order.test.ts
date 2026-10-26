// file-switch-render SWR1.2 (F-0106, QA-I83): the WAV render an open waits for runs OUTSIDE the
// session queue.
//
// Measured on the owner's trace (Gnauralcity, 2026-10-22): a dozen files opened within seconds, and
// the graphs of the file on screen came four minutes later — the session rendered every abandoned file
// first, one after the other, because `acquire` sat inside the one promise chain all its messages
// share. SWR-D3 splits an open into three parts: the decisions on session state (queued, arrival
// order), the acquire (outside), the worker open + registration (queued again). Opens of ONE revision
// key still run whole and in order — the incremental machinery (revisions, IR4.1/IR8.2) compares a Save
// against the previous revision and must never see two of them interleaved.
//
// No Gnaural.exe and no worker here: the audio source and the worker manager are stand-ins, so each
// render finishes exactly when the test says so. The point is WHEN answers come, not what they hold.

import { describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

const PARAMS = { window: 2048, hop: 512 } as const

interface Render {
  readonly filePath: string
  readonly finish: () => void
}

/** A source whose every acquire waits until the test finishes that render. */
const controlledSource = (): { source: SpectrogramAudioSource; renders: Render[]; released: string[] } => {
  const renders: Render[] = []
  const released: string[] = []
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
              release: async () => {
                released.push(aFilePath)
              },
            }),
        })
      }),
    dispose: async () => undefined,
  }
  return { source: fake as unknown as SpectrogramAudioSource, renders, released }
}

/** A worker that answers at once and counts the analyses it was asked to open. */
const instantWorker = (): { manager: SpectrogramWorkerManager; opens: string[] } => {
  const opens: string[] = []
  const fake = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        opens.push(String(aCommand.input))
        return {
          ok: true,
          sampleRate: 44100,
          windowSize: 2048,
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
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  return { manager: fake as unknown as SpectrogramWorkerManager, opens }
}

const newSession = (): {
  session: SpectrogramSession
  renders: Render[]
  released: string[]
  opens: string[]
} => {
  const { source, renders, released } = controlledSource()
  const { manager, opens } = instantWorker()
  const session = new SpectrogramSession({
    // A fake path is never stat'ed successfully, so the warm-by-revision shortcut stays out of the way.
    resolveSource: async (aMessage) => ({ filePath: aMessage.filePath ?? "", fileKind: "wav" }),
    audioSource: source,
    workerManager: manager,
    ownsDependencies: false,
  })
  return { session, renders, released, opens }
}

const open = (aSession: SpectrogramSession, aFilePath: string, aRequestId: string): Promise<SpectrogramServerMessage> =>
  aSession.handle({ type: "spectrogram:open", requestId: aRequestId, filePath: aFilePath, ...PARAMS })

/** Let every already-runnable continuation (and a few awaits deep) run. */
const settle = async (): Promise<void> => {
  for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
}

/** Resolves to the message, or to "pending" if it is still unanswered once the session has settled. */
const answerOrPending = async (aReply: Promise<SpectrogramServerMessage>): Promise<SpectrogramServerMessage | "pending"> => {
  let answer: SpectrogramServerMessage | "pending" = "pending"
  void aReply.then((aMessage) => {
    answer = aMessage
  })
  await settle()
  return answer
}

const waitForRenders = async (aRenders: Render[], aCount: number): Promise<void> => {
  for (let k = 0; k < 200 && aRenders.length < aCount; k += 1) await settle()
  expect(aRenders.length).toBe(aCount)
}

describe("an open's render waits outside the session queue (SWR1.2, F-0106)", () => {
  test("the open of file B is answered while the render of file A is still running", async () => {
    const { session, renders } = newSession()
    try {
      const replyA = open(session, "A.wav", "open-A")
      await waitForRenders(renders, 1)
      const replyB = open(session, "B.wav", "open-B")
      // B's render must START while A's is still going — inside the queue it never would.
      await waitForRenders(renders, 2)
      expect(renders[1]!.filePath).toBe("B.wav")
      renders[1]!.finish()
      const answerB = await answerOrPending(replyB)
      expect(answerB === "pending" ? "pending" : answerB.type).toBe("spectrogram:opened")
      expect(await answerOrPending(replyA)).toBe("pending")
      // The abandoned render still lands and its open is answered — the client ignores it by its own
      // open sequence (use-spectrogram), the server does not guess.
      renders[0]!.finish()
      expect((await replyA).type).toBe("spectrogram:opened")
    } finally {
      await session.dispose()
    }
  })

  test("tiles and close of an open analysis do not wait for another file's render", async () => {
    const { session, renders } = newSession()
    try {
      const replyA = open(session, "A.wav", "open-A")
      await waitForRenders(renders, 1)
      renders[0]!.finish()
      const openedA = await replyA
      if (openedA.type !== "spectrogram:opened") throw new Error(`open A: ${JSON.stringify(openedA)}`)
      const analysisId = openedA.analysis.analysisId

      void open(session, "B.wav", "open-B") // its render never finishes in this test
      await waitForRenders(renders, 2)

      const tile = await answerOrPending(session.handle({
        type: "spectrogram:get-tile",
        requestId: "tile-A",
        analysisId,
        timeStartSec: 0,
        timeEndSec: 1,
        viewBinCount: 64,
      }))
      expect(tile === "pending" ? "pending" : tile.type).toBe("spectrogram:tile")
      const closed = await answerOrPending(session.handle({ type: "spectrogram:close", requestId: "close-A", analysisId }))
      expect(closed === "pending" ? "pending" : closed.type).toBe("spectrogram:closed")
      renders[1]!.finish()
    } finally {
      await session.dispose()
    }
  })

  test("opens of ONE revision key run whole and in order: the second starts after the first is answered", async () => {
    const { session, renders, opens } = newSession()
    try {
      const first = open(session, "A.wav", "open-1")
      const second = open(session, "A.wav", "open-2") // same file, same params, same solo -> same key
      await waitForRenders(renders, 1)
      await settle()
      // The second open has not even started its render: it waits for the first to finish whole.
      expect(renders.length).toBe(1)
      renders[0]!.finish()
      const answerFirst = await first
      if (answerFirst.type !== "spectrogram:opened") throw new Error(`open 1: ${JSON.stringify(answerFirst)}`)
      await waitForRenders(renders, 2)
      renders[1]!.finish()
      const answerSecond = await second
      if (answerSecond.type !== "spectrogram:opened") throw new Error(`open 2: ${JSON.stringify(answerSecond)}`)
      // ...and so it found the analysis the first one registered, instead of opening a second copy.
      expect(answerSecond.analysis.analysisId).toBe(answerFirst.analysis.analysisId)
      expect(opens).toEqual(["A.wav.wav"])
    } finally {
      await session.dispose()
    }
  })

  test("a different solo set of the same file is a different key and does not wait", async () => {
    const { session, renders } = newSession()
    try {
      void open(session, "A.wav", "open-mix")
      await waitForRenders(renders, 1)
      const solo = session.handle({ type: "spectrogram:open", requestId: "open-solo", filePath: "A.wav", soloVoiceIds: [1], ...PARAMS })
      await waitForRenders(renders, 2)
      renders[1]!.finish()
      const answer = await answerOrPending(solo)
      expect(answer === "pending" ? "pending" : answer.type).toBe("spectrogram:opened")
      renders[0]!.finish()
    } finally {
      await session.dispose()
    }
  })

  test("a session disposed while a render is out answers that open with an error and releases the WAV", async () => {
    const { session, renders, released } = newSession()
    const reply = open(session, "A.wav", "open-A")
    await waitForRenders(renders, 1)
    await session.dispose()
    // The render lands after the socket is gone: the handle must be released, not registered.
    renders[0]!.finish()
    const answer = await reply
    expect(answer.type).toBe("spectrogram:error")
    expect(released).toEqual(["A.wav"])
  })
})
