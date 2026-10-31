// pcm-viz PCV3.2 (PCV-D10) — ЧИСТАЯ ЧАСТЬ «ПАРТИТУРЫ»: общего графика, где у каждого PCM-голоса проекта своя строка.
//
// Партитура — это полоса клипов (clip-strip.ts), но на ВСЕ PCM-голоса расписания, плюс три вещи, которых у полосы нет:
//   * яркость блока — громкость запуска. Ни одного подобранного числа: громкость запуска — среднее громкостей L и R
//     его точки, самый громкий запуск проекта — полная яркость, остальные — пропорционально;
//   * кривая «сколько клипов звучит одновременно» под строками. Единица её оси — высота строки, поэтому один звучащий
//     клип = одна строка высотой, а полоса кривой = (наибольшее число клипов) × (высота строки);
//   * правка: блок тащат по времени, и это ровно существующая операция `setPointTime` (use-gtrack-lanes.ts) с её
//     зажимом между соседями и тем же журналом правок. Других правок в партитуре нет.
//
// Строки — `clipStripVoices` (PCM-голоса в порядке расписания, индекс цвета — место в полном списке голосов), блоки —
// `pcmClipLaunches` (модель запусков PCV-D4), попадание — `clipStripHitAt`: здесь только то, чего там нет.
import { clipStripVoices, type ClipStripVoice } from './clip-strip'
import type { GTrackVoice } from './gtrack-model'
import { GTRACK_DRAG_THRESHOLD_PX } from './gtrack-plot-margins'
import { pcmClipLaunches, type PcmClipLaunch, type PcmClipPoint } from './pcm-clip-events'
import type { TimeWindow } from './spectrogram-viewport'
import { passedThreshold } from './use-reorder-drag'
import type { GTrackPointRef } from './use-gtrack-lanes'
import { PCM_TYPE_INDEX } from './voice-types'

/** Строки партитуры: PCM-голоса расписания в его порядке (и только они). */
export function scoreVoices<V extends Pick<GTrackVoice, 'typeIndex'>>(aVoices: readonly V[]): ClipStripVoice<V>[] {
  return clipStripVoices(aVoices)
}

// --- яркость: громкость запуска -----------------------------------------------------------------------------------

/** Громкость запуска: среднее громкостей L и R его точки (так считает и подсказка клипа, и ось «Громкости»). */
export function scoreLaunchVolume(aLaunch: Pick<PcmClipLaunch, 'volLStart' | 'volRStart'>): number {
  return (aLaunch.volLStart + aLaunch.volRStart) / 2
}

/**
 * Самая большая громкость запуска по ВСЕМ PCM-голосам проекта. Длина клипа на громкость не влияет, поэтому запуски
 * строятся без неё (`Infinity`): шкала яркости не плывёт, когда по одной приходят сводки клипов.
 */
export function scoreMaxLaunchVolume(aVoices: readonly { readonly points: readonly PcmClipPoint[] }[]): number {
  let max = 0
  for (const voice of aVoices) {
    for (const launch of pcmClipLaunches(voice.points, Infinity)) max = Math.max(max, scoreLaunchVolume(launch))
  }
  return max
}

/** Яркость блока 0..1: громкость запуска к самой большой; самый громкий — 1. Нет громкости вовсе — 0. */
export function scoreAlpha(aVolume: number, aMaxVolume: number): number {
  if (!(aMaxVolume > 0)) return 0
  return Math.min(1, Math.max(0, aVolume / aMaxVolume))
}

// --- кривая «сколько клипов звучит» -------------------------------------------------------------------------------

/** Что нужно кривой от голоса: точки и длина его клипа; `null` — сводки нет (клип неизвестен), голос в кривую не входит. */
export interface ScoreClip {
  readonly points: readonly PcmClipPoint[]
  readonly clipSec: number | null
}

/** Ступень кривой: на отрезке [startSec, endSec) звучит `count` клипов (count ≥ 1; тишина ступенью не пишется). */
export interface ScoreConcurrencyStep {
  readonly startSec: number
  readonly endSec: number
  readonly count: number
}

/** Интервалы звучания всех клипов: запуск звучит `min(клип, отрезок)` с точки (обрезка следующей точкой — уже в модели). */
export function scoreSoundingIntervals(aClips: readonly ScoreClip[]): { readonly startSec: number; readonly endSec: number }[] {
  const out: { startSec: number; endSec: number }[] = []
  for (const clip of aClips) {
    if (clip.clipSec === null) continue
    for (const launch of pcmClipLaunches(clip.points, clip.clipSec)) {
      if (launch.playSec > 0) out.push({ startSec: launch.startSec, endSec: launch.startSec + launch.playSec })
    }
  }
  return out
}

/**
 * Ступенчатая функция «сколько клипов звучит в момент t» и её наибольшее значение. Ступени идут по времени, не
 * перекрываются, соседние с равным числом склеены (клип, чей конец — начало следующего, ступеньки не делает).
 */
export function scoreConcurrency(aClips: readonly ScoreClip[]): { readonly steps: ScoreConcurrencyStep[]; readonly maxCount: number } {
  const deltas = new Map<number, number>()
  for (const interval of scoreSoundingIntervals(aClips)) {
    deltas.set(interval.startSec, (deltas.get(interval.startSec) ?? 0) + 1)
    deltas.set(interval.endSec, (deltas.get(interval.endSec) ?? 0) - 1)
  }
  const times = [...deltas.keys()].sort((a, b) => a - b)
  const steps: ScoreConcurrencyStep[] = []
  let count = 0
  let maxCount = 0
  for (let i = 0; i < times.length; i += 1) {
    count += deltas.get(times[i]!)!
    const next = times[i + 1]
    if (count <= 0 || next === undefined) continue
    maxCount = Math.max(maxCount, count)
    const last = steps[steps.length - 1]
    if (last !== undefined && last.count === count && last.endSec === times[i]) {
      steps[steps.length - 1] = { startSec: last.startSec, endSec: next, count }
    } else {
      steps.push({ startSec: times[i]!, endSec: next, count })
    }
  }
  return { steps, maxCount }
}

/** Раскладка по вертикали: строки сверху, под ними полоса кривой высотой (наибольшее число клипов) × (высота строки). */
export interface ScoreLayout {
  readonly rowsHeight: number
  readonly curveTop: number
  readonly curveHeight: number
  /** PCV3.3: полоса уровней слоёв под кривой одновременности (0 — уровней нет). */
  readonly levelsTop: number
  readonly levelsHeight: number
  readonly totalHeight: number
}
export function scoreLayout(aRowCount: number, aMaxCount: number, aRowHeightPx: number, aLevelRows = 0): ScoreLayout {
  const rowsHeight = Math.max(0, aRowCount) * aRowHeightPx
  const curveHeight = Math.max(0, aMaxCount) * aRowHeightPx
  const levelsHeight = Math.max(0, aLevelRows) * aRowHeightPx
  const levelsTop = rowsHeight + curveHeight
  return { rowsHeight, curveTop: rowsHeight, curveHeight, levelsTop, levelsHeight, totalHeight: levelsTop + levelsHeight }
}

// --- PCV3.3 (PCV-D10, PCV-D21): слои — «все клипы» против «всех прочих голосов» микса по настоящему звуку --------------

/**
 * Наборы голосов двух слоёв: PCM-голоса микса и прочие голоса микса, в порядке расписания. Исключённые из микса и
 * приглушённые не входят — их нет в звуке, который слушает владелец. Пустой набор — у слоя нет кривой (запрос с
 * пустым набором сервер понял бы как ВЕСЬ микс и отказывает).
 */
export function scoreLayerSets(
  aVoices: readonly Pick<GTrackVoice, 'id' | 'typeIndex'>[],
  aInMix: (aVoiceId: number) => boolean,
  aMuted: (aVoiceId: number) => boolean,
): { readonly pcm: number[]; readonly others: number[] } {
  const audible = aVoices.filter((v) => aInMix(v.id) && !aMuted(v.id))
  return {
    pcm: audible.filter((v) => v.typeIndex === PCM_TYPE_INDEX).map((v) => v.id),
    others: audible.filter((v) => v.typeIndex !== PCM_TYPE_INDEX).map((v) => v.id),
  }
}

/** Ось уровней: строка партитуры на каждые 10 дБ — единица оси, как «клип = строка» у кривой одновременности. */
export const SCORE_DB_PER_ROW = 10
/** Ниже не бывает: тишина выхода движка (16 бит) — шаг квантования, 20·lg(1/32768) ≈ −90,3 дБ. */
export const SCORE_DB_QUANTUM = 20 * Math.log10(1 / 32768)

/** RMS (доли полной шкалы) → дБ полной шкалы; тишина — −∞. */
export function scoreLevelDb(aRms: number): number {
  return aRms > 0 ? 20 * Math.log10(aRms) : Number.NEGATIVE_INFINITY
}

/**
 * Нижняя граница оси уровней — из самих данных: самый тихий звучащий ведро обеих кривых, вниз до кратного
 * `SCORE_DB_PER_ROW`, но не ниже шага квантования выхода движка. null — звука нет ни в одной кривой (полосы нет).
 */
export function scoreLevelsFloorDb(aCurves: readonly (Float32Array | null)[]): number | null {
  let quietest = Number.POSITIVE_INFINITY
  for (const curve of aCurves) {
    if (curve === null) continue
    for (const v of curve) if (v > 0) quietest = Math.min(quietest, scoreLevelDb(v))
  }
  if (!Number.isFinite(quietest)) return null
  const floor = Math.floor(Math.max(quietest, SCORE_DB_QUANTUM) / SCORE_DB_PER_ROW) * SCORE_DB_PER_ROW
  return Math.min(-SCORE_DB_PER_ROW, floor)
}

/** Строк в полосе уровней при нижней границе `aFloorDb` (null — полосы нет). */
export function scoreLevelRows(aFloorDb: number | null): number {
  return aFloorDb === null ? 0 : Math.round(-aFloorDb / SCORE_DB_PER_ROW)
}

/**
 * Кривая уровня в пикселях: по столбцу холста — громчайшее ведро (пик огибающей не теряется при сжатии окна),
 * y — по оси дБ от 0 (верх полосы) до нижней границы (низ). Тишина и всё ниже границы — на низу полосы.
 */
export function scoreLevelColumns(
  aRms: Float32Array,
  aBucketSec: number,
  aWin: TimeWindow,
  aPlotX: number,
  aPlotW: number,
  aFloorDb: number,
): { readonly x: number; readonly unit: number }[] {
  const out: { x: number; unit: number }[] = []
  const span = aWin.endSec - aWin.startSec
  if (!(span > 0) || aPlotW <= 0 || aBucketSec <= 0) return out
  const columns = Math.max(1, Math.floor(aPlotW))
  const best = new Float64Array(columns).fill(-1)
  const first = Math.max(0, Math.floor(aWin.startSec / aBucketSec))
  const last = Math.min(aRms.length - 1, Math.ceil(aWin.endSec / aBucketSec))
  for (let i = first; i <= last; i += 1) {
    const t = (i + 0.5) * aBucketSec
    const c = Math.floor(((t - aWin.startSec) / span) * columns)
    if (c < 0 || c >= columns) continue
    best[c] = Math.max(best[c]!, aRms[i]!)
  }
  for (let c = 0; c < columns; c += 1) {
    if (best[c]! < 0) continue
    const db = scoreLevelDb(best[c]!)
    // unit: 1 — 0 дБ (верх полосы), 0 — нижняя граница и тише.
    const unit = Number.isFinite(db) ? Math.max(0, Math.min(1, 1 - db / aFloorDb)) : 0
    out.push({ x: aPlotX + c + 0.5, unit })
  }
  return out
}

// --- правка: перетаскивание блока по времени -------------------------------------------------------------------------

/**
 * Время точки запуска при сдвиге указателя на `aDxPx` от места нажатия: пиксели оси → секунды окна. Ниже нуля не
 * уходит; зажим между соседями делает сама модель (`setPointTime`).
 */
export function scoreDragTime(aStartSec: number, aDxPx: number, aPlotWidthPx: number, aWin: TimeWindow): number {
  const plotW = Math.max(1, aPlotWidthPx)
  return Math.max(0, aStartSec + (aDxPx / plotW) * (aWin.endSec - aWin.startSec))
}

/** Что партитуре нужно от слоя дорожек: ровно две существующие операции. */
export interface ScoreDragApi {
  setPointTime(aRef: GTrackPointRef, aTimeSec: number, aLive?: boolean): boolean
  settleLiveEdit(): boolean
}

/**
 * Жест «тащить блок» (PCV-D18): пока указатель идёт — `setPointTime(…, live)`: модель двигается сразу, внутри одной
 * открытой правки, зажатая соседями; отпускание — `setPointTime(…)` без `live`: правка закрывается ОДНИМ шагом
 * журнала; отмена жеста — исходное время живым значением и `settleLiveEdit()`: возврат к прежнему шага не даёт.
 * Сдвиг меньше порога — не перетаскивание, а клик (`end` вернёт 'click', модель не тронута).
 */
export interface ScoreDrag {
  readonly dragging: boolean
  /** Указатель сдвинулся на (dx, dy) от нажатия; true — жест уже перетаскивание. */
  move(aDxPx: number, aDyPx: number): boolean
  /** Кнопку отпустили на сдвиге (dx, dy): 'click' (порог не пройден) или 'drag' (правка закрыта). */
  end(aDxPx: number): 'click' | 'drag'
  /** Жест оборван (pointercancel, Esc): всё как было, шага нет. */
  cancel(): void
}

export function createScoreDrag(
  aApi: ScoreDragApi,
  aRef: GTrackPointRef,
  aOriginalSec: number,
  aPlotWidthPx: number,
  aWin: TimeWindow,
): ScoreDrag {
  let dragging = false
  const timeAt = (aDxPx: number): number => scoreDragTime(aOriginalSec, aDxPx, aPlotWidthPx, aWin)
  return {
    get dragging(): boolean {
      return dragging
    },
    move(aDxPx, aDyPx) {
      if (!dragging && !passedThreshold(aDxPx, aDyPx, GTRACK_DRAG_THRESHOLD_PX)) return false
      dragging = true
      aApi.setPointTime(aRef, timeAt(aDxPx), true)
      return true
    },
    end(aDxPx) {
      if (!dragging) return 'click'
      aApi.setPointTime(aRef, timeAt(aDxPx))
      dragging = false
      return 'drag'
    },
    cancel() {
      if (!dragging) return
      dragging = false
      aApi.setPointTime(aRef, aOriginalSec, true)
      aApi.settleLiveEdit()
    },
  }
}
