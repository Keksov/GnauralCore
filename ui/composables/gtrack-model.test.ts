import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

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
  pointsToSegmentsWithIds,
  normalizeScheduleData,
  scheduleContentSignature,
  describeStepVoiceLifecycle,
  isGTrackUndoJournal,
  isLifecycleDelta,
  isPointsDelta,
  isWholeVoiceDelta,
  segmentsToPoints,
  stepHasDeltaTip,
  trimUndoJournal,
  type GTrackPoint,
  type GTrackUndoJournal,
  type GTrackUndoStep,
  type GTrackVoice,
  type GTrackVoiceSpec,
} from './gtrack-model'
// NP1.1: the table ops are the other half of `delete-rows` / `append-point`; see the describe below.
import { addPointAfter, deletePoints } from './point-table-ops'
import { voicePaletteColor } from './gtrack-voice-color'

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

  // --- new-project NP-D21 (owner п. 17, 2026-09-16): ONE point -------------------------------------
  //
  // «одна точка при cyclic=true может означать, что это ровный тон по всей длине записи». The wrap
  // used to decide whether a lone point existed in the file at all: the writer produced no entry for
  // it (M+1 points -> M entries) and the reader answered the loss with a second point on top of the
  // first (the dump reports endSec = 0, *End = *Start for a zero-duration entry). NP-D19 made the
  // engine hold such an entry as a flat tone, and both halves now follow the one rule below.
  const lonePoint = (over: Partial<GTrackPoint> = {}): GTrackPoint =>
    ({ id: 'lone-0', timeSec: 0, baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75, ...over })

  test('NP-D21: ONE point -> ONE terminal entry duration=0, in BOTH wrap modes', () => {
    for (const cyclic of [true, false]) {
      const segs = pointsToSegments([lonePoint()], cyclic)
      expect(segs.length).toBe(1)
      expect(segs[0]).toEqual({
        startSec: 0, endSec: 0, durationSec: 0,
        baseFreqStart: 333, baseFreqEnd: 333,
        beatFreqHalfStart: 7, beatFreqHalfEnd: 7,
        volLStart: 0.25, volLEnd: 0.25, volRStart: 0.75, volREnd: 0.75,
      })
    }
  })

  test('NP-D21: a lone zero-duration entry reads back as ONE point at 0, in BOTH wrap modes', () => {
    for (const cyclic of [true, false]) {
      const points = segmentsToPoints(pointsToSegments([lonePoint()], cyclic), cyclic)
      expect(points.length).toBe(1)
      expect(points[0]!.timeSec).toBe(0)
      expect(points[0]!.baseFreq).toBe(333)
      expect(points[0]!.beatFreqHalf).toBe(7)
      expect(points[0]!.volL).toBe(0.25)
      expect(points[0]!.volR).toBe(0.75)
    }
  })

  test('NP-D21 applies to a LONE entry only — a trailing zero-duration entry still ends a voice', () => {
    // The shape every wrap-off file has (JF-D16) and the shape half the corpus has under the wrap:
    // the rule keys on «one entry», not on «duration 0», so neither of them moves.
    const withTerminal = [entry(0, 10), entry(10, 10)] // 10 s, then a terminal zero-duration entry
    expect(segmentsToPoints(withTerminal, false).map((p) => p.timeSec)).toEqual([0, 10])
    expect(segmentsToPoints(withTerminal, true).map((p) => p.timeSec)).toEqual([0, 10, 10])
    // And a lone entry with a real duration is still a segment: two points under the wrap.
    expect(segmentsToPoints([entry(0, 10)], true).map((p) => p.timeSec)).toEqual([0, 10])
    expect(segmentsToPoints([entry(0, 10)], false).map((p) => p.timeSec)).toEqual([0])
  })

  test('NP-D21 changes nothing for 2 points and more — the same entries as before', () => {
    const two: GTrackPoint[] = [
      { id: 'a', timeSec: 0, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 },
      { id: 'b', timeSec: 10, baseFreq: 200, beatFreqHalf: 5, volL: 0.6, volR: 0.6 },
    ]
    const three: GTrackPoint[] = [...two, { id: 'c', timeSec: 25, baseFreq: 100, beatFreqHalf: 4, volL: 0.3, volR: 0.3 }]
    expect(pointsToSegments(two, true).length).toBe(1) // M+1 -> M
    expect(pointsToSegments(two, false).length).toBe(2) // ...plus JF-D16's terminal entry
    expect(pointsToSegments(three, true).length).toBe(2)
    expect(pointsToSegments(three, false).length).toBe(3)
    for (const cyclic of [true, false]) {
      for (const points of [two, three]) {
        // The boundaries survive the round trip unchanged: that is what «byte for byte» means here.
        expect(segmentsToPoints(pointsToSegments(points, cyclic), cyclic).map((p) => p.timeSec))
          .toEqual(points.map((p) => p.timeSec))
      }
    }
  })

  test('NP-D21: a lone point carries its identity in `pointId`, never in `endPointId`', () => {
    // Which slot the id rides in IS the layout, and the reader's lattice (rebasePointIdsDetailed)
    // branches on the same rule. F-0031 was exactly a writer and a reader disagreeing about it.
    for (const cyclic of [true, false]) {
      const segs = pointsToSegmentsWithIds([lonePoint({ serial: 4 })], cyclic)
      expect(segs.length).toBe(1)
      expect(segs[0]!.pointId).toBe('lone-0')
      expect(segs[0]!.pointSerial).toBe(4)
      expect(segs[0]!.endPointId).toBeUndefined()
      expect(segs[0]!.endPointSerial).toBeUndefined()
      const back = segmentsToPoints(segs, cyclic)
      expect(back.length).toBe(1)
      expect(back[0]!.id).toBe('lone-0')
      expect(back[0]!.serial).toBe(4)
    }
  })
})

// NP-D21 в журнале: снимок и пересадка идентификаторов. Обе эти дороги ходят по РАСКЛАДКЕ записей,
// а не по точкам, поэтому правило «одна точка = одна запись» обязано быть в них тем же самым — иначе
// повторяется F-0031: подписи сходятся, решётка не сходится, голос молча выбрасывается целиком и
// журнал отвязывается. Замок берёт наблюдаемое следствие (тот же id, тот же серийник, «пересадка
// состоялась»), а не отчёт функции о себе (SRW-D4).
describe('NP-D21: одноточечный голос в снимке журнала и в пересадке id', () => {
  const VALUES = { baseFreq: 333, beatFreqHalf: 7, volL: 0.25, volR: 0.75 }

  /** Пустой голос под ОБЁРТКОЙ (умолчание — состояние нового проекта), в нём одна точка. */
  function loneUnderWrap(): GTrackModel {
    const model = new GTrackModel(fixture([]), [], createGTrackHistory())
    model.edit(() => model.appendPoint(7, 0, VALUES), 'point-insert')
    return model
  }

  test('снимок: одна запись с pointId точки — и обратно ровно та же одна точка', () => {
    const model = loneUnderWrap()
    const point = model.schedule.voices[0]!.points[0]!
    expect(model.schedule.cyclic).toBe(true)

    const snap = model.toScheduleWithIds()
    const entries = snap.voices[0]!.entries
    expect(entries.length).toBe(1)
    expect(snap.voices[0]!.entryCount).toBe(1)
    expect(entries[0]!.durationSec).toBe(0)
    expect(entries[0]!.pointId).toBe(point.id)
    expect(entries[0]!.pointSerial).toBe(point.serial)
    expect(entries[0]!.endPointId).toBeUndefined()

    // Реплей журнала ходит именно этой дорогой: normalizeScheduleData -> конструктор модели.
    const replayed = new GTrackModel(normalizeScheduleData(snap)!, [], createGTrackHistory())
    const back = replayed.schedule.voices[0]!.points
    expect(back.length).toBe(1)
    expect(back[0]!.id).toBe(point.id)
    expect(back[0]!.serial).toBe(point.serial)
    expect(back[0]!.baseFreq).toBe(333)
    expect(back[0]!.volR).toBe(0.75)
    // Подпись — то, по чему журнал узнаёт своё состояние: снимок описывает ТО ЖЕ состояние.
    expect(replayed.currentSignature).toBe(model.currentSignature)
  })

  test('пересадка id: файл без идентификаторов входит в пространство журнала, голос не пропущен', () => {
    const model = loneUnderWrap()
    const point = model.schedule.voices[0]!.points[0]!
    const snap = model.toScheduleWithIds()

    // Файл, каким его видит открытие: та же форма, но id в .gnaural не хранятся (их чеканит читатель).
    const fresh = new GTrackModel(editableToSchedule(model.schedule), [], createGTrackHistory())
    expect(fresh.schedule.voices[0]!.points.length).toBe(1)
    expect(fresh.schedule.voices[0]!.points[0]!.id).not.toBe(point.id)

    const report = fresh.rebasePointIdsDetailed(snap)
    expect(report.signatureMatched).toBe(true)
    expect(report.skippedVoices).toBe(0) // решётка сошлась: 1 запись = 1 точка, хвоста нет
    expect(report.alignedVoices).toBe(1)
    expect(report.rebasedPoints).toBe(1)
    expect(fresh.schedule.voices[0]!.points[0]!.id).toBe(point.id)
    expect(fresh.schedule.voices[0]!.points[0]!.serial).toBe(point.serial)
  })
})

describe('gtrack derived axes (GT-D6)', () => {
  const p: GTrackPoint = { id: 'p0', timeSec: 0, baseFreq: 200, beatFreqHalf: 5, volL: 0.25, volR: 0.75 }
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
 * NP1.7 (NP-D25, owner 2026-09-16): the reason this used to be «deliberately NOT currentSignature»
 * is GONE. It was the defect this helper was written around — undo restored the POINTS but left
 * `totalTimeSec` at the value the undone edit produced, because only commitEdit derived it, while
 * signature() includes it; comparing signatures here would have locked that in as expected. Now
 * applyDelta derives it too, so every call site below asserts the SIGNATURE as well (the dedicated
 * locks live in «the schedule duration is derived from the points» and in the NP-D6 block).
 *
 * The helper itself stays: it names WHICH fields came back, so a failure prints a point table
 * instead of two 500-character JSON strings.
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
    const sig0 = model.currentSignature
    model.edit(() => model.appendPoint(7, 30, VALS), 'point-insert')
    expect(model.schedule.voices[0]!.points.length).toBe(3)
    expect(model.schedule.totalTimeSec).toBe(30) // the append moved the END — NP-D25's own case
    expect(model.historySteps.length).toBe(1)
    expect(model.historySteps[0]!.kind).toBe('point-insert')

    expect(model.undo()).toBe(true)
    expect(model.schedule.voices[0]!.points.length).toBe(2)
    expect(pointFields(model)).toEqual(before)
    expect(model.currentSignature).toBe(sig0) // NP-D25: the duration came back with the points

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

  // NP6.1 (NP-D15) переписал вторую половину этого замка, а не снял её. До него пустой голос для
  // чистого правила был тупиком — копировать значения было неоткуда, — и вернуть точку умела только
  // модель. Теперь умолчания приезжают ПАРАМЕТРОМ, и та же пара «правило + replaceVoicePoints»
  // проходит весь путь 1 → 2 → 0 → 1, ни разу не назвав числа сама.
  test('addPointAfter through replaceVoicePoints: one point, then none, then back (NP6.1)', () => {
    const DEFAULTS = { durationSec: 7, baseFreq: 321, beatFreqHalf: 6, volL: 0.4, volR: 0.6 }
    const model = new GTrackModel(fixture([entry(0, 0)], { cyclic: false }), [], createGTrackHistory())
    const voice = (): GTrackVoice => model.schedule.voices[0]!
    expect(voice().points.length).toBe(1)

    // Одна точка: предыдущего интервала нет, шаг — умолчание длительности (7, не «секунда»).
    model.edit(() => model.replaceVoicePoints(7, addPointAfter(voice().points, null, DEFAULTS)!.points), 'point-insert')
    expect(voice().points.map((p) => p.timeSec)).toEqual([0, 7])

    model.edit(() => model.replaceVoicePoints(7, []), 'point-remove')
    expect(voice().points).toEqual([])

    // Пустой голос: первая точка в нуле со значениями умолчаний — и это тот же оп, а не модельный.
    model.edit(() => model.replaceVoicePoints(7, addPointAfter(voice().points, null, DEFAULTS)!.points), 'point-insert')
    expect(voice().points.length).toBe(1)
    expect(voice().points[0]!.timeSec).toBe(0)
    expect(voice().points[0]!.baseFreq).toBe(321)
    // Серийник чеканит replaceVoicePoints (PS-D2) — у точки, пришедшей от чистого опа, его нет.
    expect(voice().points[0]!.serial).toBeGreaterThan(0)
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
    // zero-anchor-chunks ZAC-D1: the FIRST point no longer crosses anything (its time stays 0), so the
    // crossing point here is the last one, crossing back over the middle (it lands inside, where the
    // wrap's tail mirror does not touch its values).
    const model = threePointModel()
    model.edit(() => model.movePointCrossing(7, 2, 5, 'baseFreq', 999))
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([0, 5, 10])
    expect(pts[1]!.baseFreq).toBe(999)
  })

  test('ZAC-D1: the first point does not cross — its time stays 0, the value applies', () => {
    const model = threePointModel()
    let ni = -1
    model.edit(() => { ni = model.movePointCrossing(7, 0, 15, 'baseFreq', 999) })
    expect(ni).toBe(0)
    const pts = model.schedule.voices[0]!.points
    expect(pts.map((p) => p.timeSec)).toEqual([0, 10, 20])
    expect(pts[0]!.baseFreq).toBe(999)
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
    { id: 'p0', timeSec: 0, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
    { id: 'p1', timeSec: 10, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
    { id: 'p2', timeSec: 20, baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 },
  ]
  test('endpoints bounded by one neighbour; middle by both', () => {
    // zero-anchor-chunks ZAC-D1: the first point is pinned at 0 (it used to have no lower bound and
    // stop at the next one — the file then wrote the voice shifted, F-0132).
    expect(clampPointTime(pts, 0, -5)).toBe(0)
    expect(clampPointTime(pts, 0, 15)).toBe(0)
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
    const sig0 = model.currentSignature
    const first = model.schedule.voices[0]!.points[0]!
    model.edit(() => model.replaceVoicePoints(7, [{ ...first, baseFreq: 321 }]), 'checkout')
    const pts = model.schedule.voices[0]!.points
    expect(pts.length).toBe(1)
    // JF7.6's tail mirror needs two points to have a tail; a lone point keeps its OWN values.
    expect(pts[0]!.baseFreq).toBe(321)
    expect(model.schedule.totalTimeSec).toBe(0) // the voice lost its end with its second point
    expect(model.historySteps.length).toBe(1)
    expect(model.undo()).toBe(true)
    expect(pointFields(model)).toEqual(before)
    expect(model.currentSignature).toBe(sig0) // NP-D25: duration included
  })

  test('NP-D7: a set of ZERO points empties the voice — the state a checkout must be able to restore', () => {
    const model = new GTrackModel(fixture([entry(0, 10)]), [], createGTrackHistory())
    const before = pointFields(model)
    const sig0 = model.currentSignature
    model.edit(() => model.replaceVoicePoints(7, []), 'checkout')
    expect(model.schedule.voices[0]!.points).toEqual([])
    expect(model.schedule.totalTimeSec).toBe(0) // duration is derived from the points (JF7.6)
    expect(model.historySteps.length).toBe(1)
    expect(model.undo()).toBe(true)
    expect(pointFields(model)).toEqual(before)
    expect(model.schedule.totalTimeSec).toBe(10) // NP-D25: …and derived again on the way back
    expect(model.currentSignature).toBe(sig0)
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
        // NP-D6 widened the delta union with the lifecycle form, so «not the point form» is no
        // longer the same statement as «the whole-voice form» — ask for the one being checked.
        if (!isWholeVoiceDelta(d)) continue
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

  // NP1.7 (NP-D25, owner 2026-09-16): the OTHER half of the same rule — the duration follows the
  // points when a step is REPLAYED too, not only when it is committed. Until this step applyDelta
  // left it alone: undo brought the points back and kept the undone edit's duration, so the
  // signature never matched its own previous self and a file already equal to the one on disk
  // stayed «unsaved» forever (and a journal with such a step no longer chained — see the adoption
  // suite). Both directions are asserted: redo must land back on the tip, not merely «somewhere».
  test('NP-D25: undoing an edit of the voice END restores the duration, the signature and isDirty', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]))
    const sig0 = m.currentSignature
    expect(m.schedule.totalTimeSec).toBe(20)
    expect(m.isDirty).toBe(false)

    m.edit(() => m.movePoint(7, 2, 45))
    const sigMoved = m.currentSignature
    expect(m.schedule.totalTimeSec).toBe(45)
    expect(m.isDirty).toBe(true)

    expect(m.undo()).toBe(true)
    expect(m.schedule.totalTimeSec).toBe(20)
    expect(m.currentSignature).toBe(sig0)
    expect(m.isDirty).toBe(false) // the point of the rule: this state IS the file on disk

    expect(m.redo()).toBe(true)
    expect(m.schedule.totalTimeSec).toBe(45)
    expect(m.currentSignature).toBe(sigMoved)
    expect(m.isDirty).toBe(true)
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

// ---------------------------------------------------------------------------
// new-project NP-D6: жизненный цикл голоса — добавление, удаление, дублирование.
//
// Риск, ради которого этот блок существует (план new-project, NP1.2): голос без пары в commitEdit
// был самым хрупким местом — пропущенная ветка давала «работает, но не отменяется». Поэтому первый
// же замок проверяет не «дельта есть», а то, ЧЕМ она обязана быть: после отмены добавления и число
// голосов, и подпись расписания обязаны стать исходными.
// ---------------------------------------------------------------------------

/** Голос той же формы, что у fixture(), но с чужим id — чтобы собрать расписание из нескольких. */
function voiceData(id: number, description: string, endSec = 20): GnauralScheduleData['voices'][number] {
  return {
    id, type: 'tone', typeIndex: 0, description, hidden: false, muted: false, mono: false,
    color: null, audioFilePath: '', totalDurationSec: endSec, entryCount: 2,
    entries: [entry(0, endSec / 2), entry(endSec / 2, endSec)],
  }
}

function multiVoiceData(...voices: GnauralScheduleData['voices']): GnauralScheduleData {
  const total = voices.reduce((n, v) => Math.max(n, v.totalDurationSec), 0)
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: total, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: voices.length, voices,
  }
}

/** Спецификация нового голоса — ВСЕ значения от вызывающего (NP-D16: умолчаний в модели нет). */
function voiceSpec(description: string, times: number[], over: Partial<GTrackVoiceSpec> = {}): GTrackVoiceSpec {
  return {
    type: 'tone',
    typeIndex: 0,
    description,
    mono: false,
    color: null,
    audioFilePath: '',
    points: times.map((timeSec) => ({ timeSec, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 })),
    ...over,
  }
}

const voiceIds = (m: GTrackModel): number[] => m.schedule.voices.map((v) => v.id)

// LCL1.4 (план lane-color, LCL-D5; владелец: «Новый голос сразу получает цвет из палитры как свой, записанный в проект;
// удаление соседей его не меняет. Существующие «по палитре» голоса не трогаем.»).
describe('LCL-D5: новый голос закрепляет цвет палитры', () => {
  const colorOf = (m: GTrackModel, aId: number): string | null => m.schedule.voices.find((v) => v.id === aId)!.color

  test('без своего цвета — цвет палитры по индексу ВСТАВКИ: в конец и в начало', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй')), [], createGTrackHistory())
    let last = -1
    let first = -1
    m.edit(() => { last = m.addVoice(voiceSpec('в конец', [0, 10])) }, 'voice-add')
    m.edit(() => { first = m.addVoice(voiceSpec('в начало', [0, 10]), 0) }, 'voice-add')
    expect(colorOf(m, last)).toBe(voicePaletteColor(2))
    expect(colorOf(m, first)).toBe(voicePaletteColor(0))
  })

  test('свой цвет спецификации — как есть', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый')), [], createGTrackHistory())
    let id = -1
    m.edit(() => { id = m.addVoice(voiceSpec('свой', [0, 10], { color: '#AbCdEf' })) }, 'voice-add')
    expect(colorOf(m, id)).toBe('#AbCdEf')
  })

  test('удаление голоса выше не меняет цвет нового; существующие «по палитре» остаются null', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй')), [], createGTrackHistory())
    let id = -1
    m.edit(() => { id = m.addVoice(voiceSpec('новый', [0, 10])) }, 'voice-add')
    expect([colorOf(m, 0), colorOf(m, 1)]).toStrictEqual([null, null])
    const pinned = colorOf(m, id)
    expect(pinned).toBe(voicePaletteColor(2))
    m.edit(() => m.removeVoice(0), 'voice-remove')
    // Новый стоит теперь вторым (индекс 1), но его цвет — свой, а не «палитра по индексу 1».
    expect(voiceIds(m)).toStrictEqual([1, id])
    expect(colorOf(m, id)).toBe(pinned)
    expect(colorOf(m, 1)).toBeNull()
  })

  test('отмена и повтор добавления сохраняют закреплённый цвет', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый')), [], createGTrackHistory())
    let id = -1
    m.edit(() => { id = m.addVoice(voiceSpec('новый', [0, 10])) }, 'voice-add')
    expect(m.undo()).toBe(true)
    expect(m.redo()).toBe(true)
    expect(colorOf(m, id)).toBe(voicePaletteColor(1))
  })
})

describe('addVoice / removeVoice / duplicateVoice (NP-D6)', () => {
  test('РИСК ПЛАНА: отмена voice-add возвращает и число голосов, и подпись расписания', () => {
    // Добавляемый голос КОРОЧЕ существующего (10 < 20): подпись обязана вернуться и в этом случае,
    // когда totalTimeSec не двигался вовсе. Случай, когда он двигается, — свой замок ниже
    // (NP-D25: «отмена voice-add УДЛИНЯЮЩЕГО голоса…»); раньше его длина была выбрана именно чтобы
    // обойти дефект, теперь это просто ДРУГОЙ случай того же правила.
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const sig0 = m.currentSignature
    const voices0 = m.schedule.voices.length

    let newId = -1
    m.edit(() => { newId = m.addVoice(voiceSpec('добавленный', [0, 5, 10])) }, 'voice-add')

    expect(m.schedule.voices.length).toBe(voices0 + 1)
    expect(m.historySteps.length).toBe(1)
    expect(m.historySteps[0]!.kind).toBe('voice-add')
    expect(m.historySteps[0]!.label).toBe('добавленный')

    expect(m.undo()).toBe(true)
    expect(m.schedule.voices.length).toBe(voices0)
    expect(m.currentSignature).toBe(sig0)
    expect(voiceIds(m)).toEqual([7])
    expect(newId).toBe(8) // max(id)+1 — правило минтинга
  })

  test('до NP-D6 дельты не было вовсе: шаг несёт ОДНУ lifecycle-дельту с индексом и голосом', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    m.edit(() => m.addVoice(voiceSpec('добавленный', [0, 10]), 0), 'voice-add')

    const step = m.historySteps[0]!
    expect(step.voices.length).toBe(1)
    const d = step.voices[0]!
    expect(isLifecycleDelta(d)).toBe(true)
    if (!isLifecycleDelta(d)) throw new Error('не lifecycle')
    expect(d.op).toBe('add')
    expect(d.index).toBe(0) // вставлен ПЕРЕД существующим — именно туда redo его и вернёт
    expect(d.voice.description).toBe('добавленный')
    expect(d.voice.points.length).toBe(2)
    expect(d.lanes).toEqual([])
    expect(voiceIds(m)).toEqual([8, 7])
  })

  test('redo восстанавливает тот же голос: id, точки, серийники, позиция', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    m.edit(() => m.addVoice(voiceSpec('добавленный', [0, 5, 10]), 0), 'voice-add')
    const added = m.schedule.voices[0]!
    const snapshot = {
      id: added.id,
      order: voiceIds(m),
      points: added.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR]),
      ids: added.points.map((p) => p.id),
      serials: added.points.map((p) => p.serial),
      preparse: added.preparse,
    }
    const sigAdded = m.currentSignature

    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([7])
    expect(m.redo()).toBe(true)

    const back = m.schedule.voices[0]!
    expect(back.id).toBe(snapshot.id)
    expect(voiceIds(m)).toEqual(snapshot.order)
    expect(back.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR])).toEqual(snapshot.points)
    expect(back.points.map((p) => p.id)).toEqual(snapshot.ids)
    expect(back.points.map((p) => p.serial)).toEqual(snapshot.serials)
    expect(back.preparse).toBe(snapshot.preparse)
    expect(m.currentSignature).toBe(sigAdded)
  })

  test('серийники нового голоса — свои 1..N, а не чужие (PS-D2)', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    // Сначала потратим серийники ПЕРВОГО голоса, чтобы счётчики точно разошлись.
    m.edit(() => m.insertPoint(7, 5))
    expect(m.schedule.voices[0]!.points.map((p) => p.serial)).toEqual([1, 4, 2, 3])

    m.edit(() => m.addVoice(voiceSpec('новый', [0, 7, 14])), 'voice-add')
    const added = m.schedule.voices[1]!
    expect(added.points.map((p) => p.serial)).toEqual([1, 2, 3])
    // Идентичность точек СВОЯ: ни один id не совпадает с исходным голосом.
    const old = new Set(m.schedule.voices[0]!.points.map((p) => p.id))
    expect(added.points.some((p) => old.has(p.id))).toBe(false)
  })

  test('voice-remove из СЕРЕДИНЫ: отмена возвращает голос на тот же индекс и в том же порядке', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'средний'), voiceData(2, 'третий')),
      [], createGTrackHistory(),
    )
    const sig0 = m.currentSignature
    const middlePoints = m.schedule.voices[1]!.points.map((p) => p.id)

    m.edit(() => m.removeVoice(1), 'voice-remove')
    expect(voiceIds(m)).toEqual([0, 2])
    const d = m.historySteps[0]!.voices[0]!
    expect(isLifecycleDelta(d) && d.op === 'remove' && d.index === 1).toBe(true)
    expect(m.historySteps[0]!.label).toBe('средний')

    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 1, 2])
    expect(m.schedule.voices[1]!.description).toBe('средний')
    expect(m.schedule.voices[1]!.points.map((p) => p.id)).toEqual(middlePoints)
    // Голоса одной длины -> totalTimeSec не двигался вовсе; удаление САМОГО ДЛИННОГО голоса —
    // отдельный замок ниже (NP-D25).
    expect(m.currentSignature).toBe(sig0)
  })

  test('членство в дорожках едет в дельте как есть; умолчание — пустой список', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй')),
      [], createGTrackHistory(),
    )
    m.edit(() => m.removeVoice(1, [{ laneId: 3, position: 0 }, { laneId: 5, position: 2 }]), 'voice-remove')
    const d = m.historySteps[0]!.voices[0]!
    if (!isLifecycleDelta(d)) throw new Error('не lifecycle')
    expect(d.lanes).toEqual([{ laneId: 3, position: 0 }, { laneId: 5, position: 2 }])
    // NP1.2 их только ЗАПИСЫВАЕТ: модель дорожек не знает, применение — NP1.4.
  })

  test('duplicateVoice кладёт копию сразу за оригиналом, с новой идентичностью', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй')),
      [], createGTrackHistory(),
    )
    let copyId = -1
    m.edit(() => { copyId = m.duplicateVoice(0, { description: 'первый (копия)' }) }, 'voice-add')

    expect(voiceIds(m)).toEqual([0, 2, 1]) // сразу ЗА оригиналом, а не в конце
    const src = m.schedule.voices[0]!
    const copy = m.schedule.voices[1]!
    expect(copy.id).toBe(copyId)
    expect(copy.description).toBe('первый (копия)')
    expect(copy.type).toBe(src.type)
    expect(copy.typeIndex).toBe(src.typeIndex)
    expect(copy.mono).toBe(src.mono)
    expect(copy.preparse).toBe(false)
    expect(copy.points.map((p) => [p.timeSec, p.baseFreq, p.volL, p.volR]))
      .toEqual(src.points.map((p) => [p.timeSec, p.baseFreq, p.volL, p.volR]))
    expect(copy.points.some((p) => src.points.some((q) => q.id === p.id))).toBe(false)
    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 1])
  })

  test('без имени duplicateVoice берёт имя оригинала — слов модель не придумывает', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый')), [], createGTrackHistory())
    m.edit(() => m.duplicateVoice(0), 'voice-add')
    expect(m.schedule.voices[1]!.description).toBe('первый')
  })

  // NP7.10 (NP-D37): имя, цвет и Моно/Стерео копии выбирает владелец в диалоге. Поля едут в ТОТ ЖЕ
  // единственный addVoice — не копия плюс правки, а один шаг voice-add.
  test('NP7.10: выбранные имя, цвет и mono доезжают до копии одним шагом; тип и точки — оригинала', () => {
    const src = { ...voiceData(0, 'первый'), mono: false, color: '#112233' }
    const m = new GTrackModel(multiVoiceData(src, voiceData(1, 'второй')), [], createGTrackHistory())
    let copyId = -1
    m.edit(() => { copyId = m.duplicateVoice(0, { description: 'имя из диалога', color: '#abcdef', mono: true }) }, 'voice-add')

    const copy = m.schedule.voices.find((v) => v.id === copyId)!
    expect([copy.description, copy.color, copy.mono]).toEqual(['имя из диалога', '#abcdef', true])
    expect([copy.type, copy.typeIndex]).toEqual([m.schedule.voices[0]!.type, m.schedule.voices[0]!.typeIndex])
    expect(copy.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR]))
      .toEqual(m.schedule.voices[0]!.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR]))
    // Оригинал выбором в диалоге не тронут.
    expect([m.schedule.voices[0]!.color, m.schedule.voices[0]!.mono]).toEqual(['#112233', false])
    // Один шаг — одна отмена, и она уносит копию целиком.
    expect(m.historySteps.map((s) => s.kind)).toEqual(['voice-add'])
    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 1])
  })

  test('NP7.10: `color: null` — ВЫБОР «по палитре», а не «как у оригинала»', () => {
    // Ловушка `??`: он превратил бы null в цвет оригинала, и «По палитре» в диалоге молча не работало.
    // LCL-D5 (план lane-color): «по палитре» у НОВОГО голоса — цвет палитры по индексу вставки, закреплённый как свой
    // (копия встаёт за оригиналом, индекс 1), — а не null и не цвет оригинала.
    const src = { ...voiceData(0, 'первый'), color: '#112233', mono: true }
    const m = new GTrackModel(multiVoiceData(src), [], createGTrackHistory())
    let copyId = -1
    m.edit(() => { copyId = m.duplicateVoice(0, { color: null }) }, 'voice-add')
    const copy = m.schedule.voices.find((v) => v.id === copyId)!
    expect(copy.color).toBe(voicePaletteColor(1))
    // Поле, которого нет в overrides, — оригинала.
    expect([copy.description, copy.mono]).toEqual(['первый', true])
  })

  test('отказы: вне транзакции, неизвестный голос, нечисловое значение точки', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'первый')), [], createGTrackHistory())
    expect(() => m.addVoice(voiceSpec('x', [0]))).toThrow(/transaction/)
    expect(() => m.removeVoice(0)).toThrow(/transaction/)
    expect(() => m.edit(() => m.removeVoice(42))).toThrow(/unknown voice id 42/)
    expect(() => m.edit(() => m.duplicateVoice(42))).toThrow(/unknown voice id 42/)
    expect(() => m.edit(() => m.addVoice(voiceSpec('x', [Number.NaN])))).toThrow(/non-finite/)
    expect(m.historySteps.length).toBe(0)
    expect(voiceIds(m)).toEqual([0])
  })

  test('новый id = max(id)+1 и не занимает место удалённого', () => {
    const m = new GTrackModel(multiVoiceData(voiceData(0, 'a'), voiceData(5, 'b')), [], createGTrackHistory())
    let first = -1
    let second = -1
    m.edit(() => { first = m.addVoice(voiceSpec('c', [0, 10])) }, 'voice-add')
    expect(first).toBe(6)
    m.edit(() => m.removeVoice(6), 'voice-remove')
    m.edit(() => { second = m.addVoice(voiceSpec('d', [0, 10])) }, 'voice-add')
    expect(second).toBe(6) // после удаления максимум снова 5 — номер СВОБОДЕН, это не серийник точки
  })

  test('в ПУСТОМ расписании первый голос получает id 0 — как в файлах Gnaural', () => {
    const m = new GTrackModel(multiVoiceData(), [], createGTrackHistory())
    let id = -1
    m.edit(() => { id = m.addVoice(voiceSpec('единственный', [0, 10])) }, 'voice-add')
    expect(id).toBe(0)
  })

  // NP1.7 (NP-D25, владелец 2026-09-16). Здесь стоял замок «ДЕФЕКТ: более ДЛИННЫЙ добавленный голос
  // оставляет totalTimeSec после отмены» — он не объявлял это правильным, а называл точное место
  // расхождения (подпись отличалась РОВНО на totalTimeSec и ни на чём другом), чтобы чинящий шаг
  // получил готовый замок. Шаг пришёл: applyDelta выводит длительность из точек так же, как
  // commitEdit, — и замок переписан на новое поведение, в обе стороны.
  test('NP-D25: отмена voice-add УДЛИНЯЮЩЕГО голоса возвращает и длительность, и подпись', () => {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const sig0 = m.currentSignature
    expect(m.schedule.totalTimeSec).toBe(20)

    m.edit(() => m.addVoice(voiceSpec('длинный', [0, 20, 40])), 'voice-add')
    const sigAdded = m.currentSignature
    expect(m.schedule.totalTimeSec).toBe(40) // предпосылка замка: конец расписания ДЕЙСТВИТЕЛЬНО уехал

    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([7]) // голоса вернулись…
    expect(m.schedule.totalTimeSec).toBe(20) // …и длительность вместе с ними
    expect(m.currentSignature).toBe(sig0)

    // Правило работает и вперёд: redo возвращает ровно вершину, а не «что-то похожее».
    expect(m.redo()).toBe(true)
    expect(m.schedule.totalTimeSec).toBe(40)
    expect(m.currentSignature).toBe(sigAdded)
  })

  // Зеркальный случай: длину расписания задавал именно тот голос, который убрали. Отдельный замок,
  // потому что путь в applyDelta другой — не «выкинуть вставленный», а «вернуть удалённый splice-ом»,
  // и пересчёт обязан идти ПОСЛЕ него.
  test('NP-D25: отмена voice-remove САМОГО ДЛИННОГО голоса возвращает и длительность, и подпись', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'короткий', 20), voiceData(1, 'длинный', 60)),
      [], createGTrackHistory(),
    )
    const sig0 = m.currentSignature
    expect(m.schedule.totalTimeSec).toBe(60)

    m.edit(() => m.removeVoice(1), 'voice-remove')
    expect(voiceIds(m)).toEqual([0])
    expect(m.schedule.totalTimeSec).toBe(20) // расписание укоротилось вместе с голосом

    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 1])
    expect(m.schedule.totalTimeSec).toBe(60)
    expect(m.currentSignature).toBe(sig0)
  })
})

describe('canApplyStep для lifecycle-дельты (NP-D6)', () => {
  /** Шаг voice-add, снятый с настоящей модели, — и подпись состояния ДО него. */
  function addStep(): { step: GTrackUndoStep; sigBefore: string } {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    const sigBefore = m.currentSignature
    m.edit(() => m.addVoice(voiceSpec('добавленный', [0, 10])), 'voice-add')
    return { step: m.historySteps[0]!, sigBefore }
  }

  test('redo отказывается, когда голос УЖЕ есть; состояние не трогается', () => {
    const { step } = addStep()
    const target = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    expect(target.adoptUndoJournal({ version: 3, currentSig: target.currentSignature, cursor: 0, steps: [step] })).toBe(true)
    expect(target.redo()).toBe(true) // первый раз — законно
    const sigOnce = target.currentSignature
    const voicesOnce = target.schedule.voices.length

    // Тот же шаг во второй раз: голос с этим id уже на месте — повтор дал бы ДВА голоса с одним id.
    expect(target.adoptUndoJournal({ version: 3, currentSig: sigOnce, cursor: 0, steps: [step] })).toBe(true)
    expect(target.redo()).toBe(false)
    expect(target.schedule.voices.length).toBe(voicesOnce)
    expect(target.currentSignature).toBe(sigOnce)
  })

  test('undo отказывается, когда голоса НЕТ; состояние не трогается', () => {
    const { step, sigBefore } = addStep()
    const target = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    // Курсор стоит ЗА шагом, но голос в состоянии так и не появился.
    expect(target.adoptUndoJournal({ version: 3, currentSig: target.currentSignature, cursor: 1, steps: [step] })).toBe(true)
    expect(target.currentSignature).toBe(sigBefore)
    expect(target.undo()).toBe(false)
    expect(target.schedule.voices.length).toBe(1)
    expect(target.currentSignature).toBe(sigBefore)
  })
})

describe('журнал с lifecycle-шагом: форма, усыновление, тултип (NP-D6)', () => {
  function modelWithAdd(): GTrackModel {
    const m = new GTrackModel(fixture([entry(0, 10), entry(10, 20)]), [], createGTrackHistory())
    m.edit(() => m.addVoice(voiceSpec('добавленный', [0, 5, 10])), 'voice-add')
    return m
  }

  test('экспорт проходит валидатор формы и усыновляется обратно', () => {
    const m = modelWithAdd()
    const journal = JSON.parse(JSON.stringify(m.exportUndoJournal())) as GTrackUndoJournal
    expect(isGTrackUndoJournal(journal)).toBe(true)

    // Усыновление на модель ТОГО ЖЕ состояния: шаг становится отменяемым и отменяется.
    const twin = modelWithAdd()
    expect(twin.adoptUndoJournal(journal)).toBe(true)
    expect(twin.historySteps.length).toBe(1)
    expect(twin.undo()).toBe(true)
    expect(voiceIds(twin)).toEqual([7])
  })

  test('валидатор отвергает искалеченную lifecycle-дельту (op/lanes/voice/index)', () => {
    const m = modelWithAdd()
    const base = JSON.parse(JSON.stringify(m.exportUndoJournal())) as GTrackUndoJournal
    const mutate = (patch: Record<string, unknown>): unknown => {
      const copy = JSON.parse(JSON.stringify(base)) as { steps: { voices: Record<string, unknown>[] }[] }
      const delta = copy.steps[0]!.voices[0]!
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete delta[key]
        else delta[key] = value
      }
      return copy
    }
    expect(isGTrackUndoJournal(mutate({ op: 'move' }))).toBe(false)
    expect(isGTrackUndoJournal(mutate({ lanes: undefined }))).toBe(false)
    expect(isGTrackUndoJournal(mutate({ lanes: [{ laneId: 'три', position: 0 }] }))).toBe(false)
    expect(isGTrackUndoJournal(mutate({ voice: null }))).toBe(false)
    expect(isGTrackUndoJournal(mutate({ index: '0' }))).toBe(false)
    expect(isGTrackUndoJournal(base)).toBe(true) // самопроверка: невредимый экземпляр принимается
  })

  test('describeStepVoiceLifecycle и stepHasDeltaTip объясняют шаг', () => {
    const m = modelWithAdd()
    const step = m.historySteps[0]!
    expect(stepHasDeltaTip(step)).toBe(true)
    expect(describeStepVoiceLifecycle(step)).toEqual([{
      voiceId: 8, op: 'add', description: 'добавленный', points: 3, index: 1, lanes: 0,
    }])
    // Точечные счётчики про lifecycle молчат: появление голоса — не «правка точек».
    expect(describeStepChanges(step)).toEqual([])
    expect(describeStepVoiceNameChanges(step)).toEqual([])
    expect(describeStepVoiceMonoChanges(step)).toEqual([])
    expect(describeUniformFieldChanges(step)).toEqual([])
  })

  test('шаг с ДВУМЯ lifecycle-дельтами (замена голоса) применяется по индексам точно', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй'), voiceData(2, 'третий')),
      [], createGTrackHistory(),
    )
    const sig0 = m.currentSignature
    m.edit(() => {
      m.removeVoice(1)
      m.addVoice(voiceSpec('вместо второго', [0, 10, 20]), 1)
    }, 'voice-add')

    expect(voiceIds(m)).toEqual([0, 3, 2])
    expect(m.historySteps[0]!.voices.filter(isLifecycleDelta).length).toBe(2)
    const sigAfter = m.currentSignature

    expect(m.undo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 1, 2])
    expect(m.currentSignature).toBe(sig0)
    expect(m.redo()).toBe(true)
    expect(voiceIds(m)).toEqual([0, 3, 2])
    expect(m.currentSignature).toBe(sigAfter)
  })

  test('обычные дельты в ТОМ ЖЕ шаге не мешают lifecycle-дельте', () => {
    const m = new GTrackModel(
      multiVoiceData(voiceData(0, 'первый'), voiceData(1, 'второй')),
      [], createGTrackHistory(),
    )
    const sig0 = m.currentSignature
    m.edit(() => {
      m.setPointField(0, 1, 'baseFreq', 321)
      m.addVoice(voiceSpec('третий', [0, 10, 20]))
    }, 'voice-add')

    const step = m.historySteps[0]!
    expect(step.voices.length).toBe(2)
    expect(step.voices.filter(isPointsDelta).length).toBe(1)
    expect(step.voices.filter(isLifecycleDelta).length).toBe(1)

    expect(m.undo()).toBe(true)
    expect(m.currentSignature).toBe(sig0)
    expect(m.schedule.voices[0]!.points[1]!.baseFreq).toBe(200)
  })
})

// ЗАМОК NP5.3 (new-project, NP-D6) — ИДЕНТИЧНОСТЬ ДУБЛИКАТА.
//
// Verify шага требует дословно: «дубликат имеет новый id, те же точки с новыми serial; undo
// убирает». Два из трёх утверждений уже стерёг замок NP1.2 выше («duplicateVoice кладёт копию сразу
// за оригиналом, с новой идентичностью»: новый id голоса, свежие id точек, совпадающие значения,
// отмена). Не стерёг он ровно СЕРИЙНИКИ — и это не придирка, а самое молчаливое место жеста.
//
// ПОЧЕМУ ОБЫЧНАЯ ПРОВЕРКА ЗДЕСЬ БЕССИЛЬНА. Серийник (PS-D1) уникален ВНУТРИ ГОЛОСА, и у нетронутого
// голоса он равен 1..N. Значит копия голоса с серийниками 1,2,3 получит 1,2,3 — И ЕСЛИ ОНИ
// ПЕРЕЧЕКАНЕНЫ ЗАНОВО, И ЕСЛИ ОНИ ПРОСТО ПЕРЕНЕСЕНЫ ИЗ ОРИГИНАЛА. Тест на таком голосе зелен в
// обоих случаях, то есть не проверяет ничего.
//
// ПОЭТОМУ У ИСТОЧНИКА СЕРИЙНИКИ НАРОЧНО НЕ 1..N (41, 42, 43 — их приносит снимок журнала, поля
// pointSerial/endPointSerial/nextPointSerial). Такой голос живёт у владельца всегда: серийник не
// переиспользуется в сессии, и после десятка правок счётчик голоса уходит далеко вперёд. На нём два
// поведения РАЗЛИЧИМЫ: перечеканенная копия получит 1,2,3, перенесённая — 41,42,43.
//
// ЦЕНА ПРОМАХА. `normalizeVoiceSerials` (PS-D2) уважает ПРИНЕСЁННЫЙ серийник («first claim wins») и
// мостит только недостающие. Значит стоило бы `addVoice` протащить `serial` вместе со значениями —
// и копия унесла бы номера оригинала, не уронив ничего: счётчик копии встал бы на 44, номера в
// панели точек выглядели бы осмысленными, а разъехалось бы только то, ради чего серийник и заведён
// (владелец называет точку номером, а номер уже занят в другом голосе тем же жестом). Сегодня
// протаскивания нет — addVoice перечисляет ПЯТЬ значимых полей точки поимённо, — но это
// договорённость одной строки в одном методе, и держать её обязан замок, а не память.
describe('NP5.3 (NP-D6): серийники дубликата перечеканены, а не перенесены', () => {
  /** Голос, серийники которого НЕ 1..N: их приносит снимок (PS-D1 «rides like pointId»). */
  function serialVoiceData(): GnauralScheduleData {
    return multiVoiceData({
      id: 0, type: 'tone', typeIndex: 0, description: 'первый', hidden: false, muted: false,
      mono: false, color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
      entries: [
        entry(0, 10, { pointSerial: 41 }),
        entry(10, 20, { pointSerial: 42, endPointSerial: 43 }),
      ],
      nextPointSerial: 44,
    })
  }

  test('ИНСТРУМЕНТ ЖИВ: у источника серийники и правда 41,42,43, а не 1,2,3', () => {
    // Память «Assertions that pass by themselves»: если бы снимок не доезжал, источник получил бы
    // 1,2,3 — и главный тест ниже стал бы зелёной пустотой (сравнивал бы 1,2,3 с 1,2,3).
    const m = new GTrackModel(serialVoiceData(), [], createGTrackHistory())
    expect(m.schedule.voices[0]!.points.map((p) => p.serial)).toEqual([41, 42, 43])
  })

  test('копия получает СВОИ серийники 1..N, а не номера оригинала', () => {
    const m = new GTrackModel(serialVoiceData(), [], createGTrackHistory())
    let copyId = -1
    m.edit(() => { copyId = m.duplicateVoice(0, { description: 'первый (копия)' }) }, 'voice-add')

    const src = m.schedule.voices[0]!
    const copy = m.schedule.voices[1]!
    // Новый id голоса — и он не совпадает с оригиналом.
    expect(copy.id).toBe(copyId)
    expect(copy.id).not.toBe(src.id)
    // РАЗЛИЧАЮЩЕЕ УТВЕРЖДЕНИЕ: перенос дал бы здесь [41, 42, 43].
    expect(copy.points.map((p) => p.serial)).toEqual([1, 2, 3])
    // …а у источника они остались своими: копирование ничего не правит в оригинале.
    expect(src.points.map((p) => p.serial)).toEqual([41, 42, 43])
    // Пересечения нет вовсе — ни одного общего номера, а не «в основном разные».
    const shared = copy.points.map((p) => p.serial).filter((s) => src.points.some((q) => q.serial === s))
    expect(shared).toEqual([])
    // Серийники копии уникальны ВНУТРИ неё (PS-D1) — это и есть их инвариант.
    expect(new Set(copy.points.map((p) => p.serial)).size).toBe(copy.points.length)
  })

  test('«ТЕ ЖЕ ТОЧКИ»: значения совпадают буква в букву, а идентичность — нет', () => {
    const m = new GTrackModel(serialVoiceData(), [], createGTrackHistory())
    m.edit(() => m.duplicateVoice(0, { description: 'первый (копия)' }), 'voice-add')
    const src = m.schedule.voices[0]!
    const copy = m.schedule.voices[1]!

    const values = (v: GTrackVoice): number[][] =>
      v.points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR])
    expect(values(copy)).toEqual(values(src))
    // Идентичность (BM-D2) — своя: ни одного общего id точки.
    expect(copy.points.filter((p) => src.points.some((q) => q.id === p.id))).toEqual([])
    // И у КАЖДОЙ точки копии серийник вправду есть: «нет номера» — это тоже расхождение.
    expect(copy.points.every((p) => typeof p.serial === 'number')).toBe(true)
  })

  test('счётчик копии — её собственный: следующая точка продолжает ЕЁ ряд, а не ряд оригинала', () => {
    // Перечеканка обязана быть не только начальной: счётчик нового голоса тоже свой, иначе первая
    // же добавленная в копию точка получила бы 44 — номер из чужой истории.
    const m = new GTrackModel(serialVoiceData(), [], createGTrackHistory())
    let copyId = -1
    m.edit(() => { copyId = m.duplicateVoice(0, { description: 'копия' }) }, 'voice-add')
    m.edit(() => m.appendPoint(copyId, 30, { baseFreq: 210, beatFreqHalf: 6, volL: 1, volR: 1 }), 'append-point')
    expect(m.schedule.voices[1]!.points.map((p) => p.serial)).toEqual([1, 2, 3, 4])
    // Оригинал при этом не сдвинулся ни на номер.
    expect(m.schedule.voices[0]!.points.map((p) => p.serial)).toEqual([41, 42, 43])
  })

  test('undo УБИРАЕТ дубликат целиком — и расписание становится тем же, чем было', () => {
    const m = new GTrackModel(serialVoiceData(), [], createGTrackHistory())
    const sig0 = m.currentSignature
    m.edit(() => m.duplicateVoice(0, { description: 'первый (копия)' }), 'voice-add')
    expect(m.schedule.voices.map((v) => v.id)).toEqual([0, 1])
    expect(m.historySteps[0]!.kind).toBe('voice-add') // NP-D6: voice-duplicate = voice-add с копией

    expect(m.undo()).toBe(true)
    expect(m.schedule.voices.map((v) => v.id)).toEqual([0])
    expect(m.currentSignature).toBe(sig0)
    // Серийники оригинала отмена не трогала: она уносила ДРУГОЙ голос.
    expect(m.schedule.voices[0]!.points.map((p) => p.serial)).toEqual([41, 42, 43])
  })
})
