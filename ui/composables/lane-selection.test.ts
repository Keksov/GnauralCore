// GAF3.2 (gnauralcore-audit-fixes, GAF-D7) — выделение и фокус слоя дорожек отдельным модулем.
//
// Модуль поднимается сам по себе, без слоя: порядок объявлений внутри него (ref-ы раньше computed-ов) иначе
// проверял бы только живой редактор. Правила чистой половины — в lane-focus.test.ts и current-voice.test.ts,
// здесь — их проводка и индексы накопленного выделения.
import { describe, expect, test } from 'bun:test'
import { computed, ref } from 'vue'

import type { GTrackVoice } from './gtrack-model'
import { createLaneSelection, multiSelectionKey } from './lane-selection'
import type { GTrackLane, ResolvedGTrackLane } from './use-gtrack-lanes'

function voice(aId: number, aPoints: number): GTrackVoice {
  return { id: aId, points: Array.from({ length: aPoints }, (_, i) => ({ timeSec: i })) } as unknown as GTrackVoice
}
function lane(aId: number, aVoiceIds: number[], aPatch: Partial<GTrackLane> = {}): GTrackLane {
  return { id: aId, voiceIds: aVoiceIds, modes: ['volume'], hidden: false, ...aPatch } as unknown as GTrackLane
}
function make(aLanes: GTrackLane[], aVoices: GTrackVoice[]) {
  const lanes = ref(aLanes) as unknown as { value: GTrackLane[] } & ReturnType<typeof ref<GTrackLane[]>>
  const voices = new Map(aVoices.map((v) => [v.id, v]))
  const visibleLanes = computed(() =>
    lanes.value
      .filter((l) => !l.hidden && l.modes.length > 0)
      .map((l) => ({ ...l, voices: l.voiceIds.flatMap((id) => voices.get(id) ?? []) }) as unknown as ResolvedGTrackLane),
  )
  const s = createLaneSelection({ lanes: lanes as never, visibleLanes, voiceById: (id) => voices.get(id) })
  return { s, lanes, voices }
}
const keys = (s: ReturnType<typeof make>['s']): string[] => [...s.multiSelection.value].sort()

describe('накопленное выделение', () => {
  test('первый Ctrl+клик подхватывает одиночное выделение, второй по той же точке снимает её', () => {
    const { s } = make([lane(1, [10])], [voice(10, 5)])
    s.selectPoint(1, { voiceId: 10, pointIndex: 0 })
    s.toggleMultiSelect(10, 3)
    expect(keys(s)).toEqual(['10:0', '10:3'])
    s.toggleMultiSelect(10, 3)
    expect(keys(s)).toEqual(['10:0'])
  })

  test('Shift+клик берёт диапазон от якоря и якорь не двигает; чужой голос — одна точка и новый якорь', () => {
    const { s } = make([lane(1, [10, 20])], [voice(10, 5), voice(20, 5)])
    s.selectPoint(1, { voiceId: 10, pointIndex: 2 })
    s.rangeMultiSelect(10, 4)
    s.rangeMultiSelect(10, 1)
    expect(keys(s)).toEqual(['10:1', '10:2', '10:3', '10:4'])
    expect(s.multiAnchor.value).toEqual({ voiceId: 10, pointIndex: 2 })
    s.rangeMultiSelect(20, 1)
    expect(keys(s)).toContain('20:1')
    expect(s.multiAnchor.value).toEqual({ voiceId: 20, pointIndex: 1 })
  })

  test('вставка и удаление точки сдвигают индексы только своего голоса', () => {
    const { s } = make([lane(1, [10, 20])], [voice(10, 9), voice(20, 9)])
    s.multiSelection.value = new Set([multiSelectionKey(10, 1), multiSelectionKey(10, 4), multiSelectionKey(20, 4)])
    s.reindexMultiSelectionAfterInsert(10, 2)
    expect(keys(s)).toEqual(['10:1', '10:5', '20:4'])
    s.reindexMultiSelectionAfterRemoval(10, 1)
    expect(keys(s)).toEqual(['10:4', '20:4'])
    s.dropMultiSelectionForVoice(10)
    expect(keys(s)).toEqual(['20:4'])
  })

  test('точки, которых у голоса уже нет, в разрешённое выделение не попадают', () => {
    const { s } = make([lane(1, [10])], [voice(10, 3)])
    s.multiSelection.value = new Set(['10:1', '10:7', '99:0'])
    expect(s.multiSelectionPoints.value.map((p) => [p.voiceId, p.pointIndex])).toEqual([[10, 1]])
  })

  test('исчезнувший голос уносит своё выделение и якорь, соседнее остаётся', () => {
    const { s } = make([lane(1, [10, 20])], [voice(10, 5), voice(20, 5)])
    s.selectPoint(1, { voiceId: 10, pointIndex: 1 })
    s.multiSelection.value = new Set(['10:1', '20:2'])
    s.forgetDisappearedVoice(20)
    expect(s.selection.value).not.toBeNull()
    s.forgetDisappearedVoice(10)
    expect(s.selection.value).toBeNull()
    expect(s.multiAnchor.value).toBeNull()
    expect(keys(s)).toEqual([])
  })
})

describe('фокус', () => {
  test('скрытая и пустая дорожки фокуса не держат; устаревший фокус наружу не выходит', () => {
    const { s, lanes } = make([lane(1, [10]), lane(2, [20], { hidden: true }), lane(3, [20], { modes: [] })],
      [voice(10, 2), voice(20, 2)])
    expect(s.visibleLaneIds.value).toEqual([1])
    s.setFocusedLane(1)
    expect(s.focusedLane.value?.id).toBe(1)
    lanes.value = [lane(1, [10], { hidden: true })]
    expect(s.focusedLaneId.value).toBeNull()
    expect(s.focusedLane.value).toBeNull()
  })

  test('handOffFocus отдаёт фокус соседу, а обзорный график его не теряет', () => {
    const { s } = make([lane(1, [10]), lane(2, [10]), lane(3, [10])], [voice(10, 2)])
    s.setFocusedLane(2)
    s.handOffFocus([2])
    expect(s.focusedStop.value).toBe('lane:3')
    s.setFocusedStop('overall:wave')
    s.handOffFocus([1])
    expect(s.focusedStop.value).toBe('overall:wave')
    expect(s.focusedLaneId.value).toBeNull()
  })

  test('текущий голос идёт от дорожки в фокусе и её разрешённых голосов', () => {
    const { s } = make([lane(1, [10]), lane(2, [99])], [voice(10, 2)])
    expect(s.currentVoiceId.value).toBeNull()
    s.setFocusedLane(1)
    expect(s.currentVoiceId.value).toBe(10)
    s.setFocusedLane(2) // голоса 99 в расписании нет
    expect(s.currentVoiceId.value).toBeNull()
  })
})
