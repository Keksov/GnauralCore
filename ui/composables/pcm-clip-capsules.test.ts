// pcm-viz PCV2.1 (PCV-D6) — геометрия капсулы клипа и куски кривой громкости, по числам.
//
// Холст лишь переводит эти числа в пиксели; что капсула стоит там, где клип звучит, и пуста после —
// проверяется здесь, а в живом приложении — пробой по пикселям (evidence шага).
import { describe, expect, test } from 'bun:test'

import { CLIP_SUMMARY_PEAK_STRIDE } from '../protocol'
import { pcmCapsules, pcmCurveRuns } from './pcm-clip-capsules'
import type { PcmClipPoint, PcmClipShape } from './pcm-clip-events'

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
