import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { scheduleHasDuration } from "./gnaural-fallback-duration"
import type { SpectrogramWorkerManager } from "./spectrogram-bridge"
import { requireTrackedFixture } from "./gnaural-exe-locks"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"
import { gnauralTileContentHash, SpectrogramAudioSource } from "./spectrogram-audio-source"
import { SpectrogramSession, type SpectrogramResolvedSource } from "./spectrogram-session"
import type { SpectrogramServerMessage, SpectrogramTile } from "./protocol"

const FIXTURE_WAV = requireTrackedFixture(resolve(
  import.meta.dir,
  "../../SpectrumCore/tests/fixtures/sine440_1s_mono_44k.wav",
))
const canRun = spectrogramWorkerLocksEnabled("spectrogram-session.test.ts")

const wavSource: SpectrogramResolvedSource = { filePath: FIXTURE_WAV, fileKind: "wav" }

describe("SpectrogramSession contract (U1.3)", () => {
  test.skipIf(!canRun)(
    "open -> get-tile -> point-query -> area-query -> reconfigure -> close",
    async () => {
      const session = new SpectrogramSession({ resolveSource: async () => wavSource })
      try {
        const opened = await session.handle({
          type: "spectrogram:open",
          requestId: "r-open",
          window: 2048,
          hop: 512,
        })
        expect(opened.type).toBe("spectrogram:opened")
        if (opened.type !== "spectrogram:opened") return
        expect(opened.requestId).toBe("r-open")
        expect(opened.analysis.sampleRate).toBe(44100)
        expect(opened.analysis.windowSize).toBe(2048)
        expect(opened.analysis.frameCount).toBeGreaterThan(0)
        expect(opened.analysis.binCount).toBeGreaterThan(0)

        const tileMsg = await session.handle({
          type: "spectrogram:get-tile",
          requestId: "r-tile",
          analysisId: opened.analysis.analysisId,
          timeStartSec: 0,
          timeEndSec: 0.5,
          zoom: 0,
          viewBinCount: 16,
        })
        expect(tileMsg.type).toBe("spectrogram:tile")
        if (tileMsg.type !== "spectrogram:tile") return
        const tile: SpectrogramTile = tileMsg.tile
        expect(tile.emittedFrameCount).toBeGreaterThan(0)
        expect(tile.binFrequenciesHz.length).toBe(tile.binCount)
        // SF11.6: bins arrive as a base64 float32 blob, row-major [frame][bin].
        expect(typeof tile.binsB64).toBe("string")
        const binBytes = Buffer.from(tile.binsB64 ?? "", "base64")
        expect(binBytes.length).toBe(tile.emittedFrameCount * tile.binCount * 4)

        const pointMsg = await session.handle({
          type: "spectrogram:point-query",
          requestId: "r-point",
          analysisId: opened.analysis.analysisId,
          timeSec: 0.5,
          frequencyHz: 440,
        })
        expect(pointMsg.type).toBe("spectrogram:point")
        if (pointMsg.type !== "spectrogram:point") return
        expect(pointMsg.point.binHz).toBeGreaterThan(0)
        expect(Number.isFinite(pointMsg.point.normalized)).toBe(true)

        const areaMsg = await session.handle({
          type: "spectrogram:area-query",
          requestId: "r-area",
          analysisId: opened.analysis.analysisId,
          timeStartSec: 0.4,
          timeEndSec: 0.6,
          freqStartHz: 400,
          freqEndHz: 500,
        })
        expect(areaMsg.type).toBe("spectrogram:area")
        if (areaMsg.type !== "spectrogram:area") return
        expect(areaMsg.area.cellCount).toBeGreaterThan(0)
        expect(areaMsg.area.peakFreqHz).toBeGreaterThan(0)

        const reconfMsg = await session.handle({
          type: "spectrogram:reconfigure",
          requestId: "r-reconf",
          analysisId: opened.analysis.analysisId,
          window: 1024,
        })
        expect(reconfMsg.type).toBe("spectrogram:reconfigured")
        if (reconfMsg.type !== "spectrogram:reconfigured") return
        expect(reconfMsg.analysis.windowSize).toBe(1024) // re-analysis took effect

        const closedMsg = await session.handle({
          type: "spectrogram:close",
          requestId: "r-close",
          analysisId: reconfMsg.analysis.analysisId,
        })
        expect(closedMsg.type).toBe("spectrogram:closed")

        // SF7.3: close keeps the analysis WARM (LRU) so returning to the file reuses
        // it -> querying the just-closed analysis still succeeds until it is evicted.
        const afterClose = await session.handle({
          type: "spectrogram:get-tile",
          requestId: "r-after",
          analysisId: reconfMsg.analysis.analysisId,
          timeStartSec: 0,
          timeEndSec: 0.1,
          zoom: 0,
          viewBinCount: 8,
        })
        expect(afterClose.type).toBe("spectrogram:tile")
      } finally {
        await session.dispose()
      }
    },
  )

  test.skipIf(!canRun)(
    "SF7.3: reopening the same file+params reuses the warm (LRU) analysis",
    async () => {
      const session = new SpectrogramSession({ resolveSource: async () => wavSource })
      try {
        const first = await session.handle({ type: "spectrogram:open", requestId: "a", window: 2048, hop: 512 })
        expect(first.type).toBe("spectrogram:opened")
        if (first.type !== "spectrogram:opened") return

        // Client switches away -> close keeps the analysis warm.
        await session.handle({ type: "spectrogram:close", requestId: "a-c", analysisId: first.analysis.analysisId })

        // Reopen same file+params -> reuse the same analysisId (no re-decode/re-open).
        const second = await session.handle({ type: "spectrogram:open", requestId: "b", window: 2048, hop: 512 })
        expect(second.type).toBe("spectrogram:opened")
        if (second.type !== "spectrogram:opened") return
        expect(second.analysis.analysisId).toBe(first.analysis.analysisId)

        // Different params -> a distinct analysis (not reused).
        const third = await session.handle({ type: "spectrogram:open", requestId: "c", window: 1024, hop: 512 })
        expect(third.type).toBe("spectrogram:opened")
        if (third.type !== "spectrogram:opened") return
        expect(third.analysis.analysisId).not.toBe(first.analysis.analysisId)
      } finally {
        await session.dispose()
      }
    },
  )

  test("SF11.2: identical get-tile is served from the per-analysis cache (no worker recompute)", async () => {
    let getTileCalls = 0
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        if (aCmd.cmd === "get-tile") {
          getTileCalls += 1
          return {
            ok: true, frameStart: 0, frameCount: 8, emittedFrameCount: 8, zoom: 0,
            binStart: 0, binCount: 4, data: "magnitude", fscale: "log", viewStartHz: 0, viewStopHz: 22050,
            binFrequenciesHz: [0, 100, 200, 300], frames: [{ frameIndex: 0, timeSec: 0, bins: [1, 2, 3, 4] }],
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => ({ wavPath: "/fake.wav", release: async () => undefined }),
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => wavSource,
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    try {
      const opened = await session.handle({ type: "spectrogram:open", requestId: "o", window: 2048, hop: 512 })
      expect(opened.type).toBe("spectrogram:opened")
      if (opened.type !== "spectrogram:opened") return
      const analysisId = opened.analysis.analysisId
      const base = { type: "spectrogram:get-tile" as const, analysisId, timeStartSec: 0, timeEndSec: 0.5, zoom: 0, viewBinCount: 4 }

      const t1 = await session.handle({ ...base, requestId: "t1" })
      const t2 = await session.handle({ ...base, requestId: "t2" })
      expect(t1.type).toBe("spectrogram:tile")
      expect(t2.type).toBe("spectrogram:tile")
      // Second identical request is served from cache -> the worker computed only once.
      expect(getTileCalls).toBe(1)

      // A different view range recomputes (cache miss).
      await session.handle({ ...base, requestId: "t3", timeStartSec: 0.5, timeEndSec: 1 })
      expect(getTileCalls).toBe(2)
    } finally {
      await session.dispose()
    }
  })

  test("WC2.3: open-analysis carries tileCacheDir + the handle's tileContentHash", async () => {
    const opens: Record<string, unknown>[] = []
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          opens.push(aCmd)
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => ({ wavPath: "/fake.wav", mtimeMs: 1, contentHash: "content-abc", release: async () => undefined }),
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => wavSource,
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
      tileCacheDir: "C:/cache/spectrogram-overview",
    })
    try {
      await session.handle({ type: "spectrogram:open", requestId: "o", window: 2048, hop: 512 })
      expect(opens.length).toBe(1)
      expect(opens[0]!.tileCacheDir).toBe("C:/cache/spectrogram-overview")
      expect(opens[0]!.tileContentHash).toBe("content-abc")
    } finally {
      await session.dispose()
    }
  })

  test("WC2.3: tileCacheDir defaults to empty (cache disabled) when the host does not inject one", async () => {
    const opens: Record<string, unknown>[] = []
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          opens.push(aCmd)
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => ({ wavPath: "/fake.wav", mtimeMs: 1, contentHash: "content-abc", release: async () => undefined }),
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => wavSource,
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    try {
      await session.handle({ type: "spectrogram:open", requestId: "o", window: 2048, hop: 512 })
      expect(opens[0]!.tileCacheDir).toBe("")
    } finally {
      await session.dispose()
    }
  })

  test("GT4.3: soloVoiceIds is passed to acquire and keys distinct warm analyses", async () => {
    const acquired: Array<readonly number[] | undefined> = []
    let releaseCount = 0
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async (_aPath: string, _aKind: string, aSolo?: readonly number[]) => {
        acquired.push(aSolo)
        return { wavPath: "/fake.wav", mtimeMs: 1, release: async () => { releaseCount += 1 } }
      },
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: "/x.gnaural", fileKind: "gnaural" as const }),
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    try {
      const a = await session.handle({ type: "spectrogram:open", requestId: "a", window: 2048, hop: 512, soloVoiceIds: [1] })
      const b = await session.handle({ type: "spectrogram:open", requestId: "b", window: 2048, hop: 512, soloVoiceIds: [2] })
      const a2 = await session.handle({ type: "spectrogram:open", requestId: "a2", window: 2048, hop: 512, soloVoiceIds: [1] })
      expect(a.type).toBe("spectrogram:opened")
      expect(b.type).toBe("spectrogram:opened")
      expect(a2.type).toBe("spectrogram:opened")
      if (a.type !== "spectrogram:opened" || b.type !== "spectrogram:opened" || a2.type !== "spectrogram:opened") return
      expect(a.analysis.analysisId).not.toBe(b.analysis.analysisId) // distinct solo set -> distinct analysis
      expect(a2.analysis.analysisId).toBe(a.analysis.analysisId) // same solo set + mtime -> warm reuse
      // GT7.4-R2: every open now acquires first (to read the source mtime for the warm-cache key). The
      // warm hit (a2) releases its extra acquisition, so a live render is still held once per analysis.
      expect(acquired).toEqual([[1], [2], [1]])
      expect(releaseCount).toBe(1)
    } finally {
      await session.dispose()
    }
  })

  test("GT7.4-R2: an edited+saved file (changed mtime) misses the warm cache and re-opens", async () => {
    // The client re-opens the same path/params after Ctrl+S. Before R2 this returned the stale warm
    // analysis (mtime absent from the key); now the changed mtime forces a fresh open + re-render.
    let mtimeMs = 100
    const acquiredMtimes: number[] = []
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => {
        acquiredMtimes.push(mtimeMs)
        return { wavPath: `/fake-${mtimeMs}.wav`, mtimeMs, release: async () => undefined }
      },
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: "/x.gnaural", fileKind: "gnaural" as const }),
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    try {
      const open = { type: "spectrogram:open" as const, window: 2048, hop: 512 }
      const first = await session.handle({ ...open, requestId: "1" })
      // Re-open with the SAME mtime -> warm reuse (no new analysis).
      const same = await session.handle({ ...open, requestId: "2" })
      // Simulate a save: the file's mtime changes on disk.
      mtimeMs = 200
      const afterSave = await session.handle({ ...open, requestId: "3" })
      if (first.type !== "spectrogram:opened" || same.type !== "spectrogram:opened" || afterSave.type !== "spectrogram:opened") {
        throw new Error("expected all opens to succeed")
      }
      expect(same.analysis.analysisId).toBe(first.analysis.analysisId) // unchanged file -> warm reuse
      expect(afterSave.analysis.analysisId).not.toBe(first.analysis.analysisId) // changed mtime -> fresh open
      expect(acquiredMtimes).toEqual([100, 100, 200])
    } finally {
      await session.dispose()
    }
  })

  test("get-tile before open returns an error message (no worker needed)", async () => {
    const session = new SpectrogramSession({
      resolveSource: async () => {
        throw new Error("resolveSource should not be called")
      },
    })
    try {
      const result: SpectrogramServerMessage = await session.handle({
        type: "spectrogram:get-tile",
        requestId: "r1",
        analysisId: "none",
        timeStartSec: 0,
        timeEndSec: 1,
        zoom: 0,
        viewBinCount: 8,
      })
      expect(result.type).toBe("spectrogram:error")
      if (result.type === "spectrogram:error") {
        expect(result.requestId).toBe("r1")
        expect(result.error).toMatch(/no active analysis/)
      }
    } finally {
      await session.dispose()
    }
  })
})

describe("localized re-open after an edit (incremental-resynth IR4.1)", () => {
  // A voice with points every 10 s out to 40 s; `aBaseAtPoint2` edits the point at 20 s and
  // `aExtraTailSec` lengthens the voice (which must NOT be treated as a localized edit).
  const gnauralXml = (aBaseAtPoint2 = 200, aExtraTailSec = 0): string => {
    const durations = [10, 10, 10, 10 + aExtraTailSec]
    const entries = durations.map((duration, k) => {
      const base = k === 2 ? aBaseAtPoint2 : 200
      return (
        `<entry duration="${duration}" basefreq="${base}" beatfreq="10"` +
        ' volume_left="0.5" volume_right="0.5"/>'
      )
    })
    return (
      "<gnaural><loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
      "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
      "<voice><id>0</id><type>0</type><description>v</description><voice_mute>0</voice_mute>" +
      `<voice_mono>0</voice_mono><entries>${entries.join("")}</entries></voice></gnaural>`
    )
  }

  const makeSession = (aRevisions: readonly string[]) => {
    let revision = 0
    const opens: Record<string, unknown>[] = []
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          opens.push(aCmd)
          return {
            ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
            zeroPaddingFactor: 1, binCount: 4,
            // Geometry follows the source length so a lengthened schedule really does differ.
            frameCount: 800 + (aRevisions[Math.min(revision - 1, aRevisions.length - 1)]!.length % 7),
            durationS: 40,
            data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
          }
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => {
        const xml = aRevisions[Math.min(revision, aRevisions.length - 1)]!
        revision += 1
        return {
          wavPath: `/fake-${revision}.wav`,
          fileKind: "gnaural",
          rendered: true,
          mtimeMs: revision, // a re-render always looks like a new revision to the warm cache
          // NP2.6: contentHash настоящего хэндла — ФУНКЦИЯ текста рендера (и набора соло), а не
          // счётчик вызовов: сессия адресует им тёплый анализ так же, как дисковые WAV и тайлы
          // адресуются им на диске. Заглушка, менявшая его на каждый acquire при НЕИЗМЕННОМ тексте,
          // обещала невозможное — и ровно на это опирался тест ниже про неизменный файл.
          contentHash: gnauralTileContentHash(xml, []),
          renderInputXml: xml,
          release: async () => undefined,
        }
      },
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: "C:/plans/s.gnaural", fileKind: "gnaural" }),
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    return { session, opens }
  }

  const open = async (aSession: SpectrogramSession, aRequestId: string) => {
    const message = await aSession.handle({
      type: "spectrogram:open",
      requestId: aRequestId,
      window: 2048,
      hop: 512,
    })
    if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
    return message
  }

  test("a localized edit keeps the analysisId and reports the changed window", async () => {
    // The id is the client's cache key: keeping it is what lets the graph hold on to every tile
    // outside the reported window instead of blanking and refetching the whole view.
    const { session } = makeSession([gnauralXml(200), gnauralXml(333)])
    try {
      const first = await open(session, "o1")
      const second = await open(session, "o2")
      expect(second.analysis.analysisId).toBe(first.analysis.analysisId)
      expect(second.patchedWindows).toBeDefined()
      expect(second.patchedWindows!.length).toBe(1)
      // The point at 20 s changed frequency: from [10, 30) on, the voice's phase is offset to the end of the
      // file, and the graph with it (SST-D11). What precedes the edit is kept.
      expect(second.patchedWindows![0]!.startSec).toBeCloseTo(10, 3)
      expect(second.patchedWindows![0]!.endSec).toBeCloseTo(40, 3)
    } finally {
      await session.dispose()
    }
  })

  test("a structural edit gets a new analysisId and no windows (client must drop everything)", async () => {
    // Lengthening a voice moves the schedule's total time; tiles are addressed by frame index, so
    // keeping them would point them at the wrong moment in time.
    const { session } = makeSession([gnauralXml(200), gnauralXml(200, 5)])
    try {
      const first = await open(session, "o1")
      const second = await open(session, "o2")
      expect(second.analysis.analysisId).not.toBe(first.analysis.analysisId)
      expect(second.patchedWindows).toBeUndefined()
    } finally {
      await session.dispose()
    }
  })

  test("a first open reports no windows — there is nothing to compare against", async () => {
    const { session } = makeSession([gnauralXml(200)])
    try {
      const first = await open(session, "o1")
      expect(first.patchedWindows).toBeUndefined()
    } finally {
      await session.dispose()
    }
  })

  test("re-opening an UNCHANGED file reuses the warm analysis without re-opening it", async () => {
    // VM1.2 changed what identifies a revision: the CONTENT of the effective render input rather
    // than the file's mtime. This test used to assert TWO worker opens here, because the mock's
    // mtime advances on every acquire and an mtime-keyed cache therefore missed even when nothing
    // had changed — which contradicted this test's own title. Same content now means one open.
    const { session, opens } = makeSession([gnauralXml(200)])
    try {
      const first = await open(session, "o1")
      const second = await open(session, "o2")
      expect(second.analysis.analysisId).toBe(first.analysis.analysisId)
      expect(opens.length).toBe(1)
    } finally {
      await session.dispose()
    }
  })
})

// IR5.1 (owner 2026-07-27: "no speedup at all"): the tests above drive ONE graph. The app drives
// many — a lane's inline graph and its sub-lane share an analysis, and every lane, the mix and the
// minimap have one of their own. Both of those broke the localized re-open, and neither was visible
// with a single view.
describe("localized re-open with the graph set the app actually opens (IR5.1)", () => {
  const VOICES = 8
  const gnauralXml = (aBaseAtPoint2: number): string => {
    const entries = [10, 10, 10, 10]
      .map((duration, k) =>
        `<entry duration="${duration}" basefreq="${k === 2 ? aBaseAtPoint2 : 200}" beatfreq="10"` +
        ' volume_left="0.5" volume_right="0.5"/>',
      )
      .join("")
    const voice = (id: number): string =>
      `<voice><id>${id}</id><type>0</type><description>v${id}</description><voice_mute>0</voice_mute>` +
      `<voice_mono>0</voice_mono><entries>${entries}</entries></voice>`
    return (
      "<gnaural><loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
      "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
      Array.from({ length: VOICES }, (_, id) => voice(id)).join("") +
      "</gnaural>"
    )
  }

  // One revision counter for the WHOLE session: every graph acquiring during the same revision sees
  // one mtime, exactly like one file on disk. (The single-view mock advances per acquire, which
  // hides both defects.)
  const makeSession = () => {
    const state = { revision: 1, xml: gnauralXml(200) }
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) =>
        aCmd.cmd === "open-analysis"
          ? {
              ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
              zeroPaddingFactor: 1, binCount: 4, frameCount: 800, durationS: 40,
              data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050,
              mode: "combined",
            }
          : { ok: true },
      shutdown: async () => undefined,
    }
    const mockSource = {
      acquire: async () => ({
        wavPath: `/fake-${state.revision}.wav`,
        fileKind: "gnaural",
        rendered: true,
        mtimeMs: state.revision,
        contentHash: `hash-${state.revision}`,
        renderInputXml: state.xml,
        release: async () => undefined,
      }),
      dispose: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: "C:/plans/s.gnaural", fileKind: "gnaural" }),
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource: mockSource as unknown as SpectrogramAudioSource,
    })
    const save = (): void => {
      state.revision += 1
      state.xml = gnauralXml(333)
    }
    return { session, save }
  }

  const open = async (aSession: SpectrogramSession, aRequestId: string, aSolo?: readonly number[]) => {
    const message = await aSession.handle({
      type: "spectrogram:open",
      requestId: aRequestId,
      window: 2048,
      hop: 512,
      ...(aSolo === undefined ? {} : { soloVoiceIds: [...aSolo] }),
    })
    if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
    return message
  }

  const close = async (aSession: SpectrogramSession, aAnalysisId: string): Promise<void> => {
    await aSession.handle({ type: "spectrogram:close", requestId: `c-${aAnalysisId}`, analysisId: aAnalysisId })
  }

  test("a sibling view sharing one analysis is told the same windows", async () => {
    // A lane's inline graph and its sub-lane open the same key: the second hits the warm cache. That
    // path used to answer without any windows, so the sibling dropped its whole tile cache and the
    // sub-lane blanked on every Save while the inline graph above it did not.
    const { session, save } = makeSession()
    try {
      const a1 = await open(session, "a1", [0])
      const b1 = await open(session, "b1", [0])
      expect(b1.analysis.analysisId).toBe(a1.analysis.analysisId) // one warm analysis, two views

      await close(session, a1.analysis.analysisId)
      await close(session, b1.analysis.analysisId)
      save()

      const a2 = await open(session, "a2", [0])
      const b2 = await open(session, "b2", [0])
      expect(a2.patchedWindows).toBeDefined()
      expect(b2.patchedWindows).toEqual(a2.patchedWindows!)
    } finally {
      await session.dispose()
    }
  })

  test("more graphs than the analysis cache holds — every one still gets its windows", async () => {
    // The previous-revision lookup used to read the warm-analysis LRU. With more lanes than
    // ANALYSIS_CACHE_MAX, opening lane N evicted the entry lane N+1 was about to compare against, so
    // one miss cascaded and NONE of the lanes kept a tile. The revision index must outlive eviction.
    const { session, save } = makeSession()
    const lanes = Array.from({ length: VOICES }, (_, id) => [id])
    try {
      const ids: string[] = []
      for (const [i, solo] of lanes.entries()) {
        ids.push((await open(session, `o1-${i}`, solo)).analysis.analysisId)
      }
      for (const id of ids) await close(session, id)
      save()

      for (const [i, solo] of lanes.entries()) {
        const reopened = await open(session, `o2-${i}`, solo)
        expect(reopened.patchedWindows).toBeDefined()
        expect(reopened.analysis.analysisId).toBe(ids[i]!)
      }
    } finally {
      await session.dispose()
    }
  })
})

// new-project NP2.6 (NP-D20, правило ключа из NP2.5): ключ ТЁПЛОГО (в памяти) анализа живёт по тому
// же правилу, что и дисковые кэши.
//
// По NP-D20 (владелец п.17) расписание БЕЗ собственного конца рендерится на длительность из
// клиентских Настроек — флаг `--fallback-duration`. NP2.5 положил её в адрес дискового WAV и тайлов;
// ключ тёплого анализа сессия считала СВОЕЙ формулой и про длительность не знала, поэтому смена
// Настроек в живой сессии могла отдать прежнюю картинку до переоткрытия сокета.
//
// Заперты оба конца правила, и второй важнее первого: у обычного расписания (с длительностью) ключ
// обязан остаться БАЙТ В БАЙТ прежним — сдвинься он, и первая же сборка молча потеряла бы у владельца
// весь прогретый анализ и все уже лежащие на диске тайлы.
//
// Ни Gnaural.exe, ни воркер не нужны: рендер подменён (его байты никто не читает — воркер замокан), а
// спрашивается здесь АДРЕС, а не звук.
describe("the warm-analysis key follows the --fallback-duration rule (NP2.6)", () => {
  const dirs: string[] = []
  afterAll(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
  })

  const schedule = (aEntries: string): string =>
    "<gnaural><title>np26</title><loops>1</loops>" +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
    "<stereoswap>0</stereoswap>" +
    "<voice><id>0</id><type>0</type><description>v0</description><voice_mute>0</voice_mute>" +
    `<voice_mono>0</voice_mono><entries>${aEntries}</entries></voice></gnaural>`

  const WITH_DURATION = schedule(
    [0, 1, 2]
      .map(
        (k) =>
          `<entry duration="4" basefreq="${200 + k * 10}" beatfreq="5"` +
          ' volume_left="0.5" volume_right="0.5"/>',
      )
      .join(""),
  )
  /** Ни одного entry с длительностью > 0 — «играть до остановки»: конец задают только Настройки. */
  const NO_DURATION = schedule(
    '<entry duration="0" basefreq="200" beatfreq="5" volume_left="0.5" volume_right="0.5"/>',
  )

  const ANALYSIS_RESPONSE = {
    ok: true, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048,
    zeroPaddingFactor: 1, binCount: 4, frameCount: 8, durationS: 1,
    data: "magnitude", fscale: "log", scale: "log", startHz: 0, stopHz: 22050, mode: "combined",
  }

  const makeHarness = async (aFileName: string, aContent: string, aFallbackSec: number | null) => {
    const dir = await mkdtemp(join(tmpdir(), "np26-warm-"))
    dirs.push(dir)
    const filePath = join(dir, aFileName)
    await writeFile(filePath, aContent, "utf8")

    const opens: Record<string, unknown>[] = []
    const mockManager = {
      send: async (aCmd: Record<string, unknown>) => {
        if (aCmd.cmd === "open-analysis") {
          opens.push(aCmd)
          return ANALYSIS_RESPONSE
        }
        return { ok: true }
      },
      shutdown: async () => undefined,
    }
    // Настройки меняются без перезапуска сервера, и источник спрашивает их ФУНКЦИЕЙ (NP-D16) —
    // поэтому тест двигает ровно то, что двигает владелец: значение между двумя открытиями.
    const settings = { fallbackSec: aFallbackSec }
    const renderArgs: string[] = []
    const audioSource = new SpectrogramAudioSource({
      renderGnaural: async (_aInputPath, aOutWavPath, aExtraArgs) => {
        renderArgs.push(aExtraArgs.join(" "))
        await writeFile(aOutWavPath, "") // воркер замокан: байты этого файла никто не читает
      },
      fallbackDurationSec: () => settings.fallbackSec,
    })
    const diag: string[] = []
    const fileKind = aFileName.endsWith(".gnaural") ? ("gnaural" as const) : ("wav" as const)
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath, fileKind }),
      workerManager: mockManager as unknown as SpectrogramWorkerManager,
      audioSource,
      diag: (aLine) => diag.push(aLine),
    })
    const open = async (aRequestId: string): Promise<void> => {
      const message = await session.handle({
        type: "spectrogram:open",
        requestId: aRequestId,
        window: 2048,
        hop: 512,
      })
      if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
    }
    const dispose = async (): Promise<void> => {
      await session.dispose()
      await audioSource.dispose()
    }
    return { audioSource, opens, settings, diag, renderArgs, open, dispose }
  }

  /** Адрес, под которым воркер ведёт тайлы этого открытия, — он же contentHash хэндла и ревизия в
   *  ключе тёплого анализа (NP2.6). Единственное, что видно снаружи сессии. */
  const tileHashOf = (aOpen: Record<string, unknown>): string => String(aOpen.tileContentHash)
  /** IR8.9: ответ из тёплого анализа, найденного ДО acquire, — то есть ключ открытия и ключ поиска
   *  по ревизии оказались одной и той же строкой. */
  const warmWithoutAcquire = (aDiag: readonly string[]): number =>
    aDiag.filter((aLine) => aLine.includes("(no acquire)")).length

  test("без собственного конца: смена значения меняет ключ — тёплый анализ не переиспользуется", async () => {
    expect(scheduleHasDuration(NO_DURATION)).toBe(false) // премиса теста, а не предположение
    const harness = await makeHarness("plan.gnaural", NO_DURATION, 30)
    try {
      await harness.open("o1")
      harness.settings.fallbackSec = 60 // владелец поменял Настройки, не закрывая программу
      await harness.open("o2")

      expect(harness.opens.length).toBe(2) // тёплый анализ НЕ ответил: воркер открыл заново
      expect(tileHashOf(harness.opens[1]!)).not.toBe(tileHashOf(harness.opens[0]!))
      expect(warmWithoutAcquire(harness.diag)).toBe(0) // и поиск по ревизии промахнулся тоже
      // Оба адреса — ровно то, что даёт общее правило ключа (NP2.5), без второй формулы в сессии.
      expect(tileHashOf(harness.opens[0]!)).toBe(gnauralTileContentHash(NO_DURATION, [], 30))
      expect(tileHashOf(harness.opens[1]!)).toBe(gnauralTileContentHash(NO_DURATION, [], 60))
      // И звук действительно синтезировался дважды — разной длительности (NP-D19).
      expect(harness.renderArgs).toEqual(["--fallback-duration 30", "--fallback-duration 60"])
    } finally {
      await harness.dispose()
    }
  })

  test("с длительностью: смена значения ключ не трогает — тёплый анализ отвечает без acquire", async () => {
    expect(scheduleHasDuration(WITH_DURATION)).toBe(true) // премиса теста, а не предположение
    const harness = await makeHarness("plan.gnaural", WITH_DURATION, 30)
    try {
      await harness.open("o1")
      harness.settings.fallbackSec = 60
      await harness.open("o2")

      expect(harness.opens.length).toBe(1) // второе открытие обслужено тёплым анализом
      expect(warmWithoutAcquire(harness.diag)).toBe(1) // и найден он БЕЗ acquire, по ревизии
      expect(harness.renderArgs).toEqual(["--fallback-duration 30"]) // второго синтеза не было
      // Главный замок шага: у обычного расписания адрес БАЙТ В БАЙТ тот, что считался до NP2.6, —
      // формулой без третьего аргумента. Сдвинься он, владелец потерял бы весь прогретый кэш.
      expect(tileHashOf(harness.opens[0]!)).toBe(gnauralTileContentHash(WITH_DURATION, []))
      expect(tileHashOf(harness.opens[0]!)).toBe(harness.audioSource.gnauralContentHashFor(WITH_DURATION, []))
    } finally {
      await harness.dispose()
    }
  })

  test("умолчания не присланы (null): ключ такой же, как до NP2.6, у ЛЮБОГО расписания", async () => {
    // NP-D16: клиент может не прислать Настройки вовсе. Тогда флага нет (NP-D19), и кусок ключа пуст
    // даже у расписания без собственного конца — то есть ключ обязан совпасть со старой формулой.
    for (const [label, xml] of [
      ["с длительностью", WITH_DURATION],
      ["без длительности", NO_DURATION],
    ] as const) {
      const harness = await makeHarness("plan.gnaural", xml, null)
      try {
        await harness.open("o1")
        expect(`${label}: ${tileHashOf(harness.opens[0]!)}`).toBe(`${label}: ${gnauralTileContentHash(xml, [])}`)
        expect(harness.renderArgs).toEqual([""]) // движок позван БЕЗ флага
      } finally {
        await harness.dispose()
      }
    }
  })

  test("не-gnaural: ревизия остаётся `mtime:` и длительность её не трогает", async () => {
    // У wav/flac contentHash хэндла — это sha1(kind|path|mtime), ДРУГАЯ строка, чем `mtime:<мс>`,
    // которой отвечает sourceRevision. Подставь её NP2.6 в ключ открытия — поиск тёплого по ревизии
    // перестал бы находить что-либо вообще, и каждое открытие платило бы за acquire.
    const harness = await makeHarness("raw.wav", "RIFF-not-really-a-wav", 30)
    try {
      await harness.open("o1")
      harness.settings.fallbackSec = 60
      await harness.open("o2")

      expect(harness.opens.length).toBe(1)
      expect(warmWithoutAcquire(harness.diag)).toBe(1) // обе строки ревизии — одна и та же
      expect(harness.renderArgs).toEqual([]) // wav идёт насквозь: движок не зовут вовсе
    } finally {
      await harness.dispose()
    }
  })
})
