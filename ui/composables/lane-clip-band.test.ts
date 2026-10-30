// pcm-viz PCV2.1 (PCV-D5) — переключатель «Клипы» дорожки: трёхзначное поле, умолчание «включено для PCM»,
// строка меню только у дорожки с PCM-голосом.
//
// Риск плана: паттерн balanceBand (`s.balanceBand === true` при восстановлении) приводит отсутствие к
// `false`. Скопированный один в один, он молча выключил бы клипы у ВСЕХ сохранённых раскладок — а владелец
// выбрал «отсутствие флага значит включено для PCM» (п. 7). Поэтому здесь запирается именно отсутствие.
import { describe, expect, test } from 'bun:test'

import { laneModeBands } from './lane-view-bands'
import {
  laneHasPcmVoice,
  mapStoredLane,
  resolveLaneClipBand,
  storedLaneSnapshot,
  type GTrackLane,
  type StoredLane,
} from './use-gtrack-lanes'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const BINAURAL = { typeIndex: voiceTypeIndexByName('binaural') }
const PCM = { typeIndex: PCM_TYPE_INDEX }
const VALID = new Set([0])

function storedLane(over: Partial<StoredLane> = {}): StoredLane {
  return { id: 1, voiceIds: [0], mode: 'volume', hidden: false, ...over }
}
function lane(over: Partial<GTrackLane> = {}): GTrackLane {
  return { id: 1, voiceIds: [0], modes: ['volume'], hidden: false, ...over }
}

describe('restore (mapStoredLane) keeps the ABSENCE of clipBand', () => {
  test('a stored lane without the field (every layout saved before PCV2.1) -> undefined, not false', () => {
    const restored = mapStoredLane(storedLane(), VALID)
    expect(restored.clipBand).toBeUndefined()
    expect(resolveLaneClipBand(restored.clipBand, [PCM])).toBeTrue()
  })

  test('explicit false and true survive the restore as given', () => {
    expect(mapStoredLane(storedLane({ clipBand: false }), VALID).clipBand).toBeFalse()
    expect(mapStoredLane(storedLane({ clipBand: true }), VALID).clipBand).toBeTrue()
  })

  test('garbage in the field stays undefined (= the default), not false', () => {
    expect(mapStoredLane(storedLane({ clipBand: 'off' as unknown as boolean }), VALID).clipBand).toBeUndefined()
    expect(mapStoredLane(storedLane({ clipBand: 0 as unknown as boolean }), VALID).clipBand).toBeUndefined()
  })

  test('the balanceBand convention next to it is untouched (absent -> false)', () => {
    expect(mapStoredLane(storedLane(), VALID).balanceBand).toBeFalse()
  })
})

describe('persist (storedLaneSnapshot) seeds nothing for an untouched lane', () => {
  test('undefined clipBand does not reach the serialized snapshot', () => {
    expect(JSON.stringify(storedLaneSnapshot(lane()))).not.toContain('clipBand')
  })

  test('the owner\'s explicit off (and on) round-trips snapshot -> JSON -> restore', () => {
    for (const v of [false, true]) {
      const back = mapStoredLane(JSON.parse(JSON.stringify(storedLaneSnapshot(lane({ clipBand: v })))) as StoredLane, VALID)
      expect(back.clipBand).toBe(v)
    }
  })
})

describe('resolveLaneClipBand — the default is «on for PCM»', () => {
  test('PCM lane: absent -> on; explicit false -> off; explicit true -> on', () => {
    expect(resolveLaneClipBand(undefined, [PCM])).toBeTrue()
    expect(resolveLaneClipBand(false, [PCM])).toBeFalse()
    expect(resolveLaneClipBand(true, [PCM])).toBeTrue()
  })

  test('lane without a PCM voice: off whatever the field says (nothing to draw)', () => {
    expect(resolveLaneClipBand(undefined, [BINAURAL])).toBeFalse()
    expect(resolveLaneClipBand(true, [BINAURAL])).toBeFalse()
    expect(resolveLaneClipBand(undefined, [])).toBeFalse()
  })

  test('a mixed lane counts as PCM (one PCM voice is enough)', () => {
    expect(laneHasPcmVoice([BINAURAL, PCM])).toBeTrue()
    expect(resolveLaneClipBand(undefined, [BINAURAL, PCM])).toBeTrue()
    expect(laneHasPcmVoice([BINAURAL, BINAURAL])).toBeFalse()
  })
})

describe('laneModeBands — the «Клипы» row exists only on a lane with a PCM voice', () => {
  const state = { beatBand: false, balanceBand: true, clipBand: true, clipBandAvailable: true }

  test('PCM lane: «Громкость» carries the balance corridor, then «Клипы»', () => {
    expect(laneModeBands('volume', state)).toEqual([
      { band: 'balance', on: true },
      { band: 'clips', on: true },
    ])
    expect(laneModeBands('volume', { ...state, clipBand: false })[1]).toEqual({ band: 'clips', on: false })
  })

  test('lane without PCM: «Громкость» has only the balance corridor', () => {
    expect(laneModeBands('volume', { ...state, clipBandAvailable: false })).toEqual([{ band: 'balance', on: true }])
  })

  test('the other rows are unchanged: «База» — beat band, «Биения»/«Баланс» — none', () => {
    expect(laneModeBands('base', state)).toEqual([{ band: 'beat', on: false }])
    expect(laneModeBands('beat', state)).toEqual([])
    expect(laneModeBands('balance', state)).toEqual([])
  })
})
