// spectrumcore-audit-fixes (F-0163…F-0166): the four worker defects of the 2026-12-24 audit, against the real worker.
//
//   * F-0163 (QA-I09): the pitch values were computed for the whole file on open and a patch never reached them.
//
// Real SpectrumCore worker, synthetic WAVs (no Gnaural.exe); absent worker: red, unless
// SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"

const canRun = spectrogramWorkerLocksEnabled("spectrogram-worker-audit.test.ts")

const RATE = 44100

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
