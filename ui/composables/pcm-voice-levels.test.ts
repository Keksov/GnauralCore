// pcm-viz PCV3.4 (PCV-D11): замки чистой части «Громкости по голосам» — сумма мощностей, доли слоёв, максимум по столбцу,
// нижняя граница шкалы как вывод. Ожидания считаются от правил (мощность = (l²+r²)/2, сумма некогерентная), а не
// снимаются с вывода функций.
import { describe, expect, test } from 'bun:test'

import type { PcmClipPoint, PcmClipShape } from './pcm-clip-events'
import { pcmLevelAt, pcmClipLaunches } from './pcm-clip-events'
import { SCORE_DB_QUANTUM } from './pcm-score'
import {
  powerDb,
  voiceLayerAt,
  voiceLaunchPointAt,
  voiceLevelColumns,
  voiceLevelMaster,
  voiceLevelUnit,
  voiceLevelsFloorDb,
  voicePower,
  voiceShare,
  voiceTotalPower,
  type VoiceLevelSource,
} from './pcm-voice-levels'

const BUCKET = 0.05

/** Клип из `aBuckets` вёдер: слышимый RMS каждого канала — `aRms(i)`, сырые пики не нужны модели. */
function shape(aBuckets: number, aRms: (aBucket: number) => number | { l: number; r: number }): PcmClipShape {
  const peaks = new Float32Array(aBuckets * 6)
  for (let i = 0; i < aBuckets; i += 1) {
    const v = aRms(i)
    const l = typeof v === 'number' ? v : v.l
    const r = typeof v === 'number' ? v : v.r
    peaks[i * 6 + 2] = l
    peaks[i * 6 + 5] = r
  }
  return { durationSec: aBuckets * BUCKET, bucketSec: BUCKET, peaks }
}
/** Голос, играющий клип один раз с `aStart` на полной громкости; вторая точка — конец отрезка `aEnd`. */
function voice(aId: number, aShape: PcmClipShape, aStart: number, aEnd: number, aVol = 1): VoiceLevelSource {
  const points: PcmClipPoint[] = [
    { timeSec: aStart, volL: aVol, volR: aVol },
    { timeSec: aEnd, volL: aVol, volR: aVol },
  ]
  return { voiceId: aId, points, shape: aShape }
}
const win = (aEnd: number) => ({ startSec: 0, endSec: aEnd })

describe('мощность голоса и общая громкость', () => {
  test('мощность = (l² + r²) / 2 — та же сводка каналов, что у сводки клипа и solo-levels', () => {
    expect(voicePower({ l: 0.3, r: 0.3 })).toBeCloseTo(0.09, 12)
    expect(voicePower({ l: 0.6, r: 0 })).toBeCloseTo(0.18, 12)
    expect(voicePower({ l: 0, r: 0 })).toBe(0)
  })
  test('общая громкость умножает каналы; stereoSwap меняет её каналы местами (как в замке соответствия с движком)', () => {
    expect(voiceLevelMaster(null)).toEqual({ l: 1, r: 1 })
    expect(voiceLevelMaster({ overallVolL: 0.5, overallVolR: 1, stereoSwap: false })).toEqual({ l: 0.5, r: 1 })
    expect(voiceLevelMaster({ overallVolL: 0.5, overallVolR: 1, stereoSwap: true })).toEqual({ l: 1, r: 0.5 })
    expect(voicePower({ l: 0.4, r: 0.4 }, { l: 0.5, r: 1 })).toBeCloseTo((0.04 + 0.16) / 2, 12)
  })
  test('powerDb: 10·lg P; тишина — −∞', () => {
    expect(powerDb(1)).toBe(0)
    expect(powerDb(0.01)).toBeCloseTo(-20, 12)
    expect(powerDb(0)).toBe(Number.NEGATIVE_INFINITY)
  })
})

describe('сумма мощностей (некогерентная)', () => {
  const clip = shape(40, () => 0.1) // 2 с, RMS 0,1 → −20 дБ
  test('один голос: контур = его уровень; два равных — на 3,01 дБ выше', () => {
    const one = voiceLevelColumns([voice(1, clip, 0, 10)], win(10), 10)
    expect(powerDb(one.total[0]!)).toBeCloseTo(-20, 5)
    const two = voiceLevelColumns([voice(1, clip, 0, 10), voice(2, clip, 0, 10)], win(10), 10)
    expect(powerDb(two.total[0]!) - powerDb(one.total[0]!)).toBeCloseTo(10 * Math.log10(2), 9)
    expect(10 * Math.log10(2)).toBeCloseTo(3.0103, 4)
  })
  test('четыре равных голоса — +6,02 дБ; тихий голос в сумме почти не слышен (складываются мощности, не уровни)', () => {
    const four = voiceLevelColumns([1, 2, 3, 4].map((id) => voice(id, clip, 0, 10)), win(10), 10)
    expect(powerDb(four.total[0]!) + 20).toBeCloseTo(6.0206, 3)
    const quiet = shape(40, () => 0.001) // −60 дБ
    const mix = voiceLevelColumns([voice(1, clip, 0, 10), voice(2, quiet, 0, 10)], win(10), 10)
    expect(powerDb(mix.total[0]!)).toBeCloseTo(-20 + 10 * Math.log10(1 + 1e-4), 5)
  })
  test('тишина: нет голосов, клип закончился, громкость нулевая — контура нет (total = 0), а не −∞ дБ в данных', () => {
    expect([...voiceLevelColumns([], win(10), 10).total]).toEqual(new Array(10).fill(0))
    const cols = voiceLevelColumns([voice(1, clip, 0, 10)], win(10), 10) // клип 2 с в отрезке 10 с
    expect(cols.total[0]).toBeGreaterThan(0)
    expect(cols.total[1]).toBeGreaterThan(0) // 1…2 с ещё звучит
    for (let c = 2; c < 10; c += 1) expect(cols.total[c]).toBe(0)
    const mute = voiceLevelColumns([voice(1, clip, 0, 10, 0)], win(10), 10)
    expect(mute.total.every((p) => p === 0)).toBe(true)
  })
  test('уровень берётся из модели: огибающая громкости запуска (линейно) × RMS ведра, ровно как pcmLevelAt', () => {
    const src: VoiceLevelSource = { voiceId: 1, shape: clip, points: [{ timeSec: 0, volL: 0, volR: 0 }, { timeSec: 10, volL: 1, volR: 0.5 }] }
    const cols = voiceLevelColumns([src], win(10), 10)
    const launches = pcmClipLaunches(src.points, clip.durationSec)
    for (let c = 0; c < 2; c += 1) {
      const level = pcmLevelAt(launches, clip, cols.peakSec[c]!)
      expect(cols.total[c]).toBeCloseTo(voicePower(level), 12)
    }
    expect(cols.total[0]).toBeGreaterThan(0)
  })
})

describe('доли слоёв', () => {
  const loud = shape(40, () => 0.5) // мощность 0,25
  const soft = shape(40, () => 0.25) // мощность 0,0625
  const cols = voiceLevelColumns([voice(7, loud, 0, 10), voice(9, soft, 0, 10)], win(10), 10)
  test('толщина слоя пропорциональна мощности голоса; доли в сумме дают 1', () => {
    expect(cols.voiceIds).toEqual([7, 9])
    expect(voiceShare(cols, 0, 0)).toBeCloseTo(0.25 / 0.3125, 12)
    expect(voiceShare(cols, 1, 0)).toBeCloseTo(0.0625 / 0.3125, 12)
    expect(voiceShare(cols, 0, 0) + voiceShare(cols, 1, 0)).toBeCloseTo(1, 12)
    for (let c = 0; c < 2; c += 1) expect(cols.voice[0]![c]! + cols.voice[1]![c]!).toBeCloseTo(cols.total[c]!, 12)
  })
  test('в тишине доля — 0, слоя нет', () => {
    expect(voiceShare(cols, 0, 5)).toBe(0)
    expect(voiceLayerAt(cols, 5, 0.5)).toBe(-1)
  })
  test('слой под точкой: от контура вниз в порядке голосов; граница 0,8 разделяет голоса; низ потока — нижний слой', () => {
    expect(voiceLayerAt(cols, 0, 0)).toBe(0)
    expect(voiceLayerAt(cols, 0, 0.79)).toBe(0)
    expect(voiceLayerAt(cols, 0, 0.81)).toBe(1)
    expect(voiceLayerAt(cols, 0, 1)).toBe(1)
    expect(voiceLayerAt(cols, 0, 1.2)).toBe(-1)
    expect(voiceLayerAt(cols, 0, -0.1)).toBe(-1)
  })
  test('голос, который в этот момент молчит, слоя не имеет', () => {
    const late = voiceLevelColumns([voice(1, loud, 0, 10), voice(2, soft, 5, 10)], win(10), 10)
    expect(late.voice[1]![0]).toBe(0)
    expect(voiceShare(late, 1, 0)).toBe(0)
    expect(voiceLayerAt(late, 0, 0.99)).toBe(0)
    expect(voiceShare(late, 1, 5)).toBeGreaterThan(0)
  })
})

describe('столбец охватывает много вёдер: берётся громчайшее место, не центр', () => {
  // Один короткий громкий клип (одно ведро, 50 мс) на 3,02 с в окне 100 с на 10 столбцах (по 10 с): центр столбца — 5 с,
  // отсчёт «по центру» его бы пропустил.
  const blip = shape(1, () => 0.8)
  const src = voice(1, blip, 3.02, 20)
  test('короткий клип не теряется в широком столбце; время отсчёта — внутри клипа', () => {
    const cols = voiceLevelColumns([src], win(100), 10)
    expect(cols.total[0]).toBeCloseTo(0.64, 6)
    expect(cols.peakSec[0]!).toBeGreaterThanOrEqual(3.02)
    expect(cols.peakSec[0]!).toBeLessThan(3.07)
    for (let c = 1; c < 10; c += 1) expect(cols.total[c]).toBe(0)
  })
  test('максимум берётся по СУММЕ в один момент, а слои — доли в том же моменте (два клипа в разные вёдра не складываются)', () => {
    const a = voice(1, shape(1, () => 0.8), 1.02, 20) // 0,64 в 1,02…1,07
    const b = voice(2, shape(1, () => 0.6), 6.02, 20) // 0,36 в 6,02…6,07 — в другой момент того же столбца
    const cols = voiceLevelColumns([a, b], win(100), 10)
    expect(cols.total[0]).toBeCloseTo(0.64, 6) // не 1,00
    expect(voiceShare(cols, 0, 0)).toBeCloseTo(1, 6)
    expect(voiceShare(cols, 1, 0)).toBe(0)
  })
  test('узкий столбец (уже ведра): отсчёт — ровно в его центре, ступенька ведра видна по столбцам', () => {
    const steps = shape(4, (i) => 0.1 * (i + 1)) // 0,1 0,2 0,3 0,4 по 50 мс
    const cols = voiceLevelColumns([voice(1, steps, 0, 10)], win(0.2), 40) // столбец 5 мс
    expect(cols.total[0]).toBeCloseTo(0.01, 6)
    expect(cols.total[9]).toBeCloseTo(0.01, 6)
    expect(cols.total[10]).toBeCloseTo(0.04, 6)
    expect(cols.total[39]).toBeCloseTo(0.16, 6)
    expect(cols.peakSec[10]).toBeCloseTo(0.0525, 6)
  })
  test('окно со сдвигом начала: те же ведра, столбцы считаются от начала окна', () => {
    const cols = voiceLevelColumns([src], { startSec: 3, endSec: 4 }, 4)
    expect(cols.total[0]).toBeCloseTo(0.64, 6)
    expect(cols.total[1]).toBe(0)
  })
  test('вся сетка вёдер совпадает с мощностью модели в центре ведра (так проба сверяет с solo-levels)', () => {
    const clip = shape(40, (i) => 0.05 + 0.01 * (i % 7))
    const s: VoiceLevelSource = { voiceId: 1, shape: clip, points: [{ timeSec: 0.37, volL: 0.5, volR: 0.9 }, { timeSec: 5, volL: 1, volR: 1 }] }
    const grid = voiceTotalPower([s], win(10), 200)
    const launches = pcmClipLaunches(s.points, clip.durationSec)
    for (let i = 0; i < 200; i += 1) expect(grid[i]).toBeCloseTo(voicePower(pcmLevelAt(launches, clip, (i + 0.5) * BUCKET)), 6)
  })
})

describe('нижняя граница шкалы — вывод', () => {
  test('самый тихий звучащий отсчёт, вниз до кратного 10 дБ: −43 дБ → −50; −20 дБ → −20', () => {
    const quietLevel = Math.pow(10, -43 / 20)
    const clip = shape(40, (i) => (i < 20 ? 0.1 : quietLevel))
    expect(voiceLevelsFloorDb([voice(1, clip, 0, 10)], 10)).toBe(-50)
    expect(voiceLevelsFloorDb([voice(1, shape(40, () => 0.1), 0, 10)], 10)).toBe(-20)
  })
  test('граница — по сумме, а не по голосам: тихие места одного голоса, перекрытые громким, границу не опускают', () => {
    const quietLevel = Math.pow(10, -43 / 20)
    const quietClip = shape(40, () => quietLevel)
    const loudClip = shape(40, () => 0.1)
    expect(voiceLevelsFloorDb([voice(1, quietClip, 0, 10), voice(2, loudClip, 0, 10)], 10)).toBe(-20)
    expect(voiceLevelsFloorDb([voice(1, quietClip, 0, 10)], 10)).toBe(-50)
  })
  test('не ниже шага квантования 16 бит (−90,3 дБ → −100) и не выше −10; звука нет — null', () => {
    expect(SCORE_DB_QUANTUM).toBeCloseTo(-90.309, 3)
    expect(voiceLevelsFloorDb([voice(1, shape(40, () => 1e-9), 0, 10)], 10)).toBe(-100)
    expect(voiceLevelsFloorDb([voice(1, shape(40, () => 0.5), 0, 10)], 10)).toBe(-10) // −6 дБ → −10, не 0
    expect(voiceLevelsFloorDb([], 10)).toBeNull()
    expect(voiceLevelsFloorDb([voice(1, shape(40, () => 0.1), 0, 10, 0)], 10)).toBeNull() // громкость 0
    expect(voiceLevelsFloorDb([voice(1, shape(40, () => 0.1), 0, 10)], 0)).toBeNull()
  })
  test('граница не зависит от окна просмотра (считается по всей длине): высота графика не прыгает при прокрутке', () => {
    const clip = shape(40, (i) => (i < 20 ? 0.1 : 0.001))
    const a = voiceLevelsFloorDb([voice(1, clip, 0, 10)], 10)
    expect(a).toBe(-60)
    expect(voiceLevelsFloorDb([voice(1, clip, 0, 10)], 10)).toBe(a)
  })
  test('общая громкость расписания опускает уровень, а с ним и границу: ×0,2 по обоим каналам — на 14 дБ ниже (−20 → −34 дБ → граница −40)', () => {
    const clip = shape(40, () => 0.1)
    expect(voiceLevelsFloorDb([voice(1, clip, 0, 10)], 10, { l: 0.2, r: 0.2 })).toBe(-40)
  })
  test('высота контура на оси: 0 дБ — верх, граница — низ, тишина — 0', () => {
    expect(voiceLevelUnit(1, -60)).toBe(1)
    expect(voiceLevelUnit(Math.pow(10, -3), -60)).toBeCloseTo(0.5, 12) // −30 дБ из −60
    expect(voiceLevelUnit(Math.pow(10, -6), -60)).toBe(0)
    expect(voiceLevelUnit(Math.pow(10, -9), -60)).toBe(0) // ниже границы — на дне
    expect(voiceLevelUnit(0, -60)).toBe(0)
    expect(voiceLevelUnit(4, -60)).toBe(1) // выше полной шкалы — верх
  })
})

describe('клик по слою', () => {
  test('точка запуска — запуск, чей отрезок содержит момент; вне голоса — null', () => {
    const points: PcmClipPoint[] = [
      { timeSec: 2, volL: 1, volR: 1 }, { timeSec: 6, volL: 1, volR: 1 }, { timeSec: 9, volL: 1, volR: 1 },
    ]
    expect(voiceLaunchPointAt(points, 1, 2.5)).toBe(0)
    expect(voiceLaunchPointAt(points, 1, 6.2)).toBe(1)
    expect(voiceLaunchPointAt(points, 1, 1)).toBeNull()
    expect(voiceLaunchPointAt(points, 1, 9.5)).toBeNull()
  })
})
