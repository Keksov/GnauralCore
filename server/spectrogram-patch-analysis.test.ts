// incremental-resynth IR8.1: patching an open analysis with a separately rendered chunk must give
// EXACTLY the picture a full re-render would have given.
//
// This is the gate for "the graph goes ahead of the WAV". After an edit the host renders only the
// changed stretch and splices it into the worker's decoded samples, keeping the analysisId and every
// tile the client already holds. If the patched analysis disagreed with a full render anywhere, the
// spectrogram would be quietly wrong — and wrong in a way that persists, because those values go
// into the tile caches.
//
// Two things make this test non-vacuous, and both were learned the hard way while writing it:
//   - a CONTROL that the edit is actually visible in the compared windows. The first version of this
//     comparison passed against an edit to a MUTED voice, which changes nothing at all;
//   - windows that STRADDLE both seams of the patch. Everything inside and outside a patch can match
//     while the joins are broken, and the joins are the only interesting part.
//
// Runs the real Gnaural.exe and the real SpectrumCore worker; either absent: red, unless
// GNAURAL_EXE_LOCKS / SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { computeChangedRange, frameToSec } from "./gnaural-changed-range"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { SpectrogramWorkerManager } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const hasGnaural = gnauralExeLocksEnabled("spectrogram-patch-analysis.test.ts")
const hasWorker = spectrogramWorkerLocksEnabled("spectrogram-patch-analysis.test.ts")
const canRun = hasGnaural && hasWorker

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

const ANALYSIS_PARAMS = {
  window: 2048,
  hop: 512,
  winFunc: "hann",
  data: "magnitude",
  fscale: "log",
  scale: "log",
} as const

/**
 * A self-contained schedule: two binaural voices, plain entries, single loop — no preparse generator
 * and no external PCM, so the render depends on nothing but this text. `aEditedVolume` changes ONE
 * entry in the middle of voice 0, which is a local edit in the samples (volume is applied per sample
 * from the control values and never accumulates, unlike phase — IR-D14).
 */
const schedule = (aEditedVolume?: number): string => {
  const durations = [8, 8, 8, 8, 8, 8] // 48 s total
  const entries = durations
    .map((duration, k) => {
      const volume = k === 3 && aEditedVolume !== undefined ? aEditedVolume : 0.5
      return (
        `<entry duration="${duration}" basefreq="${200 + k * 10}" beatfreq="${4 + k}"` +
        ` volume_left="${volume}" volume_right="${volume}"/>`
      )
    })
    .join("")
  const voice = (id: number, body: string): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${body}</entries></voice>`
  const steady = durations
    .map((duration) => `<entry duration="${duration}" basefreq="300" beatfreq="6" volume_left="0.4" volume_right="0.4"/>`)
    .join("")
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>patch-fixture</title>' +
    "<loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
    "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0, entries) +
    voice(1, steady) +
    "</gnaural>"
  )
}

async function renderSchedule(
  aSchedulePath: string,
  aOutPath: string,
  aRange?: readonly [number, number],
): Promise<{ readonly exitCode: number; readonly firstFrame: number; readonly frameCount: number }> {
  const args = [gnauralExePath, aSchedulePath, "-o", aOutPath]
  if (aRange !== undefined) args.push("--range", String(aRange[0]), String(aRange[1]))
  const child = Bun.spawn(args, { cwd: gnauralCwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const match = /Range: firstFrame=(\d+) frameCount=(\d+)/.exec(`${stdout}\n${stderr}`)
  return {
    exitCode,
    firstFrame: match === null ? -1 : Number(match[1]),
    frameCount: match === null ? -1 : Number(match[2]),
  }
}

describe.skipIf(!canRun)("patch-analysis equals a full re-render (IR8.1)", () => {
  test("patched tiles match the truth, including across both seams", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ir81-patch-"))
    dirs.push(dir)

    const beforeXml = schedule()
    const afterXml = schedule(0.95)
    const beforePath = join(dir, "before.gnaural")
    const afterPath = join(dir, "after.gnaural")
    await writeFile(beforePath, beforeXml, "utf8")
    await writeFile(afterPath, afterXml, "utf8")

    // The stretch the edit can have touched, straight from the production rule.
    const changed = computeChangedRange(beforeXml, afterXml)
    expect(changed.kind).toBe("range")
    if (changed.kind !== "range") throw new Error("unreachable")
    const interval = changed.audioIntervals[0]!
    const rangeStartSec = frameToSec(interval.startFrame)
    const rangeEndSec = frameToSec(interval.endFrame)

    const beforeWav = join(dir, "before.wav")
    const afterWav = join(dir, "after.wav")
    const chunkWav = join(dir, "chunk.wav")
    expect((await renderSchedule(beforePath, beforeWav)).exitCode).toBe(0)
    expect((await renderSchedule(afterPath, afterWav)).exitCode).toBe(0)
    const chunk = await renderSchedule(afterPath, chunkWav, [rangeStartSec, rangeEndSec])
    expect(chunk.exitCode).toBe(0)
    expect(chunk.frameCount).toBeGreaterThan(0)

    const manager = new SpectrogramWorkerManager()
    try {
      // A: the OLD render, patched with the new chunk. B: a full render of the edited schedule —
      // the truth. C: the old render left alone — the control.
      for (const [id, input] of [["A", beforeWav], ["B", afterWav], ["C", beforeWav]] as const) {
        const opened = await manager.send(
          { cmd: "open-analysis", analysisId: id, input, ...ANALYSIS_PARAMS },
          120_000,
        )
        expect(opened.ok).toBe(true)
      }
      const patched = await manager.send(
        { cmd: "patch-analysis", analysisId: "A", input: chunkWav, startSample: chunk.firstFrame },
        120_000,
      )
      expect(patched.ok).toBe(true)
      expect(patched.sampleCount).toBe(chunk.frameCount)

      const tile = async (aId: string, aFrom: number, aTo: number): Promise<string> => {
        const response = await manager.send(
          { cmd: "get-tile", analysisId: aId, timeStartSec: aFrom, timeEndSec: aTo, zoom: 0, viewBinCount: 128 },
          120_000,
        )
        expect(response.ok).toBe(true)
        return String(response.binsB64)
      }

      const patchStart = chunk.firstFrame / 44100
      const patchEnd = (chunk.firstFrame + chunk.frameCount) / 44100
      const windows: readonly (readonly [string, number, number])[] = [
        ["inside", patchStart + 1, patchEnd - 1],
        ["straddles the start seam", patchStart - 2, patchStart + 2],
        ["straddles the end seam", patchEnd - 2, patchEnd + 2],
        ["outside, before", 1, Math.max(2, patchStart - 3)],
        ["outside, after", patchEnd + 3, 47],
      ]

      let editVisibleIn = 0
      for (const [label, from, to] of windows) {
        const [a, b, c] = [await tile("A", from, to), await tile("B", from, to), await tile("C", from, to)]
        // The patched analysis must be indistinguishable from a full re-render, everywhere.
        expect(`${label}: ${a === b}`).toBe(`${label}: true`)
        if (b !== c) editVisibleIn += 1
      }
      // Without this the whole comparison could pass on an edit that changed nothing audible — which
      // is exactly what happened on the first attempt (the edited voice turned out to be muted).
      expect(editVisibleIn).toBeGreaterThan(0)
    } finally {
      await manager.shutdown()
    }
  }, 180_000)
})
