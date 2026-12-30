// engine-pcm-memory EPM1.1 (F-0139, EPM-D1..EPM-D3, EPM-D6): a PCM voice's WAV is MAPPED by the real
// Gnaural.exe, and the samples it hands to the synth are exactly those of the old packed copy.
//
// Why a lock and not a one-off check: the renderer used to load every PCM voice into a private packed
// copy (array of Integer, mono doubled) — 221 MB per process on Forest whatever was rendered, a dozen
// processes at once in T-05. The map replaces that copy with a read through the file's own pages, and
// another sample rate is interpolated on the fly instead of once at load. Two ways to break it quietly:
//   * a value differs (an interpolation expression reordered, a rounding mode, a channel swapped, a
//     frame count off by one) — every cached render and every export changes by a sample or two, and
//     nobody hears it;
//   * a WAV falls back to the copy (or is not mapped at all) — the memory comes back, the sound stays
//     right, and nothing but the process's own line says so.
// So: frames of the rendered output against a reference of the OLD loader written here (direct at
// 44 100 Hz, otherwise srcIdx := i * ratio, idx0 := Trunc, frac, linear blend, Round half-to-even as
// FPC's Round does on x64), through both synth paths (by time on several threads; sequential on one) and
// through --range, whose window ends differently next to a pink-noise voice; the per-voice line names the mode, the last line of the render
// reports the peak and the counts; a refused WAV is refused with the text it always had.
//
// With volume 1 and master 1 the output frame IS the voice's sample (clamped to ±32767 by the mixer),
// zero after the WAV ends. No exe: red, unless GNAURAL_EXE_LOCKS=skip (GCY-D34).

import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const WAV_HEADER_BYTES = 44
const RATE = 44100
const VOICE_SEC = 2
const SCHEDULE_SEC = VOICE_SEC + 1

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-pcm-map.test.ts")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "epm-pcm-map-"))
  dirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------------------------------
// Fixtures

interface WavSpec {
  readonly channels: number
  readonly rate: number
  readonly frames: number
  readonly format?: number
  readonly bits?: number
  /** A LIST chunk and an odd-length chunk (padded) before fmt; fmt with 2 extra bytes. */
  readonly extraChunks?: boolean
  readonly noData?: boolean
  readonly dataBeforeFmt?: boolean
  readonly truncateData?: boolean
}

function riffChunk(aId: string, aBody: Buffer, aPad: boolean): Buffer {
  const header = Buffer.alloc(8)
  header.write(aId, 0, "ascii")
  header.writeUInt32LE(aBody.length, 4)
  const parts = [header, aBody]
  if (aPad && aBody.length % 2 === 1) parts.push(Buffer.alloc(1))
  return Buffer.concat(parts)
}

/** Deterministic samples: a sine per channel plus noise, with both extremes now and then. */
function sampleAt(aIndex: number, aChannel: number): number {
  if (aIndex % 997 === 0) return 32767
  if (aIndex % 1009 === 0) return -32768
  const noise = ((aIndex * 2654435761 + aChannel * 40503) >>> 0) % 4001
  const v = Math.round(20000 * Math.sin(aIndex / (17 + aChannel * 5))) + noise - 2000
  return Math.max(-32768, Math.min(32767, v))
}

function makeWav(aSpec: WavSpec): Buffer {
  const bits = aSpec.bits ?? 16
  const fmtBody = Buffer.alloc(aSpec.extraChunks ? 18 : 16)
  fmtBody.writeUInt16LE(aSpec.format ?? 1, 0)
  fmtBody.writeUInt16LE(aSpec.channels, 2)
  fmtBody.writeUInt32LE(aSpec.rate, 4)
  fmtBody.writeUInt32LE((aSpec.rate * aSpec.channels * bits) / 8, 8)
  fmtBody.writeUInt16LE((aSpec.channels * bits) / 8, 12)
  fmtBody.writeUInt16LE(bits, 14)
  const bytes = bits / 8
  const data = Buffer.alloc(aSpec.frames * aSpec.channels * bytes)
  for (let f = 0; f < aSpec.frames; f++) {
    for (let c = 0; c < aSpec.channels; c++) {
      const v = sampleAt(f, c)
      const at = (f * aSpec.channels + c) * bytes
      if (bytes === 2) data.writeInt16LE(v, at)
      else if (bytes === 3) data.writeIntLE(v * 256, at, 3)
      else data.writeInt32LE(v, at)
    }
  }
  const fmt = riffChunk("fmt ", fmtBody, false)
  const extras = aSpec.extraChunks
    ? Buffer.concat([riffChunk("LIST", Buffer.from("INFOISFT", "ascii"), true), riffChunk("odd ", Buffer.from([1, 2, 3]), true)])
    : Buffer.alloc(0)
  let dataChunk = riffChunk("data", data, true)
  if (aSpec.truncateData) dataChunk = dataChunk.subarray(0, Math.floor(dataChunk.length / 2))
  const body = aSpec.noData
    ? Buffer.concat([extras, fmt])
    : aSpec.dataBeforeFmt
      ? Buffer.concat([dataChunk, fmt])
      : Buffer.concat([extras, fmt, dataChunk])
  const riff = Buffer.alloc(12)
  riff.write("RIFF", 0, "ascii")
  riff.writeUInt32LE(4 + body.length, 4)
  riff.write("WAVE", 8, "ascii")
  return Buffer.concat([riff, body])
}

// ---------------------------------------------------------------------------------------------------
// The OLD loader (GnauralWavReader.loadWavFile before EPM1.1), as the reference of the values.

/** FPC's Round on x64: to nearest, ties to even. */
function roundHalfEven(aValue: number): number {
  const floor = Math.floor(aValue)
  const diff = aValue - floor
  if (diff < 0.5) return floor
  if (diff > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Frames at 44 100 Hz the old loader produced: [L, R] pairs. */
function referenceFrames(aSpec: WavSpec): Int16Array[] {
  const srcCount = aSpec.frames
  const L = new Int16Array(srcCount)
  const R = new Int16Array(srcCount)
  for (let i = 0; i < srcCount; i++) {
    L[i] = sampleAt(i, 0)
    R[i] = aSpec.channels === 2 ? sampleAt(i, 1) : L[i]
  }
  if (aSpec.rate === RATE) return [L, R]
  const ratio = aSpec.rate / RATE
  const n = Math.max(1, Math.trunc(srcCount / ratio))
  const outL = new Int16Array(n)
  const outR = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const srcIdx = i * ratio
    let idx0 = Math.trunc(srcIdx)
    const frac = srcIdx - idx0
    let idx1 = idx0 + 1
    if (idx0 >= srcCount) idx0 = srcCount - 1
    if (idx1 >= srcCount) idx1 = srcCount - 1
    outL[i] = roundHalfEven(L[idx0] + frac * (L[idx1] - L[idx0]))
    outR[i] = roundHalfEven(R[idx0] + frac * (R[idx1] - R[idx0]))
  }
  return [outL, outR]
}

/** Output frame k of a voice at volume 1, master 1: the sample clamped by the mixer, then silence. */
function expectedOutput(aRef: Int16Array[], aFirstFrame: number, aFrameCount: number): Buffer {
  const out = Buffer.alloc(aFrameCount * 4)
  const clamp = (v: number): number => Math.max(-32767, Math.min(32767, v))
  for (let k = 0; k < aFrameCount; k++) {
    const f = aFirstFrame + k
    const l = f < aRef[0].length ? clamp(aRef[0][f]) : 0
    const r = f < aRef[1].length ? clamp(aRef[1][f]) : 0
    out.writeInt16LE(l, k * 4)
    out.writeInt16LE(r, k * 4 + 2)
  }
  return out
}

// ---------------------------------------------------------------------------------------------------
// Schedules and the engine

const voiceXml = (aId: number, aType: number, aDescription: string, aVolume: number): string =>
  `<voice><id>${aId}</id><type>${aType}</type><description>${aDescription}</description>` +
  `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>` +
  `<entry duration="${SCHEDULE_SEC}" volume_left="${aVolume}" volume_right="${aVolume}" beatfreq="0" basefreq="0"/>` +
  `</entries></voice>`

async function writeSchedule(aPath: string, aVoices: readonly string[]): Promise<string> {
  await writeFile(
    aPath,
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>EPM1.1</title><author>test</author>' +
      "<schedule_description>pcm map lock</schedule_description><loops>1</loops>" +
      "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
      `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>\n`,
  )
  return aPath
}

interface RenderResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly pcm: Buffer
  readonly firstFrame: number
}

async function render(aSchedule: string, aOut: string, aRange?: readonly [number, number], aThreads = 4): Promise<RenderResult> {
  const args = [gnauralExePath, aSchedule, "-o", aOut]
  if (aRange !== undefined) args.push("--range", String(aRange[0]), String(aRange[1]))
  const child = Bun.spawn(args, {
    cwd: gnauralCwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GNAURAL_RENDER_THREADS: String(aThreads) },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const range = /Range: firstFrame=(\d+) frameCount=(\d+)/.exec(stdout)
  const wav = existsSync(aOut) ? await readFile(aOut) : Buffer.alloc(0)
  return {
    exitCode,
    stdout,
    stderr,
    pcm: wav.subarray(WAV_HEADER_BYTES),
    firstFrame: range === null ? 0 : Number(range[1]),
  }
}

function expectSameBytes(aActual: Buffer, aExpected: Buffer, aWhat: string): void {
  if (aActual.equals(aExpected)) return
  const limit = Math.min(aActual.length, aExpected.length)
  let byte = 0
  while (byte < limit && aActual[byte] === aExpected[byte]) byte++
  throw new Error(
    `${aWhat}: output differs from the old loader's samples at frame ${Math.floor(byte / 4)} ` +
      `(byte ${byte}; lengths ${aActual.length} / ${aExpected.length})`,
  )
}

// Only Windows maps the WAV and tells the peak; elsewhere the loader copies and the peak is -1 (LMX-D26, LMX4.4).
const windows = process.platform === "win32"
const PCM_LINE = windows ? "PCM mapped" : "PCM copied"
/** mapped, copied, skipped */
const pcmCounts = (aLoaded: number, aSkipped: number): string[] => (windows ? [aLoaded, 0, aSkipped] : [0, aLoaded, aSkipped]).map(String)
const STATS_RE = /^Render stats: peakPrivateBytes=(-?\d+) pcm=mapped:(\d+),copied:(\d+),skipped:(\d+)\r?$/m

// ---------------------------------------------------------------------------------------------------

const GOOD: Record<string, WavSpec> = {
  "stereo 44100": { channels: 2, rate: 44100, frames: 44100 * VOICE_SEC },
  "mono 44100": { channels: 1, rate: 44100, frames: 44100 * VOICE_SEC },
  "stereo 48000": { channels: 2, rate: 48000, frames: 48000 * VOICE_SEC + 5 },
  "mono 22050": { channels: 1, rate: 22050, frames: 22050 * VOICE_SEC + 1 },
  "stereo 22050, chunks before data": { channels: 2, rate: 22050, frames: 22050 * VOICE_SEC, extraChunks: true },
  "mono 44100, odd chunk": { channels: 1, rate: 44100, frames: 44100 * VOICE_SEC + 3, extraChunks: true },
}

describe.if(canRun)("EPM1.1: a PCM voice reads its WAV through a memory map (real Gnaural.exe)", () => {
  for (const [name, spec] of Object.entries(GOOD)) {
    test(`${name}: mapped; samples = the old loader's, by time and sequential, full and --range`, async () => {
      const dir = await workDir()
      await writeFile(join(dir, "voice.wav"), makeWav(spec))
      const ref = referenceFrames(spec)
      expect(ref[0].length).toBeLessThan(SCHEDULE_SEC * RATE) // the voice ends inside the render
      const totalFrames = SCHEDULE_SEC * RATE

      const alone = await writeSchedule(join(dir, "alone.gnaural"), [voiceXml(0, 2, "voice.wav", 1.0)])
      const withNoise = await writeSchedule(join(dir, "with-noise.gnaural"), [
        voiceXml(0, 2, "voice.wav", 1.0),
        voiceXml(1, 1, "noise", 0.0),
      ])

      for (const [path, label, threads] of [[alone, "alone, by time", 4], [alone, "alone, sequential", 1], [withNoise, "with noise, by time", 4]] as const) {
        const full = await render(path, join(dir, `${label}-full.wav`), undefined, threads)
        expect(full.exitCode).toBe(0)
        expect(full.stderr).not.toContain("WARNING")
        // The frames of the schedule. After its end the file runs on to whole blocks, and on the
        // completion tick the loop's first frames sound again — the engine's, not the loader's.
        expect(full.pcm.length).toBeGreaterThanOrEqual(totalFrames * 4)
        expectSameBytes(full.pcm.subarray(0, totalFrames * 4), expectedOutput(ref, 0, totalFrames), `${label} full`)
        // EPM-D6: the per-voice line names the mode, the last line reports the process.
        expect(full.stdout).toContain(`  ${PCM_LINE}: ${join(dir, "voice.wav")} (${ref[0].length} samples, `)
        expect(full.stdout).not.toContain("Loaded PCM")
        const stats = STATS_RE.exec(full.stdout)
        expect(stats).not.toBeNull()
        if (windows) expect(Number(stats?.[1])).toBeGreaterThan(0)
        else expect(stats?.[1]).toBe("-1")
        expect(stats?.slice(2)).toEqual(pcmCounts(1, 0))

        if (threads === 1) continue // GRS-D9: --range refuses one thread
        const ranged = await render(path, join(dir, `${label}-range.wav`), [0.7, 1.9])
        expect(ranged.exitCode).toBe(0)
        // The window may be extended to the end of the render — the same tail as above is cut off.
        const inSchedule = Math.min(ranged.pcm.length / 4, totalFrames - ranged.firstFrame)
        expect(inSchedule).toBeGreaterThan(0)
        expectSameBytes(
          ranged.pcm.subarray(0, inSchedule * 4),
          expectedOutput(ref, ranged.firstFrame, inSchedule),
          `${label} --range`,
        )
        expect(STATS_RE.exec(ranged.stdout)?.slice(2)).toEqual(pcmCounts(1, 0))
      }
    }, 120_000)
  }

  test("a WAV the loader refuses is refused with the text it always had; nothing is mapped", async () => {
    const dir = await workDir()
    const cases: Array<[string, Buffer, (aPath: string) => string]> = [
      ["float.wav", makeWav({ channels: 2, rate: 44100, frames: 100, format: 3, bits: 32 }), (p) => `WAV file is not PCM format (format=3): ${p}`],
      ["bits24.wav", makeWav({ channels: 2, rate: 44100, frames: 100, bits: 24 }), (p) => `WAV file is not 16-bit (bits=24): ${p}`],
      ["ch3.wav", makeWav({ channels: 3, rate: 44100, frames: 100 }), (p) => `WAV file has unsupported channel count (3): ${p}`],
      ["nodata.wav", makeWav({ channels: 2, rate: 44100, frames: 100, noData: true }), (p) => `WAV file missing data chunk: ${p}`],
      ["early-data.wav", makeWav({ channels: 2, rate: 44100, frames: 100, dataBeforeFmt: true }), () => "WAV data chunk before fmt chunk"],
      ["truncated.wav", makeWav({ channels: 2, rate: 44100, frames: 100, truncateData: true }), () => "Stream read error"],
      ["small.wav", Buffer.from("RIFF", "ascii"), () => "WAV file too small"],
      ["notriff.wav", Buffer.alloc(100, 0x41), (p) => `Not a valid WAV file: ${p}`],
    ]
    for (const [file, bytes, text] of cases) {
      const wav = join(dir, file)
      await writeFile(wav, bytes)
      const schedule = await writeSchedule(join(dir, `${file}.gnaural`), [voiceXml(0, 0, "lead", 0.3), voiceXml(1, 2, file, 1.0)])
      const result = await render(schedule, join(dir, `${file}.out.wav`))
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toContain(`  WARNING: Failed to load PCM file "${wav}": ${text(wav)}`)
      expect(STATS_RE.exec(result.stdout)?.slice(2)).toEqual(["0", "0", "0"])
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------------------------------
// EPM1.2 (EPM-D4): in a render to a file a muted PCM voice gets no samples and its file is not opened;
// the live engine loads (maps) every PCM voice, so gctMuteVoice can unmute one on the fly.

/** Hold aPath open with FileShare.None (as players and editors open a WAV) until released. Bun's own
 *  openSync shares delete access and would not block anything — hence the PowerShell holder (the
 *  same as audio-cache-manifest.test.ts, QF11). */
async function holdWithoutSharing(aPath: string): Promise<() => Promise<void>> {
  const holder = Bun.spawn(
    ["powershell", "-NoProfile", "-NonInteractive", "-Command",
      `$s = [IO.File]::Open('${aPath.replace(/'/g, "''")}', 'Open', 'Read', 'None'); Write-Output 'HELD'; Start-Sleep -Seconds 90; $s.Close()`],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  )
  const reader = holder.stdout.getReader()
  const first = await reader.read()
  reader.releaseLock()
  if (!new TextDecoder().decode(first.value ?? new Uint8Array()).includes("HELD")) {
    holder.kill()
    await holder.exited
    throw new Error(`holder did not open ${aPath}`)
  }
  return async () => {
    holder.kill()
    await holder.exited
  }
}

const mutedVoiceXml = (aId: number, aDescription: string): string =>
  voiceXml(aId, 2, aDescription, 1.0).replace("<voice_mute>0</voice_mute>", "<voice_mute>1</voice_mute>")

describe.if(canRun)("EPM1.2: a muted PCM voice is not loaded in a render to a file; the live engine loads all", () => {
  test("render to a file: the muted voice is skipped, the sounding one mapped, the output is the sounding one's", async () => {
    const dir = await workDir()
    const spec = GOOD["stereo 48000"]
    await writeFile(join(dir, "sounding.wav"), makeWav(spec))
    await writeFile(join(dir, "muted.wav"), makeWav({ channels: 1, rate: 44100, frames: 44100 }))
    const schedule = await writeSchedule(join(dir, "mixed.gnaural"), [
      voiceXml(0, 2, "sounding.wav", 1.0),
      mutedVoiceXml(1, "muted.wav"),
    ])
    const totalFrames = SCHEDULE_SEC * RATE
    const ref = referenceFrames(spec)
    for (const range of [undefined, [0.7, 1.9] as const]) {
      const result = await render(schedule, join(dir, `mixed-${range === undefined ? "full" : "range"}.wav`), range)
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`  PCM skipped (muted): ${join(dir, "muted.wav")}`)
      expect(result.stdout).toContain(`  ${PCM_LINE}: ${join(dir, "sounding.wav")} (`)
      expect(STATS_RE.exec(result.stdout)?.slice(2)).toEqual(pcmCounts(1, 1))
      const inSchedule = Math.min(result.pcm.length / 4, totalFrames - result.firstFrame)
      expectSameBytes(
        result.pcm.subarray(0, inSchedule * 4),
        expectedOutput(ref, result.firstFrame, inSchedule),
        `mixed ${range === undefined ? "full" : "--range"}`,
      )
    }
  }, 120_000)

  test.if(windows)("render to a file: a muted voice's WAV held without sharing is not even opened (control: unmuted — refused)", async () => {
    const dir = await workDir()
    const wav = join(dir, "held.wav")
    await writeFile(wav, makeWav({ channels: 2, rate: 44100, frames: 44100 }))
    const muted = await writeSchedule(join(dir, "muted.gnaural"), [voiceXml(0, 0, "lead", 0.3), mutedVoiceXml(1, "held.wav")])
    const sounding = await writeSchedule(join(dir, "sounding.gnaural"), [voiceXml(0, 0, "lead", 0.3), voiceXml(1, 2, "held.wav", 1.0)])
    const release = await holdWithoutSharing(wav)
    try {
      // Control first: the hold really keeps the engine out — otherwise «no warning» proves nothing.
      const control = await render(sounding, join(dir, "control.wav"))
      expect(control.exitCode).toBe(0)
      expect(control.stderr).toContain(`  WARNING: Failed to load PCM file "${wav}": Cannot open audio file (error 32): ${wav}`)
      expect(STATS_RE.exec(control.stdout)?.slice(2)).toEqual(["0", "0", "0"])

      const result = await render(muted, join(dir, "muted-out.wav"))
      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain("WARNING")
      expect(result.stdout).toContain(`  PCM skipped (muted): ${wav}`)
      expect(STATS_RE.exec(result.stdout)?.slice(2)).toEqual(["0", "0", "1"])
    } finally {
      await release()
    }
  }, 120_000)

  test("live engine: the muted voice is mapped up front; unmuting it on the fly makes it sound, same synth", async () => {
    const dir = await workDir()
    await writeFile(join(dir, "voice.wav"), makeWav(GOOD["stereo 44100"]))
    const schedule = await writeSchedule(join(dir, "live.gnaural"), [mutedVoiceXml(0, "voice.wav")])
    // --selftest-live-unmute: loadScheduleFile -> rebuildSynth with no -o (the live engine's load),
    // one block of the real fillBuffer muted, muteVoice(0, False) — gctMuteVoice's call — and the next.
    const child = Bun.spawn([gnauralExePath, "--selftest-live-unmute", schedule, "0"], {
      cwd: gnauralCwd,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe("")
    expect(exitCode).toBe(0)
    expect(stdout).toContain(`  ${PCM_LINE}: ${join(dir, "voice.wav")} (`)
    expect(stdout).not.toContain("skipped")
    const line = /^live-unmute: voice=0 mutedPeak=(\d+) unmutedPeak=(\d+) sameSynth=(\w+)\r?$/m.exec(stdout)
    expect(line).not.toBeNull()
    expect(Number(line?.[1])).toBe(0)
    // The first block of the voice is the fixture's first second — its extremes are in it.
    expect(Number(line?.[2])).toBe(32767)
    expect(line?.[3]).toBe("TRUE")
  }, 120_000)
})
