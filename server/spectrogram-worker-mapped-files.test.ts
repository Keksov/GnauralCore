// wav-memory-map WMM2.1 (F-0138, QA-I115; WMM-D6): the server's own WAV files while the worker holds them mapped.
//
// Since WMM1.1 the worker reads a WAV the program owns (the render cache, a temp render) through a memory map
// instead of a private copy of the channel (`mapInput`). A mapped file is not an ordinary open file on Windows:
// the probe of the plan measured that `rename` over it fails with EPERM while `unlink` passes. The server's cache
// code renames over and deletes such files; these locks hold what it relies on, against the real worker:
//   * the render cache: a second render of the same content (a racing writer finished first, the file is mapped)
//     renames over → EPERM → success; the cache keeps the mapped file, the analysis reads what it read before;
//   * `pruneDirectoryToBudget` deletes a mapped file: the analysis goes on reading (windows equal before and after,
//     a fresh window equals a copy's), and the worker lets the file go when the analysis is closed;
//   * `rm` of a temp project folder holding a mapped WAV, recursively, passes; the analysis goes on reading.
// Each open asserts `mapped: true` — without it these would pass by themselves on a copy.
//
// Real SpectrumCore worker, synthetic WAVs (no Gnaural.exe); absent worker: red, unless
// SPECTRUMCORE_WORKER_LOCKS=skip (GCY-D34).

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { pruneDirectoryToBudget } from "./audio-cache-manifest"
import { getAudioOutputCachePath } from "./audio-cache-key"
import { createAudioRenderer } from "./audio-render"
import { createRenderPass } from "./render-pass"
import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"

const canRun = spectrogramWorkerLocksEnabled("spectrogram-worker-mapped-files.test.ts")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

const RATE = 44100

/** A mono 16-bit PCM WAV: a tone of aHz for aSeconds. */
const toneWav = (aSeconds: number, aHz: number, aAmplitude: number): Uint8Array => {
  const frames = Math.round(aSeconds * RATE)
  const bytes = new Uint8Array(44 + frames * 2)
  const view = new DataView(bytes.buffer)
  const text = (aAt: number, aValue: string): void => {
    for (let k = 0; k < aValue.length; k += 1) view.setUint8(aAt + k, aValue.charCodeAt(k))
  }
  text(0, "RIFF")
  view.setUint32(4, 36 + frames * 2, true)
  text(8, "WAVE")
  text(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, frames * 2, true)
  const samples = new Int16Array(bytes.buffer, 44, frames)
  const step = (2 * Math.PI * aHz) / RATE
  for (let k = 0; k < frames; k += 1) samples[k] = Math.round(aAmplitude * 32767 * Math.sin(step * k))
  return bytes
}

interface Worker {
  readonly manager: SpectrogramWorkerManager
  send(aCommand: Record<string, unknown>): Promise<WorkerResponse>
  /** Open with `mapInput` (as the server does for its own WAV) or without (a private copy). */
  open(aId: string, aInput: string, aMap: boolean, aHash: string): Promise<WorkerResponse>
  /** A tile over [aFromSec, aToSec], as the bins the client would draw. */
  tile(aId: string, aFromSec: number, aToSec: number): Promise<string>
}

const worker = (): Worker => {
  const manager = new SpectrogramWorkerManager()
  const send = async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
    const response = await manager.send(aCommand, 120_000)
    expect(`${String(aCommand.cmd)}: ${String(response.ok)} ${String(response.error ?? "")}`).toBe(`${String(aCommand.cmd)}: true `)
    return response
  }
  return {
    manager,
    send,
    open: (aId, aInput, aMap, aHash) =>
      send({
        cmd: "open-analysis", analysisId: aId, input: aInput, window: 4096, hop: 1024, tileContentHash: aHash,
        ...(aMap ? { mapInput: true } : {}),
      }),
    tile: async (aId, aFromSec, aToSec) =>
      String((await send({ cmd: "get-tile", analysisId: aId, timeStartSec: aFromSec, timeEndSec: aToSec, zoom: 0, viewBinCount: 128 })).binsB64),
  }
}

// Only Windows: elsewhere the worker maps no files (LMX-D26).
describe.skipIf(!canRun || process.platform !== "win32")("the server's cache and cleanup over WAVs the worker maps (WMM-D6)", () => {
  test("render cache: a rename over the mapped cache file fails with EPERM and the render still succeeds; the analysis reads what it read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wmm21-cache-"))
    dirs.push(dir)
    const cacheDir = join(dir, "cache")
    const sourcePath = join(dir, "track.gnaural")
    await writeFile(sourcePath, "")
    const renderer = createAudioRenderer({
      gnauralExePath: "",
      gnauralCwd: dir,
      audioRenderCacheDir: cacheDir,
      audioConversionCacheDir: join(dir, "conv"),
      audioCacheManifest: { record: async () => undefined } as never,
      projectVoiceMuteMap: async () => new Map(),
      projectTempDir: async () => null,
      fallbackDurationSec: () => null,
      renderPass: createRenderPass({ setPriority: () => undefined, killTree: async () => undefined }),
    })
    // The cache file's name is a hash of the content, so in the app both writers write the same bytes. Here the
    // late one writes a DIFFERENT tone: which bytes the cache ends up with then tells whether the rename replaced it.
    const first = toneWav(20, 440, 0.4)
    const late = toneWav(20, 1500, 0.4)
    const w = worker()
    try {
      // Control, no mapping: the late writer's rename replaces the file — this is what the EPERM path prevents.
      const controlPath = await getAudioOutputCachePath(sourcePath, "wav", cacheDir, "control", "fp-control")
      const controlResult = await renderer.spectrogramWavCache({
        sourcePath, fingerprint: "fp-control", discriminator: "control",
        render: async (aOut) => {
          await mkdir(cacheDir, { recursive: true })
          await writeFile(controlPath, first) // the racing writer finished first
          await writeFile(aOut, late)
        },
      })
      expect(controlResult).toBe(controlPath)
      expect(Buffer.from(await readFile(controlPath)).equals(Buffer.from(late))).toBe(true)

      // The same race while the worker holds the first writer's file mapped.
      const cachePath = await getAudioOutputCachePath(sourcePath, "wav", cacheDir, "mapped", "fp-mapped")
      let tileBefore = ""
      const result = await renderer.spectrogramWavCache({
        sourcePath, fingerprint: "fp-mapped", discriminator: "mapped",
        render: async (aOut) => {
          await writeFile(cachePath, first)
          const opened = await w.open("A", cachePath, true, "v1")
          expect(opened.mapped).toBe(true)
          expect(opened.mappedBytes).toBe(first.length - 44)
          tileBefore = await w.tile("A", 2, 6)
          await writeFile(aOut, late)
          // The premise, measured here and not assumed: a rename over a mapped file is refused with EPERM.
          const probe = join(cacheDir, ".probe.wav")
          await writeFile(probe, late)
          let code = ""
          await rename(probe, cachePath).catch((aError: NodeJS.ErrnoException) => {
            code = String(aError.code)
          })
          expect(code).toBe("EPERM")
          await rm(probe, { force: true })
        },
      })
      expect(result).toBe(cachePath)
      expect(Buffer.from(await readFile(cachePath)).equals(Buffer.from(first))).toBe(true) // the mapped file stayed
      expect((await readdir(cacheDir)).filter((aName) => aName.startsWith("."))).toEqual([]) // the temp WAV is gone
      expect(await w.tile("A", 2, 6)).toBe(tileBefore)
      expect(await w.tile("A", 10, 14)).not.toBe("") // and reads on, a window not asked for before
      // A second call is a cache hit on the mapped file.
      expect(await renderer.spectrogramWavCache({
        sourcePath, fingerprint: "fp-mapped", discriminator: "mapped",
        render: async () => {
          throw new Error("must be a cache hit")
        },
      })).toBe(cachePath)
    } finally {
      await w.manager.shutdown()
    }
  }, 60_000)

  test("pruneDirectoryToBudget deletes a mapped file: the analysis reads on; its close lets the file go", async () => {
    // The space itself is not weighed here: the volume's free space moves by tens of MB a second on a working
    // machine (measured while writing this lock). What frees it is the last handle — so the lock holds that the
    // worker lets go of the file on close: a rename over a second mapped file passes once its analysis is closed,
    // and the worker's mapped bytes drop to what is still open. The space itself — the WMM2.1 evidence, on Forest.
    const dir = await mkdtemp(join(tmpdir(), "wmm21-prune-"))
    dirs.push(dir)
    const cacheDir = join(dir, "chunks")
    await mkdir(cacheDir)
    const copyDir = join(dir, "copy")
    await mkdir(copyDir)
    const bytes = toneWav(60, 700, 0.3)
    const mappedPath = join(cacheDir, "old-chunk.wav")
    const keptPath = join(cacheDir, "new-chunk.wav")
    const copyPath = join(copyDir, "same.wav")
    await writeFile(mappedPath, bytes)
    await writeFile(keptPath, toneWav(2, 700, 0.3))
    await writeFile(copyPath, bytes)
    await utimes(mappedPath, new Date(2000, 0, 1), new Date(2000, 0, 1)) // the oldest: pruned first
    const w = worker()
    try {
      expect((await w.open("M", mappedPath, true, "m1")).mapped).toBe(true)
      expect((await w.open("K", keptPath, true, "k1")).mapped).toBe(true)
      expect((await w.open("C", copyPath, false, "c1")).mapped).toBe(false)
      const tileBefore = await w.tile("M", 3, 9)

      const pruned = await pruneDirectoryToBudget(cacheDir, 1024 * 1024)
      expect(pruned).toEqual({ removed: 1, freedBytes: bytes.length })
      expect(existsSync(mappedPath)).toBe(false)
      expect(existsSync(keptPath)).toBe(true)
      expect(await w.tile("M", 3, 9)).toBe(tileBefore)
      // A window first asked for after the delete: read from the mapping, equal to the copy's.
      expect(await w.tile("M", 40, 50)).toBe(await w.tile("C", 40, 50))

      // The kept file is mapped: a rename over it is refused; closed, it is free.
      const probe = join(cacheDir, ".probe.wav")
      await writeFile(probe, toneWav(2, 900, 0.3))
      let code = ""
      await rename(probe, keptPath).catch((aError: NodeJS.ErrnoException) => {
        code = String(aError.code)
      })
      expect(code).toBe("EPERM")
      await w.send({ cmd: "close-analysis", analysisId: "K" })
      await w.send({ cmd: "close-analysis", analysisId: "M" })
      await rename(probe, keptPath)
      // Nothing of M or K stays mapped: a fresh mapped open counts only its own file.
      const fresh = await w.open("Z", copyPath, true, "z1")
      expect(fresh.mapped).toBe(true)
      expect(fresh.mappedBytes).toBe(bytes.length - 44)
    } finally {
      await w.manager.shutdown()
    }
  }, 60_000)

  test("rm of a temp project folder with a mapped WAV, recursive, passes; the analysis reads on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wmm21-rm-"))
    dirs.push(dir)
    const tempDir = await mkdtemp(join(dir, "mindwave-spectrogram-"))
    const bytes = toneWav(30, 900, 0.3)
    const mappedPath = join(tempDir, "render.wav")
    const copyPath = join(dir, "same.wav")
    await writeFile(mappedPath, bytes)
    await writeFile(copyPath, bytes)
    const w = worker()
    try {
      expect((await w.open("M", mappedPath, true, "t1")).mapped).toBe(true)
      expect((await w.open("C", copyPath, false, "t2")).mapped).toBe(false)
      const tileBefore = await w.tile("M", 1, 5)
      // As SpectrogramAudioSource releases a temp render.
      await rm(tempDir, { recursive: true, force: true })
      expect(existsSync(tempDir)).toBe(false)
      expect(await w.tile("M", 1, 5)).toBe(tileBefore)
      expect(await w.tile("M", 20, 25)).toBe(await w.tile("C", 20, 25))
      // The folder's name is free at once: a new temp render may take it.
      await mkdir(tempDir)
      await writeFile(mappedPath, toneWav(1, 900, 0.3))
    } finally {
      await w.manager.shutdown()
    }
  }, 60_000)
})
