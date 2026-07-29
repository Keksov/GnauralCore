import { describe, expect, test } from 'bun:test'

import { clampFocus, focusAfterRemoval, focusByDelta, focusEdge } from './lane-focus'

const IDS = [7, 3, 11, 5] // ids are creation-ordered, the LIST order is what navigation follows

describe('focusByDelta', () => {
  test('steps down and up through the visible order', () => {
    expect(focusByDelta(IDS, 7, 1)).toBe(3)
    expect(focusByDelta(IDS, 11, 1)).toBe(5)
    expect(focusByDelta(IDS, 11, -1)).toBe(3)
  })

  test('clamps at both ends instead of wrapping (Audacity behaviour)', () => {
    expect(focusByDelta(IDS, 7, -1)).toBe(7)
    expect(focusByDelta(IDS, 5, 1)).toBe(5)
  })

  test('no focus yet -> the first lane, in either direction', () => {
    expect(focusByDelta(IDS, null, 1)).toBe(7)
    expect(focusByDelta(IDS, null, -1)).toBe(7)
  })

  test('a stale focus (lane gone) is treated as no focus', () => {
    expect(focusByDelta(IDS, 999, 1)).toBe(7)
  })

  test('an empty stack has nothing to focus', () => {
    expect(focusByDelta([], null, 1)).toBeNull()
    expect(focusByDelta([], 7, 1)).toBeNull()
  })
})

describe('focusEdge', () => {
  test('first and last', () => {
    expect(focusEdge(IDS, 'first')).toBe(7)
    expect(focusEdge(IDS, 'last')).toBe(5)
    expect(focusEdge([42], 'last')).toBe(42)
  })

  test('empty stack', () => {
    expect(focusEdge([], 'first')).toBeNull()
  })
})

describe('focusAfterRemoval', () => {
  test('removing another lane leaves the focus alone', () => {
    expect(focusAfterRemoval(IDS, 11, 7)).toBe(7)
  })

  test('removing the focused lane hands focus to the next one', () => {
    expect(focusAfterRemoval(IDS, 3, 3)).toBe(11)
  })

  test('removing the LAST lane falls back to the new last', () => {
    expect(focusAfterRemoval(IDS, 5, 5)).toBe(11)
  })

  test('removing the only lane clears the focus', () => {
    expect(focusAfterRemoval([9], 9, 9)).toBeNull()
  })

  test('no focus stays no focus', () => {
    expect(focusAfterRemoval(IDS, 3, null)).toBeNull()
  })
})

describe('clampFocus', () => {
  test('keeps a live focus, drops a stale one', () => {
    expect(clampFocus(IDS, 11)).toBe(11)
    expect(clampFocus(IDS, 999)).toBeNull()
    expect(clampFocus([], 7)).toBeNull()
    expect(clampFocus(IDS, null)).toBeNull()
  })
})

// AH2.4 (owner 2026-07-29): the focus walks the overall wave/spectrum graphs too, so the stops are
// opaque string keys and lanes are no longer the only kind. Same helpers, same rules.
describe('mixed stops: lanes plus the overall graphs (AH2.4)', () => {
  const STOPS = ['lane:7', 'lane:3', 'overall:wave', 'overall:spectrum']

  test('Down walks off the last lane INTO the overall wave, then the spectrum', () => {
    expect(focusByDelta(STOPS, 'lane:3', 1)).toBe('overall:wave')
    expect(focusByDelta(STOPS, 'overall:wave', 1)).toBe('overall:spectrum')
    expect(focusByDelta(STOPS, 'overall:spectrum', 1)).toBe('overall:spectrum') // clamped, no wrap
  })

  test('Up walks back out of the overall graphs into the lanes', () => {
    expect(focusByDelta(STOPS, 'overall:wave', -1)).toBe('lane:3')
  })

  test('the edges span the whole stack, not just the lanes', () => {
    expect(focusEdge(STOPS, 'first')).toBe('lane:7')
    expect(focusEdge(STOPS, 'last')).toBe('overall:spectrum')
  })

  test('a file with no lanes at all (plain wav) still has the overall stops', () => {
    const overallOnly = ['overall:wave', 'overall:spectrum']
    expect(focusByDelta(overallOnly, null, 1)).toBe('overall:wave')
    expect(focusEdge(overallOnly, 'last')).toBe('overall:spectrum')
  })

  test('deleting the focused lane hands focus on, even when the next stop is an overall graph', () => {
    expect(focusAfterRemoval(['lane:7', 'overall:wave'], 'lane:7', 'lane:7')).toBe('overall:wave')
  })

  test('hiding the overall wave drops a focus that sat on it', () => {
    expect(clampFocus(['lane:7', 'overall:spectrum'], 'overall:wave')).toBeNull()
  })
})
