// graph-dragbars GD4.1 — the pure rules of the reorder gesture (GD-D6).
// The gesture itself lives on window listeners and elementFromPoint, and there is no DOM in this
// suite; its behaviour (threshold, Esc, auto-scroll) is a probe's job in GD5.1. What is unit-tested
// here is the arithmetic those behaviours rest on, where an off-by-one is invisible on screen.
import { describe, expect, test } from 'bun:test'

import {
  AUTOSCROLL_EDGE_PX,
  AUTOSCROLL_MAX_PX,
  DRAG_THRESHOLD_PX,
  autoScrollStep,
  passedThreshold,
  resolveHit,
} from './use-reorder-drag'

describe('passedThreshold', () => {
  test('a press that has not moved is a click', () => {
    expect(passedThreshold(0, 0)).toBe(false)
  })
  test('travel is radial, not per axis', () => {
    // Exactly on the circle of radius DRAG_THRESHOLD_PX counts as a drag; just inside does not.
    expect(passedThreshold(DRAG_THRESHOLD_PX, 0)).toBe(true)
    expect(passedThreshold(0, DRAG_THRESHOLD_PX)).toBe(true)
    expect(passedThreshold(DRAG_THRESHOLD_PX - 1, 0)).toBe(false)
    // A diagonal of the same LENGTH must decide the same way as an axis-aligned one. Probed either
    // SIDE of the circle, never on it: the leg of an exact-length diagonal is irrational, so
    // `leg² + leg² === threshold²` is a coin toss in binary floating point.
    const diag = DRAG_THRESHOLD_PX / Math.SQRT2
    expect(passedThreshold(diag * 1.01, diag * 1.01)).toBe(true)
    expect(passedThreshold(diag * 0.99, diag * 0.99)).toBe(false)
  })
  test('direction does not matter', () => {
    expect(passedThreshold(-DRAG_THRESHOLD_PX, 0)).toBe(true)
    expect(passedThreshold(0, -DRAG_THRESHOLD_PX)).toBe(true)
  })
  test('the threshold is adjustable', () => {
    expect(passedThreshold(5, 0, 10)).toBe(false)
    expect(passedThreshold(10, 0, 10)).toBe(true)
  })
})

describe('resolveHit — a target is spent until the pointer comes back', () => {
  test('the first crossing of a target swaps with it', () => {
    expect(resolveHit('A', 'B', null)).toEqual({ swap: 'B', spent: 'B' })
  })
  test('THE BUG THIS EXISTS FOR: a stale DOM naming the same target again does NOT swap back', () => {
    // Measured on the live app: with pauses between the pointer moves a drag reordered; without
    // them it did nothing, because the second move still saw the pre-swap DOM and swapped back.
    const first = resolveHit('A', 'B', null)
    expect(first.swap).toBe('B')
    const second = resolveHit('A', 'B', first.spent)
    expect(second).toEqual({ swap: null, spent: 'B' })
    // …and a third, and a fourth: a burst of stale moves must stay a single swap.
    expect(resolveHit('A', 'B', second.spent).swap).toBeNull()
  })
  test('a DIFFERENT target is still swapped with straight away', () => {
    expect(resolveHit('A', 'C', 'B')).toEqual({ swap: 'C', spent: 'C' })
  })
  test('coming back over the dragged item clears the guard, so a drag-back works', () => {
    const cleared = resolveHit('A', 'A', 'B')
    expect(cleared).toEqual({ swap: null, spent: null })
    expect(resolveHit('A', 'B', cleared.spent)).toEqual({ swap: 'B', spent: 'B' })
  })
  test('over nothing droppable: no swap, and the guard is left alone', () => {
    // Leaving the stack for a moment must not re-arm the target the pointer is still hovering.
    expect(resolveHit('A', null, 'B')).toEqual({ swap: null, spent: 'B' })
  })
})

describe('autoScrollStep', () => {
  const TOP = 100
  const BOTTOM = 500
  const EDGE = AUTOSCROLL_EDGE_PX
  const MAX = AUTOSCROLL_MAX_PX
  const step = (y: number): number => autoScrollStep(y, TOP, BOTTOM)

  test('the middle of the scroller does not scroll', () => {
    expect(step((TOP + BOTTOM) / 2)).toBe(0)
    expect(step(TOP + EDGE)).toBe(0) // the zone is open at its inner edge
    expect(step(BOTTOM - EDGE)).toBe(0)
  })
  test('up is negative, down is positive', () => {
    expect(step(TOP)).toBeLessThan(0)
    expect(step(BOTTOM)).toBeGreaterThan(0)
  })
  test('speed ramps with depth into the zone, and is capped', () => {
    // Derived from the rule (depth = distance into the zone / zone width, speed = MAX * depth),
    // not read off a screen: at the very edge depth is 1, halfway in it is 0.5.
    expect(step(TOP)).toBe(-MAX)
    expect(step(TOP + EDGE / 2)).toBe(-Math.round(MAX / 2))
    expect(step(BOTTOM)).toBe(MAX)
    expect(step(BOTTOM - EDGE / 2)).toBe(Math.round(MAX / 2))
  })
  test('a pointer dragged outside the scroller keeps the full speed, never more', () => {
    expect(step(TOP - 500)).toBe(-MAX)
    expect(step(BOTTOM + 500)).toBe(MAX)
  })
  test('zero is a plain zero, never a negative zero', () => {
    // -0 is a different value to Object.is, so a `=== 0` guard downstream would miss it.
    const barely = autoScrollStep(TOP + EDGE - 0.4, TOP, BOTTOM)
    expect(Object.is(barely, -0)).toBe(false)
  })
  test('a scroller too short for two zones does not scroll at all', () => {
    // Otherwise its two zones would overlap and EVERY position inside it would scroll somewhere.
    expect(autoScrollStep(TOP, TOP, TOP + 2 * EDGE)).toBe(0)
    expect(autoScrollStep(TOP + EDGE, TOP, TOP + 2 * EDGE)).toBe(0)
    expect(autoScrollStep(TOP + 2 * EDGE, TOP, TOP + 2 * EDGE)).toBe(0)
    // One pixel taller and the edges work again.
    expect(autoScrollStep(TOP, TOP, TOP + 2 * EDGE + 1)).toBe(-MAX)
  })
  test('the zone and speed are adjustable together', () => {
    expect(autoScrollStep(TOP, TOP, BOTTOM, 10, 100)).toBe(-100)
    expect(autoScrollStep(TOP + 5, TOP, BOTTOM, 10, 100)).toBe(-50)
    expect(autoScrollStep(TOP + 10, TOP, BOTTOM, 10, 100)).toBe(0)
  })
})
