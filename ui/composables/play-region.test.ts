import { describe, expect, test } from 'bun:test'

import { playRegionAction, regionSurvivesSeek, type PlayRegion } from './play-region'

const ONCE: PlayRegion = { startSec: 10, endSec: 20, loop: false }
const LOOPED: PlayRegion = { ...ONCE, loop: true }

describe('playRegionAction (AH5.1 / AH-D5)', () => {
  test('inside the region nothing happens', () => {
    expect(playRegionAction(ONCE, 10)).toBe('none')
    expect(playRegionAction(ONCE, 19.9)).toBe('none')
    expect(playRegionAction(LOOPED, 15)).toBe('none')
  })

  test('at the end: a one-shot stops, a loop wraps', () => {
    expect(playRegionAction(ONCE, 20)).toBe('stop')
    expect(playRegionAction(LOOPED, 20)).toBe('wrap')
  })

  test('past the end too — a slow frame must not sail through the boundary', () => {
    expect(playRegionAction(ONCE, 25)).toBe('stop')
    expect(playRegionAction(LOOPED, 25)).toBe('wrap')
  })

  test('the tolerance fires just before the end, never early', () => {
    // The rAF tick that notices the end is already a frame past it; half a frame of slack keeps a
    // loop from overshooting audibly.
    expect(playRegionAction(LOOPED, 19.995)).toBe('wrap')
    expect(playRegionAction(LOOPED, 19.98)).toBe('none')
  })

  test('no region, no action', () => {
    expect(playRegionAction(null, 999)).toBe('none')
  })
})

describe('regionSurvivesSeek', () => {
  test('a seek inside the region keeps it', () => {
    expect(regionSurvivesSeek(ONCE, 10)).toBe(true)
    expect(regionSurvivesSeek(ONCE, 15)).toBe(true)
    expect(regionSurvivesSeek(ONCE, 20)).toBe(true)
  })

  test('a seek outside abandons it — yanking the user back would read as a bug', () => {
    expect(regionSurvivesSeek(ONCE, 5)).toBe(false)
    expect(regionSurvivesSeek(ONCE, 25)).toBe(false)
  })

  test('no region, nothing to survive', () => {
    expect(regionSurvivesSeek(null, 15)).toBe(false)
  })
})
