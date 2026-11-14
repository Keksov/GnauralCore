// ЗАМОК LNP2.1 (план lane-panel, LNP-D4, LNP-D8): ПРИМЕНИТЕЛЬ ДЕЙСТВИЙ ПАНЕЛИ «ДОРОЖКИ» И ПРАВИЛА «АУДИО-ГРАФИКОВ».
//
// Что запирается:
//   * каждое действие → ровно ожидаемые вызовы сеттеров (фейки пишут журнал); set-действия поверх уже установленного
//     значения — ничего (VF-D7: действие из отсоединённого окна может прийти дважды); действие по исчезнувшей дорожке —
//     ничего;
//   * правила соло-графиков (вынесены из TracksPanel, LS4.2/LS5.3/LS-D16) — тем же планом, что делал TracksPanel;
//   * таблица покрывает КАЖДЫЙ вид действия — новый вид без строки здесь краснит проверку полноты;
//   * настоящие gtracks и общие графики подходят под структурные контексты применителя (проверка типов теста).
import { describe, expect, test } from 'bun:test'

import { applyLanePanelAction, type LanePanelActionContext, type LanePanelGtracksApi, type LanePanelLaneState, type LanePanelOverallApi } from './lane-panel-actions'
import type { LanePanelAction } from './lane-panel-model'
import { laneSoloGraphsShown, laneSoloHiddenParts, planLaneSoloGraphsShown, planLaneSoloPart } from './lane-solo-graphs'
import type { useSharedGtrackLanes } from './use-gtrack-lanes'
import type { useOverallGraphs } from './use-overall-graphs'

// Проверка типов (vue-tsc, проход тестов): контексты применителя — подмножество настоящих API.
type Assert<T extends true> = T
export type GtracksFits = Assert<ReturnType<typeof useSharedGtrackLanes> extends LanePanelGtracksApi ? true : false>
export type OverallFits = Assert<ReturnType<typeof useOverallGraphs> extends LanePanelOverallApi ? true : false>

const LANES: Record<number, LanePanelLaneState> = {
  1: { voiceIds: [1, 2], folded: false, soloMode: 'off', soloWaveHidden: false, soloSpectrumHidden: false },
  2: { voiceIds: [3], folded: true, soloMode: 'wave', soloWaveHidden: true, soloSpectrumHidden: false },
  3: { voiceIds: [], folded: false, soloMode: 'off', soloWaveHidden: false, soloSpectrumHidden: false },
}

function harness(aNewLaneId = 42): { ctx: LanePanelActionContext; calls: unknown[][] } {
  const calls: unknown[][] = []
  const rec = (aName: string) => (...aArgs: unknown[]): void => { calls.push([aName, ...aArgs]) }
  const gtracks: LanePanelGtracksApi = {
    setLaneHidden: rec('setLaneHidden'),
    toggleLaneFolded: rec('toggleLaneFolded'),
    setVoiceInMix: rec('setVoiceInMix'),
    addLaneForVoice: (aVoiceId: number): number => { calls.push(['addLaneForVoice', aVoiceId]); return aNewLaneId },
    toggleLaneVoice: rec('toggleLaneVoice'),
    setLaneSolo: rec('setLaneSolo'),
    setLaneSoloGraphHidden: rec('setLaneSoloGraphHidden'),
    setLaneSoloInline: rec('setLaneSoloInline'),
    setLaneCurvesHidden: rec('setLaneCurvesHidden'),
    toggleLaneMode: rec('toggleLaneMode'),
    setLaneBeatBand: rec('setLaneBeatBand'),
    setLaneBalanceBand: rec('setLaneBalanceBand'),
    setLaneClipBand: rec('setLaneClipBand'),
    setLaneClipStrip: rec('setLaneClipStrip'),
    setLaneAudioView: rec('setLaneAudioView'),
    setLaneSoloWaveScale: rec('setLaneSoloWaveScale'),
    setLaneColor: rec('setLaneColor'),
    fixPreparseVoice: (aVoiceId: number): boolean => { calls.push(['fixPreparseVoice', aVoiceId]); return aVoiceId !== 0 },
    mergeAllIntoOneLane: rec('mergeAllIntoOneLane'),
    spreadPerVoiceLanes: rec('spreadPerVoiceLanes'),
    showAllModesPerVoice: rec('showAllModesPerVoice'),
    allModesOneLanePerVoice: rec('allModesOneLanePerVoice'),
    setAllLanesMode: rec('setAllLanesMode'),
    setAllLanesHidden: rec('setAllLanesHidden'),
  }
  const ctx: LanePanelActionContext = {
    gtracks,
    overall: { setHidden: rec('overall.setHidden'), setFolded: rec('overall.setFolded') },
    isGnaural: true,
    laneState: (aId) => LANES[aId] ?? null,
    setVoicesMuted: rec('setVoicesMuted'),
    setVoiceColor: rec('setVoiceColor'),
    closePanel: rec('closePanel'),
    removeLane: rec('removeLane'),
    removeVoiceOfLane: rec('removeVoiceOfLane'),
    seedLaneAutoWindow: rec('seedLaneAutoWindow'),
    select: rec('select'),
    onFixed: rec('onFixed'),
    applyWaveformForm: rec('applyWaveformForm'),
    applySpectrumForm: rec('applySpectrumForm'),
  }
  return { ctx, calls }
}

// [действие, ожидаемые вызовы]. Каждый вид действия — хотя бы одна строка (проверка полноты ниже).
const CASES: ReadonlyArray<readonly [LanePanelAction, unknown[][]]> = [
  // LNP4.2: жесты встроенных форм общих графиков уходят хозяину как есть.
  [{ kind: 'waveform-form', action: { kind: 'set-scale', scope: 'both', value: 'db' } }, [['applyWaveformForm', { kind: 'set-scale', scope: 'both', value: 'db' }]]],
  [{ kind: 'spectrum-form', action: { kind: 'set-link', value: false } }, [['applySpectrumForm', { kind: 'set-link', value: false }]]],
  [{ kind: 'select', selection: { kind: 'lane', laneId: 2 } }, [['select', { kind: 'lane', laneId: 2 }]]],
  [{ kind: 'set-lane-hidden', laneId: 1, hidden: true }, [['setLaneHidden', 1, true]]],
  [{ kind: 'set-lane-folded', laneId: 1, folded: true }, [['toggleLaneFolded', 1]]],
  [{ kind: 'set-lane-folded', laneId: 2, folded: true }, []], // уже свёрнута — тогл не зовётся
  [{ kind: 'set-lane-folded', laneId: 99, folded: true }, []], // дорожки нет
  [{ kind: 'set-lane-muted', laneId: 1, muted: true }, [['setVoicesMuted', [1, 2], true]]],
  [{ kind: 'set-lane-muted', laneId: 3, muted: true }, []], // пустая дорожка — глушить нечего
  [{ kind: 'set-lane-in-mix', laneId: 1, inMix: false }, [['setVoiceInMix', 1, false], ['setVoiceInMix', 2, false]]],
  [{ kind: 'set-overall-hidden', graphId: 'score', hidden: false }, [['overall.setHidden', 'score', false]]],
  [{ kind: 'set-overall-folded', graphId: 'wave', folded: true }, [['overall.setFolded', 'wave', true]]],
  [{ kind: 'add-lane-for-voice', voiceId: 4 }, [['addLaneForVoice', 4], ['select', { kind: 'lane', laneId: 42 }]]],
  // Спектр включён на дорожке без соло: режим + снятие скрытия слота + посев авто-окна (SA3.1).
  [{ kind: 'toggle-solo-part', laneId: 1, part: 'spectrum', on: true },
    [['setLaneSolo', 1, 'spectrum'], ['setLaneSoloGraphHidden', 1, 'spectrum', false], ['seedLaneAutoWindow', 1]]],
  // Волна выключена — только режим.
  [{ kind: 'toggle-solo-part', laneId: 2, part: 'wave', on: false }, [['setLaneSolo', 2, 'off']]],
  // «Отображать графики» у дорожки с волной — флаг её слота.
  [{ kind: 'set-graphs-shown', laneId: 2, value: true }, [['setLaneSoloGraphHidden', 2, 'wave', false]]],
  // …у дорожки без соло включение сеет волну (LS-D16), выключение — ничего.
  [{ kind: 'set-graphs-shown', laneId: 1, value: true }, [['setLaneSolo', 1, 'wave'], ['setLaneSoloGraphHidden', 1, 'wave', false]]],
  [{ kind: 'set-graphs-shown', laneId: 1, value: false }, []],
  [{ kind: 'set-solo-inline', laneId: 2, value: true }, [['setLaneSoloInline', 2, true]]],
  [{ kind: 'set-curves-shown', laneId: 2, value: false }, [['setLaneCurvesHidden', 2, true]]],
  [{ kind: 'toggle-mode', laneId: 1, mode: 'volume', on: true }, [['toggleLaneMode', 1, 'volume', true]]],
  [{ kind: 'set-beat-band', laneId: 1, value: true }, [['setLaneBeatBand', 1, true]]],
  [{ kind: 'set-balance-band', laneId: 1, value: false }, [['setLaneBalanceBand', 1, false]]],
  [{ kind: 'set-clip-band', laneId: 1, value: true }, [['setLaneClipBand', 1, true]]],
  [{ kind: 'set-clip-strip', laneId: 1, value: false }, [['setLaneClipStrip', 1, false]]],
  // LNP5.3 (LNP-D24): жест аудиоформы — весь вид одним сеттером (режимы, капсулы и кривые — одной правкой).
  [{ kind: 'set-audio-view', laneId: 2, view: { clipView: 'blocks', balance: true } }, [['setLaneAudioView', 2, { clipView: 'blocks', balance: true }]]],
  // LNP5.5 (LNP-D25): шкала волны полосы — тем же сеттером, что диалог соло-волны.
  [{ kind: 'set-solo-wave-scale', laneId: 2, value: 'db' }, [['setLaneSoloWaveScale', 2, 'db']]],
  // LCL1.2 (LCL-D3): свой цвет полосы — значение и сброс одним сеттером.
  [{ kind: 'set-lane-color', laneId: 2, color: '#123456' }, [['setLaneColor', 2, '#123456']]],
  [{ kind: 'set-lane-color', laneId: 1, color: null }, [['setLaneColor', 1, null]]],
  [{ kind: 'set-lane-voice', laneId: 1, voiceId: 3, inLane: true }, [['toggleLaneVoice', 1, 3]]],
  [{ kind: 'set-lane-voice', laneId: 1, voiceId: 2, inLane: true }, []], // уже в дорожке
  [{ kind: 'set-lane-voice', laneId: 1, voiceId: 2, inLane: false }, [['toggleLaneVoice', 1, 2]]],
  [{ kind: 'remove-lane', laneId: 2 }, [['removeLane', 2]]],
  [{ kind: 'remove-voice', laneId: 2 }, [['removeVoiceOfLane', 2]]],
  [{ kind: 'set-voice-muted', voiceId: 3, muted: false }, [['setVoicesMuted', [3], false]]],
  // LCL1.3 (LCL-D4): цвет голоса — патч voiceState у хозяина, как mute; значение всегда цвет (сброс уже стал цветом палитры).
  [{ kind: 'set-voice-color', voiceId: 3, color: '#123456' }, [['setVoiceColor', 3, '#123456']]],
  // LCL1.7 (LCL-D9): крестик формы закрывает панель — тем же состоянием, что кнопка тулбара.
  [{ kind: 'close-panel' }, [['closePanel']]],
  [{ kind: 'set-voice-in-mix', voiceId: 3, inMix: true }, [['setVoiceInMix', 3, true]]],
  [{ kind: 'fix-preparse', voiceId: 5 }, [['fixPreparseVoice', 5], ['onFixed']]],
  [{ kind: 'fix-preparse', voiceId: 0 }, [['fixPreparseVoice', 0]]], // не зафиксировалось — без уведомления
  [{ kind: 'merge-all' }, [['mergeAllIntoOneLane']]],
  [{ kind: 'spread-all' }, [['spreadPerVoiceLanes']]],
  [{ kind: 'show-all-modes' }, [['showAllModesPerVoice']]],
  [{ kind: 'show-all-modes-stacked' }, [['allModesOneLanePerVoice']]],
  [{ kind: 'set-all-mode', mode: 'beat' }, [['setAllLanesMode', 'beat']]],
  [{ kind: 'set-all-hidden', hidden: true }, [['setAllLanesHidden', true]]],
]

describe('LNP2.1: applyLanePanelAction', () => {
  for (const [action, expected] of CASES) {
    test(`${JSON.stringify(action)} → ${expected.length === 0 ? 'ничего' : expected.map((aCall) => aCall[0]).join(', ')}`, () => {
      const { ctx, calls } = harness()
      applyLanePanelAction(action, ctx)
      expect(calls).toEqual(expected)
    })
  }

  test('таблица покрывает каждый вид действия', () => {
    // Список видов — из самого типа: объект с ключом на каждый вид не скомпилируется, если вид добавят без строки.
    const KINDS: Record<LanePanelAction['kind'], true> = {
      'select': true, 'set-lane-hidden': true, 'set-lane-folded': true, 'set-lane-muted': true, 'set-lane-in-mix': true,
      'set-overall-hidden': true, 'set-overall-folded': true, 'add-lane-for-voice': true, 'toggle-solo-part': true,
      'set-solo-inline': true, 'set-graphs-shown': true, 'set-curves-shown': true, 'toggle-mode': true, 'set-beat-band': true,
      'set-balance-band': true, 'set-clip-band': true, 'set-clip-strip': true, 'set-audio-view': true, 'set-solo-wave-scale': true, 'set-lane-color': true, 'set-lane-voice': true, 'remove-lane': true,
      'remove-voice': true, 'set-voice-muted': true, 'set-voice-color': true, 'close-panel': true, 'set-voice-in-mix': true, 'fix-preparse': true, 'merge-all': true,
      'spread-all': true, 'show-all-modes': true, 'show-all-modes-stacked': true, 'set-all-mode': true, 'set-all-hidden': true,
      'waveform-form': true, 'spectrum-form': true,
    }
    expect(new Set<string>(CASES.map(([aAction]) => aAction.kind))).toEqual(new Set<string>(Object.keys(KINDS)))
  })
})

describe('LNP2.1: правила «Аудио-графиков» (вынесены из TracksPanel)', () => {
  const base = { voiceIds: [1], soloWaveHidden: false, soloSpectrumHidden: false }

  test('показаны ли графики и какие чипы читаются выключенными', () => {
    expect(laneSoloGraphsShown({ ...base, soloMode: 'off' }, true)).toBe(false)
    expect(laneSoloGraphsShown({ ...base, soloMode: 'both', soloWaveHidden: true }, true)).toBe(true)
    expect(laneSoloGraphsShown({ ...base, soloMode: 'both', soloWaveHidden: true, soloSpectrumHidden: true }, true)).toBe(false)
    expect(laneSoloGraphsShown({ ...base, soloMode: 'wave' }, false)).toBe(false) // не расписание — соло нет
    expect(laneSoloGraphsShown({ ...base, voiceIds: [], soloMode: 'wave' }, true)).toBe(false) // пустая дорожка
    // Устаревший флаг спектра не гасит чип, пока спектра нет (LS5.3).
    expect(laneSoloHiddenParts({ ...base, soloMode: 'wave', soloSpectrumHidden: true }, true)).toEqual([])
    expect(laneSoloHiddenParts({ ...base, soloMode: 'overlay', soloSpectrumHidden: true }, true)).toEqual(['spectrum', 'overlay'])
  })

  test('план чипа и флажка', () => {
    expect(planLaneSoloPart({ ...base, soloMode: 'spectrum' }, 'overlay', true)).toEqual([
      { kind: 'set-solo', mode: 'overlay' }, { kind: 'set-slot-hidden', slot: 'spectrum', hidden: false }, { kind: 'seed-auto-window' },
    ])
    expect(planLaneSoloPart({ ...base, soloMode: 'off' }, 'wave', true)).toEqual([
      { kind: 'set-solo', mode: 'wave' }, { kind: 'set-slot-hidden', slot: 'wave', hidden: false },
    ])
    expect(planLaneSoloGraphsShown({ ...base, soloMode: 'both' }, false, true)).toEqual([
      { kind: 'set-slot-hidden', slot: 'wave', hidden: true }, { kind: 'set-slot-hidden', slot: 'spectrum', hidden: true },
    ])
  })
})
