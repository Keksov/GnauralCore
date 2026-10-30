// pcm-viz PCV1.1 (PCV-D3): СВОДКА АУДИОФРАГМЕНТА PCM-ГОЛОСА — для капсул клипов на дорожке и общих
// графиков (план MindWaveCore/docs/pcm-viz).
//
// ИСТОЧНИК — ВЫХОД ДВИЖКА. Файл клипа не читается здесь напрямую: его декодирует сам Gnaural
// (`--convert-audio`, существующий `convertAudioFile` с его кэшем), и сводка считается по тому, что
// вышло, — 44100 Гц, стерео, 16 бит, ровно то, что движок играет. Длительность, моно→стерео,
// ресемплинг и отказы (24-битный wav, лишние каналы) совпадают с воспроизведением по построению:
// второго декодера, который мог бы разойтись с движком, нет. Отказ движка — ответ `{ok:false, reason}`
// его текстом, не HTTP-ошибка: «движок не загрузит файл» — это данные для линта (PCV-D7).
//
// КЭШ — центральный (`<userDataRoot>/cache/clip-summary/`), ключ — `audio-cache-key` по отпечатку
// содержимого исходника (sha1 — он же `revision` ответа), запись в манифест: сводка видна и чистится в
// «Аудио-кэше», как прочие. В папку проекта ничего не пишется. Отказы не кэшируются: дёшево повторить,
// а причина могла быть не в файле (нет exe).
//
// РАЗМЕРЫ НЕ ПОДБИРАЛИСЬ (решение владельца 2026-10-30, вопрос PCV1.1):
//   · ведро — 2205 кадров = 50 мс = один период 20 Гц, самой низкой слышимой частоты. Короче — RMS
//     ведра дрожит вместе с фазой волны и перестаёт быть уровнем. Правило плана «ведро не крупнее
//     пикселя на самом узком окне» в буквальном виде давало ведро в один кадр: дорожки зумятся до
//     окна 0,02 с (MIN_WINDOW_SEC), там пиксель меньше сэмпла, а это ~1,1 ГБ на Forest вместо сводки.
//     При 50 мс ведро мельче пикселя на окнах шире ~75 с; глубже капсула рисует огибающую
//     ступеньками, форму волны там показывает соло-волна дорожки;
//   · окно БПФ центроида — 8192: полуширина главного лепестка окна Ханна (2 бина = 2·fs/N) не шире
//     тех же 20 Гц — при 4096 она была бы 21,5 Гц. Окно в линейной частоте симметрично, поэтому
//     первый момент спектра (центроид) оно не сдвигает — смещение даёт только отражение лепестка у
//     нуля частоты, и предел 20 Гц держит его ниже слышимого.
//
// УРОВЕНЬ И ТЕМБР — ТОЛЬКО СЛЫШИМОЕ (решение владельца 2026-10-30, вопрос PCV1.1). В клипах Forest
// большой сдвиг нуля (DC): у 22Nature это 96,5 % энергии сигнала, у 18Nature 61,6 %, у 13Nature 23 %.
// Его не слышно, но с ним 22Nature выглядел бы на графиках громкости вдвое громче, чем звучит, а
// центроид 22Nature/18Nature выходил 34/48 Гц — не тембр, а сдвиг. Поэтому:
//   · RMS ведра — без среднего самого ведра: sqrt(⟨x²⟩ − ⟨x⟩²). Ведро — период 20 Гц, так что
//     вычитание его среднего — тот же предел слышимости, что выбрал размер ведра; RMS клипа — та же
//     мера, сложенная по вёдрам (сумма их мощностей);
//   · центроид — после вычитания среднего клипа и только по бинам от 20 Гц;
//   · пики min/max — СЫРЫЕ: капсула честно рисует сдвинутую волну, какой её играет движок.
//
// Порядок байт: отсчёты читаются как Int16Array на месте — little-endian, как у WAV и у x64.

import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { basename } from "node:path"

import { getAudioOutputCachePath } from "./audio-cache-key"
import type { AudioCacheManifest } from "./audio-cache-manifest"
import { CLIP_SUMMARY_PEAK_STRIDE, type AudioClipSummary, type AudioClipSummaryResponse } from "./protocol"
import { readWavDataRegion } from "./wav-splice"

export const CLIP_SUMMARY_SAMPLE_RATE = 44100
/** Один период 20 Гц (см. шапку). */
export const CLIP_SUMMARY_BUCKET_FRAMES = CLIP_SUMMARY_SAMPLE_RATE / 20
/** Главный лепесток Ханна ≤ 20 Гц (см. шапку). */
export const CLIP_SUMMARY_FFT_SIZE = 8192
/** Нижний предел слышимости: ниже него — ни уровня, ни тембра (см. шапку). */
export const CLIP_SUMMARY_AUDIBLE_FLOOR_HZ = 20

/** Часть ключа кэша: смена размеров или раскладки ответа — другая запись, старые не читаются. */
const CACHE_DISCRIMINATOR = `clip-summary|v2|b${CLIP_SUMMARY_BUCKET_FRAMES}|n${CLIP_SUMMARY_FFT_SIZE}`
/** Что видит «Аудио-кэш» в строке записи (`discriminator · kind`). */
const MANIFEST_LABEL = "clip-summary"

const FULL_SCALE = 32768

export interface ClipSummaryData {
  readonly frameCount: number
  readonly bucketCount: number
  /** На ведро `[minL, maxL, rmsL, minR, maxR, rmsR]`, доли шкалы; min/max сырые, rms — без среднего ведра. */
  readonly peaks: Float32Array
  readonly rmsL: number
  readonly rmsR: number
  readonly rms: number
  readonly centroidHz: number | null
}

// --- центроид: Уэлч по моно-сумме, окно Ханна, шаг в полокна -------------------------------------

const fftTables = (() => {
  let cached: { cos: Float64Array; sin: Float64Array; rev: Uint32Array; window: Float64Array } | null = null
  return () => {
    if (cached !== null) return cached
    const n = CLIP_SUMMARY_FFT_SIZE
    const bits = Math.log2(n)
    const cos = new Float64Array(n / 2)
    const sin = new Float64Array(n / 2)
    for (let k = 0; k < n / 2; k++) {
      cos[k] = Math.cos((2 * Math.PI * k) / n)
      sin[k] = -Math.sin((2 * Math.PI * k) / n)
    }
    const rev = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
      rev[i] = r
    }
    // Периодический Ханн: с шагом в полокна суммы окон постоянны — каждый отсчёт клипа входит в оценку.
    const window = new Float64Array(n)
    for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)
    cached = { cos, sin, rev, window }
    return cached
  }
})()

/** БПФ на месте, radix-2, длина CLIP_SUMMARY_FFT_SIZE. */
const fftInPlace = (aRe: Float64Array, aIm: Float64Array): void => {
  const { cos, sin, rev } = fftTables()
  const n = aRe.length
  for (let i = 0; i < n; i++) {
    const j = rev[i]!
    if (j > i) {
      const tr = aRe[i]!
      aRe[i] = aRe[j]!
      aRe[j] = tr
      const ti = aIm[i]!
      aIm[i] = aIm[j]!
      aIm[j] = ti
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2
    const step = n / size
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step]!
        const wi = sin[k * step]!
        const a = start + k
        const b = a + half
        const xr = aRe[b]! * wr - aIm[b]! * wi
        const xi = aRe[b]! * wi + aIm[b]! * wr
        aRe[b] = aRe[a]! - xr
        aIm[b] = aIm[a]! - xi
        aRe[a] = aRe[a]! + xr
        aIm[a] = aIm[a]! + xi
      }
    }
  }
}

/**
 * Центроид, взвешенный энергией: Σ f·P(f) / Σ P(f) по одностороннему спектру мощности, накопленному
 * по всем окнам (Уэлч), — по бинам от CLIP_SUMMARY_AUDIBLE_FLOOR_HZ, после вычитания среднего клипа
 * (без него лепесток сдвига нуля протекал бы в первые слышимые бины). Два вещественных окна идут одним комплексным БПФ (одно в вещественной части,
 * другое в мнимой) — вдвое меньше работы на длинном клипе. Окна начинаются за полокна до клипа и
 * доходят до его конца с нулями за краями: так каждый отсчёт покрыт двумя окнами, сумма которых — 1.
 */
const spectralCentroidHz = (aSamples: Int16Array, aFrameCount: number): number | null => {
  if (aFrameCount === 0) return null
  const n = CLIP_SUMMARY_FFT_SIZE
  const hop = n / 2
  const { window } = fftTables()
  const power = new Float64Array(n / 2 + 1)
  const re = new Float64Array(n)
  const im = new Float64Array(n)
  let sum = 0
  for (let f = 0; f < aFrameCount; f++) sum += aSamples[f * 2]! + aSamples[f * 2 + 1]!
  const mean = sum / (2 * aFrameCount * FULL_SCALE)
  const mono = (aFrame: number): number =>
    aFrame < 0 || aFrame >= aFrameCount ? 0 : (aSamples[aFrame * 2]! + aSamples[aFrame * 2 + 1]!) / (2 * FULL_SCALE) - mean

  const starts: number[] = []
  for (let s = -hop; s < aFrameCount; s += hop) starts.push(s)

  for (let p = 0; p < starts.length; p += 2) {
    const s0 = starts[p]!
    const s1 = starts[p + 1]
    for (let i = 0; i < n; i++) {
      re[i] = mono(s0 + i) * window[i]!
      im[i] = s1 === undefined ? 0 : mono(s1 + i) * window[i]!
    }
    fftInPlace(re, im)
    // X = A + iB для вещественных a, b: A_k = (X_k + conj X_{N−k})/2, B_k = (X_k − conj X_{N−k})/(2i);
    // |A_k|² + |B_k|² = (|X_k|² + |X_{N−k}|²)/2.
    for (let k = 0; k <= n / 2; k++) {
      const m = (n - k) % n
      const both = (re[k]! ** 2 + im[k]! ** 2 + re[m]! ** 2 + im[m]! ** 2) / 2
      // Односторонний спектр: внутренние бины — вдвое (их пара на отрицательных частотах).
      power[k] = power[k]! + (k === 0 || k === n / 2 ? both : 2 * both)
    }
  }

  let weighted = 0
  let total = 0
  const firstAudibleBin = Math.ceil((CLIP_SUMMARY_AUDIBLE_FLOOR_HZ * n) / CLIP_SUMMARY_SAMPLE_RATE)
  for (let k = firstAudibleBin; k <= n / 2; k++) {
    weighted += ((k * CLIP_SUMMARY_SAMPLE_RATE) / n) * power[k]!
    total += power[k]!
  }
  return total > 0 ? weighted / total : null
}

/** Сводка по чередующимся стерео-отсчётам int16 (формат выхода движка). Чистая функция. */
export const computeClipSummaryData = (aSamples: Int16Array): ClipSummaryData => {
  const frameCount = Math.floor(aSamples.length / 2)
  const bucketCount = Math.ceil(frameCount / CLIP_SUMMARY_BUCKET_FRAMES)
  const peaks = new Float32Array(bucketCount * CLIP_SUMMARY_PEAK_STRIDE)
  // Слышимая мощность клипа — сумма мощностей вёдер без их средних (см. шапку).
  let acPowerL = 0
  let acPowerR = 0
  for (let b = 0; b < bucketCount; b++) {
    const first = b * CLIP_SUMMARY_BUCKET_FRAMES
    const end = Math.min(frameCount, first + CLIP_SUMMARY_BUCKET_FRAMES)
    let minL = Infinity
    let maxL = -Infinity
    let minR = Infinity
    let maxR = -Infinity
    let sumL = 0
    let sumR = 0
    let sqL = 0
    let sqR = 0
    for (let f = first; f < end; f++) {
      const l = aSamples[f * 2]!
      const r = aSamples[f * 2 + 1]!
      if (l < minL) minL = l
      if (l > maxL) maxL = l
      if (r < minR) minR = r
      if (r > maxR) maxR = r
      sumL += l
      sumR += r
      sqL += l * l
      sqR += r * r
    }
    const frames = end - first
    // n·(⟨x²⟩ − ⟨x⟩²); в целых отсчётах точно до 2^53, отрицательным выйти может только округлением.
    const bucketAcL = Math.max(0, sqL - (sumL * sumL) / frames)
    const bucketAcR = Math.max(0, sqR - (sumR * sumR) / frames)
    acPowerL += bucketAcL
    acPowerR += bucketAcR
    const o = b * CLIP_SUMMARY_PEAK_STRIDE
    peaks[o] = minL / FULL_SCALE
    peaks[o + 1] = maxL / FULL_SCALE
    peaks[o + 2] = Math.sqrt(bucketAcL / frames) / FULL_SCALE
    peaks[o + 3] = minR / FULL_SCALE
    peaks[o + 4] = maxR / FULL_SCALE
    peaks[o + 5] = Math.sqrt(bucketAcR / frames) / FULL_SCALE
  }
  const rmsL = frameCount === 0 ? 0 : Math.sqrt(acPowerL / frameCount) / FULL_SCALE
  const rmsR = frameCount === 0 ? 0 : Math.sqrt(acPowerR / frameCount) / FULL_SCALE
  return {
    frameCount,
    bucketCount,
    peaks,
    rmsL,
    rmsR,
    rms: Math.sqrt((rmsL * rmsL + rmsR * rmsR) / 2),
    centroidHz: spectralCentroidHz(aSamples, frameCount),
  }
}

/** Отсчёты выхода движка. Формат проверяет общий разбор заголовка (s16le/стерео/44100). */
const readEngineWavSamples = async (aWavPath: string): Promise<Int16Array> => {
  const { dataOffset, dataBytes } = await readWavDataRegion(aWavPath)
  const bytes = await readFile(aWavPath)
  const sampleCount = Math.floor(dataBytes / 4) * 2
  const start = bytes.byteOffset + dataOffset
  // Int16Array требует чётного смещения; заголовок с нечётной длиной чанка — копия.
  return start % 2 === 0
    ? new Int16Array(bytes.buffer, start, sampleCount)
    : new Int16Array(new Uint8Array(bytes.buffer, start, sampleCount * 2).slice().buffer)
}

const sha1OfFile = async (aPath: string): Promise<string> => {
  const hash = createHash("sha1")
  // Через reader, а не `for await`: файл входит и в тестовые программы UI-хостов (замок PCV1.3), где
  // ReadableStream типизирован по DOM — без асинхронного итератора.
  const reader = Bun.file(aPath).stream().getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    hash.update(value)
  }
  return hash.digest("hex")
}

const isCachedSummary = (aValue: unknown, aRevision: string): aValue is AudioClipSummary => {
  if (typeof aValue !== "object" || aValue === null) return false
  const v = aValue as Partial<AudioClipSummary>
  return v.ok === true && v.revision === aRevision && v.bucketFrames === CLIP_SUMMARY_BUCKET_FRAMES && typeof v.peaksB64 === "string"
}

export interface ClipSummaryServiceDeps {
  /** `<userDataRoot>/cache/clip-summary` — каталог есть и в списке манифеста. */
  readonly cacheDir: string
  readonly manifest: AudioCacheManifest
  /** Декодер движка: путь исходника → путь wav 44100/16/стерео; отказ — throw с текстом движка. */
  readonly convert: (aSourcePath: string) => Promise<string>
}

export interface ClipSummaryService {
  /** Путь — уже разрешённый и проверенный ручкой (корни доступа, существование). */
  readonly get: (aSourcePath: string) => Promise<AudioClipSummaryResponse>
}

export const createClipSummaryService = (aDeps: ClipSummaryServiceDeps): ClipSummaryService => {
  const { cacheDir, manifest, convert } = aDeps
  // Пришедший вторым за тем же содержимым ждёт первого, а не запускает вторую конвертацию. Ключ —
  // путь записи кэша (в нём и путь, и отпечаток); кладётся без await между проверкой и записью.
  const inFlight = new Map<string, Promise<AudioClipSummaryResponse>>()

  const build = async (aSourcePath: string, aRevision: string, aCachePath: string): Promise<AudioClipSummaryResponse> => {
    try {
      const cached: unknown = JSON.parse(await readFile(aCachePath, "utf8"))
      if (isCachedSummary(cached, aRevision)) return { ...cached, filePath: aSourcePath }
    } catch {
      // нет записи или она битая — считаем заново
    }

    let wavPath: string
    try {
      wavPath = await convert(aSourcePath)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { ok: false, filePath: aSourcePath, revision: aRevision, reason }
    }

    const data = computeClipSummaryData(await readEngineWavSamples(wavPath))
    const summary: AudioClipSummary = {
      ok: true,
      filePath: aSourcePath,
      revision: aRevision,
      sampleRate: CLIP_SUMMARY_SAMPLE_RATE,
      frameCount: data.frameCount,
      durationSec: data.frameCount / CLIP_SUMMARY_SAMPLE_RATE,
      bucketFrames: CLIP_SUMMARY_BUCKET_FRAMES,
      bucketCount: data.bucketCount,
      peaksB64: Buffer.from(data.peaks.buffer, data.peaks.byteOffset, data.peaks.byteLength).toString("base64"),
      rmsL: data.rmsL,
      rmsR: data.rmsR,
      rms: data.rms,
      centroidHz: data.centroidHz,
    }

    await mkdir(cacheDir, { recursive: true })
    const tempPath = `${aCachePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tempPath, JSON.stringify(summary))
      await rename(tempPath, aCachePath)
      await manifest.record(aCachePath, aSourcePath, "json", MANIFEST_LABEL)
    } catch (error) {
      // Сводка посчитана — отдаём её; запись в кэш не удалась, следующий запрос посчитает снова.
      await unlink(tempPath).catch(() => undefined)
      console.warn(`[clip-summary] cache write failed for ${basename(aSourcePath)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return summary
  }

  return {
    async get(aSourcePath) {
      const revision = await sha1OfFile(aSourcePath)
      const cachePath = await getAudioOutputCachePath(aSourcePath, "json", cacheDir, CACHE_DISCRIMINATOR, revision)
      const running = inFlight.get(cachePath)
      if (running !== undefined) return running
      const promise = build(aSourcePath, revision, cachePath).finally(() => {
        inFlight.delete(cachePath)
      })
      inFlight.set(cachePath, promise)
      return promise
    },
  }
}
