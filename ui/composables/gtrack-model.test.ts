import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry } from '@protocol'

import {
  GTrackModel,
  clampPointTime,
  createGTrackHistory,
  describeStepChanges,
  describeStepScheduleChanges,
  describeStepVoiceMonoChanges,
  describeStepVoiceNameChanges,
  describeUniformFieldChanges,
  editableToSchedule,
  pointBalance,
  pointBeatFreq,
  pointVolume,
  pointsToSegments,
  scheduleContentSignature,
  isPointsDelta,
  segmentsToPoints,
  trimUndoJournal,
  type GTrackPoint,
  type GTrackUndoJournal,
  type GTrackVoice,
} from './gtrack-model'
// NP1.1: the table ops are the other half of `delete-rows` / `append-point`; see the describe below.
import { appendPoint as appendPointOp, deletePoints } from './point-table-ops'

function entry(startSec: number, endSec: number, over: Partial<GnauralScheduleEntry> = {}): GnauralScheduleEntry {
  return {
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200,
    baseFreqEnd: 200,
    beatFreqHalfStart: 5,
    beatFreqHalfEnd: 5,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
    ...over,
  }
}

// NP1.1: `over` lets a test build the same voice NON-cyclically (`{ cyclic: false }`) — the only way
// to watch a point's own values survive at the tail, because under the wrap the model mirrors the
// last point onto the first at every commit (JF7.6/mirrorCyclicTail). Existing callers pass nothing
// and get exactly the schedule they always got.
function fixture(entries: GnauralScheduleEntry[], over: Partial<GnauralScheduleData> = {}): GnauralScheduleData {
  return {
    title: 'T',
    author: 'A',
    description: 'D',
    totalTimeSec: entries.length > 0 ? entries[entries.length - 1]!.endSec : 0,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 1,
    voices: [
      {
        id: 7,
        type: 'tone',
        typeIndex: 0,
        description: 'voice',
        hidden: false,
        muted: false,
        mono: false,
        color: '#abcdef',
        audioFilePath: '',
        totalDurationSec: entries.length > 0 ? entries[entries.length - 1]!.endSec : 0,
        entryCount: entries.length,
        entries,
      },
    ],
    ...over,
  }
}

describe('gtrack segments<->points (GT1.1)', () => {
  test('N segments -> N+1 points (boundaries)', () => {
    const points = segmentsToPoints([
      entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200 }),
      entry(10, 20, { baseFreqStart: 200, baseFreqEnd: 300 }),
    ])
    expect(points.length).toBe(3)
    expect(points.map((p) => p.timeSec)).toEqual([0, 10, 20])
    expect(points.map((p) => p.baseFreq)).toEqual([100, 200, 300])
  })

  test('empty schedule -> no points', () => {
    expect(segmentsToPoints([])).toEqual([])
  })

  test('round-trips segments -> points -> segments on continuous input', () => {
    const segs = [
      entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200, volLStart: 0.5, volLEnd: 0.8 }),
      entry(10, 25, { baseFreqStart: 200, baseFreqEnd: 150, volLStart: 0.8, volLEnd: 0.2 }),
    ]
    expect(pointsToSegments(segmentsToPoints(segs))).toEqual(segs)
  })
})

describe('gtrack derived axes (GT-D6)', () => {
  const p: GTrackPoint = { timeSec: 0, baseFreq: 200, beatFreqHalf: 5, volL: 0.25, volR: 0.75 }
  test('beat = 2*half, volume = mean, balance from L/R', () => {
    expect(pointBeatFreq(p)).toBe(10)
    expect(pointVolume(p)).toBeCloseTo(0.5, 9)
    expect(pointBalance(p)).toBeCloseTo(0.5, 9) // right-heavy
    expect(pointBalance({ ...p, volL: 1, volR: 1 })).toBe(0) // centred
    expect(pointBalance({ ...p, volL: 0, volR: 0 })).toBe(0) // guard /0
    expect(pointBalance({ ...p, volL: 1, volR: 0 })).toBe(-1) // full left
  })
})

describe('gtrack model construction + serialization', () => {
  test('constructor builds points; toSchedule() round-trips the dump shape', () => {
    const data = fixture([
      entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200 }),
      entry(10, 20, { baseFreqStart: 200, baseFreqEnd: 300 }),
    ])
    const model = new GTrackModel(data)
    expect(model.schedule.voices[0]!.points.length).toBe(3)
    const back = model.toSchedule()
    expect(back.voices[0]!.entries).toEqual(data.voices[0]!.entries)
    expect(back.voiceCount).toBe(1)
    expect(back.voices[0]!.entryCount).toBe(2)
  })

  test('editableToSchedule preserves voice metadata', () => {
    const data = fixture([entry(0, 5)])
    const out = editableToSchedule(new GTrackModel(data).schedule)
    expect(out.voices[0]!.color).toBe('#abcdef')
    expect(out.voices[0]!.mono).toBe(false)
    expect(out.voices[0]!.totalDurationSec).toBe(5)
  })
})

describe('gtrack model mutations require a transaction', () => {
  test('mutating outside a transaction throws', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    expect(() => model.setPointField(7, 0, 'baseFreq', 123)).toThrow(/transaction/)
  })

  test('edit() wraps begin/commit and applies the change', () => {
    const model = new GTrackModel(fixture([entry(0, 10, { baseFreqStart: 100 })]))
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 440))
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(440)
    expect(model.canUndo).toBe(true)
  })

  test('edit() rolls back on a thrown mutator', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    const before = model.schedule
    expect(() => model.edit(() => { throw new Error('boom') })).toThrow('boom')
    expect(model.schedule).toBe(before)
    expect(model.inTransaction).toBe(false)
  })

  test('each change yields a new top-level reference (for reactivity)', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    const before = model.schedule
    model.edit(() => model.setPointField(7, 0, 'volL', 0.3))
    expect(model.schedule).not.toBe(before)
  })
})

describe('gtrack model setPointFields + movePoint clamping', () => {
  test('setPointFields patches multiple fields; rejects non-finite', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => model.setPointFields(7, 0, { baseFreq: 300, volR: 0.4 }))
    const p = model.schedule.voices[0]!.points[0]!
    expect(p.baseFreq).toBe(300)
    expect(p.volR).toBe(0.4)
    expect(() => model.edit(() => model.setPointFields(7, 0, { volL: Number.NaN }))).toThrow(/non-finite/)
  })

  test('movePoint clamps time between neighbours and returns applied time', () => {
    const model = new GTrackModel(fixture([
      entry(0, 10),
      entry(10, 20),
    ]))
    // points at t=0,10,20. Move the middle point.
    let applied = 0
    model.edit(() => { applied = model.movePoint(7, 1, 999) })
    expect(applied).toBe(20) // clamped to next neighbour
    expect(model.schedule.voices[0]!.points[1]!.timeSec).toBe(20)
    model.edit(() => { applied = model.movePoint(7, 1, -5) })
    expect(applied).toBe(0) // clamped to previous neighbour (now at t=0)
  })

  test('movePoint can set a value field simultaneously', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    model.edit(() => model.movePoint(7, 1, 12, 'baseFreq', 250))
    const p = model.schedule.voices[0]!.points[1]!
    expect(p.timeSec).toBe(12)
    expect(p.baseFreq).toBe(250)
  })

  test('out-of-range point index throws', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    expect(() => model.edit(() => model.setPointField(7, 9, 'baseFreq', 1))).toThrow(/out of range/)
  })
})

describe('gtrack model undo/redo', () => {
  test('undo/redo restore state; redo cleared by a new edit', () => {
    const model = new GTrackModel(fixture([entry(0, 10, { baseFreqStart: 100 })]))
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 200))
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 300))
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(300)

    expect(model.undo()).toBe(true)
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(200)
    expect(model.canRedo).toBe(true)

    expect(model.redo()).toBe(true)
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(300)

    model.undo()
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 999)) // new edit clears redo
    expect(model.canRedo).toBe(false)
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(999)
  })

  test('undo on empty history returns false', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    expect(model.undo()).toBe(false)
    expect(model.redo()).toBe(false)
  })

  test('a no-op transaction leaves no undo entry', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => { /* touch nothing */ })
    expect(model.canUndo).toBe(false)
  })

  test('cancelEdit restores the pre-transaction state', () => {
    const model = new GTrackModel(fixture([entry(0, 10, { baseFreqStart: 100 })]))
    model.beginEdit()
    model.setPointField(7, 0, 'baseFreq', 500)
    model.cancelEdit()
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(100)
    expect(model.inTransaction).toBe(false)
  })
})

describe('gtrack model dirty tracking', () => {
  test('dirty toggles with edits; undo back to saved clears it; markSaved resets baseline', () => {
    const model = new GTrackModel(fixture([entry(0, 10, { baseFreqStart: 100 })]))
    expect(model.isDirty).toBe(false)

    model.edit(() => model.setPointField(7, 0, 'baseFreq', 200))
    expect(model.isDirty).toBe(true)

    model.undo() // back to the loaded (saved) state
    expect(model.isDirty).toBe(false)

    model.redo()
    expect(model.isDirty).toBe(true)

    model.markSaved()
    expect(model.isDirty).toBe(false)

    model.undo() // now undoing goes to a state different from the new baseline
    expect(model.isDirty).toBe(true)
  })
})

describe('gtrack model insert/remove points (GT1.3 / GT-D8)', () => {
  test('insertPoint adds an interpolated point strictly inside a segment', () => {
    const model = new GTrackModel(fixture([
      entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200, volLStart: 0, volLEnd: 1, volRStart: 0, volREnd: 1 }),
    ]))
    // points at t=0 (base100,vol0) and t=10 (base200,vol1).
    let idx = -1
    model.edit(() => { idx = model.insertPoint(7, 5) })
    expect(idx).toBe(1)
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(3)
    expect(pts[1]!.timeSec).toBe(5)
    expect(pts[1]!.baseFreq).toBeCloseTo(150, 9) // halfway
    expect(pts[1]!.volL).toBeCloseTo(0.5, 9)
  })

  test('insertPoint rejects a time not strictly inside a segment', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    expect(() => model.edit(() => model.insertPoint(7, 0))).toThrow(/strictly inside/) // on a boundary
    expect(() => model.edit(() => model.insertPoint(7, 99))).toThrow(/strictly inside/) // outside
  })

  test('removePoint deletes a vertex; GT10.33 allows emptying the voice entirely', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)])) // 3 points
    model.edit(() => model.removePoint(7, 1))
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 20])
    // GT10.33 (owner 2026-07-12): no min-2 floor — a voice may be emptied (Undo is the safety net).
    model.edit(() => model.removePoint(7, 0))
    model.edit(() => model.removePoint(7, 0))
    expect(model.schedule.voices[0]!.points).toEqual([])
    // out-of-range still throws
    expect(() => model.edit(() => model.removePoint(7, 0))).toThrow(/out of range/)
  })

  test('insert then remove round-trips via undo', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => model.insertPoint(7, 5))
    expect(model.schedule.voices[0]!.points.length).toBe(3)
    model.undo()
    expect(model.schedule.voices[0]!.points.length).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// new-project NP1.1 (NP-D7 / NP-D14, owner п. 4 и п. 7): a voice may hold 0, 1 or N points, and
// appendPoint is the ONE way to put a point where there is no segment to be inside of — past the
// last one, or into an empty voice. insertPoint keeps its rule (strictly inside) and gains an
// optional override of single value fields.
// ---------------------------------------------------------------------------

const VALS = { baseFreq: 321, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }

/**
 * The value fields of voice 7's points — what an undo of a point operation must put back.
 *
 * Deliberately NOT currentSignature. Measured while writing these tests (2026-09-15, reproduced on
 * HEAD with movePoint alone, so it predates NP1.1 entirely): undo restores the POINTS but leaves
 * `totalTimeSec` at the value the undone edit produced, because the duration is recomputed only in
 * commitEdit and is not part of any delta — while signature() DOES include it. So after undoing an
 * edit that changed a voice's end, the signature never matches its pre-edit self and isDirty is
 * stuck true. Comparing signatures here would have locked that defect in as expected behaviour.
 */
function pointFields(m: GTrackModel): number[][] {
  return m.schedule.voices[0]!.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR])
}

describe('appendPoint — a point past the end (NP-D7)', () => {
  test('into an EMPTY voice: the first point, at 0, with the caller\'s values', () => {
    const model = new GTrackModel(fixture([]), [], createGTrackHistory())
    expect(model.schedule.voices[0]!.points).toEqual([])
    let idx = -1
    model.edit(() => { idx = model.appendPoint(7, 0, VALS) })
    expect(idx).toBe(0)
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(1)
    expect(pts[0]!.timeSec).toBe(0)
    expect(pts[0]!.baseFreq).toBe(321)
    expect(pts[0]!.beatFreqHalf).toBe(7)
    expect(pts[0]!.volL).toBe(0.25)
    expect(pts[0]!.volR).toBe(0.75)
    // BM-D2/PS-D2: a fresh identity and a fresh serial, exactly as insertPoint mints them.
    expect(typeof pts[0]!.id).toBe('string')
    expect(pts[0]!.serial).toBe(1)
  })

  test('GT10.33 + NP-D7: an emptied voice is no longer a dead end — Undo is no longer the ONLY way back', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    model.edit(() => { model.removePoint(7, 1); model.removePoint(7, 0) })
    expect(model.schedule.voices[0]!.points).toEqual([])
    // Before NP1.1 this threw: insertPoint needs a segment and nothing else could add a point.
    model.edit(() => model.appendPoint(7, 0, VALS))
    expect(model.schedule.voices[0]!.points.length).toBe(1)
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(321)
  })

  test('into a SINGLE-POINT voice: the second point creates the voice\'s first segment', () => {
    // Non-cyclic on purpose: under the wrap the tail cannot hold its own values (JF7.6), and this
    // test is about the values the caller passed arriving intact.
    const model = new GTrackModel(fixture([entry(0, 0)], { cyclic: false }), [], createGTrackHistory())
    expect(model.schedule.voices[0]!.points.length).toBe(1)
    let idx = -1
    model.edit(() => { idx = model.appendPoint(7, 10, VALS) })
    expect(idx).toBe(1)
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([0, 10])
    expect(pts[1]!.baseFreq).toBe(321)
    expect(pts[1]!.volR).toBe(0.75)
    expect(pts[0]!.baseFreq).toBe(200) // the point that was already there is untouched
  })

  test('after the LAST point of an N-point voice, values verbatim (non-cyclic)', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)], { cyclic: false }), [], createGTrackHistory())
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 10])
    let idx = -1
    model.edit(() => { idx = model.appendPoint(7, 30, VALS) })
    expect(idx).toBe(2)
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([0, 10, 30])
    expect(pts[2]!.baseFreq).toBe(321)
    expect(pts[2]!.beatFreqHalf).toBe(7)
    expect(model.schedule.totalTimeSec).toBe(30) // the duration follows the new end
  })

  test('JF7.6 trap: under the WRAP the appended tail loses its own values to point[0]', () => {
    // Not a defect of appendPoint — the cyclic format has no slot for the last point's values, and
    // the model holds that invariant at commit. Anything that appends under the wrap must expect it.
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    model.edit(() => model.appendPoint(7, 30, VALS))
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(4)
    expect(pts[3]!.timeSec).toBe(30) // time is the tail's OWN value
    expect(pts[3]!.baseFreq).toBe(pts[0]!.baseFreq)
    expect(pts[3]!.volR).toBe(pts[0]!.volR)
  })

  test('refuses everything that is not an append', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const steps = model.historySteps.length
    // exactly on the last point, and strictly inside a segment — insertPoint's business
    expect(() => model.edit(() => model.appendPoint(7, 20, VALS))).toThrow(/not after the last point/)
    expect(() => model.edit(() => model.appendPoint(7, 5, VALS))).toThrow(/not after the last point/)
    expect(() => model.edit(() => model.appendPoint(7, 5, VALS))).toThrow(/use insertPoint/)
    // before the first point: the format counts durations from it, so there is nowhere to put one
    expect(() => model.edit(() => model.appendPoint(7, -1, VALS))).toThrow(/not representable/)
    // an empty voice admits ONE time only — 0
    const empty = new GTrackModel(fixture([]), [], createGTrackHistory())
    expect(() => empty.edit(() => empty.appendPoint(7, 5, VALS))).toThrow(/must be at 0/)
    expect(empty.schedule.voices[0]!.points).toEqual([])
    // non-finite input, time and values alike
    expect(() => model.edit(() => model.appendPoint(7, Number.NaN, VALS))).toThrow(/non-finite append time/)
    expect(() => model.edit(() => model.appendPoint(7, 30, { ...VALS, volL: Number.NaN }))).toThrow(/non-finite value for volL/)
    // nothing was committed by any of them
    expect(model.historySteps.length).toBe(steps)
    expect(model.schedule.voices[0]!.points.length).toBe(3)
  })

  test('outside a transaction, and on a preparse-locked voice', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [7], createGTrackHistory())
    expect(() => model.appendPoint(7, 30, VALS)).toThrow(/transaction/)
    expect(() => model.edit(() => model.appendPoint(7, 30, VALS))).toThrow(/preparse-locked/)
  })

  test('one undoable step; undo removes the point and redo puts it back', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const before = pointFields(model)
    model.edit(() => model.appendPoint(7, 30, VALS), 'point-insert')
    expect(model.schedule.voices[0]!.points.length).toBe(3)
    expect(model.historySteps.length).toBe(1)
    expect(model.historySteps[0]!.kind).toBe('point-insert')

    expect(model.undo()).toBe(true)
    expect(model.schedule.voices[0]!.points.length).toBe(2)
    expect(pointFields(model)).toEqual(before)

    expect(model.redo()).toBe(true)
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(3)
    expect(pts[2]!.timeSec).toBe(30)
  })

  test('PS-D2: the appended serial is fresh and never a reused number', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const before = model.schedule.voices[0]!.points.map((p) => p.serial!)
    model.edit(() => model.appendPoint(7, 30, VALS))
    model.edit(() => model.removePoint(7, 3))
    model.edit(() => model.appendPoint(7, 40, VALS))
    const after = model.schedule.voices[0]!.points
    expect(new Set(after.map((p) => p.id)).size).toBe(after.length)
    expect(new Set(after.map((p) => p.serial)).size).toBe(after.length)
    // the second append does NOT reuse the serial the deleted one had
    expect(after[3]!.serial).toBeGreaterThan(Math.max(...before) + 1)
  })
})

// NP1.1: the two halves the track editor's `delete-rows` / `append-point` actually compose — the
// pure transform and the model primitive. Each is pinned in its own file; what neither could show
// alone is that the pair now survives being taken down to 0 and 1 points (before NP-D7 the floor
// lived in BOTH of them, so the table silently refused to commit).
describe('table transforms through replaceVoicePoints (NP-D7)', () => {
  test('delete-rows may take a voice to one point and then to none', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const voice = (): GTrackVoice => model.schedule.voices[0]!
    expect(voice().points.length).toBe(3)

    model.edit(() => model.replaceVoicePoints(7, deletePoints(voice().points, [1, 2], 'in-place')!), 'point-remove')
    expect(voice().points.map((p) => p.timeSec)).toEqual([0])

    model.edit(() => model.replaceVoicePoints(7, deletePoints(voice().points, [0], 'in-place')!), 'point-remove')
    expect(voice().points).toEqual([])
    expect(model.historySteps.length).toBe(2)
  })

  test('append-point works on a single-point voice; on an EMPTY one only the model op can (NP6.1)', () => {
    const model = new GTrackModel(fixture([entry(0, 0)], { cyclic: false }), [], createGTrackHistory())
    const voice = (): GTrackVoice => model.schedule.voices[0]!
    expect(voice().points.length).toBe(1)

    model.edit(() => model.replaceVoicePoints(7, appendPointOp(voice().points, 1)!), 'point-insert')
    expect(voice().points.map((p) => p.timeSec)).toEqual([0, 1])

    // Emptied: the pure op has no values to copy, so the table stays a no-op until the owner's
    // defaults land (NP3.1/NP6.1). appendPoint is the way back, and it takes the values from here.
    model.edit(() => model.replaceVoicePoints(7, []), 'point-remove')
    expect(appendPointOp(model.schedule.voices[0]!.points, 1)).toBeNull()
    model.edit(() => model.appendPoint(7, 0, VALS), 'point-insert')
    expect(voice().points.length).toBe(1)
    expect(voice().points[0]!.baseFreq).toBe(321)
  })
})

describe('insertPoint with explicit values (NP-D14)', () => {
  const ramp = () => fixture([
    entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200, volLStart: 0, volLEnd: 1, volRStart: 0, volREnd: 1 }),
  ])

  test('no third argument: every field interpolates, exactly as before NP1.1', () => {
    const model = new GTrackModel(ramp(), [], createGTrackHistory())
    let idx = -1
    model.edit(() => { idx = model.insertPoint(7, 5) })
    const p = model.schedule.voices[0]!.points[idx]!
    expect(p.timeSec).toBe(5)
    expect(p.baseFreq).toBe(150)
    expect(p.beatFreqHalf).toBe(5)
    expect(p.volL).toBe(0.5)
    expect(p.volR).toBe(0.5)
  })

  test('an empty override object is the same thing — the default argument IS {}', () => {
    const plain = new GTrackModel(ramp(), [], createGTrackHistory())
    plain.edit(() => plain.insertPoint(7, 5))
    const spelled = new GTrackModel(ramp(), [], createGTrackHistory())
    spelled.edit(() => spelled.insertPoint(7, 5, {}))
    const fields = (m: GTrackModel): number[][] =>
      m.schedule.voices[0]!.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR])
    expect(fields(spelled)).toEqual(fields(plain))
  })

  test('a given field lands verbatim; the others still interpolate', () => {
    const model = new GTrackModel(ramp(), [], createGTrackHistory())
    let idx = -1
    model.edit(() => { idx = model.insertPoint(7, 5, { baseFreq: 777 }) })
    const p = model.schedule.voices[0]!.points[idx]!
    expect(p.baseFreq).toBe(777)
    expect(p.volL).toBe(0.5)
    expect(p.volR).toBe(0.5)
    expect(p.beatFreqHalf).toBe(5)
  })

  test('all four may be given at once, and 0 is a value like any other (not "absent")', () => {
    const model = new GTrackModel(ramp(), [], createGTrackHistory())
    let idx = -1
    model.edit(() => { idx = model.insertPoint(7, 5, { baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 }) })
    const p = model.schedule.voices[0]!.points[idx]!
    expect([p.baseFreq, p.beatFreqHalf, p.volL, p.volR]).toEqual([0, 0, 0, 0])
  })

  test('a non-finite override is refused, and the segment rule still governs', () => {
    const model = new GTrackModel(ramp(), [], createGTrackHistory())
    expect(() => model.edit(() => model.insertPoint(7, 5, { volR: Number.POSITIVE_INFINITY })))
      .toThrow(/non-finite value for volR/)
    // NP-D7: insertPoint did NOT take over appendPoint's job — outside a segment it still refuses.
    expect(() => model.edit(() => model.insertPoint(7, 30, { baseFreq: 1 }))).toThrow(/strictly inside/)
    expect(model.historySteps.length).toBe(0)
  })
})

// track-editor TE2.2: the voice-identity mutators the per-track editor needs. They were the two
// fields commitEdit already knew how to diff but nothing could write.
describe('gtrack voice identity mutators (TE2.2)', () => {
  test('setVoiceDescription / setVoiceMono change the voice and mark it dirty', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => {
      model.setVoiceDescription(7, 'Alpha')
      model.setVoiceMono(7, true)
    })
    expect(model.schedule.voices[0]!.description).toBe('Alpha')
    expect(model.schedule.voices[0]!.mono).toBe(true)
    expect(model.isDirty).toBe(true)
  })

  test('both fields of one transaction collapse into ONE undoable step', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => {
      model.setVoiceDescription(7, 'Alpha')
      model.setVoiceMono(7, true)
    })
    expect(model.historySteps.length).toBe(1)
    // A voice-level change is the whole-voice delta branch, not the compact points delta.
    expect(isPointsDelta(model.historySteps[0]!.voices[0]!)).toBe(false)

    expect(model.undo()).toBe(true)
    expect(model.schedule.voices[0]!.description).toBe('voice')
    expect(model.schedule.voices[0]!.mono).toBe(false)
    expect(model.isDirty).toBe(false)

    expect(model.redo()).toBe(true)
    expect(model.schedule.voices[0]!.description).toBe('Alpha')
    expect(model.schedule.voices[0]!.mono).toBe(true)
  })

  test('VNC5.1 (F-0027, req 4): describeStepVoiceNameChanges даёт diff имени для тултипа журнала', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    const orig = model.schedule.voices[0]!.description
    model.edit(() => model.setVoiceDescription(7, 'Alpha'), 'voice-name')
    expect(describeStepVoiceNameChanges(model.historySteps[0]!)).toEqual([
      { voiceId: 7, before: orig, after: 'Alpha' },
    ])
    // Шаг без смены имени тултипа не получает: mono — та же legacy-форма, но имя не двигалось;
    // точечный шаг — компактная форма без voice-level полей вовсе.
    model.edit(() => model.setVoiceMono(7, true), 'voice-mono')
    expect(describeStepVoiceNameChanges(model.historySteps[1]!)).toEqual([])
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 123))
    expect(describeStepVoiceNameChanges(model.historySteps[2]!)).toEqual([])
  })

  test('VNC6.1 (req 5): describeStepVoiceMonoChanges и describeStepScheduleChanges — дельты для тултипов', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => model.setVoiceMono(7, true), 'voice-mono')
    expect(describeStepVoiceMonoChanges(model.historySteps[0]!)).toEqual([
      { voiceId: 7, before: false, after: true },
    ])
    expect(describeStepScheduleChanges(model.historySteps[0]!)).toEqual([]) // дельты расписания нет
    // Дельта расписания несёт ТОЛЬКО изменённые ключи (JF6.4) — тултип показывает ровно их,
    // в порядке SCHEDULE_META_FIELDS.
    model.edit(() => model.setScheduleMeta({ title: 'T2', overallVolL: 0.25 }), 'schedule-props')
    expect(describeStepScheduleChanges(model.historySteps[1]!)).toEqual([
      { field: 'title', before: 'T', after: 'T2' },
      { field: 'overallVolL', before: 1, after: 0.25 },
    ])
    expect(describeStepVoiceMonoChanges(model.historySteps[1]!)).toEqual([])
  })

  test('mutating outside a transaction throws, and preparse voices stay locked', () => {
    const open = new GTrackModel(fixture([entry(0, 10)]))
    expect(() => open.setVoiceDescription(7, 'Alpha')).toThrow(/outside a transaction/)
    expect(() => open.setVoiceMono(7, true)).toThrow(/outside a transaction/)

    const locked = new GTrackModel(fixture([entry(0, 10)]), [7])
    expect(() => locked.edit(() => locked.setVoiceDescription(7, 'Alpha'))).toThrow(/preparse-locked/)
    expect(() => locked.edit(() => locked.setVoiceMono(7, true))).toThrow(/preparse-locked/)
  })

  test('a no-op rename commits nothing (signature-equal transactions are dropped)', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.edit(() => model.setVoiceDescription(7, 'voice'))
    expect(model.historySteps.length).toBe(0)
    expect(model.isDirty).toBe(false)
  })
})

describe('gtrack model preparse flag + fix (GT1.3 / GT-D9)', () => {
  test('constructor marks preparse voices; editing them is locked', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [7])
    expect(model.schedule.voices[0]!.preparse).toBe(true)
    expect(model.isVoiceEditable(7)).toBe(false)
    expect(() => model.edit(() => model.setPointField(7, 0, 'baseFreq', 1))).toThrow(/preparse-locked/)
    expect(() => model.edit(() => model.insertPoint(7, 5))).toThrow(/preparse-locked/)
    expect(() => model.edit(() => model.movePoint(7, 0, 1))).toThrow(/preparse-locked/)
  })

  test('non-preparse voices are editable by default', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    expect(model.schedule.voices[0]!.preparse).toBe(false)
    expect(model.isVoiceEditable(7)).toBe(true)
  })

  test('fixPreparseVoice unlocks editing, marks dirty, and is undoable', () => {
    const model = new GTrackModel(fixture([entry(0, 10, { baseFreqStart: 100 })]), [7])
    expect(model.isDirty).toBe(false)
    model.fixPreparseVoice(7)
    expect(model.schedule.voices[0]!.preparse).toBe(false)
    expect(model.isVoiceEditable(7)).toBe(true)
    expect(model.isDirty).toBe(true)
    // now editable
    model.edit(() => model.setPointField(7, 0, 'baseFreq', 222))
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(222)
    // undo the edit, then undo the fix -> locked again
    model.undo()
    model.undo()
    expect(model.schedule.voices[0]!.preparse).toBe(true)
    expect(model.isDirty).toBe(false)
  })

  test('fixPreparseVoice is a no-op on an already-editable voice', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]))
    model.fixPreparseVoice(7)
    expect(model.canUndo).toBe(false)
  })
})

describe('gtrack model movePointCrossing (GT3.10 / GT-D16 crossover)', () => {
  function threePointModel(): GTrackModel {
    return new GTrackModel(fixture([
      entry(0, 10, { baseFreqStart: 100, baseFreqEnd: 200 }),
      entry(10, 20, { baseFreqStart: 200, baseFreqEnd: 300 }),
    ])) // points at t=0 (100), t=10 (200), t=20 (300)
  }

  test('crossing the next neighbour re-homes the point and returns its new index', () => {
    const model = threePointModel()
    let ni = -1
    model.edit(() => { ni = model.movePointCrossing(7, 1, 25) })
    expect(ni).toBe(2)
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([0, 20, 25])
    // JF7.6: a point dragged past the end BECOMES the cyclic tail, and the tail's values are the
    // first point's — the file has nowhere else to keep them. Its own values return with the
    // non-cyclic flag (JF-D16, phase A2).
    expect(pts[2]!.baseFreq).toBe(pts[0]!.baseFreq)
  })

  test('crossing backwards past the previous neighbour works too', () => {
    const model = threePointModel()
    let ni = -1
    model.edit(() => { ni = model.movePointCrossing(7, 2, 5) })
    expect(ni).toBe(1)
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 5, 10])
  })

  test('time floors at 0; a whole drag is ONE undo unit', () => {
    const model = threePointModel()
    model.edit(() => {
      model.movePointCrossing(7, 1, 25) // cross forward
      model.movePointCrossing(7, 2, -5) // and back past everything (floored to 0)
    })
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 0, 20])
    model.undo()
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 10, 20])
    expect(model.canUndo).toBe(false) // one unit
  })

  test('can update a value field while crossing', () => {
    const model = threePointModel()
    model.edit(() => model.movePointCrossing(7, 0, 15, 'baseFreq', 999))
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([10, 15, 20])
    expect(pts[1]!.baseFreq).toBe(999)
  })
})

describe('gtrack cross-graph synchronicity invariant (GT-D16, owner req. 17/19)', () => {
  test('every "lane view" of a voice sees the same points (single source)', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    // Two independent lookups (as two lanes resolving the same voice id do):
    const laneA = model.schedule.voices.find((v) => v.id === 7)!
    const laneB = model.schedule.voices.find((v) => v.id === 7)!
    expect(laneA).toBe(laneB) // same object — a move/delete in one graph IS in the other

    model.edit(() => model.movePoint(7, 1, 12))
    const afterA = model.schedule.voices.find((v) => v.id === 7)!
    const afterB = model.schedule.voices.find((v) => v.id === 7)!
    expect(afterA.points).toBe(afterB.points)
    expect(afterA.points[1]!.timeSec).toBe(12)

    model.edit(() => model.removePoint(7, 1))
    expect(model.schedule.voices.find((v) => v.id === 7)!.points.length).toBe(2)
  })
})

describe('clampPointTime (standalone, GT3.2 reuse)', () => {
  const pts: GTrackPoint[] = [
    { timeSec: 0, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
    { timeSec: 10, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
    { timeSec: 20, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
  ]
  test('endpoints bounded by one neighbour; middle by both', () => {
    expect(clampPointTime(pts, 0, -5)).toBe(-5) // first point: no lower bound
    expect(clampPointTime(pts, 0, 15)).toBe(10) // cannot pass the next
    expect(clampPointTime(pts, 2, 999)).toBe(999) // last point: no upper bound
    expect(clampPointTime(pts, 1, 3)).toBe(3)
    expect(clampPointTime(pts, 1, 999)).toBe(20)
  })
})

// track-editor TE3.2 (TE-D7): the point table gets an editable TIME column, and the whole reason it
// may is that a clamped move NEVER reorders the points — the table addresses rows positionally
// ("voiceId:pointIndex"), so a reorder would desync it (that was GT10.40's objection). These lock the
// invariant the table depends on.
describe('clamped time edits keep the point ORDER (TE3.2 / TE-D7)', () => {
  function threePointModel(): GTrackModel {
    return new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
  }

  test('a middle point cannot pass either neighbour; times stay sorted', () => {
    const model = threePointModel()
    model.edit(() => model.movePoint(7, 1, 999))
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 20, 20])

    const back = threePointModel()
    back.edit(() => back.movePoint(7, 1, -999))
    expect(back.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 0, 20])
  })

  test('the LAST point has no upper bound — the tail grows freely', () => {
    const model = threePointModel()
    model.edit(() => model.movePoint(7, 2, 900))
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 10, 900])
  })

  test('the moved point keeps its identity AND its index (no reindex)', () => {
    const model = threePointModel()
    const before = model.schedule.voices[0]!.points.map((p) => p.id)
    model.edit(() => model.movePoint(7, 1, 999))
    expect(model.schedule.voices[0]!.points.map((p) => p.id)).toEqual(before)
  })

  test('movePoint returns the clamped time, so a caller can echo it back into the cell', () => {
    const model = threePointModel()
    let applied = -1
    model.edit(() => { applied = model.movePoint(7, 1, 999) })
    expect(applied).toBe(20)
  })

  test('several clamped moves in ONE transaction stay one undo step and stay sorted', () => {
    const model = threePointModel()
    model.edit(() => {
      model.movePoint(7, 1, 5)
      model.movePoint(7, 2, 50)
    })
    expect(model.historySteps.length).toBe(1)
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 5, 50])
    expect(model.undo()).toBe(true)
    expect(model.schedule.voices[0]!.points.map((p) => p.timeSec)).toEqual([0, 10, 20])
  })
})

describe('undo journal export/adopt v2 (undo-command-log)', () => {
  function editedModel(): GTrackModel {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    model.edit(() => model.movePoint(7, 1, 12))
    model.edit(() => model.movePoint(7, 1, 14))
    return model
  }

  test('journal round-trips onto an identical model and restores undo/redo', () => {
    const source = editedModel()
    source.undo() // move the cursor back one (one redo now available)
    const journal = source.exportUndoJournal()
    expect(journal.version).toBe(3)
    expect(journal.steps.length).toBe(2) // both steps kept
    expect(journal.cursor).toBe(1) // one of them is undone

    // BM-D2: point deltas reference point IDS, so a journal round-trips onto a model sharing the
    // same id space — in the live system the adoption anchor snapshot carries them
    // (toScheduleWithIds); legacy whole-voice deltas stay id-space-independent.
    const target = new GTrackModel(source.toScheduleWithIds(), [], createGTrackHistory())
    expect(target.adoptUndoJournal(JSON.parse(JSON.stringify(journal)) as GTrackUndoJournal)).toBe(true)
    expect(target.canUndo).toBe(true)
    expect(target.canRedo).toBe(true)
    expect(target.undo()).toBe(true)
    // BM-D3: content equality is signature equality — point ids are session-local and excluded.
    expect(target.currentSignature).toBe(new GTrackModel(fixture([entry(0, 10), entry(10, 20)])).currentSignature)
  })

  test('a journal from a DIFFERENT state is rejected (no-op)', () => {
    // UG3.2c: «different» now means matching NEITHER currentSig NOR baseSig — a journal exported
    // from the same base adopts via the base (see the UG3.2c restart test). A foreign schedule
    // (different content) must still be refused.
    const journal = editedModel().exportUndoJournal()
    const fresh = new GTrackModel(fixture([entry(0, 10), entry(10, 25)]))
    expect(fresh.adoptUndoJournal(journal)).toBe(false)
    expect(fresh.canUndo).toBe(false)
    expect(fresh.canRedo).toBe(false)
  })

  test('maxEntries bounds the exported steps (oldest dropped)', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    for (let i = 0; i < 10; i++) {
      model.edit(() => model.movePoint(7, 1, 10 + i * 0.5))
    }
    const journal = model.exportUndoJournal(3)
    expect(journal.steps.length).toBe(3)
    expect(journal.cursor).toBe(3) // all kept steps sit before the cursor (nothing redoable)
  })

  test('a step records only the edited voice, not the whole schedule (UC-D2)', () => {
    const base = fixture([entry(0, 10), entry(10, 20)])
    const v7 = base.voices[0]!
    const model = new GTrackModel({ ...base, voiceCount: 2, voices: [v7, { ...v7, id: 9, description: 'v9' }] })
    model.edit(() => model.movePoint(7, 1, 12)) // edit voice 7 only
    const journal = model.exportUndoJournal()
    expect(journal.steps.length).toBe(1)
    expect(journal.steps[0]!.voices.length).toBe(1) // only the changed voice, not both
    expect(journal.steps[0]!.voices[0]!.voiceId).toBe(7)
  })

  test('isGTrackUndoJournal accepts v3, rejects junk, v1 and v2 (UC-D5/UG-D3 migration)', async () => {
    const { isGTrackUndoJournal } = await import('./gtrack-model')
    const journal = editedModel().exportUndoJournal()
    expect(isGTrackUndoJournal(journal)).toBe(true)
    expect(isGTrackUndoJournal(JSON.parse(JSON.stringify(journal)))).toBe(true)
    expect(isGTrackUndoJournal(null)).toBe(false)
    // v1 snapshot journal: no `version` -> rejected -> discarded on load (UC-D5 migration).
    expect(isGTrackUndoJournal({ currentSig: 'x', undo: [], redo: [] })).toBe(false)
    // v2 journal (no step metadata) -> rejected -> discarded on load (UG-D3, owner-confirmed).
    expect(isGTrackUndoJournal({ version: 2, currentSig: 'x', cursor: 0, steps: [] })).toBe(false)
    expect(isGTrackUndoJournal({ version: 3, currentSig: 1, cursor: 0, steps: [] })).toBe(false)
    // v3 steps must carry the commit metadata (id/kind/label/atMs).
    expect(isGTrackUndoJournal({ version: 3, currentSig: 'x', cursor: 0, steps: [{ voices: [] }] })).toBe(false)
    expect(isGTrackUndoJournal({ version: 3, currentSig: 'x', cursor: 0, steps: [{ id: 'a', kind: 'k', label: 'l', atMs: 1, voices: [{ voiceId: 'no' }] }] })).toBe(false)
  })

  test('a committed step is stamped as a commit: id/kind/label/atMs (UG2.2, UG-D2)', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    model.edit(() => model.movePoint(7, 1, 12), 'point-move')
    const step = model.exportUndoJournal().steps[0]!
    expect(step.kind).toBe('point-move')
    expect(step.label).toBe('voice') // the changed voice's description
    expect(typeof step.id).toBe('string')
    expect(step.id.length).toBeGreaterThan(0)
    expect(typeof step.atMs).toBe('number')
    expect(step.atMs).toBeGreaterThan(0)
    // Default kind when the caller does not declare one.
    model.edit(() => model.movePoint(7, 1, 14))
    const second = model.exportUndoJournal().steps[1]!
    expect(second.kind).toBe('edit')
    expect(second.id).not.toBe(step.id)
  })
})

describe('external history container (undo-global-journal UG2.1, UG-D1)', () => {
  test('scheduleContentSignature matches a fresh model savedSignature/currentSignature', () => {
    const data = fixture([entry(0, 10), entry(10, 20)])
    const model = new GTrackModel(data, [])
    expect(scheduleContentSignature(data, [])).toBe(model.savedSignature)
    expect(model.currentSignature).toBe(model.savedSignature)
    model.edit(() => model.movePoint(7, 1, 12))
    expect(model.currentSignature).not.toBe(model.savedSignature)
    expect(model.savedSignature).toBe(scheduleContentSignature(data, [])) // base unchanged by edits
  })

  test('preparse ids участвуют в сигнатуре (preparse rebuild must not be skipped)', () => {
    const data = fixture([entry(0, 10)])
    expect(scheduleContentSignature(data, [7])).not.toBe(scheduleContentSignature(data, []))
  })

  test('a rebuilt model given the same container keeps undo/redo (post-save rebase)', () => {
    const data = fixture([entry(0, 10), entry(10, 20)])
    const history = createGTrackHistory()
    const m1 = new GTrackModel(data, [], history)
    m1.edit(() => m1.setPointField(7, 1, 'baseFreq', 250))
    expect(m1.canUndo).toBe(true)
    // The save round-trip rebuilds from the dump with the SAME container.
    const dump = editableToSchedule(m1.schedule)
    const m2 = new GTrackModel(dump, [], history)
    // JPI2.1: the dump carries no point ids, so the rebuilt model minted fresh ones and the carried
    // steps address points that are no longer there. Production always pairs the rebuild with this
    // line (buildModel's post-save rebase); the test used to omit it and still "passed" — the undo
    // applied a delta into a foreign id space, which does not replace the point list but ADDS to it,
    // leaving a 4-point voice whose points[1] happened to hold the expected value (F-0003).
    m2.adoptPointIdsFrom(m1.schedule)
    expect(m2.canUndo).toBe(true)
    expect(m2.isDirty).toBe(false) // the dump IS the new saved baseline
    expect(m2.undo()).toBe(true)
    expect(m2.schedule.voices[0]!.points).toHaveLength(3) // QA-I14: an undo never grows the voice
    expect(m2.schedule.voices[0]!.points[1]!.baseFreq).toBe(200)
    expect(m2.canRedo).toBe(true)
    expect(m2.redo()).toBe(true)
    expect(m2.schedule.voices[0]!.points).toHaveLength(3)
    expect(m2.schedule.voices[0]!.points[1]!.baseFreq).toBe(250)
  })

  test('without a container each model starts with an empty history (old behaviour)', () => {
    const data = fixture([entry(0, 10), entry(10, 20)])
    const m1 = new GTrackModel(data)
    m1.edit(() => m1.movePoint(7, 1, 12))
    const m2 = new GTrackModel(editableToSchedule(m1.schedule))
    expect(m2.canUndo).toBe(false)
  })

  test('restart with unsaved edits: journal adopts via the saved base, tail becomes redo (UG3.2c, req 4)', () => {
    const data = fixture([entry(0, 10), entry(10, 20)])
    const m1 = new GTrackModel(data)
    m1.edit(() => m1.setPointField(7, 1, 'baseFreq', 250))
    m1.edit(() => m1.setPointField(7, 1, 'baseFreq', 300))
    m1.markSaved() // Ctrl+S at cursor 2
    const savedDump = m1.toSchedule()
    const savedWithIds = m1.toScheduleWithIds() // what the log's anchor snapshot stores (BM-D2)
    m1.edit(() => m1.setPointField(7, 1, 'baseFreq', 350)) // unsaved tail, then the app exits
    const journal = m1.exportUndoJournal()
    expect(journal.baseCursor).toBe(2)
    expect(typeof journal.baseSig).toBe('string')

    // Restart: the file holds the saved state; currentSig (the 350-state) matches nothing.
    const m2 = new GTrackModel(savedDump)
    // JPI2.1: the file carries no point ids, so a restart ALWAYS rebases onto the log's anchor before
    // adopting — undo-log-adoption does exactly this (rebasePointIds(stateWithIds), then adopt). The
    // adoption gate itself cannot catch a miss: it compares signatures, and signatures are id-blind.
    expect(m2.rebasePointIds(savedWithIds)).toBe(true)
    expect(m2.adoptUndoJournal(JSON.parse(JSON.stringify(journal)) as typeof journal)).toBe(true)
    expect(m2.canUndo).toBe(true)
    expect(m2.canRedo).toBe(true) // the lost unsaved edit is REDOABLE
    expect(m2.redo()).toBe(true)
    expect(m2.schedule.voices[0]!.points).toHaveLength(3) // QA-I14
    expect(m2.schedule.voices[0]!.points[1]!.baseFreq).toBe(350)
    expect(m2.undo()).toBe(true)
    expect(m2.undo()).toBe(true)
    expect(m2.schedule.voices[0]!.points).toHaveLength(3)
    expect(m2.schedule.voices[0]!.points[1]!.baseFreq).toBe(250)
  })

  test('baseSig is dropped when an edit truncates the saved position away (UG3.2c)', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 250))
    m.markSaved() // saved at cursor 1
    m.undo() // cursor 0
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 260)) // truncates the tail holding the saved state
    const journal = m.exportUndoJournal()
    expect(journal.baseSig).toBeUndefined()
    expect(journal.baseCursor).toBeUndefined()
  })

  test('describeStepChanges: field edit / insert / remove (UG3.2b, req 12)', () => {
    const data = fixture([entry(0, 10), entry(10, 20)])

    const edited = new GTrackModel(data)
    edited.edit(() => edited.setPointFields(7, 1, { baseFreq: 250, volL: 0.5 }))
    const changed = describeStepChanges(edited.exportUndoJournal().steps[0]!)
    expect(changed.length).toBe(1)
    expect(changed[0]!.change).toBe('changed')
    expect(changed[0]!.index).toBe(1)
    expect(changed[0]!.point.timeSec).toBe(10)
    expect(changed[0]!.fields.map((f) => f.field).sort()).toEqual(['baseFreq', 'volL'])
    expect(changed[0]!.fields.find((f) => f.field === 'baseFreq')).toEqual({ field: 'baseFreq', before: 200, after: 250 })

    const inserted = new GTrackModel(data)
    inserted.edit(() => inserted.insertPoint(7, 5))
    const added = describeStepChanges(inserted.exportUndoJournal().steps[0]!)
    expect(added.length).toBe(1)
    expect(added[0]!.change).toBe('added')
    expect(added[0]!.point.timeSec).toBe(5)

    const removed = new GTrackModel(data)
    removed.edit(() => removed.removePoint(7, 1))
    const gone = describeStepChanges(removed.exportUndoJournal().steps[0]!)
    expect(gone.length).toBe(1)
    expect(gone[0]!.change).toBe('removed')
    expect(gone[0]!.point.timeSec).toBe(10)
  })

  test('describeUniformFieldChanges: uniform SET / mixed befores / non-uniform after (PGS-D10)', () => {
    const lastStep = (m: GTrackModel) => {
      const steps = m.exportUndoJournal().steps
      return steps[steps.length - 1]!
    }
    // uniform before (both 200) AND after (both 100): «Было→Стало» = 200→100
    const m1 = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m1.edit(() => { m1.setPointFields(7, 0, { baseFreq: 100 }); m1.setPointFields(7, 1, { baseFreq: 100 }) })
    expect(describeUniformFieldChanges(lastStep(m1))).toEqual([{ field: 'baseFreq', before: 200, after: 100 }])

    // mixed befores (10 vs 200), uniform after 100 → before is null (no single «Было»)
    const m2 = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m2.edit(() => m2.setPointFields(7, 0, { baseFreq: 10 }))
    m2.edit(() => { m2.setPointFields(7, 0, { baseFreq: 100 }); m2.setPointFields(7, 1, { baseFreq: 100 }) })
    expect(describeUniformFieldChanges(lastStep(m2))).toEqual([{ field: 'baseFreq', before: null, after: 100 }])

    // non-uniform after (a relative step: 200→201 and 200→202) → no uniform field
    const m3 = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m3.edit(() => { m3.setPointFields(7, 0, { baseFreq: 201 }); m3.setPointFields(7, 1, { baseFreq: 202 }) })
    expect(describeUniformFieldChanges(lastStep(m3))).toEqual([])
  })

  test('trimUndoJournal bounds by age and size, adjusting cursor/base (UG4.1, req 5)', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    for (let i = 0; i < 5; i++) m.edit(() => m.movePoint(7, 1, 11 + i))
    const journal = m.exportUndoJournal()
    expect(journal.baseCursor).toBe(0) // the build state is the saved base

    // Age: make the first two steps old, everything else fresh.
    const aged = { ...journal, steps: journal.steps.map((s, i) => ({ ...s, atMs: i < 2 ? 1000 : 2000 })) }
    const byAge = trimUndoJournal(aged, { maxAgeMs: 500, nowMs: 2400 }) // cutoff 1900
    expect(byAge.steps.length).toBe(3)
    expect(byAge.cursor).toBe(3)
    expect(byAge.baseSig).toBeUndefined() // base position 0 left the window

    // Size: force at least one drop.
    const bySize = trimUndoJournal(journal, { maxBytes: JSON.stringify(journal).length - 10, nowMs: 0 })
    expect(bySize.steps.length).toBeLessThan(journal.steps.length)
    expect(bySize.cursor).toBe(bySize.steps.length)

    // No limits -> untouched.
    expect(trimUndoJournal(journal, { nowMs: 0 })).toEqual(journal)
  })

  test('clearHistory: all / before / redo-tail (UG3.2, req 7-8)', () => {
    const make = (): GTrackModel => {
      const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
      for (let i = 0; i < 4; i++) m.edit(() => m.movePoint(7, 1, 11 + i))
      m.undo() // cursor 3, one redoable
      return m
    }
    const all = make()
    all.clearHistory('all')
    expect(all.canUndo).toBe(false)
    expect(all.canRedo).toBe(false)

    const before = make()
    before.clearHistory('before', 2) // forget the two oldest applied steps
    expect(before.historySteps.length).toBe(2) // 1 undoable + 1 redoable kept
    expect(before.historyCursor).toBe(1)
    expect(before.canRedo).toBe(true)

    const tail = make()
    tail.clearHistory('redo-tail')
    expect(tail.historyCursor).toBe(3)
    expect(tail.historySteps.length).toBe(3)
    expect(tail.canRedo).toBe(false)
    expect(tail.canUndo).toBe(true)
  })

  test('constructor clamps a stale cursor in an adopted container', () => {
    const history = createGTrackHistory()
    history.cursor = 5 // corrupt: points past the (empty) step list
    const model = new GTrackModel(fixture([entry(0, 10)]), [], history)
    expect(model.canUndo).toBe(false)
    expect(model.canRedo).toBe(false)
  })
})

describe('replaceVoicePoints — the checkout primitive (VL5.1, undo-versioned-log)', () => {
  test('applies as one undoable step of the declared kind with a full voice delta', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 25)]), [], createGTrackHistory())
    const target = model.schedule.voices[0]!.points.map((p, i) => ({ ...p, baseFreq: 300 + i }))
    const beforeSig = model.currentSignature

    model.edit(() => model.replaceVoicePoints(7, target), 'checkout')
    // JF7.6: …[300, 301, 300] — the tail mirrors the first point (the cyclic format has no slot for
    // its own values); everything else lands verbatim.
    expect(model.schedule.voices[0]!.points.map((p) => p.baseFreq)).toEqual([300, 301, 300])
    expect(model.historySteps.length).toBe(1)
    expect(model.historySteps[0]!.kind).toBe('checkout')
    expect(model.historySteps[0]!.voices.length).toBe(1)

    expect(model.undo()).toBe(true)
    expect(model.currentSignature).toBe(beforeSig)
    expect(model.redo()).toBe(true)
    expect(model.schedule.voices[0]!.points[0]!.baseFreq).toBe(300)
  })

  test('an identical point set commits nothing (no empty history step)', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const same = model.schedule.voices[0]!.points.map((p) => ({ ...p }))
    model.edit(() => model.replaceVoicePoints(7, same), 'checkout')
    expect(model.historySteps.length).toBe(0)
  })

  // NP-D7 rewrote this lock: the LENGTH of the incoming set is no longer judged at all (it used to
  // throw /2 points/ below two). Only the two genuine defects are still refused — a call outside a
  // transaction, and a value that is not a number.
  test('rejects degenerate input: outside a transaction, non-finite values — but NOT a short set', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const points = model.schedule.voices[0]!.points
    expect(() => model.replaceVoicePoints(7, points)).toThrow(/transaction/)
    expect(() =>
      model.edit(() => model.replaceVoicePoints(7, [{ ...points[0]!, baseFreq: Number.NaN }, points[1]!])),
    ).toThrow(/non-finite/)
    expect(model.historySteps.length).toBe(0)
  })

  test('NP-D7: a set of ONE point is accepted verbatim and undoes cleanly', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const before = pointFields(model)
    const first = model.schedule.voices[0]!.points[0]!
    model.edit(() => model.replaceVoicePoints(7, [{ ...first, baseFreq: 321 }]), 'checkout')
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(1)
    // JF7.6's tail mirror needs two points to have a tail; a lone point keeps its OWN values.
    expect(pts[0]!.baseFreq).toBe(321)
    expect(model.historySteps.length).toBe(1)
    expect(model.undo()).toBe(true)
    expect(pointFields(model)).toEqual(before)
  })

  test('NP-D7: a set of ZERO points empties the voice — the state a checkout must be able to restore', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const before = pointFields(model)
    model.edit(() => model.replaceVoicePoints(7, []), 'checkout')
    expect(model.schedule.voices[0]!.points).toEqual([])
    expect(model.schedule.totalTimeSec).toBe(0) // duration is derived from the points (JF7.6)
    expect(model.historySteps.length).toBe(1)
    expect(model.undo()).toBe(true)
    expect(pointFields(model)).toEqual(before)
  })
})

describe('point identity (undo-branch-merge P1/P2/P5)', () => {
  test('P1: ids are unique, survive edits/moves, and delete+undo restores the original id', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const ids = model.schedule.voices[0]!.points.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)

    // A field edit and a clamped move keep the identity.
    model.edit(() => model.setPointField(7, 1, 'baseFreq', 210))
    model.edit(() => model.movePoint(7, 1, 12))
    expect(model.schedule.voices[0]!.points[1]!.id).toBe(ids[1]!)

    // An insert mints a NEW id…
    let insertedAt = 0
    model.edit(() => { insertedAt = model.insertPoint(7, 5) })
    const insertedId = model.schedule.voices[0]!.points[insertedAt]!.id
    expect(ids).not.toContain(insertedId)

    // …and delete + undo brings back the SAME id (identity lives in the history).
    model.edit(() => model.removePoint(7, insertedAt))
    expect(model.schedule.voices[0]!.points.some((p) => p.id === insertedId)).toBe(false)
    model.undo()
    expect(model.schedule.voices[0]!.points[insertedAt]!.id).toBe(insertedId)
  })

  test('P2: signatures are id-invariant — two builds of the same data agree with scheduleContentSignature', () => {
    const data = fixture([entry(0, 10), entry(10, 25)])
    const a = new GTrackModel(data, [], createGTrackHistory())
    const b = new GTrackModel(data, [], createGTrackHistory())
    expect(a.schedule.voices[0]!.points[0]!.id).not.toBe(b.schedule.voices[0]!.points[0]!.id)
    expect(a.currentSignature).toBe(b.currentSignature)
    expect(a.currentSignature).toBe(scheduleContentSignature(data, []))
    expect(a.currentSignature.includes('"id":"q')).toBe(false) // no point ids in the signature JSON
  })

  test('P2: a snapshot with ids adopts back onto the SAME identities across a «restart»', () => {
    const source = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const ids = source.schedule.voices[0]!.points.map((p) => p.id)
    const reopened = new GTrackModel(source.toScheduleWithIds(), [], createGTrackHistory())
    expect(reopened.schedule.voices[0]!.points.map((p) => p.id)).toEqual(ids)
    expect(reopened.currentSignature).toBe(source.currentSignature)
  })

  test('P5: the plain serialization is id-free; stripping ids from the id-carrying one is byte-identical', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const plain = JSON.stringify(model.toSchedule())
    expect(plain.includes('pointId')).toBe(false)
    expect(plain.includes('Serial')).toBe(false) // PS-D1: серийники — та же семья, что pointId
    const withIds = model.toScheduleWithIds()
    expect(JSON.stringify(withIds).includes('"pointId":"q')).toBe(true)
    expect(JSON.stringify(withIds).includes('"pointSerial"')).toBe(true)
    const stripped = {
      ...withIds,
      voices: withIds.voices.map(({ nextPointSerial: _n, ...v }) => ({
        ...v,
        entries: v.entries.map(({ pointId: _p, endPointId: _e, pointSerial: _s, endPointSerial: _es, ...rest }) => rest),
      })),
    }
    expect(JSON.stringify(stripped)).toBe(plain)
  })

  test('BM-D4: adopting a LEGACY journal (id-less whole-voice deltas) assigns fresh ids and still applies', () => {
    // Craft the old wire form by hand: a voice-delta step with id-less points (an old log payload).
    const reference = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const stripIds = (voice: unknown): GTrackVoice => {
      const copy = JSON.parse(JSON.stringify(voice)) as GTrackVoice
      for (const p of copy.points) delete (p as { id?: string }).id
      return copy
    }
    const beforeVoice = stripIds(reference.schedule.voices[0]!)
    reference.edit(() => reference.movePoint(7, 1, 12))
    const afterVoice = stripIds(reference.schedule.voices[0]!)
    const journal: GTrackUndoJournal = {
      version: 3,
      currentSig: reference.currentSignature,
      cursor: 1,
      steps: [{ id: 'legacy-1', kind: 'point-move', label: 'voice', atMs: 1, voices: [{ voiceId: 7, before: beforeVoice, after: afterVoice }] }],
    }

    const target = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    target.edit(() => target.movePoint(7, 1, 12))
    expect(target.adoptUndoJournal(JSON.parse(JSON.stringify(journal)) as GTrackUndoJournal)).toBe(true)
    for (const step of target.historySteps) {
      for (const d of step.voices) {
        if (isPointsDelta(d)) continue
        expect(d.before.points.every((p) => typeof p.id === 'string' && p.id !== '')).toBe(true)
        expect(d.after.points.every((p) => typeof p.id === 'string' && p.id !== '')).toBe(true)
      }
    }
    // The legacy whole-voice swap is id-space-independent: undo works on a foreign model.
    expect(target.undo()).toBe(true)
    expect(target.currentSignature).toBe(new GTrackModel(fixture([entry(0, 10), entry(10, 20)])).currentSignature)
  })

  test('P3: a one-point edit on a big voice commits an order-of-magnitude smaller delta', () => {
    const entries: GnauralScheduleEntry[] = []
    for (let i = 0; i < 200; i += 1) entries.push(entry(i * 10, i * 10 + 10))
    const model = new GTrackModel(fixture(entries), [], createGTrackHistory())
    model.edit(() => model.setPointField(7, 100, 'baseFreq', 321))

    const step = model.historySteps[0]!
    const voiceBytes = JSON.stringify(model.schedule.voices[0]!).length
    const stepBytes = JSON.stringify(step).length
    expect(stepBytes * 10).toBeLessThan(voiceBytes * 2) // vs the old before+after whole-voice form
    const delta = step.voices[0]!
    expect(isPointsDelta(delta)).toBe(true)
    if (isPointsDelta(delta)) expect(delta.points.length).toBe(1)
  })

  test('P4: mixed history — a legacy whole-voice step and point steps undo/redo together, crossover order exact', () => {
    const model = new GTrackModel(fixture([entry(0, 10), entry(10, 20), entry(20, 30)]), [], createGTrackHistory())
    const sig0 = model.currentSignature

    // Step 1 (point form): insert.
    model.edit(() => model.insertPoint(7, 5))
    const sig1 = model.currentSignature
    // Step 2 (point form): crossover move of point 1 past its neighbour — the array re-sorts.
    model.edit(() => model.movePointCrossing(7, 1, 27))
    const sig2 = model.currentSignature
    // Step 3 (legacy form): the fix-preparse path emits a whole-voice delta — emulate a voice-level
    // change via the same mechanism (description flip is voice-level in commitEdit terms).
    model.edit(() => model.replaceVoicePoints(7, model.schedule.voices[0]!.points.map((p) => ({ ...p, volL: 0.5 }))))
    const sig3 = model.currentSignature

    expect(model.undo()).toBe(true)
    expect(model.currentSignature).toBe(sig2)
    expect(model.undo()).toBe(true)
    expect(model.currentSignature).toBe(sig1) // crossover order restored exactly
    expect(model.undo()).toBe(true)
    expect(model.currentSignature).toBe(sig0)
    expect(model.redo()).toBe(true)
    expect(model.redo()).toBe(true)
    expect(model.redo()).toBe(true)
    expect(model.currentSignature).toBe(sig3)
  })
})

// JF1.1: the dump prints point fields with FormatFloat('0.000') and the patcher writes toFixed(6),
// so 1e-3 is the finest precision a value can round-trip through the file. Commit-time quantization
// is what lets the write-through save land in buildModel's cheap markSaved guard.
describe('JF1.1 file-precision quantization at commit', () => {
  function twoVoiceData(): GnauralScheduleData {
    const base = fixture([entry(0, 10), entry(10, 20)])
    const v = base.voices[0]!
    return { ...base, voiceCount: 2, voices: [v, { ...v, id: 8, description: 'other' }] }
  }

  test('mutated values quantize to 3 decimals; undo/redo round-trips the quantized step', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 123.456789))
    expect(m.schedule.voices[0]!.points[1]!.baseFreq).toBe(123.457)
    expect(m.historySteps.length).toBe(1)
    expect(m.undo()).toBe(true)
    expect(m.schedule.voices[0]!.points[1]!.baseFreq).toBe(200)
    expect(m.redo()).toBe(true)
    expect(m.schedule.voices[0]!.points[1]!.baseFreq).toBe(123.457)
  })

  test('a sub-quantum change commits as a no-op — no step, value unchanged, not dirty', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 200.0004))
    expect(m.historySteps.length).toBe(0)
    expect(m.canUndo).toBe(false)
    expect(m.schedule.voices[0]!.points[1]!.baseFreq).toBe(200)
    expect(m.isDirty).toBe(false)
  })

  // JF7.6: the format's own invariants, held by the model so a save round-trip is EXACT. Measured on
  // the owner's wakeup.gnaural: without them an edit of the last point (or a move of the longest
  // voice's end) made the reload differ from the model, buildModel took the FULL REBUILD branch,
  // the history was dropped and every point id re-minted — which is what left the journal empty.
  test('the cyclic tail mirrors the first point — the file cannot hold its own last values', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    m.edit(() => m.setPointField(7, 0, 'baseFreq', 150)) // first point moves…
    const pts = () => m.schedule.voices[0]!.points
    expect(pts()[pts().length - 1]!.baseFreq).toBe(150) // …and the tail follows it
    m.edit(() => m.setPointField(7, 2, 'volL', 0.25)) // editing the tail itself is not expressible
    expect(pts()[2]!.volL).toBe(pts()[0]!.volL)
    // Time is the tail's OWN value (it is the voice duration) — mirroring must not touch it.
    m.edit(() => m.movePoint(7, 2, 33))
    expect(pts()[2]!.timeSec).toBe(33)
  })

  test('the schedule duration is derived from the points (the dump recomputes it)', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    expect(m.schedule.totalTimeSec).toBe(20)
    m.edit(() => m.movePoint(7, 2, 45))
    expect(m.schedule.totalTimeSec).toBe(45)
    m.edit(() => m.movePoint(7, 2, 30))
    expect(m.schedule.totalTimeSec).toBe(30)
  })

  test('every point field quantizes; an untouched voice keeps reference identity', () => {
    const m = new GTrackModel(twoVoiceData())
    const untouched = m.schedule.voices.find((v) => v.id === 8)!
    m.edit(() => {
      m.setPointField(7, 1, 'timeSec', 12.345678901)
      m.setPointField(7, 1, 'volL', 0.777777)
      m.setPointField(7, 1, 'beatFreqHalf', 2.718281828)
    })
    const p = m.schedule.voices.find((v) => v.id === 7)!.points[1]!
    expect(p.timeSec).toBe(12.346)
    expect(p.volL).toBe(0.778)
    expect(p.beatFreqHalf).toBe(2.718)
    expect(m.schedule.voices.find((v) => v.id === 8)).toBe(untouched)
  })
})
