// lane-panel LNP2.1 (LNP-D4, LNP-D8): единственное отображение LanePanelAction → состояние. Одна функция для окна
// (адаптер панели в окне, меню-глаз трекбара — LNP2.2) и для родителя отсоединённого окна, как
// `track-list-actions.ts` у «Списка треков». Подтверждения (зафиксировать preparse, удалить голос) уже решены тем
// адаптером, что поймал жест, — здесь только побочные действия.
//
// Зависимости описаны структурно, а не типами композаблов: применитель проверяется на фейках и не тянет Vue/Pinia.
// То, что умеет только хозяин (mute — через страницу с записью хвоста правок, F-0037; удаление дорожки — с тостом
// отмены; удаление голоса — с вопросом страницы; посев авто-окна — с частотой дискретизации и общим окном), приходит
// крючками контекста.
import { planLaneSoloGraphsShown, planLaneSoloPart, type LaneSoloGraphsInput, type LaneSoloOp } from './lane-solo-graphs'
import type { LanePanelAction, LanePanelSelection } from './lane-panel-model'
import type { WaveformFormAction, WaveformScale } from './waveform-form-model'
import type { OverridesAction } from './overall-spectrum-overrides-model'
import type { GTrackMode } from './gtrack-render'
import type { GTrackSoloMode } from './use-gtrack-lanes'
import type { LaneAudioView } from './lane-audio-view'

/** Текущее состояние дорожки, нужное set-действиям (умолчания подставлены) — у gtracks это сырые `lanes`. */
export interface LanePanelLaneState extends LaneSoloGraphsInput {
  readonly folded: boolean
}

export interface LanePanelGtracksApi {
  readonly setLaneHidden: (laneId: number, hidden: boolean) => void
  readonly toggleLaneFolded: (laneId: number) => void
  readonly setVoiceInMix: (voiceId: number, inMix: boolean) => void
  /** LNP2.3: дорожка из одного голоса в режиме по голосу (PCV-D16) — как её создавал глаз голоса. */
  readonly addLaneForVoice: (voiceId: number) => number
  readonly toggleLaneVoice: (laneId: number, voiceId: number) => void
  readonly setLaneSolo: (laneId: number, mode: GTrackSoloMode) => void
  readonly setLaneSoloGraphHidden: (laneId: number, slot: 'wave' | 'spectrum', hidden: boolean) => void
  readonly setLaneSoloInline: (laneId: number, inline: boolean) => void
  readonly setLaneCurvesHidden: (laneId: number, hidden: boolean) => void
  readonly toggleLaneMode: (laneId: number, mode: GTrackMode, on: boolean) => void
  readonly setLaneBeatBand: (laneId: number, on: boolean) => void
  readonly setLaneBalanceBand: (laneId: number, on: boolean) => void
  readonly setLaneClipBand: (laneId: number, on: boolean) => void
  readonly setLaneClipStrip: (laneId: number, on: boolean) => void
  /** LNP-D24: вид аудиополосы — режимы, капсулы и кривые одной правкой. */
  readonly setLaneAudioView: (laneId: number, view: LaneAudioView) => void
  /** LNP-D25: шкала соло-волны полосы — тот же сеттер, что у диалога соло-волны. */
  readonly setLaneSoloWaveScale: (laneId: number, scale: WaveformScale) => void
  /** LCL-D3: свой цвет полосы; null — не задан. */
  readonly setLaneColor: (laneId: number, color: string | null) => void
  readonly fixPreparseVoice: (voiceId: number) => boolean
  readonly mergeAllIntoOneLane: () => void
  readonly spreadPerVoiceLanes: () => void
  readonly showAllModesPerVoice: () => void
  readonly allModesOneLanePerVoice: () => void
  readonly setAllLanesMode: (mode: GTrackMode) => void
  readonly setAllLanesHidden: (hidden: boolean) => void
}

export interface LanePanelOverallApi {
  readonly setHidden: (graphId: string, hidden: boolean) => void
  readonly setFolded: (graphId: string, folded: boolean) => void
}

export interface LanePanelActionContext {
  readonly gtracks: LanePanelGtracksApi
  readonly overall: LanePanelOverallApi
  readonly isGnaural: boolean
  /** Состояние дорожки по id; нет такой — `null` (действие по исчезнувшей дорожке — ничего). */
  readonly laneState: (laneId: number) => LanePanelLaneState | null
  /** Mute — свойство голоса: через страницу, одной пачкой (BK8a; страница сначала пишет хвост правок, PW5.6b). */
  readonly setVoicesMuted: (voiceIds: readonly number[], muted: boolean) => void
  /** LCL-D4: цвет голоса — свойство голоса, тем же путём через страницу, что mute (патч voiceState). */
  readonly setVoiceColor: (voiceId: number, color: string) => void
  /** LCL-D9: закрыть панель «Параметры полос» — то же состояние, что у кнопки тулбара (отсоединённое окно — вместе с ней). */
  readonly closePanel: () => void
  /** GT10.44: полное удаление дорожки — с тостом «Отменить» у хозяина. */
  readonly removeLane: (laneId: number) => void
  /** NP-D13: «Удалить голос» дорожки — кого удалять и вопрос ведёт хозяин. */
  readonly removeVoiceOfLane: (laneId: number) => void
  /** SA3.1 (SA-D7): разовый посев авто-окна БПФ при появлении спектра у дорожки. */
  readonly seedLaneAutoWindow: (laneId: number) => void
  /** Выбор строки панели (синглтон `lane-panel-selection.ts`). */
  readonly select: (selection: LanePanelSelection | null) => void
  /** После удачного fixPreparseVoice — уведомлять ли, решает вызывающий. */
  readonly onFixed?: () => void
  /** LNP4.2: применить жест формы общей волны (значения — у вкладки, LNP-D23). Нет — у хозяина формы нет. */
  readonly applyWaveformForm?: (action: WaveformFormAction) => void
  /** LNP4.2: применить жест формы общего спектра (сторы «Параметров» спектра). */
  readonly applySpectrumForm?: (action: OverridesAction) => void
}

function runSoloOps(aCtx: LanePanelActionContext, aLaneId: number, aOps: readonly LaneSoloOp[]): void {
  for (const op of aOps) {
    if (op.kind === 'set-solo') aCtx.gtracks.setLaneSolo(aLaneId, op.mode)
    else if (op.kind === 'set-slot-hidden') aCtx.gtracks.setLaneSoloGraphHidden(aLaneId, op.slot, op.hidden)
    else aCtx.seedLaneAutoWindow(aLaneId)
  }
}

export function applyLanePanelAction(aAction: LanePanelAction, aCtx: LanePanelActionContext): void {
  const g = aCtx.gtracks
  switch (aAction.kind) {
    case 'select':
      aCtx.select(aAction.selection)
      return
    case 'set-lane-hidden':
      g.setLaneHidden(aAction.laneId, aAction.hidden)
      return
    case 'set-lane-folded': {
      // У gtracks только тогл; set-семантика — здесь, по текущему состоянию (VF-D7).
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null && lane.folded !== aAction.folded) g.toggleLaneFolded(aAction.laneId)
      return
    }
    case 'set-lane-muted': {
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null && lane.voiceIds.length > 0) aCtx.setVoicesMuted(lane.voiceIds, aAction.muted)
      return
    }
    case 'set-lane-in-mix': {
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null) for (const voiceId of lane.voiceIds) g.setVoiceInMix(voiceId, aAction.inMix)
      return
    }
    case 'set-overall-hidden':
      aCtx.overall.setHidden(aAction.graphId, aAction.hidden)
      return
    case 'set-overall-folded':
      aCtx.overall.setFolded(aAction.graphId, aAction.folded)
      return
    case 'add-lane-for-voice': {
      // LNP-D3: «+ дорожка» у голоса без дорожки — его дорожка с режимом по голосу (у PCM — «Клипы», PCV-D16), тем же
      // сеттером, каким её создавал глаз голоса в «Списке треков». Пустая addLane() дала бы общий режим умолчания.
      const laneId = g.addLaneForVoice(aAction.voiceId)
      aCtx.select({ kind: 'lane', laneId })
      return
    }
    case 'toggle-solo-part': {
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null) runSoloOps(aCtx, aAction.laneId, planLaneSoloPart(lane, aAction.part, aAction.on))
      return
    }
    case 'set-graphs-shown': {
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null) runSoloOps(aCtx, aAction.laneId, planLaneSoloGraphsShown(lane, aAction.value, aCtx.isGnaural))
      return
    }
    case 'set-solo-inline':
      g.setLaneSoloInline(aAction.laneId, aAction.value)
      return
    case 'set-curves-shown':
      g.setLaneCurvesHidden(aAction.laneId, !aAction.value)
      return
    case 'toggle-mode':
      g.toggleLaneMode(aAction.laneId, aAction.mode, aAction.on)
      return
    case 'set-beat-band':
      g.setLaneBeatBand(aAction.laneId, aAction.value)
      return
    case 'set-balance-band':
      g.setLaneBalanceBand(aAction.laneId, aAction.value)
      return
    case 'set-clip-band':
      g.setLaneClipBand(aAction.laneId, aAction.value)
      return
    case 'set-clip-strip':
      g.setLaneClipStrip(aAction.laneId, aAction.value)
      return
    case 'set-audio-view':
      g.setLaneAudioView(aAction.laneId, aAction.view)
      return
    case 'set-solo-wave-scale':
      g.setLaneSoloWaveScale(aAction.laneId, aAction.value)
      return
    case 'set-lane-color':
      g.setLaneColor(aAction.laneId, aAction.color)
      return
    case 'set-lane-voice': {
      const lane = aCtx.laneState(aAction.laneId)
      if (lane !== null && lane.voiceIds.includes(aAction.voiceId) !== aAction.inLane) g.toggleLaneVoice(aAction.laneId, aAction.voiceId)
      return
    }
    case 'remove-lane':
      aCtx.removeLane(aAction.laneId)
      return
    case 'remove-voice':
      aCtx.removeVoiceOfLane(aAction.laneId)
      return
    case 'set-voice-muted':
      aCtx.setVoicesMuted([aAction.voiceId], aAction.muted)
      return
    case 'set-voice-color':
      aCtx.setVoiceColor(aAction.voiceId, aAction.color)
      return
    case 'close-panel':
      aCtx.closePanel()
      return
    case 'set-voice-in-mix':
      g.setVoiceInMix(aAction.voiceId, aAction.inMix)
      return
    case 'fix-preparse':
      if (g.fixPreparseVoice(aAction.voiceId)) aCtx.onFixed?.()
      return
    case 'merge-all':
      g.mergeAllIntoOneLane()
      return
    case 'spread-all':
      g.spreadPerVoiceLanes()
      return
    case 'show-all-modes':
      g.showAllModesPerVoice()
      return
    case 'show-all-modes-stacked':
      g.allModesOneLanePerVoice()
      return
    case 'set-all-mode':
      g.setAllLanesMode(aAction.mode)
      return
    case 'set-all-hidden':
      g.setAllLanesHidden(aAction.hidden)
      return
    case 'waveform-form':
      aCtx.applyWaveformForm?.(aAction.action)
      return
    case 'spectrum-form':
      aCtx.applySpectrumForm?.(aAction.action)
      return
  }
}
