import { describe, expect, test } from 'bun:test'

import { formatDurationLabel, voiceDisplayName } from './track-editor-model'

// TD1.1: the two display rules the editor's meta row and voice bars share. They used to live inline in
// TrackEditorDialog; the view is now realm-agnostic and the snapshot is built in the main window, so
// both must produce the same text wherever they run.
describe('voiceDisplayName (TD1.1)', () => {
  test('a named voice shows its name', () => {
    expect(voiceDisplayName(4, 'Alpha')).toBe('Alpha')
  })

  test('an empty or blank name falls back to #id', () => {
    expect(voiceDisplayName(4, '')).toBe('#4')
    expect(voiceDisplayName(4, '   ')).toBe('#4')
  })
})

describe('formatDurationLabel (TD1.1)', () => {
  test('whole minutes and zero-padded seconds', () => {
    expect(formatDurationLabel(0)).toBe('0:00')
    expect(formatDurationLabel(9)).toBe('0:09')
    expect(formatDurationLabel(61)).toBe('1:01')
    expect(formatDurationLabel(600)).toBe('10:00')
  })

  test('rounds to the nearest second', () => {
    expect(formatDurationLabel(59.6)).toBe('1:00')
    expect(formatDurationLabel(1.4)).toBe('0:01')
  })

  test('nonsense reads as 0:00 rather than NaN:NaN', () => {
    expect(formatDurationLabel(-5)).toBe('0:00')
    expect(formatDurationLabel(Number.NaN)).toBe('0:00')
  })
})
