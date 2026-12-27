// noise-voice NV3.1, NV3.2 — ЗАМОК: ДВИЖОК ИГРАЕТ ГОЛОС «ШУМ» (тип 8).
//
// Проверяется ЗВУК, а не формула: рендер живого Gnaural.exe меряется — наклон спектра, громкость, сходство
// ушей. Движение меряется точно: шум зависит только от id голоса и номера отсчёта (NV-D10), поэтому рендер с
// движением и рендер без него — один и тот же шум, и отношение их отсчётов и есть движение.
//
// Рендер идёт прямо в файл, мимо кэша сервера. GNAURAL_EXE подставляет прежнюю сборку: типа 8 она не знает и
// играет его бинауральным (red-before).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { computeChangedRange, frameToSec } from "./gnaural-changed-range"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { spliceWavFromRecipe, type WavSpliceChunk } from "./wav-splice"
import { VOICE_OWN_PROPS } from "../ui/composables/noise-voice"
import { VOICE_POINT_PARAMS } from "../ui/composables/voice-point-params"
import { NOISE_TYPE_INDEX } from "../ui/composables/voice-types"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled("gnaural-noise-voice.test.ts")

const SAMPLE_RATE = 44100
const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo
const TEST_TIMEOUT_MS = 120_000
const NOISE = 8
const PINK_LEGACY = 1
const FULL_SCALE = 32767

let dir = ""
let seq = 0
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "noise-voice-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

// --- фикстуры -----------------------------------------------------------------------------------

interface Point {
  readonly sec: number
  readonly flow?: number | string
  readonly rate?: number | string
  readonly width?: number | string
  readonly vol?: number
  readonly base?: number
  readonly beat?: number
  readonly depth?: number
}

interface Voice {
  readonly id?: number
  readonly type?: number
  readonly description?: string
  readonly color?: string
  readonly kind?: string
  readonly ears?: string
  readonly mute?: boolean
  readonly mono?: boolean
  readonly points: readonly Point[]
}

const attr = (aName: string, aValue: number | string | undefined): string =>
  aValue === undefined ? "" : ` ${aName}="${aValue}"`
const tag = (aName: string, aValue: string | undefined): string =>
  aValue === undefined ? "" : `<${aName}>${aValue}</${aName}>`

const entryXml = (aPoint: Point): string =>
  `<entry duration="${aPoint.sec}" basefreq="${aPoint.base ?? 0}" beatfreq="${aPoint.beat ?? 0}" volume_left="${aPoint.vol ?? 1}" volume_right="${aPoint.vol ?? 1}"` +
  `${attr("mindwave_noise_flow", aPoint.flow)}${attr("mindwave_noise_flow_rate", aPoint.rate)}${attr("mindwave_noise_width", aPoint.width)}${attr("mindwave_sam_depth", aPoint.depth)}/>`

const voiceXml = (aVoice: Voice, aEntry: (aPoint: Point) => string = entryXml): string =>
  `<voice><id>${aVoice.id ?? 0}</id><type>${aVoice.type ?? NOISE}</type><description>${aVoice.description ?? "v"}</description>` +
  `<voice_mute>${aVoice.mute === true ? 1 : 0}</voice_mute><voice_mono>${aVoice.mono === true ? 1 : 0}</voice_mono>` +
  tag("mindwave_noise_color", aVoice.color) +
  tag("mindwave_noise_flow_kind", aVoice.kind) +
  tag("mindwave_noise_flow_ears", aVoice.ears) +
  `<entries>${aVoice.points.map(aEntry).join("")}</entries></voice>`

/** Нецикличное: последняя точка нулевой длины хранит свои значения, как их пишет редактор. */
const scheduleXml = (aVoices: string, aOptions: { loops?: number; cyclic?: boolean } = {}): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>Noise</title><loops>${aOptions.loops ?? 1}</loops>` +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
  `${aOptions.cyclic === true ? "" : "<mindwave_cyclic>0</mindwave_cyclic>"}${aVoices}</gnaural>\n`

async function run(aXml: string, aArgs: (aFile: string, aOut: string) => readonly string[]): Promise<{ stdout: string; pcm: Buffer }> {
  seq += 1
  const file = join(dir, `case-${seq}.gnaural`)
  const outPath = join(dir, `out-${seq}.wav`)
  writeFileSync(file, aXml)
  const proc = Bun.spawn([gnauralExePath, ...aArgs(file, outPath)], { cwd: gnauralCwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const exitCode = await proc.exited
  if (exitCode !== 0 && !stdout.trimStart().startsWith("{")) throw new Error(`gnaural exit ${exitCode}: ${stdout}\n${stderr}`)
  if (!existsSync(outPath)) return { stdout, pcm: Buffer.alloc(0) }
  const pcm = readFileSync(outPath).subarray(WAV_HEADER_BYTES)
  rmSync(outPath) // минута стерео — 10 МБ, рендеров здесь десятки
  return { stdout, pcm }
}

const renderPcm = async (aXml: string, ...aExtra: string[]): Promise<Buffer> =>
  (await run(aXml, (aFile, aOut) => [aFile, "-o", aOut, ...aExtra])).pcm

type Ears = readonly [left: Float64Array, right: Float64Array]

function ears(aPcm: Buffer): Ears {
  const frames = Math.floor(aPcm.length / BYTES_PER_FRAME)
  const left = new Float64Array(frames)
  const right = new Float64Array(frames)
  for (let i = 0; i < frames; i += 1) {
    left[i] = aPcm.readInt16LE(i * BYTES_PER_FRAME)
    right[i] = aPcm.readInt16LE(i * BYTES_PER_FRAME + 2)
  }
  return [left, right]
}

const render = async (aVoice: Voice): Promise<Ears> => ears(await renderPcm(scheduleXml(voiceXml(aVoice))))

async function dumpVoice(aXml: string): Promise<Record<string, unknown> & { entries: Record<string, number>[] }> {
  const { stdout } = await run(aXml, (aFile) => ["--dump-schedule", aFile])
  return (JSON.parse(stdout.slice(stdout.indexOf("{"))) as { voices: (Record<string, unknown> & { entries: Record<string, number>[] })[] }).voices[0]!
}

// --- измерения ----------------------------------------------------------------------------------

const db = (aPower: number): number => 10 * Math.log10(aPower)
const meanSquare = (aX: Float64Array): number => aX.reduce((aSum, x) => aSum + x * x, 0) / aX.length

function similarity(aX: Float64Array, aY: Float64Array, aFrom = 0, aTo = aX.length): number {
  let xy = 0
  let xx = 0
  let yy = 0
  for (let i = aFrom; i < aTo; i += 1) {
    xy += aX[i]! * aY[i]!
    xx += aX[i]! * aX[i]!
    yy += aY[i]! * aY[i]!
  }
  return xy / Math.sqrt(xx * yy)
}

const FFT_SIZE = 8192

/** Спектр мощности окна Ханна на месте: быстрое преобразование Фурье по основанию 2. */
function powerSpectrum(aX: Float64Array, aFrom: number): Float64Array {
  const re = new Float64Array(FFT_SIZE)
  const im = new Float64Array(FFT_SIZE)
  for (let i = 0, j = 0; i < FFT_SIZE; i += 1) {
    re[j] = aX[aFrom + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE))
    let bit = FFT_SIZE >> 1
    while ((j & bit) !== 0) {
      j ^= bit
      bit >>= 1
    }
    j |= bit
  }
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2
    for (let k = 0; k < half; k += 1) {
      const c = Math.cos((2 * Math.PI * k) / size)
      const s = -Math.sin((2 * Math.PI * k) / size)
      for (let i = k; i < FFT_SIZE; i += size) {
        const r = re[i + half]! * c - im[i + half]! * s
        const q = re[i + half]! * s + im[i + half]! * c
        re[i + half] = re[i]! - r
        im[i + half] = im[i]! - q
        re[i] = re[i]! + r
        im[i] = im[i]! + q
      }
    }
  }
  return re.subarray(0, FFT_SIZE / 2).map((r, i) => r * r + im[i]! * im[i]!)
}

/** Плотность мощности в октавных полосах 62,5…8000 Гц, дБ. */
function octaveDensities(aX: Float64Array): number[] {
  const total = new Float64Array(FFT_SIZE / 2)
  for (let from = 0; from + FFT_SIZE <= aX.length; from += FFT_SIZE / 2) {
    powerSpectrum(aX, from).forEach((p, i) => { total[i] = total[i]! + p })
  }
  return Array.from({ length: 8 }, (_, octave) => {
    const centre = 62.5 * 2 ** octave
    const low = Math.ceil((centre / Math.SQRT2 / SAMPLE_RATE) * FFT_SIZE)
    const high = Math.floor(((centre * Math.SQRT2) / SAMPLE_RATE) * FFT_SIZE)
    return db(total.subarray(low, high + 1).reduce((aSum, p) => aSum + p, 0) / (high - low + 1))
  })
}

/** Наклон прямой через точки 0, 1, 2…, дБ на октаву. */
function slope(aValues: readonly number[]): number {
  const middle = (aValues.length - 1) / 2
  const mean = aValues.reduce((aSum, v) => aSum + v, 0) / aValues.length
  let xy = 0
  let xx = 0
  aValues.forEach((v, i) => {
    xy += (i - middle) * (v - mean)
    xx += (i - middle) ** 2
  })
  return xy / xx
}

/** Громкость по BS.1770: взвешивание K (подъём верха, срез низа), мощности обоих ушей складываются, дБ. */
function loudness(aEars: Ears): number {
  const biquad = (aX: Float64Array, b0: number, b1: number, b2: number, a1: number, a2: number): Float64Array => {
    let x1 = 0
    let x2 = 0
    let y1 = 0
    let y2 = 0
    return aX.map((x) => {
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      x2 = x1
      x1 = x
      y2 = y1
      y1 = y
      return y
    })
  }
  const power = aEars.map((aEar) => {
    let k = Math.tan((Math.PI * 1681.974450955533) / SAMPLE_RATE)
    let q = 0.7071752369554196
    let a0 = 1 + k / q + k * k
    const vh = 10 ** (3.999843853973347 / 20)
    const vb = vh ** 0.4996667741545416
    const shelf = biquad(aEar, (vh + (vb * k) / q + k * k) / a0, (2 * (k * k - vh)) / a0, (vh - (vb * k) / q + k * k) / a0,
      (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0)
    k = Math.tan((Math.PI * 38.13547087602444) / SAMPLE_RATE)
    q = 0.5003270373238773
    a0 = 1 + k / q + k * k
    return meanSquare(biquad(shelf, 1, -2, 1, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0))
  })
  return db(power[0]! + power[1]!)
}

/** Как движение убавляет звук во времени: убыль `aMoved` против `aStill` окнами по `aWindow` отсчётов, дБ. */
function gainTrack(aMoved: Float64Array, aStill: Float64Array, aWindow = 4410): number[] {
  const track: number[] = []
  for (let from = 0; from + aWindow <= aMoved.length; from += aWindow) {
    let moved = 0
    let still = 0
    for (let i = from; i < from + aWindow; i += 1) {
      moved += aMoved[i]! * aStill[i]!
      still += aStill[i]! * aStill[i]!
    }
    track.push(20 * Math.log10(moved / still))
  }
  return track
}

/** Убыль низа (до ~250 Гц) и верха (от ~5,6 кГц) по окнам спектра, дБ. */
function bandGainTracks(aMoved: Float64Array, aStill: Float64Array): { low: number[]; high: number[] } {
  const band = (aSpectrum: Float64Array, aFromHz: number, aToHz: number): number =>
    aSpectrum.subarray(Math.round((aFromHz / SAMPLE_RATE) * FFT_SIZE), Math.round((aToHz / SAMPLE_RATE) * FFT_SIZE)).reduce((aSum, p) => aSum + p, 0)
  const low: number[] = []
  const high: number[] = []
  for (let from = 0; from + FFT_SIZE <= aMoved.length; from += FFT_SIZE) {
    const moved = powerSpectrum(aMoved, from)
    const still = powerSpectrum(aStill, from)
    low.push(db(band(moved, 40, 250) / band(still, 40, 250)))
    high.push(db(band(moved, 5600, 16000) / band(still, 5600, 16000)))
  }
  return { low, high }
}

/** Переходы через середину волны: узлы — попеременно ниже 0,35 и выше 0,65 размаха, значит по одному на половину. */
function halfWaves(aTrackDb: readonly number[], aDepthDb: number): number {
  let count = 0
  for (let i = 1; i < aTrackDb.length; i += 1) {
    if (aTrackDb[i - 1]! > -aDepthDb / 2 !== aTrackDb[i]! > -aDepthDb / 2) count += 1
  }
  return count
}

const least = (aValues: Iterable<number>): number => { let m = Infinity; for (const v of aValues) m = Math.min(m, v); return m }
const most = (aValues: Iterable<number>): number => { let m = -Infinity; for (const v of aValues) m = Math.max(m, v); return m }

const MINUTE: readonly Point[] = [{ sec: 60 }]
const COLORS = ["white", "pink", "brown"] as const

describe.if(HAS_EXE)("движок: голос «Шум»", () => {
  test("цвет: наклон спектра 0, −3 и −6 дБ на октаву; громкость цветов равна, уровень — по NV-D7", async () => {
    const sounds = await Promise.all(COLORS.map((color) => render({ color, points: MINUTE })))
    const slopes = sounds.map(([left]) => slope(octaveDensities(left)))
    ;[0, -3, -6].forEach((expected, i) => expect(Math.abs(slopes[i]! - expected)).toBeLessThan(0.7))

    const loud = sounds.map(loudness)
    expect(most(loud) - least(loud)).toBeLessThan(0.5)
    ;[-25.9, -22.4, -16].forEach((expected, i) => {
      for (const ear of sounds[i]!) expect(Math.abs(db(meanSquare(ear) / FULL_SCALE ** 2) - expected)).toBeLessThan(0.3)
    })
    // Запас пикам коричневого: ни один отсчёт не упёрся в потолок.
    for (const pair of sounds) for (const ear of pair) expect(most(ear.map(Math.abs))).toBeLessThan(FULL_SCALE)
  }, TEST_TIMEOUT_MS)

  test("ширина 0, 50 и 100 %: сходство ушей 1, 0,71 и 0, громкость каждого уха прежняя", async () => {
    const sounds = await Promise.all([0, 50, 100].map((width) => render({ points: [{ sec: 60, width }] })))
    ;[1, Math.SQRT1_2, 0].forEach((expected, i) => {
      expect(Math.abs(similarity(sounds[i]![0], sounds[i]![1]) - expected)).toBeLessThan(0.05)
    })
    expect(sounds[0]![0]).toEqual(sounds[0]![1])
    const powers = sounds.flatMap((pair) => pair.map((ear) => db(meanSquare(ear))))
    expect(most(powers) - least(powers)).toBeLessThan(0.5)
  }, TEST_TIMEOUT_MS)

  test("ширина между точками меняется линейно", async () => {
    const [left, right] = await render({ color: "white", points: [{ sec: 60, width: 0 }, { sec: 0, width: 100 }] })
    const step = 4 * SAMPLE_RATE
    for (let from = 0; from + step <= left.length; from += step) {
      const width = (from + step / 2) / (60 * SAMPLE_RATE)
      expect(Math.abs(similarity(left, right, from, from + step) - Math.cos((width * Math.PI) / 2))).toBeLessThan(0.05)
    }
  }, TEST_TIMEOUT_MS)

  test("движение 0 — громкость ровная; 100 — размах своего вида: «Громкость» не меняет яркость, «Яркость» не меняет низ", async () => {
    const sound = (kind: string, flow: number): Promise<Ears> => render({ color: "white", kind, points: [{ sec: 60, flow }] })
    const [still, loud, bright, both] = await Promise.all([sound("both", 0), sound("loudness", 100), sound("brightness", 100), sound("both", 100)])

    // Без движения уровень уха за секунду не уходит от среднего: у белого это разброс самого шума.
    const levels = Array.from({ length: 60 }, (_, sec) => db(meanSquare(still[0].subarray(sec * SAMPLE_RATE, (sec + 1) * SAMPLE_RATE))))
    expect(most(levels) - least(levels)).toBeLessThan(0.3)

    const loudBands = bandGainTracks(loud[0], still[0])
    loudBands.low.forEach((low, i) => expect(Math.abs(low - loudBands.high[i]!)).toBeLessThan(0.3))
    const depth = gainTrack(loud[0], still[0])
    expect(least(depth)).toBeGreaterThan(-6.01)
    expect(least(depth)).toBeLessThan(-5)
    expect(most(depth)).toBeLessThan(0.01)
    expect(most(depth)).toBeGreaterThan(-1)

    const brightBands = bandGainTracks(bright[0], still[0])
    for (const low of brightBands.low) expect(Math.abs(low)).toBeLessThan(0.5)
    expect(least(brightBands.high)).toBeGreaterThan(-12.1)
    expect(least(brightBands.high)).toBeLessThan(-9)

    const bothBands = bandGainTracks(both[0], still[0])
    bothBands.low.forEach((low, i) => {
      expect(Math.abs(low - loudBands.low[i]! - brightBands.low[i]!)).toBeLessThan(0.2)
      expect(Math.abs(bothBands.high[i]! - loudBands.high[i]! - brightBands.high[i]!)).toBeLessThan(0.2)
    })
  }, TEST_TIMEOUT_MS)

  test("движение между точками растёт линейно: половина движения — половина убыли в децибелах", async () => {
    const sound = (...points: Point[]): Promise<Ears> => render({ kind: "loudness", points })
    const [still, full, ramp] = await Promise.all([
      sound({ sec: 60, flow: 0 }), sound({ sec: 60, flow: 100 }), sound({ sec: 60, flow: 0 }, { sec: 0, flow: 100 }),
    ])
    const whole = gainTrack(full[0], still[0])
    gainTrack(ramp[0], still[0]).forEach((gain, i, all) => {
      expect(Math.abs(gain - (whole[i]! * (i + 0.5)) / all.length)).toBeLessThan(0.02)
    })
  }, TEST_TIMEOUT_MS)

  test("скорость: волн в минуту столько, сколько задано, и между точками она меняется", async () => {
    const waves = async (aSec: number, ...points: Point[]): Promise<number[]> => {
      const [moved, still] = await Promise.all([100, 0].map((flow) => render({ kind: "loudness", points: points.map((p) => ({ ...p, flow })) })))
      const track = gainTrack(moved![0], still![0])
      const half = track.length / 2
      expect(moved![0].length).toBeGreaterThanOrEqual(aSec * SAMPLE_RATE)
      return [halfWaves(track, 6), halfWaves(track.slice(0, half), 6)]
    }
    const [slow, middle, fast, ramp] = await Promise.all([
      waves(180, { sec: 180, rate: 1 }), waves(60, { sec: 60, rate: 7.5 }), waves(60, { sec: 60, rate: 30 }),
      waves(60, { sec: 60, rate: 5 }, { sec: 0, rate: 25 }),
    ])
    // Половин волны вдвое больше, чем волн; крайняя может остаться за концом записи.
    expect(Math.abs(slow![0]! - 6)).toBeLessThanOrEqual(1)
    expect(Math.abs(middle![0]! - 15)).toBeLessThanOrEqual(1)
    expect(Math.abs(fast![0]! - 60)).toBeLessThanOrEqual(1)
    // 5 → 25 за минуту: в первой половине в среднем 10 волн в минуту, за всю — 15.
    expect(Math.abs(ramp![0]! - 30)).toBeLessThanOrEqual(1)
    expect(Math.abs(ramp![1]! - 10)).toBeLessThanOrEqual(1)
  }, TEST_TIMEOUT_MS)

  test("общая волна в ушах одна, отдельные независимы (NV-D24, NV-D27)", async () => {
    const tracks = async (aEars: string | undefined): Promise<Float64Array[]> => {
      // Ширина 0: шум в ушах один и тот же, и разница между ними — только движение.
      const [moved, still] = await Promise.all([100, 0].map((flow) => render({ kind: "loudness", ears: aEars, points: [{ sec: 180, flow, rate: 30, width: 0 }] })))
      return [0, 1].map((ear) => {
        const track = gainTrack(moved![ear]!, still![ear]!)
        const mean = track.reduce((aSum, v) => aSum + v, 0) / track.length
        return Float64Array.from(track, (v) => v - mean)
      })
    }
    const [common, separate] = await Promise.all([tracks("common"), tracks("separate")])
    expect(common![0]).toEqual(common![1]!)
    expect(Math.abs(similarity(separate![0]!, separate![1]!))).toBeLessThan(0.25)
  }, TEST_TIMEOUT_MS)

  test("ничто не щёлкает: движение идёт мелкими шагами, на сетке 65536 и на границе петли скачка нет", async () => {
    // Самый быстрый ход: 30 волн в минуту.
    const at = (flow: number): Voice => ({ kind: "loudness", points: [{ sec: 30, flow, rate: 30 }] })
    const [moved, still] = await Promise.all([render(at(100)), render(at(0))])
    const fine = gainTrack(moved[0].subarray(0, 30 * SAMPLE_RATE), still[0], 160)
    // 0,07 дБ за 10 тактов управления — 0,007 дБ на такт; остаток даёт округление до целого.
    expect(most(fine.slice(1).map((v, i) => Math.abs(v - fine[i]!)))).toBeLessThan(0.15)

    // Коричневый шум — прежний отсчёт, чуть осевший, плюс новое случайное число. Числа равномерны, поэтому эта
    // добавка не бывает больше √3 своего среднего размаха, а он выводится из уровня (−16 дБ). Скачок состояния
    // фильтра — на сетке или на границе петли — вышел бы за этот предел: сам звук в 13 раз больше добавки.
    const pole = Math.exp((-2 * Math.PI * 20) / SAMPLE_RATE)
    const limit = FULL_SCALE * 10 ** (-16 / 20) * Math.sqrt(3 * (1 - pole * pole))
    const largestAddition = (aEar: Float64Array): number => most(aEar.subarray(1).map((v, i) => Math.abs(v - pole * aEar[i]!)))
    const narrow = (sec: number): Voice => ({ color: "brown", points: [{ sec, width: 0 }] })
    const [whole, looped] = await Promise.all([
      render(narrow(20)), renderPcm(scheduleXml(voiceXml(narrow(1)), { loops: 20, cyclic: true })).then(ears),
    ].map(async (aSound) => (await aSound)[0].slice(0, 20 * SAMPLE_RATE)))
    expect(looped!.length).toBe(20 * SAMPLE_RATE)
    for (const sound of [whole!, looped!]) {
      expect(largestAddition(sound)).toBeLessThan(limit + 1)
      expect(largestAddition(sound)).toBeGreaterThan(limit * 0.99)
    }
    // Петли не повторяют друг друга (NV-D11): это продолжение того же шума, а не он же с начала.
    expect(looped!.every((v, i) => v === whole![i])).toBe(true)
    expect(Math.abs(similarity(looped!.slice(0, SAMPLE_RATE), looped!.slice(SAMPLE_RATE, 2 * SAMPLE_RATE)))).toBeLessThan(0.5)
  }, TEST_TIMEOUT_MS)

  test("голоса независимы; голос в миксе — тот же звук, что в соло; прежний шум рядом не меняется", async () => {
    const points: readonly Point[] = [{ sec: 20, vol: 0.4, flow: 60, rate: 12, width: 80 }]
    const first: Voice = { id: 1, points }
    const second: Voice = { id: 2, points }
    const legacy: Voice = { id: 3, type: PINK_LEGACY, points: [{ sec: 20, vol: 0.4 }] }
    const [solo1, solo2, legacyAlone, mix] = await Promise.all([[first], [second], [legacy], [first, second, legacy]].map(async (aVoices) =>
      ears(await renderPcm(scheduleXml(aVoices.map((v) => voiceXml(v)).join(""))))))
    expect(Math.abs(similarity(solo1![0], solo2![0]))).toBeLessThan(0.02)
    for (const ear of [0, 1] as const) {
      let worst = 0
      for (let i = 0; i < mix![ear].length; i += 1) {
        worst = Math.max(worst, Math.abs(mix![ear][i]! - solo1![ear][i]! - solo2![ear][i]! - legacyAlone![ear][i]!))
      }
      expect(worst).toBeLessThanOrEqual(2) // три округления до целого против одного
    }
    // Заглушённый сосед ничего не добавляет и ничего не сдвигает.
    const besideMuted = await renderPcm(scheduleXml(voiceXml({ ...first, mute: true }) + voiceXml(legacy)))
    expect(ears(besideMuted)).toEqual(legacyAlone!)
  }, TEST_TIMEOUT_MS)

  test("нет значения, пусто или не читается — умолчание; число за границами — граница", async () => {
    const pcm = (aPoint: Omit<Point, "sec">, aVoice: Omit<Voice, "points"> = {}): Promise<Buffer> =>
      renderPcm(scheduleXml(voiceXml({ ...aVoice, points: [{ sec: 12, flow: 100, ...aPoint }] })))
    const same = async (aLeft: Promise<Buffer>, aRight: Promise<Buffer>): Promise<boolean> => {
      const [left, right] = await Promise.all([aLeft, aRight])
      return left.length > SAMPLE_RATE && left.equals(right)
    }
    const defaults = pcm({ rate: 7.5, width: 100 }, { color: "pink", kind: "both", ears: "common" })
    expect(await same(pcm({}), defaults)).toBe(true)
    expect(await same(pcm({ rate: "", width: "abc" }), defaults)).toBe(true)
    expect(await same(pcm({}, { color: "green", kind: "", ears: "BOTH" }), defaults)).toBe(true)
    expect(await same(pcm({}, { color: " pink\n" }), defaults)).toBe(true)
    expect(await same(pcm({ flow: undefined }), pcm({ flow: 0 }))).toBe(true)
    expect(await same(pcm({ flow: 130, rate: 45, width: 170 }), pcm({ flow: 100, rate: 30, width: 100 }))).toBe(true)
    expect(await same(pcm({ flow: 70, rate: 0, width: -5 }), pcm({ flow: 70, rate: 1, width: 0 }))).toBe(true)
    // Без этого равенства выше проходили бы и у движка, который ничего из этого не читает.
    for (const other of [pcm({ flow: 50 }), pcm({ rate: 9 }), pcm({ width: 90 }), pcm({}, { color: "white" }), pcm({}, { kind: "loudness" }), pcm({}, { ears: "separate" })]) {
      expect(await same(other, defaults)).toBe(false)
    }
  }, TEST_TIMEOUT_MS)

  test("«Моно» в файле играется как есть: среднее ушей", async () => {
    const [stereo, mono] = await Promise.all([false, true].map((flag) => render({ mono: flag, points: [{ sec: 5 }] })))
    expect(mono![0]).toEqual(mono![1])
    expect(meanSquare(mono![0])).toBeGreaterThan(1) // тишина прошла бы все сравнения ниже
    mono![0].forEach((v, i) => { if (Math.abs(v - (stereo![0][i]! + stereo![1][i]!) / 2) > 1.01) throw new Error(`кадр ${i}`) })
  }, TEST_TIMEOUT_MS)

  test("голос из stdin берёт цвет, движение, скорость и ширину своего <entry> (NV-D21)", async () => {
    const voice: Voice = { color: "brown", kind: "loudness", ears: "separate", points: [{ sec: 12, flow: 80, rate: 20, width: 30, vol: 0.5 }] }
    const external = voiceXml(voice, (aPoint) => entryXml({ ...aPoint, sec: 0 }).replace("<entry ", '<entry type="external" input="stdin" '))
    const [fromStdin, scheduled] = await Promise.all([renderPcm(scheduleXml(external), "--fallback-duration", "10"), renderPcm(scheduleXml(voiceXml(voice)))])
    expect(fromStdin.length).toBe(10 * SAMPLE_RATE * BYTES_PER_FRAME)
    expect(meanSquare(ears(fromStdin)[0])).toBeGreaterThan(1)
    expect(fromStdin.equals(scheduled.subarray(0, fromStdin.length))).toBe(true)
  }, TEST_TIMEOUT_MS)

  test("дамп: поля «Шума» есть только у «Шума» и уже в границах; чужому типу атрибуты и теги ничего не меняют", async () => {
    const points: Point[] = [{ sec: 3, flow: 40, rate: 12, width: 70 }, { sec: 3 }, { sec: 3, flow: 200, rate: 0.5, width: -1 }]
    const xml = (aType: number, aPoints: readonly Point[], aVoice: Omit<Voice, "points"> = {}): string =>
      scheduleXml(voiceXml({ ...aVoice, type: aType, points: aPoints }), { cyclic: true })
    const voice = await dumpVoice(xml(NOISE, points, { color: "brown", kind: "blue" }))
    expect([voice.type, voice.typeIndex]).toEqual(["noise", NOISE])
    expect([voice.noiseColor, voice.noiseFlowKind, voice.noiseFlowEars]).toEqual(["brown", "both", "common"])
    expect(voice.entries.map((e) => [e.noiseFlowStart, e.noiseFlowEnd, e.noiseFlowRateStart, e.noiseFlowRateEnd, e.noiseWidthStart, e.noiseWidthEnd]))
      .toEqual([[40, 0, 12, 7.5, 70, 100], [0, 100, 7.5, 1, 100, 0], [100, 40, 1, 12, 0, 70]])

    const plain = points.map(({ sec }) => ({ sec }))
    for (const type of [0, PINK_LEGACY, 7]) {
      const foreign = await dumpVoice(xml(type, points, { color: "brown", kind: "both", ears: "separate" }))
      expect(JSON.stringify(foreign)).not.toContain("noiseF")
      expect(foreign).toEqual(await dumpVoice(xml(type, plain)))
    }
    // Девятый тип движку незнаком и играется бинауральным, как и прежде всё незнакомое.
    expect((await dumpVoice(xml(9, plain))).type).toBe("binaural")
  }, TEST_TIMEOUT_MS)

  test("--validate-strict: отсутствие допустимо, остальное названо, и только у «Шума»", async () => {
    const issues = async (aVoice: Omit<Voice, "points">, aPoint: Omit<Point, "sec"> = {}): Promise<string[]> => {
      const { stdout } = await run(scheduleXml(voiceXml({ ...aVoice, points: [{ sec: 3, ...aPoint }, { sec: 0 }] })), (aFile) => ["--validate-strict", aFile])
      const report = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { issues: { code: string; attr?: string; value?: string; entryIndex: number }[] }
      return report.issues.map((i) => `${i.code} ${i.attr} ${i.value} ${i.entryIndex}`)
    }
    expect(await issues({})).toEqual([])
    for (const color of COLORS) expect(await issues({ color, kind: "loudness", ears: "separate" }, { flow: 100, rate: 1, width: 0 })).toEqual([])
    expect(await issues({ color: "green", kind: "", ears: "Common" })).toEqual([
      "unknown-value mindwave_noise_color green -1", "unknown-value mindwave_noise_flow_kind  -1", "unknown-value mindwave_noise_flow_ears Common -1",
    ])
    expect(await issues({}, { flow: 101, rate: 0.5, width: "abc" })).toEqual([
      "above-maximum mindwave_noise_flow 101 0", "below-minimum mindwave_noise_flow_rate 0.5 0", "attr-not-a-number mindwave_noise_width abc 0",
    ])
    expect(await issues({ type: 0, color: "green" }, { flow: 101 })).toEqual([])
  }, TEST_TIMEOUT_MS)
})

// --- NV3.2: параллельный рендер и рендер с середины --------------------------------------------------

const GRID = 65536
const LEAD: readonly Point[] = [
  { sec: 5, vol: 0.2, flow: 100, rate: 30, width: 0, base: 200, beat: 4, depth: 30 },
  { sec: 6, vol: 0.1, flow: 20, rate: 3.3, width: 100, base: 260.5, beat: 7.25, depth: 180 },
  { sec: 5, vol: 0.25, flow: 75.5, rate: 17, width: 41, base: 180, beat: 0.7, depth: 0 },
  { sec: 6, vol: 0.15, flow: 60, rate: 1, width: 80, base: 331.7, beat: 10, depth: 95.5 },
]
/** Кончается на 9-й секунде, пока остальные звучат: после конца голос замирает (NP-D40). */
const SHORT: readonly Point[] = [{ sec: 4, vol: 0.2, flow: 90, rate: 12, width: 60 }, { sec: 5, vol: 0.1, flow: 40, rate: 25, width: 100 }]

/** «Шум» всех трёх цветов, общая волна и отдельные; с ним бинауральный, SAM и PCM — всё, что берёт параллельный путь. */
const mixXml = (aLead: readonly Point[] = LEAD, ...aMore: Voice[]): string => {
  const voices: Voice[] = [
    { color: "white", points: aLead }, { color: "pink", ears: "separate", points: LEAD }, { color: "brown", kind: "brightness", points: SHORT },
    { type: 0, points: LEAD }, { type: 7, points: LEAD }, { type: 2, description: "clip.wav", points: LEAD }, ...aMore,
  ]
  return scheduleXml(voices.map((voice, id) => voiceXml({ ...voice, id })).join(""), { cyclic: true })
}

interface Rendered {
  readonly path: string
  readonly pcm: Buffer
  readonly firstFrame: number
  /** Счёт единиц работы в итоговой строке пульса: у последовательного пути — по одной на кусок в 4096 кадров. */
  readonly serial: number
}

/** `aThreads` задан явно: 1 — последовательный путь, 4 — параллельный, если расписание его берёт. */
async function renderMix(aXml: string, aThreads: number, aFrames?: readonly [number, number]): Promise<Rendered> {
  seq += 1
  const file = join(dir, `mix-${seq}.gnaural`)
  const path = join(dir, `mix-${seq}.wav`)
  writeFileSync(file, aXml)
  const range = aFrames === undefined ? [] : ["--range", ...aFrames.map((frame) => String(frameToSec(frame)))]
  const proc = Bun.spawn([gnauralExePath, file, "-o", path, ...range], {
    cwd: gnauralCwd, env: { ...process.env, GNAURAL_RENDER_THREADS: String(aThreads) }, stdout: "pipe", stderr: "pipe",
  })
  const stdout = await new Response(proc.stdout).text()
  if ((await proc.exited) !== 0) throw new Error(`gnaural: ${stdout}\n${await new Response(proc.stderr).text()}`)
  return {
    path,
    pcm: readFileSync(path).subarray(WAV_HEADER_BYTES),
    firstFrame: Number(/Range: firstFrame=(\d+)/.exec(stdout)?.[1] ?? 0),
    serial: Number(/^Pulse: stage=end .* serial=(\d+) /m.exec(stdout)?.[1] ?? Number.NaN),
  }
}

/** Первый разошедшийся кадр; -1 — равны. */
function firstDifference(aA: Buffer, aB: Buffer): number {
  if (aA.length !== aB.length) return Math.min(aA.length, aB.length) / BYTES_PER_FRAME
  if (aA.equals(aB)) return -1
  let at = 0
  while (aA[at] === aB[at]) at += 1
  return Math.floor(at / BYTES_PER_FRAME)
}

const sec = (aSeconds: number): number => Math.round(aSeconds * SAMPLE_RATE)

/** Внутри отрезка, на точке, до, на и после границы сетки, после конца короткого голоса, до конца записи. */
const WINDOWS: readonly (readonly [number, number])[] = [
  [sec(2.3), sec(4.1)], [sec(5), sec(8)], [5 * GRID - 16, 6 * GRID + 16], [5 * GRID, 6 * GRID], [5 * GRID + 16, 7 * GRID - 16],
  [sec(8.5), sec(9.5)], [sec(12.7), sec(15)], [sec(16), sec(30)],
]

async function expectWindowsMatch(aXml: string, aFull: Buffer): Promise<void> {
  const parts = await Promise.all(WINDOWS.map((window) => renderMix(aXml, 4, window)))
  parts.forEach((part, i) => {
    const from = part.firstFrame * BYTES_PER_FRAME
    expect(part.pcm.length).toBeGreaterThan(SAMPLE_RATE)
    expect(`${WINDOWS[i]}: ${firstDifference(part.pcm, aFull.subarray(from, from + part.pcm.length))}`).toBe(`${WINDOWS[i]}: -1`)
  })
}

describe.if(HAS_EXE)("движок: «Шум» в параллельном рендере и с середины (NV3.2)", () => {
  beforeAll(async () => {
    const clip = await run(scheduleXml(voiceXml({ type: 0, points: [{ sec: 3, base: 300, beat: 6, vol: 0.5 }] }), { cyclic: true }), (aFile, aOut) => [aFile, "-o", aOut])
    const header = Buffer.alloc(WAV_HEADER_BYTES)
    header.write("RIFF", 0)
    header.writeUInt32LE(36 + clip.pcm.length, 4)
    header.write("WAVEfmt ", 8)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(2, 22)
    header.writeUInt32LE(SAMPLE_RATE, 24)
    header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_FRAME, 28)
    header.writeUInt16LE(BYTES_PER_FRAME, 32)
    header.writeUInt16LE(16, 34)
    header.write("data", 36)
    header.writeUInt32LE(clip.pcm.length, 40)
    writeFileSync(join(dir, "clip.wav"), Buffer.concat([header, clip.pcm]))
  })

  test("параллельный путь берёт «Шум» и совпадает с последовательным байт в байт; рендер с середины равен своему куску", async () => {
    const xml = mixXml()
    const [sequential, parallel] = await Promise.all([1, 4].map((threads) => renderMix(xml, threads)))
    const chunks = Math.ceil(sequential!.pcm.length / BYTES_PER_FRAME / 4096)
    // Путь доказан счётом единиц работы: молчаливый отказ от параллельного пути равенство дал бы сам собой.
    expect(sequential!.serial).toBeGreaterThanOrEqual(chunks)
    expect(parallel!.serial).toBeLessThan(chunks)
    expect(firstDifference(parallel!.pcm, sequential!.pcm)).toBe(-1)
    await expectWindowsMatch(xml, sequential!.pcm)
  }, TEST_TIMEOUT_MS)

  test("рядом с прежним шумом (последовательное окно) рендер с середины тоже точен", async () => {
    const xml = mixXml(LEAD, { type: PINK_LEGACY, points: LEAD })
    await expectWindowsMatch(xml, (await renderMix(xml, 4)).pcm)
  }, TEST_TIMEOUT_MS)

  test("заплатка после правки движения, ширины, скорости и переноса точки равна полному рендеру", async () => {
    const edit = (aIndex: number, aPatch: Partial<Point>, aPoints: readonly Point[] = LEAD): Point[] =>
      aPoints.map((point, i) => (i === aIndex ? { ...point, ...aPatch } : point))
    const even = LEAD.map((point) => ({ ...point, rate: 11 }))
    const cases: readonly (readonly [name: string, before: readonly Point[], after: readonly Point[], toEnd: boolean])[] = [
      ["движение", LEAD, edit(2, { flow: 5 }), false],
      ["ширина", LEAD, edit(2, { width: 97 }), false],
      ["скорость", LEAD, edit(2, { rate: 29 }), true],
      ["перенос точки при ровной скорости", even, edit(1, { sec: 4 }, edit(2, { sec: 7 }, even)), false],
    ]
    await Promise.all(cases.map(async ([name, beforePoints, afterPoints, toEnd], index) => {
      const beforeXml = mixXml(beforePoints)
      const afterXml = mixXml(afterPoints)
      const changed = computeChangedRange(beforeXml, afterXml)
      if (changed.kind !== "range") throw new Error(`${name}: ожидался диапазон, получен ${changed.kind}`)
      const [before, truth, parts] = await Promise.all([
        renderMix(beforeXml, 4), renderMix(afterXml, 1),
        Promise.all(changed.audioIntervals.map((aInterval) => renderMix(afterXml, 4, [aInterval.startFrame, aInterval.endFrame]))),
      ])
      const chunks: WavSpliceChunk[] = parts.map((part) => ({ path: part.path, firstFrame: part.firstFrame, frameCount: part.pcm.length / BYTES_PER_FRAME }))
      // Скорость двигает волну до конца записи (NV-D25), остальное кончается вместе со своими отрезками.
      const lastSec = Math.max(...chunks.map((c) => (c.firstFrame + c.frameCount) / SAMPLE_RATE))
      expect(`${name}: ${lastSec > 21.9}`).toBe(`${name}: ${toEnd}`)
      const patched = join(dir, `patched-${index}.wav`)
      await spliceWavFromRecipe({ previousWavPath: before.path, chunks }, patched)
      expect(`${name}: ${firstDifference(truth.pcm, before.pcm) >= 0}`).toBe(`${name}: true`)
      expect(`${name}: ${firstDifference(readFileSync(patched).subarray(WAV_HEADER_BYTES), truth.pcm)}`).toBe(`${name}: -1`)
    }))
  }, TEST_TIMEOUT_MS)
})

test("значения, границы и умолчания «Шума» в паскале и в TS совпадают (NV-D13, NV-D26)", () => {
  const source = readFileSync(resolve(import.meta.dir, "../cli/core/GnauralNoiseVoice.pas"), "utf8")
  const find = (aPattern: RegExp): string => {
    const found = aPattern.exec(source)?.[1]
    if (found === undefined) throw new Error(`${aPattern} not found in GnauralNoiseVoice.pas`)
    return found
  }
  const constant = (aName: string): number => Number(find(new RegExp(`\\b${aName}\\s*=\\s*([0-9.]+)\\s*;`)))
  const list = (aText: string): string[] => aText.split(",").map((aItem) => aItem.trim().replaceAll("'", ""))

  const params = VOICE_POINT_PARAMS.filter((aParam) => aParam.typeIndex === NOISE_TYPE_INDEX)
  expect(params.map((aParam) => aParam.attribute)).toEqual(["mindwave_noise_flow", "mindwave_noise_flow_rate", "mindwave_noise_width"])
  for (const param of params) {
    const prefix = param.attribute.replace("mindwave_", "").toUpperCase()
    expect([constant(`${prefix}_MIN`), constant(`${prefix}_MAX`), constant(`${prefix}_DEFAULT`)]).toEqual([param.min, param.max, param.defaultValue])
  }

  const props = VOICE_OWN_PROPS.filter((aProp) => aProp.typeIndex === NOISE_TYPE_INDEX)
  expect(props.length).toBe(3)
  for (const prop of props) {
    const prefix = prop.tag.replace("mindwave_", "").toUpperCase()
    const type = find(new RegExp(`${prefix}_NAMES\\s*:\\s*array\\[(\\w+)\\]`))
    const names = list(find(new RegExp(`${prefix}_NAMES[^;=]*=\\s*\\(([^)]*)\\)`)))
    const symbols = list(find(new RegExp(`\\b${type}\\s*=\\s*\\(([^)]*)\\)`)))
    expect(names).toEqual([...prop.values])
    expect(names[symbols.indexOf(find(new RegExp(`\\b${prefix}_DEFAULT\\s*=\\s*(\\w+)`)))]).toBe(prop.defaultValue)
  }
})
