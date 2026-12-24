// incremental-resynth IR2.1: the invariant the whole feature rests on — a RANGED render of a
// .gnaural (`--range startSec endSec`) is byte-identical to the same slice of a full render.
//
// This is not a nicety. The cached WAV a ranged render gets spliced into is the same file the audio
// player streams and the exporter hands to the user (WC-D4 shares one cache entry between the HTTP
// and WS paths), so a phase that merely "looks continuous" would ship a click in an exported file.
//
// Runs the real Gnaural.exe against the repo's self-contained `circle` fixture (2 binaural voices,
// single loop -> qualifies for the ranged path). No fixture: red; no exe: red, unless
// GNAURAL_EXE_LOCKS=skip (GCY-D34).

import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { computeChangedRange } from "./gnaural-changed-range"
import { gnauralExeLocksEnabled, requireTrackedFixture } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = requireTrackedFixture(resolve(import.meta.dir, "../examples/circle/circle.gnaural"))
const canRun = gnauralExeLocksEnabled("gnaural-range-render.test.ts")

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
  readonly data: Buffer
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
  const data = existsSync(aOutPath) ? await readFile(aOutPath) : Buffer.alloc(0)
  return {
    exitCode,
    stdout: text,
    data,
    firstFrame: match === null ? -1 : Number(match[1]),
    frameCount: match === null ? -1 : Number(match[2]),
  }
}

/** PCM payload of a WAV produced by the renderer (its header is a fixed 44 bytes). */
const pcm = (aWav: Buffer): Buffer => aWav.subarray(WAV_HEADER_BYTES)

const sliceOfFull = (aFull: Buffer, aFirstFrame: number, aFrameCount: number): Buffer =>
  pcm(aFull).subarray(aFirstFrame * BYTES_PER_FRAME, (aFirstFrame + aFrameCount) * BYTES_PER_FRAME)

/**
 * Byte equality for multi-megabyte PCM. Compared with Buffer.equals rather than expect().toEqual:
 * a structural diff of a 10 MB buffer is unusable, so on failure report the first differing frame
 * instead — that number is what actually tells you where the render went wrong.
 */
function expectSameBytes(aActual: Buffer, aExpected: Buffer): void {
  expect(aActual.length).toBe(aExpected.length)
  if (aActual.equals(aExpected)) return
  let byte = 0
  while (byte < aActual.length && aActual[byte] === aExpected[byte]) byte += 1
  throw new Error(
    `PCM differs from frame ${Math.floor(byte / BYTES_PER_FRAME)} (byte ${byte} of ${aActual.length})`,
  )
}

/**
 * A one-voice schedule with points at 0/10/20/30/40 s, optionally patched at the point at 20 s.
 * `voiceType` 0 = binaural (accumulates phase), 2 = PCM (does not). `pcmFile` names the audio file
 * for a PCM voice; `moveTo` re-times that point, trading duration with its neighbour.
 */
function buildDiffFixture(aPatch: {
  base?: number
  volume?: number
  moveTo?: number
  voiceType?: number
  pcmFile?: string
}): string {
  const points = [0, 10, aPatch.moveTo ?? 20, 30, 40]
  const type = aPatch.voiceType ?? 0
  const entries = points.slice(0, -1).map((t, k) => {
    const base = k === 2 ? (aPatch.base ?? 200) : 200
    const volume = k === 2 ? (aPatch.volume ?? 0.5) : 0.5
    return (
      `<entry duration="${points[k + 1]! - t}" basefreq="${base}" beatfreq="10"` +
      ` volume_left="${volume}" volume_right="${volume}"/>`
    )
  })
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>diff</title><loops>1</loops>' +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
    `<stereoswap>0</stereoswap><voice><id>0</id><type>${type}</type>` +
    `<description>${aPatch.pcmFile ?? "v"}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${entries.join("")}</entries>` +
    "</voice></gnaural>\n"
  )
}

/** 30 s — the end of the edited segments of buildDiffFixture — snapped out to the 16-frame control tick. */
const TICKED_30_SEC = Math.ceil((30 * 44100) / 16) * 16

/**
 * Render both schedules in full and count the frames that actually differ, inside and outside the
 * audio range computeChangedRange reported. `differingOutside > 0` means the range was too narrow —
 * the one failure mode that would ship stale audio.
 */
async function measureCoverage(
  aDir: string,
  aTag: string,
  aBeforeXml: string,
  aAfterXml: string,
): Promise<{
  readonly differingInside: number
  readonly differingOutside: number
  readonly audioEndFrame: number
  readonly lastDifferingFrame: number
}> {
  const beforePath = join(aDir, `${aTag}-before.gnaural`)
  const afterPath = join(aDir, `${aTag}-after.gnaural`)
  await writeFile(beforePath, aBeforeXml)
  await writeFile(afterPath, aAfterXml)
  const before = await render(join(aDir, `${aTag}-before.wav`), undefined, beforePath)
  const after = await render(join(aDir, `${aTag}-after.wav`), undefined, afterPath)
  if (before.exitCode !== 0 || after.exitCode !== 0) {
    throw new Error(`render failed: ${before.stdout}\n${after.stdout}`)
  }
  const range = computeChangedRange(aBeforeXml, aAfterXml)
  if (range.kind !== "range") throw new Error(`expected a range, got ${range.kind}`)

  const a = pcm(before.data)
  const b = pcm(after.data)
  if (a.length !== b.length) throw new Error("the two renders differ in length")
  const covered = (aFrame: number): boolean =>
    range.audioIntervals.some(
      (i) => aFrame >= i.startFrame && aFrame < i.endFrame,
    )
  let differingInside = 0
  let differingOutside = 0
  let lastDifferingFrame = -1
  for (let frame = 0; frame * BYTES_PER_FRAME < a.length; frame += 1) {
    const at = frame * BYTES_PER_FRAME
    let same = true
    for (let byte = 0; byte < BYTES_PER_FRAME; byte += 1) {
      if (a[at + byte] !== b[at + byte]) {
        same = false
        break
      }
    }
    if (same) continue
    lastDifferingFrame = frame
    if (covered(frame)) differingInside += 1
    else differingOutside += 1
  }
  return {
    differingInside,
    differingOutside,
    audioEndFrame: Math.max(...range.audioIntervals.map((i) => i.endFrame)),
    lastDifferingFrame,
  }
}

describe.skipIf(!canRun)("Gnaural --range (incremental-resynth IR2.1)", () => {
  test("a mid-file window is byte-identical to that slice of the full render", async () => {
    const dir = await workDir()
    const full = await render(join(dir, "full.wav"))
    expect(full.exitCode).toBe(0)

    const ranged = await render(join(dir, "mid.wav"), [20, 40])
    expect(ranged.exitCode).toBe(0)
    expect(ranged.firstFrame).toBe(20 * 44100)
    expect(ranged.frameCount).toBe(20 * 44100)
    expectSameBytes(pcm(ranged.data), sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
  }, 120_000)

  test("consecutive windows reassemble the full render exactly (incl. the completion tail)", async () => {
    // The strongest form of the invariant: splicing is only safe if the pieces tile the whole file.
    // The last window runs through the completion/wrap tail, which the CLI extends to the end.
    const dir = await workDir()
    const full = await render(join(dir, "full.wav"))
    expect(full.exitCode).toBe(0)

    const parts: Buffer[] = []
    let nextFrame = 0
    for (let i = 0; i < 5; i += 1) {
      const ranged = await render(join(dir, `part${i}.wav`), [i * 12, (i + 1) * 12])
      expect(ranged.exitCode).toBe(0)
      expect(ranged.firstFrame).toBe(nextFrame) // windows must abut, not overlap or gap
      nextFrame = ranged.firstFrame + ranged.frameCount
      parts.push(pcm(ranged.data))
    }
    expectSameBytes(Buffer.concat(parts), pcm(full.data))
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
    expectSameBytes(pcm(ranged.data), sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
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
      expectSameBytes(pcm(ranged.data), sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
    }
  }, 240_000)

  test("computeChangedRange covers every sample an edit actually moved (IR3.1 x IR2.1)", async () => {
    // The two halves of the feature, checked against each other on the real renderer: the range the
    // diff reports must CONTAIN every frame where the audio really differs. A range that is too wide
    // only wastes synthesis; one that is too narrow leaves stale audio in the cached WAV, which is
    // the failure this test exists to make impossible.
    const dir = await workDir()
    const beforeXml = buildDiffFixture({})
    const afterXml = buildDiffFixture({ base: 260 }) // the point at 20 s changes base frequency
    const beforePath = join(dir, "before.gnaural")
    const afterPath = join(dir, "after.gnaural")
    await writeFile(beforePath, beforeXml)
    await writeFile(afterPath, afterXml)

    const before = await render(join(dir, "before.wav"), undefined, beforePath)
    const after = await render(join(dir, "after.wav"), undefined, afterPath)
    expect(before.exitCode).toBe(0)
    expect(after.exitCode).toBe(0)

    const measured = await measureCoverage(dir, "freq", beforeXml, afterXml)
    expect(measured.differingOutside).toBe(0) // nothing changed outside the reported audio range
    expect(measured.differingInside).toBeGreaterThan(0) // and the range is not vacuous

    // The phase carry in numbers: this is a frequency edit on a binaural voice, so the samples
    // differ from the edit (its last segment ends at 30 s) to the end of the file at 40 s — the
    // measurement that made IR-D14 necessary in the first place (an earlier version reported only the
    // local window and left 6100 differing frames outside it).
    expect(measured.lastDifferingFrame).toBeGreaterThan(39 * 44100)
    expect(measured.audioEndFrame).toBeGreaterThanOrEqual(40 * 44100)
  }, 240_000)

  test("a volume-only edit is local in the SAMPLES too, and measurably so", async () => {
    const dir = await workDir()
    const measured = await measureCoverage(
      dir,
      "vol",
      buildDiffFixture({}),
      buildDiffFixture({ volume: 0.9 }),
    )
    expect(measured.differingOutside).toBe(0)
    expect(measured.differingInside).toBeGreaterThan(0)
    expect(measured.audioEndFrame).toBe(TICKED_30_SEC) // no phase carry -> the range ends with the edit
  }, 240_000)

  test("a PCM voice re-timed by a point drag stays local in the samples (IR-D14)", async () => {
    // The shape that dominates ForestMeditation. A PCM voice's read position is derived from the
    // absolute frame index at every tick, so re-timing one segment re-aligns only that segment and
    // its neighbour — nothing accumulates past them.
    const dir = await workDir()
    const sample = await render(join(dir, "sample.wav")) // circle, as the PCM source
    expect(sample.exitCode).toBe(0)
    const measured = await measureCoverage(
      dir,
      "pcm",
      buildDiffFixture({ voiceType: 2, pcmFile: "sample.wav" }),
      buildDiffFixture({ voiceType: 2, pcmFile: "sample.wav", moveTo: 24 }),
    )
    expect(measured.differingOutside).toBe(0)
    expect(measured.differingInside).toBeGreaterThan(0)
    expect(measured.audioEndFrame).toBe(TICKED_30_SEC)
  }, 240_000)

  test("IR9.2: a PINK-NOISE schedule is now ranged too, and still byte-identical", async () => {
    // This case used to assert a REFUSAL: a pink voice reads a single global RNG, so there was no
    // way to start mid-stream. IR9.1 made the generator seekable in closed form and IR9.2 seeds the
    // filters by a short warm-up, so the answer changed — which matters, because schedules with a
    // noise voice are the common case in the owner's library, and every one of them used to fall
    // back to a full render.
    //
    // hypnosis is the real thing: a preparse generator AND a pink voice.
    // GCY3.3 (GCY-D34): фикстура лежит в git — её нет, значит путь устарел; раньше здесь стоял
    // молчаливый `return`, и тест «проходил», ничего не проверив.
    const noiseFixture = requireTrackedFixture(resolve(import.meta.dir, "../examples/hypnosis/hypnosis.gnaural"))
    const dir = await workDir()
    const fullPath = join(dir, "hyp-full.wav")
    const rangePath = join(dir, "hyp-range.wav")
    const full = await render(fullPath, undefined, noiseFixture)
    expect(full.exitCode).toBe(0)
    const ranged = await render(rangePath, [30, 60], noiseFixture)
    expect(ranged.exitCode).toBe(0)
    expect(ranged.frameCount).toBeGreaterThan(0)
    expectSameBytes(pcm(ranged.data), sliceOfFull(full.data, ranged.firstFrame, ranged.frameCount))
  }, 240_000)

  test("IR9.2: a WATER voice is still refused — its draw count is not a closed form", async () => {
    // The line has moved, not disappeared. Water and rain consume the shared generator a
    // data-dependent number of times, so the position in the stream at an arbitrary frame cannot be
    // computed; isochronic voices carry a pulse counter, a half-period flag and an envelope driven
    // by a period that moves with beatfreq. Both still take the full path.
    const dir = await workDir()
    const fixture = join(dir, "water.gnaural")
    await writeFile(
      fixture,
      '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>water</title><loops>1</loops>' +
        "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
        "<stereoswap>0</stereoswap>" +
        "<voice><id>0</id><type>5</type><description>drops</description><voice_mute>0</voice_mute>" +
        "<voice_mono>0</voice_mono><entries>" +
        '<entry duration="20" basefreq="0" beatfreq="2" volume_left="0.5" volume_right="0.5"/>' +
        '<entry duration="20" basefreq="0" beatfreq="2" volume_left="0.5" volume_right="0.5"/>' +
        "</entries></voice></gnaural>",
      "utf8",
    )
    const out = join(dir, "refused.wav")
    const child = Bun.spawn([gnauralExePath, fixture, "-o", out, "--range", "10", "20"], {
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
