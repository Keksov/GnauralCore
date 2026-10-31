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
  readonly totalHeight: number
}
export function scoreLayout(aRowCount: number, aMaxCount: number, aRowHeightPx: number): ScoreLayout {
  const rowsHeight = Math.max(0, aRowCount) * aRowHeightPx
  const curveHeight = Math.max(0, aMaxCount) * aRowHeightPx
  return { rowsHeight, curveTop: rowsHeight, curveHeight, totalHeight: rowsHeight + curveHeight }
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
