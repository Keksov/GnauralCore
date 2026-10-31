// pcm-viz PCV3.5 (PCV-D12) — ЧИСТАЯ ЧАСТЬ «СТЕРЕО-КАРТЫ»: общего графика «время × баланс», кружок на запуск клипа.
//
// ЧТО РИСУЕТ КРУЖОК. X — время старта запуска, Y — ФАКТИЧЕСКИЙ баланс запуска, площадь — его средний уровень, заливка —
// тембр клипа (PCV-D8), обводка — цвет голоса.
//
// ФАКТИЧЕСКИЙ БАЛАНС (PCV-D12): `(rmsR·volR − rmsL·volL) / (rmsR·volR + rmsL·volL)`, −1 = всё в левом канале, +1 — в правом.
// `rmsL/rmsR` — слышимый RMS ВСЕГО клипа по каналам (сводка клипа, PCV-D3), `volL/volR` — громкости ТОЧКИ запуска
// (`volLStart/volRStart`). Баланс точки сам по себе, `(volR − volL)/(volR + volL)`, у клипа с собственной
// стереокартиной врёт: моно-клип (rmsL = rmsR) даёт ровно баланс точки, а стерео-клип с тихим правым каналом сдвигает
// кружок влево, даже когда точка стоит по центру. Общая громкость расписания (`overallVolL/R`, `stereoSwap`) в баланс НЕ
// входит: формула решения не знает о ней, карта показывает стереокартину самих запусков.
//
// ТИШИНА. Оба произведения нулевые (точка с обеими громкостями 0 или клип, молчащий в обоих каналах) — знаменатель 0,
// баланса нет: запуск НЕ рисуется (`null`). Не рисуется и запуск с нулевым средним уровнем (обрезанный там, где клип
// молчит) и запуск нулевой длительности (движок его не запускает, pcm-clip-events.ts).
//
// СРЕДНИЙ УРОВЕНЬ ЗАПУСКА — среднее МОЩНОСТИ модели `pcmLevelAt` (PCV-D4) по звучащей части запуска `[0, playSec]`, как RMS:
// `sqrt(mean(p))`. Мощность в момент — `(l² + r²) / 2`, каналы сведены так же, как в сводке клипа, в ручке `solo-levels` и в
// «Громкости по голосам» (pcm-voice-levels.ts). Среднее берётся ТОЧНО, без отсчётов: внутри ведра сводки RMS постоянен, а
// громкость канала линейна по отрезку, и среднее квадрата линейной функции `v(t)` между `v0` и `v1` равно `(v0² + v0·v1 +
// v1²) / 3`; значит запуск — сумма по вёдрам `rms² · это · длина куска`, делённая на `playSec`. Обрезанный запуск берёт
// только ведра до `playSec`. Постоянная громкость и ровный клип дают `rms · vol`.
//
// ПЛОЩАДЬ. Площадь ∝ уровень, поэтому диаметр ∝ `sqrt(уровень)`; самый громкий запуск ПРОЕКТА (среди кругов, которые карта
// знает) — максимальный диаметр, остальные — по отношению к нему. Постоянных «на глаз» нет.
//
// ГЕОМЕТРИЯ ИЗ ЕДИНИЦ. Ось Y размечена через 0,2 баланса: от −1 до +1 это ровно 10 интервалов. Интервал = высота ОДНОЙ
// строки текста (`measureClipRowHeight`, единица партитуры и «Громкости по голосам»), сверху и снизу — по полстроки
// запаса, чтобы крайний кружок (диаметр не больше строки, значит радиус не больше полстроки) не вылезал за холст. Максимальный диаметр — ровно
// строка: кружки на соседних делениях не перекрываются.
import { CLIP_SUMMARY_PEAK_STRIDE } from '../protocol'
import { pcmClipLaunches, pcmVolumeAt, type PcmClipLaunch, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'
import type { TimeWindow } from './spectrogram-viewport'

// --- баланс ----------------------------------------------------------------------------------------------------------

/** Фактический баланс запуска (PCV-D12); `null` — знаменатель 0, запуск беззвучен (не рисуется). */
export function launchBalance(aRmsL: number, aRmsR: number, aVolL: number, aVolR: number): number | null {
  const l = aRmsL * aVolL
  const r = aRmsR * aVolR
  const sum = l + r
  return sum > 0 ? (r - l) / sum : null
}

/** Баланс для подсказки: знак и две цифры («+0.35», «-1.00», «0.00»). */
export function formatBalance(aBalance: number): string {
  return `${aBalance > 0 ? '+' : ''}${aBalance.toFixed(2)}`
}

// --- средний уровень запуска -------------------------------------------------------------------------------------------

/**
 * Средняя мощность запуска `(l² + r²) / 2` по его звучащей части (см. шапку: точное среднее по вёдрам сводки, громкость
 * линейна). Ведро берётся по тому же правилу, что в `pcmLevelAt`: позиция в клипе = время − старт запуска, последнее ведро
 * держит остаток. 0 — запуск не звучит.
 */
export function launchMeanPower(aLaunch: PcmClipLaunch, aShape: PcmClipShape): number {
  const buckets = aShape.peaks.length / CLIP_SUMMARY_PEAK_STRIDE
  const play = aLaunch.playSec
  if (!(play > 0) || !(buckets >= 1) || !(aShape.bucketSec > 0)) return 0
  let acc = 0
  for (let b = 0; b < buckets; b += 1) {
    const t0 = b * aShape.bucketSec
    if (t0 >= play) break
    const t1 = b === buckets - 1 ? play : Math.min(play, (b + 1) * aShape.bucketSec)
    const o = b * CLIP_SUMMARY_PEAK_STRIDE
    const rmsL = aShape.peaks[o + 2]!
    const rmsR = aShape.peaks[o + 5]!
    const v0 = pcmVolumeAt(aLaunch, aLaunch.startSec + t0)
    const v1 = pcmVolumeAt(aLaunch, aLaunch.startSec + t1)
    const meanSqL = (v0.l * v0.l + v0.l * v1.l + v1.l * v1.l) / 3
    const meanSqR = (v0.r * v0.r + v0.r * v1.r + v1.r * v1.r) / 3
    acc += ((rmsL * rmsL * meanSqL + rmsR * rmsR * meanSqR) / 2) * (t1 - t0)
  }
  return acc / play
}

// --- кружки ------------------------------------------------------------------------------------------------------------

/** Что карте нужно от голоса: точки, форма клипа и RMS всего клипа по каналам из ГОТОВОЙ сводки. */
export interface StereoMapSource {
  readonly voiceId: number
  readonly points: readonly PcmClipPoint[]
  readonly shape: PcmClipShape
  readonly rmsL: number
  readonly rmsR: number
}

/** Один кружок: запуск с балансом и средним уровнем. */
export interface StereoCircle {
  /** Индекс голоса в списке `aSources` карты (цвет и заливка берутся по нему). */
  readonly source: number
  readonly voiceId: number
  /** Точка, которая запускает клип (её открывает клик). */
  readonly pointIndex: number
  readonly startSec: number
  /** −1…+1 (PCV-D12). */
  readonly balance: number
  /** Средняя мощность запуска (амплитуда², шкала −1…1). */
  readonly power: number
  /** Средний уровень запуска, RMS = sqrt(power) — то, чему пропорциональна площадь. */
  readonly level: number
}

/**
 * Кружки всех слышимых PCM-голосов с готовой сводкой, в порядке рисования: голоса расписания, внутри — по времени.
 * Беззвучные запуски (см. шапку) в список не попадают.
 */
export function stereoMapCircles(aSources: readonly StereoMapSource[]): StereoCircle[] {
  const out: StereoCircle[] = []
  aSources.forEach((s, source) => {
    for (const launch of pcmClipLaunches(s.points, s.shape.durationSec)) {
      if (!(launch.playSec > 0)) continue
      const balance = launchBalance(s.rmsL, s.rmsR, launch.volLStart, launch.volRStart)
      if (balance === null) continue
      const power = launchMeanPower(launch, s.shape)
      if (!(power > 0)) continue
      out.push({ source, voiceId: s.voiceId, pointIndex: launch.pointIndex, startSec: launch.startSec, balance, power, level: Math.sqrt(power) })
    }
  })
  return out
}

/** Самый большой средний уровень среди кружков (0 — кружков нет). */
export function stereoMapMaxLevel(aCircles: readonly StereoCircle[]): number {
  let max = 0
  for (const c of aCircles) if (c.level > max) max = c.level
  return max
}

/** Кружки, чей центр (время старта) лежит в окне, в прежнем порядке. */
export function stereoMapInView(aCircles: readonly StereoCircle[], aWin: TimeWindow): StereoCircle[] {
  return aCircles.filter((c) => c.startSec >= aWin.startSec && c.startSec <= aWin.endSec)
}

// --- геометрия ------------------------------------------------------------------------------------------------------

/** Шаг делений оси баланса. От −1 до +1 это `STEREO_MAP_INTERVALS` интервалов. */
export const STEREO_MAP_TICK_STEP = 0.2
export const STEREO_MAP_INTERVALS = Math.round(2 / STEREO_MAP_TICK_STEP)
/** Ширина обводки кружка, px: нарисованное простирается на половину её за радиус, попадание считает так же. */
export const STEREO_MAP_OUTLINE_PX = 1

/** Высота холста: интервалы по строке и по полстроки запаса сверху и снизу — `INTERVALS + 1` строк. */
export function stereoMapHeight(aRowH: number): number {
  return (STEREO_MAP_INTERVALS + 1) * aRowH
}

/** y баланса: +1 (правый канал) вверху, как на оси «Баланс» дорожек; от верха — полстроки запаса и `(1 − баланс)/шаг` интервалов. */
export function stereoMapY(aBalance: number, aRowH: number): number {
  const b = aBalance < -1 ? -1 : aBalance > 1 ? 1 : aBalance
  return aRowH / 2 + ((1 - b) / STEREO_MAP_TICK_STEP) * aRowH
}

/** Деления оси: баланс и y каждого (сверху вниз, +1 … −1). */
export function stereoMapTicks(aRowH: number): { balance: number; y: number }[] {
  const out: { balance: number; y: number }[] = []
  for (let k = 0; k <= STEREO_MAP_INTERVALS; k += 1) out.push({ balance: 1 - (2 * k) / STEREO_MAP_INTERVALS, y: aRowH / 2 + k * aRowH })
  return out
}

/** Диаметр кружка: площадь ∝ уровень, самый громкий запуск проекта — строка (`aRowH`). */
export function stereoCircleDiameter(aLevel: number, aMaxLevel: number, aRowH: number): number {
  if (!(aMaxLevel > 0) || !(aLevel > 0)) return 0
  return aRowH * Math.sqrt(Math.min(1, aLevel / aMaxLevel))
}

/**
 * Кружок под пикселем (x, y) холста или null. Просматривается с КОНЦА списка: кружок, нарисованный последним, лежит
 * сверху, значит и попадание достаётся ему. `aXOf` — время → x холста (окно просмотра у хозяина).
 */
export function stereoMapHitAt(
  aCircles: readonly StereoCircle[],
  aMaxLevel: number,
  aRowH: number,
  aX: number,
  aY: number,
  aXOf: (aSec: number) => number,
): StereoCircle | null {
  for (let i = aCircles.length - 1; i >= 0; i -= 1) {
    const c = aCircles[i]!
    const r = stereoCircleDiameter(c.level, aMaxLevel, aRowH) / 2 + STEREO_MAP_OUTLINE_PX / 2
    const dx = aX - aXOf(c.startSec)
    if (dx > r || dx < -r) continue
    const dy = aY - stereoMapY(c.balance, aRowH)
    if (dx * dx + dy * dy <= r * r) return c
  }
  return null
}
