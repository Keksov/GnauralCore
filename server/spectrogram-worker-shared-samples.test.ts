// file-switch-render SWR3.1 (F-0107, QA-I84): the worker decodes a file ONCE for all its analyses, and
// a patch (IR8.1) never rewrites the samples of an analysis it was not sent to.
//
// Measured on the owner's screen (2026-10-27): a 73-minute schedule with four spectrogram graphs — four
// analyses, four decodes of 778 MB each; the session's 3 GB budget held three and evicted the fourth's
// neighbour, whose next tile came back «no active analysis». The samples do not depend on the analysis
// params, so the worker now keeps one refcounted copy per (content, channel) — `samplesKey` in the
// answer, `decodedBytes` for what all copies cost.
//
// Sharing is only safe with copy-on-write: a patch writes the NEW version's copy (SWR-D13). Without it
// the patch of one graph would silently change another graph's audio — a wrong picture no error reports.
// The window-override sibling (SF17.4) is the third case: built after a patch, it used to decode the
// input file again — the version from BEFORE the edit.
//
// Real SpectrumCore worker, synthetic WAVs (no Gnaural.exe); absent worker: red, unless
// SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"

const canRun = spectrogramWorkerLocksEnabled("spectrogram-worker-shared-samples.test.ts")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

const RATE = 44100
const SECONDS = 20
const PATCH_START_SEC = 8
const PATCH_SEC = 2
const ONE_COPY_BYTES = SECONDS * RATE * 4

/** A 16-bit PCM WAV, one channel per argument (each sample in [-1, 1], all channels one length). */
const wavBytes = (...aChannels: Float64Array[]): Uint8Array => {
  const channels = aChannels.length
  const frames = aChannels[0]!.length
  const data = frames * channels * 2
  const out = new DataView(new ArrayBuffer(44 + data))
  const text = (aAt: number, aValue: string): void => {
    for (let k = 0; k < aValue.length; k += 1) out.setUint8(aAt + k, aValue.charCodeAt(k))
  }
  text(0, "RIFF")
  out.setUint32(4, 36 + data, true)
  text(8, "WAVE")
  text(12, "fmt ")
  out.setUint32(16, 16, true)
  out.setUint16(20, 1, true)
  out.setUint16(22, channels, true)
  out.setUint32(24, RATE, true)
  out.setUint32(28, RATE * 2 * channels, true)
  out.setUint16(32, 2 * channels, true)
  out.setUint16(34, 16, true)
  text(36, "data")
  out.setUint32(40, data, true)
  for (let k = 0; k < frames; k += 1)
    for (let c = 0; c < channels; c += 1)
      out.setInt16(44 + (k * channels + c) * 2, Math.round(aChannels[c]![k]! * 32767), true)
  return new Uint8Array(out.buffer)
}

const tone = (aSeconds: number, aHz: number, aAmplitude: number): Float64Array =>
  Float64Array.from({ length: aSeconds * RATE }, (_, k) => aAmplitude * Math.sin((2 * Math.PI * aHz * k) / RATE))

describe.skipIf(!canRun)("analyses of one content share one decode; a patch copies on write (F-0107)", () => {
  test("one copy for two graphs; a patch moves only its own analysis; the second patch rejoins it; a sibling sees the patched audio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swr31-shared-"))
    dirs.push(dir)
    const before = tone(SECONDS, 440, 0.3)
    const chunk = tone(PATCH_SEC, 1000, 0.5)
    const after = Float64Array.from(before)
    after.set(chunk, PATCH_START_SEC * RATE)
    const beforeWav = join(dir, "before.wav")
    const chunkWav = join(dir, "chunk.wav")
    const afterWav = join(dir, "after.wav")
    await writeFile(beforeWav, wavBytes(before))
    await writeFile(chunkWav, wavBytes(chunk))
    await writeFile(afterWav, wavBytes(after))

    const manager = new SpectrogramWorkerManager()
    const send = async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      const response = await manager.send(aCommand, 120_000)
      expect(`${String(aCommand.cmd)}: ${String(response.ok)} ${String(response.error ?? "")}`).toBe(`${String(aCommand.cmd)}: true `)
      return response
    }
    const open = (aId: string, aInput: string, aWindow: number, aHash: string): Promise<WorkerResponse> =>
      send({ cmd: "open-analysis", analysisId: aId, input: aInput, window: aWindow, hop: 512, tileContentHash: aHash })
    const patch = (aId: string): Promise<WorkerResponse> =>
      send({ cmd: "patch-analysis", analysisId: aId, input: chunkWav, startSample: PATCH_START_SEC * RATE, tileContentHash: "v2" })
    /** The level at the patched stretch's tone — rises only where the 1000 Hz chunk is in the samples. */
    const level = async (aId: string): Promise<number> =>
      Number((await send({ cmd: "point-query", analysisId: aId, timeSec: PATCH_START_SEC + 1, frequencyHz: 1000 })).db)
    const tile = async (aId: string, aWindowOverride: number): Promise<string> =>
      String(
        (
          await send({
            cmd: "get-tile",
            analysisId: aId,
            timeStartSec: PATCH_START_SEC - 1,
            timeEndSec: PATCH_START_SEC + PATCH_SEC + 1,
            zoom: 0,
            viewBinCount: 128,
            ...(aWindowOverride > 0 ? { windowOverride: aWindowOverride } : {}),
          })
        ).binsB64,
      )

    try {
      // Two graphs of one content (the server hands the same tileContentHash to both).
      const a = await open("A", beforeWav, 4096, "v1")
      const b = await open("B", beforeWav, 8192, "v1")
      expect(a.samplesKey).toBe("c:v1#0")
      expect(b.samplesKey).toBe("c:v1#0")
      expect(b.decodedBytes).toBe(ONE_COPY_BYTES) // one decode, not two

      const quietB = await level("B")
      const quietA = await level("A")

      // The patch of A writes the new version's copy; B keeps the old samples.
      const patchedA = await patch("A")
      expect(patchedA.samplesKey).toBe("p:v2#0")
      expect(patchedA.decodedBytes).toBe(2 * ONE_COPY_BYTES)
      expect(await level("A")).toBeGreaterThan(quietA + 20) // control: the chunk IS in A's samples now
      expect(await level("B")).toBe(quietB)

      // The same patch for B joins A's copy; the old version's copy is gone.
      const patchedB = await patch("B")
      expect(patchedB.samplesKey).toBe("p:v2#0")
      expect(patchedB.decodedBytes).toBe(ONE_COPY_BYTES)
      // B now reads exactly the edited audio: the same as a fresh analysis of the edited file, same window.
      await open("TRUTH-B", afterWav, 8192, "v3")
      expect(await level("B")).toBe(await level("TRUTH-B"))

      // A sibling built only now (window override) analyses A's PATCHED samples — the same tile as a
      // fresh analysis of the edited file with that window.
      await open("TRUTH", afterWav, 2048, "v3")
      expect(await tile("A", 2048)).toBe(await tile("TRUTH", 0))
      expect(await tile("A", 2048)).not.toBe(await tile("A", 0)) // control: the override is a different picture
    } finally {
      await manager.shutdown()
    }
  }, 180_000)

  // spectrum-reconfigure-edit SRE1.1 (F-0108, QA-I85, SRE-D3): a change of the analysis params reopens
  // the graph. The reopen used to decode the file of the FIRST open — the audio from before the edit,
  // while the edit lived only in the patched copy. `samplesKey` joins that copy as it is now. `input`
  // below is deliberately the pre-edit file: any decode of it would show the old picture.
  test("open-analysis by samplesKey reads the patched copy, not the input file; an unknown key is an error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sre11-reopen-"))
    dirs.push(dir)
    const before = tone(SECONDS, 440, 0.3)
    const chunk = tone(PATCH_SEC, 1000, 0.5)
    const after = Float64Array.from(before)
    after.set(chunk, PATCH_START_SEC * RATE)
    const beforeWav = join(dir, "before.wav")
    const chunkWav = join(dir, "chunk.wav")
    const afterWav = join(dir, "after.wav")
    await writeFile(beforeWav, wavBytes(before))
    await writeFile(chunkWav, wavBytes(chunk))
    await writeFile(afterWav, wavBytes(after))

    const manager = new SpectrogramWorkerManager()
    const send = async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      const response = await manager.send(aCommand, 120_000)
      expect(`${String(aCommand.cmd)}: ${String(response.ok)} ${String(response.error ?? "")}`).toBe(`${String(aCommand.cmd)}: true `)
      return response
    }
    const tile = async (aId: string): Promise<string> =>
      String(
        (
          await send({
            cmd: "get-tile",
            analysisId: aId,
            timeStartSec: PATCH_START_SEC - 1,
            timeEndSec: PATCH_START_SEC + PATCH_SEC + 1,
            zoom: 0,
            viewBinCount: 128,
          })
        ).binsB64,
      )

    try {
      await send({ cmd: "open-analysis", analysisId: "A", input: beforeWav, window: 4096, hop: 512, tileContentHash: "v1" })
      const patched = await send({
        cmd: "patch-analysis",
        analysisId: "A",
        input: chunkWav,
        startSample: PATCH_START_SEC * RATE,
        tileContentHash: "v2",
      })
      expect(patched.samplesKey).toBe("p:v2#0")
      expect(patched.decodedBytes).toBe(ONE_COPY_BYTES) // the sole holder patched in place

      // The reopen with a new window, as the host does it: the new analysis first, on the old one's copy.
      const reopened = await send({
        cmd: "open-analysis",
        analysisId: "R",
        input: beforeWav,
        window: 2048,
        hop: 512,
        tileContentHash: "v2",
        samplesKey: patched.samplesKey,
      })
      expect(reopened.samplesKey).toBe("p:v2#0")
      expect(reopened.decodedBytes).toBe(ONE_COPY_BYTES) // joined, decoded nothing
      await send({ cmd: "close-analysis", analysisId: "A" })
      const reopenedTile = await tile("R") // the copy outlives its first holder

      await send({ cmd: "open-analysis", analysisId: "TRUTH", input: afterWav, window: 2048, hop: 512, tileContentHash: "v3" })
      await send({ cmd: "open-analysis", analysisId: "OLD", input: beforeWav, window: 2048, hop: 512, tileContentHash: "v1" })
      expect(await tile("TRUTH")).not.toBe(await tile("OLD")) // control: the edit is visible in this tile
      expect(reopenedTile).toBe(await tile("TRUTH"))

      // A copy the worker does not hold (a restarted worker): an error, and nothing decoded.
      const held = Number((await send({ cmd: "open-analysis", analysisId: "Q", input: beforeWav, window: 2048, hop: 512, samplesKey: "p:v2#0" })).decodedBytes)
      const unknown = await manager.send(
        { cmd: "open-analysis", analysisId: "U", input: beforeWav, window: 2048, hop: 512, tileContentHash: "v9", samplesKey: "p:v9#0" },
        120_000,
      )
      expect(unknown.ok).toBe(false)
      expect(String(unknown.error)).toContain("unknown samplesKey p:v9#0")
      const again = await send({ cmd: "open-analysis", analysisId: "Q2", input: beforeWav, window: 2048, hop: 512, samplesKey: "p:v2#0" })
      expect(Number(again.decodedBytes)).toBe(held)
    } finally {
      await manager.shutdown()
    }
  }, 180_000)

  // wav-memory-map WMM1.1 (F-0138, QA-I115, WMM-D1/WMM-D7): a WAV the host owns (`mapInput`) is read
  // through a memory map. T-05 measured the old way: every solo set's graph held its own private copy of
  // the 254 MB channel, and the worker grew by one copy per set. Mapped, `decodedBytes` (private memory)
  // does not grow at all, `mappedBytes` counts the file once for both channels, and the picture is the
  // one the decoded copy gives — before and after a patch.
  // Only Windows: elsewhere the worker maps no files (LMX-D26).
  test.if(process.platform === "win32")("mapInput: both channels on one mapping, decodedBytes 0, mappedBytes once; tiles equal the decoded copy, patched too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wmm11-map-"))
    dirs.push(dir)
    const left = tone(SECONDS, 440, 0.3)
    const right = tone(SECONDS, 660, 0.25)
    const chunkL = tone(PATCH_SEC, 1000, 0.5)
    const chunkR = tone(PATCH_SEC, 1500, 0.4)
    const stereoWav = join(dir, "stereo.wav")
    const chunkWav = join(dir, "chunk.wav")
    await writeFile(stereoWav, wavBytes(left, right))
    await writeFile(chunkWav, wavBytes(chunkL, chunkR))
    const fileDataBytes = SECONDS * RATE * 2 * 2

    const manager = new SpectrogramWorkerManager()
    const send = async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      const response = await manager.send(aCommand, 120_000)
      expect(`${String(aCommand.cmd)}: ${String(response.ok)} ${String(response.error ?? "")}`).toBe(`${String(aCommand.cmd)}: true `)
      return response
    }
    const open = (aId: string, aChannel: number, aHash: string, aMap: boolean): Promise<WorkerResponse> =>
      send({ cmd: "open-analysis", analysisId: aId, input: stereoWav, window: 4096, hop: 512, channel: aChannel, tileContentHash: aHash, mapInput: aMap })
    const patch = (aId: string, aHash: string): Promise<WorkerResponse> =>
      send({ cmd: "patch-analysis", analysisId: aId, input: chunkWav, startSample: PATCH_START_SEC * RATE, tileContentHash: aHash })
    const tile = async (aId: string): Promise<string> =>
      String(
        (
          await send({
            cmd: "get-tile",
            analysisId: aId,
            timeStartSec: PATCH_START_SEC - 1,
            timeEndSec: PATCH_START_SEC + PATCH_SEC + 1,
            zoom: 0,
            viewBinCount: 128,
          })
        ).binsB64,
      )

    try {
      const l = await open("L", 0, "m1", true)
      expect(l.mapped).toBe(true)
      expect(l.decodedBytes).toBe(0)
      expect(l.mappedBytes).toBe(fileDataBytes)
      const r = await open("R", 1, "m1", true)
      expect(r.mapped).toBe(true)
      expect(r.decodedBytes).toBe(0)
      expect(r.mappedBytes).toBe(fileDataBytes) // the second channel maps the same file: counted once
      // The old way, for comparison (no mapInput: a user's file).
      const cl = await open("CL", 0, "c1", false)
      expect(cl.mapped).toBe(false)
      expect(cl.decodedBytes).toBe(ONE_COPY_BYTES)
      expect(cl.mappedBytes).toBe(fileDataBytes)
      const cr = await open("CR", 1, "c1", false)
      expect(await tile("L")).toBe(await tile("CL"))
      expect(await tile("R")).toBe(await tile("CR"))
      expect(await tile("L")).not.toBe(await tile("R")) // control: the two channels differ

      // A patch of the mapped L equals the patch of the copy; R keeps reading the mapped original.
      const before = await tile("R")
      const lBefore = await tile("L")
      const pl = await patch("L", "m2")
      expect(pl.samplesKey).toBe("p:m2#0")
      // WMM1.2 (WMM-D3): the patched L is an overlay on the same mapping — private memory grows by the
      // patched stretch (PATCH_SEC of one channel), not by the channel; CL and CR are the old-path copies.
      expect(pl.mapped).toBe(true)
      expect(pl.decodedBytes).toBe(2 * ONE_COPY_BYTES + PATCH_SEC * RATE * 4)
      expect(pl.mappedBytes).toBe(fileDataBytes) // one file, held by R and by L's overlay
      await patch("CL", "c2")
      expect(await tile("L")).toBe(await tile("CL"))
      expect(await tile("L")).not.toBe(lBefore) // control: the chunk is in L's picture now
      expect(await tile("R")).toBe(before)

      await send({ cmd: "close-analysis", analysisId: "R" })
      const y = await open("Y", 0, "y1", false)
      expect(y.mappedBytes).toBe(fileDataBytes) // L's overlay still reads the mapping
      await send({ cmd: "close-analysis", analysisId: "L" })
      const z = await open("Z", 0, "z1", false)
      expect(z.mappedBytes).toBe(0) // the last holder closed: nothing mapped
    } finally {
      await manager.shutdown()
    }
  }, 180_000)
})
