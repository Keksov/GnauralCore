// engine-pcm-memory EPM2.1 (EPM-D6, EPM-D7, F-0139) on the REAL Gnaural.exe:
//   * every render the server runs through the single render pass — the player's full render
//     (audio-render.ts), a graph's solo-set render and a graph chunk (spectrogram-audio-source.ts) — ends
//     with a trace line carrying what the process said about itself: `render завершён … peakPrivateMB=…
//     pcm=mapped:N,copied:K,skipped:M`; a failed render still throws the engine's stderr text;
//   * the live engine (--server) holds a project's PCM WAV mapped for the whole session (EPM-D7): writing
//     it in place is refused (the engine really holds it), yet the folder can be removed recursively and
//     the engine goes on; with GNAURAL_AUDIO_TESTS=1 it also plays on to a stop after the removal.
// No exe: red, unless GNAURAL_EXE_LOCKS=skip (GCY-D34).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, openSync, closeSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, describe, expect, test } from "bun:test"

import { createAudioRenderer } from "./audio-render"
import { audioLocksEnabled, audioLockTitle } from "./gnaural-audio-locks"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { createRenderPass } from "./render-pass"
import { SpectrogramAudioSource } from "./spectrogram-audio-source"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-render-stats.test.ts")
const audible = audioLocksEnabled("gnaural-render-stats.test.ts")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})
async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "epm-render-stats-"))
  dirs.push(dir)
  return dir
}

/** 16-bit stereo 44 100 Hz WAV; aSilent — all zeros (the live lock must not make a sound). */
function wav(aSeconds: number, aSilent = false): Buffer {
  const frames = Math.round(aSeconds * 44100)
  const data = Buffer.alloc(frames * 4)
  if (!aSilent) for (let i = 0; i < frames * 2; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 23)), i * 2)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + data.length, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(44100, 24)
  header.writeUInt32LE(176400, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const pcmVoice = (aId: number, aFile: string, aSeconds: number, aMuted = false): string =>
  `<voice><id>${aId}</id><type>2</type><description>${aFile}</description>` +
  `<voice_mute>${aMuted ? 1 : 0}</voice_mute><voice_mono>0</voice_mono><entries>` +
  `<entry duration="${aSeconds}" volume_left="0.5" volume_right="0.5" beatfreq="0" basefreq="0"/>` +
  `</entries></voice>`

const scheduleXml = (aVoices: readonly string[]): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>EPM2.1</title><author>test</author>' +
  "<schedule_description>render stats lock</schedule_description><loops>1</loops>" +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
  `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>\n`

/** The server's real pipeline on the real exe, with the pass's trace collected here. */
async function pipeline(aDir: string) {
  const lines: string[] = []
  const renderPass = createRenderPass({ diag: (aLine) => lines.push(aLine) })
  const renderer = createAudioRenderer({
    gnauralExePath,
    gnauralCwd,
    audioRenderCacheDir: join(aDir, "cache"),
    audioConversionCacheDir: join(aDir, "conv"),
    audioCacheManifest: { record: async () => undefined } as never,
    projectVoiceMuteMap: async () => new Map(),
    projectTempDir: async () => null,
    fallbackDurationSec: () => null,
    renderPass,
  })
  const source = new SpectrogramAudioSource({ wavCache: renderer.spectrogramWavCache, renderPass: renderer.chunkRenderPass })
  return { lines, renderer, source }
}

/** Only Windows maps the WAV and tells the peak; elsewhere the loader copies and there is no peak (LMX-D26, LMX4.4). */
const windows = process.platform === "win32"
const pcmCounts = (aLoaded: number, aSkipped: number): string[] => (windows ? [aLoaded, 0, aSkipped] : [0, aLoaded, aSkipped]).map(String)
const FIELDS = String.raw`${windows ? String.raw` peakPrivateMB=\d+\.\d` : ""} pcm=mapped:(\d+),copied:(\d+),skipped:(\d+)$`
const endLine = (aLines: readonly string[], aLabel: RegExp): RegExpExecArray | null => {
  for (const line of aLines) {
    if (!line.startsWith("render завершён ")) continue
    const match = new RegExp(String.raw`^render завершён файл=(.+) pid=\d+ ms=\d+` + FIELDS).exec(line)
    if (match !== null && aLabel.test(match[1] ?? "")) return match
  }
  return null
}

describe.if(canRun)("EPM2.1: the render pass's trace carries the process's peak and PCM counts (real Gnaural.exe)", () => {
  test("player's full render, a graph's solo set and a graph chunk: «render завершён … peakPrivateMB=… pcm=…»", async () => {
    const dir = await workDir()
    await writeFile(join(dir, "a.wav"), wav(3))
    await writeFile(join(dir, "b.wav"), wav(2))
    const schedule = join(dir, "stats.gnaural")
    await writeFile(schedule, scheduleXml([pcmVoice(0, "a.wav", 3), pcmVoice(1, "b.wav", 3)]))
    const { lines, renderer, source } = await pipeline(dir)
    try {
      // The player (HTTP /api/audio/file, wav, single loop) — audio-render.ts spawns the engine.
      const response = await renderer.createAudioFileResponse(schedule, "gnaural", "wav", true)
      expect(response.status).toBe(200)
      const full = endLine(lines, /^stats\.gnaural$/)
      expect(full?.slice(2, 5)).toEqual(pcmCounts(2, 0))

      // A graph of voice 0 alone — spectrogram-audio-source spawns the engine; voice 1 muted in the set.
      lines.length = 0
      await source.acquire(schedule, "gnaural", [0])
      const solo = endLine(lines, /^stats\.gnaural$/)
      expect(solo?.slice(2, 5)).toEqual(pcmCounts(1, 1))

      // A chunk of the same set (--range) — through the same pass, its own label.
      lines.length = 0
      const window = await source.renderRangeToWav(schedule, [0], 0.5, 1.5, join(dir, "chunk.wav"))
      expect(window).not.toBeNull()
      const chunk = endLine(lines, /кусок .* solo=0$/)
      expect(chunk?.slice(2, 5)).toEqual(pcmCounts(1, 1))
    } finally {
      await source.dispose()
    }
  }, 120_000)

  test("a failed render still throws the engine's stderr text; the trace says «ошибка» without fields", async () => {
    const dir = await workDir()
    // No voice owns the time and no --fallback-duration: the engine refuses -o (NP-D20) with exit 1.
    const schedule = join(dir, "empty.gnaural")
    await writeFile(schedule, scheduleXml([]))
    const { lines, source } = await pipeline(dir)
    try {
      await expect(source.acquire(schedule, "gnaural", [])).rejects.toThrow(
        "ERROR: schedule has no duration; pass --fallback-duration <seconds> to render it",
      )
      const failure = lines.find((aLine) => aLine.startsWith("render ошибка файл=empty.gnaural "))
      expect(failure).toBeDefined()
      expect(failure).not.toContain("peakPrivateMB")
      expect(failure).toContain("ERROR: schedule has no duration")
    } finally {
      await source.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------------------------------
// EPM-D7: the live engine holds the WAV for the whole session.

let live: ChildProcessWithoutNullStreams | null = null
afterEach(() => {
  live?.kill()
  live = null
})

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

async function startLiveEngine(aSchedule: string) {
  const child = spawn(gnauralExePath, ["--server"], { cwd: gnauralCwd, stdio: ["pipe", "pipe", "pipe"] })
  live = child
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (aChunk: Buffer) => (stdout += aChunk.toString()))
  child.stderr.on("data", (aChunk: Buffer) => (stderr += aChunk.toString()))
  const exit = new Promise<number | null>((aResolve) => child.once("exit", aResolve))
  const waitFor = async (aPredicate: () => boolean, aMs = 20_000): Promise<boolean> => {
    for (const end = Date.now() + aMs; Date.now() < end; await sleep(20)) if (aPredicate()) return true
    return aPredicate()
  }
  const send = (aCommand: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(aCommand)}\n`)
  }
  expect(await waitFor(() => stdout.includes('"event":"server_ready"'))).toBe(true)
  send({ cmd: "load", file: aSchedule })
  expect(await waitFor(() => stdout.includes('"event":"loaded"'))).toBe(true)
  return {
    send,
    waitFor,
    stdout: () => stdout,
    /** Without what ALSA and JACK print themselves while PortAudio asks them for devices (Linux). */
    stderr: () => stderr.replace(/^(?:ALSA lib |Cannot connect to server |jack server |JackShm).*\n?/gmu, ""),
    positions: (): number[] =>
      [...stdout.matchAll(/"event":"playback_progress","pos":([\d.]+)/g)].map((aMatch) => Number(aMatch[1])),
    quit: async (): Promise<number | null> => {
      send({ cmd: "quit" })
      return await exit
    },
  }
}

async function liveProject(aSilent: boolean): Promise<{ folder: string; wavPath: string; schedule: string }> {
  const root = await workDir()
  const folder = join(root, "project")
  await mkdir(folder)
  const wavPath = join(folder, "voice.wav")
  await writeFile(wavPath, wav(20, aSilent))
  const schedule = join(folder, "live.gnaural")
  await writeFile(schedule, scheduleXml([pcmVoice(0, "voice.wav", 20)]))
  return { folder, wavPath, schedule }
}

/** EPM-D7 control: Bun opens with every share mode, so a refusal means the ENGINE holds the file without
 *  write sharing — the mapping is really there when the folder goes. */
function writeInPlaceRefused(aPath: string): string | null {
  try {
    closeSync(openSync(aPath, "r+"))
    return null
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unknown"
  }
}

describe.if(canRun)("EPM2.1 (EPM-D7): the live engine holds the WAV mapped; the folder still goes (real Gnaural.exe)", () => {
  test("load maps the WAV (write in place refused); recursive rm of the folder passes; the engine quits cleanly", async () => {
    const { folder, wavPath, schedule } = await liveProject(true)
    const engine = await startLiveEngine(schedule)
    expect(engine.stdout()).toContain(`  ${windows ? "PCM mapped" : "PCM copied"}: ${wavPath} (`)
    expect(writeInPlaceRefused(wavPath)).toBe(windows ? "EBUSY" : null)
    await rm(folder, { recursive: true, force: false })
    expect(existsSync(folder)).toBe(false)
    expect(await engine.quit()).toBe(0)
    expect(engine.stderr()).toBe("")
  }, 60_000)

  describe.if(audible)(audioLockTitle("EPM-D7: playback after the folder is gone"), () => {
    test("the folder removed WHILE playing: the engine plays on (progress advances), stops and quits cleanly — silent WAV", async () => {
      const { folder, wavPath, schedule } = await liveProject(true)
      const engine = await startLiveEngine(schedule)
      engine.send({ cmd: "start" })
      expect(await engine.waitFor(() => engine.positions().some((aPos) => aPos >= 0.5))).toBe(true)
      expect(writeInPlaceRefused(wavPath)).toBe(windows ? "EBUSY" : null)
      await rm(folder, { recursive: true, force: false })
      expect(existsSync(folder)).toBe(false)
      // The synth keeps reading the mapped pages of the unlinked file: a view of a deleted file must not
      // fault, and nothing is reloaded while it plays.
      const removedAt = Math.max(...engine.positions())
      expect(await engine.waitFor(() => engine.positions().some((aPos) => aPos >= removedAt + 1.0))).toBe(true)
      expect(engine.stderr()).toBe("")
      // `stop` resets to the start by rebuilding the synth from the schedule (GnauralApp stopPlayback ->
      // rebuildSynth): the file is gone by then, so that voice takes the ordinary missing-file path — a
      // warning, the voice silent, the engine alive. (`start` does not reload: it keeps the loaded synth.)
      engine.send({ cmd: "stop" })
      expect(await engine.quit()).toBe(0)
      expect(engine.stderr().trim()).toBe(
        `WARNING: Failed to load PCM file "${wavPath}": Audio file not found: ${wavPath}`,
      )
    }, 60_000)
  })

  // F-0188: with PortAudio's own choice on Linux (it reports 21 ms) a busy CPU left the device dry, and every gap was a click.
  // The engine asks for 180; the device rounds that to whole periods of its own (171 on kkmw-ubuntu), so the bound is lower.
  // macOS keeps what PortAudio chooses: nobody listens to it there (LMX-D12).
  describe.if(audible && process.platform !== "darwin")(audioLockTitle("F-0188: the device holds enough sound ahead"), () => {
    test("live playback opens the device with over 100 ms of sound ahead — silent WAV", async () => {
      const dir = await workDir()
      await writeFile(join(dir, "voice.wav"), wav(0.5, true))
      const schedule = join(dir, "short.gnaural")
      await writeFile(schedule, scheduleXml([pcmVoice(0, "voice.wav", 0.5)]))
      const child = Bun.spawn([gnauralExePath, schedule], { cwd: gnauralCwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(code).toBe(0)
      expect(Number(/^Output latency: (\d+) ms\r?$/mu.exec(stdout)?.[1])).toBeGreaterThan(100)
    }, 60_000)
  })
})
