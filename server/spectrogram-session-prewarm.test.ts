// incremental-resynth IR8.3: the chunk syntheses a Save needs must OVERLAP, not queue up behind
// each other.
//
// The session serializes every message so state transitions stay ordered, and that also serialized
// the ranged renders the opens ask for: the owner's trace showed the mix chunk (~2.0 s) and a lane
// chunk (~1.0 s) running back to back for one Save. The fix starts each open's synthesis before it
// reaches the queue, leaving message order untouched.
//
// "They overlap" is a claim about timing, so it is tested by timing: a stand-in renderer records how
// many calls are in flight at once. It returns null (the "this schedule cannot be rendered by range"
// answer), which is enough — the point here is WHEN the renders run, not what they produce.

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { SpectrogramAudioSource, type GnauralRangeRenderFn, type GnauralRenderFn } from "./spectrogram-audio-source"
import { SpectrogramWorkerManager } from "./spectrogram-bridge"
import { requireTrackedFixture } from "./gnaural-exe-locks"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"
import { SpectrogramSession } from "./spectrogram-session"

const FIXTURE_WAV = requireTrackedFixture(resolve(import.meta.dir, "../../SpectrumCore/tests/fixtures/sine440_1s_mono_44k.wav"))
const canRun = spectrogramWorkerLocksEnabled("spectrogram-session-prewarm.test.ts")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

/** A schedule with two voices; `aVolume` edits one entry of voice 0 so the diff is local. */
const schedule = (aVolume = 0.5): string => {
  const entries = [0, 1, 2, 3]
    .map((k) => {
      const volume = k === 2 ? aVolume : 0.5
      return (
        `<entry duration="4" basefreq="${200 + k * 10}" beatfreq="5"` +
        ` volume_left="${volume}" volume_right="${volume}"/>`
      )
    })
    .join("")
  const steady = [0, 1, 2, 3]
    .map(() => '<entry duration="4" basefreq="300" beatfreq="6" volume_left="0.4" volume_right="0.4"/>')
    .join("")
  const voice = (id: number, body: string): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${body}</entries></voice>`
  return (
    "<gnaural><title>prewarm</title><loops>1</loops>" +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
    `<stereoswap>0</stereoswap>${voice(0, entries)}${voice(1, steady)}</gnaural>`
  )
}

describe.skipIf(!canRun)("chunk syntheses for different solo sets overlap (IR8.3)", () => {
  test("two solo sets synthesize concurrently, not one after the other", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ir83-prewarm-"))
    dirs.push(dir)
    const schedulePath = join(dir, "plan.gnaural")
    await writeFile(schedulePath, schedule(), "utf8")

    // Stand-in full render: the analysis just needs SOME decodable audio to open on.
    const renderGnaural: GnauralRenderFn = async (_aInput, aOut) => {
      await Bun.write(aOut, Bun.file(FIXTURE_WAV))
    }
    let inFlight = 0
    let peakInFlight = 0
    let calls = 0
    const renderGnauralRange: GnauralRangeRenderFn = async () => {
      calls += 1
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 60))
      inFlight -= 1
      return null // "cannot render by range" — the session falls back, which is fine here
    }

    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
      audioSource: new SpectrogramAudioSource({ renderGnaural, renderGnauralRange }),
      workerManager: new SpectrogramWorkerManager(),
    })
    try {
      const open = async (aRequestId: string, aSolo: readonly number[]) => {
        const message = await session.handle({
          type: "spectrogram:open",
          requestId: aRequestId,
          window: 2048,
          hop: 512,
          soloVoiceIds: [...aSolo],
        })
        if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
        return message
      }
      // Establish a revision for each solo set, so a later open has something to diff against.
      await open("a1", [0])
      await open("b1", [1])

      await writeFile(schedulePath, schedule(0.95), "utf8")
      // Both opens issued before either is awaited — exactly how a Save reaches the session.
      const both = Promise.all([open("a2", [0]), open("b2", [1])])
      await both

      expect(calls).toBeGreaterThanOrEqual(2)
      // The whole point: two syntheses were running at the same moment. Before IR8.3 the queue made
      // this impossible and the peak was 1, however many opens arrived together.
      expect(peakInFlight).toBeGreaterThanOrEqual(2)
    } finally {
      await session.dispose()
    }
  }, 120_000)

  // F-0184: правка точки меняет и звук, и диапазон спектра. Страница шлёт смену параметров каждого графика и сразу за
  // ней открытия с новыми параметрами, не дожидаясь ответов: прежняя ревизия ещё записана под старыми параметрами.
  for (const returning of [false, true]) {
    test(`the edit also changes the analysis params${returning ? " back to ones used before" : ""}: still concurrently (F-0184)`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "ir83-prewarm-"))
      dirs.push(dir)
      const schedulePath = join(dir, "plan.gnaural")
      await writeFile(schedulePath, schedule(), "utf8")
      let inFlight = 0
      let peakInFlight = 0
      const session = new SpectrogramSession({
        resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
        audioSource: new SpectrogramAudioSource({
          renderGnaural: async (_aInput, aOut) => {
            await Bun.write(aOut, Bun.file(FIXTURE_WAV))
          },
          renderGnauralRange: async () => {
            inFlight += 1
            peakInFlight = Math.max(peakInFlight, inFlight)
            await new Promise((resolve) => setTimeout(resolve, 60))
            inFlight -= 1
            return null
          },
        }),
        workerManager: new SpectrogramWorkerManager(),
      })
      const solos = [[0], [1], [0, 1]]
      const open = async (aSolo: readonly number[], aWindow: number): Promise<string> => {
        const message = await session.handle({
          type: "spectrogram:open", requestId: `o${aSolo.join("")}-${aWindow}`, window: aWindow, hop: 512, soloVoiceIds: [...aSolo],
        })
        if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(message)}`)
        return message.analysis.analysisId
      }
      const reconfigure = async (aAnalysisId: string, aWindow: number): Promise<string> => {
        const message = await session.handle({
          type: "spectrogram:reconfigure", requestId: `r${aAnalysisId}`, analysisId: aAnalysisId, window: aWindow, hop: 512,
        })
        if (message.type !== "spectrogram:reconfigured") throw new Error(`expected reconfigured, got ${JSON.stringify(message)}`)
        return message.analysis.analysisId
      }
      try {
        let ids: string[] = []
        for (const solo of solos) ids.push(await open(solo, 2048))
        // Возврат к прежним параметрам: под ними лежит запись, чей анализ уже закрыт, — она не должна мешать.
        if (returning) ids = await Promise.all(ids.map((aId) => reconfigure(aId, 1024)))
        const next = returning ? 2048 : 1024

        await writeFile(schedulePath, schedule(0.95), "utf8")
        expect(peakInFlight).toBe(0)
        await Promise.all([...ids.map((aId) => reconfigure(aId, next)), ...[[0], [0, 1]].map((aSolo) => open(aSolo, next))])
        expect(peakInFlight).toBe(2)
      } finally {
        await session.dispose()
      }
    }, 120_000)
  }
})
