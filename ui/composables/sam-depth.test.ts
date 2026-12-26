// sam-voice SAM2.1: the depth of a SAM point survives EVERY operation that creates, copies or compares
// points. The fields of a point are listed by hand in a dozen places, and a field missing from one of the
// lists is not an error but a silent loss — so each operation is named and checked here.
//
// The depths are deliberately all different (30, 90, 150…) and never the default: a value restored from
// some constant instead of being carried would not match.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { editHintWindows } from './edit-hint-windows'
import { curvePointAt } from './free-hand-point'
import { applyEndClickFix, applyZeroRunFix, lintSchedule } from './gtrack-lint'
import {
  GTrackModel,
  createGTrackHistory,
  describeStepChangeCount,
  describeStepChanges,
  describeUniformFieldChanges,
  editableToSchedule,
  pointFieldsEqual,
  scheduleContentSignature,
  type GTrackPoint,
  type GTrackSchedule,
} from './gtrack-model'
import { patchGnauralXml, serializeVoiceEntries } from './gtrack-xml'
import { buildNonameTemplateXml, nonameTemplateSignature } from './noname-template'
import { reconcileTableRows, tableValuesToPointPatch, type PointTableRow } from './point-inspector-model'
import { addPointAfter, copyPoints, deletePoints, insertAfter, pasteAt } from './point-table-ops'
import { SAM_DEPTH_DEFAULT, samDepthBetween } from './sam-depth'
import { voiceFreqRange } from './schedule-freq-range'
import { planBranchMerge, resolveBranchMerge } from './undo-branch-merge'
import { applyVoiceCreateAction, buildVoiceCreateSpec, createVoiceCreateState } from './voice-create-model'
import { SAM_TYPE_INDEX } from './voice-types'
import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled('sam-depth.test.ts')

type Depths = readonly (number | undefined)[]

/** Entries of a voice whose points stand 10 s apart; the depth of the last one is its entry's end. */
function entriesOf(aDepths: Depths, aCyclic: boolean): GnauralScheduleEntry[] {
  const one = (aIndex: number, aNext: number, aDuration: number): GnauralScheduleEntry => {
    const from = aDepths[aIndex]
    const to = aDepths[aNext]
    return {
      startSec: aIndex * 10, endSec: aIndex * 10 + aDuration, durationSec: aDuration,
      baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 2, beatFreqHalfEnd: 2,
      volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
      ...(from === undefined ? {} : { samDepthStart: from }),
      ...(to === undefined ? {} : { samDepthEnd: to }),
    }
  }
  if (aDepths.length === 1) return [one(0, 0, 0)]
  const list = aDepths.slice(0, -1).map((_, i) => one(i, i + 1, 10))
  if (!aCyclic) list.push(one(aDepths.length - 1, aDepths.length - 1, 0))
  return list
}

function dataOf(aVoices: readonly Depths[], aCyclic = false): GnauralScheduleData {
  return {
    title: 't', author: '', description: '', totalTimeSec: 10 * Math.max(...aVoices.map((d) => d.length - 1), 0),
    loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false,
    ...(aCyclic ? {} : { cyclic: false }),
    voices: aVoices.map((depths, id) => {
      const entries = entriesOf(depths, aCyclic)
      return {
        id, type: 'sam', typeIndex: 7, description: `v${id}`, hidden: false, muted: false, mono: false,
        color: null, audioFilePath: '', totalDurationSec: 10 * (depths.length - 1),
        entryCount: entries.length, entries,
      }
    }),
  } as unknown as GnauralScheduleData
}

const modelOf = (aDepths: Depths, aCyclic = false): GTrackModel =>
  new GTrackModel(dataOf([aDepths], aCyclic), [], createGTrackHistory())

const depthsOf = (aPoints: readonly GTrackPoint[]): Depths => aPoints.map((p) => p.samDepth)
const live = (aModel: GTrackModel, aVoice = 0): Depths => depthsOf(aModel.schedule.voices[aVoice]!.points)

/** The same schedule with its voices turned binaural. */
const binaural = (aData: GnauralScheduleData): GnauralScheduleData =>
  ({ ...aData, voices: aData.voices.map((v) => ({ ...v, type: 'binaural', typeIndex: 0 })) })

/** Rows as the track editor's table shows them (use-track-editor, voiceGroups). */
const tableRows = (aModel: GTrackModel): PointTableRow[] =>
  aModel.schedule.voices[0]!.points.map((p, pointIndex) => ({
    voiceId: 0, pointIndex, timeSec: p.timeSec, baseFreq: p.baseFreq, beatFreq: p.beatFreqHalf * 2, volL: p.volL, volR: p.volR,
    ...(p.samDepth === undefined ? {} : { samDepth: p.samDepth }),
  }))

/** The points WITHOUT a depth must not even hold the key: JSON hides `undefined`, `in` does not. */
const noKey = (aPoints: readonly object[]): boolean => aPoints.every((p) => !('samDepth' in p))

describe('dump ↔ points ↔ segments', () => {
  test.each([[true, [30, 90, 30]], [false, [30, 90, 150]], [true, [30]], [false, [30]]] as const)(
    'wrap %p, depths %p: a full circle keeps every depth',
    (aCyclic, aDepths) => {
      const m = modelOf(aDepths, aCyclic)
      expect(live(m)).toEqual([...aDepths])
      expect(editableToSchedule(m.schedule).voices[0]!.entries).toEqual(entriesOf(aDepths, aCyclic))
    },
  )

  test('a journal snapshot with point ids: the depths and the identities both come back', () => {
    for (const cyclic of [true, false]) {
      const m = modelOf([30, 90, 30], cyclic)
      const snapshot = JSON.parse(JSON.stringify(editableToSchedule(m.schedule, true))) as GnauralScheduleData
      const back = new GTrackModel(snapshot, [], createGTrackHistory())
      expect(back.schedule.voices[0]!.points).toEqual(m.schedule.voices[0]!.points)
      expect(back.currentSignature).toBe(m.currentSignature)
    }
  })
})

describe('model operations', () => {
  test('insert: linear between two depths, the only one of two, the default of none', () => {
    const at = (aDepths: Depths): number | undefined => {
      const m = modelOf(aDepths)
      m.edit(() => { m.insertPoint(0, 2.5) }, 'point-insert')
      return m.schedule.voices[0]!.points[1]!.samDepth
    }
    expect(at([30, 90])).toBe(45)
    expect(at([30, undefined])).toBe(30)
    expect(at([undefined, 120])).toBe(120)
    expect(at([undefined, undefined])).toBe(SAM_DEPTH_DEFAULT)
    expect(samDepthBetween(undefined, undefined, 0.5)).toBeUndefined()
    expect(samDepthBetween(90, 30, 0.25)).toBe(75)
  })

  test('insert with an explicit depth takes it verbatim', () => {
    const m = modelOf([30, 90])
    m.edit(() => { m.insertPoint(0, 5, { samDepth: 170 }) }, 'point-insert')
    expect(live(m)).toEqual([30, 170, 90])
  })

  test('append: with a depth and without one', () => {
    const m = modelOf([30, 90])
    const values = { baseFreq: 200, beatFreqHalf: 2, volL: 0.5, volR: 0.5 }
    m.edit(() => { m.appendPoint(0, 20, { ...values, samDepth: 150 }) }, 'point-insert')
    m.edit(() => { m.appendPoint(0, 30, values) }, 'point-insert')
    expect(live(m)).toEqual([30, 90, 150, SAM_DEPTH_DEFAULT])
  })

  test('remove: the first, the middle', () => {
    const m = modelOf([30, 90, 150, 60])
    m.edit(() => m.removePoint(0, 1), 'point-remove')
    expect(live(m)).toEqual([30, 150, 60])
    m.edit(() => m.removePoint(0, 0), 'point-remove')
    expect(live(m)).toEqual([150, 60])
  })

  test('duplicate a voice and put a voice back after its removal', () => {
    const m = modelOf([30, 90, 150])
    m.edit(() => { m.duplicateVoice(0) }, 'voice-duplicate')
    expect(live(m, 1)).toEqual([30, 90, 150])
    m.edit(() => m.removeVoice(0), 'voice-remove')
    expect(m.undo()).toBeTruthy()
    expect(live(m, 0)).toEqual([30, 90, 150])
  })

  test('the wrap mirrors the depth of the first point onto the last — a missing one too', () => {
    const m = modelOf([30, 90, 30], true)
    m.edit(() => m.setPointFields(0, 0, { samDepth: 75 }), 'point-edit')
    expect(live(m)).toEqual([75, 90, 75])

    // SAM-D8 settles the first point BEFORE the mirror copies it.
    const bare = modelOf([undefined, 91, 30], true)
    bare.edit(() => bare.setPointFields(0, 1, { samDepth: 60 }), 'point-edit')
    expect(live(bare)).toEqual([SAM_DEPTH_DEFAULT, 60, SAM_DEPTH_DEFAULT])
  })

  test('a commit rounds the depth to 0.001, the precision of the dump', () => {
    const m = modelOf([30, 90])
    m.edit(() => m.setPointFields(0, 0, { samDepth: 45.123456 }), 'point-edit')
    expect(live(m)[0]).toBe(45.123)
    const steps = m.historySteps.length
    m.edit(() => m.setPointFields(0, 0, { samDepth: 45.1232 }), 'point-edit') // below the quantum: no step
    expect(m.historySteps.length).toBe(steps)
  })

  test('a depth that is not a number is refused, an absent one is not', () => {
    const m = modelOf([30, 90])
    expect(() => m.edit(() => m.setPointFields(0, 0, { samDepth: Number.NaN }), 'point-edit')).toThrow()
    expect(() => m.edit(() => m.replaceVoicePoints(0, m.schedule.voices[0]!.points.map((p) => ({ ...p, samDepth: Infinity }))), 'x')).toThrow()
    const bare = m.schedule.voices[0]!.points.map(({ samDepth: _drop, ...rest }) => rest)
    m.edit(() => m.replaceVoicePoints(0, bare), 'checkout')
    expect(live(m)).toEqual([SAM_DEPTH_DEFAULT, SAM_DEPTH_DEFAULT])
  })
})

describe('journal', () => {
  test('an edit of the depth alone is one step; undo and redo carry it, through JSON as well', () => {
    const m = modelOf([30, 90, 150])
    const before = m.currentSignature
    m.edit(() => m.setPointFields(0, 1, { samDepth: 120 }), 'point-edit')
    expect(m.currentSignature).not.toBe(before)
    const after = m.currentSignature
    const step = m.historySteps[m.historySteps.length - 1]!
    expect(describeStepChanges(step)[0]!.fields).toEqual([{ field: 'samDepth', before: 90, after: 120 }])
    expect(describeStepChangeCount(step)).toBe(1)

    const journal = JSON.parse(JSON.stringify(m.exportUndoJournal())) as ReturnType<GTrackModel['exportUndoJournal']>
    const snapshot = JSON.parse(JSON.stringify(editableToSchedule(m.schedule, true))) as GnauralScheduleData
    const reopened = new GTrackModel(snapshot, [], createGTrackHistory())
    expect(reopened.adoptUndoJournal(journal)).toBe(true)
    for (const model of [m, reopened]) {
      expect(model.undo()).toBeTruthy()
      expect(live(model)).toEqual([30, 90, 150])
      expect(model.redo()).toBeTruthy()
      expect(model.currentSignature).toBe(after)
    }
  })

  test('a uniform group change is reported; an absent value is null, not a zero', () => {
    const m = modelOf([undefined, undefined, 60])
    m.edit(() => {
      m.setPointFields(0, 0, { samDepth: 120 })
      m.setPointFields(0, 1, { samDepth: 120 })
    }, 'point-edit')
    const step = m.historySteps[m.historySteps.length - 1]!
    expect(describeUniformFieldChanges(step)).toEqual([{ field: 'samDepth', before: null, after: 120 }])
    expect(describeStepChanges(step)[0]!.fields).toEqual([{ field: 'samDepth', before: null, after: 120 }])
  })

  test('the field has a name in both languages', () => {
    expect(ru.audio.undoField_samDepth).toBe('Глубина, °')
    expect(en.audio.undoField_samDepth).toBe('Depth, °')
  })

  test('a branch merge: the branch changes a depth, ours a frequency of another point — both stay', () => {
    const base = modelOf([30, 90, 150]).schedule
    const clone = (s: GTrackSchedule): GTrackSchedule => JSON.parse(JSON.stringify(s)) as GTrackSchedule
    const ours = clone(base)
    ours.voices[0]!.points[0]!.baseFreq = 260
    const theirs = clone(base)
    theirs.voices[0]!.points[1]!.samDepth = 120
    const plan = planBranchMerge(base, ours, theirs)
    expect(plan.conflicts).toEqual([])
    const merged = resolveBranchMerge(ours, plan)[0]!.points
    expect(depthsOf(merged)).toEqual([30, 120, 150])
    expect(merged[0]!.baseFreq).toBe(260)

    ours.voices[0]!.points[1]!.samDepth = 45 // the same field on both sides is a conflict, not a silent win
    expect(planBranchMerge(base, ours, theirs).conflicts.length).toBe(1)
  })
})

describe('gestures and table', () => {
  const points = (): readonly GTrackPoint[] => modelOf([30, 90, 150]).schedule.voices[0]!.points
  const defaults = { durationSec: 10, baseFreq: 200, beatFreqHalf: 2, volL: 0.5, volR: 0.5 }

  test('the point of the curve: inside a segment, before the first, past the last', () => {
    expect(curvePointAt(points(), 5)!.samDepth).toBe(60)
    expect(curvePointAt(points(), -1)!.samDepth).toBe(30)
    expect(curvePointAt(points(), 99)!.samDepth).toBe(150)
    expect(noKey([curvePointAt(modelOf([undefined, undefined]).schedule.voices[0]!.points, 5)!])).toBe(true)
  })

  test('table rows: copy and paste, insert, add after the last, delete — in both tail modes', () => {
    const block = copyPoints(points(), [1, 2])
    expect(block.map((b) => b.samDepth)).toEqual([90, 150])
    expect(depthsOf(pasteAt(points(), 0, block, 'in-place')!)).toEqual([30, 90, 150, 90, 150])
    expect(depthsOf(pasteAt(points(), 0, block, 'ripple')!)).toEqual([90, 150, 30, 90, 150])
    expect(depthsOf(insertAfter(points(), 0)!)).toEqual([30, 60, 90, 150])
    expect(depthsOf(addPointAfter(points(), null, defaults)!.points)).toEqual([30, 90, 150, 150])
    for (const mode of ['in-place', 'ripple'] as const) expect(depthsOf(deletePoints(points(), [1], mode)!)).toEqual([30, 150])
    expect(noKey(copyPoints(modelOf([undefined, undefined]).schedule.voices[0]!.points, [0, 1]))).toBe(true)
  })

  test('the blur hint: an edit of the depth marks its own stretch, no depth at all marks nothing', () => {
    const before = dataOf([[30, 90, 150, 60, 20]])
    const after = dataOf([[30, 90, 150, 61, 20]])
    expect(editHintWindows(before, before)).toEqual([])
    const windows = editHintWindows(before, after)
    expect(windows).toEqual([{ startSec: 10, endSec: 40 }])
    const bare = dataOf([[undefined, undefined, undefined]])
    expect(editHintWindows(bare, dataOf([[undefined, undefined, undefined]]))).toEqual([])
  })
})

// sam-voice SAM3.2 (SAM-D8): a point of a SAM voice always has a depth, a point of any other voice never.
describe('SAM-D8: whatever the gesture, a commit leaves a depth at every SAM point and nowhere else', () => {
  const plain = { baseFreq: 210, beatFreqHalf: 3, volL: 0.4, volR: 0.4 }
  const DEFAULTS = { durationSec: 60, baseFreq: 200, beatFreqHalf: 2, volL: 0.5, volR: 0.5 }

  test('rows of a binaural voice pasted into a SAM one get the default', () => {
    const m = modelOf([30, 60])
    const block = [{ dtSec: 0, ...plain }, { dtSec: 5, ...plain }]
    m.edit(() => m.replaceVoicePoints(0, pasteAt(m.schedule.voices[0]!.points, 1, block, 'in-place')!), 'point-insert')
    expect(live(m).filter((d) => d === SAM_DEPTH_DEFAULT).length).toBe(2)
    expect(live(m).every((d) => d !== undefined)).toBe(true)
  })

  test('SAM rows copied through the TABLE and pasted back keep their depth', () => {
    const m = modelOf([30, 60, 150])
    const [row] = reconcileTableRows([], [{ voiceId: 0, name: 'v0', rows: tableRows(m) }]).slice(2)
    expect(row!.samDepth).toBe(150)
    const block = [{ dtSec: 0, ...tableValuesToPointPatch(row!) }]
    m.edit(() => m.replaceVoicePoints(0, pasteAt(m.schedule.voices[0]!.points, 0, block, 'in-place')!), 'point-insert')
    expect(live(m).filter((d) => d === 150).length).toBe(2)
  })

  test('SAM rows pasted into a binaural voice leave no depth and no key behind', () => {
    const m = new GTrackModel(binaural(dataOf([[undefined, undefined]])), [], createGTrackHistory())
    const block = copyPoints(modelOf([30, 60]).schedule.voices[0]!.points, [0, 1])
    expect(block[0]!.samDepth).toBe(30)
    m.edit(() => m.replaceVoicePoints(0, pasteAt(m.schedule.voices[0]!.points, 1, block, 'in-place')!), 'point-insert')
    expect(m.schedule.voices[0]!.points.length).toBeGreaterThan(2)
    expect(noKey(m.schedule.voices[0]!.points)).toBe(true)
  })

  test('the first point of an empty voice', () => {
    const m = modelOf([30])
    m.edit(() => m.removePoint(0, 0), 'point-remove')
    m.edit(() => m.replaceVoicePoints(0, addPointAfter([], null, DEFAULTS)!.points), 'point-insert')
    expect(live(m)).toEqual([SAM_DEPTH_DEFAULT])
  })

  test('an edit in the panel or the table that says nothing of the depth keeps it; one out of range is clamped', () => {
    const m = modelOf([30, 60])
    const patch = tableValuesToPointPatch({ baseFreq: 300, beatFreq: 8, volL: 1, volR: 1 })
    expect('samDepth' in patch).toBe(false)
    m.edit(() => m.setPointFields(0, 1, { ...patch }), 'point-edit')
    expect(live(m)).toEqual([30, 60])
    expect(tableValuesToPointPatch({ baseFreq: 1, beatFreq: 1, volL: 1, volR: 1, samDepth: 500 }).samDepth).toBe(180)
    m.edit(() => m.setPointFields(0, 1, { samDepth: 200 }), 'point-edit')
    expect(live(m)).toEqual([30, 180])
  })

  test('a settled voice is not touched: no key, no new objects, no step', () => {
    const m = new GTrackModel(binaural(dataOf([[undefined, undefined], [undefined, undefined]])), [], createGTrackHistory())
    const untouched = m.schedule.voices[1]!
    m.edit(() => m.setPointFields(0, 0, { volL: 0.7 }), 'point-edit')
    expect(m.schedule.voices[1]).toBe(untouched)
    expect(noKey(m.schedule.voices[0]!.points)).toBe(true)
  })

  test('the new-voice form: SAM points get the default, a typed depth survives other edits, other types get none', () => {
    const NEW = { durationSec: 60, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, voiceTypeIndex: SAM_TYPE_INDEX }
    const state = createVoiceCreateState(NEW)
    const depths = (): Depths => buildVoiceCreateSpec(state).points.map((p) => p.samDepth)
    expect(depths()).toEqual([SAM_DEPTH_DEFAULT, SAM_DEPTH_DEFAULT])
    const form = { timeSec: 60, baseFreq: 250, beatFreq: 6, volL: 0.5, volR: 0.5 }
    applyVoiceCreateAction(state, 1, { kind: 'apply', values: { ...form, samDepth: 45 } })
    applyVoiceCreateAction(state, 1, { kind: 'apply', values: { ...form, baseFreq: 260 } })
    expect(depths()).toEqual([SAM_DEPTH_DEFAULT, 45])
    state.typeIndex = 0
    expect(noKey(buildVoiceCreateSpec(state).points)).toBe(true)
  })

  test('the auto range of a SAM voice is the carrier ± 2 beats (SAM-D13)', () => {
    const m = modelOf([30, 60]) // base 200, beat 4
    expect(voiceFreqRange(m.schedule.voices[0]!)).toEqual({ minHz: 192, maxHz: 208 })
    expect(voiceFreqRange({ ...m.schedule.voices[0]!, type: 'binaural' })).toEqual({ minHz: 198, maxHz: 202 })
  })
})

// The point of SAM-D8 in one check: what the model says after a commit is what the engine says of the file.
// A difference of one depth is a full rebuild on reload, and the journal is lost with it (JF7.6).
describe.if(HAS_EXE)('the model after a gesture = the dump of the saved file', () => {
  test('paste of binaural rows, a first point, an out-of-range depth, a new voice, a new project', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sam-d8-'))
    try {
      const dumped = (aXml: string): GnauralScheduleData => {
        const file = join(dir, 'x.gnaural')
        writeFileSync(file, aXml)
        const { stdout } = Bun.spawnSync([gnauralExePath, '--dump-schedule', file], { cwd: gnauralCwd })
        const text = stdout.toString()
        return JSON.parse(text.slice(text.indexOf('{'))) as GnauralScheduleData
      }
      const NEW = { durationSec: 60, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, voiceTypeIndex: SAM_TYPE_INDEX }
      const template = buildNonameTemplateXml(NEW)
      expect(template).toContain('mindwave_sam_depth="90"')
      const opened = new GTrackModel(dumped(template))
      expect(opened.currentSignature).toBe(nonameTemplateSignature(NEW))

      const plain = { baseFreq: 210, beatFreqHalf: 3, volL: 0.4, volR: 0.4 }
      const points = (m: GTrackModel): readonly GTrackPoint[] => m.schedule.voices[0]!.points
      const gestures: Record<string, (m: GTrackModel) => void> = {
        'paste of binaural rows': (m) => m.replaceVoicePoints(0, pasteAt(points(m), 1, [{ dtSec: 0, ...plain }, { dtSec: 5, ...plain }], 'in-place')!),
        'a first point': (m) => m.replaceVoicePoints(0, addPointAfter([], null, { durationSec: 60, ...plain })!.points),
        'a depth out of range': (m) => m.setPointFields(0, 0, { samDepth: 999 }),
        'a fine depth': (m) => m.setPointFields(0, 1, { samDepth: 33.33333 }),
        'a new voice': (m) => { m.addVoice(buildVoiceCreateSpec(createVoiceCreateState(NEW))) },
      }
      for (const [name, act] of Object.entries(gestures)) {
        const m = new GTrackModel(dumped(template))
        m.edit(() => act(m), 'gesture')
        expect(m.historySteps.length).toBeGreaterThan(0)
        const back = new GTrackModel(dumped(patchGnauralXml(template, m.schedule)))
        expect(`${name}: ${back.currentSignature}`).toBe(`${name}: ${m.currentSignature}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('lint', () => {
  test('a depth out of 0..180 is named, one within the bounds is not', () => {
    const details = (aDepths: Depths): string[] => lintSchedule(modelOf(aDepths).schedule)
      .filter((d) => d.rule === 'extreme-value').map((d) => String(d.messageParams?.details))
    expect(details([0, 180])).toEqual([])
    expect(details([undefined, undefined])).toEqual([])
    expect(details([30, 200])).toHaveLength(1)
    expect(details([30, 200])[0]).toContain('samDepth')
  })

  test('the fixes keep the depth: the fade point interpolates it, a collapsed cluster takes the last one', () => {
    const fade = modelOf([30, 90])
    expect(applyEndClickFix(fade, 0)).toBe(true)
    expect(live(fade)).toEqual([30, 89.4, 90])

    const cluster = modelOf([30, 90, 150, 60, 20])
    cluster.edit(() => {
      cluster.setPointFields(0, 2, { timeSec: 10 })
      cluster.setPointFields(0, 3, { timeSec: 10 })
    }, 'point-edit')
    expect(applyZeroRunFix(cluster, 0, 1)).toBe(true)
    expect(live(cluster)).toEqual([30, 60, 20])
  })
})

describe('the file', () => {
  const FILE = [
    '<?xml version="1.0"?>', '<schedule>', '  <title>t</title>', '  <voice>', '    <id>0</id>', '    <type>7</type>',
    '    <description>v0</description>', '    <voice_mono>0</voice_mono>', '    <entries>',
    '      <entry duration="10" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5"/>',
    '    </entries>', '  </voice>', '</schedule>', '',
  ].join('\n')

  test('an entry holds the depth of its own point; a point without one writes no attribute', () => {
    const m = modelOf([30, 90.5, undefined]) // loaded, not committed: SAM-D8 has not run yet
    const written = [...patchGnauralXml(FILE, m.schedule).matchAll(/<entry [^>]*>/g)].map((x) => x[0])
    expect(written).toEqual([
      '<entry duration="10" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5" mindwave_sam_depth="30"/>',
      '<entry duration="10" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5" mindwave_sam_depth="90.5"/>',
      '<entry duration="0" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5"/>',
    ])
  })

  // SAM-D7. Both strings were printed by the code BEFORE the field existed (GnauralCore b2d0328).
  test('a schedule without depths keeps its signature and its entries byte for byte', () => {
    const m = modelOf([undefined, undefined], true)
    expect(scheduleContentSignature(editableToSchedule(m.schedule), [])).toBe(m.currentSignature)
    expect(m.currentSignature).toBe(GOLDEN_SIGNATURE)
    expect(serializeVoiceEntries(m.schedule.voices[0]!, '  ')).toBe(GOLDEN_ENTRIES)
    expect(noKey(m.schedule.voices[0]!.points)).toBe(true)
    expect(JSON.stringify(editableToSchedule(m.schedule))).not.toContain('samDepth')
  })

  test('two points differing only in the depth are not equal', () => {
    const p: GTrackPoint = { id: 'a', timeSec: 0, baseFreq: 1, beatFreqHalf: 1, volL: 1, volR: 1 }
    expect(pointFieldsEqual(p, { ...p, id: 'b' })).toBe(true)
    expect(pointFieldsEqual(p, { ...p, samDepth: 0 })).toBe(false)
    expect(pointFieldsEqual({ ...p, samDepth: 30 }, { ...p, samDepth: 31 })).toBe(false)
  })
})

const GOLDEN_SIGNATURE = '{"title":"t","author":"","description":"","totalTimeSec":10,"loopCount":1,"overallVolL":1,"overallVolR":1,"stereoSwap":false,"voices":[{"id":0,"type":"sam","typeIndex":7,"description":"v0","mono":false,"color":null,"audioFilePath":"","points":[{"timeSec":0,"baseFreq":200,"beatFreqHalf":2,"volL":0.5,"volR":0.5},{"timeSec":10,"baseFreq":200,"beatFreqHalf":2,"volL":0.5,"volR":0.5}],"preparse":false}]}'
const GOLDEN_ENTRIES = '  <entry duration="10" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5"/>'
