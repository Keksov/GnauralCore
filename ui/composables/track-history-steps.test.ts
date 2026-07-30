// track-editor TE4.4: the draft chain becomes journal rows here, so this is what decides what the
// track-history panel actually shows — the change count of a row and its «Было / Стало» detail.
import { describe, expect, test } from 'bun:test'

import { diffVoicePoints, draftEntriesToSteps, mergeTrackHistorySteps } from './track-history-steps'
import { isPointsDelta, type GTrackPoint, type GTrackUndoStep } from './gtrack-model'
import type { TrackDraftEntry } from './track-editor-draft-model'

function pts(spec: readonly [string, number][]): GTrackPoint[] {
  return spec.map(([id, timeSec]) => ({ id, timeSec, baseFreq: 100, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }))
}

function entry(cid: string, atMs: number, points: GTrackPoint[], kind = 'apply-row'): TrackDraftEntry {
  return {
    cid,
    payload: {
      kind,
      label: kind,
      atMs,
      anchor: { mainCid: null, voiceHash: 0 },
      voice: { description: 'Alpha', mono: false, points },
    },
  }
}

const pointsOf = (step: GTrackUndoStep) => {
  const delta = step.voices[0]!
  return isPointsDelta(delta) ? delta.points : []
}

describe('diffVoicePoints (TE4.4)', () => {
  test('an unchanged list produces no deltas', () => {
    const list = pts([['a', 0], ['b', 10]])
    expect(diffVoicePoints(list, list)).toEqual([])
  })

  test('a changed field is reported with both sides and both indexes', () => {
    const before = pts([['a', 0], ['b', 10]])
    const after = pts([['a', 0], ['b', 12]])
    const deltas = diffVoicePoints(before, after)
    expect(deltas).toHaveLength(1)
    expect(deltas[0]!.id).toBe('b')
    expect(deltas[0]!.before?.timeSec).toBe(10)
    expect(deltas[0]!.after?.timeSec).toBe(12)
    expect(deltas[0]!.beforeIndex).toBe(1)
    expect(deltas[0]!.afterIndex).toBe(1)
  })

  test('an inserted point has no before side, a removed one no after side', () => {
    const before = pts([['a', 0], ['c', 20]])
    const after = pts([['a', 0], ['b', 10], ['c', 20]])
    const inserted = diffVoicePoints(before, after)
    expect(inserted).toHaveLength(1)
    expect(inserted[0]!.before).toBeNull()
    expect(inserted[0]!.afterIndex).toBe(1)

    const removed = diffVoicePoints(after, before)
    expect(removed).toHaveLength(1)
    expect(removed[0]!.after).toBeNull()
    expect(removed[0]!.beforeIndex).toBe(1)
  })

  test('a pure reorder is not a value change — only the indexes move', () => {
    const before = pts([['a', 0], ['b', 10]])
    const after = [before[1]!, before[0]!]
    expect(diffVoicePoints(before, after)).toEqual([])
  })
})

describe('draftEntriesToSteps (TE4.4)', () => {
  // The log returns newest first, so entries[i+1] is the state this entry changed.
  const chain = [
    entry('c3', 300, pts([['a', 0], ['b', 14]])),
    entry('c2', 200, pts([['a', 0], ['b', 10]])),
    entry('c1', 100, pts([['a', 0], ['b', 10]]), 'insert-after'),
  ]

  test('each row carries its OWN change, diffed against the row below it', () => {
    const steps = draftEntriesToSteps(chain, 7)
    expect(steps.map((s) => s.id)).toEqual(['c3', 'c2', 'c1'])
    expect(pointsOf(steps[0]!)).toHaveLength(1) // 10 -> 14
    expect(pointsOf(steps[1]!)).toHaveLength(0) // unchanged points, only metadata differed
  })

  test('the oldest row of the window has nothing below it and reports no point changes', () => {
    const steps = draftEntriesToSteps(chain, 7)
    expect(pointsOf(steps[2]!)).toEqual([])
  })

  test('kind, label, time and the voice name ride along for the row', () => {
    const step = draftEntriesToSteps(chain, 7)[2]!
    expect(step.kind).toBe('insert-after')
    expect(step.atMs).toBe(100)
    const delta = step.voices[0]!
    expect(isPointsDelta(delta) ? delta.description : '').toBe('Alpha')
    expect(delta.voiceId).toBe(7)
  })

  test('an empty chain yields no rows', () => {
    expect(draftEntriesToSteps([], 7)).toEqual([])
  })
})

describe('mergeTrackHistorySteps (owner p. 19: the TRACK\'s history)', () => {
  // OLDEST FIRST is the journal panel's contract: it prepends «Исходное состояние», numbers the cursor
  // upward from it and reverses the list itself for the newest-first view. Getting this backwards put
  // the initial state at the bottom with new rows stacking just above it (owner, 2026-07-30).
  test('voices merge into ONE oldest-first stream', () => {
    const a = draftEntriesToSteps([entry('a2', 200, pts([['a', 0], ['b', 1]]))], 7)
    const b = draftEntriesToSteps([entry('b1', 300, pts([['c', 0], ['d', 1]]))], 9)
    expect(mergeTrackHistorySteps([a, b]).map((s) => s.id)).toEqual(['a2', 'b1'])
  })

  test('the oldest entry of a single voice comes first, the newest last', () => {
    const chain = draftEntriesToSteps([
      entry('c3', 300, pts([['a', 0], ['b', 14]])),
      entry('c2', 200, pts([['a', 0], ['b', 12]])),
      entry('c1', 100, pts([['a', 0], ['b', 10]])),
    ], 7)
    expect(mergeTrackHistorySteps([chain]).map((s) => s.id)).toEqual(['c1', 'c2', 'c3'])
  })

  test('equal timestamps order by id, so the stream is stable across reads', () => {
    const a = draftEntriesToSteps([entry('zzz', 100, pts([['a', 0], ['b', 1]]))], 7)
    const b = draftEntriesToSteps([entry('aaa', 100, pts([['c', 0], ['d', 1]]))], 9)
    expect(mergeTrackHistorySteps([a, b]).map((s) => s.id)).toEqual(['aaa', 'zzz'])
    expect(mergeTrackHistorySteps([b, a]).map((s) => s.id)).toEqual(['aaa', 'zzz'])
  })
})
