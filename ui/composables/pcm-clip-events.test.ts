// ЗАМКИ pcm-viz PCV1.3 (PCV-D1, PCV-D4): МОДЕЛЬ ЗАПУСКОВ КЛИПА ПО ПРАВИЛАМ ДВИЖКА.
//
// Правила — из GnauralSynth.pas / GnauralSchedule.pas (шапка pcm-clip-events.ts); точки строятся из
// записей дампа тем же segmentsToPoints, что у редактора, в обоих режимах цикличности. Что модель
// совпадает с НАСТОЯЩИМ рендером, запирает другой файл — pcm-clip-events-engine.test.ts.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleEntry } from '../protocol'
import { segmentsToPoints } from './gtrack-model'
import {
  pcmClipLaunches,
  pcmLaunchIndexAt,
  pcmLevelAt,
  pcmSoundingAt,
  pcmVolumeAt,
  type PcmClipShape,
} from './pcm-clip-events'

/** Запись дампа PCM-голоса: громкость к СЛЕДУЮЩЕЙ точке, как её считает calibrateVoice движка. */
const entry = (aStart: number, aDur: number, aVolStart: number, aVolEnd: number): GnauralScheduleEntry => ({
  startSec: aStart,
  endSec: aStart + aDur,
  durationSec: aDur,
  baseFreqStart: 0,
  baseFreqEnd: 0,
  beatFreqHalfStart: 0,
  beatFreqHalfEnd: 0,
  volLStart: aVolStart,
  volLEnd: aVolEnd,
  volRStart: aVolStart / 2,
  volREnd: aVolEnd / 2,
})

/** Громкость — линейная интерполяция в double: сравнение с точностью до 12 знаков, не побитно. */
const expectVolume = (aVol: { readonly l: number; readonly r: number }, aL: number, aR: number): void => {
  expect(aVol.l).toBeCloseTo(aL, 12)
  expect(aVol.r).toBeCloseTo(aR, 12)
}

const summary = (aLaunches: ReturnType<typeof pcmClipLaunches>) =>
  aLaunches.map((aL) => `${aL.pointIndex}@${aL.startSec}+${aL.playSec}/${aL.entrySec}${aL.truncated ? ' обрезан' : ''}`)

describe('PCV1.3 запуски клипа', () => {
  // Цикличное расписание: три записи 0–10, 10–14, 14–30; последняя точка (30 с) — конец последней
  // записи со значениями точки 0 (wrap). Клип 6 с.
  const cyclic = segmentsToPoints([entry(0, 10, 0.5, 0.8), entry(10, 4, 0.8, 0.2), entry(14, 16, 0.2, 0.5)], true)

  test('клип стартует в каждой точке с отрезком, играет один раз; короткий отрезок обрывает его', () => {
    expect(summary(pcmClipLaunches(cyclic, 6))).toEqual(['0@0+6/10', '1@10+4/4 обрезан', '2@14+6/16'])
  })

  test('конец голоса — последняя точка: после неё клип не звучит, вне голоса запуска нет', () => {
    const launches = pcmClipLaunches(cyclic, 6)
    expect(pcmSoundingAt(launches, 19.999)).toBe(true)
    expect(pcmSoundingAt(launches, 20)).toBe(false) // тишина хвоста отрезка 14–30
    expect(pcmLaunchIndexAt(launches, 29.999)).toBe(2)
    expect(pcmLaunchIndexAt(launches, 30)).toBe(-1)
    expect(pcmLaunchIndexAt(launches, -0.001)).toBe(-1)
    expect(pcmSoundingAt(launches, 9.999)).toBe(false) // клип 6 с в отрезке 10 с
    expect(pcmSoundingAt(launches, 10)).toBe(true) // перезапуск в точке
  })

  test('громкость — линейно к следующей точке; при цикличном последняя точка несёт значения точки 0', () => {
    const launches = pcmClipLaunches(cyclic, 6)
    expectVolume(pcmVolumeAt(launches[0]!, 5), 0.65, 0.325)
    expectVolume(pcmVolumeAt(launches[2]!, 30), 0.5, 0.25) // wrap: к точке 0
  })

  test('нецикличное: последняя точка своя (терминальная запись нулевой длины), клипа в ней нет', () => {
    // Дамп нецикличного: последняя запись 30–30 со своими значениями, предыдущая идёт к ним.
    const points = segmentsToPoints([entry(0, 10, 0.5, 0.8), entry(10, 20, 0.8, 0.1), entry(30, 0, 0.1, 0.1)], false)
    const launches = pcmClipLaunches(points, 6)
    expect(summary(launches)).toEqual(['0@0+6/10', '1@10+6/20'])
    expectVolume(pcmVolumeAt(launches[1]!, 30), 0.1, 0.05)
    expect(pcmLaunchIndexAt(launches, 30)).toBe(-1)
  })

  test('точка нулевой длительности в середине клип не запускает, но остаётся целью громкости', () => {
    const points = segmentsToPoints([entry(0, 10, 0.4, 0.9), entry(10, 0, 0.9, 0.2), entry(10, 10, 0.2, 0.4)], true)
    const launches = pcmClipLaunches(points, 12)
    expect(summary(launches)).toEqual(['0@0+10/10 обрезан', '2@10+10/10 обрезан'])
    expectVolume(pcmVolumeAt(launches[0]!, 10), 0.9, 0.45)
  })

  test('isStatic: одна точка или все точки в одно время — клип один раз с t=0, громкость точки 0, конца нет', () => {
    const lone = segmentsToPoints([{ ...entry(0, 0, 0.3, 0.3), endSec: 0 }], true)
    expect(summary(pcmClipLaunches(lone, 6))).toEqual(['0@0+6/Infinity'])
    const stacked = [
      { timeSec: 0, volL: 0.3, volR: 0.6 },
      { timeSec: 0, volL: 0.9, volR: 0.9 },
    ]
    const launches = pcmClipLaunches(stacked, 6)
    expect(summary(launches)).toEqual(['0@0+6/Infinity'])
    expectVolume(pcmVolumeAt(launches[0]!, 100), 0.3, 0.6)
    expect(pcmSoundingAt(launches, 5.999)).toBe(true)
    expect(pcmSoundingAt(launches, 6)).toBe(false)
    expect(pcmClipLaunches([], 6)).toEqual([])
  })

  test('клип длиннее всего голоса — обрезан в каждой точке, последний — концом голоса', () => {
    const launches = pcmClipLaunches(cyclic, 100)
    expect(launches.every((aL) => aL.truncated)).toBe(true)
    expect(launches.map((aL) => aL.playSec)).toEqual([10, 4, 16])
    expect(pcmSoundingAt(launches, 29.999)).toBe(true)
  })

  test('клип ровно в длину отрезка — не обрезан (обрезка — только когда отрезок короче)', () => {
    expect(pcmClipLaunches(cyclic, 4)[1]!.truncated).toBe(false)
  })

  test('уровень: слышимый RMS ведра клипа × громкость канала; за концом клипа — 0', () => {
    // Клип 6 с, ведра по 2 с: RMS L 0.1/0.2/0.4, R 0.05/0.1/0.2.
    const peaks = new Float32Array([
      -1, 1, 0.1, -1, 1, 0.05,
      -1, 1, 0.2, -1, 1, 0.1,
      -1, 1, 0.4, -1, 1, 0.2,
    ])
    const shape: PcmClipShape = { durationSec: 6, bucketSec: 2, peaks }
    const launches = pcmClipLaunches(cyclic, 6)
    // RMS хранится во float32 — сравнение с его точностью (7 знаков).
    const expectLevel = (aSec: number, aL: number, aR: number): void => {
      const v = pcmLevelAt(launches, shape, aSec)
      expect(v.l).toBeCloseTo(aL, 7)
      expect(v.r).toBeCloseTo(aR, 7)
    }
    expectLevel(5, 0.4 * 0.65, 0.2 * 0.325) // ведро 2 (4–6 с клипа), громкость 0.65/0.325
    expect(pcmLevelAt(launches, shape, 7)).toEqual({ l: 0, r: 0 }) // клип кончился в 6 с
    const v11 = pcmVolumeAt(launches[1]!, 11)
    expectLevel(11, 0.1 * v11.l, 0.05 * v11.r) // перезапуск в точке 1 — снова ведро 0
  })
})
