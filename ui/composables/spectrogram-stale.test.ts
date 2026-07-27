import { describe, expect, test } from 'bun:test'

import { mergeBands } from './spectrogram-stale'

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
