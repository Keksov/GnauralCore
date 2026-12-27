// noise-voice NV4.1 — ЗАМОК: «ШУМ» ПРАВЯТ КАК ПРОЧИЕ ГОЛОСА, НО ПО ЕГО ПОЛЯМ.
//
// Движение, скорость и ширина есть только у точек «Шума» и держатся в границах на каждом пути (поле, стрелки, правка
// столбца); базы и биения у него нет; цвет, вид движения и уши — свойства голоса, правка — один шаг журнала; «Моно»
// не включается (NV-D18). Разметку держит живая проба, здесь — всё, что под ней.
//
// Слой дорожек — свой экземпляр в своём effectScope, как в sam-editing.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { clampFieldValue, ctrlStepValue, stepFieldValue } from './gtrack-render'
import { GTrackModel, createGTrackHistory } from './gtrack-model'
import { VOICE_OWN_PROPS, voiceOwnValues } from './noise-voice'
import { formBufIsPristine, tableValuesToPointPatch } from './point-inspector-model'
import { useGtrackLanes } from './use-gtrack-lanes'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  buildVoiceDuplicateSpec,
  createVoiceCreateState,
  createVoiceDuplicateState,
  voiceCreateOwn,
  voiceCreateSnapshots,
} from './voice-create-model'
import { VOICE_POINT_PARAMS, pointHasFrequency, pointValues, voicePointParam, waveSeconds } from './voice-point-params'
import { NOISE_TYPE_INDEX, SAM_TYPE_INDEX, VOICE_TYPES, monoRefusalKey, voiceTypeTakesMono } from './voice-types'

const NOISE = 5
const BIN = 3
const OWN = { noiseColor: 'brown', noiseFlowKind: 'loudness', noiseFlowEars: 'separate' } as const
type Three = readonly [flow: number, rate: number, width: number]
const VALUES: readonly Three[] = [[10, 2, 20], [40, 12, 60], [70, 25, 90]]
const fields = ([noiseFlow, noiseFlowRate, noiseWidth]: Three) => ({ noiseFlow, noiseFlowRate, noiseWidth })

const entry = (startSec: number, endSec: number, from?: Three, to?: Three): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: from === undefined ? 200 : 0, baseFreqEnd: from === undefined ? 200 : 0,
  beatFreqHalfStart: from === undefined ? 5 : 0, beatFreqHalfEnd: from === undefined ? 5 : 0,
  volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
  ...(from === undefined || to === undefined ? {} : {
    noiseFlowStart: from[0], noiseFlowEnd: to[0], noiseFlowRateStart: from[1], noiseFlowRateEnd: to[1], noiseWidthStart: from[2], noiseWidthEnd: to[2],
  }),
})
const voice = (id: number, typeIndex: number, entries: GnauralScheduleEntry[], more: object = {}): unknown => ({
  id, type: VOICE_TYPES[typeIndex]!.name, typeIndex, description: `v${id}`,
  hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
  totalDurationSec: 20, entryCount: entries.length, entries, ...more,
})
const schedule = (): GnauralScheduleData => ({
  title: 'T', author: 'A', description: 'D', totalTimeSec: 20, loopCount: 1, cyclic: false,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 2,
  voices: [
    voice(NOISE, NOISE_TYPE_INDEX, [entry(0, 10, VALUES[0], VALUES[1]), entry(10, 20, VALUES[1], VALUES[2]), entry(20, 20, VALUES[2], VALUES[2])], { ...OWN, mono: true }),
    voice(BIN, 0, [entry(0, 10), entry(10, 20), entry(20, 20)]),
  ],
} as unknown as GnauralScheduleData)

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
beforeAll(() => {
  console.info = () => { /* синглтоны говорливы */ }
  console.warn = () => { /* без сервера транспорты деградируют — не предмет замка */ }
  globalThis.fetch = (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const harness = async () => {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const scope = effectScope(true)
  const g = scope.run(() => useGtrackLanes(scheduleRef, ref<string | null>(null)))!
  scheduleRef.value = schedule()
  await nextTick()
  const values = (aVoiceId = NOISE): object[] => g.voices.value.find((v) => v.id === aVoiceId)!.points.map((p) => pointValues(p))
  return { g, values, stop: () => scope.stop() }
}

describe('числа в полях', () => {
  test('движение и ширина держатся в 0–100, скорость — в 1–30; стрелка и Alt со стрелкой — свои шаги', () => {
    for (const key of ['noiseFlow', 'noiseWidth']) {
      expect([clampFieldValue(key, 500), clampFieldValue(key, -3), clampFieldValue(key, 33.3333)]).toEqual([100, 0, 33.333])
      expect([stepFieldValue(50, key, 1, false), stepFieldValue(50, key, -1, true), ctrlStepValue(95, key, 1), ctrlStepValue(4, key, -1)]).toEqual([51, 40, 100, 0])
    }
    expect([clampFieldValue('noiseFlowRate', 500), clampFieldValue('noiseFlowRate', 0)]).toEqual([30, 1])
    expect([stepFieldValue(7.5, 'noiseFlowRate', 1, false), stepFieldValue(7.5, 'noiseFlowRate', 1, true), ctrlStepValue(28, 'noiseFlowRate', 1), ctrlStepValue(3, 'noiseFlowRate', -1)])
      .toEqual([8, 12.5, 30, 1])
  })

  test('форма: правка любого из трёх полей — правка', () => {
    const form = { timeSec: 1, baseFreq: 0, beatFreq: 0, volL: 1, volR: 1, ...fields(VALUES[1]!) }
    expect(formBufIsPristine({ ...form }, form)).toBe(true)
    for (const key of ['noiseFlow', 'noiseFlowRate', 'noiseWidth'] as const) expect(formBufIsPristine({ ...form, [key]: form[key] + 1 }, form)).toBe(false)
  })

  test('подсказка скорости: длина волны в секундах; у прочих полей и у недобранного числа её нет', () => {
    const rate = voicePointParam('noiseFlowRate')!
    expect([7.5, 1, 30, 0, 500, 7].map((v) => waveSeconds(rate, v))).toEqual([8, 60, 2, 60, 2, 8.6])
    expect(['', '-', undefined, Number.NaN].map((v) => waveSeconds(rate, v))).toEqual([null, null, null, null])
    expect(VOICE_POINT_PARAMS.filter((param) => waveSeconds(param, 10) !== null).map((param) => param.key)).toEqual(['noiseFlowRate'])
    for (const text of [ru.audio.noiseFlowRateHint, ru.audio.noiseWaveSec, en.audio.noiseFlowRateHint, en.audio.noiseWaveSec]) expect(text).toContain('{sec}')
  })

  test('базы и биения нет только у точки «Шума»: по этому признаку их прячут форма, таблица, подсказка и журнал', () => {
    expect(pointHasFrequency(fields(VALUES[0]!))).toBe(false)
    expect([pointHasFrequency({}), pointHasFrequency({ samDepth: 90 })]).toEqual([true, true])
  })
})

describe('правка в живой модели', () => {
  const patch = (aThree: Three) => tableValuesToPointPatch({ baseFreq: 0, beatFreq: 0, volL: 0.5, volR: 0.5, ...fields(aThree) })

  test('поле панели: ввод виден сразу, уход — один шаг, отмена возвращает', async () => {
    const { g, values, stop } = await harness()
    const at = { voiceId: NOISE, pointIndex: 1 }
    g.applyPointEdit(at, { timeSec: 10, ...patch([5, 12, 60]) }, true)
    g.applyPointEdit(at, { timeSec: 10, ...patch([55, 6, 35]) }, true)
    expect(values()[1]).toEqual(fields([55, 6, 35]))
    expect(g.canUndo.value).toBe(false)
    g.applyPointEdit(at, { timeSec: 10, ...patch([55, 6, 35]) })
    expect(g.undoSteps.value).toHaveLength(1)
    g.undoEdit()
    expect(values()).toEqual(VALUES.map(fields))
    stop()
  })

  test('групповая правка: выбранным строкам — числа в границах одним шагом; бинауральный сосед полей не получает', async () => {
    const { g, values, stop } = await harness()
    g.setMultiplePointValues([
      ...[1, 2].map((pointIndex) => ({ ref: { voiceId: NOISE, pointIndex }, patch: patch([500, 0, -7]) })),
      { ref: { voiceId: BIN, pointIndex: 1 }, patch: { ...patch([1, 2, 3]), baseFreq: 210 } },
    ])
    expect(values()).toEqual([fields(VALUES[0]!), fields([100, 1, 0]), fields([100, 1, 0])])
    expect(values(BIN)).toEqual([{}, {}, {}])
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })
})

describe('диалог создания', () => {
  const NEW = { durationSec: 60, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, voiceTypeIndex: NOISE_TYPE_INDEX }
  const DEFAULTS = { noiseColor: 'pink', noiseFlowKind: 'both', noiseFlowEars: 'common' }

  test('три свойства есть, только пока выбран «Шум»; выбранное возвращается вместе с типом и уходит в голос', () => {
    const state = createVoiceCreateState(NEW)
    expect(voiceCreateOwn(state)).toEqual(DEFAULTS)
    state.own = { ...state.own, noiseColor: 'brown' }
    expect(voiceOwnValues(buildVoiceCreateSpec(state))).toEqual({ ...DEFAULTS, noiseColor: 'brown' })
    for (const { index } of VOICE_TYPES.filter((v) => v.index !== NOISE_TYPE_INDEX)) {
      state.typeIndex = index
      expect(voiceCreateOwn(state)).toEqual({})
      expect(VOICE_OWN_PROPS.some(({ key }) => key in buildVoiceCreateSpec(state))).toBe(false)
    }
    state.typeIndex = NOISE_TYPE_INDEX
    expect(voiceCreateOwn(state).noiseColor).toBe('brown')
  })

  test('поля точки — только у «Шума»; набранное возвращается вместе с типом', () => {
    const state = createVoiceCreateState(NEW)
    const shown = (): object[] => voiceCreateSnapshots(state).map((s) => pointValues(s.form ?? {}))
    expect(shown()).toEqual([fields([0, 7.5, 100]), fields([0, 7.5, 100])])
    applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: 0, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, ...fields([45, 3, 30]) } })
    expect(shown()[0]).toEqual(fields([45, 3, 30]))
    state.typeIndex = 0
    expect(shown()).toEqual([{}, {}])
    expect(voiceCreateSnapshots(state)[0]!.form).toMatchObject({ baseFreq: 200, beatFreq: 4 })
    state.typeIndex = NOISE_TYPE_INDEX
    expect(shown()[0]).toEqual(fields([45, 3, 30]))
  })

  test('«Моно» не уходит в голос ни при создании, ни при дублировании, и отказ говорит почему', () => {
    const state = createVoiceCreateState(NEW)
    state.mono = true
    expect(buildVoiceCreateSpec(state).mono).toBe(false)
    const twin = createVoiceDuplicateState({ id: 1, typeIndex: NOISE_TYPE_INDEX, description: 'x', mono: true, color: null, ...OWN }, (n) => n)
    expect(buildVoiceDuplicateSpec(twin).overrides.mono).toBe(false)
    for (const { index } of VOICE_TYPES) expect(voiceTypeTakesMono(index)).toBe(monoRefusalKey(index) === null)
    expect([monoRefusalKey(NOISE_TYPE_INDEX), monoRefusalKey(SAM_TYPE_INDEX), monoRefusalKey(0)]).toEqual(['audio.noiseMonoHint', 'audio.samMonoHint', null])
    expect([ru.audio.noiseMonoHint, en.audio.noiseMonoHint].every((text) => text.length > 0)).toBe(true)
  })

  test('дублирование: копия сохраняет три свойства и кривые, изменённое в диалоге меняется только у копии — одним шагом', () => {
    const m = new GTrackModel(schedule(), [], createGTrackHistory())
    const source = m.schedule.voices[0]!
    const state = createVoiceDuplicateState(source, (n) => n)
    expect(voiceCreateOwn(state)).toEqual(OWN)
    state.own = { ...state.own, noiseColor: 'white' }
    for (const [overrides, expected] of [[{}, OWN], [buildVoiceDuplicateSpec(state).overrides, { ...OWN, noiseColor: 'white' }]] as const) {
      let id = -1
      m.edit(() => { id = m.duplicateVoice(NOISE, overrides) }, 'voice-add')
      const copy = m.schedule.voices.find((v) => v.id === id)!
      expect(voiceOwnValues(copy)).toEqual(expected)
      expect(copy.points.map((p) => pointValues(p))).toEqual(VALUES.map(fields))
    }
    expect(m.historySteps).toHaveLength(2)
    expect(voiceOwnValues(m.schedule.voices.find((v) => v.id === NOISE)!)).toEqual(OWN)
  })
})

test('у каждого свойства и каждого его значения есть подпись и подсказка на обоих языках', () => {
  for (const words of [ru.audio, en.audio] as unknown as Record<string, string>[]) {
    for (const { labelKey, values } of VOICE_OWN_PROPS) {
      for (const key of [labelKey, `${labelKey}Hint`, ...values.map((value) => `${labelKey}_${value}`)]) expect(words[key.replace('audio.', '')]?.length ?? 0).toBeGreaterThan(0)
    }
  }
})
