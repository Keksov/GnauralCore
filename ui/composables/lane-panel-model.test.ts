// ЗАМОК LNP2.1 (план lane-panel, LNP-D2, LNP-D3, LNP-D6, LNP-D12, LNP-D13): МОДЕЛЬ ПАНЕЛИ «ДОРОЖКИ».
//
// Что запирается:
//   * сборщик снимка: строки — блоки стека по сохранённому порядку вкладки, скрытая дорожка стоит на СВОЁМ месте (её нет
//     в стеке и может не быть в сохранённом порядке); общие графики — строки, отсутствующие в документе — нет (LNP-D13);
//     голос в двух дорожках виден в обеих (LNP-D3); голос без дорожки — в группе «без дорожки» (голос скрытой дорожки —
//     не сирота); mute/микс дорожки — по всем её голосам; форма — только у выбранной дорожки; выбор того, чего нет, снят;
//   * снимок и каждое действие переживают JSON (они идут через BroadcastChannel, PW-D11);
//   * переразрешение выбора (LNP-D12): тот же id — та же дорожка; пересборка с новыми id — по составу (все голоса, затем
//     хоть один); другой файл — выбора нет; синглтон догоняет правку состава и узнаёт дорожку после пересборки по ТЕКУЩЕМУ
//     составу.
//   * группы голоса (LNP3.5, LNP-D18): соседние дорожки одного состава — одна группа со звуком/миксом голоса; порядок
//     стека не меняется; одиночная дорожка, дорожка без голосов и общий график — обычные строки; несоседние серии
//     одного голоса — две группы с разными ключами.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  buildLanePanelSnapshot,
  groupLanePanelRows,
  resolveLanePanelSelection,
  type LanePanelAction,
  type LanePanelBuildInput,
  type LanePanelLaneInput,
  type LanePanelLaneRow,
  type LanePanelVoiceInput,
} from './lane-panel-model'
import {
  refreshLanePanelSelectionMemo,
  resetLanePanelSelectionForTests,
  resolvedLanePanelSelection,
  selectLanePanelRow,
} from './lane-panel-selection'

const lane = (aId: number, aVoiceIds: number[], aPatch: Partial<LanePanelLaneInput> = {}): LanePanelLaneInput => ({
  id: aId,
  voiceIds: aVoiceIds,
  modes: ['base'],
  hidden: false,
  folded: false,
  soloMode: 'off',
  soloInline: false,
  soloWaveHidden: false,
  soloSpectrumHidden: false,
  curvesHidden: false,
  beatBand: false,
  balanceBand: false,
  clipBand: false,
  clipBandAvailable: false,
  clipStrip: false,
  clipStripAvailable: false,
  ...aPatch,
})
const voice = (aId: number, aPatch: Partial<LanePanelVoiceInput> = {}): LanePanelVoiceInput => ({
  id: aId, label: `V${aId}`, type: 'binaural', dotColor: `#00000${aId}`, muted: false, inMix: true, preparse: false, ...aPatch,
})
const OVERALL = [
  { graphId: 'wave', blockId: 'overall-wave', labelKey: 'audio.wave', available: true, hidden: false, folded: false },
  { graphId: 'spectrum', blockId: 'overall-spectrum', labelKey: 'audio.spectrum', available: true, hidden: true, folded: false },
  { graphId: 'score', blockId: 'overall-score', labelKey: 'audio.score', available: false, hidden: true, folded: false },
]
const input = (aPatch: Partial<LanePanelBuildInput> = {}): LanePanelBuildInput => ({
  isGnaural: true,
  // Голос 1 — в дорожках 1 и 3; голос 2 — в скрытой дорожке 2; голос 4 — нигде.
  lanes: [lane(1, [1]), lane(2, [2], { hidden: true }), lane(3, [1, 3])],
  voices: [voice(1), voice(2, { muted: true }), voice(3, { inMix: false }), voice(4)],
  overall: OVERALL,
  storedBlockOrder: ['overall-wave', 'lane:3', 'lane:1', 'overall-spectrum'],
  selection: null,
  removableVoiceName: (aLaneId) => `voice of ${aLaneId}`,
  ...aPatch,
})
const ids = (aRows: readonly { blockId: string }[]): string[] => aRows.map((aRow) => aRow.blockId)
const laneRow = (aRows: readonly unknown[], aLaneId: number): LanePanelLaneRow =>
  aRows.find((aRow) => (aRow as LanePanelLaneRow).kind === 'lane' && (aRow as LanePanelLaneRow).laneId === aLaneId) as LanePanelLaneRow

describe('LNP2.1: сборщик снимка панели', () => {
  test('порядок строк — сохранённый порядок вкладки; скрытая дорожка — на своём месте; отсутствующий график — не строка', () => {
    const snap = buildLanePanelSnapshot(input())
    // Канон: lane:1, lane:2, lane:3, overall-wave, overall-spectrum (score нет в документе). lane:2 в сохранённом
    // порядке нет — встаёт за каноническим соседом lane:1.
    expect(ids(snap.rows)).toEqual(['overall-wave', 'lane:3', 'lane:1', 'lane:2', 'overall-spectrum'])
    expect(laneRow(snap.rows, 2).hidden).toBe(true)
    const spectrum = snap.rows.find((aRow) => aRow.blockId === 'overall-spectrum')
    expect(spectrum).toEqual({ kind: 'overall', blockId: 'overall-spectrum', graphId: 'spectrum', labelKey: 'audio.spectrum', hidden: true, folded: false })
    // Дорожка без отмеченных режимов скрыта для стека (VS-D5) — в панели она скрытая строка.
    const noModes = buildLanePanelSnapshot(input({ lanes: [lane(1, [1], { modes: [] })], storedBlockOrder: undefined }))
    expect(laneRow(noModes.rows, 1).hidden).toBe(true)
    expect(noModes.allLanesHidden).toBe(true)
  })

  test('голос в двух дорожках виден в обеих; голос без дорожки — в группе; голос скрытой дорожки — не сирота', () => {
    const snap = buildLanePanelSnapshot(input())
    expect(laneRow(snap.rows, 1).voiceNames).toEqual(['V1'])
    expect(laneRow(snap.rows, 3).voiceNames).toEqual(['V1', 'V3'])
    expect(snap.orphanVoices.map((aVoice) => aVoice.voiceId)).toEqual([4])
    expect(laneRow(snap.rows, 1).accentColor).toBe('#000001')
    expect(laneRow(snap.rows, 3).accentColor).toBeNull()
  })

  test('mute и микс дорожки — по всем её голосам; пустая дорожка не заглушена и в миксе', () => {
    const snap = buildLanePanelSnapshot(input({
      lanes: [lane(1, [2]), lane(2, [1, 2]), lane(3, [3]), lane(4, [])],
      storedBlockOrder: undefined,
    }))
    expect([1, 2, 3, 4].map((aId) => laneRow(snap.rows, aId).muted)).toEqual([true, false, false, false])
    expect([1, 2, 3, 4].map((aId) => laneRow(snap.rows, aId).inMix)).toEqual([true, true, false, true])
  })

  test('форма — только у выбранной дорожки; у общего графика и без выбора формы нет; выбор того, чего нет, снят', () => {
    expect(buildLanePanelSnapshot(input()).form).toBeNull()
    expect(buildLanePanelSnapshot(input({ selection: { kind: 'overall', graphId: 'wave' } })).form).toBeNull()
    const ghost = buildLanePanelSnapshot(input({ selection: { kind: 'lane', laneId: 99 } }))
    expect(ghost.selection).toBeNull()
    expect(ghost.form).toBeNull()
    const absentGraph = buildLanePanelSnapshot(input({ selection: { kind: 'overall', graphId: 'score' } }))
    expect(absentGraph.selection).toBeNull()

    const snap = buildLanePanelSnapshot(input({
      selection: { kind: 'lane', laneId: 3 },
      lanes: [lane(1, [1]), lane(3, [1, 3], { soloMode: 'both', soloSpectrumHidden: true, clipStrip: true, clipStripAvailable: true })],
    }))
    const form = snap.form!
    expect(form.laneId).toBe(3)
    expect(form.removableVoiceName).toBe('voice of 3')
    expect(form.graphsShown).toBe(true) // волна видна
    expect(form.hiddenParts).toEqual(['spectrum', 'overlay'])
    expect(form.clipStrip).toBe(true)
    expect(form.voices.map((aVoice) => [aVoice.voiceId, aVoice.inLane, aVoice.muted, aVoice.inMix])).toEqual([
      [1, true, false, true], [2, false, true, true], [3, true, false, false], [4, false, false, true],
    ])
  })

  test('не расписание: дорожек и сирот нет, общие графики остаются', () => {
    const snap = buildLanePanelSnapshot(input({ isGnaural: false, storedBlockOrder: undefined }))
    expect(ids(snap.rows)).toEqual(['overall-wave', 'overall-spectrum'])
    expect(snap.orphanVoices).toEqual([])
    expect(snap.allLanesHidden).toBe(false)
  })

  test('снимок и действия переживают JSON (мост отсоединённого окна)', () => {
    const snap = buildLanePanelSnapshot(input({ selection: { kind: 'lane', laneId: 3 } }))
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap)
    const actions: LanePanelAction[] = [
      { kind: 'select', selection: { kind: 'overall', graphId: 'wave' } },
      { kind: 'toggle-solo-part', laneId: 3, part: 'overlay', on: true },
      { kind: 'set-lane-voice', laneId: 3, voiceId: 4, inLane: true },
      { kind: 'set-all-mode', mode: 'beat' },
    ]
    expect(JSON.parse(JSON.stringify(actions))).toEqual(actions)
  })
})

describe('LNP2.1 (LNP-D12): переразрешение выбора', () => {
  const memo = (aLaneId: number, aVoiceIds: number[], aFile: string | null = 'a.gnaural') =>
    ({ kind: 'lane' as const, filePath: aFile, laneId: aLaneId, voiceIds: aVoiceIds })

  test('тот же id — та же дорожка, даже если её состав поменяли правкой', () => {
    expect(resolveLanePanelSelection(memo(2, [1, 2]), 'a.gnaural', [{ id: 1, voiceIds: [2] }, { id: 2, voiceIds: [1] }], []))
      .toEqual({ kind: 'lane', laneId: 2 })
  })

  test('пересборка с новыми id: по составу — сперва дорожка со всеми голосами, затем хоть с одним; пустая — нет', () => {
    const rebuilt = [{ id: 10, voiceIds: [2] }, { id: 11, voiceIds: [1, 2, 3] }]
    expect(resolveLanePanelSelection(memo(2, [1, 2]), 'a.gnaural', rebuilt, [])).toEqual({ kind: 'lane', laneId: 11 })
    expect(resolveLanePanelSelection(memo(2, [2, 5]), 'a.gnaural', rebuilt, [])).toEqual({ kind: 'lane', laneId: 10 })
    expect(resolveLanePanelSelection(memo(2, [7]), 'a.gnaural', rebuilt, [])).toBeNull()
    expect(resolveLanePanelSelection(memo(2, []), 'a.gnaural', rebuilt, [])).toBeNull()
  })

  test('другой файл — выбора нет (id дорожек у вкладок пересекаются); правило путей — хозяина', () => {
    const lanes = [{ id: 2, voiceIds: [1] }]
    expect(resolveLanePanelSelection(memo(2, [1]), 'b.gnaural', lanes, [])).toBeNull()
    const caseless = (aL: string, aR: string): boolean => aL.toLowerCase() === aR.toLowerCase()
    expect(resolveLanePanelSelection(memo(2, [1], 'C:/A.gnaural'), 'c:/a.gnaural', lanes, [], caseless)).toEqual({ kind: 'lane', laneId: 2 })
  })

  test('общий график — пока он есть в документе', () => {
    const overall = { kind: 'overall' as const, filePath: 'a.gnaural', graphId: 'score' }
    expect(resolveLanePanelSelection(overall, 'a.gnaural', [], ['wave', 'score'])).toEqual({ kind: 'overall', graphId: 'score' })
    expect(resolveLanePanelSelection(overall, 'a.gnaural', [], ['wave'])).toBeNull()
  })
})

describe('LNP2.1 (LNP-D12): синглтон выбора', () => {
  afterEach(() => resetLanePanelSelectionForTests())

  test('выбор переживает правку состава и затем пересборку с новыми id', () => {
    let lanes = [{ id: 1, voiceIds: [1] }, { id: 2, voiceIds: [2, 3] }]
    const scope = () => ({ filePath: 'a.gnaural', lanes, overallIds: ['wave'] })
    selectLanePanelRow({ kind: 'lane', laneId: 2 }, scope())
    expect(resolvedLanePanelSelection(scope())).toEqual({ kind: 'lane', laneId: 2 })

    // Правка: из выбранной дорожки убрали голос 3 — id тот же, память догоняет состав.
    lanes = [{ id: 1, voiceIds: [1, 3] }, { id: 2, voiceIds: [2] }]
    refreshLanePanelSelectionMemo(scope())
    expect(resolvedLanePanelSelection(scope())).toEqual({ kind: 'lane', laneId: 2 })

    // Пересборка: новые id. Без догона память искала бы [2,3] и нашла бы «хоть один» не там (голос 3 теперь в дорожке
    // с голосом 1, и она идёт первой). С догоном — дорожка с голосом 2.
    lanes = [{ id: 7, voiceIds: [1, 3] }, { id: 8, voiceIds: [2] }]
    expect(resolvedLanePanelSelection(scope())).toEqual({ kind: 'lane', laneId: 8 })
    refreshLanePanelSelectionMemo(scope())
    lanes = [{ id: 20, voiceIds: [2] }, { id: 21, voiceIds: [1, 3] }]
    expect(resolvedLanePanelSelection(scope())).toEqual({ kind: 'lane', laneId: 20 })
  })

  test('выбор несуществующей дорожки снимает выбор; null снимает выбор', () => {
    const scope = { filePath: 'a.gnaural', lanes: [{ id: 1, voiceIds: [1] }], overallIds: ['wave'] }
    selectLanePanelRow({ kind: 'lane', laneId: 1 }, scope)
    selectLanePanelRow({ kind: 'lane', laneId: 9 }, scope)
    expect(resolvedLanePanelSelection(scope)).toBeNull()
    selectLanePanelRow({ kind: 'overall', graphId: 'wave' }, scope)
    expect(resolvedLanePanelSelection(scope)).toEqual({ kind: 'overall', graphId: 'wave' })
    selectLanePanelRow(null, scope)
    expect(resolvedLanePanelSelection(scope)).toBeNull()
  })
})

describe('LNP3.5 (LNP-D18): группы голоса', () => {
  const rowsOf = (aLanes: LanePanelLaneInput[], aOrder: string[]) =>
    buildLanePanelSnapshot(input({ lanes: aLanes, storedBlockOrder: aOrder })).rows

  test('соседние дорожки одного голоса — одна группа в порядке стека; звук и микс — голоса', () => {
    const rows = rowsOf(
      [lane(1, [1], { modes: ['base'] }), lane(2, [1], { modes: ['beat'], hidden: true }), lane(3, [1], { modes: ['volume'] }), lane(4, [3])],
      ['overall-wave', 'lane:1', 'lane:2', 'lane:3', 'lane:4', 'overall-spectrum'],
    )
    const items = groupLanePanelRows(rows)
    expect(items.map((aItem) => (aItem.kind === 'row' ? aItem.row.blockId : aItem.key)))
      .toEqual(['overall-wave', 'voices:1#0', 'lane:4', 'overall-spectrum'])
    const group = items[1]!
    if (group.kind !== 'group') throw new Error('не группа')
    expect(group.lanes.map((aLane) => aLane.laneId)).toEqual([1, 2, 3])
    expect(group.voiceNames).toEqual(['V1'])
    expect(group.accentColor).toBe('#000001')
    expect([group.muted, group.inMix]).toEqual([false, true])
    expect(JSON.parse(JSON.stringify(items))).toEqual(items)
  })

  test('серия, разорванная чужой строкой, — две группы с разными ключами; одиночка — строка', () => {
    const rows = rowsOf(
      [lane(1, [1]), lane(2, [1]), lane(3, [3]), lane(4, [1]), lane(5, [1]), lane(6, [1, 3]), lane(7, [3, 1])],
      ['lane:1', 'lane:2', 'overall-wave', 'lane:4', 'lane:5', 'lane:3', 'lane:6', 'lane:7', 'overall-spectrum'],
    )
    const items = groupLanePanelRows(rows)
    expect(items.map((aItem) => (aItem.kind === 'row' ? aItem.row.blockId : aItem.key)))
      .toEqual(['voices:1#0', 'overall-wave', 'voices:1#1', 'lane:3', 'voices:1,3#0', 'overall-spectrum'])
  })

  test('дорожки без голосов не группируются', () => {
    const rows = rowsOf([lane(1, []), lane(2, [])], ['lane:1', 'lane:2'])
    expect(groupLanePanelRows(rows).every((aItem) => aItem.kind === 'row')).toBe(true)
  })
})
