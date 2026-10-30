// ЗАМКИ pcm-viz PCV1.1 (PCV-D3): СВОДКА АУДИОФРАГМЕНТА PCM-ГОЛОСА — `clip-summary.ts`.
//
// Три слоя.
//   1. Расчёт (`computeClipSummaryData`) на синтетике в формате выхода движка (44100/16/стерео): RMS,
//      пики и центроид — против ФОРМУЛЫ, а не против самого себя. Допуски выведены, не подобраны:
//        · RMS — ошибка квантования 16 бит: |‖x+e‖ − ‖x‖| ≤ ‖e‖, а |e| ≤ ½ LSB, то есть RMS не дальше
//          ½/32768 от формулы (ведро вмещает целое число периодов — RMS синуса ровно A/√2);
//        · пик — синус дискретизирован: ближайший отсчёт к вершине отстоит от неё не больше чем на
//          полкадра, значит max ≥ A·cos(π·f/fs) − ½ LSB;
//        · центроид — полбина БПФ (fs/N/2): энергия тона после окна лежит в главном лепестке, и его
//          взвешенное среднее не уходит от частоты тона дальше половины бина.
//   2. Служба (`createClipSummaryService`) с подставным конвертером: кэш на диске (повтор и новый
//      экземпляр — «перезапуск» — не зовут движок), одновременные запросы — одна конвертация, смена
//      содержимого — новая ревизия, отказ — `{ok:false, reason}`, запись в манифест кэша.
//   Уровень и тембр — только слышимое (владелец 2026-10-30): сдвиг нуля и тоны ниже 20 Гц не входят
//   в RMS и центроид; пики сырые.
//   3. Настоящий движок (exe-замок, GCY-D34): 24-битный wav — отказ текстом движка; моно 22050 Гц —
//      два равных канала и длительность исходника.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AudioCacheManifest } from "./audio-cache-manifest"
import { createAudioRenderer } from "./audio-render"
import {
  CLIP_SUMMARY_BUCKET_FRAMES,
  CLIP_SUMMARY_FFT_SIZE,
  CLIP_SUMMARY_SAMPLE_RATE,
  computeClipSummaryData,
  createClipSummaryService,
} from "./clip-summary"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { CLIP_SUMMARY_PEAK_STRIDE, decodeClipSummaryPeaks, type AudioClipSummary } from "./protocol"

const canRunEngine = gnauralExeLocksEnabled("clip-summary.test.ts")

const root = mkdtempSync(join(tmpdir(), "pcv11-clip-summary-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const FS = CLIP_SUMMARY_SAMPLE_RATE
const LSB = 1 / 32768
const HALF_BIN_HZ = FS / CLIP_SUMMARY_FFT_SIZE / 2

/** Отсчёт в долях шкалы → int16, как его пишет любой 16-битный писатель (округление, насыщение). */
const toInt16 = (aValue: number): number => Math.max(-32768, Math.min(32767, Math.round(aValue * 32768)))

/** Чередующиеся стерео-отсчёты int16 из двух генераторов (кадр → доля шкалы). */
const stereo = (aFrames: number, aLeft: (i: number) => number, aRight: (i: number) => number): Int16Array => {
  const samples = new Int16Array(aFrames * 2)
  for (let i = 0; i < aFrames; i++) {
    samples[i * 2] = toInt16(aLeft(i))
    samples[i * 2 + 1] = toInt16(aRight(i))
  }
  return samples
}

const sine = (aAmplitude: number, aHz: number) => (i: number): number => aAmplitude * Math.sin(2 * Math.PI * aHz * i / FS)

interface WavSpec {
  readonly channels: number
  readonly rate: number
  readonly bits: 16 | 24
  readonly frames: number
  readonly sample: (aFrame: number, aChannel: number) => number
}

/** Минимальный PCM wav: заголовок 44 байта, данные little-endian. */
const writeWav = (aPath: string, aSpec: WavSpec): void => {
  const bytesPerSample = aSpec.bits / 8
  const dataBytes = aSpec.frames * aSpec.channels * bytesPerSample
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write("RIFF", 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write("WAVE", 8)
  buf.write("fmt ", 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(aSpec.channels, 22)
  buf.writeUInt32LE(aSpec.rate, 24)
  buf.writeUInt32LE(aSpec.rate * aSpec.channels * bytesPerSample, 28)
  buf.writeUInt16LE(aSpec.channels * bytesPerSample, 32)
  buf.writeUInt16LE(aSpec.bits, 34)
  buf.write("data", 36)
  buf.writeUInt32LE(dataBytes, 40)
  let offset = 44
  const full = aSpec.bits === 16 ? 32768 : 8388608
  for (let f = 0; f < aSpec.frames; f++) {
    for (let c = 0; c < aSpec.channels; c++) {
      const v = Math.max(-full, Math.min(full - 1, Math.round(aSpec.sample(f, c) * full)))
      buf.writeIntLE(v, offset, bytesPerSample)
      offset += bytesPerSample
    }
  }
  writeFileSync(aPath, buf)
}

/** Стерео 44100/16 — формат выхода движка; подставной конвертер отдаёт такой файл как есть. */
const writeEngineWav = (aPath: string, aFrames: number, aLeft: (i: number) => number, aRight: (i: number) => number): void =>
  writeWav(aPath, { channels: 2, rate: FS, bits: 16, frames: aFrames, sample: (f, c) => (c === 0 ? aLeft(f) : aRight(f)) })

describe("PCV1.1 расчёт сводки — против формулы", () => {
  test("ведро — 2205 кадров (период 20 Гц), окно БПФ — 8192 (главный лепесток Ханна ≤ 20 Гц): решение владельца 2026-10-30", () => {
    expect(CLIP_SUMMARY_BUCKET_FRAMES).toBe(FS / 20)
    expect(CLIP_SUMMARY_FFT_SIZE).toBe(8192)
    // Полуширина главного лепестка окна Ханна — 2 бина; при 8192 она не шире 20 Гц, при 4096 — шире.
    expect(2 * FS / CLIP_SUMMARY_FFT_SIZE).toBeLessThanOrEqual(20)
    expect(2 * FS / (CLIP_SUMMARY_FFT_SIZE / 2)).toBeGreaterThan(20)
  })

  test("синус 1000 Гц, A=0.5 в левом канале, тишина в правом: RMS = A/√2, пики ±A, центроид = 1000 Гц", () => {
    const A = 0.5
    const HZ = 1000 // 50 периодов на ведро — RMS ведра ровно A/√2
    const buckets = 6
    const data = computeClipSummaryData(stereo(buckets * CLIP_SUMMARY_BUCKET_FRAMES, sine(A, HZ), () => 0))
    expect(data.frameCount).toBe(buckets * CLIP_SUMMARY_BUCKET_FRAMES)
    expect(data.bucketCount).toBe(buckets)
    const peakFloor = A * Math.cos(Math.PI * HZ / FS) - LSB / 2
    for (let b = 0; b < buckets; b++) {
      const [minL, maxL, rmsL, minR, maxR, rmsR] = data.peaks.subarray(b * 6, b * 6 + 6)
      expect(Math.abs(rmsL! - A / Math.SQRT2)).toBeLessThanOrEqual(LSB / 2)
      expect(maxL!).toBeGreaterThanOrEqual(peakFloor)
      expect(maxL!).toBeLessThanOrEqual(A + LSB / 2)
      expect(-minL!).toBeGreaterThanOrEqual(peakFloor)
      expect(-minL!).toBeLessThanOrEqual(A + LSB / 2)
      expect([minR, maxR, rmsR]).toEqual([0, 0, 0])
    }
    expect(Math.abs(data.rmsL - A / Math.SQRT2)).toBeLessThanOrEqual(LSB / 2)
    expect(data.rmsR).toBe(0)
    expect(Math.abs(data.rms - Math.sqrt((data.rmsL ** 2 + data.rmsR ** 2) / 2))).toBeLessThan(1e-12)
    expect(data.centroidHz).not.toBeNull()
    expect(Math.abs(data.centroidHz! - HZ)).toBeLessThanOrEqual(HALF_BIN_HZ)
  })

  test("два тона: центроид = Σ A²·f / Σ A² (взвешен энергией), по моно-сумме обоих каналов", () => {
    // 0.4 на 500 Гц и 0.2 на 4000 Гц: (0.16·500 + 0.04·4000) / 0.20 = 1200 Гц. Тоны разнесены по каналам —
    // центроид считается по (L+R)/2, где оба тона есть с половинной амплитудой (отношение энергий то же).
    const frames = 10 * FS
    const data = computeClipSummaryData(stereo(frames, sine(0.8, 500), sine(0.4, 4000)))
    expect(Math.abs(data.centroidHz! - 1200)).toBeLessThanOrEqual(HALF_BIN_HZ)
  })

  test("хвост неполного ведра: значения — по тем кадрам, что в нём есть, а не размазаны на всё ведро", () => {
    // Знакопеременный ±A: 0.25 и 0.75 точно представимы в int16 (8192 и 24576). В полном ведре нечётное
    // число кадров (2205) — плюсов на один больше, среднее A/2205, и слышимый RMS — sqrt(A² − (A/2205)²);
    // в хвосте 100 кадров поровну, RMS — ровно 0.75, а не 0.75·sqrt(100/2205) «размазанного» ведра.
    const full = 2 * CLIP_SUMMARY_BUCKET_FRAMES
    const tail = 100
    const level = (i: number): number => (i % 2 === 0 ? 1 : -1) * (i < full ? 0.25 : 0.75)
    const data = computeClipSummaryData(stereo(full + tail, level, (i) => -level(i)))
    expect(data.bucketCount).toBe(3)
    const f32 = 2 ** -23 // относительная точность float32 ответа
    const fullRms = Math.sqrt(0.25 ** 2 - (0.25 / CLIP_SUMMARY_BUCKET_FRAMES) ** 2)
    const [minL, maxL, rmsL, minR, maxR, rmsR] = data.peaks.subarray(0, 6)
    expect([minL, maxL, minR, maxR]).toEqual([-0.25, 0.25, -0.25, 0.25])
    expect(Math.abs(rmsL! - fullRms)).toBeLessThanOrEqual(fullRms * f32)
    expect(Math.abs(rmsR! - fullRms)).toBeLessThanOrEqual(fullRms * f32)
    expect(Array.from(data.peaks.subarray(12, 18))).toEqual([-0.75, 0.75, 0.75, -0.75, 0.75, 0.75])
    const bucketPower = CLIP_SUMMARY_BUCKET_FRAMES * fullRms ** 2
    const expectedRms = Math.sqrt((2 * bucketPower + tail * 0.75 ** 2) / (full + tail))
    expect(Math.abs(data.rmsL - expectedRms)).toBeLessThan(1e-12)
  })

  // Решение владельца 2026-10-30 (вопрос PCV1.1): уровень и тембр — только слышимое. В Forest сдвиг нуля
  // занимает до 96,5 % энергии клипа (22Nature) — без этого замка он молча вернулся бы в уровни и тембр.
  test("сдвиг нуля — не уровень и не тембр: RMS и центроид как без него, пики сдвинуты, как играет движок", () => {
    const A = 0.4
    const DC = 0.3
    const HZ = 1000
    const shifted = (i: number): number => DC + sine(A, HZ)(i)
    const data = computeClipSummaryData(stereo(4 * CLIP_SUMMARY_BUCKET_FRAMES, shifted, shifted))
    const peakFloor = A * Math.cos(Math.PI * HZ / FS) - LSB / 2
    for (let b = 0; b < data.bucketCount; b++) {
      const [minL, maxL, rmsL] = data.peaks.subarray(b * 6, b * 6 + 3)
      expect(Math.abs(rmsL! - A / Math.SQRT2)).toBeLessThanOrEqual(LSB / 2)
      expect(maxL! - DC).toBeGreaterThanOrEqual(peakFloor)
      expect(DC - minL!).toBeGreaterThanOrEqual(peakFloor)
    }
    expect(Math.abs(data.rms - A / Math.SQRT2)).toBeLessThanOrEqual(LSB / 2)
    expect(Math.abs(data.centroidHz! - HZ)).toBeLessThanOrEqual(HALF_BIN_HZ)

    const flat = computeClipSummaryData(stereo(3000, () => DC, () => DC))
    const q = toInt16(DC) / 32768 // 9830/2^15 — точно представимо во float32
    expect(Array.from(flat.peaks.subarray(0, 6))).toEqual([q, q, 0, q, q, 0])
    expect([flat.rms, flat.centroidHz]).toEqual([0, null])
  })

  test("тон ниже 20 Гц — не тембр: центроид смеси 10 Гц и 1000 Гц равной силы — 1000 Гц", () => {
    const mix = (i: number): number => sine(0.3, 10)(i) + sine(0.3, 1000)(i)
    const data = computeClipSummaryData(stereo(10 * FS, mix, mix))
    expect(Math.abs(data.centroidHz! - 1000)).toBeLessThanOrEqual(HALF_BIN_HZ)
  })

  test("тишина: нули и центроид null; пустой клип — ноль вёдер", () => {
    const silent = computeClipSummaryData(new Int16Array(2 * 3000))
    expect(silent.bucketCount).toBe(2)
    expect(silent.rms).toBe(0)
    expect(silent.centroidHz).toBeNull()
    const empty = computeClipSummaryData(new Int16Array(0))
    expect([empty.frameCount, empty.bucketCount, empty.peaks.length, empty.centroidHz]).toEqual([0, 0, 0, null])
  })
})

describe("PCV1.1 служба сводок — кэш на диске, отказ, манифест", () => {
  const dir = join(root, "service")
  const cacheDir = join(dir, "cache", "clip-summary")
  const filesDir = join(dir, "files")
  mkdirSync(filesDir, { recursive: true })
  const manifestPath = join(dir, "cache", "audio-cache-manifest.json")

  const converts: string[] = []
  /** Подставной «движок»: исходник уже в формате выхода — отдаём его путь, считаем вызовы. */
  const makeService = (aConvert?: (aPath: string) => Promise<string>) =>
    createClipSummaryService({
      cacheDir,
      manifest: new AudioCacheManifest(manifestPath, [cacheDir]),
      convert: aConvert ?? (async (aPath) => {
        converts.push(aPath)
        return aPath
      }),
    })

  test("первый запрос конвертирует, повтор и новый экземпляр службы («перезапуск») — с диска, без движка", async () => {
    const src = join(filesDir, "a.wav")
    writeEngineWav(src, 3 * CLIP_SUMMARY_BUCKET_FRAMES + 7, sine(0.3, 440), sine(0.1, 440))
    converts.length = 0
    const service = makeService()
    const first = await service.get(src)
    expect(first.ok).toBe(true)
    const summary = first as AudioClipSummary
    expect([summary.frameCount, summary.bucketCount, summary.bucketFrames, summary.sampleRate])
      .toEqual([3 * CLIP_SUMMARY_BUCKET_FRAMES + 7, 4, CLIP_SUMMARY_BUCKET_FRAMES, FS])
    expect(summary.durationSec).toBe((3 * CLIP_SUMMARY_BUCKET_FRAMES + 7) / FS)
    expect(decodeClipSummaryPeaks(summary.peaksB64).length).toBe(CLIP_SUMMARY_PEAK_STRIDE * 4)
    expect(summary.revision).toMatch(/^[0-9a-f]{40}$/u)
    expect(converts).toEqual([src])

    expect(await service.get(src)).toEqual(first)
    expect(await makeService().get(src)).toEqual(first)
    expect(converts).toEqual([src])

    const cache = await new AudioCacheManifest(manifestPath, [cacheDir]).summary()
    const source = cache.sources.find((aSource) => aSource.sourcePath === src)
    expect(source?.entries.map((aEntry) => `${aEntry.discriminator} · ${aEntry.kind}`)).toEqual(["clip-summary · json"])
    expect(cache.orphans).toEqual([])
  })

  test("одновременные запросы одного клипа — одна конвертация; смена содержимого — новая ревизия и новая конвертация", async () => {
    const src = join(filesDir, "b.wav")
    writeEngineWav(src, 5000, sine(0.2, 300), sine(0.2, 300))
    converts.length = 0
    const service = makeService()
    const [one, two] = await Promise.all([service.get(src), service.get(src)])
    expect(one).toEqual(two)
    expect(converts).toEqual([src])

    writeEngineWav(src, 5000, sine(0.6, 300), sine(0.6, 300))
    const changed = await service.get(src)
    expect(changed.revision).not.toBe(one.revision)
    expect((changed as AudioClipSummary).rmsL).toBeGreaterThan((one as AudioClipSummary).rmsL)
    expect(converts).toEqual([src, src])
  })

  test("отказ движка — {ok:false, reason} его текстом, с ревизией; отказ не кэшируется", async () => {
    const src = join(filesDir, "c.wav")
    writeEngineWav(src, 100, () => 0, () => 0)
    let calls = 0
    const refusing = makeService(async () => {
      calls++
      throw new Error("ERROR: WAV file is not 16-bit (bits=24): c.wav")
    })
    const answer = await refusing.get(src)
    expect(answer).toEqual({ ok: false, filePath: src, revision: answer.revision, reason: "ERROR: WAV file is not 16-bit (bits=24): c.wav" })
    expect(answer.revision).toMatch(/^[0-9a-f]{40}$/u)
    await refusing.get(src)
    expect(calls).toBe(2)
  })
})

describe.if(canRunEngine)("PCV1.1 настоящий движок (--convert-audio)", () => {
  const dir = join(root, "engine")
  const filesDir = join(dir, "files")
  mkdirSync(filesDir, { recursive: true })
  const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
  const manifest = new AudioCacheManifest(join(dir, "manifest.json"), [join(dir, "conv"), join(dir, "clip")])
  const renderer = createAudioRenderer({
    gnauralExePath,
    gnauralCwd,
    audioRenderCacheDir: join(dir, "render"),
    audioConversionCacheDir: join(dir, "conv"),
    audioCacheManifest: manifest,
    projectVoiceMuteMap: async () => new Map(),
    projectTempDir: async () => null,
    fallbackDurationSec: () => null,
  })
  const service = createClipSummaryService({
    cacheDir: join(dir, "clip"),
    manifest,
    convert: (aPath) => renderer.convertAudioFile(aPath, "wav"),
  })

  test("24-битный wav — отказ текстом самого движка (его читатель берёт только 16 бит)", async () => {
    const src = join(filesDir, "deep.wav")
    writeWav(src, { channels: 2, rate: FS, bits: 24, frames: 4410, sample: (f) => 0.3 * Math.sin(f / 10) })
    const answer = await service.get(src)
    expect(answer.ok).toBe(false)
    expect(answer.ok === false ? answer.reason : "").toContain("WAV file is not 16-bit (bits=24)")
  }, 30_000)

  test("моно 22050 Гц — два равных канала, длительность исходника в кадрах 44100", async () => {
    const src = join(filesDir, "mono.wav")
    const frames = 22050
    writeWav(src, { channels: 1, rate: 22050, bits: 16, frames, sample: (f) => 0.5 * Math.sin(2 * Math.PI * 440 * f / 22050) })
    const answer = await service.get(src)
    expect(answer.ok).toBe(true)
    const summary = answer as AudioClipSummary
    // Линейный ресемплинг 22050 → 44100 удваивает число кадров; вёдра каждого канала совпадают побитно.
    expect(summary.frameCount).toBe(2 * frames)
    const peaks = decodeClipSummaryPeaks(summary.peaksB64)
    for (let b = 0; b < summary.bucketCount; b++) {
      expect(Array.from(peaks.subarray(b * 6 + 3, b * 6 + 6))).toEqual(Array.from(peaks.subarray(b * 6, b * 6 + 3)))
    }
    expect(summary.rmsL).toBe(summary.rmsR)
    // Вставленные интерполяцией отсчёты лежат на хорде: их амплитуда — A·cos(π·f/fs_src), не ниже.
    const rmsFloor = 0.5 * Math.cos(Math.PI * 440 / 22050) / Math.SQRT2 - LSB
    expect(summary.rmsL).toBeGreaterThanOrEqual(rmsFloor)
    expect(summary.rmsL).toBeLessThanOrEqual(0.5 / Math.SQRT2 + LSB)
    expect(Math.abs(summary.centroidHz! - 440)).toBeLessThanOrEqual(HALF_BIN_HZ)
  }, 30_000)
})
