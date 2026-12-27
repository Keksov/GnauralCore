// noise-voice NV4.2 — ЗАМОК РЕЖИМОВ ПОЛОСЫ «ДВИЖЕНИЕ», «СКОРОСТЬ ДВИЖЕНИЯ» И «ШИРИНА» (NV-D19).
//
// Режимы предлагаются только полосе с «Шумом» (или где уже включены); на них рисуется один «Шум», а на частотных его нет;
// значение точки и правка обратимы в границах движка; группа и стрелки двигают кривую; полоса нового «Шума» открывается с
// движением, шириной и громкостью.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import {
  GTRACK_MODES, gtrackAxis, modeHasNothingToPlot, offeredModes, ownModesOf, pointValue, unitToValue, valuePatchForMode, valueToUnit,
  voiceHasBeatBand, voicePlottedInMode, type GTrackMode,
} from './gtrack-render'
import { applyLaneAudioView } from './lane-audio-view'
import { buildLaneFormSnapshot, type LanePanelLaneInput, type LanePanelVoiceInput } from './lane-panel-model'
import { laneModeBands } from './lane-view-bands'
import { allModesForVoice, defaultModeForVoices, mapStoredLane, useGtrackLanes, type StoredLane } from './use-gtrack-lanes'
import { newVoiceLaneFor } from './voice-actions'
import type { VoicePointMode } from './voice-point-params'
import { NOISE_TYPE_INDEX, PCM_TYPE_INDEX, SAM_TYPE_INDEX, VOICE_TYPES } from './voice-types'

const NOISE = 7
const BIN = 3
const CURVES: readonly VoicePointMode[] = ['flow', 'flowRate', 'width']
const type = (typeIndex: number): { typeIndex: number } => ({ typeIndex })
const point = (aOwn: Partial<GTrackPoint> = {}): GTrackPoint => ({ id: 'p', timeSec: 0, baseFreq: 0, beatFreqHalf: 0, volL: 0.5, volR: 0.5, ...aOwn })
const noisePoint = (noiseFlow: number, noiseFlowRate: number, noiseWidth: number): GTrackPoint => point({ noiseFlow, noiseFlowRate, noiseWidth })

describe('где режимы есть', () => {
  test('у голосов полосы спрашивают их собственные режимы, в порядке таблицы и без повторов', () => {
    expect(ownModesOf([type(NOISE_TYPE_INDEX), type(NOISE_TYPE_INDEX), type(0)])).toEqual(['flow', 'flowRate', 'width'])
    expect(ownModesOf([type(NOISE_TYPE_INDEX), type(SAM_TYPE_INDEX)])).toEqual(['depth', 'flow', 'flowRate', 'width'])
    expect(VOICE_TYPES.filter((v) => ownModesOf([type(v.index)]).length > 0).map((v) => v.name)).toEqual(['sam', 'noise'])
  })

  test('предлагаются полосе с «Шумом» и там, где уже включены', () => {
    expect(offeredModes({ pcm: false, own: CURVES })).toEqual(['base', 'beat', 'flow', 'flowRate', 'width', 'volume', 'balance'])
    expect(offeredModes({ pcm: false, own: [] })).toEqual(['base', 'beat', 'volume', 'balance'])
    expect(offeredModes({ pcm: false, own: [] }, ['width'])).toEqual(['base', 'beat', 'width', 'volume', 'balance'])
  })

  test('рисуется на них один «Шум» — и ни на одном частотном; порядок полос — порядок режимов', () => {
    for (const mode of CURVES) {
      expect(VOICE_TYPES.filter((v) => voicePlottedInMode(type(v.index), mode)).map((v) => v.name)).toEqual(['noise'])
      expect(modeHasNothingToPlot([type(0), type(SAM_TYPE_INDEX), type(PCM_TYPE_INDEX)], mode)).toBe(true)
    }
    expect(allModesForVoice(type(NOISE_TYPE_INDEX))).toEqual(['flow', 'flowRate', 'width', 'volume', 'balance'])
    expect(modeHasNothingToPlot([type(NOISE_TYPE_INDEX)], 'base')).toBe(true)
    expect(modeHasNothingToPlot([type(NOISE_TYPE_INDEX), type(0)], 'base')).toBe(false)
  })

  test('частоты нет — нет ни полосы бита, ни доли в оси «Базы»', () => {
    expect(voiceHasBeatBand(type(NOISE_TYPE_INDEX))).toBe(false)
    const bin = { typeIndex: 0, points: [{ ...point(), baseFreq: 200, beatFreqHalf: 5 }] } as unknown as GTrackVoice
    const noise = { typeIndex: NOISE_TYPE_INDEX, points: [noisePoint(0, 7.5, 100)] } as unknown as GTrackVoice
    expect(gtrackAxis([bin, noise], 'base')).toEqual(gtrackAxis([bin], 'base'))
  })

  test('форма полосы: режимы — у «Шума» и у смешанной; бит — только где есть у кого', () => {
    const voiceIn = (id: number, typeIndex: number): LanePanelVoiceInput => ({ id, typeIndex, type: VOICE_TYPES[typeIndex]!.name, label: `V${id}` } as unknown as LanePanelVoiceInput)
    const formOf = (voices: LanePanelVoiceInput[]) => buildLaneFormSnapshot({
      id: 1, voiceIds: voices.map((v) => v.id), modes: ['base'], beatBand: true, balanceBand: true, clipBand: false, clipBandAvailable: false, soloMode: 'off',
    } as unknown as LanePanelLaneInput, voices, true, null)
    const forms = [formOf([voiceIn(NOISE, NOISE_TYPE_INDEX)]), formOf([voiceIn(NOISE, NOISE_TYPE_INDEX), voiceIn(BIN, 0)]), formOf([voiceIn(BIN, 0)])]
    expect(forms.map((f) => [f.ownModes, f.beatBandAvailable])).toEqual([[[...CURVES], false], [[...CURVES], true], [[], true]])
    expect(CURVES.map((m) => laneModeBands(m, forms[0]!))).toEqual([[], [], []])
  })
})

describe('раскладки', () => {
  test('сохранённая до этих режимов читается без них; с ними — туда и обратно', () => {
    const stored = (modes: GTrackMode[]): StoredLane => ({ id: 1, voiceIds: [0], mode: modes[0]!, modes, hidden: false })
    for (const modes of [['base', 'beat'], ['flow', 'flowRate', 'width', 'volume']] as GTrackMode[][]) {
      expect(mapStoredLane(stored(modes), new Set([0])).modes).toEqual(modes)
    }
  })

  test('полоса нового «Шума» — движение, ширина и громкость, соло выключено, порядок канонический', () => {
    const lane = newVoiceLaneFor({ typeIndex: NOISE_TYPE_INDEX })
    expect(lane).toEqual({ modes: ['flow', 'width', 'volume'], soloMode: 'off' })
    expect(GTRACK_MODES.filter((m) => lane.modes.includes(m))).toEqual([...lane.modes])
  })

  test('полоса «Шума», о которой ничего не сохранено, открывается в «Громкости», а не в пустой «Базе»', () => {
    expect(defaultModeForVoices([{ typeIndex: NOISE_TYPE_INDEX, points: [noisePoint(0, 7.5, 100)] } as unknown as GTrackVoice])).toBe('volume')
  })

  test('смена вида аудиополосы не теряет кривых, включённых, пока на ней был «Шум»', () => {
    const lane = { modes: ['base', 'flow', 'flowRate', 'width', 'volume'] as GTrackMode[] }
    expect(applyLaneAudioView(lane, { clipView: 'blocks', balance: false }).modes).toEqual(['base', 'flow', 'flowRate', 'width', 'clips'])
  })
})

describe('ось и значение', () => {
  const cases = [
    ['flow', 'noiseFlow', 0, 100, ['100%', '50%', '0%']],
    ['flowRate', 'noiseFlowRate', 1, 30, ['30', '15.5', '1']],
    ['width', 'noiseWidth', 0, 100, ['100%', '50%', '0%']],
  ] as const
  for (const [mode, key, min, max, labels] of cases) {
    test(`${mode}: ось ${min}…${max}; значение → место → значение; за край — край`, () => {
      const axis = gtrackAxis([], mode)
      expect([axis.min, axis.max, axis.scale]).toEqual([min, max, 'linear'])
      expect([axis.topLabel, axis.midLabel, axis.botLabel]).toEqual([...labels])
      for (const value of [min, min + 0.37 * (max - min), max]) {
        const at = point({ [key]: value })
        const back = unitToValue(valueToUnit(pointValue(at, mode), axis), axis)
        expect(valuePatchForMode(at, mode, back, false)[key]).toBeCloseTo(value, 6)
      }
      const at = noisePoint(50, 10, 50)
      expect(valuePatchForMode(at, mode, 500, false)).toEqual({ [key]: max })
      expect(valuePatchForMode(at, mode, -5, true)).toEqual({ [key]: min })
      expect(valuePatchForMode(point(), mode, 40, false)).toEqual({}) // точка другого голоса
    })
  }
})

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

describe('жесты на кривых', () => {
  type Triple = readonly [flow: number, rate: number, width: number]
  const entry = (startSec: number, from?: Triple, to?: Triple): GnauralScheduleEntry => ({
    startSec, endSec: startSec + 10, durationSec: 10,
    baseFreqStart: from ? 0 : 200, baseFreqEnd: from ? 0 : 200, beatFreqHalfStart: from ? 0 : 5, beatFreqHalfEnd: from ? 0 : 5,
    volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
    ...(from === undefined || to === undefined ? {} : {
      noiseFlowStart: from[0], noiseFlowEnd: to[0], noiseFlowRateStart: from[1], noiseFlowRateEnd: to[1], noiseWidthStart: from[2], noiseWidthEnd: to[2],
    }),
  })
  const voice = (id: number, typeIndex: number, entries: GnauralScheduleEntry[]): unknown => ({
    id, type: VOICE_TYPES[typeIndex]!.name, typeIndex, description: `v${id}`, hidden: false, muted: false, mono: false,
    color: null, audioFilePath: '', totalDurationSec: 30, entryCount: entries.length, entries,
  })
  const A: Triple = [10, 5, 90]
  const B: Triple = [40, 10, 60]
  const C: Triple = [95, 28, 5]
  const harness = async () => {
    setActivePinia(createPinia())
    const schedule = ref<GnauralScheduleData | null>(null)
    const scope = effectScope(true)
    const g = scope.run(() => useGtrackLanes(schedule, ref<string | null>(null)))!
    schedule.value = {
      title: 'T', author: 'A', description: 'D', totalTimeSec: 30, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 3,
      voices: [
        voice(NOISE, NOISE_TYPE_INDEX, [entry(0, A, B), entry(10, B, C), entry(20, C, A)]),
        voice(BIN, 0, [entry(0), entry(10), entry(20)]),
        voice(9, NOISE_TYPE_INDEX, []),
      ],
    } as unknown as GnauralScheduleData
    await nextTick()
    const points = (id = NOISE): readonly GTrackPoint[] => g.voices.value.find((v) => v.id === id)!.points
    const curves = (id = NOISE): string[] => points(id).map((p) => [p.noiseFlow, p.noiseFlowRate, p.noiseWidth].join('/'))
    return { g, points, curves, stop: () => scope.stop() }
  }
  const START = ['10/5/90', '40/10/60', '95/28/5', '10/5/90']

  test('тяга вершины меняет только свою кривую, в границах; один шаг журнала; отмена возвращает', async () => {
    const { g, curves, points, stop } = await harness()
    expect(curves()).toEqual(START)
    const at = { voiceId: NOISE, pointIndex: 1 }
    for (const [mode, value, want] of [['flow', 250, '100/10/60'], ['flowRate', 0, '40/1/60'], ['width', -40, '40/10/0']] as const) {
      expect(g.beginPointDrag(at)).toBe(true)
      g.dragPoint(at, 10, 55, mode)
      g.dragPoint(at, 10, value, mode)
      g.endPointDrag()
      expect(curves()).toEqual([START[0]!, want, START[2]!, START[3]!])
      expect([points()[1]!.baseFreq, points()[1]!.volL]).toEqual([0, 0.5])
      expect(g.undoSteps.value).toHaveLength(1)
      g.undoEdit()
      expect(curves()).toEqual(START)
    }
    stop()
  })

  test('группа со стрелок: на одну величину, каждая точка — в своих границах; бинауральный голос полей не получает', async () => {
    const { g, curves, points, stop } = await harness()
    g.toggleMultiSelect(BIN, 1)
    g.toggleMultiSelect(NOISE, 2)
    g.toggleMultiSelect(NOISE, 1)
    const t = g.nudgeTargets()!
    expect(t.group).toBe(true)
    for (const [mode, delta, wantB, wantC] of [['flow', 20, '60/10/60', '100/28/5'], ['flowRate', 5, '40/15/60', '95/30/5'], ['width', -30, '40/10/30', '95/28/0']] as const) {
      const from = pointValue(g.getPoint(t.anchor)!, mode)
      expect(g.nudgeSelection(t.anchor, true, g.getPoint(t.anchor)!.timeSec, from + delta, mode)).toBe(true)
      g.settleLiveEdit()
      expect(curves()).toEqual([START[0]!, wantB, wantC, START[3]!])
      expect(points(BIN).every((p) => p.noiseFlow === undefined && p.noiseFlowRate === undefined && p.noiseWidth === undefined)).toBe(true)
      g.undoEdit()
      expect(curves()).toEqual(START)
    }
    stop()
  })

  test('полоса, добавленная голосу кнопкой, открывается в «Громкости»; полоса копии показывает те же кривые, что полоса оригинала', async () => {
    const { g, stop } = await harness()
    const modesOf = (aVoiceId: number) => g.lanes.value.find((l) => l.voiceIds.includes(aVoiceId))!.modes
    const laneId = g.addLaneForVoice(NOISE) // GT-D13: сам «Шум» рядом с тональным голосом полосы не получает
    expect(modesOf(NOISE)).toEqual(['volume'])
    for (const mode of ['width', 'flowRate'] as const) g.toggleLaneMode(laneId, mode, true)
    expect(modesOf(NOISE)).toEqual(['flowRate', 'width', 'volume'])
    const copy = g.duplicateVoice(NOISE)
    expect(copy).not.toBeNull()
    expect(modesOf(copy!)).toEqual(['flowRate', 'width', 'volume'])
    stop()
  })

  test('первая точка пустого «Шума», поставленная на кривой, берёт её значение из места щелчка, прочие — по умолчанию', async () => {
    for (const [mode, value, want] of [['flow', 45, '45/7.5/100'], ['flowRate', 12, '0/12/100'], ['width', 30, '0/7.5/30']] as const) {
      const { g, curves, points, stop } = await harness()
      expect(g.addFreeHandPoint(g.lanes.value[0]!.id, 9, 5, value, mode)).toBe('added')
      expect(curves(9)[0]).toBe(want)
      expect(points(9).every((p) => p.baseFreq === 0 && p.beatFreqHalf === 0)).toBe(true)
      stop()
    }
  })
})
