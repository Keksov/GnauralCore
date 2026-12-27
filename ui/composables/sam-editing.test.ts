// sam-voice SAM4.1, SAM4.2 — ЗАМОК: ГЛУБИНУ ГОЛОСА SAM ПРАВЯТ КАК ПРОЧИЕ ВЕЛИЧИНЫ ТОЧКИ.
//
// Поле есть только у точек SAM; число держится в 0–180 на каждом пути (поле, стрелки, правка столбца,
// тяга); правка — один шаг журнала, отмена возвращает; «Моно» у SAM не включается (SAM-D9).
//
// Слой дорожек — свой экземпляр в своём effectScope, как в live-field-edit.test.ts: общий синглтон приходит
// в файл с моделью соседа.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { clampFieldValue, ctrlStepValue, stepFieldValue } from './gtrack-render'
import { formBufIsPristine, tableValuesToPointPatch } from './point-inspector-model'
import { SAM_DEPTH_DEFAULT } from './sam-depth'
import { useGtrackLanes } from './use-gtrack-lanes'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  buildVoiceDuplicateSpec,
  createVoiceCreateState,
  createVoiceDuplicateState,
  voiceCreateSnapshots,
} from './voice-create-model'
import { SAM_TYPE_INDEX, VOICE_TYPES, voiceTypeTakesMono } from './voice-types'

const SAM = 7
const BIN = 3 // id голосов; тип SAM — тоже 7, но это другое число

const entry = (startSec: number, endSec: number, depth?: readonly [number, number]): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: 200, baseFreqEnd: 200,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
  ...(depth === undefined ? {} : { samDepthStart: depth[0], samDepthEnd: depth[1] }),
})
const voice = (id: number, typeIndex: number, entries: GnauralScheduleEntry[], mono = false): unknown => ({
  id, type: VOICE_TYPES[typeIndex]!.name, typeIndex, description: `v${id}`,
  hidden: false, muted: false, mono, color: null, audioFilePath: '',
  totalDurationSec: 30, entryCount: entries.length, entries,
})
/** Голос SAM с глубинами 30, 60, 90 и бинауральный рядом. */
const schedule = (samMono = false): GnauralScheduleData => ({
  title: 'T', author: 'A', description: 'D', totalTimeSec: 30, loopCount: 1,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 2,
  voices: [
    voice(SAM, SAM_TYPE_INDEX, [entry(0, 10, [30, 60]), entry(10, 20, [60, 90]), entry(20, 30, [90, 30])], samMono),
    voice(BIN, 0, [entry(0, 10), entry(10, 20), entry(20, 30)]),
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
  const depths = (aVoiceId = SAM): (number | undefined)[] => g.voices.value.find((v) => v.id === aVoiceId)!.points.map((p) => p.samDepth)
  return { g, depths, stop: () => scope.stop() }
}

describe('число в поле глубины', () => {
  test('держится в 0–180, шаг — градус, с Alt — десять', () => {
    expect(clampFieldValue('samDepth', 500)).toBe(180)
    expect(clampFieldValue('samDepth', -3)).toBe(0)
    expect(clampFieldValue('samDepth', 33.3333)).toBe(33.333)
    expect(stepFieldValue(90, 'samDepth', 1, false)).toBe(91)
    expect(stepFieldValue(90, 'samDepth', -1, true)).toBe(80)
    expect(ctrlStepValue(175, 'samDepth', 1)).toBe(180)
    expect(ctrlStepValue(4, 'samDepth', -1)).toBe(0)
    // Шаги прочих полей не изменились.
    expect([ctrlStepValue(4, 'baseFreq', 1), stepFieldValue(4, 'baseFreq', 1, false), ctrlStepValue(0.5, 'volL', 1)]).toEqual([5, 4.1, 1])
  })

  test('форма: правка одной глубины — правка; у точки без глубины сравнивать нечего', () => {
    const form = { timeSec: 1, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }
    expect(formBufIsPristine({ ...form, samDepth: 90 }, { ...form, samDepth: 90 })).toBe(true)
    expect(formBufIsPristine({ ...form, samDepth: 91 }, { ...form, samDepth: 90 })).toBe(false)
    expect(formBufIsPristine({ ...form, samDepth: undefined }, form)).toBe(true)
  })
})

describe('правка глубины в живой модели', () => {
  const patch = (samDepth: number) => tableValuesToPointPatch({ baseFreq: 200, beatFreq: 10, volL: 0.5, volR: 0.5, samDepth })

  test('поле панели: ввод виден сразу, уход — один шаг «было → стало», отмена возвращает', async () => {
    const { g, depths, stop } = await harness()
    const at = { voiceId: SAM, pointIndex: 1 }
    g.applyPointEdit(at, { timeSec: 10, ...patch(1) }, true)
    g.applyPointEdit(at, { timeSec: 10, ...patch(120) }, true)
    expect(depths()[1]).toBe(120)
    expect(g.canUndo.value).toBe(false)
    g.applyPointEdit(at, { timeSec: 10, ...patch(120) })
    expect(g.undoSteps.value).toHaveLength(1)
    expect(depths()).toEqual([30, 120, 90, 30])
    g.undoEdit()
    expect(depths()).toEqual([30, 60, 90, 30])
    stop()
  })

  test('столбец таблицы: выбранным строкам — одно число одним шагом; бинауральный сосед глубины не получает', async () => {
    const { g, depths, stop } = await harness()
    g.setMultiplePointValues([1, 2].map((pointIndex) => ({ ref: { voiceId: SAM, pointIndex }, patch: patch(500) })))
    expect(depths()).toEqual([30, 180, 180, 30])
    expect(g.undoSteps.value).toHaveLength(1)
    g.setMultiplePointValues([{ ref: { voiceId: BIN, pointIndex: 1 }, patch: { ...patch(45), baseFreq: 210 } }])
    expect(depths(BIN)).toEqual([undefined, undefined, undefined, undefined])
    stop()
  })
})

describe('диалог создания: поле и «Моно» (SAM-D9)', () => {
  const NEW = { durationSec: 60, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, voiceTypeIndex: SAM_TYPE_INDEX }

  test('поле есть, только пока выбран SAM; набранное возвращается вместе с типом', () => {
    const state = createVoiceCreateState(NEW)
    const shown = (): (number | undefined)[] => voiceCreateSnapshots(state).map((s) => s.form?.samDepth)
    expect(shown()).toEqual([SAM_DEPTH_DEFAULT, SAM_DEPTH_DEFAULT])
    applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: 0, baseFreq: 200, beatFreq: 4, volL: 0.5, volR: 0.5, samDepth: 45 } })
    expect(shown()).toEqual([45, SAM_DEPTH_DEFAULT])
    state.typeIndex = 0
    expect(voiceCreateSnapshots(state).every((s) => s.form !== null && !('samDepth' in s.form))).toBe(true)
    state.typeIndex = SAM_TYPE_INDEX
    expect(shown()).toEqual([45, SAM_DEPTH_DEFAULT])
  })

  test('«Моно» не уходит в голос SAM ни при создании, ни при дублировании; у прочих типов — как выбрано', () => {
    expect(VOICE_TYPES.filter((v) => !voiceTypeTakesMono(v.index)).map((v) => v.name)).toEqual(['sam', 'noise'])
    const state = createVoiceCreateState(NEW)
    state.mono = true
    expect(buildVoiceCreateSpec(state).mono).toBe(false)
    expect(voiceCreateSnapshots(state).map((s) => s.mono)).toEqual([false, false])
    state.typeIndex = 0
    expect(buildVoiceCreateSpec(state).mono).toBe(true)

    const twin = (typeIndex: number): boolean | undefined => buildVoiceDuplicateSpec(createVoiceDuplicateState(
      { id: 1, typeIndex, description: 'x', mono: true, color: null }, (n) => n)).overrides.mono
    expect([twin(SAM_TYPE_INDEX), twin(0)]).toEqual([false, true])
  })
})
