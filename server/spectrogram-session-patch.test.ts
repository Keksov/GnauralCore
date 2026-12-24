// incremental-resynth IR8.2: a Save on a file whose analysis is still open must update the graph by
// synthesizing ONLY the edited stretch and splicing it in — not by re-rendering the schedule.
//
// Driven end to end through the real session, the real Gnaural.exe and the real SpectrumCore worker,
// because that is the only place the three agree or disagree. Two assertions carry the test:
//
//   - the patch path actually RAN (the session's diag line says so). Without this the test would
//     also pass when every attempt quietly fell back to a full render, which is precisely the
//     failure mode worth catching;
//   - the resulting tiles equal those of a FULL render of the edited schedule, inside the edited
//     window and across both of its seams.
//
// Either executable absent: red, unless GNAURAL_EXE_LOCKS / SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { SpectrogramWorkerManager } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"
import { SpectrogramSession } from "./spectrogram-session"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const hasGnaural = gnauralExeLocksEnabled("spectrogram-session-patch.test.ts")
const hasWorker = spectrogramWorkerLocksEnabled("spectrogram-session-patch.test.ts")
const canRun = hasGnaural && hasWorker

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

const PARAMS = { window: 2048, hop: 512, winFunc: "hann", data: "magnitude", fscale: "log", scale: "log" } as const

/** Two binaural voices, plain entries, no preparse and no external PCM — see the IR8.1 fixture. */
const schedule = (aEditedVolume?: number, aEditedBase?: number): string => {
  const durations = [8, 8, 8, 8, 8, 8]
  const entries = durations
    .map((duration, k) => {
      const volume = k === 3 && aEditedVolume !== undefined ? aEditedVolume : 0.5
      return (
        `<entry duration="${duration}" basefreq="${k === 2 && aEditedBase !== undefined ? aEditedBase : 200 + k * 10}" beatfreq="${4 + k}"` +
        ` volume_left="${volume}" volume_right="${volume}"/>`
      )
    })
    .join("")
  const steady = durations
    .map(() => '<entry duration="8" basefreq="300" beatfreq="6" volume_left="0.4" volume_right="0.4"/>')
    .join("")
  const voice = (id: number, body: string): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${body}</entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>patch-session</title>' +
    "<loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
    "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0, entries) +
    voice(1, steady) +
    "</gnaural>"
  )
}

async function fullRender(aSchedulePath: string, aOutPath: string): Promise<void> {
  const child = Bun.spawn([gnauralExePath, aSchedulePath, "-o", aOutPath], {
    cwd: gnauralCwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
  if (exitCode !== 0) throw new Error(`render failed: ${stderr}`)
}

describe.skipIf(!canRun)("a Save patches the live analysis instead of re-rendering (IR8.2)", () => {
  test("same analysisId, windows reported, and the tiles equal a full re-render", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ir82-session-"))
    dirs.push(dir)
    const schedulePath = join(dir, "plan.gnaural")
    await writeFile(schedulePath, schedule(), "utf8")

    const diag: string[] = []
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
      diag: (line) => diag.push(line),
    })
    const truth = new SpectrogramWorkerManager()
    try {
      const open = async (aRequestId: string) => {
        const message = await session.handle({ type: "spectrogram:open", requestId: aRequestId, ...PARAMS })
        if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
        return message
      }
      const first = await open("o1")
      expect(first.patchedWindows).toBeUndefined() // nothing to compare against yet

      // JF8.4: look at the graph BEFORE editing it. This is what a human does, and it is the whole
      // difference between the two runs of this test: the tile now sits in the session's own
      // per-analysis cache, which onGetTile answers from before the worker is ever asked. A patch
      // that leaves it there serves the pre-edit pixels back — «спектр перерисовывается, но никаких
      // изменений на нём вообще нет» (owner, 2026-08-04). Fetched at the SAME coordinates the
      // assertions below use, or the cache would not be hit and the test would prove nothing.
      const preEditLook = await session.handle({
        type: "spectrogram:get-tile",
        requestId: "pre",
        analysisId: first.analysis.analysisId,
        timeStartSec: 24,
        timeEndSec: 30,
        zoom: 0,
        viewBinCount: 128,
      })
      expect(preEditLook.type).toBe("spectrogram:tile")

      // Edit in place, exactly as a Save does, and re-open.
      await writeFile(schedulePath, schedule(0.95), "utf8")
      const second = await open("o2")

      // The patch path ran — not a fallback that happened to look the same.
      expect(diag.some((line) => line.startsWith("patch ") && line.includes("ranges="))).toBe(true)
      expect(second.analysis.analysisId).toBe(first.analysis.analysisId)
      expect(second.patchedWindows).toBeDefined()
      expect(second.patchedWindows!.length).toBeGreaterThan(0)

      // Ground truth: a full render of the edited schedule, analysed from scratch.
      const truthWav = join(dir, "truth.wav")
      await fullRender(schedulePath, truthWav)
      const opened = await truth.send(
        { cmd: "open-analysis", analysisId: "T", input: truthWav, ...PARAMS },
        120_000,
      )
      expect(opened.ok).toBe(true)

      const sessionTile = async (aFrom: number, aTo: number): Promise<string> => {
        const message = await session.handle({
          type: "spectrogram:get-tile",
          requestId: `t-${aFrom}`,
          analysisId: second.analysis.analysisId,
          timeStartSec: aFrom,
          timeEndSec: aTo,
          zoom: 0,
          viewBinCount: 128,
        })
        if (message.type !== "spectrogram:tile") throw new Error(`expected tile, got ${message.type}`)
        return message.tile.binsB64 ?? ""
      }
      const truthTile = async (aFrom: number, aTo: number): Promise<string> => {
        const response = await truth.send(
          { cmd: "get-tile", analysisId: "T", timeStartSec: aFrom, timeEndSec: aTo, zoom: 0, viewBinCount: 128 },
          120_000,
        )
        expect(response.ok).toBe(true)
        return String(response.binsB64)
      }

      const window = second.patchedWindows![0]!
      const windows: readonly (readonly [string, number, number])[] = [
        ["inside the edit", window.startSec + 1, window.endSec - 1],
        ["across the start seam", Math.max(0, window.startSec - 2), window.startSec + 2],
        ["across the end seam", window.endSec - 2, window.endSec + 2],
        ["outside the edit", window.endSec + 3, 47],
        // JF8.4: the same coordinates that were fetched BEFORE the edit — served from the session's
        // per-analysis cache unless the patch dropped it. Without the fix this is the one row that
        // fails, and it fails with the pre-edit picture, which is exactly what the owner saw.
        ["the stretch looked at before the edit", 24, 30],
      ]
      for (const [label, from, to] of windows) {
        const [patched, expected] = [await sessionTile(from, to), await truthTile(from, to)]
        expect(`${label}: ${patched === expected}`).toBe(`${label}: true`)
      }
    } finally {
      await truth.shutdown()
      await session.dispose()
    }
  }, 180_000)

  // F-0168 (SST-D11, QA-I09): the edit's reach on the GRAPH is the audio's reach. A frequency edit in the
  // middle offsets the phase of its voice for the rest of the file; the tiles past the edit used to be kept,
  // here and in the client, and showed the old picture — in the phase modes with one voice, in the ordinary
  // mode as soon as a second voice sounds nearby (their beating moves). The edit is +5.3 Hz over two 8 s
  // ramps = 42.4 turns: a whole number of turns would shift nothing and prove nothing.
  // reassign is the other path: the worker refuses to patch it, and the file is reopened under the same id.
  for (const data of ["magnitude", "phase", "uphase", "pitch", "reassign"] as const) {
    test(`F-0168: ${data} — a frequency edit refreshes the graph to the end, a volume edit only its stretch`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "sst11-tail-"))
      dirs.push(dir)
      const schedulePath = join(dir, "plan.gnaural")
      await writeFile(schedulePath, schedule(), "utf8")
      const diag: string[] = []
      const session = new SpectrogramSession({
        resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
        diag: (line) => diag.push(line),
      })
      const truth = new SpectrogramWorkerManager()
      const params = { ...PARAMS, data }
      const tail = { timeStartSec: 34, timeEndSec: 46, zoom: 0, viewBinCount: 128 }
      try {
        const open = async (aRequestId: string) => {
          const message = await session.handle({ type: "spectrogram:open", requestId: aRequestId, ...params })
          if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(message)}`)
          return message
        }
        const tailTile = async (aAnalysisId: string): Promise<string> => {
          const message = await session.handle({ type: "spectrogram:get-tile", requestId: "t", analysisId: aAnalysisId, ...tail })
          if (message.type !== "spectrogram:tile") throw new Error(`expected tile, got ${JSON.stringify(message)}`)
          return message.tile.binsB64
        }
        const first = await open("o1")
        const id = first.analysis.analysisId
        const before = await tailTile(id) // looked at before the edit: now in the session's own cache

        await writeFile(schedulePath, schedule(undefined, 225.3), "utf8")
        const edited = await open("o2")
        expect(edited.analysis.analysisId).toBe(id)
        const patched = diag.some((line) => line.startsWith("patch solo=mix ms="))
        expect(patched).toBe(data !== "reassign") // each path is really the one named above

        const truthWav = join(dir, "truth.wav")
        await fullRender(schedulePath, truthWav)
        expect((await truth.send({ cmd: "open-analysis", analysisId: "T", input: truthWav, ...params }, 120_000)).ok).toBe(true)
        const response = await truth.send({ cmd: "get-tile", analysisId: "T", ...tail }, 120_000)
        expect(response.ok).toBe(true)
        const expected = String(response.binsB64)
        expect(expected === before).toBe(false) // control: the edit is in this tile, 10 s past its last segment
        expect(`fresh: ${(await tailTile(id)) === expected}`).toBe("fresh: true")
        // Entry 1 aims at the edited point: from 8 s, to the end of the file at 48 s.
        expect(edited.patchedWindows?.map((w) => [Math.round(w.startSec), Math.round(w.endSec)])).toEqual([[8, 48]])

        // SST-D3: a volume edit accumulates nothing — its stretch and no more, in every mode.
        await writeFile(schedulePath, schedule(0.95, 225.3), "utf8")
        const louder = await open("o3")
        expect(louder.analysis.analysisId).toBe(id)
        expect(louder.patchedWindows?.map((w) => [Math.round(w.startSec), Math.round(w.endSec)])).toEqual([[16, 32]])
      } finally {
        await truth.shutdown()
        await session.dispose()
      }
    }, 180_000)
  }

  test("IR8.8: two analyses of the same audio synthesize the edited stretch ONCE", async () => {
    // A lane's inline graph and its sub-lane, or the mix's L and R, differ only in STFT params —
    // which change no samples at all. The owner's trace showed one 412 s stretch rendered twice for
    // the same solo set inside a single Save, about six seconds of pure duplication.
    const dir = await mkdtemp(join(tmpdir(), "ir88-share-"))
    dirs.push(dir)
    const schedulePath = join(dir, "plan.gnaural")
    await writeFile(schedulePath, schedule(), "utf8")

    const diag: string[] = []
    const session = new SpectrogramSession({
      resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
      diag: (line) => diag.push(line),
    })
    try {
      const open = async (aRequestId: string, aExtra: Record<string, unknown>) => {
        const message = await session.handle({
          type: "spectrogram:open",
          requestId: aRequestId,
          ...PARAMS,
          ...aExtra,
        } as never)
        if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
        return message
      }
      // Same audio, different analysis params -> two separate analyses over identical samples.
      await open("a1", { channel: 0 })
      await open("b1", { channel: 1 })

      await writeFile(schedulePath, schedule(0.95), "utf8")
      const a2 = await open("a2", { channel: 0 })
      const b2 = await open("b2", { channel: 1 })
      expect(a2.patchedWindows).toBeDefined()
      expect(b2.patchedWindows).toBeDefined()

      const rendered = diag.filter((line) => line.startsWith("chunk render ")).length
      const reused = diag.filter((line) => line.startsWith("chunk reuse ")).length
      // The invariant is the SYNTHESIS count, not the number of times the result was handed out:
      // IR8.3 added a prewarm that also asks for the chunk, so the reuse count is incidental.
      expect(`rendered=${rendered}`).toBe("rendered=1")
      expect(reused).toBeGreaterThan(0)
    } finally {
      await session.dispose()
    }
  }, 180_000)

  test("IR9.4: a chunk synthesized in one session is reused by the next", async () => {
    // What an undo, a redo, or re-entering a value that was tried before should cost: nothing. The
    // chunk's identity is its CONTENT (audible fingerprint + window), not the history that produced
    // it, so a hit across sessions is exact rather than a guess.
    const dir = await mkdtemp(join(tmpdir(), "ir94-disk-"))
    dirs.push(dir)
    const schedulePath = join(dir, "plan.gnaural")
    const chunkCacheDir = join(dir, "chunks")
    await writeFile(schedulePath, schedule(), "utf8")

    const runSession = async (aDiag: string[]): Promise<void> => {
      const session = new SpectrogramSession({
        resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
        chunkCacheDir,
        diag: (line) => aDiag.push(line),
      })
      try {
        const open = async (aRequestId: string) => {
          const message = await session.handle({ type: "spectrogram:open", requestId: aRequestId, ...PARAMS })
          if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${message.type}`)
          return message
        }
        await open("o1")
        await writeFile(schedulePath, schedule(0.95), "utf8")
        const second = await open("o2")
        expect(second.patchedWindows).toBeDefined()
      } finally {
        await session.dispose()
      }
    }

    const first: string[] = []
    await runSession(first)
    expect(first.filter((line) => line.startsWith("chunk render ")).length).toBe(1)
    expect(first.filter((line) => line.startsWith("chunk disk-hit ")).length).toBe(0)

    // Same edit again, fresh session (and a fresh in-memory cache): the synthesis must not repeat.
    await writeFile(schedulePath, schedule(), "utf8")
    const second: string[] = []
    await runSession(second)
    expect(second.filter((line) => line.startsWith("chunk disk-hit ")).length).toBeGreaterThan(0)
  }, 180_000)
})
