// spectrumcore-audit-fixes (F-0163…F-0166): the four worker defects of the 2026-12-24 audit, against the real worker.
//
//   * F-0163 (QA-I09): the pitch values were computed for the whole file on open and a patch never reached them.
//   * F-0164 (QA-I65): a path was read in the machine's ANSI code page — WAV, FLAC and OGG with a Cyrillic name did not open.
//   * F-0165 (QA-I124): reassignment corrected the frequency for three windows out of the 24 the panel offers.
//   * F-0166 (QA-I125): a WAV the worker refused stayed open until the worker exited.
//   * SCA2.1: opening, closing or patching one analysis dropped the cached tiles of all of them.
//
// Real SpectrumCore worker, synthetic WAVs (no Gnaural.exe); absent worker: red, unless
// SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { SPECTROGRAM_WIN_FUNCS } from "../ui/composables/spectrogram-settings"
import { requireTrackedFixture } from "./gnaural-exe-locks"
import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"

const canRun = spectrogramWorkerLocksEnabled("spectrogram-worker-audit.test.ts")

const RATE = 44100
const fixture = (aName: string): string =>
  requireTrackedFixture(resolve(import.meta.dir, "../../SpectrumCore/tests/fixtures", aName))

/** A mono 16-bit PCM WAV of aSamples (-1..1). */
const wavBytes = (aSamples: Float64Array): Buffer => {
  const bytes = Buffer.alloc(44 + aSamples.length * 2)
  bytes.write("RIFF", 0, "latin1")
  bytes.writeUInt32LE(36 + aSamples.length * 2, 4)
  bytes.write("WAVEfmt ", 8, "latin1")
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(RATE, 24)
  bytes.writeUInt32LE(RATE * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write("data", 36, "latin1")
  bytes.writeUInt32LE(aSamples.length * 2, 40)
  aSamples.forEach((aValue, aIndex) => bytes.writeInt16LE(Math.round(aValue * 32767), 44 + aIndex * 2))
  return bytes
}

const tone = (aSeconds: number, aHz: number, aAmplitude = 0.5): Float64Array =>
  Float64Array.from({ length: Math.round(aSeconds * RATE) }, (_, k) => aAmplitude * Math.sin((2 * Math.PI * aHz * k) / RATE))

/** aBase with aPatch written over it from sample aAt. */
const spliced = (aBase: Float64Array, aAt: number, aPatch: Float64Array): Float64Array => {
  const out = aBase.slice()
  out.set(aPatch, aAt)
  return out
}

let dir = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "sca-"))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

interface Worker {
  /** The reply as it is, refusals included. */
  raw(aCommand: Record<string, unknown>): Promise<WorkerResponse>
  /** The reply of a command that must succeed. */
  send(aCommand: Record<string, unknown>): Promise<WorkerResponse>
  tile(aId: string, aFromSec: number, aToSec: number, aMore?: Record<string, unknown>): Promise<string>
}

/** One worker process for the body of a test. */
const withWorker = async (aBody: (aWorker: Worker) => Promise<void>): Promise<void> => {
  const manager = new SpectrogramWorkerManager()
  const raw = (aCommand: Record<string, unknown>): Promise<WorkerResponse> => manager.send(aCommand, 120_000)
  const send = async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
    const response = await raw(aCommand)
    expect(`${String(aCommand.cmd)}: ${String(response.ok)} ${String(response.error ?? "")}`).toBe(`${String(aCommand.cmd)}: true `)
    return response
  }
  try {
    await aBody({
      raw,
      send,
      tile: async (aId, aFromSec, aToSec, aMore = {}) =>
        String((await send({
          cmd: "get-tile", analysisId: aId, timeStartSec: aFromSec, timeEndSec: aToSec, zoom: 0, viewBinCount: 256, ...aMore,
        })).binsB64),
    })
  } finally {
    await manager.shutdown()
  }
}

describe.skipIf(!canRun)("F-0163: a patch reaches the pitch graph", () => {
  test("the pitch tile after a patch is the tile of the patched file opened afresh, for another window too", async () => {
    const base = tone(6, 300)
    const patch = tone(2, 700)
    const basePath = join(dir, "pitch-base.wav")
    const patchPath = join(dir, "pitch-patch.wav")
    const fullPath = join(dir, "pitch-full.wav")
    await writeFile(basePath, wavBytes(base))
    await writeFile(patchPath, wavBytes(patch))
    await writeFile(fullPath, wavBytes(spliced(base, 2 * RATE, patch)))
    await withWorker(async (w) => {
      const params = { data: "pitch", window: 2048, hop: 512 }
      const sibling = { windowOverride: 512 }
      // The seams (2 s and 4 s) and the inside of the patch; zoom 3 is the overview's path.
      const views: Array<[string, number, number, Record<string, unknown>]> = [
        ["inside", 2.5, 3.5, {}],
        ["seams", 1.5, 4.5, {}],
        ["zoom 3", 0, 6, { zoom: 3 }],
        ["another window", 2.5, 3.5, sibling],
      ]
      await w.send({ cmd: "open-analysis", analysisId: "a", input: basePath, tileContentHash: "v1", ...params })
      const before = new Map<string, string>()
      for (const [name, from, to, more] of views) before.set(name, await w.tile("a", from, to, more))
      const untouched = await w.tile("a", 0, 1)
      const patched = await w.send({ cmd: "patch-analysis", analysisId: "a", input: patchPath, startSample: 2 * RATE, tileContentHash: "v2" })
      expect(patched.analysesPatched).toBe(2)
      await w.send({ cmd: "open-analysis", analysisId: "fresh", input: fullPath, tileContentHash: "full", ...params })
      for (const [name, from, to, more] of views) {
        const after = await w.tile("a", from, to, more)
        expect({ name, changed: after !== before.get(name) }).toEqual({ name, changed: true })
        expect({ name, asFresh: after === (await w.tile("fresh", from, to, more)) }).toEqual({ name, asFresh: true })
      }
      expect(await w.tile("a", 0, 1)).toBe(untouched) // away from the patch nothing moves
    })
  }, 60_000)
})

describe.skipIf(!canRun)("F-0164: paths outside the system code page", () => {
  // «спектр» is in code page 1251, «音楽» and «☀» are in none of the single-byte ones.
  const FOLDER = "спектр 音楽"
  const NAME = "звук ☀"

  test.each(["wav", "flac", "ogg", "mp3", "opus"])("%s: a file in such a folder and under such a name opens as its Latin copy does", async (ext) => {
    const source = fixture(`sine440_1s_mono_44k.${ext}`)
    await mkdir(join(dir, FOLDER), { recursive: true })
    const path = join(dir, FOLDER, `${NAME}.${ext}`)
    await copyFile(source, path)
    await withWorker(async (w) => {
      const latin = await w.send({ cmd: "open-analysis", analysisId: "latin", input: source })
      const opened = await w.send({ cmd: "open-analysis", analysisId: "own", input: path })
      expect(opened.frameCount).toBe(latin.frameCount)
      expect(await w.tile("own", 0, 1)).toBe(await w.tile("latin", 0, 1))
    })
  }, 60_000)

  test("a mapped WAV, a patch file, an exported matrix and the tile cache folder keep their names", async () => {
    const root = join(dir, `${FOLDER} 2`)
    await mkdir(root, { recursive: true })
    const base = tone(3, 300)
    const patch = tone(1, 700)
    const basePath = join(root, `${NAME} base.wav`)
    const patchPath = join(root, `${NAME} patch.wav`)
    const fullPath = join(dir, "names-full.wav")
    await writeFile(basePath, wavBytes(base))
    await writeFile(patchPath, wavBytes(patch))
    await writeFile(fullPath, wavBytes(spliced(base, RATE, patch)))
    const cacheName = "кэш 音楽"
    await withWorker(async (w) => {
      const opened = await w.send({
        cmd: "open-analysis", analysisId: "a", input: basePath, mapInput: true, tileContentHash: "v1", tileCacheDir: join(root, cacheName),
      })
      expect(opened.mapped).toBe(process.platform === "win32") // elsewhere the worker reads a private copy (linux-macos LMX5.6)
      const overview = { cmd: "get-tile", analysisId: "a", timeStartSec: 0, timeEndSec: 3, zoom: 3, viewBinCount: 64 }
      expect((await w.send(overview)).diskTileCacheHit).toBe(false)
      expect((await w.send(overview)).diskTileCacheHit).toBe(true)
      await w.send({ cmd: "export-matrix", analysisId: "a", out: join(root, "матрица ☀") })
      expect((await readdir(root)).sort()).toEqual(
        [cacheName, "матрица ☀.bin", "матрица ☀.json", `${NAME} base.wav`, `${NAME} patch.wav`].sort(),
      )
      expect((await readdir(join(root, cacheName))).map((aName) => aName.replace(/^[0-9a-f]+/, ""))).toEqual([".tileblob"])
      await w.send({ cmd: "patch-analysis", analysisId: "a", input: patchPath, startSample: RATE, tileContentHash: "v2" })
      await w.send({ cmd: "open-analysis", analysisId: "fresh", input: fullPath })
      expect(await w.tile("a", 0, 3)).toBe(await w.tile("fresh", 0, 3))
    })
  }, 60_000)

  test("a refusal names the path as it came", async () => {
    await mkdir(join(dir, FOLDER), { recursive: true })
    const broken = join(dir, FOLDER, `${NAME} broken.flac`)
    await writeFile(broken, "fLaC and nothing else")
    const absent = join(dir, FOLDER, `${NAME} absent.wav`)
    await withWorker(async (w) => {
      const refused = await w.raw({ cmd: "open-analysis", analysisId: "b", input: broken })
      expect(refused).toMatchObject({ ok: false, error: `audio: libsndfile could not open ${broken}` })
      await w.send({ cmd: "open-analysis", analysisId: "a", input: fixture("sine440_1s_mono_44k.wav") })
      const patch = await w.raw({ cmd: "patch-analysis", analysisId: "a", input: absent, startSample: 0 })
      expect(patch).toMatchObject({ ok: false, error: `patch-analysis: input not found: ${absent}` })
    })
  }, 60_000)
})

describe.skipIf(!canRun)("F-0165: reassignment gathers a tone into one bin with every window", () => {
  /** Median over the frames of a tile of the share of a frame's energy in its strongest bin. */
  const mainBinShare = (aBinsB64: string, aBins: number): number => {
    const raw = Buffer.from(aBinsB64, "base64")
    const values = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length))
    const shares: number[] = []
    for (let at = 0; at < values.length; at += aBins) {
      const energy = Array.from(values.subarray(at, at + aBins), (aValue) => aValue * aValue)
      shares.push(Math.max(...energy) / energy.reduce((aSum, aValue) => aSum + aValue, 0))
    }
    return shares.sort((a, b) => a - b)[shares.length >> 1] ?? 0
  }

  test("a tone between two bins, every window the panel offers", async () => {
    const path = join(dir, "between-bins.wav")
    await writeFile(path, wavBytes(tone(1.5, (100.3 * RATE) / 2048)))
    // The edges of these two are steps: no derivative helps, they must only be no worse (SCA-D8).
    const stepEdges = ["rect", "dolph"]
    // The tables of these two are cut by a step: the mirror frequency of a real tone moves 2-3 % of the energy to the
    // neighbour bin (SCA-D12; the measurements are in SpectrumCoreWavMapTests.pas, TestReassignmentWindows).
    const cutTables = ["cauchy", "poisson"]
    expect(SPECTROGRAM_WIN_FUNCS).toEqual(expect.arrayContaining([...stepEdges, ...cutTables]))
    const failed: string[] = []
    await withWorker(async (w) => {
      for (const window of SPECTROGRAM_WIN_FUNCS) {
        const share = async (aData: string): Promise<number> => {
          const id = `${window}-${aData}`
          const opened = await w.send({ cmd: "open-analysis", analysisId: id, input: path, data: aData, window: 2048, hop: 512, win_func: window })
          expect({ window, used: opened.windowFunc }).toEqual({ window, used: window })
          const value = mainBinShare(await w.tile(id, 0.4, 1.1, { viewBinCount: 1025 }), 1025)
          await w.send({ cmd: "close-analysis", analysisId: id })
          return value
        }
        const plain = await share("magnitude")
        const reassigned = await share("reassign")
        const good = stepEdges.includes(window) ? reassigned >= plain - 0.001 : reassigned >= (cutTables.includes(window) ? 0.95 : 0.99)
        if (!good) failed.push(`${window}: ${(100 * plain).toFixed(1)} % -> ${(100 * reassigned).toFixed(1)} %`)
      }
    })
    expect(failed).toEqual([])
  }, 60_000)
})

describe.skipIf(!canRun)("F-0166: a refused WAV is let go at once", () => {
  /** Renamed there and back; the error code when the file is held. */
  const held = async (aPath: string): Promise<string> => {
    try {
      await rename(aPath, `${aPath}.moved`)
      await rename(`${aPath}.moved`, aPath)
      return ""
    } catch (aError) {
      return String((aError as NodeJS.ErrnoException).code)
    }
  }

  // With `mapInput` the header is read once more, by the mapping (WavMapAcquire).
  test.each([false, true])("every reason of a refusal, mapInput %p: the file can be renamed while the worker lives", async (mapInput) => {
    const good = wavBytes(tone(1, 440))
    const deep = Buffer.from(good)
    deep.writeUInt16LE(24, 34)
    const cases: Array<[string, Buffer, number, string]> = [
      ["24-bit", deep, 0, "WavReader: PCM 24-bit not supported (only 16-bit)"],
      ["no such channel", good, 5, "channel 5 out of range (file has 1)"],
      ["a cut header", good.subarray(0, 20), 0, "WavReader: unexpected end of file"],
      ["no data chunk", good.subarray(0, 36), 0, "WavReader: could not locate data chunk"],
      ["an empty file", good.subarray(0, 0), 0, "WavReader: unexpected end of file"],
    ]
    await withWorker(async (w) => {
      for (const [name, bytes, channel, reason] of cases) {
        const path = join(dir, `refused ${name} ${String(mapInput)}.wav`)
        await writeFile(path, bytes)
        const refused = await w.raw({ cmd: "open-analysis", analysisId: name, input: path, channel, mapInput })
        expect({ name, ok: refused.ok, reason: String(refused.error).includes(reason), error: refused.error })
          .toEqual({ name, ok: false, reason: true, error: refused.error })
        expect({ name, held: await held(path) }).toEqual({ name, held: "" })
      }
      expect((await w.send({ cmd: "ping" })).ok).toBe(true) // the same worker, still alive
    })
  }, 60_000)

  test("the preview of an edit reads the file itself: a file without data is refused by its reason and let go", async () => {
    const path = join(dir, "preview.wav")
    const good = wavBytes(tone(1, 440))
    await writeFile(path, good)
    await withWorker(async (w) => {
      await w.send({ cmd: "open-analysis", analysisId: "p", input: path })
      await w.send({ cmd: "mdct-edit-preview", analysisId: "p", frameIndex: 4 })
      expect(await held(path)).toBe("")
      await writeFile(path, (await readFile(path)).subarray(0, 36))
      const refused = await w.raw({ cmd: "mdct-edit-preview", analysisId: "p", frameIndex: 4 })
      expect(refused).toMatchObject({ ok: false, error: "WavReader: could not locate data chunk" })
      expect(await held(path)).toBe("")
    })
  }, 60_000)
})

describe.skipIf(!canRun)("SCA-D10: the tile cache forgets only what has changed", () => {
  interface Tile { readonly bins: string; readonly hit: boolean; readonly bytes: number }

  const WINDOW_OF_ANOTHER = { windowOverride: 512 }
  const tileOf = async (aWorker: Worker, aId: string, aMore: Record<string, unknown> = {}): Promise<Tile> => {
    const reply = await aWorker.send({ cmd: "get-tile", analysisId: aId, timeStartSec: 0.5, timeEndSec: 2.5, zoom: 0, viewBinCount: 64, ...aMore })
    return { bins: String(reply.binsB64), hit: reply.tileCacheHit === true, bytes: Number(reply.tileCacheBytes) }
  }
  const wavFile = async (aName: string, aSamples: Float64Array): Promise<string> => {
    const path = join(dir, `cache ${aName}.wav`)
    await writeFile(path, wavBytes(aSamples))
    return path
  }
  const open = (aWorker: Worker, aId: string, aInput: string): Promise<WorkerResponse> =>
    aWorker.send({ cmd: "open-analysis", analysisId: aId, input: aInput, window: 2048, hop: 512 })

  test("A's tiles outlive the opening, the patching and the closing of B; a patch of A retires A's own", async () => {
    const base = tone(3, 300)
    const patch = tone(1, 700)
    const a = await wavFile("a", base)
    const b = await wavFile("b", tone(3, 500))
    const patchPath = await wavFile("patch", patch)
    const full = await wavFile("full", spliced(base, RATE, patch))
    await withWorker(async (w) => {
      await open(w, "a", a)
      const own = await tileOf(w, "a")
      const sibling = await tileOf(w, "a", WINDOW_OF_ANOTHER)
      expect([own.hit, sibling.hit]).toEqual([false, false])
      const kept = async (aWhen: string): Promise<void> => {
        const [again, siblingAgain] = [await tileOf(w, "a"), await tileOf(w, "a", WINDOW_OF_ANOTHER)]
        expect({ aWhen, hits: [again.hit, siblingAgain.hit], same: [again.bins === own.bins, siblingAgain.bins === sibling.bins] })
          .toEqual({ aWhen, hits: [true, true], same: [true, true] })
      }
      await open(w, "b", b)
      await kept("B opened")
      const other = await tileOf(w, "b")
      expect(other.hit).toBe(false)
      expect(other.bins).not.toBe(own.bins)
      await w.send({ cmd: "patch-analysis", analysisId: "b", input: patchPath, startSample: RATE, tileContentHash: "b2" })
      await kept("B patched")
      await w.send({ cmd: "close-analysis", analysisId: "b" })
      await kept("B closed")

      await open(w, "c", b)
      const third = await tileOf(w, "c")
      await w.send({ cmd: "patch-analysis", analysisId: "a", input: patchPath, startSample: RATE, tileContentHash: "a2" })
      const after = await tileOf(w, "a")
      const siblingAfter = await tileOf(w, "a", WINDOW_OF_ANOTHER)
      expect([after.hit, siblingAfter.hit]).toEqual([false, false])
      await open(w, "fresh", full)
      expect(after.bins).toBe((await tileOf(w, "fresh")).bins)
      expect(siblingAfter.bins).toBe((await tileOf(w, "fresh", WINDOW_OF_ANOTHER)).bins)
      expect(await tileOf(w, "c")).toMatchObject({ hit: true, bins: third.bins })
    })
  }, 60_000)

  test("an analysis opened after going back to an older one gets tiles of its own, and so does an id opened again", async () => {
    const files = [await wavFile("t1", tone(3, 300)), await wavFile("t2", tone(3, 500)), await wavFile("t3", tone(3, 900))]
    await withWorker(async (w) => {
      const [first = "", second = "", third = ""] = files
      await open(w, "1", first)
      await open(w, "2", second)
      const two = await tileOf(w, "2")
      const one = await tileOf(w, "1") // back to the older one, then a new analysis
      await open(w, "3", third)
      const three = await tileOf(w, "3")
      expect(three.hit).toBe(false)
      expect(new Set([one.bins, two.bins, three.bins]).size).toBe(3)

      // The same id over another file: without a close, and after one. Its sibling is of the new file too.
      const siblingOfThree = await tileOf(w, "3", WINDOW_OF_ANOTHER)
      await tileOf(w, "1", WINDOW_OF_ANOTHER)
      await open(w, "1", third)
      expect(await tileOf(w, "1")).toMatchObject({ hit: false, bins: three.bins })
      expect(await tileOf(w, "1", WINDOW_OF_ANOTHER)).toMatchObject({ hit: false, bins: siblingOfThree.bins })
      await w.send({ cmd: "close-analysis", analysisId: "1" })
      await open(w, "1", second)
      expect(await tileOf(w, "1")).toMatchObject({ hit: false, bins: two.bins })
    })
  }, 60_000)

  test("200 openings and closings stay within the budget", async () => {
    const path = await wavFile("budget", tone(3, 300))
    const budget = 256 * 1024
    await withWorker(async (w) => {
      await w.send({ cmd: "open-analysis", analysisId: "keep", input: path, window: 2048, hop: 512, tileCacheBudgetBytes: budget })
      let peak = 0
      for (let k = 0; k < 200; k += 1) {
        await open(w, "x", path)
        const tile = await tileOf(w, "x")
        expect(tile.hit).toBe(false)
        peak = Math.max(peak, tile.bytes)
        await w.send({ cmd: "close-analysis", analysisId: "x" })
      }
      expect(peak).toBeLessThanOrEqual(budget)
      expect(peak).toBeGreaterThan(budget / 2) // the budget was reached: the tiles of the closed ones were evicted, not absent
    })
  }, 60_000)
})
