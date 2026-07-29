import { describe, expect, test } from 'bun:test'

import {
  nextPointTime,
  prevPointTime,
  seekTarget,
  selectionContract,
  selectionContractToPoint,
  selectionExtend,
  selectionExtendToPoint,
  selectionToTarget,
} from './time-selection'

const DUR = 60

describe('selectionExtend (Shift+← / Shift+→)', () => {
  test('with no selection the playhead seeds one, so the first press selects exactly one step', () => {
    expect(selectionExtend(null, 20, 'left', 1, DUR)).toEqual({ startSec: 19, endSec: 20 })
    expect(selectionExtend(null, 20, 'right', 1, DUR)).toEqual({ startSec: 20, endSec: 21 })
  })

  test('grows outward from the matching edge', () => {
    const sel = { startSec: 10, endSec: 20 }
    expect(selectionExtend(sel, 0, 'left', 2, DUR)).toEqual({ startSec: 8, endSec: 20 })
    expect(selectionExtend(sel, 0, 'right', 2, DUR)).toEqual({ startSec: 10, endSec: 22 })
  })

  test('clamps at the file edges instead of running past them', () => {
    expect(selectionExtend({ startSec: 1, endSec: 5 }, 0, 'left', 10, DUR).startSec).toBe(0)
    expect(selectionExtend({ startSec: 50, endSec: 59 }, 0, 'right', 10, DUR).endSec).toBe(DUR)
  })
})

describe('selectionContract (Ctrl+Shift+→ / Ctrl+Shift+←)', () => {
  test('shrinks from the named side', () => {
    const sel = { startSec: 10, endSec: 20 }
    expect(selectionContract(sel, 'left', 2)).toEqual({ startSec: 12, endSec: 20 })
    expect(selectionContract(sel, 'right', 2)).toEqual({ startSec: 10, endSec: 18 })
  })

  test('contracting past zero width drops the selection instead of inverting it', () => {
    expect(selectionContract({ startSec: 10, endSec: 11 }, 'left', 5)).toBeNull()
    expect(selectionContract({ startSec: 10, endSec: 11 }, 'right', 5)).toBeNull()
  })

  test('exactly zero width also drops it — a zero-width selection has no meaning here', () => {
    expect(selectionContract({ startSec: 10, endSec: 12 }, 'left', 2)).toBeNull()
  })

  test('nothing to contract without a selection', () => {
    expect(selectionContract(null, 'left', 1)).toBeNull()
  })
})

describe('selectionToTarget (Shift+Home / Shift+End / Shift+J / Shift+K)', () => {
  test('spans from the playhead to the target, either direction', () => {
    expect(selectionToTarget(20, 0, DUR)).toEqual({ startSec: 0, endSec: 20 })
    expect(selectionToTarget(20, DUR, DUR)).toEqual({ startSec: 20, endSec: DUR })
    expect(selectionToTarget(20, 35, DUR)).toEqual({ startSec: 20, endSec: 35 })
  })

  test('a target on the playhead selects nothing', () => {
    expect(selectionToTarget(20, 20, DUR)).toBeNull()
  })

  test('clamps into the file', () => {
    expect(selectionToTarget(20, 999, DUR)).toEqual({ startSec: 20, endSec: DUR })
    expect(selectionToTarget(20, -5, DUR)).toEqual({ startSec: 0, endSec: 20 })
  })
})

describe('seekTarget (Home / End / Shift+, / Shift+.)', () => {
  test('adds the delta and clamps into the file', () => {
    expect(seekTarget(20, 15, DUR)).toBe(35)
    expect(seekTarget(20, -15, DUR)).toBe(5)
    expect(seekTarget(5, -15, DUR)).toBe(0)
    expect(seekTarget(55, 15, DUR)).toBe(DUR)
  })
})

// owner 2026-07-29: repeated Shift+J / Shift+K must keep walking outward by points, and
// Ctrl+Shift+J / Ctrl+Shift+K must walk back inward.
describe('selectionExtendToPoint (Shift+J / Shift+K)', () => {
  const TIMES = [5, 10, 20, 30, 40]

  test('with no selection the playhead seeds one up to the neighbouring point', () => {
    expect(selectionExtendToPoint(null, 22, TIMES, 'left', DUR)).toEqual({ startSec: 20, endSec: 22 })
    expect(selectionExtendToPoint(null, 22, TIMES, 'right', DUR)).toEqual({ startSec: 22, endSec: 30 })
  })

  test('repeated presses keep walking outward instead of re-selecting the same point', () => {
    let sel = selectionExtendToPoint(null, 22, TIMES, 'left', DUR)
    expect(sel).toEqual({ startSec: 20, endSec: 22 })
    sel = selectionExtendToPoint(sel, 22, TIMES, 'left', DUR)
    expect(sel).toEqual({ startSec: 10, endSec: 22 })
    sel = selectionExtendToPoint(sel, 22, TIMES, 'left', DUR)
    expect(sel).toEqual({ startSec: 5, endSec: 22 })
  })

  test('growing right moves the right edge only', () => {
    const sel = { startSec: 12, endSec: 20 }
    expect(selectionExtendToPoint(sel, 0, TIMES, 'right', DUR)).toEqual({ startSec: 12, endSec: 30 })
  })

  test('null at the outer point — the caller leaves the selection alone', () => {
    expect(selectionExtendToPoint({ startSec: 5, endSec: 20 }, 0, TIMES, 'left', DUR)).toBeNull()
    expect(selectionExtendToPoint({ startSec: 20, endSec: 40 }, 0, TIMES, 'right', DUR)).toBeNull()
    expect(selectionExtendToPoint(null, 22, [], 'left', DUR)).toBeNull()
  })
})

describe('selectionContractToPoint (Ctrl+Shift+K / Ctrl+Shift+J)', () => {
  const TIMES = [5, 10, 20, 30, 40]

  test('shrinks to the next point inside, from the named side', () => {
    const sel = { startSec: 5, endSec: 40 }
    expect(selectionContractToPoint(sel, TIMES, 'left')).toEqual({ startSec: 10, endSec: 40 })
    expect(selectionContractToPoint(sel, TIMES, 'right')).toEqual({ startSec: 5, endSec: 30 })
  })

  test('repeated presses keep walking inward', () => {
    let sel: { startSec: number; endSec: number } | null = { startSec: 5, endSec: 40 }
    sel = selectionContractToPoint(sel, TIMES, 'left')
    expect(sel).toEqual({ startSec: 10, endSec: 40 })
    sel = selectionContractToPoint(sel, TIMES, 'left')
    expect(sel).toEqual({ startSec: 20, endSec: 40 })
  })

  test('collapsing onto the other edge drops the selection', () => {
    expect(selectionContractToPoint({ startSec: 20, endSec: 30 }, TIMES, 'left')).toBeNull()
    expect(selectionContractToPoint({ startSec: 20, endSec: 30 }, TIMES, 'right')).toBeNull()
  })

  test('a selection holding no point has nowhere to shrink to, so it is dropped', () => {
    expect(selectionContractToPoint({ startSec: 11, endSec: 19 }, TIMES, 'left')).toBeNull()
  })

  test('nothing to contract without a selection', () => {
    expect(selectionContractToPoint(null, TIMES, 'left')).toBeNull()
  })
})

describe('prevPointTime / nextPointTime (J / K, AH-D6)', () => {
  const TIMES = [30, 0, 12.5, 45] // deliberately unsorted — lanes group several voices

  test('steps to the nearest point on the requested side', () => {
    expect(prevPointTime(TIMES, 20)).toBe(12.5)
    expect(nextPointTime(TIMES, 20)).toBe(30)
  })

  test('standing exactly on a point steps past it instead of sticking', () => {
    expect(prevPointTime(TIMES, 30)).toBe(12.5)
    expect(nextPointTime(TIMES, 30)).toBe(45)
  })

  test('float error from a seek that landed on a point does not trap the walk', () => {
    expect(nextPointTime(TIMES, 30 + 1e-9)).toBe(45)
    expect(prevPointTime(TIMES, 30 - 1e-9)).toBe(12.5)
  })

  test('no wrap-around at the outer points', () => {
    expect(prevPointTime(TIMES, 0)).toBeNull()
    expect(nextPointTime(TIMES, 45)).toBeNull()
  })

  test('a lane with no points goes nowhere', () => {
    expect(prevPointTime([], 10)).toBeNull()
    expect(nextPointTime([], 10)).toBeNull()
  })
})
