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
//   * раздел «Голоса» (LNP3.7, LNP-D20 — заменил группы голоса LNP-D18): все голоса расписания по порядку модели со
//     звуком, миксом и числом полос (скрытая полоса считается); строки полос — ровно блоки стека, без группировки.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  buildLaneFormSnapshot,
  buildLanePanelSnapshot,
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
import { PCM_TYPE_INDEX } from './voice-types'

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
  soloWaveScale: 'linear',
  color: null,
  ...aPatch,
})
const voice = (aId: number, aPatch: Partial<LanePanelVoiceInput> = {}): LanePanelVoiceInput => ({
  id: aId, label: `V${aId}`, type: 'binaural', typeIndex: 0, dotColor: `#00000${aId}`, ownColor: null, paletteColor: `#a0000${aId}`, muted: false, inMix: true, preparse: false, ...aPatch,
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
    expect(snap.voices.filter((aVoice) => aVoice.laneCount === 0).map((aVoice) => aVoice.voiceId)).toEqual([4])
    expect(laneRow(snap.rows, 1).accentColor).toBe('#000001')
    expect(laneRow(snap.rows, 3).accentColor).toBeNull()
  })

  test('LCL-D1: свой цвет полосы — полоска строки и у многоголосой, и у одноголосой; не по форме — как не задан', () => {
    const snap = buildLanePanelSnapshot(input({
      lanes: [lane(1, [1], { color: '#abcdef' }), lane(2, [2], { hidden: true, color: 'red' }), lane(3, [1, 3], { color: '#123456' })],
    }))
    expect(laneRow(snap.rows, 1).accentColor).toBe('#abcdef')
    expect(laneRow(snap.rows, 2).accentColor).toBe('#000002')
    expect(laneRow(snap.rows, 3).accentColor).toBe('#123456')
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
    expect(snap.voices).toEqual([])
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

describe('LNP3.7 (LNP-D20): раздел «Голоса»', () => {
  test('все голоса по порядку модели — звук, микс и число полос; строки полос не группируются', () => {
    const snap = buildLanePanelSnapshot(input({
      lanes: [lane(1, [1], { modes: ['base'] }), lane(2, [1], { modes: ['beat'], hidden: true }), lane(3, [1, 3])],
      storedBlockOrder: ['lane:1', 'lane:2', 'lane:3'],
    }))
    expect(snap.voices).toEqual([
      { voiceId: 1, label: 'V1', dotColor: '#000001', muted: false, inMix: true, laneCount: 3 },
      { voiceId: 2, label: 'V2', dotColor: '#000002', muted: true, inMix: true, laneCount: 0 },
      { voiceId: 3, label: 'V3', dotColor: '#000003', muted: false, inMix: false, laneCount: 1 },
      { voiceId: 4, label: 'V4', dotColor: '#000004', muted: false, inMix: true, laneCount: 0 },
    ])
    // Полоса — строка, две полосы одного голоса подряд — две строки (групп больше нет).
    expect(ids(snap.rows)).toEqual(['lane:1', 'lane:2', 'lane:3', 'overall-wave', 'overall-spectrum'])
    expect(JSON.parse(JSON.stringify(snap.voices))).toEqual(snap.voices)
  })
})

describe('LCL1.3 (LCL-D4, LCL-D6): цвет голоса в снимке формы', () => {
  test('у каждого голоса формы — свой цвет (или null) и цвет палитры по его индексу; переживает JSON', () => {
    const form = buildLaneFormSnapshot(lane(1, [1]), [voice(1, { ownColor: '#123456', dotColor: '#123456' }), voice(2)], true, null)
    expect(form.voices.map((aVoice) => [aVoice.voiceId, aVoice.ownColor, aVoice.paletteColor])).toStrictEqual([[1, '#123456', '#a00001'], [2, null, '#a00002']])
    expect(JSON.parse(JSON.stringify(form)).voices).toStrictEqual(form.voices)
  })
})

describe('LCL1.2 (LCL-D3): цвет полосы в снимке формы', () => {
  const VOICES = [voice(1), voice(2), voice(3)]
  test('свой цвет по форме — и значение, и показ; не задан — показ по правилу (голос / нейтральная); не по форме — не задан', () => {
    expect(buildLaneFormSnapshot(lane(1, [1, 2], { color: '#abcdef' }), VOICES, true, null).color).toStrictEqual({ own: '#abcdef', shown: '#abcdef' })
    expect(buildLaneFormSnapshot(lane(1, [2]), VOICES, true, null).color).toStrictEqual({ own: null, shown: '#000002' })
    expect(buildLaneFormSnapshot(lane(1, [1, 3]), VOICES, true, null).color).toStrictEqual({ own: null, shown: '#64748b' })
    expect(buildLaneFormSnapshot(lane(1, [1], { color: 'red' }), VOICES, true, null).color).toStrictEqual({ own: null, shown: '#000001' })
  })
  test('снимок с цветом переживает JSON (BroadcastChannel, PW-D11)', () => {
    const form = buildLaneFormSnapshot(lane(1, [1, 2], { color: '#abcdef' }), VOICES, true, null)
    expect(JSON.parse(JSON.stringify(form)).color).toStrictEqual(form.color)
  })
})

describe('LNP3.9 (LNP-D22): признак «полоса только из аудиоголосов»', () => {
  test('все голоса полосы PCM — audioOnly; смешанная и пустая — нет', () => {
    const voices = [voice(1, { type: 'pcm', typeIndex: PCM_TYPE_INDEX }), voice(2, { type: 'pcm', typeIndex: PCM_TYPE_INDEX }), voice(3)]
    const formOf = (aVoiceIds: number[]) => buildLanePanelSnapshot(input({
      lanes: [lane(1, aVoiceIds)], voices, storedBlockOrder: undefined, selection: { kind: 'lane', laneId: 1 },
    })).form!
    expect(PCM_TYPE_INDEX).not.toBe(0)
    expect(formOf([1, 2]).audioOnly).toBe(true)
    expect(formOf([1, 3]).audioOnly).toBe(false)
    expect(formOf([3]).audioOnly).toBe(false)
    expect(formOf([]).audioOnly).toBe(false)
  })

  // LNP5.3 (LNP-D24): форма показывает вид аудиополосы — то, что видно (laneAudioViewOf над разрешёнными полями).
  test('снимок несёт вид аудиополосы: горящая кнопка, баланс, вид для жеста «Баланса»', () => {
    const voices = [voice(1, { type: 'pcm', typeIndex: PCM_TYPE_INDEX })]
    const formOf = (aPatch: Partial<LanePanelLaneInput>) => buildLanePanelSnapshot(input({
      lanes: [lane(1, [1], aPatch)], voices, storedBlockOrder: undefined, selection: { kind: 'lane', laneId: 1 },
    })).form!
    expect(formOf({ modes: ['clips', 'balance'], clipBand: true }).audioView).toEqual({ clipView: 'blocks', balance: true, keepClipView: 'blocks' })
    expect(formOf({ modes: ['volume'], clipBand: true }).audioView).toEqual({ clipView: 'capsules', balance: false, keepClipView: 'capsules' })
    expect(formOf({ modes: ['volume'], clipBand: false }).audioView).toEqual({ clipView: null, balance: false, keepClipView: 'capsules' })
    expect(formOf({ modes: ['clips', 'balance'], clipBand: true, curvesHidden: true }).audioView).toEqual({ clipView: 'hidden', balance: false, keepClipView: 'hidden' })
  })

  // LNP5.5 (LNP-D25, п. 16.1): шкала волны полосы — в снимке формы, как её получает канва.
  test('снимок несёт шкалу волны полосы', () => {
    const voices = [voice(1)]
    const formOf = (aPatch: Partial<LanePanelLaneInput>) => buildLanePanelSnapshot(input({
      lanes: [lane(1, [1], aPatch)], voices, storedBlockOrder: undefined, selection: { kind: 'lane', laneId: 1 },
    })).form!
    expect(formOf({ soloWaveScale: 'db' }).soloWaveScale).toBe('db')
    expect(formOf({}).soloWaveScale).toBe('linear')
  })
})

describe('LNP4.2 (LNP-D9, LNP-D17): формы общих графиков в снимке', () => {
  const WAVE = {
    stereo: true, linkChannels: true, opacityShown: false,
    both: { scale: 'db' as const, color: '#aaaaaa', opacity: 0.5 },
    channel0: { scale: 'linear' as const, color: '#000000', opacity: 0.55 },
    channel1: { scale: 'linear' as const, color: '#111111', opacity: 0.55 },
  }
  const SPECTRUM = { program: { window: 2048 } as never, channel0: null, channel1: null, both: null, presets: [], linkChannels: true }
  const overallForms = { wave: WAVE, spectrum: SPECTRUM }

  test('форма — только у выбранной строки волны или спектра; у дорожки, другого графика и без выбора — нет', () => {
    const wave = buildLanePanelSnapshot(input({ overallForms, selection: { kind: 'overall', graphId: 'wave' } }))
    expect(wave.overallForm).toEqual({ kind: 'wave', snapshot: WAVE })
    expect(wave.form).toBeNull()
    const spectrum = buildLanePanelSnapshot(input({ overallForms, selection: { kind: 'overall', graphId: 'spectrum' } }))
    expect(spectrum.overallForm).toEqual({ kind: 'spectrum', snapshot: SPECTRUM })
    expect(buildLanePanelSnapshot(input({ overallForms, selection: { kind: 'lane', laneId: 1 } })).overallForm).toBeNull()
    expect(buildLanePanelSnapshot(input({ overallForms })).overallForm).toBeNull()
    // Хозяин без формы (поля нет или null) — формы нет.
    expect(buildLanePanelSnapshot(input({ selection: { kind: 'overall', graphId: 'wave' } })).overallForm).toBeNull()
    expect(buildLanePanelSnapshot(input({ overallForms: { wave: null, spectrum: null }, selection: { kind: 'overall', graphId: 'spectrum' } })).overallForm).toBeNull()
    expect(JSON.parse(JSON.stringify(wave))).toEqual(wave)
  })
})
