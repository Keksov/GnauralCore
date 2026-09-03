// spectrum-auto-range SA2.0 — миграция флага spectrumAutoRange (SA-D5).
//
// Соглашение восстановления лейнов читает КАЖДЫЙ булев флаг как `s.X === true` (дефолт false);
// у spectrumAutoRange дефолт «включено», поэтому он ТРИСОСТОЯНИЕ: undefined = включено (решает
// резолвер isLaneSpectrumAutoRangeOn), false = выключен владельцем. Обе наивные ветки ломаются:
// `=== true` молча выключил бы фичу на всех сохранённых лейнах, `!== false` при записи дефолта
// в проект молча изменил бы вид всех существующих проектов (PR-D13: never seed defaults).
import { describe, expect, test } from 'bun:test'

import {
  isLaneSpectrumAutoRangeOn,
  mapStoredLane,
  storedLaneSnapshot,
  type GTrackLane,
  type StoredLane,
} from './use-gtrack-lanes'

function storedLane(over: Partial<StoredLane> = {}): StoredLane {
  return { id: 1, voiceIds: [0], mode: 'base', hidden: false, ...over }
}

const VALID = new Set([0])

describe('restore (mapStoredLane)', () => {
  test('lane without the field -> undefined -> auto is ON', () => {
    const lane = mapStoredLane(storedLane(), VALID)
    expect(lane.spectrumAutoRange).toBeUndefined()
    expect(isLaneSpectrumAutoRangeOn(lane)).toBeTrue()
  })

  test('stored false -> off; stored true -> explicitly on', () => {
    expect(isLaneSpectrumAutoRangeOn(mapStoredLane(storedLane({ spectrumAutoRange: false }), VALID))).toBeFalse()
    const on = mapStoredLane(storedLane({ spectrumAutoRange: true }), VALID)
    expect(on.spectrumAutoRange).toBeTrue()
    expect(isLaneSpectrumAutoRangeOn(on)).toBeTrue()
  })

  test('garbage in the stored field stays undefined (= default ON), not false', () => {
    const lane = mapStoredLane(storedLane({ spectrumAutoRange: 'no' as unknown as boolean }), VALID)
    expect(lane.spectrumAutoRange).toBeUndefined()
    expect(isLaneSpectrumAutoRangeOn(lane)).toBeTrue()
  })
})

describe('persist (storedLaneSnapshot) — PR-D13: untouched lanes seed nothing', () => {
  function lane(over: Partial<GTrackLane> = {}): GTrackLane {
    return { id: 1, voiceIds: [0], modes: ['base'], hidden: false, ...over }
  }

  test('undefined flag does not reach the serialized snapshot at all', () => {
    const json = JSON.stringify(storedLaneSnapshot(lane()))
    expect(json).not.toContain('spectrumAutoRange')
  })

  test('explicit false/true round-trip through snapshot -> restore', () => {
    for (const v of [false, true]) {
      const snap = storedLaneSnapshot(lane({ spectrumAutoRange: v }))
      expect(snap.spectrumAutoRange).toBe(v)
      const back = mapStoredLane(JSON.parse(JSON.stringify(snap)) as StoredLane, VALID)
      expect(back.spectrumAutoRange).toBe(v)
    }
  })

  test('the other boolean flags keep the historical default-false write (no behaviour change)', () => {
    const snap = storedLaneSnapshot(lane())
    expect(snap.beatBand).toBeFalse()
    expect(snap.folded).toBeFalse()
  })
})
