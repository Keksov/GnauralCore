import { describe, expect, test } from 'bun:test'

import { mergeBands, visibleStaleCount } from './spectrogram-stale'

describe('visibleStaleCount (JF8.3)', () => {
  // Владелец 2026-08-04: «после двиганья точки не уходит блюр с пересчитанного фрагмента».
  // Ответ зависит от того, у КАКОГО набора спрашивать: перезапрашиваются только видимые плитки,
  // поэтому устаревшая плитка вне экрана не заменится никогда — и держала эффект навсегда.
  const tile = (aStale: boolean): { stale?: boolean } => (aStale ? { stale: true } : {})

  test('плитка вне экрана не держит блюр: считаем только нарисованное', () => {
    // Ровно случай из следа владельца: помечено 2 плитки, в плане видимых — одна.
    const visible = [tile(false), tile(false), tile(false)]
    expect(visibleStaleCount(visible)).toBe(0) // блюр снимается, хотя в кеше устаревшая ещё лежит
  })

  test('пока видимая плитка ждёт пересчёта, блюр остаётся', () => {
    expect(visibleStaleCount([tile(false), tile(true), tile(false)])).toBe(1)
  })

  test('пустой экран — считать нечего', () => {
    expect(visibleStaleCount([])).toBe(0)
  })
})

describe('mergeBands (IR7.1)', () => {
  test('merges touching and overlapping bands', () => {
    // Adjacent stale tiles share an edge. Left separate, the per-band outline would draw a hairline
    // down the middle of one continuous recomputed stretch, reading as two edits instead of one.
    expect(mergeBands([{ x: 10, width: 20 }, { x: 30, width: 20 }])).toEqual([{ x: 10, width: 40 }])
    expect(mergeBands([{ x: 10, width: 25 }, { x: 30, width: 20 }])).toEqual([{ x: 10, width: 40 }])
  })

  test('keeps genuinely separate bands apart', () => {
    expect(mergeBands([{ x: 10, width: 10 }, { x: 60, width: 10 }])).toEqual([
      { x: 10, width: 10 },
      { x: 60, width: 10 },
    ])
  })

  test('sorts by position and drops empty bands', () => {
    // Bands arrive in tile order, which is not necessarily left-to-right after a view change; an
    // unsorted merge would leave overlapping bands unmerged.
    expect(mergeBands([{ x: 60, width: 10 }, { x: 0, width: 0 }, { x: 10, width: 10 }])).toEqual([
      { x: 10, width: 10 },
      { x: 60, width: 10 },
    ])
  })

  test('empty in, empty out', () => {
    expect(mergeBands([])).toEqual([])
  })
})
