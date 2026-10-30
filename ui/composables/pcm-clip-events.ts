// pcm-viz PCV1.3 (PCV-D1, PCV-D4): МОДЕЛЬ ЗАПУСКОВ КЛИПА PCM-ГОЛОСА — чистые функции.
//
// PCM-голос — не непрерывная дорожка, а секвенсор событий «в точке T запустить клип с громкостью L/R».
// Семантика движка не меняется (п. 3 плана, «Задумано, только рисуем»); здесь — её правила, по которым
// рисуются капсулы и общие графики. Правила взяты из GnauralSynth.pas / GnauralSchedule.pas:
//   · клип стартует С НАЧАЛА в каждой точке, у которой есть отрезок (следующая точка позже), играет
//     ОДИН раз, без петли: позиция в клипе — `csc − absoluteStart` (GnauralSynth.pas, ветка vtPCM);
//     сэмпл читается, пока позиция меньше длины клипа, дальше — тишина до следующей точки;
//   · конец отрезка обрывает клип: следующая точка перезапускает его, не дав доиграть («обрезка»);
//   · точка нулевой длительности клипа не запускает — проход вперёд `csc > absoluteEnd` перешагивает её
//     за один тик, — но остаётся целью громкости предыдущего отрезка;
//   · громкость в отрезке — линейно от его точки к следующей (`vol = volStart + volSpread·factor`);
//     при цикличном расписании последняя точка — это конец последнего отрезка со значениями точки 0, при
//     нецикличном — своя: разницу уже несёт список точек (gtrack-model.ts, segmentsToPoints), поэтому
//     модель работает по ТОЧКАМ и о цикличности не знает;
//   · после последней точки голос молчит (`Fended`) до конца петли;
//   · все отрезки нулевые (одна точка или все точки в одно время, `isStatic`) — голос стоит на точке 0
//     всё расписание: клип играет один раз с t=0, громкость точки 0.
// Чего модель НЕ повторяет — оно меньше миллисекунды и на графиках не видно: движок переходит на
// следующую точку на первом апдейте ПОСЛЕ её начала (апдейт — раз в 16 кадров, BB_UPDATE_PERIOD), так
// что новый клип вступает на 1…16 кадров позже точки, пропуская столько же своих первых сэмплов, а
// громкость меняется ступеньками по 16 кадров. Это не догадка: замок соответствия
// (pcm-clip-events-engine.test.ts) сверяет модель с рендером движка и выводит из этого свой допуск.
// Не учтено и флажком помечено: голос с `mono` движок сводит в (L+R)/2 — уровень такого голоса из
// RMS каналов не выводится (нужен RMS моно-суммы клипа); в Forest моно-голосов нет.

import { CLIP_SUMMARY_PEAK_STRIDE, decodeClipSummaryPeaks, type AudioClipSummary } from '../protocol'

/** Что модели нужно от точки голоса (GTrackPoint). */
export interface PcmClipPoint {
  readonly timeSec: number
  readonly volL: number
  readonly volR: number
}

/** Один запуск клипа в точке. */
export interface PcmClipLaunch {
  readonly pointIndex: number
  readonly startSec: number
  /** Длина отрезка до следующей точки; `Infinity` — статичный голос (держит точку 0 всё расписание). */
  readonly entrySec: number
  /** Сколько клип звучит: `min(длина клипа, длина отрезка)`. */
  readonly playSec: number
  /** Клип длиннее отрезка — следующая точка обрывает его. */
  readonly truncated: boolean
  readonly volLStart: number
  readonly volLEnd: number
  readonly volRStart: number
  readonly volREnd: number
}

/** Форма клипа для уровня: слышимый RMS по вёдрам из сводки (PCV-D3). */
export interface PcmClipShape {
  readonly durationSec: number
  readonly bucketSec: number
  /** Декодированные пики сводки, шаг CLIP_SUMMARY_PEAK_STRIDE: `[minL, maxL, rmsL, minR, maxR, rmsR]`. */
  readonly peaks: Float32Array
}

export const clipShapeFromSummary = (aSummary: AudioClipSummary): PcmClipShape => ({
  durationSec: aSummary.durationSec,
  bucketSec: aSummary.bucketFrames / aSummary.sampleRate,
  peaks: decodeClipSummaryPeaks(aSummary.peaksB64),
})

/** Запуски клипа по точкам голоса (в порядке времени) и длине клипа. */
export function pcmClipLaunches(aPoints: readonly PcmClipPoint[], aClipSec: number): PcmClipLaunch[] {
  if (aPoints.length === 0) return []
  const clipSec = Math.max(0, aClipSec)
  const launches: PcmClipLaunch[] = []
  for (let k = 0; k + 1 < aPoints.length; k++) {
    const a = aPoints[k]!
    const b = aPoints[k + 1]!
    const entrySec = b.timeSec - a.timeSec
    if (!(entrySec > 0)) continue // нулевая точка: запуска нет, она — цель громкости предыдущего
    launches.push({
      pointIndex: k,
      startSec: a.timeSec,
      entrySec,
      playSec: Math.min(clipSec, entrySec),
      truncated: clipSec > entrySec,
      volLStart: a.volL,
      volLEnd: b.volL,
      volRStart: a.volR,
      volREnd: b.volR,
    })
  }
  if (launches.length > 0) return launches
  // isStatic: отрезков нет — голос держит точку 0, клип один раз с t=0, конца нет.
  const p0 = aPoints[0]!
  return [{
    pointIndex: 0,
    startSec: 0,
    entrySec: Infinity,
    playSec: clipSec,
    truncated: false,
    volLStart: p0.volL,
    volLEnd: p0.volL,
    volRStart: p0.volR,
    volREnd: p0.volR,
  }]
}

/** Индекс запуска, чей отрезок содержит t (`startSec ≤ t < startSec + entrySec`); −1 — вне голоса. */
export function pcmLaunchIndexAt(aLaunches: readonly PcmClipLaunch[], aSec: number): number {
  let lo = 0
  let hi = aLaunches.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (aLaunches[mid]!.startSec <= aSec) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (found < 0) return -1
  const launch = aLaunches[found]!
  return aSec < launch.startSec + launch.entrySec ? found : -1
}

/** Звучит ли клип в момент t. */
export function pcmSoundingAt(aLaunches: readonly PcmClipLaunch[], aSec: number): boolean {
  const i = pcmLaunchIndexAt(aLaunches, aSec)
  return i >= 0 && aSec < aLaunches[i]!.startSec + aLaunches[i]!.playSec
}

/** Громкость запуска в момент t (линейно по отрезку; статичный — громкость точки 0). */
export function pcmVolumeAt(aLaunch: PcmClipLaunch, aSec: number): { readonly l: number; readonly r: number } {
  const raw = Number.isFinite(aLaunch.entrySec) ? (aSec - aLaunch.startSec) / aLaunch.entrySec : 0
  const f = raw < 0 ? 0 : raw > 1 ? 1 : raw
  return {
    l: aLaunch.volLStart + (aLaunch.volLEnd - aLaunch.volLStart) * f,
    r: aLaunch.volRStart + (aLaunch.volREnd - aLaunch.volRStart) * f,
  }
}

/** Уровень голоса в момент t по каналам: слышимый RMS ведра клипа × громкость канала; 0 — клип молчит. */
export function pcmLevelAt(
  aLaunches: readonly PcmClipLaunch[],
  aShape: PcmClipShape,
  aSec: number,
): { readonly l: number; readonly r: number } {
  const i = pcmLaunchIndexAt(aLaunches, aSec)
  if (i < 0) return { l: 0, r: 0 }
  const launch = aLaunches[i]!
  const pos = aSec - launch.startSec
  if (pos >= launch.playSec) return { l: 0, r: 0 }
  const bucketCount = aShape.peaks.length / CLIP_SUMMARY_PEAK_STRIDE
  const b = Math.min(bucketCount - 1, Math.floor(pos / aShape.bucketSec))
  if (b < 0) return { l: 0, r: 0 }
  const vol = pcmVolumeAt(launch, aSec)
  const o = b * CLIP_SUMMARY_PEAK_STRIDE
  return { l: aShape.peaks[o + 2]! * vol.l, r: aShape.peaks[o + 5]! * vol.r }
}
