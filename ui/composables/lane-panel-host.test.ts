// ЗАМОК LNP2.3 (план lane-panel, LNP-D8): ПАНЕЛЬ «ДОРОЖКИ» ГОВОРИТ С АКТИВНОЙ ВКЛАДКОЙ.
//
// Что запирается: снимок панели строится по хосту АКТИВНОЙ вкладки (TracksPanel регистрирует вход сборщика и контекст);
// смена активной вкладки меняет снимок сама; действие уходит в контекст активной вкладки и только в него; без активной
// вкладки — пустой снимок и тишина; отписка убирает хост; выбор строки, сделанный в одной вкладке, в другой не виден.
import { afterEach, describe, expect, test } from 'bun:test'
import { ref } from 'vue'

import type { LanePanelActionContext } from './lane-panel-actions'
import {
  activeLanePanelHost,
  applyLanePanelActionToActiveHost,
  registerLanePanelHost,
  resetLanePanelHostsForTests,
  useLanePanelSnapshot,
  type LanePanelHost,
} from './lane-panel-host'
import type { LanePanelLaneInput } from './lane-panel-model'
import { resetLanePanelSelectionForTests, selectLanePanelRow } from './lane-panel-selection'

afterEach(() => {
  resetLanePanelHostsForTests()
  resetLanePanelSelectionForTests()
})

const lane = (aId: number, aVoiceIds: number[]): LanePanelLaneInput => ({
  id: aId, voiceIds: aVoiceIds, modes: ['base'], hidden: false, folded: false, soloMode: 'off', soloInline: false,
  soloWaveHidden: false, soloSpectrumHidden: false, curvesHidden: false, beatBand: false, balanceBand: false,
  clipBand: false, clipBandAvailable: false, clipStrip: false, clipStripAvailable: false, soloWaveScale: 'linear',
  color: null,
})

function host(aFile: string, aLaneId: number, aCalls: string[]): LanePanelHost {
  const lanes = [lane(aLaneId, [aLaneId])]
  const ctx = {
    gtracks: { setLaneHidden: (aId: number, aHidden: boolean) => aCalls.push(`${aFile}:setLaneHidden:${aId}:${aHidden}`) },
    overall: {},
    isGnaural: true,
    laneState: () => null,
    select: () => aCalls.push(`${aFile}:select`),
  } as unknown as LanePanelActionContext
  return {
    input: () => ({
      isGnaural: true,
      lanes,
      voices: [{ id: aLaneId, label: `${aFile}-voice`, type: 't', typeIndex: 0, dotColor: '#fff', ownColor: null, paletteColor: '#fff', muted: false, inMix: true, preparse: false }],
      overall: [],
      storedBlockOrder: undefined,
      removableVoiceName: () => null,
    }),
    scope: () => ({ filePath: aFile, lanes, overallIds: [] }),
    ctx,
  }
}

describe('LNP2.3: реестр хостов панели «Дорожки»', () => {
  test('снимок и действия — у активной вкладки; смена вкладки переключает источник', () => {
    const calls: string[] = []
    const active = ref<'a' | 'b'>('a')
    registerLanePanelHost(host('a.gnaural', 1, calls), () => active.value === 'a')
    registerLanePanelHost(host('b.gnaural', 5, calls), () => active.value === 'b')
    const snapshot = useLanePanelSnapshot()

    expect(snapshot.value.rows.map((aRow) => aRow.blockId)).toEqual(['lane:1'])
    applyLanePanelActionToActiveHost({ kind: 'set-lane-hidden', laneId: 1, hidden: true })
    expect(calls).toEqual(['a.gnaural:setLaneHidden:1:true'])

    active.value = 'b'
    expect(snapshot.value.rows.map((aRow) => aRow.blockId)).toEqual(['lane:5'])
    applyLanePanelActionToActiveHost({ kind: 'set-lane-hidden', laneId: 5, hidden: false })
    expect(calls).toEqual(['a.gnaural:setLaneHidden:1:true', 'b.gnaural:setLaneHidden:5:false'])
  })

  test('нет активной вкладки — пустой снимок, действия никуда; отписка убирает хост', () => {
    const calls: string[] = []
    const unregister = registerLanePanelHost(host('a.gnaural', 1, calls), () => true)
    expect(activeLanePanelHost.value).not.toBeNull()
    unregister()
    expect(activeLanePanelHost.value).toBeNull()
    const snapshot = useLanePanelSnapshot()
    expect(snapshot.value.rows).toEqual([])
    applyLanePanelActionToActiveHost({ kind: 'set-lane-hidden', laneId: 1, hidden: true })
    expect(calls).toEqual([])
  })

  test('выбор строки — по файлу: выбранное во вкладке A не показано во вкладке B, и возвращается с A', () => {
    const active = ref<'a' | 'b'>('a')
    // Обе вкладки с дорожкой id 1 — id у файлов пересекаются.
    const a = host('a.gnaural', 1, [])
    const b = host('b.gnaural', 1, [])
    registerLanePanelHost(a, () => active.value === 'a')
    registerLanePanelHost(b, () => active.value === 'b')
    const snapshot = useLanePanelSnapshot()
    selectLanePanelRow({ kind: 'lane', laneId: 1 }, a.scope())
    expect(snapshot.value.selection).toEqual({ kind: 'lane', laneId: 1 })
    active.value = 'b'
    expect(snapshot.value.selection).toBeNull()
    active.value = 'a'
    expect(snapshot.value.selection).toEqual({ kind: 'lane', laneId: 1 })
  })
})
