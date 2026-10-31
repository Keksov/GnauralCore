// pcm-viz PCV3.3 (PCV-D21, владелец п. 18: «Отдельная ручка уровней») — УРОВНИ НАБОРА ГОЛОСОВ ПО РЕНДЕРУ ДВИЖКА.
//
// Партитура сравнивает два слоя микса — все PCM-голоса и все прочие — по НАСТОЯЩЕМУ звуку (PCV-D10). Два
// соло-анализа спектрограммы заняли бы два из шести мест анализа на файл (на Forest четыре уже заняты общим
// миксом) и по ~0,5 ГБ памяти каждый. Здесь — только то, что нужно кривой: WAV набора голосов берётся тем же
// путём, что у анализов (`SpectrogramAudioSource.acquire`: дисковый кэш рендеров, глушение по проекту, временная
// папка проекта, длительность из Настроек), читается кусками и тут же отпускается; ответ — RMS по вёдрам.
//
// Мера — та же, что у сводки клипа (PCV-D3): ведро 2205 кадров = 50 мс, RMS «слышимый» — без среднего ведра
// (ведро — период 20 Гц), канал к каналу как `sqrt((rmsL² + rmsR²) / 2)`. Кривые слоёв и уровни клипов поэтому
// говорят в одних единицах.
import { open } from "node:fs/promises"

import type { AudioSoloLevels } from "./protocol"
import { CLIP_SUMMARY_BUCKET_FRAMES, CLIP_SUMMARY_SAMPLE_RATE } from "./clip-summary"
import { readWavDataRegion } from "./wav-splice"

const FULL_SCALE = 32768
/** Байт на кадр выхода движка: s16le, стерео. */
const FRAME_BYTES = 4
/** Вёдер за одно чтение — размер буфера, а не мера: на результат не влияет. */
const BUCKETS_PER_READ = 256

/** Слышимый RMS по вёдрам из потока кадров выхода движка (s16le стерео). Последнее ведро может быть короче. */
export const soloLevelsFromWav = async (aWavPath: string): Promise<{ readonly frameCount: number; readonly rms: Float32Array }> => {
  const { dataOffset, dataBytes } = await readWavDataRegion(aWavPath)
  const frameCount = Math.floor(dataBytes / FRAME_BYTES)
  const bucketCount = Math.ceil(frameCount / CLIP_SUMMARY_BUCKET_FRAMES)
  const rms = new Float32Array(bucketCount)
  const handle = await open(aWavPath, "r")
  try {
    const chunk = Buffer.allocUnsafe(CLIP_SUMMARY_BUCKET_FRAMES * FRAME_BYTES * BUCKETS_PER_READ)
    for (let firstBucket = 0; firstBucket < bucketCount; firstBucket += BUCKETS_PER_READ) {
      const startFrame = firstBucket * CLIP_SUMMARY_BUCKET_FRAMES
      const frames = Math.min(frameCount - startFrame, CLIP_SUMMARY_BUCKET_FRAMES * BUCKETS_PER_READ)
      const { bytesRead } = await handle.read(chunk, 0, frames * FRAME_BYTES, dataOffset + startFrame * FRAME_BYTES)
      const got = Math.floor(bytesRead / FRAME_BYTES)
      for (let b = 0; b * CLIP_SUMMARY_BUCKET_FRAMES < got; b += 1) {
        const from = b * CLIP_SUMMARY_BUCKET_FRAMES
        const to = Math.min(got, from + CLIP_SUMMARY_BUCKET_FRAMES)
        let sumL = 0
        let sumL2 = 0
        let sumR = 0
        let sumR2 = 0
        for (let f = from; f < to; f += 1) {
          const l = chunk.readInt16LE(f * FRAME_BYTES) / FULL_SCALE
          const r = chunk.readInt16LE(f * FRAME_BYTES + 2) / FULL_SCALE
          sumL += l
          sumL2 += l * l
          sumR += r
          sumR2 += r * r
        }
        const n = to - from
        const varL = Math.max(0, sumL2 / n - (sumL / n) ** 2)
        const varR = Math.max(0, sumR2 / n - (sumR / n) ** 2)
        rms[firstBucket + b] = Math.sqrt((varL + varR) / 2)
      }
    }
  } finally {
    await handle.close()
  }
  return { frameCount, rms }
}

/** Что сервису нужно от источника рендеров: WAV набора голосов и его отпечаток содержимого. */
export interface SoloLevelsAcquire {
  (aFilePath: string, aSoloVoiceIds: readonly number[]): Promise<{
    readonly wavPath: string
    readonly contentHash: string
    release(): Promise<void>
  }>
}

export interface SoloLevelsService {
  /** Уровни набора голосов `aSoloVoiceIds` (непустого) расписания `aFilePath`. */
  get(aFilePath: string, aSoloVoiceIds: readonly number[]): Promise<AudioSoloLevels>
}

export const createSoloLevelsService = (aDeps: { readonly acquire: SoloLevelsAcquire }): SoloLevelsService => {
  // Результат помнится по паре «путь + набор» — ПОСЛЕДНИЙ, вместе с отпечатком рендера: та же пара с тем же
  // отпечатком отвечается без чтения WAV, правка расписания (новый отпечаток) заменяет запись. Число записей
  // ограничено числом пар, которые вообще спрашивали, — подбирать предел не нужно.
  const memo = new Map<string, AudioSoloLevels>()
  return {
    async get(aFilePath, aSoloVoiceIds) {
      const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
      if (solo.length === 0) throw new Error("solo-levels: an empty voice set would render the whole mix")
      const handle = await aDeps.acquire(aFilePath, solo)
      try {
        const key = `${aFilePath}|${solo.join(",")}`
        const known = memo.get(key)
        if (known !== undefined && known.revision === handle.contentHash) return known
        const { frameCount, rms } = await soloLevelsFromWav(handle.wavPath)
        const levels: AudioSoloLevels = {
          ok: true,
          filePath: aFilePath,
          solo,
          revision: handle.contentHash,
          sampleRate: CLIP_SUMMARY_SAMPLE_RATE,
          frameCount,
          durationSec: frameCount / CLIP_SUMMARY_SAMPLE_RATE,
          bucketFrames: CLIP_SUMMARY_BUCKET_FRAMES,
          bucketCount: rms.length,
          rmsB64: Buffer.from(rms.buffer, rms.byteOffset, rms.byteLength).toString("base64"),
        }
        memo.set(key, levels)
        return levels
      } finally {
        await handle.release()
      }
    },
  }
}
