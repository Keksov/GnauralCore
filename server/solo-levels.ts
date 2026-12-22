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
//
// score-levels-wait SLW1.4 (F-0144; SLW-D5, D6, D9, D11, D13): ручка держит запрос до готовности уровней, но не дольше
// `SOLO_LEVELS_POLL_MS`, и отвечает «ещё считается» с ХОДОМ работы (фаза рендера или чтения, сделано/всего, счётчик
// жизни, номер попытки, застой). Работа одна на ключ «путь | набор | отпечаток содержимого»; ключ считается без рендера.
// Зритель рендера — свежий опрос этого ключа; «остановлено» — отказ `RenderStoppedError` (ручка: не 2xx с кодом).
import { open } from "node:fs/promises"
import { basename } from "node:path"

import { SOLO_LEVELS_POLL_MS, type AudioSoloLevels, type AudioSoloLevelsResponse, type WorkProgress } from "./protocol"
import { FIRST_ATTEMPT_TIMEOUT_MS } from "../ui/resilient-request"
import { CLIP_SUMMARY_BUCKET_FRAMES, CLIP_SUMMARY_SAMPLE_RATE } from "./clip-summary"
import { RenderAbortedError, type RenderProgress } from "./render-pass"
import { readWavDataRegion } from "./wav-splice"
import { projectIdentityKey } from "./project-store"

const FULL_SCALE = 32768
/** Байт на кадр выхода движка: s16le, стерео. */
const FRAME_BYTES = 4
/** Вёдер за одно чтение — размер буфера, а не мера: на результат не влияет. */
const BUCKETS_PER_READ = 256

/** Слышимый RMS по вёдрам из потока кадров выхода движка (s16le стерео). Последнее ведро может быть короче. */
export const soloLevelsFromWav = async (
  aWavPath: string,
  /** SLW-D5: ход чтения — вёдер прочитано из всего, после каждого куска. */
  aOnProgress?: (aDone: number, aTotal: number) => void,
): Promise<{ readonly frameCount: number; readonly rms: Float32Array }> => {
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
      aOnProgress?.(Math.min(bucketCount, firstBucket + BUCKETS_PER_READ), bucketCount)
    }
  } finally {
    await handle.close()
  }
  return { frameCount, rms }
}

/** Что сервису нужно от источника рендеров: WAV набора голосов и его отпечаток содержимого. */
export interface SoloLevelsAcquire {
  (
    aFilePath: string,
    aSoloVoiceIds: readonly number[],
    /**
     * score-levels-wait SLW-D9, D11: живой зритель (повтор зависшего рендера — только при нём) и ход рендера — до
     * единого пропуска (`SpectrogramAcquireOptions` → `SpectrogramWavCacheFn` → `RenderRequest`).
     */
    aOptions?: { readonly viewer: () => boolean; readonly onProgress: (aProgress: RenderProgress) => void },
  ): Promise<{
    readonly wavPath: string
    readonly contentHash: string
    release(): Promise<void>
  }>
}

export interface SoloLevelsService {
  /**
   * Уровни набора голосов `aSoloVoiceIds` (непустого) расписания `aFilePath` — или «ещё считается» с ходом работы
   * (SLW-D5), если они не готовы за `SOLO_LEVELS_POLL_MS` (SLW-D6). Работа при этом НЕ бросается: она идёт дальше, и
   * следующий запрос того же ключа получает её ход (или её уровни). «Остановлено» (SLW-D13) — отказ
   * `RenderStoppedError`, ручка отвечает им не 2xx.
   */
  get(aFilePath: string, aSoloVoiceIds: readonly number[]): Promise<AudioSoloLevelsResponse>
  /**
   * SLW-D6 (SLW1.5, замер пробника A2): ответ «ещё считается» ИЗ ПАМЯТИ — без диска: у пары «путь + набор» идёт работа
   * → её ход (и зритель продлён); нет идущей работы → `null`. Ручка отвечает им, когда полный путь (проверки файла,
   * ключ работы — чтение расписания) не уложился в P: занятый рендерами диск держал их до 9 с, и опрос с повтором 3 с
   * терял ответы (SLW-D10).
   */
  pendingNow?(aFilePath: string, aSoloVoiceIds: readonly number[]): AudioSoloLevelsResponse | null
  /**
   * SLW-D18 («Перерисовать всё» — «Пересчитать с нуля»): забыть уровни файла `aFilePath` (все наборы, сравнение по
   * `projectIdentityKey`). Без этого уровни того же отпечатка отдавались бы из памяти, и после удаления кэша рендеров
   * слои партитуры не рендерились бы заново (найдено пробником SLW1.6).
   */
  forgetFile?(aFilePath: string): number
}

/** SLW-D11: одна работа службы на ключ «путь | набор | отпечаток содержимого». */
interface LevelsWork {
  readonly promise: Promise<AudioSoloLevels>
  readonly state: {
    progress: WorkProgress
    /** SLW-D9: когда этот ключ спрашивали в последний раз — от этого зависит, жив ли зритель. */
    lastPollAt: number
  }
}

export const createSoloLevelsService = (aDeps: {
  readonly acquire: SoloLevelsAcquire
  /**
   * SLW-D11: ключ работы БЕЗ рендера и без нового ждущего — адрес содержимого набора (`peekRenderInput` +
   * `gnauralContentHashFor` источника): на него же приходит `contentHash` рендера. Нет — ключ по паре «путь + набор»
   * (уровни той же пары с тем же отпечатком всё равно отдаются из памяти — после рендера).
   */
  readonly workKey?: (aFilePath: string, aSoloVoiceIds: readonly number[]) => Promise<string>
  /** Сколько держать запрос, прежде чем ответить «ещё считается». По умолчанию — `SOLO_LEVELS_POLL_MS` (SLW-D6). */
  readonly pollMs?: number
  /** SLW-D9: зритель жив, пока опрос не старше этого. По умолчанию — срок первой попытки клиента. */
  readonly viewerWindowMs?: number
  readonly now?: () => number
  /** SLW-D11: строки следа «solo-levels рендер … ms=» и «solo-levels чтение … ms=». */
  readonly diag?: (aLine: string) => void
  /** Чтение WAV в уровни (тесты держат фазу чтения); по умолчанию — `soloLevelsFromWav`. */
  readonly readLevels?: typeof soloLevelsFromWav
}): SoloLevelsService => {
  const pollMs = aDeps.pollMs ?? SOLO_LEVELS_POLL_MS
  const viewerWindowMs = aDeps.viewerWindowMs ?? FIRST_ATTEMPT_TIMEOUT_MS
  const now = aDeps.now ?? Date.now
  const diag = aDeps.diag ?? ((): void => undefined)
  const readLevels = aDeps.readLevels ?? soloLevelsFromWav
  // Результат помнится по паре «путь + набор» — ПОСЛЕДНИЙ, вместе с отпечатком рендера: та же пара с тем же
  // отпечатком отвечается без чтения WAV, правка расписания (новый отпечаток) заменяет запись. Число записей
  // ограничено числом пар, которые вообще спрашивали, — подбирать предел не нужно.
  const memo = new Map<string, AudioSoloLevels>()
  // SLW-D11: идущие работы по ключу. Опрос той же работы не заводит ни нового `acquire`, ни нового ждущего в пропуске:
  // он только продлевает зрителя и забирает ход. Работа уходит из карты, кончившись (уровни или отказ) — следующий
  // опрос после отказа (в том числе «завис без зрителя») заводит новую.
  const works = new Map<string, LevelsWork>()
  // SLW-D6: самая свежая идущая работа пары «путь + набор» — для ответа из памяти (`pendingNow`), и ОДНО вычисление
  // ключа работы на пару: опросы раз в P, пришедшие, пока диск держит чтение расписания, ждут то же чтение, а не
  // заводят своё (иначе занятый диск получал бы по чтению на каждый опрос).
  const latest = new Map<string, LevelsWork>()
  const keysInFlight = new Map<string, Promise<string>>()
  const workKeyOnce = (aFilePath: string, aSolo: readonly number[], aPairKey: string): Promise<string> | null => {
    if (aDeps.workKey === undefined) return null
    const known = keysInFlight.get(aPairKey)
    if (known !== undefined) return known
    const computing = aDeps.workKey(aFilePath, aSolo)
    keysInFlight.set(aPairKey, computing)
    const done = (): void => {
      if (keysInFlight.get(aPairKey) === computing) keysInFlight.delete(aPairKey)
    }
    computing.then(done, done)
    return computing
  }

  const say = (aLine: string): void => {
    try {
      diag(aLine)
    } catch {
      // след не имеет права уронить ручку
    }
  }

  const startWork = (aFilePath: string, aSolo: readonly number[], aPairKey: string, aKey: string): LevelsWork => {
    const label = `файл=${basename(aFilePath)} solo=${aSolo.join(",")}`
    const state: LevelsWork["state"] = {
      progress: { phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null },
      lastPollAt: now(),
    }
    const viewer = (): boolean => now() - state.lastPollAt <= viewerWindowMs
    const onProgress = (aProgress: RenderProgress): void => {
      if (state.progress.phase !== "rendering") return
      state.progress = {
        phase: "rendering",
        done: aProgress.done,
        total: aProgress.total,
        serial: aProgress.serial,
        attempt: aProgress.attempt,
        stall: aProgress.stall,
        ...(aProgress.waitsForCpu ? { waitsForCpu: true } : {}),
      }
    }
    const promise = (async (): Promise<AudioSoloLevels> => {
      const renderStart = Date.now()
      const handle = await aDeps.acquire(aFilePath, aSolo, { viewer, onProgress })
      try {
        say(`solo-levels рендер ${label} ms=${Date.now() - renderStart}`)
        const known = memo.get(aPairKey)
        if (known !== undefined && known.revision === handle.contentHash) return known
        const readStart = Date.now()
        const reading = { attempt: state.progress.attempt, stall: state.progress.stall }
        state.progress = { phase: "reading", done: 0, total: null, serial: 0, ...reading }
        const { frameCount, rms } = await readLevels(handle.wavPath, (aDone, aTotal) => {
          state.progress = { phase: "reading", done: aDone, total: aTotal, serial: aDone, ...reading }
        })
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
        memo.set(aPairKey, levels)
        // SLW-D6: конец чтения — мера критерия «уровни не позже P после конца чтения».
        say(`solo-levels чтение ${label} ms=${Date.now() - readStart} вёдер=${rms.length}`)
        return levels
      } finally {
        await handle.release()
      }
    })()
    const work: LevelsWork = { promise, state }
    works.set(aKey, work)
    latest.set(aPairKey, work)
    const forget = (): void => {
      if (works.get(aKey) === work) works.delete(aKey)
      if (latest.get(aPairKey) === work) latest.delete(aPairKey)
    }
    // Отказ после ответа «ещё считается» не должен стать необработанным: его сообщит следующий опрос — новой работой.
    promise.then(forget, forget)
    return work
  }

  return {
    async get(aFilePath, aSoloVoiceIds) {
      const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
      if (solo.length === 0) throw new Error("solo-levels: an empty voice set would render the whole mix")
      const pairKey = `${aFilePath}|${solo.join(",")}`
      const keyStart = now()
      const hash = await workKeyOnce(aFilePath, solo, pairKey)
      // SLW-D6: ключ работы читает расписание с диска — при занятом диске это и есть задержка ответа сверх P.
      if (now() - keyStart > pollMs) say(`solo-levels ключ работы медленно файл=${basename(aFilePath)} solo=${solo.join(",")} ms=${now() - keyStart}`)
      if (hash !== null) {
        const known = memo.get(pairKey)
        if (known !== undefined && known.revision === hash) return known
      }
      const key = `${pairKey}|${hash ?? ""}`
      const work = works.get(key) ?? startWork(aFilePath, solo, pairKey, key)
      work.state.lastPollAt = now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const held = new Promise<null>((aResolve) => {
        timer = setTimeout(() => aResolve(null), pollMs)
      })
      try {
        const levels = await Promise.race([work.promise, held])
        if (levels !== null) return levels
      } catch (error) {
        // SLW-D19: работу погасило «Перерисовать всё» — уровни считаются заново, это не сбой: ответ тот же, что у любой
        // незаконченной работы, ход с нуля. Погашенная работа уже ушла из карт (её отказ снял её), память уровней файла
        // забыта (SLW1.6) — следующий опрос заведёт новую работу. Прочие отказы — как были.
        if (error instanceof RenderAbortedError && error.reason === "redraw") {
          return {
            ok: true,
            pending: true,
            filePath: aFilePath,
            solo,
            progress: { phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null },
          }
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
      return { ok: true, pending: true, filePath: aFilePath, solo, progress: work.state.progress }
    },
    forgetFile(aFilePath) {
      const identity = projectIdentityKey(aFilePath)
      let forgotten = 0
      for (const [pairKey, levels] of [...memo]) {
        if (projectIdentityKey(levels.filePath) !== identity) continue
        memo.delete(pairKey)
        forgotten += 1
      }
      return forgotten
    },
    pendingNow(aFilePath, aSoloVoiceIds) {
      const solo = [...new Set(aSoloVoiceIds)].sort((a, b) => a - b)
      const work = latest.get(`${aFilePath}|${solo.join(",")}`)
      if (work === undefined) return null
      work.state.lastPollAt = now()
      return { ok: true, pending: true, filePath: aFilePath, solo, progress: work.state.progress }
    },
  }
}
