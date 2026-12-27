// pcm-viz PCV2.7 (PCV-D15) — режим дорожки «Клипы» (клиповая дорожка): ось, значение и правка — «Громкости»,
// рисуются только PCM-голоса, блоки во всю высоту с миниатюрой, нормированной к пику клипа; режим предлагается
// только там, где есть PCM-голос; раскладки, сохранённые до него, читаются без изменений.
import { describe, expect, test } from 'bun:test'

import { CLIP_SUMMARY_PEAK_STRIDE } from '../protocol'
import { CANONICAL_LANE_GRAPHS, modeGraphId, resolveOrder } from './graph-order'
import type { GTrackPoint } from './gtrack-model'
import { GTRACK_MODES, gtrackAxis, isVolumeAxisMode, offeredModes, pointValue, valuePatchForMode, voicePlottedInMode } from './gtrack-render'
import { laneModeBands } from './lane-view-bands'
import { clipPeakAbs, pcmCapsuleHitAt, pcmCapsules, pcmHatchHitAt } from './pcm-clip-capsules'
import { pcmClipLaunches, type PcmClipPoint, type PcmClipShape } from './pcm-clip-events'
import { mapStoredLane, type StoredLane } from './use-gtrack-lanes'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const PCM = { typeIndex: PCM_TYPE_INDEX }
const BINAURAL = { typeIndex: voiceTypeIndexByName('binaural') }

describe('the mode list', () => {
  test('«Клипы» stands right before «Громкость» — a lane showing both stacks the clips above the curve', () => {
    expect([...GTRACK_MODES]).toEqual(['base', 'beat', 'depth', 'flow', 'flowRate', 'width', 'clips', 'volume', 'balance'])
  })
  test('offered only where there is a PCM voice, or where it is already on (to be switched off)', () => {
    expect(offeredModes({ pcm: false, own: [] })).toEqual(['base', 'beat', 'volume', 'balance'])
    expect(offeredModes({ pcm: true, own: [] })).toEqual(['base', 'beat', 'clips', 'volume', 'balance'])
    expect(offeredModes({ pcm: false, own: [] }, ['clips'])).toEqual(['base', 'beat', 'clips', 'volume', 'balance'])
  })
  test('the «Клипы» row carries the balance corridor; «Громкость» keeps balance and the capsules switch', () => {
    const state = { beatBand: false, balanceBand: true, clipBand: true, clipBandAvailable: true }
    expect(laneModeBands('clips', state)).toEqual([{ band: 'balance', on: true }])
    expect(laneModeBands('volume', state).map((b) => b.band)).toEqual(['balance', 'clips'])
  })
})

describe('value, drag and axis — those of the volume', () => {
  const p: GTrackPoint = { id: 'c1', timeSec: 0, baseFreq: 0, beatFreqHalf: 0, volL: 0.2, volR: 0.6 }
  test('a point\'s value is its volume', () => {
    expect(pointValue(p, 'clips')).toBe(pointValue(p, 'volume'))
  })
  test('a vertex drag patches exactly what a volume drag does (L/R ratio kept; mono)', () => {
    for (const mono of [false, true]) expect(valuePatchForMode(p, 'clips', 0.8, mono)).toEqual(valuePatchForMode(p, 'volume', 0.8, mono))
  })
  test('the axis is the 0..1 volume axis; isVolumeAxisMode names exactly the two', () => {
    expect(gtrackAxis([], 'clips')).toEqual(gtrackAxis([], 'volume'))
    expect(GTRACK_MODES.filter(isVolumeAxisMode)).toEqual(['clips', 'volume'])
  })
  test('only PCM voices are drawn on the clip lane', () => {
    expect(voicePlottedInMode(PCM, 'clips')).toBeTrue()
    expect(voicePlottedInMode(BINAURAL, 'clips')).toBeFalse()
  })
})

describe('layouts saved before the mode', () => {
  const VALID = new Set([0])
  const stored = (over: Partial<StoredLane>): StoredLane => ({ id: 1, voiceIds: [0], mode: 'volume', hidden: false, ...over })
  test('read unchanged — no «Клипы» appears in them', () => {
    expect(mapStoredLane(stored({ modes: ['volume'] }), VALID).modes).toEqual(['volume'])
    expect(mapStoredLane(stored({ modes: ['base', 'volume', 'balance'] }), VALID).modes).toEqual(['base', 'volume', 'balance'])
    expect(mapStoredLane(stored({ mode: 'volume' }), VALID).modes).toEqual(['volume'])
  })
  test('a lane with «Клипы» round-trips', () => {
    expect(mapStoredLane(stored({ modes: ['clips', 'volume'] }), VALID).modes).toEqual(['clips', 'volume'])
  })
  const shown = CANONICAL_LANE_GRAPHS.filter((g) => [modeGraphId('base'), modeGraphId('clips'), modeGraphId('volume'), 'wave'].includes(g))
  test('a lane never dragged: «Клипы» right above «Громкость»', () => {
    expect(resolveOrder(shown, undefined)).toEqual([modeGraphId('base'), modeGraphId('clips'), modeGraphId('volume'), 'wave'])
  })
  test('a graph order dragged before the mode keeps the drag; «Клипы» follows its canonical predecessor on screen', () => {
    const oldDragged = [modeGraphId('volume'), 'wave', modeGraphId('base')]
    expect(resolveOrder(shown, oldDragged)).toEqual([...oldDragged, modeGraphId('clips')])
  })
})

describe('clip blocks (pcmCapsules with block)', () => {
  const BUCKET_SEC = 0.05
  function shape(aSec: number, aMin: number, aMax: number): PcmClipShape {
    const n = Math.round(aSec / BUCKET_SEC)
    const peaks = new Float32Array(n * CLIP_SUMMARY_PEAK_STRIDE)
    for (let b = 0; b < n; b += 1) peaks.set([aMin, aMax, 0.1, aMin, aMax, 0.1], b * CLIP_SUMMARY_PEAK_STRIDE)
    return { durationSec: aSec, bucketSec: BUCKET_SEC, peaks }
  }
  const pt = (timeSec: number, vol: number): PcmClipPoint => ({ timeSec, volL: vol, volR: vol })
  const points = [pt(0, 0.3), pt(4, 0.3), pt(4.5, 0.3), pt(10, 0.3)]
  const quiet = shape(1, -0.25, 0.5) // пик клипа 0.5
  const view = { startSec: 0, endSec: 10, plotW: 1000 }

  test('the peak a block is normalised to: the loudest of min and max, both channels', () => {
    expect(clipPeakAbs(quiet)).toBeCloseTo(0.5, 6)
    expect(clipPeakAbs(shape(1, -0.7, 0.2))).toBeCloseTo(0.7, 6)
    expect(clipPeakAbs(shape(1, 0, 0))).toBe(0)
  })
  test('full height whatever the volume; the loudest peak reaches the top', () => {
    const [b] = pcmCapsules(points, quiet, { ...view, block: true })
    expect([...b!.envelope].every((v) => v === 1)).toBeTrue()
    expect(Math.max(...b!.top)).toBeCloseTo(1, 5) // (1 + 0.5/0.5) / 2
    expect(Math.min(...b!.bottom)).toBeCloseTo(0.25, 5) // (1 - 0.25/0.5) / 2
  })
  test('the same launches and edges as the capsules — only the heights differ', () => {
    const caps = pcmCapsules(points, quiet, view)
    const blocks = pcmCapsules(points, quiet, { ...view, block: true })
    expect(blocks.map((c) => [c.startPx, c.endPx, c.tornEdge])).toEqual(caps.map((c) => [c.startPx, c.endPx, c.tornEdge]))
    expect(Math.max(...caps[0]!.envelope)).toBeCloseTo(0.3, 5) // капсула — под громкостью
  })
  test('a silent clip draws its block with the peaks on the centre line, not NaN', () => {
    const [b] = pcmCapsules(points, shape(1, 0, 0), { ...view, block: true })
    expect([...b!.top].every((v) => v === 0.5)).toBeTrue()
  })
  test('hit-testing covers the whole block height, the capsule only up to the volume', () => {
    const launches = pcmClipLaunches(points, 1)
    expect(pcmCapsuleHitAt(launches, 0.5, 0.9)).toBeNull()
    expect(pcmCapsuleHitAt(launches, 0.5, 0.9, true)?.pointIndex).toBe(0)
    expect(pcmCapsuleHitAt(launches, 2, 0.1, true)).toBeNull() // тишина после клипа — не блок
    const all = pcmClipLaunches(points, Infinity)
    expect(pcmHatchHitAt(all, 2, 0.9)).toBeNull()
    expect(pcmHatchHitAt(all, 2, 0.9, Infinity, true)?.pointIndex).toBe(0)
  })
})
