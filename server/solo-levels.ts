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

import { SOLO_LEVELS_SERVER_WAIT_MS, type AudioSoloLevels, type AudioSoloLevelsResponse } from "./protocol"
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
  /**
   * Уровни набора голосов `aSoloVoiceIds` (непустого) расписания `aFilePath` — или «ещё считается» (SLW-D2), если
   * рендер набора не готов за срок ожидания. Рендер при этом НЕ бросается: он доходит до конца, его уровни ложатся
   * в память службы, и следующий запрос того же набора получает их (или присоединяется к рендеру, если тот ещё идёт).
   */
  get(aFilePath: string, aSoloVoiceIds: readonly number[]): Promise<AudioSoloLevelsResponse>
}

export const createSoloLevelsService = (aDeps: {
  readonly acquire: SoloLevelsAcquire
  /** Сколько ждать уровни, прежде чем ответить «ещё считается». По умолчанию — срок протокола (SLW-D2). */
  readonly waitMs?: number
}): SoloLevelsService => {
  const waitMs = aDeps.waitMs ?? SOLO_LEVELS_SERVER_WAIT_MS
  // Результат помнится по паре «путь + набор» — ПОСЛЕДНИЙ, вместе с отпечатком рендера: та же пара с тем же
  // отпечатком отвечается без чтения WAV, правка расписания (новый отпечаток) заменяет запись. Число записей
  // ограничено числом пар, которые вообще спрашивали, — подбирать предел не нужно.
  const memo = new Map<string, AudioSoloLevels>()
  // SLW-D2: чтение WAV одного рендера (пара + отпечаток) идёт ОДНО. После ответа «ещё считается» прежний запрос
  // продолжает работу в фоне, и переспрос того же набора, получив тот же готовый WAV, присоединяется к его чтению,
  // а не читает гигабайты второй раз.
  const reading = new Map<string, Promise<AudioSoloLevels>>()

  const measure = async (aFilePath: string, aSolo: readonly number[], aKey: string): Promise<AudioSoloLevels> => {
    const handle = await aDeps.acquire(aFilePath, aSolo)
    try {
      const known = memo.get(aKey)
      if (known !== undefined && known.revision === handle.contentHash) return known
      const readKey = `${aKey}|${handle.contentHash}`
      let read = reading.get(readKey)
      if (read === undefined) {
        read = (async (): Promise<AudioSoloLevels> => {
          const { frameCount, rms } = await soloLevelsFromWav(handle.wavPath)
          const levels: AudioSoloLevels = {
            ok: true,
            filePath: aFilePath,
            solo: aSolo,
            revision: handle.contentHash,
            sampleRate: CLIP_SUMMARY_SAMPLE_RATE,
            frameCount,
            durationSec: frameCount / CLIP_SUMMARY_SAMPLE_RATE,
            bucketFrames: CLIP_SUMMARY_BUCKET_FRAMES,
            bucketCount: rms.length,
            rmsB64: Buffer.from(rms.buffer, rms.byteOffset, rms.byteLength).toString("base64"),
          }
          memo.set(aKey, levels)
          return levels
        })()
        reading.set(readKey, read)
        const forget = (): void => { reading.delete(readKey) }
        read.then(forget, forget)
      }
      return await read
    } finally {
      await handle.release()
    }
  }

  return {
    async get(aFilePath, aSoloVoiceIds) {
      const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
      if (solo.length === 0) throw new Error("solo-levels: an empty voice set would render the whole mix")
      const work = measure(aFilePath, solo, `${aFilePath}|${solo.join(",")}`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const waited = new Promise<null>((aResolve) => { timer = setTimeout(() => aResolve(null), waitMs) })
      try {
        const levels = await Promise.race([work, waited])
        if (levels !== null) return levels
      } finally {
        clearTimeout(timer)
      }
      // Срок вышел: работа идёт дальше (рендер, чтение, отпускание рендера — в `measure`). Её сбой сообщит
      // следующий запрос того же набора — он повторит `acquire`; здесь отказ только гасится, чтобы не упасть
      // необработанным.
      work.catch(() => undefined)
      return { ok: true, pending: true, filePath: aFilePath, solo }
    },
  }
}
