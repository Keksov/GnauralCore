// noise-voice NV-D13 — THE LOCK: a field of one voice type is a ROW of the table, not a pass over the files.
//
// A trial row is put into the table for the length of one test, and its field has to live through everything a point
// lives through — dump, model, operations, journal, file, form, lane — with no other code knowing its name. What a
// real row (the depth of SAM) does in each of those places is held by sam-depth.test.ts and its neighbours.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type { GnauralScheduleData } from '../protocol'
import { editHintWindows } from './edit-hint-windows'
import { curvePointAt } from './free-hand-point'
import { lintSchedule } from './gtrack-lint'
import {
  GTrackModel,
  createGTrackHistory,
  describeStepChangeCount,
  describeStepChanges,
  describeUniformFieldChanges,
  scheduleContentSignature,
  type GTrackPoint,
} from './gtrack-model'
import { clampFieldValue, gtrackAxis, pointValue, stepFieldValue, valuePatchForMode, voicePlottedInMode, type GTrackMode } from './gtrack-render'
import { serializeVoiceEntries } from './gtrack-xml'
import { formBufIsPristine, rowModelSig, tableValuesToPointPatch } from './point-inspector-model'
import { addPointAfter, copyPoints, insertAfter, pasteAt } from './point-table-ops'
import {
  VOICE_POINT_PARAMS,
  defaultPointValues,
  pointValues,
  settlePointValues,
  voicePointParam,
  withPointValues,
  type VoicePointParam,
} from './voice-point-params'
import { NOISE_TYPE_INDEX, SAM_TYPE_INDEX, VOICE_TYPES } from './voice-types'

const RAIN = 6
const TRIAL = {
  key: 'trial', startKey: 'trialStart', endKey: 'trialEnd', attribute: 'mindwave_trial', typeIndex: RAIN,
  min: 1, max: 30, defaultValue: 8, fineStep: 0.5, bigStep: 5, unit: '/min', mode: 'trial', axisLabels: ['30', '15', '1'],
  labelKey: 'l', nameKey: 'n', journalKey: 'j',
} as unknown as VoicePointParam
const MODE = 'trial' as GTrackMode

const table = VOICE_POINT_PARAMS as VoicePointParam[]
beforeEach(() => { table.push(TRIAL) })
afterEach(() => { table.splice(table.indexOf(TRIAL), 1) }) // the table is shared by every test file of the run

const trial = (aPoint: object | null | undefined): number | undefined => (aPoint as { trial?: number } | null | undefined)?.trial
const withTrial = (aValue: number): object => ({ trial: aValue })

/** One voice, points 10 s apart, the wrap off: the last point is an entry of its own. */
function dataOf(aValues: readonly number[], aTypeIndex = RAIN): GnauralScheduleData {
  const entries = aValues.map((value, i) => {
    const duration = i === aValues.length - 1 ? 0 : 10
    return {
      startSec: i * 10, endSec: i * 10 + duration, durationSec: duration,
      baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0,
      volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
      trialStart: value, trialEnd: aValues[i + 1] ?? value,
    }
  })
  return {
    title: 't', author: '', description: '', totalTimeSec: 10 * (aValues.length - 1), loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, cyclic: false, voiceCount: 1,
    voices: [{
      id: 0, type: VOICE_TYPES[aTypeIndex]!.name, typeIndex: aTypeIndex, description: 'v', hidden: false, muted: false, mono: false,
      color: null, audioFilePath: '', totalDurationSec: 10 * (aValues.length - 1), entryCount: entries.length, entries,
    }],
  } as unknown as GnauralScheduleData
}
const modelOf = (aValues: readonly number[], aTypeIndex?: number): GTrackModel =>
  new GTrackModel(dataOf(aValues, aTypeIndex), [], createGTrackHistory())
const points = (aModel: GTrackModel): readonly GTrackPoint[] => aModel.schedule.voices[0]!.points
const live = (aModel: GTrackModel): (number | undefined)[] => points(aModel).map(trial)

describe('a trial row lives through everything with no other code knowing it', () => {
  test('dump → points → dump, and the signature sees the value', () => {
    const m = modelOf([3, 12, 25])
    expect(live(m)).toEqual([3, 12, 25])
    expect(m.toSchedule().voices[0]!.entries).toEqual(dataOf([3, 12, 25]).voices[0]!.entries)
    expect(scheduleContentSignature(dataOf([3, 12, 25]), [])).not.toBe(scheduleContentSignature(dataOf([3, 12, 26]), []))
  })

  test('operations: insert, set, append without a value, rounding, bounds', () => {
    const m = modelOf([3, 12, 25])
    m.edit(() => { m.insertPoint(0, 5) }, 'point-insert')
    expect(live(m)).toEqual([3, 7.5, 12, 25])
    m.edit(() => { m.setPointFields(0, 1, { ...withTrial(4.123456) }) }, 'point-edit')
    expect(live(m)).toEqual([3, 4.123, 12, 25])
    m.edit(() => { m.setPointFields(0, 1, { ...withTrial(500) }) }, 'point-edit')
    expect(live(m)).toEqual([3, 30, 12, 25])
    m.edit(() => { m.appendPoint(0, 40, { baseFreq: 0, beatFreqHalf: 0, volL: 1, volR: 1 }) }, 'point-insert')
    expect(live(m)).toEqual([3, 30, 12, 25, 8])
    expect(() => m.edit(() => { m.setPointFields(0, 1, { ...withTrial(Number.NaN) }) })).toThrow('non-finite value for trial')
  })

  test('journal: the step names the field, a snapshot carries it, undo and redo bring it back', () => {
    const m = modelOf([3, 12, 25])
    const before = m.toSchedule()
    m.edit(() => { for (const i of [0, 1]) m.setPointFields(0, i, { ...withTrial(20) }) }, 'point-edit')
    const step = m.historySteps[0]!
    expect(describeStepChangeCount(step)).toBe(2)
    expect(describeStepChanges(step).map((c) => c.fields)).toEqual([
      [{ field: 'trial', before: 3, after: 20 }], [{ field: 'trial', before: 12, after: 20 }],
    ] as never)
    expect(describeUniformFieldChanges(step)).toEqual([{ field: 'trial', before: null, after: 20 }] as never)
    expect(editHintWindows(before, m.toSchedule())).toEqual([{ startSec: 0, endSec: 20 }])
    const back = new GTrackModel(JSON.parse(JSON.stringify(m.toScheduleWithIds())) as GnauralScheduleData, [], createGTrackHistory())
    expect(points(back)).toEqual([...points(m)])
    m.undo()
    expect(live(m)).toEqual([3, 12, 25])
    m.redo()
    expect(live(m)).toEqual([20, 20, 25])
  })

  test('file: the attribute is written at every entry of the voice', () => {
    const xml = serializeVoiceEntries(modelOf([3, 12, 25]).schedule.voices[0]!, '', false)
    expect([...xml.matchAll(/ mindwave_trial="([^"]+)"/g)].map((m) => Number(m[1]))).toEqual([3, 12, 25])
  })

  test('table operations, the curve under the cursor, the form', () => {
    const pts = points(modelOf([4, 12, 25]))
    expect(copyPoints(pts, [0, 1]).map(trial)).toEqual([4, 12])
    expect(pasteAt(pts, 2, copyPoints(pts, [0]), 'in-place')!.map(trial)).toEqual([4, 12, 25, 4])
    expect(insertAfter(pts, 0)!.map(trial)).toEqual([4, 8, 12, 25])
    const defaults = { durationSec: 5, baseFreq: 0, beatFreqHalf: 0, volL: 1, volR: 1 }
    expect(addPointAfter(pts, 2, defaults)!.points.map(trial)).toEqual([4, 12, 25, 25])
    expect(trial(curvePointAt(pts, 5))).toBe(8)
    const row = { voiceId: 0, pointIndex: 0, timeSec: 0, baseFreq: 0, beatFreq: 0, volL: 1, volR: 1 }
    expect(trial(tableValuesToPointPatch({ ...row, ...withTrial(0.2) }))).toBe(1)
    expect(rowModelSig({ ...row, ...withTrial(4) })).not.toBe(rowModelSig({ ...row, ...withTrial(5) }))
    expect(formBufIsPristine({ ...row, ...withTrial(4) }, { ...row, ...withTrial(5) })).toBe(false)
  })

  test('lane and number field: value, drag, axis, steps, the voices drawn', () => {
    const m = modelOf([4, 12])
    const point = points(m)[0]!
    expect(pointValue(point, MODE)).toBe(4)
    expect(valuePatchForMode(point, MODE, 99, false)).toEqual(withTrial(30))
    expect(valuePatchForMode(withPointValues(point, {}), MODE, 99, false)).toEqual({})
    expect(gtrackAxis(m.schedule.voices, MODE)).toEqual({ min: 1, max: 30, scale: 'linear', topLabel: '30', midLabel: '15', botLabel: '1' })
    expect([stepFieldValue(4, 'trial', 1, false), stepFieldValue(4, 'trial', 1, true), clampFieldValue('trial', 0)]).toEqual([4.5, 9, 1])
    expect([RAIN, SAM_TYPE_INDEX, 0].map((typeIndex) => voicePlottedInMode({ typeIndex }, MODE))).toEqual([true, false, false])
  })

  test('the linter names a value the engine would clamp', () => {
    const texts = lintSchedule(modelOf([4, 99]).schedule).map((d) => d.message)
    expect(texts.some((text) => text.includes('trial=99') && text.includes('out of [1,30]'))).toBe(true)
  })
})

describe('the fields belong to the type of the voice', () => {
  test('a commit gives a point every field of its type and takes the others away, key and all', () => {
    const own = settlePointValues({ samDepth: 40 } as object, RAIN)
    expect(own).toEqual(withTrial(8))
    expect('samDepth' in own).toBe(false)
    expect(settlePointValues({ ...withTrial(4) }, SAM_TYPE_INDEX)).toEqual({ samDepth: 90 } as never)
    const same = { ...withTrial(4) }
    expect(settlePointValues(same, RAIN)).toBe(same)
    const m = modelOf([4, 12], 0) // a binaural voice whose file says otherwise
    m.edit(() => { m.setPointFields(0, 0, { volL: 0.1 }) }, 'point-edit')
    expect(points(m).every((p) => !('trial' in p))).toBe(true)
  })

  test('defaults of a new point; no key for a type without fields', () => {
    expect(defaultPointValues(RAIN)).toEqual(withTrial(8))
    expect(defaultPointValues(SAM_TYPE_INDEX)).toEqual({ samDepth: 90 })
    expect(Object.keys(defaultPointValues(0))).toEqual([])
    expect(Object.keys(pointValues({ samDepth: undefined }))).toEqual([])
  })
})

test('every row is sound: unique names, a real voice type, the default within the bounds', () => {
  for (const name of ['key', 'startKey', 'endKey', 'attribute', 'mode'] as const) {
    expect(new Set(VOICE_POINT_PARAMS.map((param) => param[name])).size).toBe(VOICE_POINT_PARAMS.length)
  }
  for (const param of VOICE_POINT_PARAMS) {
    expect(voicePointParam(param.key)).toBe(param)
    // «Шум» enters the table of types together with the engine (noise-voice NV3.1)
    expect(param.typeIndex === NOISE_TYPE_INDEX || VOICE_TYPES.some((type) => type.index === param.typeIndex)).toBe(true)
    expect(param.min).toBeLessThan(param.max)
    expect(param.defaultValue).toBeGreaterThanOrEqual(param.min)
    expect(param.defaultValue).toBeLessThanOrEqual(param.max)
  }
})
