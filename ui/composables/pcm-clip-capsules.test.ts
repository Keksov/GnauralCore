// pcm-viz PCV2.1 (PCV-D6) — геометрия капсулы клипа и куски кривой громкости, по числам.
//
// Холст лишь переводит эти числа в пиксели; что капсула стоит там, где клип звучит, и пуста после —
// проверяется здесь, а в живом приложении — пробой по пикселям (evidence шага).
import { describe, expect, test } from 'bun:test'

import { CLIP_SUMMARY_PEAK_STRIDE } from '../protocol'
import {
  TORN_DEPTH_PX,
  TORN_TOOTH_PX,
  formatClipSec,
  hatchSegments,
  pcmCapsuleHitAt,
  pcmCapsules,
  pcmCurveRuns,
  pcmHatchHitAt,
  pcmHatchSpans,
  tornEdgeOffsetPx,
  tornEdgePolyline,
} from './pcm-clip-capsules'
import { pcmClipLaunches, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'

const BUCKET_SEC = 0.05

/** Клип `aSec` секунд, все вёдра с одинаковыми пиками (min/max по обоим каналам). */
function shape(aSec: number, aMin: number, aMax: number): PcmClipShape {
  const n = Math.round(aSec / BUCKET_SEC)
  const peaks = new Float32Array(n * CLIP_SUMMARY_PEAK_STRIDE)
  for (let b = 0; b < n; b += 1) {
    peaks.set([aMin, aMax, 0.1, aMin, aMax, 0.1], b * CLIP_SUMMARY_PEAK_STRIDE)
  }
  return { durationSec: aSec, bucketSec: BUCKET_SEC, peaks }
}

const pt = (timeSec: number, vol: number): PcmClipPoint => ({ timeSec, volL: vol, volR: vol })

describe('pcmCapsules', () => {
  // Клип 1 с; точки 0 / 4 / 4.5 / 10 с: первый отрезок 4 с — клип звучит 0..1 и молчит 1..4; второй
  // 0.5 с — клип обрезан на 4.5; третий 5.5 с — звучит 4.5..5.5.
  const points = [pt(0, 0.8), pt(4, 0.4), pt(4.5, 0.6), pt(10, 0.6)]
  const clip = shape(1, -0.5, 0.5)
  const view = { startSec: 0, endSec: 10, plotW: 1000 } // 100 px на секунду

  test('one capsule per launch, from the launch for playSec — and nothing in the silence after', () => {
    const caps = pcmCapsules(points, clip, view)
    expect(caps.map((c) => [c.startPx, c.endPx])).toEqual([[0, 100], [400, 450], [450, 550]])
    expect(caps.map((c) => c.launch.truncated)).toEqual([false, true, false])
    // столбцы капсулы — ровно её пиксели: 1..4 с (столбцы 100..399) не покрыты ничем
    for (const c of caps) expect(c.col0 + c.envelope.length).toBeLessThanOrEqual(Math.ceil(c.endPx))
    expect(caps.some((c) => c.col0 < 400 && c.col0 + c.envelope.length > 100)).toBeFalse()
  })

  test('the mirrored peaks sit inside 0..V: centre V/2, half-span V/2 * peak', () => {
    const [first] = pcmCapsules(points, clip, view)
    for (let i = 0; i < first!.envelope.length; i += 1) {
      const t = (first!.col0 + i + 0.5) / 100
      const v = 0.8 + (0.4 - 0.8) * (t / 4) // линейно к следующей точке
      expect(first!.envelope[i]!).toBeCloseTo(v, 5)
      expect(first!.top[i]!).toBeCloseTo((v * 1.5) / 2, 5)
      expect(first!.bottom[i]!).toBeCloseTo((v * 0.5) / 2, 5)
      expect(first!.top[i]!).toBeLessThanOrEqual(first!.envelope[i]! + 1e-6)
    }
  })

  test('raw peaks: a clip with a DC offset shows the shifted wave (п. 10 плана)', () => {
    const [c] = pcmCapsules([pt(0, 1), pt(2, 1)], shape(1, 0.3, 0.9), { startSec: 0, endSec: 2, plotW: 200 })
    expect(c!.top[0]!).toBeCloseTo(0.95, 5)
    expect(c!.bottom[0]!).toBeCloseTo(0.65, 5)
  })

  test('a column spanning several buckets takes min/max over all of them, both channels', () => {
    const s = shape(1, -0.1, 0.1)
    // ведро 7 (0.35..0.40 с): левый минимум −0.9, правый максимум 0.7
    s.peaks[7 * CLIP_SUMMARY_PEAK_STRIDE] = -0.9
    s.peaks[7 * CLIP_SUMMARY_PEAK_STRIDE + 4] = 0.7
    // 10 px на секунду: столбец 3 = 0.3..0.4 с (вёдра 6, 7)
    const [c] = pcmCapsules([pt(0, 1), pt(2, 1)], s, { startSec: 0, endSec: 2, plotW: 20 })
    expect(c!.top[3]!).toBeCloseTo(0.85, 5)
    expect(c!.bottom[3]!).toBeCloseTo(0.05, 5)
    expect(c!.top[2]!).toBeCloseTo(0.55, 5)
  })

  test('the window clips a capsule; a launch left of the window draws no start mark', () => {
    const caps = pcmCapsules(points, clip, { startSec: 0.5, endSec: 4.25, plotW: 375 })
    expect(caps.map((c) => [c.startPx, c.endPx, c.startVisible])).toEqual([[0, 50, false], [350, 375, true]])
  })

  test('nothing to draw: empty window, empty clip, voice without points', () => {
    expect(pcmCapsules(points, clip, { startSec: 2, endSec: 3, plotW: 100 })).toEqual([])
    expect(pcmCapsules(points, shape(0, 0, 0), view)).toEqual([])
    expect(pcmCapsules([], clip, view)).toEqual([])
  })
})

describe('pcmCurveRuns — solid where the clip sounds, dashed where it is silent', () => {
  test('a segment longer than the clip: solid to the clip end, dashed to the next point', () => {
    const runs = pcmCurveRuns([pt(0, 0.8), pt(4, 0.4)], 1)
    expect(runs.map((r) => [r.t0, r.t1, r.sounding])).toEqual([[0, 1, true], [1, 4, false]])
    expect(runs[0]!.v0).toBe(0.8)
    expect(runs[0]!.v1).toBeCloseTo(0.7, 12) // линейно: 0.8 + (0.4 − 0.8)·(1/4)
    expect(runs[1]!.v0).toBe(runs[0]!.v1)
    expect(runs[1]!.v1).toBe(0.4)
  })

  test('a truncated clip sounds the whole segment — no dashed run', () => {
    expect(pcmCurveRuns([pt(0, 0.5), pt(0.5, 0.5)], 1)).toEqual([{ t0: 0, v0: 0.5, t1: 0.5, v1: 0.5, sounding: true }])
  })

  test('a zero-length point keeps the vertical jump the plain curve draws', () => {
    expect(pcmCurveRuns([pt(0, 0.2), pt(2, 0.2), pt(2, 0.9), pt(3, 0.9)], 5)).toEqual([
      { t0: 0, v0: 0.2, t1: 2, v1: 0.2, sounding: true },
      { t0: 2, v0: 0.2, t1: 2, v1: 0.9, sounding: true },
      { t0: 2, v0: 0.9, t1: 3, v1: 0.9, sounding: true },
    ])
  })

  test('the runs cover the polyline end to end, with no gap', () => {
    const points = [pt(0, 0.8), pt(4, 0.4), pt(4.5, 0.6), pt(10, 0.6)]
    const runs = pcmCurveRuns(points, 1)
    expect(runs[0]!.t0).toBe(0)
    expect(runs[runs.length - 1]!.t1).toBe(10)
    for (let i = 1; i < runs.length; i += 1) {
      expect(runs[i]!.t0).toBe(runs[i - 1]!.t1)
      expect(runs[i]!.v0).toBeCloseTo(runs[i - 1]!.v1, 12)
    }
  })

  test('an empty clip: the whole curve is dashed (volume set, nothing plays)', () => {
    expect(pcmCurveRuns([pt(0, 0.5), pt(1, 0.5)], 0)).toEqual([{ t0: 0, v0: 0.5, t1: 1, v1: 0.5, sounding: false }])
  })
})

// ---- PCV2.2 ---------------------------------------------------------------------------------------------------

describe('PcmCapsule.tornEdge — рваный правый край только у обрезанного запуска, чей обрыв виден', () => {
  // Клип 1 с; точки 0 / 4 / 4.5 / 10: запуск 1 (0..4) не обрезан, запуск 2 (4..4.5) обрезан, запуск 3 (4.5..10) нет.
  const points = [pt(0, 0.8), pt(4, 0.4), pt(4.5, 0.6), pt(10, 0.6)]
  const clip = shape(1, -0.5, 0.5)

  test('the truncated launch is torn; the others are straight', () => {
    const caps = pcmCapsules(points, clip, { startSec: 0, endSec: 10, plotW: 1000 })
    expect(caps.map((c) => c.tornEdge)).toEqual([false, true, false])
  })

  test('the tear is where the next point is: the window ending before it hides it', () => {
    const caps = pcmCapsules(points, clip, { startSec: 3.9, endSec: 4.4, plotW: 500 })
    const truncated = caps.find((c) => c.launch.truncated)!
    expect(truncated.tornEdge).toBeFalse() // обрыв на 4.5 — за правой границей окна
    const wider = pcmCapsules(points, clip, { startSec: 3.9, endSec: 4.5, plotW: 600 }).find((c) => c.launch.truncated)!
    expect(wider.tornEdge).toBeTrue() // обрыв ровно на правой границе — виден
  })
})

describe('tornEdgePolyline — зубцы края', () => {
  test('the edge never leaves the capsule: every vertex is within [x − depth, x]', () => {
    for (const [from, to] of [[10, 80], [80, 10], [12.7, 13.1], [-5, 200.3]] as const) {
      const poly = tornEdgePolyline(500, from, to)
      for (const p of poly) {
        expect(p.x).toBeLessThanOrEqual(500 + 1e-9)
        expect(p.x).toBeGreaterThanOrEqual(500 - TORN_DEPTH_PX - 1e-9)
      }
    }
  })

  test('runs from yFrom to yTo, monotone in y, in either direction', () => {
    for (const [from, to] of [[10, 80], [80, 10]] as const) {
      const poly = tornEdgePolyline(500, from, to)
      expect(poly[0]!.y).toBe(from)
      expect(poly[poly.length - 1]!.y).toBe(to)
      const dir = Math.sign(to - from)
      for (let i = 1; i < poly.length; i += 1) expect(Math.sign(poly[i]!.y - poly[i - 1]!.y)).toBe(dir)
    }
  })

  test('it is a zigzag: alternating teeth, one tooth per TORN_TOOTH_PX', () => {
    // 0..60: излом на каждые ползубца, край то втянут на глубину, то на месте (60 кратно полузубцу: сам
    // конец — не излом «строго между», он в списке один раз).
    const half = TORN_TOOTH_PX / 2
    const poly = tornEdgePolyline(100, 0, 60)
    const interior = Math.ceil(60 / half) - 1
    expect(poly.length).toBe(interior + 2)
    const inner = poly.slice(1, -1).map((p) => p.x)
    for (let i = 0; i < inner.length; i += 1) expect(inner[i]!).toBeCloseTo(i % 2 === 0 ? 100 - TORN_DEPTH_PX : 100, 9)
  })

  test('the shape depends on the pixel row only: the same row tears at the same x for any range', () => {
    const a = tornEdgePolyline(300, 20, 90).find((p) => p.y === 44)!
    const b = tornEdgePolyline(300, 44, 200).find((p) => p.y === 44)!
    expect(a.x).toBe(b.x)
    expect(tornEdgeOffsetPx(44)).toBeCloseTo(a.x - 300, 9)
  })

  test('an empty range is one point', () => {
    expect(tornEdgePolyline(10, 7, 7).length).toBe(1)
  })
})

describe('pcmHatchSpans — отрезки под штриховку не ждут сводки', () => {
  const points = [pt(0, 0.8), pt(4, 0.4), pt(4.5, 0.6), pt(10, 0.6)]

  test('every segment with a length, its whole length (not the clip length), with the volume at its edges', () => {
    const spans = pcmHatchSpans(points, { startSec: 0, endSec: 10, plotW: 1000 })
    expect(spans.map((s) => [s.startPx, s.endPx])).toEqual([[0, 400], [400, 450], [450, 1000]])
    expect(spans[0]!.vStart).toBeCloseTo(0.8, 9)
    expect(spans[0]!.vEnd).toBeCloseTo(0.4, 9)
  })

  test('the window clips a span and interpolates the volume at the cut', () => {
    const [s] = pcmHatchSpans(points, { startSec: 1, endSec: 2, plotW: 100 })
    expect(s!.startPx).toBe(0)
    expect(s!.endPx).toBe(100)
    expect(s!.vStart).toBeCloseTo(0.7, 9) // 0.8 + (0.4 − 0.8)·(1/4)
    expect(s!.vEnd).toBeCloseTo(0.6, 9)
  })

  test('a zero-length point makes no span; a static voice (one point) hatches the whole schedule up to the cap', () => {
    expect(pcmHatchSpans([pt(0, 0.5), pt(2, 0.5), pt(2, 0.9)], { startSec: 0, endSec: 5, plotW: 500 }).map((s) => s.launch.pointIndex)).toEqual([0])
    const [s] = pcmHatchSpans([pt(0, 0.5)], { startSec: 0, endSec: 20, plotW: 200 }, 10)
    expect([s!.startPx, s!.endPx]).toEqual([0, 100])
    expect(pcmHatchSpans([], { startSec: 0, endSec: 20, plotW: 200 })).toEqual([])
  })
})

describe('hatchSegments', () => {
  test('45-degree strokes bottom-left to top-right, covering the box edge to edge', () => {
    const segs = hatchSegments(100, 130, 20, 50, 6)
    expect(segs.length).toBeGreaterThan(0)
    for (const s of segs) {
      expect(s.y0).toBe(50)
      expect(s.y1).toBe(20)
      expect(s.x1 - s.x0).toBe(30) // высота — 45°
    }
    // от штриха, заходящего в левый край, до последнего левее правого края
    expect(segs[0]!.x1).toBeGreaterThanOrEqual(100)
    expect(segs[0]!.x1).toBeLessThan(100 + 6) // ни одного штриха, что не задевает левый край
    expect(segs[segs.length - 1]!.x0).toBeLessThan(130)
    expect(segs[segs.length - 1]!.x0 + 6).toBeGreaterThanOrEqual(130)
    for (let i = 1; i < segs.length; i += 1) expect(segs[i]!.x0 - segs[i - 1]!.x0).toBe(6)
  })

  test('degenerate boxes give nothing', () => {
    expect(hatchSegments(10, 10, 0, 5, 6)).toEqual([])
    expect(hatchSegments(10, 20, 5, 5, 6)).toEqual([])
    expect(hatchSegments(10, 20, 0, 5, 0)).toEqual([])
  })
})

describe('pcmCapsuleHitAt / pcmHatchHitAt — какая капсула под курсором', () => {
  // Клип 1 с; сегменты 0..4 (звучит 0..1, громкость 0.8 -> 0.4), 4..4.5 (обрезан), 4.5..10.
  const points = [pt(0, 0.8), pt(4, 0.4), pt(4.5, 0.6), pt(10, 0.6)]
  const launches = pcmClipLaunches(points, 1)

  test('inside the band 0..V while the clip sounds -> that launch', () => {
    expect(pcmCapsuleHitAt(launches, 0.5, 0.3)?.pointIndex).toBe(0)
    expect(pcmCapsuleHitAt(launches, 4.2, 0.4)?.pointIndex).toBe(1) // V(4.2) = 0.4 + 0.2·0.4 = 0.48
    expect(pcmCapsuleHitAt(launches, 5.0, 0.0)?.pointIndex).toBe(2)
  })

  test('above the envelope: no capsule (the envelope is V(t), linear along the segment)', () => {
    // t = 0.5: V = 0.8 − 0.4·0.125 = 0.75
    expect(pcmCapsuleHitAt(launches, 0.5, 0.74)?.pointIndex).toBe(0)
    expect(pcmCapsuleHitAt(launches, 0.5, 0.76)).toBeNull()
    expect(pcmCapsuleHitAt(launches, 0.5, -0.01)).toBeNull()
  })

  test('in the silence after a short clip: nothing — the segment is empty there', () => {
    expect(pcmCapsuleHitAt(launches, 2, 0.1)).toBeNull()
    expect(pcmCapsuleHitAt(launches, 1.0, 0.1)).toBeNull() // конец клипа — не включительно
    expect(pcmCapsuleHitAt(launches, -1, 0.1)).toBeNull()
    expect(pcmCapsuleHitAt(launches, 12, 0.1)).toBeNull() // после последней точки
  })

  test('hatching covers the whole segment, the silence included, up to the cap', () => {
    const all = pcmClipLaunches(points, Infinity)
    expect(pcmHatchHitAt(all, 2, 0.1)?.pointIndex).toBe(0)
    expect(pcmHatchHitAt(all, 2, 0.9)).toBeNull()
    expect(pcmHatchHitAt(all, 9.9, 0.1, 10)?.pointIndex).toBe(2)
    expect(pcmHatchHitAt(all, 10, 0.1, 10)).toBeNull()
    expect(pcmHatchHitAt(pcmClipLaunches([pt(0, 0.5)], Infinity), 50, 0.2, 100)?.pointIndex).toBe(0)
  })
})

describe('formatClipSec', () => {
  test('to hundredths, no trailing zeros', () => {
    expect(formatClipSec(10)).toBe('10')
    expect(formatClipSec(2.349)).toBe('2.35')
    expect(formatClipSec(0.5)).toBe('0.5')
    expect(formatClipSec(0)).toBe('0')
  })
})
