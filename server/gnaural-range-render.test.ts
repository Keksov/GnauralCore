// incremental-resynth IR2.1: the invariant the whole feature rests on — a RANGED render of a
// .gnaural (`--range startSec endSec`) is byte-identical to the same slice of a full render.
//
// This is not a nicety. The cached WAV a ranged render gets spliced into is the same file the audio
// player streams and the exporter hands to the user (WC-D4 shares one cache entry between the HTTP
// and WS paths), so a phase that merely "looks continuous" would ship a click in an exported file.
//
// Runs the real Gnaural.exe against the repo's self-contained `circle` fixture (2 binaural voices,
// single loop -> qualifies for the ranged path). Skipped when the exe or the fixture is absent.

import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { resolveGnauralExecutablePath } from "./gnaural-path"

const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = resolve(import.meta.dir, "../examples/circle/circle.gnaural")
const canRun = existsSync(gnauralExePath) && existsSync(FIXTURE)

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ir21-range-"))
  dirs.push(dir)
  return dir
}

interface RenderResult {
  readonly exitCode: number
  readonly stdout: string
  readonly data: Uint8Array
  /** Parsed from the CLI's "Range: firstFrame=N frameCount=M" line (ranged renders only). */
  readonly firstFrame: number
  readonly frameCount: number
}

async function render(
  aOutPath: string,
  aRange?: readonly [number, number],
  aSchedulePath: string = FIXTURE,
): Promise<RenderResult> {
  const args = [gnauralExePath, aSchedulePath, "-o", aOutPath]
  if (aRange !== undefined) args.push("--range", String(aRange[0]), String(aRange[1]))
  const child = Bun.spawn(args, { cwd: gnauralCwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const text = `${stdout}\n${stderr}`
  const match = /Range: firstFrame=(\d+) frameCount=(\d+)/.exec(text)
  const data = existsSync(aOutPath) ? new Uint8Array(await readFile(aOutPath)) : new Uint8Array()
  return {
    exitCode,
    stdout: text,
    data,
    firstFrame: match === null ? -1 : Number(match[1]),
    frameCount: match === null ? -1 : Number(match[2]),
  }
}

/** PCM payload of a WAV produced by the renderer (its header is a fixed 44 bytes). */
const pcm = (aWav: Uint8Array): Uint8Array => aWav.subarray(WAV_HEADER_BYTES)

const sliceOfFull = (aFull: Uint8Array, aFirstFrame: number, aFrameCount: number): Uint8Array =>
  pcm(aFull).subarray(aFirstFrame * BYTES_PER_FRAME, (aFirstFrame + aFrameCount) * BYTES_PER_FRAME)

describe.skipIf(!canRun)("Gnaural --range (incremental-resynth IR2.1)", () => {
  test("a mid-file window is byte-identical to that slice of the full render", async () => {
    const dir = await workDir()
    const full = await render(join(dir, "full.wav"))
    expect(full.exitCode).toBe(0)

    const ranged = await render(join(dir, "mid.wav"), [20, 40])
    expect(ranged.exitCode).toBe(0)
    expect(ranged.firstFrame).toBe(20 * 44100)
    expect(ranged.frameCount).toBe(20 * 44100)
    expect(pcm(ranged.data)).toEqual(sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
  }, 120_000)

  test("consecutive windows reassemble the full render exactly (incl. the completion tail)", async () => {
    // The strongest form of the invariant: splicing is only safe if the pieces tile the whole file.
    // The last window runs through the completion/wrap tail, which the CLI extends to the end.
    const dir = await workDir()
    const full = await render(join(dir, "full.wav"))
    expect(full.exitCode).toBe(0)

    const parts: Uint8Array[] = []
    let nextFrame = 0
    for (let i = 0; i < 5; i += 1) {
      const ranged = await render(join(dir, `part${i}.wav`), [i * 12, (i + 1) * 12])
      expect(ranged.exitCode).toBe(0)
      expect(ranged.firstFrame).toBe(nextFrame) // windows must abut, not overlap or gap
      nextFrame = ranged.firstFrame + ranged.frameCount
      parts.push(pcm(ranged.data))
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0)
    const joined = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
      joined.set(part, offset)
      offset += part.length
    }
    expect(joined).toEqual(pcm(full.data))
  }, 240_000)

  test("bounds are snapped to the 16-frame update-tick grid, not to the request", async () => {
    // parRenderVoice derives every control value from the absolute frame index, so a window must
    // start on the same tick grid a full render uses. The CLI reports what it actually rendered.
    const dir = await workDir()
    const full = await render(join(dir, "full.wav"))
    const ranged = await render(join(dir, "unaligned.wav"), [20.0001, 40.0001])
    expect(ranged.exitCode).toBe(0)
    expect(ranged.firstFrame % 16).toBe(0)
    expect(ranged.frameCount % 16).toBe(0)
    expect(ranged.firstFrame).toBeLessThanOrEqual(Math.round(20.0001 * 44100))
    expect(ranged.firstFrame + ranged.frameCount).toBeGreaterThanOrEqual(Math.round(40.0001 * 44100))
    expect(pcm(ranged.data)).toEqual(sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
  }, 120_000)

  test("PCM voices need no seeding — a window of a binaural+PCM mix is still exact (IR-D12)", async () => {
    // The claim seedVoicePhasesAt rests on: a PCM voice's position is set from the ABSOLUTE frame
    // index at every 16-frame tick (pcmPos = csc - entry.absoluteStart), so it carries nothing
    // across the skipped audio and costs nothing to seed. This is the shape that matters in
    // practice — ForestMeditation is one binaural voice plus thirty PCM ones.
    const dir = await workDir()
    const sample = join(dir, "sample.wav")
    const sampleRender = await render(sample) // circle, rendered to serve as the PCM source
    expect(sampleRender.exitCode).toBe(0)

    const ENTRY_COUNT = 12
    const ENTRY_SEC = 7.5
    const entries = (aBase: number, aBeat: number): string =>
      Array.from({ length: ENTRY_COUNT }, (_unused, k) =>
        `<entry duration="${ENTRY_SEC}" volume_left="0.4" volume_right="0.4"` +
        ` beatfreq="${(aBeat + Math.sin(k / 3)).toFixed(4)}"` +
        ` basefreq="${(aBase + 20 * Math.sin(k / 4)).toFixed(4)}"/>`,
      ).join("")
    const voice = (aId: number, aType: number, aDescription: string, aEntries: string): string =>
      `<voice><id>${aId}</id><type>${aType}</type><description>${aDescription}</description>` +
      `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${aEntries}</entries></voice>`
    // A PCM voice names its audio file in <description>, resolved next to the schedule.
    const schedule = join(dir, "pcmmix.gnaural")
    await writeFile(
      schedule,
      '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>PCM mix</title><author>test</author>' +
        "<schedule_description>IR-D12 fixture</schedule_description><loops>1</loops>" +
        "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
        "<stereoswap>0</stereoswap>" +
        voice(0, 0, "Binaural lead", entries(180, 5)) +
        voice(1, 2, "sample.wav", entries(0, 0)) +
        voice(2, 2, "sample.wav", entries(0, 0)) +
        "</gnaural>\n",
    )
    const full = await render(join(dir, "pcm-full.wav"), undefined, schedule)
    expect(full.exitCode).toBe(0)
    for (const window of [[10, 25], [50, 65]] as const) {
      const ranged = await render(join(dir, `pcm-${window[0]}.wav`), window, schedule)
      expect(ranged.exitCode).toBe(0)
      expect(pcm(ranged.data)).toEqual(sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
    }
  }, 240_000)

  test("a schedule outside the supported voice set is refused, not approximated (IR-D6)", async () => {
    // hypnosis carries a pink-noise voice: its state is a GLOBAL RNG whose consumption order cannot
    // be reconstructed per voice, so there is no exact seed -> the caller must render in full.
    const noiseFixture = resolve(import.meta.dir, "../examples/hypnosis/hypnosis.gnaural")
    if (!existsSync(noiseFixture)) return
    const dir = await workDir()
    const out = join(dir, "refused.wav")
    const child = Bun.spawn([gnauralExePath, noiseFixture, "-o", out, "--range", "10", "20"], {
      cwd: gnauralCwd,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(exitCode).toBe(2) // distinct from a real failure (1) so the caller can fall back
    expect(stderr).toContain("not supported")
    expect(existsSync(out)).toBe(false) // no half-written WAV left behind
  }, 120_000)
})
