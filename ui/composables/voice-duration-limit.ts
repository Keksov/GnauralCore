// point-time-bound PTB-D1/PTB-D3 (F-0121, владелец 2026-11-22: «Баг: граница в поле + движок», затем «27 ч,
// как в движке»): предел времени точки, который движок способен посчитать.
//
// ОТКУДА ЧИСЛО. Движок считает время голоса в сэмплах типа Cardinal (absoluteStart/absoluteEnd в
// GnauralSchedule.pas, FcurrentSampleCount и csc в GnauralSynth.pas). За High(Cardinal) = 2^32 − 1 сэмплов
// время МОЛЧА заворачивалось (голос 97392 с кончался на 0,451 с), а ещё дальше Round падал «Invalid
// floating point operation» и автозапись повторялась без конца (F-0121). Предел — ёмкость счётчика,
// а не подобранное число: (2^32 − 1) / 44100 ≈ 97391,5486 с (27 ч 03 мин). Та же формула в Pascal —
// GNAURAL_MAX_VOICE_DURATION_SEC (GnauralSchedule.pas); равенство чисел держит замок согласия
// voice-duration-limit.test.ts.
//
// ПОЧЕМУ ПРОВЕРЯЕТСЯ ВРЕМЯ ТОЧКИ. Длительности entry в файле — разности времён соседних точек, поэтому
// сумма длительностей голоса = время последней точки − время первой ≤ наибольшее время точки. Точка в
// пределе ⇒ голос в пределе.
//
// ЗАПАС — выведен, не подобран. Время уходит в файл квантованным до 1 мс (quantizeGnauralValue, JF1.1),
// поэтому сравнивается КВАНТОВАННОЕ значение с наибольшим временем на сетке 1 мс, не превышающим предел, —
// 97391,548 с (ввод 97391,5486 ≤ предела, но в файл ушёл бы как 97391,549 — за пределом). От 97391,548 до
// предела 0,00064 с. Движок складывает длительности в double: каждая — точная тысячная, разобранная до
// ближайшего double, ошибка суммы — порядка n·ulp(10^5) ≈ n·1,5·10⁻¹¹ с, то есть на запас ушли бы
// десятки миллионов точек одного голоса.
import { quantizeGnauralValue } from './gtrack-model'

/** Частота движка (GNAURAL_SAMPLE_RATE, GnauralSchedule.pas). */
export const GNAURAL_SAMPLE_RATE = 44100

/** Ёмкость счётчика сэмплов движка: High(Cardinal) (GNAURAL_MAX_VOICE_SAMPLES, GnauralSchedule.pas). */
export const GNAURAL_MAX_VOICE_SAMPLES = 2 ** 32 - 1

/** Предел суммарной длительности голоса в секундах — GNAURAL_MAX_VOICE_DURATION_SEC движка. */
export const GNAURAL_MAX_VOICE_DURATION_SEC = GNAURAL_MAX_VOICE_SAMPLES / GNAURAL_SAMPLE_RATE

/** Наибольшее время точки, которое поле принимает: предел на сетке 1 мс, куда время попадает в файле. */
export const GNAURAL_MAX_POINT_TIME_SEC = Math.floor(GNAURAL_MAX_VOICE_DURATION_SEC * 1000) / 1000

/**
 * PTB-D3: время точки, которое движок посчитает. Не число, NaN, бесконечность и всё, что после квантования
 * больше {@link GNAURAL_MAX_POINT_TIME_SEC}, — отказ. Отрицательное — не дело этой проверки: поле зажимает
 * его до 0, как и раньше.
 */
export function pointTimeWithinEngineLimit(aTimeSec: unknown): boolean {
  if (typeof aTimeSec !== 'number' || !Number.isFinite(aTimeSec)) return false
  return quantizeGnauralValue(aTimeSec) <= GNAURAL_MAX_POINT_TIME_SEC
}

/** Для поля, где набор ещё не стал числом («», «-», «1e»): отказ показывается только на ЧИСЛЕ за пределом. */
export function pointTimeOverEngineLimit(aTyped: unknown): boolean {
  return typeof aTyped === 'number' && !Number.isNaN(aTyped) && !pointTimeWithinEngineLimit(aTyped)
}
