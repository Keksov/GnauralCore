// pcm-viz PCV2.3 (PCV-D8) — шкала тембра: диапазон проекта, логарифм, края, тишина.
import { describe, expect, test } from 'bun:test'

import {
  TIMBRE_HUE_HIGH,
  TIMBRE_HUE_LOW,
  TIMBRE_SILENT_COLOR,
  formatCentroidHz,
  pcmTimbreColor,
  pcmTimbreHue,
  pcmTimbreScale,
  pcmTimbreUnit,
} from './pcm-timbre'

/** Оттенок из CSS-строки `hsl(H, S%, L%)`. */
function hueOf(aCss: string): number {
  const m = /^hsl\(([\d.]+), (\d+)%, (\d+)%\)$/.exec(aCss)
  if (m === null) throw new Error(`not an hsl colour: ${aCss}`)
  return Number(m[1])
}

describe('pcmTimbreScale', () => {
  test('range of the project: min and max of the centroids', () => {
    expect(pcmTimbreScale([440, 120, 5000, 880])).toEqual({ loHz: 120, hiHz: 5000 })
  })

  test('null, NaN, infinity, zero and negatives are ignored', () => {
    expect(pcmTimbreScale([null, 300, Number.NaN, Infinity, 0, -5, undefined, 900])).toEqual({ loHz: 300, hiHz: 900 })
  })

  test('no usable centroid — no scale', () => {
    expect(pcmTimbreScale([])).toBeNull()
    expect(pcmTimbreScale([null, null, Number.NaN])).toBeNull()
  })

  test('one clip — a zero-width range', () => {
    expect(pcmTimbreScale([700])).toEqual({ loHz: 700, hiHz: 700 })
  })
})

describe('pcmTimbreUnit', () => {
  const scale = { loHz: 100, hiHz: 10000 }

  test('the ends of the range map to 0 and 1', () => {
    expect(pcmTimbreUnit(scale, 100)).toBe(0)
    expect(pcmTimbreUnit(scale, 10000)).toBeCloseTo(1, 12)
  })

  test('LOG scale: the geometric mean sits in the middle', () => {
    expect(pcmTimbreUnit(scale, 1000)).toBeCloseTo(0.5, 12)
    // a linear scale would put 1000 Hz near 0.09
    expect(pcmTimbreUnit(scale, 3162.2776601683795)).toBeCloseTo(0.75, 9)
  })

  test('outside the range is clamped', () => {
    expect(pcmTimbreUnit(scale, 20)).toBe(0)
    expect(pcmTimbreUnit(scale, 20000)).toBe(1)
  })

  test('zero-width range (one clip / equal centroids) — the middle, no division by zero', () => {
    expect(pcmTimbreUnit({ loHz: 500, hiHz: 500 }, 500)).toBe(0.5)
    expect(pcmTimbreUnit({ loHz: 500, hiHz: 500 }, 9999)).toBe(0.5)
  })
})

describe('pcmTimbreColor', () => {
  const scale = { loHz: 100, hiHz: 10000 }

  test('the ends of the project range take the two ends of the ramp: warm low, cool high', () => {
    expect(hueOf(pcmTimbreColor(scale, 100))).toBeCloseTo(TIMBRE_HUE_LOW, 1)
    expect(hueOf(pcmTimbreColor(scale, 10000))).toBeCloseTo(TIMBRE_HUE_HIGH, 1)
    expect(TIMBRE_HUE_LOW).toBeLessThan(TIMBRE_HUE_HIGH)
  })

  test('hue grows monotonically with the centroid', () => {
    const hues = [100, 200, 500, 1000, 3000, 10000].map((hz) => hueOf(pcmTimbreColor(scale, hz)))
    for (let i = 1; i < hues.length; i += 1) expect(hues[i]!).toBeGreaterThan(hues[i - 1]!)
  })

  test('a single clip (or equal centroids) — the middle of the ramp', () => {
    const one = pcmTimbreScale([640])!
    expect(hueOf(pcmTimbreColor(one, 640))).toBeCloseTo(pcmTimbreHue(0.5), 1)
    const equal = pcmTimbreScale([300, 300, 300])!
    expect(pcmTimbreColor(equal, 300)).toBe(pcmTimbreColor(one, 640))
  })

  test('a centroid outside the range takes the colour of the nearest end', () => {
    expect(pcmTimbreColor(scale, 5)).toBe(pcmTimbreColor(scale, 100))
    expect(pcmTimbreColor(scale, 99999)).toBe(pcmTimbreColor(scale, 10000))
  })

  test('a silent clip (null) is the neutral grey, never a hue', () => {
    expect(pcmTimbreColor(scale, null)).toBe(TIMBRE_SILENT_COLOR)
    expect(TIMBRE_SILENT_COLOR).toMatch(/^hsl\(0, 0%, \d+%\)$/)
    expect(pcmTimbreColor(scale, Number.NaN)).toBe(TIMBRE_SILENT_COLOR)
  })

  test('the colour is a CSS string a canvas accepts', () => {
    expect(pcmTimbreColor(scale, 1000)).toMatch(/^hsl\([\d.]+, \d+%, \d+%\)$/)
  })
})

describe('formatCentroidHz', () => {
  test('whole hertz', () => {
    expect(formatCentroidHz(1234.56)).toBe('1235')
    expect(formatCentroidHz(20.2)).toBe('20')
  })
})
