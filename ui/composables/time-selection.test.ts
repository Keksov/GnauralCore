import { describe, expect, test } from 'bun:test'

import {
  nextPointTime,
  prevPointTime,
  seekTarget,
  selectionContract,
  selectionExtend,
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
