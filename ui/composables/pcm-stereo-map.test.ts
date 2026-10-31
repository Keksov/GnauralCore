// pcm-viz PCV3.5 (PCV-D12): замки чистой части «Стерео-карты» — фактический баланс запуска, средний уровень запуска,
// площадь кружка, геометрия оси Y и попадание. Ожидания считаются от правил (формула баланса из решения, среднее квадрата
// линейной громкости, сводка каналов (l²+r²)/2), а средний уровень ещё и сверяется с МОДЕЛЬЮ `pcmLevelAt` по мелким отсчётам.
import { describe, expect, test } from 'bun:test'

import { pcmClipLaunches, pcmLevelAt, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'
import {
  STEREO_MAP_INTERVALS,
  STEREO_MAP_OUTLINE_PX,
  formatBalance,
  launchBalance,
  launchMeanPower,
  stereoCircleDiameter,
  stereoMapCircles,
  stereoMapHeight,
  stereoMapHitAt,
  stereoMapInView,
  stereoMapMaxLevel,
  stereoMapTicks,
  stereoMapY,
  type StereoCircle,
  type StereoMapSource,
} from './pcm-stereo-map'

const BUCKET = 0.05

/** Клип из `aBuckets` вёдер: слышимый RMS каждого канала — `aRms(i)`. */
function shape(aBuckets: number, aRms: (aBucket: number) => { l: number; r: number }): PcmClipShape {
  const peaks = new Float32Array(aBuckets * 6)
  for (let i = 0; i < aBuckets; i += 1) {
    const v = aRms(i)
    peaks[i * 6 + 2] = v.l
    peaks[i * 6 + 5] = v.r
  }
  return { durationSec: aBuckets * BUCKET, bucketSec: BUCKET, peaks }
}
const flat = (aBuckets: number, aL: number, aR: number): PcmClipShape => shape(aBuckets, () => ({ l: aL, r: aR }))
const source = (aId: number, aShape: PcmClipShape, aPoints: PcmClipPoint[], aRmsL: number, aRmsR: number): StereoMapSource =>
  ({ voiceId: aId, points: aPoints, shape: aShape, rmsL: aRmsL, rmsR: aRmsR })
const pointBalance = (aL: number, aR: number): number => (aR - aL) / (aR + aL)

describe('фактический баланс запуска (PCV-D12)', () => {
  test('моно-клип (rmsL = rmsR): баланс = баланс самой точки', () => {
    for (const [l, r] of [[0.2, 0.6], [0.9, 0.1], [0.5, 0.5], [0.7, 0]] as const) {
      expect(launchBalance(0.3, 0.3, l, r)).toBeCloseTo(pointBalance(l, r), 12)
    }
  })
  test('стерео-клип с тихим правым каналом сдвигает кружок влево, хотя точка стоит по центру', () => {
    const balance = launchBalance(0.3, 0.03, 0.5, 0.5)!
    expect(balance).toBeCloseTo((0.03 * 0.5 - 0.3 * 0.5) / (0.03 * 0.5 + 0.3 * 0.5), 12) // формула из решения
    expect(balance).toBeCloseTo(-0.8181818, 6)
    expect(balance).toBeLessThan(pointBalance(0.5, 0.5)) // левее баланса точки (0)
  })
  test('тихий левый канал клипа — вправо; громкости точки могут вернуть кружок на место', () => {
    expect(launchBalance(0.03, 0.3, 0.5, 0.5)!).toBeGreaterThan(0.8)
    // клип в 10 раз тише слева, точка в 10 раз громче слева: произведения равны — баланс 0
    expect(launchBalance(0.03, 0.3, 1, 0.1)!).toBeCloseTo(0, 12)
  })
  test('край: звучит один канал — ±1', () => {
    expect(launchBalance(0.4, 0.4, 0, 0.7)).toBeCloseTo(1, 12)
    expect(launchBalance(0.4, 0.4, 0.7, 0)).toBeCloseTo(-1, 12)
    expect(launchBalance(0, 0.4, 0.7, 0.7)).toBeCloseTo(1, 12) // клип молчит слева
  })
  test('беззвучный запуск (оба произведения 0): баланса нет', () => {
    expect(launchBalance(0.3, 0.3, 0, 0)).toBeNull()
    expect(launchBalance(0, 0, 0.5, 0.5)).toBeNull()
    expect(launchBalance(0, 0.4, 0.5, 0)).toBeNull() // громкость только в канале, где клип молчит
    expect(launchBalance(Number.NaN, 0.3, 0.5, 0.5)).toBeNull() // испорченное число — не «баланс 0»
  })
  test('формат подсказки: знак и две цифры', () => {
    expect(formatBalance(0.35)).toBe('+0.35')
    expect(formatBalance(-1)).toBe('-1.00')
    expect(formatBalance(0)).toBe('0.00')
  })
})

describe('средний уровень запуска', () => {
  test('постоянная громкость, ровный клип: уровень = RMS клипа × громкость (по каналам, сведено (l²+r²)/2)', () => {
    const s = flat(10, 0.4, 0.2)
    const launch = pcmClipLaunches([{ timeSec: 0, volL: 0.5, volR: 0.8 }, { timeSec: 5, volL: 0.5, volR: 0.8 }], s.durationSec)[0]!
    const power = launchMeanPower(launch, s)
    expect(power).toBeCloseTo(((0.4 * 0.5) ** 2 + (0.2 * 0.8) ** 2) / 2, 6)
    // моно-громкость: ровно rms·vol
    const mono = pcmClipLaunches([{ timeSec: 0, volL: 0.5, volR: 0.5 }, { timeSec: 5, volL: 0.5, volR: 0.5 }], s.durationSec)[0]!
    expect(Math.sqrt(launchMeanPower(mono, flat(10, 0.3, 0.3)))).toBeCloseTo(0.3 * 0.5, 6)
  })
  test('обрезанный запуск усредняет только звучащую часть, а не весь клип', () => {
    // 1 с клипа: первая половина громкая (rms 1), вторая — тишина; отрезок 0,5 с обрывает клип ровно на громкой половине
    const s = shape(20, (i) => (i < 10 ? { l: 1, r: 1 } : { l: 0, r: 0 }))
    const cut = pcmClipLaunches([{ timeSec: 0, volL: 0.5, volR: 0.5 }, { timeSec: 0.5, volL: 0.5, volR: 0.5 }], s.durationSec)[0]!
    expect(cut.truncated).toBe(true)
    expect(launchMeanPower(cut, s)).toBeCloseTo(0.25, 6) // только громкая половина: 1·0,5²
    const whole = pcmClipLaunches([{ timeSec: 0, volL: 0.5, volR: 0.5 }, { timeSec: 5, volL: 0.5, volR: 0.5 }], s.durationSec)[0]!
    expect(launchMeanPower(whole, s)).toBeCloseTo(0.125, 6) // весь клип: вторая половина молчит — вдвое меньше
  })
  test('обрезка посреди ведра берёт его долю', () => {
    const s = flat(10, 1, 1)
    const cut = pcmClipLaunches([{ timeSec: 0, volL: 1, volR: 1 }, { timeSec: 0.125, volL: 1, volR: 1 }], s.durationSec)[0]!
    expect(launchMeanPower(cut, s)).toBeCloseTo(1, 6) // 0,125 с = 2,5 ведра, все единичные — среднее 1, а не «ведро целиком»
  })
  test('нарастание громкости от 0 до 1 при ровном клипе: среднее квадрата линейной функции = 1/3', () => {
    const s = flat(20, 1, 1) // 1 с
    const launch = pcmClipLaunches([{ timeSec: 0, volL: 0, volR: 0 }, { timeSec: 1, volL: 1, volR: 1 }], s.durationSec)[0]!
    expect(launch.playSec).toBeCloseTo(1, 6)
    expect(launchMeanPower(launch, s)).toBeCloseTo(1 / 3, 6)
  })
  test('сверка с моделью pcmLevelAt по мелким отсчётам: разные каналы, разные вёдра, разные рампы', () => {
    const s = shape(40, (i) => ({ l: 0.1 + 0.02 * (i % 7), r: 0.5 - 0.01 * i }))
    const points: PcmClipPoint[] = [{ timeSec: 3, volL: 0.9, volR: 0.1 }, { timeSec: 4.5, volL: 0.2, volR: 0.7 }]
    const launches = pcmClipLaunches(points, s.durationSec)
    const launch = launches[0]!
    expect(launch.truncated).toBe(true) // 1,5 с отрезка при 2 с клипа: обрезан, играет 1,5 с
    expect(launch.playSec).toBeCloseTo(1.5, 6)
    const n = 60000
    let acc = 0
    for (let i = 0; i < n; i += 1) {
      const t = launch.startSec + ((i + 0.5) / n) * launch.playSec
      const lv = pcmLevelAt(launches, s, t)
      acc += (lv.l * lv.l + lv.r * lv.r) / 2
    }
    expect(launchMeanPower(launch, s)).toBeCloseTo(acc / n, 5)
  })
  test('нулевой клип и запуск нулевой длины не звучат', () => {
    const silent = flat(10, 0, 0)
    const launch = pcmClipLaunches([{ timeSec: 0, volL: 1, volR: 1 }, { timeSec: 5, volL: 1, volR: 1 }], silent.durationSec)[0]!
    expect(launchMeanPower(launch, silent)).toBe(0)
    expect(launchMeanPower({ ...launch, playSec: 0 }, flat(10, 1, 1))).toBe(0)
  })
})

describe('кружки проекта', () => {
  const pts = (aTimes: number[], aL: number, aR: number): PcmClipPoint[] => aTimes.map((timeSec) => ({ timeSec, volL: aL, volR: aR }))

  test('моно-клип: кружок стоит на балансе точки; стерео-клип с тихим каналом — сдвинут', () => {
    const s = flat(10, 0.3, 0.3)
    const mono = stereoMapCircles([source(1, s, [{ timeSec: 0, volL: 0.2, volR: 0.6 }, { timeSec: 5, volL: 0.2, volR: 0.6 }], 0.3, 0.3)])
    expect(mono).toHaveLength(1)
    expect(mono[0]!.balance).toBeCloseTo(pointBalance(0.2, 0.6), 6)
    const wide = flat(10, 0.3, 0.03)
    const shifted = stereoMapCircles([source(2, wide, pts([0, 5], 0.5, 0.5), 0.3, 0.03)])
    expect(shifted[0]!.balance).toBeCloseTo(-0.8181818, 6) // точка по центру, кружок у левого края
  })
  test('порядок рисования: голоса расписания, внутри — по времени; индекс голоса и точка запуска сохранены', () => {
    const s = flat(10, 0.3, 0.3)
    const circles = stereoMapCircles([source(7, s, pts([0, 5, 9], 1, 1), 0.3, 0.3), source(3, s, pts([2, 6], 1, 1), 0.3, 0.3)])
    expect(circles.map((c) => [c.source, c.voiceId, c.pointIndex, c.startSec])).toEqual([[0, 7, 0, 0], [0, 7, 1, 5], [1, 3, 0, 2]])
  })
  test('беззвучные запуски карта не рисует: нулевая громкость, нулевой отрезок, обрезка в тишине клипа', () => {
    const s = flat(10, 0.3, 0.3)
    // точка 1 — нулевая громкость (запуск есть, баланса нет); точки 2 и 3 в одно время — запуска у точки 2 нет
    const circles = stereoMapCircles([source(1, s, [
      { timeSec: 0, volL: 1, volR: 1 },
      { timeSec: 5, volL: 0, volR: 0 },
      { timeSec: 8, volL: 1, volR: 1 },
      { timeSec: 8, volL: 1, volR: 1 },
      { timeSec: 12, volL: 1, volR: 1 },
    ], 0.3, 0.3)])
    expect(circles.map((c) => c.pointIndex)).toEqual([0, 3])
    // клип молчит в первой половине, запуск обрезан на ней — среднего уровня нет, кружка нет
    const lateLoud = shape(20, (i) => (i < 10 ? { l: 0, r: 0 } : { l: 1, r: 1 }))
    expect(stereoMapCircles([source(2, lateLoud, [{ timeSec: 0, volL: 1, volR: 1 }, { timeSec: 0.4, volL: 1, volR: 1 }], 0.7, 0.7)])).toHaveLength(0)
  })
  test('площадь ∝ уровень: самый громкий запуск проекта — максимальный диаметр (строка), остальные по корню отношения', () => {
    const rowH = 20
    const s = flat(10, 0.3, 0.3)
    const circles = stereoMapCircles([
      source(1, s, pts([0, 5], 1, 1), 0.3, 0.3), // уровень 0,3
      source(2, s, pts([0, 5], 0.25, 0.25), 0.3, 0.3), // громкость вчетверо меньше — уровень вчетверо меньше (0,075)
    ])
    const max = stereoMapMaxLevel(circles)
    expect(max).toBeCloseTo(0.3, 6)
    const [loud, quiet] = circles.map((c) => stereoCircleDiameter(c.level, max, rowH))
    expect(loud).toBeCloseTo(rowH, 6)
    // уровень в 4 раза меньше -> площадь в 4 раза меньше -> диаметр вдвое меньше
    expect(quiet).toBeCloseTo(rowH / 2, 6)
    expect((quiet! / loud!) ** 2).toBeCloseTo(circles[1]!.level / circles[0]!.level, 6)
    expect(stereoCircleDiameter(0, max, rowH)).toBe(0)
    expect(stereoCircleDiameter(0.3, 0, rowH)).toBe(0)
    expect(stereoMapMaxLevel([])).toBe(0)
  })
  test('в окно входят кружки, чей центр (время старта) в окне, включая границы', () => {
    const s = flat(10, 0.3, 0.3)
    const circles = stereoMapCircles([source(1, s, pts([0, 10, 20, 30, 40], 1, 1), 0.3, 0.3)])
    expect(stereoMapInView(circles, { startSec: 10, endSec: 30 }).map((c) => c.startSec)).toEqual([10, 20, 30])
    expect(stereoMapInView(circles, { startSec: 11, endSec: 19 })).toHaveLength(0)
  })
})

describe('геометрия оси Y из единиц', () => {
  const rowH = 20
  test('деления через 0,2: от −1 до +1 десять интервалов, строка на интервал, полстроки запаса сверху и снизу', () => {
    expect(STEREO_MAP_INTERVALS).toBe(10)
    expect(stereoMapHeight(rowH)).toBe(11 * rowH)
    const ticks = stereoMapTicks(rowH)
    expect(ticks).toHaveLength(11)
    expect(ticks[0]).toEqual({ balance: 1, y: rowH / 2 })
    expect(ticks[10]!.y).toBe(stereoMapHeight(rowH) - rowH / 2)
    expect(ticks[5]!.balance).toBeCloseTo(0, 12)
    for (let k = 1; k < ticks.length; k += 1) expect(ticks[k]!.y - ticks[k - 1]!.y).toBe(rowH)
    for (let k = 1; k < ticks.length; k += 1) expect(ticks[k - 1]!.balance - ticks[k]!.balance).toBeCloseTo(0.2, 12)
  })
  test('y баланса: +1 вверху, 0 в середине, −1 внизу; деление 0,2 = одна строка', () => {
    expect(stereoMapY(1, rowH)).toBe(rowH / 2)
    expect(stereoMapY(0, rowH)).toBeCloseTo(stereoMapHeight(rowH) / 2, 12)
    expect(stereoMapY(-1, rowH)).toBeCloseTo(stereoMapHeight(rowH) - rowH / 2, 12)
    expect(stereoMapY(0.8, rowH) - stereoMapY(1, rowH)).toBeCloseTo(rowH, 12)
    expect(stereoMapY(0.1, rowH)).toBeCloseTo(stereoMapY(0, rowH) - rowH / 2, 12)
    // вне −1…+1 прижимается к краю
    expect(stereoMapY(3, rowH)).toBe(stereoMapY(1, rowH))
    expect(stereoMapY(-3, rowH)).toBe(stereoMapY(-1, rowH))
    for (const t of stereoMapTicks(rowH)) expect(stereoMapY(t.balance, rowH)).toBeCloseTo(t.y, 12)
  })
  test('крайний кружок (диаметр не больше строки) целиком помещается в холст; соседние деления не перекрываются', () => {
    for (const b of [1, -1]) {
      const y = stereoMapY(b, rowH)
      const r = stereoCircleDiameter(1, 1, rowH) / 2
      expect(y - r).toBeGreaterThanOrEqual(0)
      expect(y + r).toBeLessThanOrEqual(stereoMapHeight(rowH))
    }
    const d = stereoCircleDiameter(1, 1, rowH)
    expect(stereoMapY(0.8, rowH) - stereoMapY(1, rowH)).toBeGreaterThanOrEqual(d - 1e-9) // центры на строку, диаметр — строка
  })
})

describe('попадание: сверху лежит нарисованный последним', () => {
  const rowH = 20
  const xOf = (aSec: number): number => 100 + aSec * 10 // 10 px на секунду
  const circle = (aSource: number, aPoint: number, aSec: number, aBalance: number, aLevel: number): StereoCircle =>
    ({ source: aSource, voiceId: aSource, pointIndex: aPoint, startSec: aSec, balance: aBalance, power: aLevel * aLevel, level: aLevel })

  test('попадание в центр и в пределы радиуса + половина обводки; мимо — null', () => {
    const c = circle(0, 0, 3, 0.4, 1)
    const cx = xOf(3)
    const cy = stereoMapY(0.4, rowH)
    expect(stereoMapHitAt([c], 1, rowH, cx, cy, xOf)).toBe(c)
    const r = rowH / 2 + STEREO_MAP_OUTLINE_PX / 2
    expect(stereoMapHitAt([c], 1, rowH, cx + r - 0.01, cy, xOf)).toBe(c)
    expect(stereoMapHitAt([c], 1, rowH, cx + r + 0.01, cy, xOf)).toBeNull()
    expect(stereoMapHitAt([c], 1, rowH, cx + r * 0.8, cy + r * 0.8, xOf)).toBeNull() // в углу описанного квадрата — вне круга
    expect(stereoMapHitAt([], 1, rowH, cx, cy, xOf)).toBeNull()
  })
  test('перекрытие: побеждает кружок, стоящий в списке позже', () => {
    const under = circle(0, 0, 3, 0.4, 1)
    const over = circle(1, 5, 3.2, 0.4, 1) // сдвинут на 2 px — почти полностью поверх
    const x = xOf(3.1)
    const y = stereoMapY(0.4, rowH)
    expect(stereoMapHitAt([under, over], 1, rowH, x, y, xOf)).toBe(over)
    expect(stereoMapHitAt([over, under], 1, rowH, x, y, xOf)).toBe(under) // порядок рисования решает, а не время
    // место, где лежит только нижний (за пределами верхнего)
    const onlyUnder = xOf(3) - 9
    expect(stereoMapHitAt([under, over], 1, rowH, onlyUnder, y, xOf)).toBe(under)
  })
  test('тихий кружок мельче: попадание по его собственному радиусу', () => {
    const quiet = circle(0, 0, 3, 0, 0.25) // диаметр rowH/2
    const cx = xOf(3)
    const cy = stereoMapY(0, rowH)
    expect(stereoMapHitAt([quiet], 1, rowH, cx + 7, cy, xOf)).toBeNull() // 7 > 5 + 0,5
    expect(stereoMapHitAt([quiet], 1, rowH, cx + 5, cy, xOf)).toBe(quiet)
  })
})
