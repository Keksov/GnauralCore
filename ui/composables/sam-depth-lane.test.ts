// sam-voice SAM4.2 — ЗАМОК РЕЖИМА ПОЛОСЫ «ГЛУБИНА» (SAM-D13) И ОТСУТСТВИЯ ПОЛОСЫ БИТА У SAM (SAM-D16).
//
// Режим предлагается только полосе с голосом SAM (или где уже включён); на нём рисуются одни голоса SAM; значение
// точки и правка обратимы, границы 0 и 180; группа и стрелки двигают глубину; раскладка без режима читается как
// прежде; полоса бита у SAM не предлагается, не расширяет ось и не рисуется, у бинаурального — как была.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import {
  GTRACK_MODES, gtrackAxis, modeHasNothingToPlot, offeredModes, ownModesOf, pointValue, unitToValue, valuePatchForMode, valueToUnit,
  voiceHasBeatBand, voicePlottedInMode,
} from './gtrack-render'
import { buildLaneFormSnapshot, type LanePanelLaneInput, type LanePanelVoiceInput } from './lane-panel-model'
import { laneModeBands } from './lane-view-bands'
import { mapStoredLane, useGtrackLanes, type StoredLane } from './use-gtrack-lanes'
import { PCM_TYPE_INDEX, SAM_TYPE_INDEX, VOICE_TYPES } from './voice-types'

const SAM = 7
const BIN = 3
const type = (typeIndex: number): { typeIndex: number } => ({ typeIndex })
const point = (samDepth?: number): GTrackPoint => ({
  id: 'p', timeSec: 0, baseFreq: 200, beatFreqHalf: 5, volL: 0.5, volR: 0.5, ...(samDepth === undefined ? {} : { samDepth }),
})

describe('где режим есть', () => {
  test('предлагается полосе с SAM и там, где уже включён', () => {
    expect(offeredModes({ pcm: false, own: ownModesOf([type(SAM_TYPE_INDEX)]) })).toEqual(['base', 'beat', 'depth', 'volume', 'balance'])
    expect(offeredModes({ pcm: false, own: [] })).not.toContain('depth')
    expect(offeredModes({ pcm: false, own: [] }, ['depth'])).toContain('depth')
  })

  test('рисуются на нём одни голоса SAM; на прочих режимах SAM рисуется как тональный', () => {
    expect(VOICE_TYPES.filter((v) => voicePlottedInMode(type(v.index), 'depth')).map((v) => v.name)).toEqual(['sam'])
    expect(GTRACK_MODES.filter((m) => voicePlottedInMode(type(SAM_TYPE_INDEX), m))).toEqual(['base', 'beat', 'depth', 'volume', 'balance'])
    expect(modeHasNothingToPlot([type(0), type(PCM_TYPE_INDEX)], 'depth')).toBe(true)
    expect(modeHasNothingToPlot([type(0), type(SAM_TYPE_INDEX)], 'depth')).toBe(false)
  })

  test('раскладка, сохранённая до режима, читается без него; с ним — туда и обратно', () => {
    const stored = (modes: StoredLane['modes']): StoredLane => ({ id: 1, voiceIds: [0], mode: modes![0]!, modes, hidden: false })
    const valid = new Set([0])
    expect(mapStoredLane(stored(['base', 'beat']), valid).modes).toEqual(['base', 'beat'])
    expect(mapStoredLane(stored(['base', 'depth']), valid).modes).toEqual(['base', 'depth'])
  })
})

describe('ось и значение', () => {
  const axis = gtrackAxis([], 'depth')

  test('ось — 0..180°, какие бы глубины ни были', () => {
    expect([axis.min, axis.max, axis.scale]).toEqual([0, 180, 'linear'])
    expect([axis.topLabel, axis.midLabel, axis.botLabel]).toEqual(['180°', '90°', '0°'])
  })

  test('значение → место → значение → правка возвращает ту же глубину; за край — край', () => {
    for (const depth of [0, 12.5, 90, 180]) {
      const back = unitToValue(valueToUnit(pointValue(point(depth), 'depth'), axis), axis)
      expect(valuePatchForMode(point(depth), 'depth', back, false).samDepth).toBeCloseTo(depth, 6)
    }
    expect(valuePatchForMode(point(90), 'depth', 400, false)).toEqual({ samDepth: 180 })
    expect(valuePatchForMode(point(90), 'depth', -5, true)).toEqual({ samDepth: 0 })
  })

  test('точка без глубины (не SAM) от правки в этом режиме не меняется', () => {
    expect(valuePatchForMode(point(), 'depth', 40, false)).toEqual({})
  })
})

describe('полосы бита у SAM нет (SAM-D16)', () => {
  const voiceOf = (typeIndex: number): GTrackVoice => ({ typeIndex, points: [point(typeIndex === SAM_TYPE_INDEX ? 90 : undefined)] } as unknown as GTrackVoice)

  test('ось «Базы» под неё не расширяется; у бинаурального — расширяется, как прежде', () => {
    const span = (typeIndex: number, band: boolean): readonly [number, number] => {
      const a = gtrackAxis([voiceOf(typeIndex)], 'base', false, band)
      return [a.min, a.max]
    }
    expect(span(SAM_TYPE_INDEX, true)).toEqual(span(SAM_TYPE_INDEX, false))
    expect(span(0, true)).not.toEqual(span(0, false))
    expect(VOICE_TYPES.filter((v) => !voiceHasBeatBand(type(v.index))).map((v) => v.name)).toEqual(['sam', 'noise'])
  })

  const lane = { id: 1, voiceIds: [SAM], modes: ['base'], beatBand: true, balanceBand: true, clipBand: false, clipBandAvailable: false, soloMode: 'off' } as unknown as LanePanelLaneInput
  const voiceIn = (id: number, typeIndex: number): LanePanelVoiceInput => ({ id, typeIndex, type: VOICE_TYPES[typeIndex]!.name, label: `V${id}` } as unknown as LanePanelVoiceInput)
  const formOf = (voices: LanePanelVoiceInput[]) => buildLaneFormSnapshot({ ...lane, voiceIds: voices.map((v) => v.id) } as LanePanelLaneInput, voices, true, null)

  test('форма полосы: одни SAM — тумблера бита нет, «Глубина» есть; SAM рядом с бинауральным — есть оба', () => {
    const sam = formOf([voiceIn(SAM, SAM_TYPE_INDEX)])
    const both = formOf([voiceIn(SAM, SAM_TYPE_INDEX), voiceIn(BIN, 0)])
    const bin = formOf([voiceIn(BIN, 0)])
    expect([sam, both, bin].map((f) => [f.ownModes, f.beatBandAvailable])).toEqual([[['depth'], false], [['depth'], true], [[], true]])
    expect(laneModeBands('base', sam)).toEqual([])
    expect(laneModeBands('base', both)).toEqual([{ band: 'beat', on: true }])
  })

  test('график спрашивает правило и там, где рисует полосу, и там, где ловит её край', () => {
    // Канву юнитом не нарисовать; живьём — scenario-sam-voice.ts. Здесь — что оба места вообще спрашивают.
    const source = readFileSync(resolve(import.meta.dir, '../components/GTrackView.vue'), 'utf8')
    expect(source.match(/voiceHasBeatBand\(voice\)/gu)).toHaveLength(2)
  })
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

describe('жесты на кривой глубины', () => {
  const entry = (startSec: number, depth?: readonly [number, number]): GnauralScheduleEntry => ({
    startSec, endSec: startSec + 10, durationSec: 10,
    baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
    volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
    ...(depth === undefined ? {} : { samDepthStart: depth[0], samDepthEnd: depth[1] }),
  })
  const voice = (id: number, typeIndex: number, entries: GnauralScheduleEntry[]): unknown => ({
    id, type: VOICE_TYPES[typeIndex]!.name, typeIndex, description: `v${id}`, hidden: false, muted: false, mono: false,
    color: null, audioFilePath: '', totalDurationSec: 30, entryCount: entries.length, entries,
  })
  const harness = async () => {
    setActivePinia(createPinia())
    const schedule = ref<GnauralScheduleData | null>(null)
    const scope = effectScope(true)
    const g = scope.run(() => useGtrackLanes(schedule, ref<string | null>(null)))!
    schedule.value = {
      title: 'T', author: 'A', description: 'D', totalTimeSec: 30, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 3,
      voices: [
        voice(SAM, SAM_TYPE_INDEX, [entry(0, [30, 60]), entry(10, [60, 170]), entry(20, [170, 30])]),
        voice(BIN, 0, [entry(0), entry(10), entry(20)]),
        voice(9, SAM_TYPE_INDEX, []),
      ],
    } as unknown as GnauralScheduleData
    await nextTick()
    const points = (id = SAM): readonly GTrackPoint[] => g.voices.value.find((v) => v.id === id)!.points
    return { g, points, depths: (id = SAM) => points(id).map((p) => p.samDepth), stop: () => scope.stop() }
  }

  test('тяга вершины: меняется только глубина, один шаг журнала, отмена возвращает', async () => {
    const { g, depths, points, stop } = await harness()
    const at = { voiceId: SAM, pointIndex: 1 }
    expect(g.beginPointDrag(at)).toBe(true)
    g.dragPoint(at, 10, 100, 'depth')
    g.dragPoint(at, 10, 250, 'depth')
    g.endPointDrag()
    expect(depths()).toEqual([30, 180, 170, 30])
    expect([points()[1]!.baseFreq, points()[1]!.beatFreqHalf, points()[1]!.volL]).toEqual([200, 5, 0.5])
    expect(g.undoSteps.value).toHaveLength(1)
    g.undoEdit()
    expect(depths()).toEqual([30, 60, 170, 30])
    stop()
  })

  test('группа со стрелок: на одну величину, каждая точка — в своих границах; бинауральная глубины не получает', async () => {
    const { g, depths, stop } = await harness()
    g.toggleMultiSelect(BIN, 1)
    g.toggleMultiSelect(SAM, 2)
    g.toggleMultiSelect(SAM, 1)
    const t = g.nudgeTargets()!
    expect(t.group).toBe(true)
    const from = pointValue(g.getPoint(t.anchor)!, 'depth')
    expect(g.nudgeSelection(t.anchor, true, g.getPoint(t.anchor)!.timeSec, from + 20, 'depth')).toBe(true)
    g.settleLiveEdit()
    expect(depths()).toEqual([30, 80, 180, 30])
    expect(depths(BIN)).toEqual([undefined, undefined, undefined, undefined])
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('первая точка пустого голоса SAM, поставленная на кривой глубины, берёт глубину из места щелчка', async () => {
    const { g, depths, stop } = await harness()
    expect(g.addFreeHandPoint(g.lanes.value[0]!.id, 9, 5, 45, 'depth')).toBe('added')
    expect(depths(9)[0]).toBe(45)
    expect(depths(9).every((d) => d !== undefined)).toBe(true)
    stop()
  })
})
