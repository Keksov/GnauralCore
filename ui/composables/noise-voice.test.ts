// noise-voice NV2.2: the three curves of «Шум» (movement, its speed, width) and the three properties of its voice (colour,
// what moves, the ears) survive EVERY operation that creates, copies, compares or stores points and voices. A field lost
// on the way is not an error but a silent loss, so each operation is named here. No value below is a default: one
// restored from a constant instead of being carried would not match.
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { curvePointAt } from './free-hand-point'
import { applyEndClickFix, applyZeroRunFix } from './gtrack-lint'
import {
  GTrackModel,
  createGTrackHistory,
  describeStepChanges,
  describeStepVoiceOwnChanges,
  editableToSchedule,
  scheduleContentSignature,
  type GTrackPoint,
  type GTrackSchedule,
} from './gtrack-model'
import { patchGnauralXml } from './gtrack-xml'
import { VOICE_OWN_PROPS, defaultVoiceOwnValues, voiceOwnChangeLine, voiceOwnValues, type VoiceOwnKey } from './noise-voice'
import { addPointAfter, copyPoints, deletePoints, insertAfter, pasteAt } from './point-table-ops'
import { planBranchMerge, resolveBranchMerge } from './undo-branch-merge'
import { VOICE_POINT_PARAMS, defaultPointValues, pointValues, type VoicePointValues } from './voice-point-params'
import { NOISE_TYPE_INDEX } from './voice-types'

const P = (noiseFlow: number, noiseFlowRate: number, noiseWidth: number): VoicePointValues => ({ noiseFlow, noiseFlowRate, noiseWidth })
const A = P(10, 2, 20)
const B = P(40, 12, 60)
const C = P(70, 25, 90)
const D = P(55, 6, 35)
const DEFAULTS = P(0, 7.5, 100)
const OWN = { noiseColor: 'brown', noiseFlowKind: 'loudness', noiseFlowEars: 'separate' } as const
const COMMON = { baseFreq: 0, beatFreqHalf: 0, volL: 0.5, volR: 0.5 }

/** Points 10 s apart; the last one is an entry of its own only with the wrap off. */
function entriesOf(aPoints: readonly VoicePointValues[], aCyclic: boolean): GnauralScheduleEntry[] {
  const one = (aFrom: number, aTo: number, aDuration: number): GnauralScheduleEntry => ({
    startSec: aFrom * 10, endSec: aFrom * 10 + aDuration, durationSec: aDuration,
    baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0,
    volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
    noiseFlowStart: aPoints[aFrom]!.noiseFlow, noiseFlowEnd: aPoints[aTo]!.noiseFlow,
    noiseFlowRateStart: aPoints[aFrom]!.noiseFlowRate, noiseFlowRateEnd: aPoints[aTo]!.noiseFlowRate,
    noiseWidthStart: aPoints[aFrom]!.noiseWidth, noiseWidthEnd: aPoints[aTo]!.noiseWidth,
  } as GnauralScheduleEntry)
  if (aPoints.length === 1) return [one(0, 0, 0)]
  const list = aPoints.slice(0, -1).map((_, i) => one(i, i + 1, 10))
  if (!aCyclic) list.push(one(aPoints.length - 1, aPoints.length - 1, 0))
  return list
}

function dataOf(aPoints: readonly VoicePointValues[], aCyclic = false, aOwn: object = OWN): GnauralScheduleData {
  const entries = entriesOf(aPoints, aCyclic)
  return {
    title: 't', author: '', description: '', totalTimeSec: 10 * (aPoints.length - 1), loopCount: 1, overallVolL: 1, overallVolR: 1,
    stereoSwap: false, ...(aCyclic ? {} : { cyclic: false }), voiceCount: 1,
    voices: [{
      id: 0, type: 'noise', typeIndex: NOISE_TYPE_INDEX, description: 'v0', hidden: false, muted: false, mono: false, color: null,
      audioFilePath: '', totalDurationSec: 10 * (aPoints.length - 1), entryCount: entries.length, entries, ...aOwn,
    }],
  } as unknown as GnauralScheduleData
}

const modelOf = (aPoints: readonly VoicePointValues[], aCyclic = false, aOwn: object = OWN): GTrackModel =>
  new GTrackModel(dataOf(aPoints, aCyclic, aOwn), [], createGTrackHistory())
const pointsOf = (aModel: GTrackModel, aVoice = 0): readonly GTrackPoint[] => aModel.schedule.voices[aVoice]!.points
const values = (aPoints: readonly object[]): VoicePointValues[] => aPoints.map((p) => pointValues(p))
const live = (aModel: GTrackModel, aVoice = 0): VoicePointValues[] => values(pointsOf(aModel, aVoice))
const own = (aModel: GTrackModel, aVoice = 0): object => voiceOwnValues(aModel.schedule.voices[aVoice]!)
const json = <T>(aValue: T): T => JSON.parse(JSON.stringify(aValue)) as T

describe('the table of properties', () => {
  test('three rows: unique keys and tags, the default is one of the values', () => {
    expect(VOICE_OWN_PROPS.map(({ key, tag, values: list, defaultValue }) => [key, tag, list.join('|'), defaultValue])).toEqual([
      ['noiseColor', 'mindwave_noise_color', 'white|pink|brown', 'pink'],
      ['noiseFlowKind', 'mindwave_noise_flow_kind', 'loudness|brightness|both', 'both'],
      ['noiseFlowEars', 'mindwave_noise_flow_ears', 'common|separate', 'common'],
    ])
    expect(defaultPointValues(NOISE_TYPE_INDEX)).toEqual(DEFAULTS)
    expect(VOICE_POINT_PARAMS.filter((p) => p.typeIndex === NOISE_TYPE_INDEX).map((p) => [p.attribute, p.min, p.max])).toEqual([
      ['mindwave_noise_flow', 0, 100], ['mindwave_noise_flow_rate', 1, 30], ['mindwave_noise_width', 0, 100],
    ])
  })

  test('every name shown to a person exists in both languages', () => {
    const keys = [
      ...VOICE_OWN_PROPS.flatMap((p) => [p.labelKey, ...p.values.map((v) => `${p.labelKey}_${v}`)]),
      ...VOICE_POINT_PARAMS.flatMap((p) => [p.labelKey, p.nameKey, p.journalKey]),
      'audio.undoKind_voice-own',
    ].map((key) => key.replace('audio.', ''))
    for (const messages of [ru.audio, en.audio] as unknown as Record<string, string>[]) {
      expect(keys.filter((key) => (messages[key] ?? '') === '')).toEqual([])
    }
  })
})

describe('dump ↔ points ↔ segments', () => {
  test.each([[true, [A, B, A]], [false, [A, B, C]], [true, [A]], [false, [A]]] as const)(
    'wrap %p: a full circle keeps the curves and the properties',
    (aCyclic, aPoints) => {
      const m = modelOf(aPoints, aCyclic)
      expect(live(m)).toEqual([...aPoints])
      const back = editableToSchedule(m.schedule).voices[0]!
      expect(back.entries).toEqual(entriesOf(aPoints, aCyclic))
      expect(voiceOwnValues(back)).toEqual(OWN)
    },
  )

  test('a journal snapshot: curves, properties and the signature come back', () => {
    for (const cyclic of [true, false]) {
      const m = modelOf([A, B, A], cyclic)
      const back = new GTrackModel(json(editableToSchedule(m.schedule, true)), [], createGTrackHistory())
      expect(back.schedule.voices).toEqual(m.schedule.voices)
      expect(back.currentSignature).toBe(m.currentSignature)
    }
  })

  test('the signature sees each curve and each property', () => {
    const base = scheduleContentSignature(dataOf([A, B, C]), [])
    const others = [
      ...(['noiseFlow', 'noiseFlowRate', 'noiseWidth'] as const).map((key) => dataOf([A, { ...B, [key]: 15 }, C])),
      ...[{ noiseColor: 'white' }, { noiseFlowKind: 'brightness' }, { noiseFlowEars: 'common' }].map((o) => dataOf([A, B, C], false, { ...OWN, ...o })),
    ].map((data) => scheduleContentSignature(data, []))
    expect(new Set([base, ...others]).size).toBe(7)
  })
})

describe('operations on points', () => {
  test('insert between two, append with and without values, remove', () => {
    const m = modelOf([A, B, C])
    m.edit(() => { m.insertPoint(0, 5) }, 'point-insert')
    expect(live(m)).toEqual([A, P(25, 7, 40), B, C])
    m.edit(() => { m.appendPoint(0, 30, { ...COMMON, ...D }) }, 'point-insert')
    m.edit(() => { m.appendPoint(0, 40, COMMON) }, 'point-insert')
    expect(live(m)).toEqual([A, P(25, 7, 40), B, C, D, DEFAULTS])
    m.edit(() => m.removePoint(0, 1), 'point-remove')
    m.edit(() => m.removePoint(0, 0), 'point-remove')
    expect(live(m)).toEqual([B, C, D, DEFAULTS])
  })

  test('the wrap mirrors the first point onto the last', () => {
    const m = modelOf([A, B, A], true)
    m.edit(() => m.setPointFields(0, 0, { ...D }), 'point-edit')
    expect(live(m)).toEqual([D, B, D])
  })

  test('a commit rounds to 0.001 and keeps the bounds', () => {
    const m = modelOf([A, B, C])
    m.edit(() => m.setPointFields(0, 0, P(33.33333, 4.44444, 55.55555)), 'point-edit')
    m.edit(() => m.setPointFields(0, 1, P(-5, 0.2, -1)), 'point-edit')
    m.edit(() => m.setPointFields(0, 2, P(500, 500, 500)), 'point-edit')
    expect(live(m)).toEqual([P(33.333, 4.444, 55.556), P(0, 1, 0), P(100, 30, 100)])
  })

  test('undo and redo, through JSON as well', () => {
    const m = modelOf([A, B, C])
    m.edit(() => m.setPointFields(0, 1, { ...D }), 'point-edit')
    expect(describeStepChanges(m.historySteps[0]!)[0]!.fields).toEqual([
      { field: 'noiseFlow', before: 40, after: 55 }, { field: 'noiseFlowRate', before: 12, after: 6 }, { field: 'noiseWidth', before: 60, after: 35 },
    ])
    const reopened = new GTrackModel(json(editableToSchedule(m.schedule, true)), [], createGTrackHistory())
    expect(reopened.adoptUndoJournal(json(m.exportUndoJournal()))).toBe(true)
    for (const model of [m, reopened]) {
      expect(model.undo()).toBeTruthy()
      expect(live(model)).toEqual([A, B, C])
      expect(model.redo()).toBeTruthy()
      expect(live(model)).toEqual([A, D, C])
    }
  })

  test('a free-hand point and the rows of the table', () => {
    const points = pointsOf(modelOf([A, B, C]))
    const defaults = { durationSec: 10, ...COMMON }
    expect(pointValues(curvePointAt(points, 5)!)).toEqual(P(25, 7, 40))
    expect(values(insertAfter(points, 0)!)).toEqual([A, P(25, 7, 40), B, C])
    expect(values(pasteAt(points, 1, copyPoints(points, [2]), 'in-place')!)).toEqual([A, B, C, C])
    expect(values(addPointAfter(points, 2, defaults)!.points)).toEqual([A, B, C, C])
    expect(values(deletePoints(points, [1], 'in-place')!)).toEqual([A, C])
  })

  test('a branch merge takes their curves and leaves ours', () => {
    const base = modelOf([A, B, C]).schedule
    const ours = json(base) as GTrackSchedule
    ours.voices[0]!.points[0]!.volL = 0.25
    for (const key of ['noiseFlow', 'noiseFlowRate', 'noiseWidth'] as const) {
      const theirs = json(base) as GTrackSchedule
      Object.assign(theirs.voices[0]!.points[1]!, { [key]: 15 })
      const plan = planBranchMerge(base, ours, theirs)
      expect(plan.conflicts).toEqual([])
      const merged = resolveBranchMerge(ours, plan)[0]!.points
      expect(values(merged)).toEqual([A, { ...B, [key]: 15 }, C])
      expect(merged[0]!.volL).toBe(0.25)
    }
  })

  test('the fixes of the linter keep the curves', () => {
    const fade = modelOf([A, B])
    expect(applyEndClickFix(fade, 0)).toBe(true)
    expect(live(fade)).toEqual([A, P(39.7, 11.9, 59.6), B])
    const cluster = modelOf([A, B, C, D, A])
    cluster.edit(() => {
      cluster.setPointFields(0, 2, { timeSec: 10 })
      cluster.setPointFields(0, 3, { timeSec: 10 })
    }, 'point-edit')
    expect(applyZeroRunFix(cluster, 0, 1)).toBe(true)
    expect(live(cluster)).toEqual([A, D, A])
  })
})

describe('properties of the voice', () => {
  const CHANGES: readonly [VoiceOwnKey, string, string, string][] = [
    ['noiseColor', 'white', 'Цвет шума: коричневый → белый', 'Noise colour: brown → white'],
    ['noiseFlowKind', 'both', 'Что движется: громкость → громкость и яркость', 'What moves: loudness → loudness and brightness'],
    ['noiseFlowEars', 'common', 'Движение в ушах: своё в каждом → общее', 'Movement in the ears: separate → common'],
  ]
  const translator = (aLocale: string): ((aKey: string) => string) => {
    const { t } = createI18n({ locale: aLocale, legacy: false, messages: { en, ru } as Record<string, any> }).global as unknown as { t: (aKey: string) => string }
    return t
  }

  test.each(CHANGES)('%s: one step, «before → after» in both languages, undo and redo — in a reopened journal too', (aKey, aValue, aRu, aEn) => {
    const m = modelOf([A, B, C])
    m.edit(() => m.setVoiceOwnValues(0, { [aKey]: aValue }), 'voice-own')
    const after = { ...OWN, [aKey]: aValue }
    expect(own(m)).toEqual(after)
    expect(m.historySteps).toHaveLength(1)
    const changes = describeStepVoiceOwnChanges(m.historySteps[0]!)
    expect(changes.map((c) => voiceOwnChangeLine(c, translator('ru')))).toEqual([aRu])
    expect(changes.map((c) => voiceOwnChangeLine(c, translator('en')))).toEqual([aEn])
    const reopened = new GTrackModel(json(editableToSchedule(m.schedule, true)), [], createGTrackHistory())
    expect(reopened.adoptUndoJournal(json(m.exportUndoJournal()))).toBe(true)
    for (const model of [m, reopened]) {
      expect(model.undo()).toBeTruthy()
      expect(own(model)).toEqual(OWN)
      expect(live(model)).toEqual([A, B, C])
      expect(model.redo()).toBeTruthy()
      expect(own(model)).toEqual(after)
    }
    m.edit(() => m.setVoiceOwnValues(0, { [aKey]: aValue }), 'voice-own') // the same value: no step
    expect(m.historySteps).toHaveLength(1)
  })

  test('duplicate, remove and bring back', () => {
    const m = modelOf([A, B, C])
    m.edit(() => { m.duplicateVoice(0) }, 'voice-duplicate')
    expect([own(m, 1), live(m, 1)]).toEqual([OWN, [A, B, C]])
    m.edit(() => m.removeVoice(0), 'voice-remove')
    expect(m.undo()).toBeTruthy()
    expect([own(m), live(m)]).toEqual([OWN, [A, B, C]])
  })

  test('a voice without them gets the defaults at a commit, one of another type loses them, an unknown value is refused', () => {
    const bare = modelOf([A, B], false, {})
    expect(own(bare)).toEqual({})
    bare.edit(() => bare.setPointFields(0, 0, { volL: 0.1 }), 'point-edit')
    expect(own(bare)).toEqual(defaultVoiceOwnValues(NOISE_TYPE_INDEX))

    const data = dataOf([A, B])
    const tone = new GTrackModel({ ...data, voices: [{ ...data.voices[0]!, type: 'binaural', typeIndex: 0 }] }, [], createGTrackHistory())
    tone.edit(() => tone.setPointFields(0, 0, { volL: 0.1 }), 'point-edit')
    expect(own(tone)).toEqual({})
    expect(VOICE_OWN_PROPS.some(({ key }) => key in tone.schedule.voices[0]!)).toBe(false)

    const m = modelOf([A, B])
    expect(() => m.edit(() => m.setVoiceOwnValues(0, { noiseColor: 'purple' }), 'voice-own')).toThrow('unknown noiseColor purple')
  })
})

describe('the file', () => {
  const fileOf = (aTags: readonly string[], aEol = '\n'): string => [
    '<?xml version="1.0"?>', '<schedule>', '  <title>t</title>', '  <mindwave_cyclic>0</mindwave_cyclic>', '  <voice>', '    <id>0</id>', '    <type>8</type>',
    '    <description>v0</description>', '    <voice_mono>0</voice_mono>', ...aTags.map((tag) => `    ${tag}`), '    <entries>',
    '      <entry duration="10" basefreq="0" beatfreq="0" volume_left="0.5" volume_right="0.5"/>',
    '    </entries>', '  </voice>', '</schedule>', '',
  ].join(aEol)
  const TAGS = VOICE_OWN_PROPS.map(({ key, tag }) => `<${tag}>${OWN[key as keyof typeof OWN]}</${tag}>`)
  const tagsIn = (aXml: string): string[] => [...aXml.matchAll(/<(mindwave_noise_\w+)>[^<]*<\/\1>/g)].map((m) => m[0])

  test('each point writes its three attributes, a schedule written twice is the same bytes', () => {
    const m = modelOf([A, B, C])
    const once = patchGnauralXml(fileOf(TAGS), m.schedule)
    const attributes = (['mindwave_noise_flow', 'mindwave_noise_flow_rate', 'mindwave_noise_width'] as const)
      .map((name) => [...once.matchAll(new RegExp(` ${name}="([^"]+)"`, 'g'))].map((x) => Number(x[1])))
    expect(attributes).toEqual([[10, 40, 70], [2, 12, 25], [20, 60, 90]])
    expect(tagsIn(once)).toEqual(TAGS)
    expect(patchGnauralXml(once, m.schedule)).toBe(once)
  })

  test.each(['\n', '\r\n'])('a tag is replaced, an absent one is added on its own line (eol %j)', (aEol) => {
    const m = modelOf([A, B, C])
    const replaced = patchGnauralXml(fileOf(['<mindwave_noise_color>white</mindwave_noise_color>', '<mindwave_noise_flow_kind/>', '<mindwave_noise_flow_ears>?</mindwave_noise_flow_ears>'], aEol), m.schedule)
    expect(tagsIn(replaced)).toEqual(TAGS)
    const added = patchGnauralXml(fileOf([], aEol), m.schedule)
    expect(added).toBe(patchGnauralXml(fileOf(TAGS, aEol), m.schedule))
    expect(patchGnauralXml(added, m.schedule)).toBe(added)
  })

  test('what the engine already reads stays as it is: an absent, an empty and an unknown tag are the default', () => {
    const m = modelOf([A, B, C], false, defaultVoiceOwnValues(NOISE_TYPE_INDEX))
    expect(tagsIn(patchGnauralXml(fileOf([]), m.schedule))).toEqual([])
    const odd = ['<mindwave_noise_color/>', '<mindwave_noise_flow_kind>loud</mindwave_noise_flow_kind>', '<mindwave_noise_flow_ears> common </mindwave_noise_flow_ears>']
    for (const tag of odd) expect(patchGnauralXml(fileOf(odd), m.schedule)).toContain(`    ${tag}\n`)
  })

  test('a voice the editor adds is written with all three; one of another type — with no tag and no attribute', () => {
    const m = modelOf([A, B, C])
    const points = pointsOf(m).map((p) => ({ ...p }))
    m.edit(() => {
      m.addVoice({ type: 'noise', typeIndex: NOISE_TYPE_INDEX, description: 'n', mono: false, color: null, audioFilePath: '', points, ...OWN, noiseColor: 'white' })
      m.addVoice({ type: 'binaural', typeIndex: 0, description: 'b', mono: false, color: null, audioFilePath: '', points, ...OWN })
    }, 'voice-add')
    const blocks = patchGnauralXml(fileOf(TAGS), m.schedule).split('<voice>').slice(1)
    expect(blocks).toHaveLength(3)
    expect(tagsIn(blocks[1]!)).toEqual(['<mindwave_noise_color>white</mindwave_noise_color>', ...TAGS.slice(1)])
    expect(blocks[1]!.match(/mindwave_noise_flow_rate="/g)).toHaveLength(3)
    expect(blocks[2]).not.toContain('mindwave_noise')
  })
})
