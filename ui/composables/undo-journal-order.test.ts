// track-editor TE4.4 follow-up: the journal panel's order invariant. It exists because the panel is
// shared between journals while this rule was implicit — the main journal satisfies it for free, and the
// first other source (per-track drafts) broke it. Tested here so the rule is enforced, not remembered.
import { describe, expect, test } from 'bun:test'

import { describeStepOrderBreach, findOutOfOrderStep } from './undo-journal-order'
import type { GTrackUndoStep } from './gtrack-model'

const step = (id: string, atMs: number): GTrackUndoStep => ({ id, kind: 'point-edit', label: id, atMs, voices: [] })

describe('findOutOfOrderStep', () => {
  test('an ascending list is fine', () => {
    expect(findOutOfOrderStep([step('a', 1), step('b', 2), step('c', 3)])).toBeNull()
  })

  test('equal timestamps are fine — one batch can share an atMs', () => {
    expect(findOutOfOrderStep([step('a', 5), step('b', 5), step('c', 6)])).toBeNull()
  })

  test('empty and single-step lists are fine', () => {
    expect(findOutOfOrderStep([])).toBeNull()
    expect(findOutOfOrderStep([step('a', 9)])).toBeNull()
  })

  test('reports the first step that goes back in time', () => {
    expect(findOutOfOrderStep([step('a', 3), step('b', 2), step('c', 1)])).toBe(1)
    expect(findOutOfOrderStep([step('a', 1), step('b', 2), step('c', 1)])).toBe(2)
  })

  test('catches the exact shape of the bug: a newest-first list', () => {
    expect(findOutOfOrderStep([step('c', 300), step('b', 200), step('a', 100)])).toBe(1)
  })
})

describe('describeStepOrderBreach', () => {
  test('says nothing for a valid list', () => {
    expect(describeStepOrderBreach('main', [step('a', 1), step('b', 2)])).toBeNull()
  })

  test('names the source and both timestamps so the culprit is obvious', () => {
    const message = describeStepOrderBreach('track-draft', [step('b', 200), step('a', 100)])
    expect(message).toContain('track-draft')
    expect(message).toContain('index 1')
    expect(message).toContain('200')
    expect(message).toContain('100')
    expect(message).toContain('OLDEST FIRST')
  })
})
