// GT2.2 — lane management for the gtrack editor. Builds a GTrackModel from the current .gnaural
// schedule and manages the set of editor lanes (each shows one or more voices under a display
// mode). Config (which voices, which mode, order, hidden) persists per file. Kept in a composable
// so AudioPage only renders + delegates.

import { computed, customRef, effectScope, getCurrentScope, inject, isRef, nextTick, onScopeDispose, provide, ref, shallowRef, watch, type ComputedRef, type EffectScope, type InjectionKey, type Ref, type ShallowRef } from 'vue'

import type { AudioFileKind, GnauralScheduleData, ProjectUndoLogBranch, ProjectUndoLogChainResponse, ProjectUndoLogCommit, ProjectUndoLogCommitInput, ProjectUndoLogGcPolicy } from '../protocol'

import { audioApi } from '../audio-api'
import { useAudioStore, type EditorTab } from '../stores/audio'
import { isSameProjectPath, projectPathKey } from './project-name-rules'
import { backgroundKeepsPanel, backgroundTabMode, useBackgroundTabMode } from './background-tab-mode'
import { takeJournalWipeOnOpen } from './journal-wipe-on-open'
import { GTrackModel, SCHEDULE_META_FIELDS, clampPointTime, createGTrackHistory, normalizeScheduleData, sameScheduleContent, scheduleContentSignature, trimUndoJournal, type GTrackPoint, type GTrackRebaseReport, type GTrackSchedule, type GTrackScheduleMeta, type GTrackUndoJournal, type GTrackUndoStep, type GTrackVoice, type GTrackVoiceDuplicateOverrides, type GTrackVoiceLaneRef,type GTrackVoiceLaneSnapshot, type GTrackVoiceSpec } from './gtrack-model'
import { useUndoJournalSettings } from './use-undo-journal-settings'
import { GTRACK_MODES, pointValue, valuePatchForMode, voicePlottedInMode, type GTrackBaseScale, type GTrackMode } from './gtrack-render'
import { extractVoiceBlockLine, findPreparseVoiceIds, patchGnauralXml } from './gtrack-xml'
import { applyEndClickFix, applyLoopClickFix, applyLoopClickFixReverse, applyZeroRunFix, clipUnloadableDiagnostics, filterIgnored, isGTrackLintRule, lintSchedule, mergeDiagnostics, type ClipEntryLike, type GTrackDiagnostic, type GTrackLintIgnore, type GTrackLintRule } from './gtrack-lint'
import { getClipSummaryStore } from './clip-summary-store'
import { mergeStoredSettings, type SpectrogramSettings } from './spectrogram-settings'
import { PCM_TYPE_INDEX } from './voice-types'
import { pointTimeWithinEngineLimit } from './voice-duration-limit'
import { applyLaneAudioView, giveClipsToNewAudioLanes, laneIsAudioOnly, laneModesShowClips, type LaneAudioView } from './lane-audio-view'
import {
  appendProjectUndoLogNowFor,
  clearProjectUndoLogFor,
  deleteProjectUndoLogBranchFor,
  discardPendingUndoLogFor,
  flushPendingProjectWritesAwaited,
  flushProjectUndoLogFor,
  followProjectSection,
  queueProjectUndoLogCommitsFor,
  queueProjectUndoLogRefsFor,
  readProjectShadowFor,
  readProjectUndoLogBranchesFor,
  readProjectUndoLogChainFor,
  onProjectGone,
  onUndoLogAppendResult,
  UNDO_PUT_DEBOUNCE_MS,
  writeProjectSectionFor,
  writeProjectShadowFor,
  type SectionFollow,
  type SectionRead,
} from './use-project'
import {
  commitToStep,
  lastReplayReport,
  planExternalChangeAdoption,
  planUndoLogAdoption,
  snapshotSig,
  stepToCommitInput,
  undoLogHasEarlierHistory,
  unloggedWriteKind,
} from './undo-log-adoption'
import { canMergeBranch, planBranchMerge, resolveBranchMerge, type MergeChoice, type PlannedBranchMerge } from './undo-branch-merge'
import { perfLog, perfLogVerbose, perfNow, scheduleSize, visibilityInfo } from './perf-log'
import { clampFocus, focusAfterRemoval } from './lane-focus'
// NP5.6 (NP-D9): метка «этот путь родился из заготовки прямо сейчас». ОТДЕЛЬНЫМ модулем, а не
// переменной здесь: ставят её сторы старта и «Очистить», а импортировать ради этого весь слой
// дорожек (Vue, стор аудио, сеть, журнал) им было бы не за что. Значения раскладки тот модуль тоже
// не знает — оно приходит в него параметром (см. `gtrack-lanes-template.ts`).
import { isGtrackLanesTemplatePending, takeGtrackLanesTemplate } from './gtrack-lanes-template'
// NP6.1 (NP-D15): правило шага «Добавить после» — чистое и общее на все входы жеста.
import { addPointAfter as addPointAfterOp, type NewPointDefaults } from './point-table-ops'
// NP6.2 (NP-D14): правило режима Free Hand — какую кривую взял клик и что с ней делать. Тоже чистое.
import { curvePointAt, planFreeHandPoint } from './free-hand-point'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { resolveCurrentVoiceId } from './current-voice'
import { captureStepSelection, resolveStepSelection } from './step-selection'
import {
  laneRefsForVoice,
  lanesAfterLifecycleStep,
  lanesAfterVoiceRemoved,
  stepLifecycleVoices,
  type LifecycleSide,
} from './voice-lifecycle-lanes'
// NP5.5: секция `voiceState` ходит через СВОЙ модуль ввода-вывода — тот же, которым её пишет
// AudioPage. Второе место, знающее имя секции и порядок «прочитать, слить, записать», разошлось бы
// с первым молча.
import { applyVoiceStateLifecycle, type VoiceStateEntry } from './use-voice-state'
// NP7.6 (NP-D29): правило жизненного цикла для секции `mixExcluded` — двойник правила `voiceState`,
// чистый и запертый юнитами там же.
import { mixExcludedAfterLifecycleStep } from './voice-state-model'
// QF2 (F-0068, QF-D7): секции дорожек и микса помечены позицией журнала — форма и путь от пометки.
import {
  historyMovesBetween,
  journalPositionOf,
  readLanesSection,
  readMixSection,
  stampLanesSection,
  stampMixSection,
  voicesDisappearingOn,
  type LifecycleMove,
} from './lifecycle-section-stamp'
import { baseSharesPointIdentity, type IdentitySchedule } from './undo-log-sync'
import { journalDiag, journalTripwire, resetJournalTripwire, sigDiff } from './journal-diag'
// QF1 (F-0070, QF-D1): правило повтора отказавшей записи документа и плашки о ней — чистое, отдельно.
import {
  EXIT_BUSY_RETRY_BUDGET_MS,
  UnwrittenEditsError,
  describeWriteFailure,
  emitWriteRetryEvent,
  realWriteRetryClock,
  writeRetryDelayMs,
  writeRetryNoticeDue,
  type WriteFailure,
  type WriteFailureCause,
  type WriteRetryClock,
  type WriteRetryNotice,
} from './write-retry'
import { withDeltaIdMismatchReporter, type DeltaIdMismatchReporter, type GTrackVoiceProjectRecord } from './gtrack-model'
// NP2.4 (NP-D5): ключи-карты `Record<путь, …>` объявлены в отдельном чистом модуле — их читает ещё
// и перенос состояния при переименовании (per-path-storage.ts), и второй список литералов там
// разошёлся бы с этим файлом при первом же добавлении ключа.
import {
  GTRACK_LANES_KEY_NAME,
  GTRACK_LANE_SPECTRUM_KEY_NAME,
  GTRACK_LANE_SPECTRUM_RANGE_KEY_NAME,
  GTRACK_LANE_SPECTRUM_WINDOW_KEY_NAME,
  GTRACK_MIX_EXCLUDED_KEY_NAME,
} from './gtrack-storage-keys'
import { viewKey } from '../view-keys'
import { startPatientTimer } from '../../../HostKitCore/ui/app/patient-timer'
import { laneOwnColor } from './gtrack-voice-color'

/** Сколько выход и операция над файлом ждут уже идущую запись, прежде чем признать её зависшей. */
const SAVING_WAIT_MS = 2_000

// AH2.4 (AH-D14): focus-stop keys. A stop is either a lane or one of the two overall graphs, so the
// stack's focus order can mix them; TracksPanel builds the full ordered list.
export function laneFocusStop(aLaneId: number): string {
  return `lane:${aLaneId}`
}
export function laneIdOfFocusStop(aStop: string | null): number | null {
  if (aStop === null || !aStop.startsWith('lane:')) return null
  const id = Number(aStop.slice('lane:'.length))
  return Number.isFinite(id) ? id : null
}

/** VL5.1 (undo-versioned-log): a pre-window history row for the panel — a commit older than the
 *  in-memory undo window, living only in the log. Delta rows carry the mapped step (tooltips). */
// JF4.1 (JF-D3): track CAPTURE is gone. An open per-track editor used to OWN its track — the graph
// rendered and edited a staging copy, and nothing reached the project journal until «Применить».
// Since JF3.x every surface edits the one live model and every edit is a journal step, so the adapter
// (GTrackCaptureAdapter), the routing (editTarget/afterEdit), the render overlay and the
// mixed-selection refusal had no destination left but the live model — dead branches pretending to be
// a second mode. Removed with phase D.

export interface GTrackDeepUndoRow {
  readonly cid: string
  readonly type: 'delta' | 'snapshot' | 'meta'
  readonly kind: string
  readonly label: string
  readonly atMs: number
  readonly step: GTrackUndoStep | null
}

/** GT4.3/GT4.1 (GT-D17): per-lane solo audio of the lane's voice set — waveform, spectrum, both, or
 *  none. Rendered from a muted-others .gnaural render (also how audiofile/noise voices show audio). */
export type GTrackSoloMode = 'off' | 'wave' | 'spectrum' | 'both' | 'overlay'
// VS4.6 (owner): 'overlay' = «Волна+Спектр» — ONE combined graph, the wave drawn over the spectrum
// (the lane mirror of the overall 'overlay' view mode), unlike 'both' = two separate sub-graphs.
const SOLO_MODES: readonly GTrackSoloMode[] = ['off', 'wave', 'spectrum', 'both', 'overlay']

export interface GTrackLane {
  id: number
  voiceIds: number[]
  /** VS4.1 (owner phase 4): the CHECKED display modes — the lane renders one curve graph per mode,
   *  stacked (canonical GTRACK_MODES order). Empty = the lane is hidden from the stack (VS-D5). */
  modes: GTrackMode[]
  hidden: boolean
  /** VS4.1: per-mode graph heights (px); unset entries fall back to curveHeight (the legacy single
   *  curve height, kept as the seed/default). */
  modeHeights?: Partial<Record<GTrackMode, number>>
  /** GT4.3: show the solo audio of this lane's voices ('off' when absent). */
  soloMode?: GTrackSoloMode
  /** GT4.2 (GT-D17): true = solo audio UNDER the curves (inline underlay); false = below as a sub-lane. */
  soloInline?: boolean
  /** GT10.4 (owner req. 48): solo-wave colour + opacity so the wave stays distinguishable. */
  soloWaveColor?: string
  soloWaveOpacity?: number
  /** VS2.5 (VS-D4 rev 2): solo-wave amplitude scale — the lane reuses the overall waveform settings
   *  dialog (mono), whose form has lin/dB, so the lane stores it too. */
  soloWaveScale?: 'linear' | 'db'
  /** LCL-D1 (план lane-color): свой цвет полосы (#RRGGBB) — полоска, подпись, ручки, строка панели; кривые остаются
   *  цвета голосов. Нет поля — «не задан» (правило laneStripeColor, gtrack-voice-color.ts). */
  color?: string
  /** owner 2026-07-14: on a Base-freq lane, shade the binaural beat band (base ± beat/2), like the
   *  Schedule tab. Only rendered in 'base' mode. */
  beatBand?: boolean
  /** VB-D1 (owner 2026-07-17): on a Volume lane, shade the stereo-balance corridor [volL, volR] around
   *  the volume mean line V=(volL+volR)/2 (mirror of beatBand). Only rendered in 'volume' mode. */
  balanceBand?: boolean
  /** pcm-viz PCV-D5 (owner 2026-10-30, пп. 6–7 плана): on a Volume lane, draw the PCM clip capsules
   *  under the volume curve. TRI-STATE like spectrumAutoRange: `undefined` = «on when the lane holds a
   *  PCM voice» (resolveLaneClipBand), `false` = the owner's explicit off, `true` = explicit on. Never
   *  collapsed to `false` on restore — the balanceBand pattern would silently switch clips off on
   *  every stored layout. Only rendered in 'volume' mode. */
  clipBand?: boolean
  /** pcm-viz PCV-D15 («Полоса клипов»): a strip of clip blocks above the lane's graph stack, one row per
   *  PCM voice, in ANY mode. TRI-STATE like clipBand: `undefined` = the default of resolveLaneClipStrip
   *  («on when the lane holds a PCM voice AND a non-PCM one»), `false`/`true` = the owner's explicit
   *  choice. Never collapsed to `false` on restore. */
  clipStrip?: boolean
  /** GT11.5 (owner 2026-07-14): collapse this track's graphs (curve + solo wave/spectrum sub-lanes)
   *  down to just its header bar. Persisted per file. */
  folded?: boolean
  /** GT11.8 (owner 2026-07-14): individually hide the solo wave/spectrum SUB-graphs (their own eye
   *  button); restored from the track header eye (GT11.11). Distinct from soloMode (which sub-graphs
   *  the lane HAS) and from folded (collapses the whole track). */
  soloWaveHidden?: boolean
  soloSpectrumHidden?: boolean
  /** LS-D14 (owner 2026-08-14): hide the lane's SCHEDULE curves while keeping the track itself (its
   *  bar and its audio graphs) on screen — the «Gnaural расписание» checkbox of the eye's sub-form.
   *  Distinct from `modes` (WHICH curves the lane has, still remembered while hidden), from `folded`
   *  (collapses the whole track) and from `hidden` (drops the track from the stack). */
  curvesHidden?: boolean
  /** GT11.7 (owner 2026-07-14): per-graph heights (px). Each gtrack graph — the curve and its solo
   *  wave/spectrum sub-lanes — resizes independently (own handle); persisted per file. Unset = the
   *  derived default (curve = global lane height; wave 0.7x; spectrum 0.9x). */
  curveHeight?: number
  soloWaveHeight?: number
  soloSpectrumHeight?: number
  /** spectrum-auto-range SA2.0 (SA-D5): auto Y-range of the lane's solo spectrum. TRI-STATE on
   *  purpose: `undefined` means "enabled" (the feature default) and is resolved by
   *  isLaneSpectrumAutoRangeOn — NEVER via `=== true` (the restore convention for the other
   *  boolean lane flags), and never seeded into the stored lane (PR-D13: an absent key means
   *  the default applies). `false` is the owner's explicit off. */
  spectrumAutoRange?: boolean
}

/** new-project NP1.4 / NP-D9 (граница): раскладка НОВОЙ дорожки, которую получает добавленный
 *  голос. Композабл даёт общий параметр, конкретные значения (`modes: ['base','beat']`,
 *  `soloMode: 'off'`) передаёт шаг NP5.2 — умолчание, придуманное здесь, стало бы ровно тем
 *  значением, которого никто не может поменять (та же причина, по которой модель не изобретает
 *  умолчаний голоса, NP-D16).
 *
 *  NP5.6: тем же параметром приезжает и раскладка голоса ЗАГОТОВКИ — NP-D9 называет оба случая
 *  одной фразой, и значение у них одно (`NEW_VOICE_LANE`). Граница при этом не сдвинулась:
 *  композабл по-прежнему не знает, ЧТО в этой конфигурации, и умолчания ей не выдумывает. */
export interface GTrackNewLaneConfig {
  readonly modes: readonly GTrackMode[]
  readonly soloMode?: GTrackSoloMode
}

/** SA2.0: the resolver of the tri-state — absent field IS enabled. Gate every consumer through
 *  this helper; a bare `lane.spectrumAutoRange === true` would silently disable the feature on
 *  every stored lane. */
export function isLaneSpectrumAutoRangeOn(lane: Pick<GTrackLane, 'spectrumAutoRange'>): boolean {
  return lane.spectrumAutoRange !== false
}

/** GT3.1: a vertex reference within a lane. */
export interface GTrackPointRef {
  readonly voiceId: number
  readonly pointIndex: number
}
/** GT3.1: the globally-selected vertex (which lane + which point). */
export interface GTrackSelection extends GTrackPointRef {
  readonly laneId: number
}
/** GT3.2: payload emitted by GTrackView while dragging a vertex. */
export interface GTrackDragMove {
  readonly point: GTrackPointRef
  readonly timeSec: number
  readonly value: number
}
/** GT11.4: payload emitted by GTrackView while dragging a beat-band edge (base ± beat/2). */
export interface GTrackBeatDragMove {
  readonly point: GTrackPointRef
  readonly beatFreqHalf: number
}
/** VB2.1 (owner 2026-07-17): payload emitted by GTrackView while dragging a balance-corridor edge. */
export interface GTrackBalanceDragMove {
  readonly point: GTrackPointRef
  readonly balance: number
}

/** GT3.10 (GT-D16): point-drag behaviour — clamp within neighbours, or cross over them. */
export type GTrackPointDragMode = 'clamp' | 'crossover'

/** GT3.6: payload emitted by GTrackView when double-clicking a curve to add a point. */
export interface GTrackAddPoint {
  readonly voiceId: number
  readonly timeSec: number
}

/**
 * new-project NP6.2 (NP-D14): payload emitted by GTrackView on a SINGLE click while Free Hand is on.
 * The component has already answered the only question it can answer — WHICH voice's curve the click
 * chose (pixels are its business) — and hands over the (time, mode-value) under the cursor. Which
 * mode's axis that value belongs to the HOST knows, and passes on: the same split as 'drag-move'.
 */
export interface GTrackFreeHandPoint {
  readonly voiceId: number
  readonly timeSec: number
  readonly value: number
}

/**
 * new-project NP6.2 (NP-D14): чем кончился клик в режиме Free Hand.
 *  * `added` — точка добавлена (шаг журнала `point-insert`);
 *  * `before-first` / `on-point` — отказы ПРАВИЛА, и о них говорит статус-строка (NP-D14: «левее
 *    первой → отказ в статус-баре»);
 *  * `blocked` — жест не состоялся по причине, которая не про это место графика: модели нет либо
 *    голос заперт генератором (GT3.7, у него свой разговор «сделать редактируемым»).
 */
export type GTrackFreeHandOutcome = 'added' | 'before-first' | 'on-point' | 'blocked'

/** JF1.2 (JF-D9): a detected external change to the current file, awaiting the owner's arbitration. */
export interface GTrackFileConflict {
  readonly path: string
  /** The external schedule held back by buildModel; null when detected at save time (mtime moved). */
  readonly pendingData: GnauralScheduleData | null
}

export interface ResolvedGTrackLane {
  readonly id: number
  /** VS4.1: checked display modes in canonical order (may be empty — such a lane is not rendered). */
  readonly modes: readonly GTrackMode[]
  /** VS4.1: resolved per-mode graph heights (every checked mode has an entry). */
  readonly modeHeights: Readonly<Partial<Record<GTrackMode, number>>>
  readonly voiceIds: readonly number[]
  readonly voices: readonly GTrackVoice[]
  readonly soloMode: GTrackSoloMode
  readonly soloInline: boolean
  readonly soloWaveColor: string
  readonly soloWaveOpacity: number
  readonly soloWaveScale: 'linear' | 'db'
  /** LCL-D1: свой цвет полосы по форме, null — не задан. */
  readonly color: string | null
  readonly beatBand: boolean
  readonly balanceBand: boolean
  /** PCV-D5: the lane holds a PCM voice — only then does the «Клипы» row exist in its view menu. */
  readonly clipBandAvailable: boolean
  /** PCV-D5: the resolved «Клипы» switch (resolveLaneClipBand) — what the canvas gets. */
  readonly clipBand: boolean
  /** PCV-D15: the lane holds a PCM voice — only then does the «Полоса клипов» row exist in its view menu. */
  readonly clipStripAvailable: boolean
  /** PCV-D15: the resolved «Полоса клипов» switch (resolveLaneClipStrip) — whether the strip is drawn. */
  readonly clipStrip: boolean
  readonly folded: boolean
  readonly soloWaveHidden: boolean
  readonly soloSpectrumHidden: boolean
  /** LS-D14: the schedule curves are hidden, but the track stays on screen. */
  readonly curvesHidden: boolean
  readonly curveHeight: number
  readonly soloWaveHeight: number
  readonly soloSpectrumHeight: number
}

export interface StoredLane {
  id: number
  voiceIds: number[]
  /** Pre-VS4.1 single mode — still WRITTEN (modes[0]) for downgrade safety, READ as the fallback. */
  mode: string
  /** VS4.1: the checked display modes. */
  modes?: string[]
  modeHeights?: Record<string, number>
  hidden: boolean
  soloMode?: string
  soloInline?: boolean
  soloWaveColor?: string
  soloWaveOpacity?: number
  soloWaveScale?: string
  /** LCL-D1: written ONLY when set (an untouched lane seeds nothing, PR-D13). */
  color?: string
  beatBand?: boolean
  balanceBand?: boolean
  /** PCV-D5: tri-state mirror of GTrackLane.clipBand — written ONLY when set (absent = «on for PCM»). */
  clipBand?: boolean
  /** PCV-D15: tri-state mirror of GTrackLane.clipStrip — written ONLY when set (absent = the default). */
  clipStrip?: boolean
  folded?: boolean
  soloWaveHidden?: boolean
  soloSpectrumHidden?: boolean
  curvesHidden?: boolean
  curveHeight?: number
  soloWaveHeight?: number
  soloSpectrumHeight?: number
  /** SA2.0: tri-state mirror of GTrackLane.spectrumAutoRange — written ONLY when set (absent =
   *  default "enabled"; JSON.stringify drops undefined, so untouched lanes seed nothing). */
  spectrumAutoRange?: boolean
}

// NP2.4 (NP-D5): пять ключей-КАРТ `Record<путь, …>` объявлены теперь в gtrack-storage-keys.ts —
// вместе с их описаниями и с общим списком, по которому переименование переносит состояние на новый
// путь. Здесь за ними оставлены прежние короткие имена: места использования от переезда не меняются.
// GCY4.3 (GCY-D22): полное имя — хоста (`viewKey`, у MindWave побайтно прежнее `mindwave-gtrack-…`), и
// строится оно в момент обращения, внутри того же try, что и само обращение к localStorage.
const STORAGE_KEY = (): string => viewKey(GTRACK_LANES_KEY_NAME)
const STORAGE_SPECTRUM_KEY = (): string => viewKey(GTRACK_LANE_SPECTRUM_KEY_NAME)
const STORAGE_MIX_KEY = (): string => viewKey(GTRACK_MIX_EXCLUDED_KEY_NAME)
const STORAGE_SPECTRUM_RANGE_KEY = (): string => viewKey(GTRACK_LANE_SPECTRUM_RANGE_KEY_NAME)
const STORAGE_SPECTRUM_WINDOW_KEY = (): string => viewKey(GTRACK_LANE_SPECTRUM_WINDOW_KEY_NAME)
// А этот — НЕ карта и потому НЕ per-path: под ним лежит ОДНО число на редактор (setLaneHeight пишет
// `String(laneHeight.value)`), общее для всех документов. Переименовывать в нём нечего, поэтому он
// остаётся здесь и в список переноса не входит.
const STORAGE_HEIGHT_KEY = (): string => viewKey('gtrack-lane-height')
// project-store PR2.1 (PR-D11): the per-file lane state now lives in project sections; the
// localStorage keys above stay as a transition safety net + one-time migration seed.
const SECTION_LANES = 'gtrackLanes'
const SECTION_LANE_SPECTRUM = 'laneSpectrum'
const SECTION_MIX_EXCLUDED = 'mixExcluded'
// LP3.2 (LP-D10): скрытые пользователем диагностики линта — per file, per voice, per rule.
// Страховки в localStorage у секции НЕТ намеренно: данные новые, мигрировать нечего (PR-D13).
const SECTION_LINT_IGNORES = 'lintIgnores'
const SECTION_LANE_SPECTRUM_RANGE = 'laneSpectrumRange'
const SECTION_LANE_SPECTRUM_WINDOW = 'laneSpectrumWindow'

/** QF2 (QF-D7): какие следы шага жизненного цикла переигрывать (`applyLifecycleStep`). Жест и журнал
 *  в сеансе — все три; открытие — только секцию, чья пометка отстала, и никогда `voiceState`. */
type LifecycleTrace = 'lanes' | 'voiceState' | 'mix'
const LIFECYCLE_TRACE_ALL: ReadonlySet<LifecycleTrace> = new Set<LifecycleTrace>(['lanes', 'voiceState', 'mix'])
const LIFECYCLE_TRACE_LANES: ReadonlySet<LifecycleTrace> = new Set<LifecycleTrace>(['lanes'])
const LIFECYCLE_TRACE_MIX: ReadonlySet<LifecycleTrace> = new Set<LifecycleTrace>(['mix'])
/** Живой жест: дорожки он раскладывает сам (снимок ДО транзакции, вставка запланированной дорожки). */
const LIFECYCLE_TRACE_PROJECT: ReadonlySet<LifecycleTrace> = new Set<LifecycleTrace>(['voiceState', 'mix'])

/** SA2.1 (SA-D2 rev): per-lane manual Y-range — only the fields the owner actually entered.
 *  A present field beats the auto range for that field; an absent one lets auto (or the
 *  inherited settings) through. */
export interface LaneSpectrumRange {
  startHz?: number
  stopHz?: number
}

function sanitizeLaneSpectrumRange(raw: unknown): LaneSpectrumRange | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const out: LaneSpectrumRange = {}
  if (typeof o.startHz === 'number' && Number.isFinite(o.startHz) && o.startHz >= 0) out.startHz = o.startHz
  if (typeof o.stopHz === 'number' && Number.isFinite(o.stopHz) && o.stopHz > 0) out.stopHz = o.stopHz
  return out.startHz !== undefined || out.stopHz !== undefined ? out : null
}
const LANE_HEIGHT_DEFAULT = 120
const LANE_HEIGHT_MIN = 60
const LANE_HEIGHT_MAX = 600

/** SRW-D2/SRW-D3 (F-0031): пересадка идентификаторов больше не отчитывается успехом вслепую.
 *  Голос, чью раскладку наложить не удалось, — не «частичный успех»: ворота подписи выше уже
 *  доказали, что содержимое ровно то же самое, значит разошлись ЧИТАТЕЛЬ и ПИСАТЕЛЬ тождества, и
 *  дельты журнала адресуют точки, которых в модели нет. Пятнадцать дней это молчало, поэтому счёт
 *  «пересажено X из N» уходит в след ВСЕГДА, когда что-то не сошлось (QA-I19, QA-I37). */
function rebaseTook(aReport: GTrackRebaseReport, aWhere: string): boolean {
  if (!aReport.signatureMatched) return false
  if (aReport.skippedVoices > 0) {
    journalDiag(`${aWhere}: РАСКЛАДКА ТОЖДЕСТВА НЕ СОШЛАСЬ — голоса пропущены`, {
      skippedVoices: aReport.skippedVoices,
      voices: aReport.voices,
      points: `${aReport.rebasedPoints}/${aReport.totalPoints}`,
    })
    return false
  }
  if (aReport.idlessVoices > 0) {
    // Легаси-снимок без идентификаторов: пересаживать нечего, но и отказом это не является —
    // цельноголосые дельты такого журнала работают. Молчать всё равно нельзя.
    journalDiag(`${aWhere}: опора без идентификаторов точек`, {
      idlessVoices: aReport.idlessVoices,
      voices: aReport.voices,
    })
  }
  return true
}

/** PCV-D5: the lane holds a PCM (audiofile) voice — the «Клипы» row and capsules exist only then. */
export function laneHasPcmVoice(aVoices: readonly Pick<GTrackVoice, 'typeIndex'>[]): boolean {
  return aVoices.some((v) => v.typeIndex === PCM_TYPE_INDEX)
}

/** PCV-D5 (owner п. 7, «Включено для PCM»): the resolver of the tri-state — an ABSENT field is ON when
 *  the lane holds a PCM voice; only an explicit `false` turns clips off. A lane without a PCM voice has
 *  nothing to draw, whatever the field says. Gate every consumer through this helper. */
export function resolveLaneClipBand(
  aClipBand: boolean | undefined,
  aVoices: readonly Pick<GTrackVoice, 'typeIndex'>[],
): boolean {
  return aClipBand !== false && laneHasPcmVoice(aVoices)
}

/** PCV-D15 (owner п. 14: «на дорожке с тональным голосом режимы не меняются, но появляется полоса клипов») and
 *  PCV-D24 (п. 23, F-0117: «если убрать бинуриальный голос, то вместе с ним исчезает график pcm клипов, если выбраны
 *  клипы, то их нужно продолжать показывать»): the resolver of the «Полоса клипов» tri-state. An ABSENT field is ON
 *  when the lane holds a PCM voice AND either the lane is MIXED (a non-PCM voice too) or none of its modes shows the
 *  clips — no «Клипы» mode and no «Громкость» with the capsules (`aClipBand`, already resolved). The default follows
 *  what the lane SHOWS, not how it got there: unticking the tonal voice of a «База» lane leaves a PCM-only lane in
 *  «База» (PCM is not drawn there, PCV-D17) — its strip stays. An explicit value wins, but never `true` without a
 *  PCM voice (nothing to draw). Gate every consumer through this helper.
 *  lane-panel LNP-D24 (owner п. 15, 2026-11-14: «зачем такой дорожке Полоса клипов, когда она сам и есть полоса
 *  клипов?»): an AUDIO lane (every voice PCM) has no strip at all, whatever the field says — its clips are on its graph,
 *  and a composition change that leaves them nowhere gives it «Клипы» instead (giveClipsToNewAudioLanes). The field is
 *  kept: a tonal voice coming back makes it count again. So only a MIXED lane has the strip; absent there = on. */
export function resolveLaneClipStrip(
  aClipStrip: boolean | undefined,
  aVoices: readonly Pick<GTrackVoice, 'typeIndex'>[],
): boolean {
  if (!laneHasPcmVoice(aVoices) || laneIsAudioOnly(aVoices)) return false
  return aClipStrip ?? true
}

/** PCV-D25 + LNP-D24: what the lanes showed BEFORE a change of their voice sets — read by clipStripsShown(). */
interface LaneClipViewBefore {
  /** Lanes whose «Полоса клипов» resolved ON. */
  readonly strips: ReadonlySet<number>
  /** Per lane: was it an audio lane (every voice PCM). */
  readonly audioOnly: ReadonlyMap<number, boolean>
}

/**
 * PCV-D25 (п. 24, 2026-11-04, F-0117 повторно — снимок владельца: «Базовая частота + Частота биений + Громкость» с
 * Meditative и семью Nature-клипами; «Если сейчас убрать галочку и Meditave Voice, то область с PCM графиками (верх
 * скриншота) тоже пропадёт»). The default alone cannot keep the strip: on a PCM-only lane in «Громкость» the capsules
 * show the clips, so PCV-D24 resolves it OFF. The rule is the owner's — a strip that WAS SHOWN stays shown when the
 * lane's voice set changes: every lane in `aShownBefore` (strip resolved ON before the change) whose field is still
 * absent and whose strip now resolves OFF gets an explicit `clipStrip: true`. An explicit value is never touched; a
 * lane left without a PCM voice stays as it is (nothing to draw — the resolver gates it). Pure: the caller resolves.
 * LNP-D24: a lane that became an AUDIO lane has no strip at all (unavailable) — it is left alone here; its clips stay on
 * its graph through giveClipsToNewAudioLanes.
 */
export function keepShownClipStrips<TLane extends { readonly id: number; readonly clipStrip?: boolean }>(
  aAfter: readonly TLane[],
  aShownBefore: ReadonlySet<number>,
  aStripNow: (aLane: TLane) => { readonly available: boolean; readonly shown: boolean },
): TLane[] {
  return aAfter.map((lane) => {
    if (!aShownBefore.has(lane.id) || lane.clipStrip !== undefined) return lane
    const now = aStripNow(lane)
    return now.available && !now.shown ? { ...lane, clipStrip: true } : lane
  })
}

/**
 * pcm-viz PCV2.2 (PCV-D7): ВСЕ находки расписания = синхронный линт + находки стора сводок клипов.
 * Два computed, а не один: приход сводки меняет только второй, и `lintSchedule` (O(точек), перерисовка
 * бейджа) не пересчитывается. Второй источник только ЧИТАЕТ записи (`entryOf`) — просят сводки дорожки,
 * которые рисуют клипы (PCV-D14). `lint` подставляется в замке, чтобы поймать лишний пересчёт.
 */
export function composeScheduleDiagnostics(
  schedule: Ref<GTrackSchedule | null> | ShallowRef<GTrackSchedule | null>,
  entryOf: (path: string) => ClipEntryLike | undefined,
  lint: (schedule: GTrackSchedule) => GTrackDiagnostic[] = lintSchedule,
): ComputedRef<GTrackDiagnostic[]> {
  const syncDiagnostics = computed<GTrackDiagnostic[]>(() => {
    if (schedule.value === null) return []
    const perfStart = perfNow()
    const result = lint(schedule.value)
    perfLog('lintSchedule', perfStart, { ...scheduleSize(schedule.value), diagnostics: result.length })
    return result
  })
  const clipDiagnostics = computed<GTrackDiagnostic[]>(() =>
    schedule.value === null ? [] : clipUnloadableDiagnostics(schedule.value.voices, entryOf),
  )
  return computed<GTrackDiagnostic[]>(() => mergeDiagnostics(syncDiagnostics.value, clipDiagnostics.value))
}

function isTonal(voice: GTrackVoice): boolean {
  return voice.points.some((p) => p.baseFreq > 0)
}

/**
 * pcm-viz PCV2.8 (PCV-D16, owner п. 14): the mode of a lane the EDITOR creates on its own for these voices.
 * A lane of PCM voices ONLY opens in «Клипы»; otherwise the old rule stands — the first voice tonal →
 * «База», anything else (noise, a mix with a non-PCM voice) → «Громкость». `undefined` = a voice the model
 * no longer has (a stale id): it is not PCM, so the lane falls back to the old rule. One helper for every
 * creation path (`laneForVoice`, `defaultModeForVoice`, `defaultLaneConfig`, the re-seed on un-hide). It
 * is NOT used when stored layouts are read (`mapStoredLane`): a saved PCM lane in «Громкость» stays so.
 */
export function defaultModeForVoices(aVoices: readonly (GTrackVoice | undefined)[]): GTrackMode {
  const first = aVoices[0]
  if (first === undefined) return 'volume'
  if (aVoices.every((v) => v !== undefined && v.typeIndex === PCM_TYPE_INDEX)) return 'clips'
  return isTonal(first) ? 'base' : 'volume'
}

/**
 * PCV-D16: the modes of the «all modes» layouts (`showAllModesPerVoice`, `allModesOneLanePerVoice`) for ONE
 * voice, in canonical order — the ones that plot it (`voicePlottedInMode`): a PCM voice gets «Клипы»,
 * «Громкость», «Баланс» (no frequency graphs, PCV-D17); every other voice the four non-clips modes.
 */
export function allModesForVoice(aVoice: Pick<GTrackVoice, 'typeIndex'>): GTrackMode[] {
  return GTRACK_MODES.filter((m) => voicePlottedInMode(aVoice, m))
}

function loadAllStored(): Record<string, StoredLane[]> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY())
    const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, StoredLane[]>) : {}
  } catch {
    return {}
  }
}

function toMode(v: unknown): GTrackMode {
  return typeof v === 'string' && (GTRACK_MODES as readonly string[]).includes(v) ? (v as GTrackMode) : 'base'
}
/** VS4.1: sanitize stored per-mode heights (junk-tolerant, numbers only). */
function sanitizeModeHeights(v: unknown): Partial<Record<GTrackMode, number>> | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const out: Partial<Record<GTrackMode, number>> = {}
  for (const m of GTRACK_MODES) {
    const h = (v as Record<string, unknown>)[m]
    if (typeof h === 'number' && Number.isFinite(h)) out[m] = h
  }
  return Object.keys(out).length > 0 ? out : undefined
}
/** VS4.1: sanitize a stored modes list; falls back to the legacy single `mode` field. */
function toModes(v: unknown, legacyMode: unknown): GTrackMode[] {
  if (Array.isArray(v)) {
    const valid = GTRACK_MODES.filter((m) => v.includes(m))
    if (valid.length > 0 || v.length === 0) return valid // an explicit [] means "hidden by modes"
  }
  return [toMode(legacyMode)]
}

/** SA2.0: per-lane persistence projection, extracted pure so the restore convention is unit-testable.
 *  Tri-state flags (spectrumAutoRange) are written ONLY when set — JSON.stringify drops the
 *  undefined key, so untouched lanes seed nothing into the project section (PR-D13). */
export function storedLaneSnapshot(l: GTrackLane): StoredLane {
  return {
    id: l.id,
    voiceIds: l.voiceIds.slice(),
    mode: l.modes[0] ?? 'base',
    modes: l.modes.slice(),
    modeHeights: l.modeHeights === undefined ? undefined : { ...l.modeHeights },
    hidden: l.hidden,
    soloMode: l.soloMode ?? 'off',
    soloInline: l.soloInline ?? false,
    soloWaveColor: l.soloWaveColor,
    soloWaveOpacity: l.soloWaveOpacity,
    soloWaveScale: l.soloWaveScale,
    color: l.color,
    beatBand: l.beatBand ?? false,
    balanceBand: l.balanceBand ?? false,
    clipBand: l.clipBand,
    clipStrip: l.clipStrip,
    folded: l.folded ?? false,
    soloWaveHidden: l.soloWaveHidden ?? false,
    soloSpectrumHidden: l.soloSpectrumHidden ?? false,
    curvesHidden: l.curvesHidden ?? false,
    curveHeight: l.curveHeight,
    soloWaveHeight: l.soloWaveHeight,
    soloSpectrumHeight: l.soloSpectrumHeight,
    spectrumAutoRange: l.spectrumAutoRange,
  }
}

/** SA2.0: per-lane restore, extracted pure. Booleans follow the historical `=== true` convention
 *  (absent -> false) EXCEPT tri-state flags, whose absence must stay `undefined` — collapsing
 *  spectrumAutoRange to false here would silently switch the feature off on every stored lane
 *  (default is ON, resolved by isLaneSpectrumAutoRangeOn). */
export function mapStoredLane(s: StoredLane, validIds: ReadonlySet<number>): GTrackLane {
  return {
    id: s.id,
    voiceIds: (Array.isArray(s.voiceIds) ? s.voiceIds : []).filter((id) => validIds.has(id)),
    modes: toModes(s.modes, s.mode),
    modeHeights: sanitizeModeHeights(s.modeHeights),
    hidden: s.hidden === true,
    soloMode: (SOLO_MODES.includes(s.soloMode as GTrackSoloMode) ? s.soloMode : 'off') as GTrackSoloMode,
    soloInline: s.soloInline === true,
    soloWaveColor: typeof s.soloWaveColor === 'string' ? s.soloWaveColor : undefined,
    soloWaveOpacity: typeof s.soloWaveOpacity === 'number' ? s.soloWaveOpacity : undefined,
    color: laneOwnColor(s.color) ?? undefined,
    soloWaveScale: (s.soloWaveScale === 'db' || s.soloWaveScale === 'linear' ? s.soloWaveScale : undefined) as 'linear' | 'db' | undefined,
    beatBand: s.beatBand === true,
    balanceBand: s.balanceBand === true,
    // PCV-D5: NOT `=== true` — absence stays absence («on for PCM»), see GTrackLane.clipBand.
    clipBand: typeof s.clipBand === 'boolean' ? s.clipBand : undefined,
    // PCV-D15: the same rule — absence is the mixed-lane default, not `false`.
    clipStrip: typeof s.clipStrip === 'boolean' ? s.clipStrip : undefined,
    folded: s.folded === true,
    soloWaveHidden: s.soloWaveHidden === true,
    soloSpectrumHidden: s.soloSpectrumHidden === true,
    curvesHidden: s.curvesHidden === true,
    curveHeight: typeof s.curveHeight === 'number' ? s.curveHeight : undefined,
    soloWaveHeight: typeof s.soloWaveHeight === 'number' ? s.soloWaveHeight : undefined,
    soloSpectrumHeight: typeof s.soloSpectrumHeight === 'number' ? s.soloSpectrumHeight : undefined,
    spectrumAutoRange: typeof s.spectrumAutoRange === 'boolean' ? s.spectrumAutoRange : undefined,
  }
}

/** Пустая дорожка по ЗАДАННОЙ конфигурации (`GTrackNewLaneConfig`) с заданным id. Канонический
 *  порядок `GTRACK_MODES` — тот же, что у resolveLane: стек рисует режимы в нём, и список, пришедший
 *  снаружи в другом порядке, нарисовался бы не так, как записан. Одна сборка на ТРИ потребителя:
 *  добавленный голос (`planNewLane`), голос заготовки на экране (`templateLanes`) и раскладка
 *  заготовки, записанная мимо экрана (`storeTemplateLanesFor`, NP-D44). */
function laneFromConfigWithId(aId: number, aConfig: GTrackNewLaneConfig): GTrackLane {
  return {
    id: aId,
    voiceIds: [],
    modes: GTRACK_MODES.filter((m) => aConfig.modes.includes(m)),
    hidden: false,
    soloMode: aConfig.soloMode ?? 'off',
  }
}

/**
 * NP5.6 (NP-D9): раскладка заготовки — дорожка на КАЖДЫЙ голос по конфигурации, ids подряд с
 * `aFirstLaneId`. Отбора тональных здесь нет намеренно (разбор — у `templateLanes` в композабле).
 * Вынесено из композабла на NP7.15 (NP-D44): то же правило нужно и тогда, когда документ на экране
 * НЕ открыт, — и второй его сборки появиться не должно.
 */
export function templateLanesFor(
  aVoiceIds: readonly number[],
  aConfig: GTrackNewLaneConfig,
  aFirstLaneId: number,
): GTrackLane[] {
  return aVoiceIds.map((aVoiceId, aIndex) => ({ ...laneFromConfigWithId(aFirstLaneId + aIndex, aConfig), voiceIds: [aVoiceId] }))
}

/** Записать раскладку пути по ОБОИМ адресам — per-path запись localStorage (первая краска,
 *  страховка) и секция проекта (источник правды). Одна пара на `persist()` и на запись заготовки мимо
 *  экрана: разъехавшиеся адреса — это ровно «секция говорит одно, первая краска — другое».
 *
 *  QF2 (QF-D7): `aJournalAt` — позиция журнала, которой раскладка соответствует (null — не знаем, см.
 *  lifecycle-section-stamp.ts). Пометку несёт только секция: localStorage — первая краска до журнала,
 *  ей сверять не с чем, и её форма (массив под ключом пути) остаётся прежней. */
function writeStoredLanes(aPath: string, aSnapshot: StoredLane[], aJournalAt: string | null): void {
  try {
    const all = loadAllStored()
    all[aPath] = aSnapshot
    localStorage.setItem(STORAGE_KEY(), JSON.stringify(all))
  } catch {
    // ignore
  }
  // PR2.1: the project section is the source of truth; localStorage above is the safety net.
  writeProjectSectionFor(aPath, SECTION_LANES, stampLanesSection(aSnapshot, aJournalAt))
}

/**
 * NP7.15 (NP-D44): раскладка заготовки для документа, который НЕ на экране, — записью в его хранилища.
 *
 * Зачем. «Проект → Сохранить как…» (и «Переименовать…» у noname, NP-D5) возвращает noname к заготовке
 * уже ПОСЛЕ того, как редактор ушёл в копию. Метка заготовки (`applyGtrackLanesTemplate`) тут не
 * годится: её снимает первая же перестройка — перестройка КОПИИ, с чужим путём, — и noname так и не
 * получил бы своей раскладки, а при следующем открытии (в том числе после перезапуска, когда
 * `create-default` ответит `created: false`) поднял бы прежнюю из per-path записи localStorage и
 * засеял бы её миграцией в свою свежую секцию. Поэтому переписываются ОБА хранилища noname —
 * то самое, что сделал бы `persist()`, будь noname открыт, — а экран и метки не трогаются вовсе.
 *
 * `aVoiceIds` — голоса заготовки (`buildNonameTemplateSchedule`): на экране правило берёт их у модели,
 * здесь модели нет. Ids дорожек — с единицы: живой слой поднимает свой счётчик выше восстановленных
 * (`mapStoredLanes`).
 *
 * QF2 (QF-D7): пометки позиции журнала нет — журнал noname сброс как раз забыл.
 *
 * QF10 (F-0076): второй потребитель — само рождение документа из заготовки (старт с `created === true`
 * и «Очистить», `applyNonameViewTemplate`). Та же беда с другого конца: метку могла снять перестройка
 * ЧУЖОГО файла, открытого раньше, чем дамп noname доехал до редактора, — и раскладка заготовки
 * терялась. Запись здесь в момент рождения делает факт независимым от того, чья перестройка будет
 * первой; метке остаётся гонка на экране.
 */
export function storeTemplateLanesFor(aPath: string, aVoiceIds: readonly number[], aConfig: GTrackNewLaneConfig): void {
  writeStoredLanes(aPath, templateLanesFor(aVoiceIds, aConfig, 1).map(storedLaneSnapshot), null)
}

/** QF1 (F-0070): запросы записи документа не зовут тост IW2.4 — их отказ говорит плашка серии повторов. */
const WRITE_REQUEST_OPTIONS = { reportFailure: false } as const

/** QF1: необязательные зависимости слоя — только для замков; продакшен зовёт без них. */
export interface GtrackLanesOptions {
  /** Часы дебаунса и повтора записи (write-retry.ts). По умолчанию — настоящие. */
  readonly writeRetryClock?: WriteRetryClock
  /** Говорить ли с глобальной плашкой (write-retry.ts, канал). Только общий синглтон. */
  readonly publishNotices?: boolean
}

export function useGtrackLanes(schedule: Ref<GnauralScheduleData | null>, filePath: Ref<string | null>, aOptions: GtrackLanesOptions = {}) {
  const model = ref<GTrackModel | null>(null)
  const lanes = ref<GTrackLane[]>([])
  let nextLaneId = 1

  const laneHeight = ref<number>(loadHeight())
  function loadHeight(): number {
    try {
      const raw = localStorage.getItem(STORAGE_HEIGHT_KEY())
      const n = raw === null ? NaN : Number(raw)
      return Number.isFinite(n) ? clampHeight(n) : LANE_HEIGHT_DEFAULT
    } catch {
      return LANE_HEIGHT_DEFAULT
    }
  }
  function clampHeight(n: number): number {
    return Math.max(LANE_HEIGHT_MIN, Math.min(LANE_HEIGHT_MAX, Math.round(n)))
  }
  function setLaneHeight(n: number): void {
    laneHeight.value = clampHeight(n)
    try { localStorage.setItem(STORAGE_HEIGHT_KEY(), String(laneHeight.value)) } catch { /* ignore */ }
  }

  // GT3.2: the GTrackModel is a plain class — its internal edits are NOT Vue-reactive. This
  // shallowRef mirrors the model's schedule (a fresh reference is produced on every edit, so
  // assigning it re-triggers voices/visibleLanes). Call syncSchedule() after any model mutation.
  const scheduleRef = shallowRef<GTrackSchedule | null>(model.value?.schedule ?? null)
  function syncSchedule(): void {
    scheduleRef.value = model.value !== null ? model.value.schedule : null
  }
  // Everything that renders a track — the lane resolution, the graphs, voiceById and every snapshot
  // built from them — reads this. JF4.1: it used to overlay a captured track's STAGED voices on top,
  // which is how the graph showed unapplied edits; with capture gone there is one truth to render.
  const voices = computed<readonly GTrackVoice[]>(() => scheduleRef.value?.voices ?? [])
  // durationSec is ONE loop (totalTimeSec) — the width of the Tracks axis; the whole stack (curves,
  // wave, spectrum) is drawn one loop wide, since every loop is identical. loopCount/fullDurationSec
  // describe the actual playback session (TP2.1): the server plays totalTimeSec x max(1, loopCount),
  // so the transport position runs 0..fullDurationSec while the axis stays one loop. TP2.2/TP2.3 use
  // these for a cyclic playhead + the status bar; the axis itself does NOT change.
  const durationSec = computed(() => schedule.value?.totalTimeSec ?? 0)
  const loopCount = computed(() => Math.max(1, Math.floor(schedule.value?.loopCount ?? 1)))
  const fullDurationSec = computed(() => durationSec.value * loopCount.value)
  // GT9.1/GT9.2 (owner req. 42): live schedule lint — re-runs on every edit (scheduleRef changes).
  // undo-log perf investigation (2026-07-22): <TracksPanel> patch grows unboundedly across a long
  // edit session while render/points/voices stay flat — this computed's output is rendered directly
  // inline in TracksPanel's own template (badge count + v-for), so an unbounded diagnostics COUNT
  // (not lintSchedule's own cost, which is O(points) and should stay flat) is the leading suspect.
  // LP3.2 (LP-D11): ВСЕ находки правил — линт о скрытиях не знает и знать не должен.
  // pcm-viz PCV2.2 (PCV-D7): плюс «движок не загрузит файл» из стора сводок — отдельным источником
  // (composeScheduleDiagnostics), чтобы приход сводки не пересчитывал синхронный линт.
  const allDiagnostics = composeScheduleDiagnostics(scheduleRef, (path) => getClipSummaryStore().entry(path))
  // LP3.2 (LP-D10, бывший BK5-в): «эту проблему больше не показывать» — решение пользователя про
  // конкретный файл, живущее в секции проекта. Правкой модели оно НЕ является и в журнал отмены не
  // пишется (как навигация, PN-D4): отменять здесь нечего, а «вернуть» стоит рядом в самой панели.
  const lintIgnores = ref<GTrackLintIgnore[]>([])
  /** То, что видят бейдж и список: находки за вычетом скрытых. */
  const diagnostics = computed<GTrackDiagnostic[]>(() => filterIgnored(allDiagnostics.value, lintIgnores.value))
  /** Скрытые прямо сейчас — для тумблера «показать скрытые» и кнопок «вернуть». */
  const ignoredDiagnostics = computed<GTrackDiagnostic[]>(
    () => allDiagnostics.value.filter((d) => !diagnostics.value.includes(d)),
  )
  // ---- GAF1.1 (F-0167): секции дорожек, пока они не прочитаны -----------------------------------------
  // Непрочитанная секция — не «секции нет»: на экране локальная копия, в проект она не пишется, а секция
  // читается снова (followProjectSection). Правка владельца за это время (GAF-D4) у карт (спектр, диапазон,
  // окно, микс, скрытия линта) ложится по тронутым записям поверх записанного, у раскладки — целиком.
  const sectionFollows = new Map<string, SectionFollow>()
  /** Карта, какой её видели в последний раз (восстановление или запись), — чтобы узнать тронутое. */
  const seenEntries = new Map<string, ReadonlyMap<string, string>>()
  /** Что тронуто, пока секция не прочитана: запись → её значение (undefined — убрана). */
  const touchedEntries = new Map<string, Map<string, unknown>>()
  const entriesOf = (aRecord: Readonly<Record<string, unknown>>): Map<string, string> =>
    new Map(Object.entries(aRecord).map(([id, value]) => [id, JSON.stringify(value)]))
  function stopSectionFollows(): void {
    for (const follow of sectionFollows.values()) follow.stop()
    sectionFollows.clear()
  }
  /**
   * Записать секцию-карту. Прочитана — целиком (`aWriteWhole`), как всегда; нет — только то, что
   * изменилось с прошлого раза: `aPatch` кладёт запись `aId` (undefined — убрать) поверх записанного.
   */
  function writeSectionMap(
    aName: string,
    aRecord: Readonly<Record<string, unknown>>,
    aPatch: (aStored: unknown, aId: string, aValue: unknown) => unknown,
    aWriteWhole: () => void,
  ): void {
    const seen = seenEntries.get(aName)
    const now = entriesOf(aRecord)
    seenEntries.set(aName, now)
    const follow = sectionFollows.get(aName)
    if (follow === undefined || !follow.unread()) {
      aWriteWhole()
      return
    }
    const touched = touchedEntries.get(aName) ?? new Map<string, unknown>()
    touchedEntries.set(aName, touched)
    for (const id of new Set([...(seen?.keys() ?? []), ...now.keys()])) {
      if (seen?.get(id) === now.get(id)) continue
      const text = now.get(id)
      const value: unknown = text === undefined ? undefined : JSON.parse(text)
      touched.set(id, value)
      follow.edit(id, (aStored) => aPatch(aStored, id, value))
    }
  }
  /** Правка карты `Record<id дорожки, …>`; секции нет — локальная копия с этой правкой, как у переноса. */
  const patchLaneMap = (aWhole: Readonly<Record<string, unknown>>) => (aStored: unknown, aId: string, aValue: unknown): unknown => {
    const next: Record<string, unknown> = { ...(typeof aStored === 'object' && aStored !== null ? aStored : aWhole) }
    if (aValue === undefined) delete next[aId]
    else next[aId] = aValue
    return next
  }

  const lintIgnoreKey = (i: GTrackLintIgnore): string => `${i.voiceId}|${i.rule}`
  const lintIgnoreRecord = (): Record<string, GTrackLintIgnore> =>
    Object.fromEntries(lintIgnores.value.map((i) => [lintIgnoreKey(i), { voiceId: i.voiceId, rule: i.rule }]))
  function persistLintIgnores(): void {
    const key = filePath.value
    if (key === null) return
    writeSectionMap(SECTION_LINT_IGNORES, lintIgnoreRecord(), (aStored, aId, aValue) => {
      const rest = (Array.isArray(aStored) ? aStored : []).filter((raw) => lintIgnoreKey((raw ?? {}) as GTrackLintIgnore) !== aId)
      return aValue === undefined ? rest : [...rest, aValue]
    }, () => writeProjectSectionFor(key, SECTION_LINT_IGNORES, lintIgnores.value.map((i) => ({ voiceId: i.voiceId, rule: i.rule }))))
  }
  function ignoreDiagnostic(d: GTrackDiagnostic): void {
    if (lintIgnores.value.some((i) => i.voiceId === d.voiceId && i.rule === d.rule)) return
    lintIgnores.value = [...lintIgnores.value, { voiceId: d.voiceId, rule: d.rule }]
    persistLintIgnores()
  }
  function unignoreDiagnostic(voiceId: number, rule: GTrackLintRule): void {
    const next = lintIgnores.value.filter((i) => !(i.voiceId === voiceId && i.rule === rule))
    if (next.length === lintIgnores.value.length) return
    lintIgnores.value = next
    // Опустевший список пишется пустым массивом — как и у соседних секций: «ничего не скрыто» это
    // осознанное состояние файла, а не отсутствие ответа.
    persistLintIgnores()
  }

  // GT3.1/3.2: the selected vertex (ephemeral). Declared before the immediate schedule watch (which
  // clears the selection) to avoid a temporal-dead-zone reference.
  const selection = ref<GTrackSelection | null>(null)

  // AH2.1/AH2.4 (audacity-hotkeys, AH-D3/AH-D14): the FOCUSED stop — what the keyboard addresses
  // (Up/Down move it; Shift+U/S/M/C act on it). AH2.4 (owner 2026-07-29): the focus also walks the
  // OVERALL wave/spectrum graphs, which are not lanes, so the value is an opaque key —
  // 'lane:<id>' | 'overall:wave' | 'overall:spectrum'. Only the lane form is meaningful here; the
  // overall stops are owned by TracksPanel (it knows their visibility) and merely stored here so the
  // focus survives a tab switch that unmounts the panel. Ephemeral like the selection: NOT persisted
  // to localStorage, NOT written to the project, cleared by buildModel below. Declared here for the
  // same temporal-dead-zone reason.
  const focusedStop = ref<string | null>(null)

  function voiceById(id: number): GTrackVoice | undefined {
    return voices.value.find((v) => v.id === id)
  }

  // JF4.1: `editTarget(voiceIds)` used to answer «which model does an edit of these voices belong
  // to» — the live one, or an open editor's staging copy, or nothing at all when a gesture mixed a
  // captured track with an uncaptured one. There is one model now, so the ops read `model.value`
  // directly and `afterEdit` collapses into the two lines it always ended with.
  // F-0003: the proximate cause of the concatenation is a delta replayed against points whose ids
  // it does not know. gtrack-model reports it here rather than importing the trail itself (it is a
  // pure module). One per composable (ET2.2: carried by its models, see below); harmless when the
  // trail is off.
  /** JPI2.1: last refused journal move, for the panel to surface. Null until one happens. */
  const journalReplayRefused = ref<{ at: number; side: 'before' | 'after'; missing: number } | null>(null)
  // F-0019 (владелец 2026-08-11): тостер «Журнал не смог применить этот шаг… Состояние не изменено —
  // трек цел» всплыл САМ, без единого жеста, сразу после запуска программы. Текст сочинён для отказа
  // ОТМЕНЫ (JPI2.1: «владелец нажал undo, и ничего не произошло») и на фоновой прикидке усыновления
  // просто врёт: никакого «этого шага» пользователь не трогал, а речь о том, что журнал целиком не
  // лёг на файл. Прикидка идёт по ВРЕМЕННЫМ моделям — здесь и отделяем её от живого жеста.
  let replayProbeDepth = 0
  // ET2.2: временные модели прикидки (undo-log-adoption) своего репортёра не имеют — на время прогона
  // за них отвечает репортёр ЭТОГО слоя, а не того, что построен последним.
  const withReplayProbe = <T>(aRun: () => T): T => {
    replayProbeDepth += 1
    try {
      return withDeltaIdMismatchReporter(reportDeltaIdMismatch, aRun)
    } finally {
      replayProbeDepth -= 1
    }
  }
  // ET2.2 (ET-D9): репортёр — СВОЙ у каждого слоя (вкладки). Прежде он ставился в глобальную ячейку
  // при постройке слоя, и с двумя слоями отказ любого поднимал флаг последнего построенного. Теперь его
  // несёт каждая модель слоя (`attachSelectionProbe`), прогон прикидки (`withReplayProbe`) и реконструкция
  // вида истории трека (`use-track-history-source`, через `reportDeltaIdMismatch` слоя).
  function reportDeltaIdMismatch(aInfo: Parameters<DeltaIdMismatchReporter>[0]): void {
    // JPI2.1: the move was REFUSED, so nothing is broken — but the owner just pressed undo and
    // nothing happened, and a journal that silently stops working is the very complaint this whole
    // feature came from. Raise it; the panel turns it into a notice.
    // F-0019: ровно этот текст — про ЖЕСТ. Фоновая прикидка усыновления (временные модели, никакого
    // действия пользователя) в след пишет, но пользователя не дёргает.
    if (replayProbeDepth === 0) journalReplayRefused.value = { at: Date.now(), side: aInfo.side, missing: aInfo.missing }
    console.warn(
      `[undo-diag] replay refused: the step addresses ${aInfo.missing} point(s) this state does not have`
      + ' — the journal was written against a different point identity space (F-0003 / JPI-D2)',
    )
    journalDiag('*** DELTA ID MISMATCH — replay REFUSED ***', {
      side: aInfo.side,
      expectedIds: aInfo.expected,
      missingIds: aInfo.missing,
      points: aInfo.points,
      willGrowTo: aInfo.willGrowTo,
    })
  }

  /** Post-edit refresh: the graph re-reads the schedule, the journal takes the step. */
  function afterEdit(): void {
    syncSchedule()
    refreshEditState()
    // F-0003: every committed gesture passes here, so this is where the ordering invariant is
    // cheapest to watch — and the trail then names the gesture, not the aftermath.
    journalTripwire(model.value?.schedule ?? null, 'afterEdit')
  }

  // VS4.1 (VS-D5): a lane with NO checked modes is hidden from the stack (and listed with the
  // hidden ones so the eye menu can bring it back — setLaneHidden(false) re-seeds a mode).
  const visibleLanes = computed<ResolvedGTrackLane[]>(() =>
    lanes.value
      .filter((lane) => !lane.hidden && lane.modes.length > 0)
      .map((lane) => resolveLane(lane)),
  )
  const hiddenLanes = computed<ResolvedGTrackLane[]>(() =>
    lanes.value.filter((lane) => lane.hidden || lane.modes.length === 0).map((lane) => resolveLane(lane)),
  )

  // AH2.1/AH2.4 (AH-D3/AH-D14): keyboard focus over the VISIBLE stack. Reads the lane ids straight
  // off `lanes` rather than off visibleLanes, so navigating does not depend on resolveLane's cache
  // and does not drag the schedule into the dependency (see the perf note below). Navigation itself
  // lives in TracksPanel — only it knows whether the overall graphs are on screen; the pure rules are
  // in lane-focus.ts.
  const visibleLaneIds = computed<number[]>(() =>
    lanes.value.filter((lane) => !lane.hidden && lane.modes.length > 0).map((lane) => lane.id),
  )
  const visibleLaneStops = computed<string[]>(() => visibleLaneIds.value.map(laneFocusStop))
  /** The focused LANE id, or null when the focus is absent, stale, or on an overall graph. */
  const focusedLaneId = computed<number | null>(() => {
    const id = laneIdOfFocusStop(clampFocus(visibleLaneStops.value, focusedStop.value))
    return id === null ? null : id
  })
  /** The focused lane, or null — already clamped, so a stale id never leaks to the UI. */
  const focusedLane = computed<ResolvedGTrackLane | null>(() => {
    const id = focusedLaneId.value
    if (id === null) return null
    return visibleLanes.value.find((lane) => lane.id === id) ?? null
  })
  function setFocusedStop(stop: string | null): void {
    focusedStop.value = stop
  }
  function setFocusedLane(id: number | null): void {
    focusedStop.value = id === null ? null : laneFocusStop(id)
  }
  // new-project NP4.1 (NP-D12): ТЕКУЩИЙ ГОЛОС — тот, к кому относятся разделы меню «Голос» и
  // «Точка» (а дальше — «Свойства», «Дублировать», «Удалить голос» из NP5.x). Само правило —
  // чистая функция в current-voice.ts, здесь только подвод фактов; тонкая обёртка нужна ровно
  // затем, чтобы правило можно было запереть без Vue.
  // Дорожка отдаёт РАЗРЕШЁННЫЕ голоса (`voices`), а не `voiceIds`: id, за которым голоса в
  // расписании нет, сделал бы раздел «Голос» живым с адресатом, которого voiceById не найдёт.
  const currentVoiceId = computed<number | null>(() => resolveCurrentVoiceId({
    focusedLaneVoiceIds: focusedLane.value === null ? null : focusedLane.value.voices.map((v) => v.id),
    selectedVoiceId: selection.value?.voiceId ?? null,
  }))
  // undo-log perf investigation (2026-07-22): resolveLane reads voiceById (-> voices.value, a fresh
  // reference on EVERY edit via syncSchedule), so visibleLanes/hiddenLanes silently depended on the
  // schedule too — every single point edit rebuilt fresh ResolvedGTrackLane objects for ALL lanes,
  // not just the one containing the edited voice. Confirmed live: <TracksPanel> patch cost ~500-770ms
  // per edit with no named sub-measure (the cost was TracksPanel's OWN re-render of every lane, not
  // delegated to a child). lane objects and an UNTOUCHED voice's reference both stay stable across an
  // edit (commitEdit only replaces the specific voice(s) that changed — structural sharing), so a
  // lane whose own config and resolved voice list are unchanged can reuse its previous result wholesale.
  const laneCache = new Map<number, {
    readonly lane: GTrackLane
    readonly voiceRefs: readonly (GTrackVoice | undefined)[]
    readonly laneHeight: number
    readonly resolved: ResolvedGTrackLane
  }>()
  function resolveLane(lane: GTrackLane): ResolvedGTrackLane {
    const voiceRefs = lane.voiceIds.map(voiceById)
    const cached = laneCache.get(lane.id)
    if (
      cached !== undefined && cached.lane === lane && cached.laneHeight === laneHeight.value
      && cached.voiceRefs.length === voiceRefs.length && cached.voiceRefs.every((v, i) => v === voiceRefs[i])
    ) {
      return cached.resolved
    }
    // Canonical GTRACK_MODES order — the stack renders top-to-bottom in this order regardless of
    // the order the checkboxes were ticked in.
    const modes = GTRACK_MODES.filter((m) => lane.modes.includes(m))
    const modeHeights: Partial<Record<GTrackMode, number>> = {}
    for (const m of modes) modeHeights[m] = clampHeight(lane.modeHeights?.[m] ?? lane.curveHeight ?? laneHeight.value)
    const resolvedVoices = voiceRefs.filter((v): v is GTrackVoice => v !== undefined)
    const clipBand = resolveLaneClipBand(lane.clipBand, resolvedVoices)
    const resolved: ResolvedGTrackLane = {
      id: lane.id,
      modes,
      modeHeights,
      voiceIds: lane.voiceIds,
      voices: resolvedVoices,
      soloMode: lane.soloMode ?? 'off',
      soloInline: lane.soloInline ?? false,
      // amber default — distinct from the voice-curve palette so the wave stays visible (req 48)
      soloWaveColor: lane.soloWaveColor ?? '#f59e0b',
      soloWaveOpacity: lane.soloWaveOpacity ?? 0.6,
      soloWaveScale: lane.soloWaveScale ?? 'linear',
      color: laneOwnColor(lane.color),
      beatBand: lane.beatBand ?? false,
      balanceBand: lane.balanceBand ?? false,
      clipBandAvailable: laneHasPcmVoice(resolvedVoices),
      clipBand,
      // LNP-D24: only a MIXED lane has the strip (and its switch); an audio lane shows its clips on its graph.
      clipStripAvailable: laneHasPcmVoice(resolvedVoices) && !laneIsAudioOnly(resolvedVoices),
      clipStrip: resolveLaneClipStrip(lane.clipStrip, resolvedVoices),
      folded: lane.folded ?? false,
      soloWaveHidden: lane.soloWaveHidden ?? false,
      soloSpectrumHidden: lane.soloSpectrumHidden ?? false,
      curvesHidden: lane.curvesHidden ?? false,
      curveHeight: clampHeight(lane.curveHeight ?? laneHeight.value),
      soloWaveHeight: clampHeight(lane.soloWaveHeight ?? Math.round(laneHeight.value * 0.7)),
      soloSpectrumHeight: clampHeight(lane.soloSpectrumHeight ?? Math.round(laneHeight.value * 0.9)),
    }
    laneCache.set(lane.id, { lane, voiceRefs, laneHeight: laneHeight.value, resolved })
    return resolved
  }
  /**
   * PCV-D25: the lanes whose «Полоса клипов» is shown NOW — read BEFORE a change of a lane's voice set. The last
   * resolution of the very same lane object wins over a fresh one: the journal replay (applyLifecycleLanes) runs after
   * the model already lost the disappearing voice, and only the cache still knows what the lane showed with it.
   */
  function clipStripsShown(): LaneClipViewBefore {
    const strips = new Set<number>()
    const audioOnly = new Map<number, boolean>()
    for (const lane of lanes.value) {
      const cached = laneCache.get(lane.id)
      const resolved = cached !== undefined && cached.lane === lane ? cached.resolved : resolveLane(lane)
      if (resolved.clipStrip) strips.add(lane.id)
      audioOnly.set(lane.id, laneIsAudioOnly(resolved.voices)) // LNP-D24: was it an audio lane before the change
    }
    return { strips, audioOnly }
  }
  /** PCV-D25: the lanes after a voice-set change, with every strip that was shown kept shown (keepShownClipStrips);
   *  LNP-D24: a lane that BECAME an audio lane with its clips shown nowhere gets «Клипы» (giveClipsToNewAudioLanes). */
  function keepStrips(aAfter: readonly GTrackLane[], aBefore: LaneClipViewBefore): GTrackLane[] {
    const kept = keepShownClipStrips(aAfter, aBefore.strips, (aLane) => {
      const r = resolveLane(aLane)
      return { available: r.clipStripAvailable, shown: r.clipStrip }
    })
    return giveClipsToNewAudioLanes(kept, aBefore.audioOnly, (aLane) => {
      const r = resolveLane(aLane)
      return { audioOnly: laneIsAudioOnly(r.voices), clipsShown: laneModesShowClips(r.modes, r.clipBand) }
    })
  }

  // --- persistence ---
  function storedLanesSnapshot(): StoredLane[] {
    return lanes.value.map((l) => storedLaneSnapshot(l))
  }
  function persist(): void {
    const key = filePath.value
    if (key === null) return
    sectionFollows.get(SECTION_LANES)?.stop() // GAF-D4: раскладка цельная — позднее чтение правку не сменит
    writeStoredLanes(key, storedLanesSnapshot(), currentJournalAt())
  }

  // GT8.1 (GT-D19): per-lane spectrum-settings override, persisted per file. Absent -> the lane's
  // solo spectrum uses the global settings; present -> an independent SpectrogramSettings.
  const laneSpectrum = ref<Record<number, SpectrogramSettings>>({})
  function loadAllSpectrum(): Record<string, Record<number, unknown>> {
    try {
      const raw = localStorage.getItem(STORAGE_SPECTRUM_KEY())
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, Record<number, unknown>>) : {}
    } catch {
      return {}
    }
  }
  function restoreSpectrum(): void {
    const key = filePath.value
    const stored = key === null ? undefined : loadAllSpectrum()[key]
    const out: Record<number, SpectrogramSettings> = {}
    if (stored !== undefined && stored !== null && typeof stored === 'object') {
      for (const [idStr, raw] of Object.entries(stored)) out[Number(idStr)] = mergeStoredSettings(raw)
    }
    laneSpectrum.value = out
  }
  function persistSpectrum(): void {
    const key = filePath.value
    if (key === null) return
    try {
      const all = loadAllSpectrum()
      all[key] = laneSpectrum.value
      localStorage.setItem(STORAGE_SPECTRUM_KEY(), JSON.stringify(all))
    } catch {
      // ignore
    }
    writeSectionMap(SECTION_LANE_SPECTRUM, laneSpectrum.value, patchLaneMap(laneSpectrum.value),
      () => writeProjectSectionFor(key, SECTION_LANE_SPECTRUM, laneSpectrum.value))
  }
  function getLaneSpectrum(laneId: number): SpectrogramSettings | null {
    return laneSpectrum.value[laneId] ?? null
  }
  /** Create a lane override (seeded from `seed`, usually the global settings) if absent; return it. */
  function ensureLaneSpectrum(laneId: number, seed: SpectrogramSettings): SpectrogramSettings {
    const existing = laneSpectrum.value[laneId]
    if (existing !== undefined) return existing
    const created: SpectrogramSettings = { ...seed }
    laneSpectrum.value = { ...laneSpectrum.value, [laneId]: created }
    persistSpectrum()
    return created
  }
  function setLaneSpectrum(laneId: number, settings: SpectrogramSettings): void {
    laneSpectrum.value = { ...laneSpectrum.value, [laneId]: { ...settings } }
    persistSpectrum()
  }
  function clearLaneSpectrum(laneId: number): void {
    if (laneSpectrum.value[laneId] === undefined) return
    const next = { ...laneSpectrum.value }
    delete next[laneId]
    laneSpectrum.value = next
    persistSpectrum()
  }

  // SA2.1 (SA-D2 rev): the narrow per-field slot of the owner's manual start/stop, persisted like
  // laneSpectrum (localStorage safety net + project section; only set fields are stored).
  const laneSpectrumRange = ref<Record<number, LaneSpectrumRange>>({})
  function loadAllSpectrumRange(): Record<string, Record<number, unknown>> {
    try {
      const raw = localStorage.getItem(STORAGE_SPECTRUM_RANGE_KEY())
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, Record<number, unknown>>) : {}
    } catch {
      return {}
    }
  }
  function restoreSpectrumRange(): void {
    const key = filePath.value
    const stored = key === null ? undefined : loadAllSpectrumRange()[key]
    const out: Record<number, LaneSpectrumRange> = {}
    if (stored !== undefined && stored !== null && typeof stored === 'object') {
      for (const [idStr, raw] of Object.entries(stored)) {
        const r = sanitizeLaneSpectrumRange(raw)
        if (r !== null) out[Number(idStr)] = r
      }
    }
    laneSpectrumRange.value = out
  }
  function persistSpectrumRange(): void {
    const key = filePath.value
    if (key === null) return
    try {
      const all = loadAllSpectrumRange()
      all[key] = laneSpectrumRange.value
      localStorage.setItem(STORAGE_SPECTRUM_RANGE_KEY(), JSON.stringify(all))
    } catch {
      // ignore
    }
    writeSectionMap(SECTION_LANE_SPECTRUM_RANGE, laneSpectrumRange.value, patchLaneMap(laneSpectrumRange.value),
      () => writeProjectSectionFor(key, SECTION_LANE_SPECTRUM_RANGE, laneSpectrumRange.value))
  }
  function getLaneSpectrumRange(laneId: number): LaneSpectrumRange | null {
    return laneSpectrumRange.value[laneId] ?? null
  }
  /** Record (value) or clear (null) ONE manually entered bound. An empty record is dropped —
   *  a lane without an entry has no manual bounds at all. */
  function setLaneSpectrumRangeField(laneId: number, field: 'startHz' | 'stopHz', value: number | null): void {
    const cur: LaneSpectrumRange = { ...(laneSpectrumRange.value[laneId] ?? {}) }
    if (value === null) delete cur[field]
    else cur[field] = value
    const next = { ...laneSpectrumRange.value }
    if (cur.startHz === undefined && cur.stopHz === undefined) delete next[laneId]
    else next[laneId] = cur
    laneSpectrumRange.value = next
    persistSpectrumRange()
  }
  function clearLaneSpectrumRange(laneId: number): void {
    if (laneSpectrumRange.value[laneId] === undefined) return
    const next = { ...laneSpectrumRange.value }
    delete next[laneId]
    laneSpectrumRange.value = next
    persistSpectrumRange()
  }

  // SA3.1 (SA-D7): the auto-window seed slot, persisted like laneSpectrumRange. A lane with a
  // whole-object laneSpectrum override ignores the seed (the override's window is the owner's).
  const laneSpectrumWindow = ref<Record<number, number>>({})
  function loadAllSpectrumWindow(): Record<string, Record<number, unknown>> {
    try {
      const raw = localStorage.getItem(STORAGE_SPECTRUM_WINDOW_KEY())
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, Record<number, unknown>>) : {}
    } catch {
      return {}
    }
  }
  function restoreSpectrumWindow(): void {
    const key = filePath.value
    const stored = key === null ? undefined : loadAllSpectrumWindow()[key]
    const out: Record<number, number> = {}
    if (stored !== undefined && stored !== null && typeof stored === 'object') {
      for (const [idStr, raw] of Object.entries(stored)) {
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) out[Number(idStr)] = raw
      }
    }
    laneSpectrumWindow.value = out
  }
  function persistSpectrumWindow(): void {
    const key = filePath.value
    if (key === null) return
    try {
      const all = loadAllSpectrumWindow()
      all[key] = laneSpectrumWindow.value
      localStorage.setItem(STORAGE_SPECTRUM_WINDOW_KEY(), JSON.stringify(all))
    } catch {
      // ignore
    }
    writeSectionMap(SECTION_LANE_SPECTRUM_WINDOW, laneSpectrumWindow.value, patchLaneMap(laneSpectrumWindow.value),
      () => writeProjectSectionFor(key, SECTION_LANE_SPECTRUM_WINDOW, laneSpectrumWindow.value))
  }
  function getLaneSpectrumWindow(laneId: number): number | null {
    return laneSpectrumWindow.value[laneId] ?? null
  }
  function setLaneSpectrumWindow(laneId: number, window: number | null): void {
    const next = { ...laneSpectrumWindow.value }
    if (window === null) delete next[laneId]
    else next[laneId] = window
    laneSpectrumWindow.value = next
    persistSpectrumWindow()
  }

  /** SA2.0/SA2.1 (SA-D5): the «Авто-диапазон Y» toggle. Enabling returns the lane to the tri-state
   *  DEFAULT (undefined — nothing persisted, PR-D13) and drops the lane's MANUAL bounds — flipping
   *  the toggle back on is the "trust auto again" gesture, the one way to clear a typed bound
   *  without touching the rest of the lane's override. Disabling stores the explicit false. */
  function setLaneSpectrumAutoRange(id: number, on: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, spectrumAutoRange: on ? undefined : false } : l))
    persist()
    if (on) clearLaneSpectrumRange(id)
  }

  // owner 2026-07-13: per-voice inclusion in the OVERALL (combined) wave/spectrum — independent of the
  // eye (curve-lane display) and mute (audio). Persisted per file like the lane config, so a same-file
  // reload (Save / mute) keeps it while a file switch loads the new file's set.
  const excludedFromMix = ref<Set<number>>(new Set())
  function loadAllMix(): Record<string, number[]> {
    try {
      const raw = localStorage.getItem(STORAGE_MIX_KEY())
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, number[]>) : {}
    } catch {
      return {}
    }
  }
  function restoreMix(): void {
    const key = filePath.value
    const stored = key === null ? undefined : loadAllMix()[key]
    excludedFromMix.value = new Set(Array.isArray(stored) ? stored : [])
  }
  function persistMix(): void {
    const key = filePath.value
    if (key === null) return
    try {
      const all = loadAllMix()
      all[key] = [...excludedFromMix.value]
      localStorage.setItem(STORAGE_MIX_KEY(), JSON.stringify(all))
    } catch {
      // ignore
    }
    const whole = stampMixSection([...excludedFromMix.value], currentJournalAt())
    writeSectionMap(SECTION_MIX_EXCLUDED, mixRecord(), (aStored, aId, aValue) => {
      const stored = readMixSection(aStored)
      if (stored.excluded === null) return whole
      // Пометка остаётся прежней: она говорит о записанном множестве, а правка — об одном голосе.
      const rest = stored.excluded.filter((id): id is number => typeof id === 'number' && id !== Number(aId))
      return stampMixSection(aValue === undefined ? rest : [...rest, Number(aId)], stored.journalAt)
    }, () => writeProjectSectionFor(key, SECTION_MIX_EXCLUDED, whole))
  }
  const mixRecord = (): Record<string, true> => Object.fromEntries([...excludedFromMix.value].map((id) => [String(id), true as const]))
  function isVoiceInMix(voiceId: number): boolean {
    return !excludedFromMix.value.has(voiceId)
  }
  function setVoiceInMix(voiceId: number, inMix: boolean): void {
    const next = new Set(excludedFromMix.value)
    if (inMix) next.delete(voiceId)
    else next.add(voiceId)
    excludedFromMix.value = next
    persistMix()
  }
  // Voice ids feeding the overall wave/spectrum. Empty = full mix (no solo) when NOTHING is excluded;
  // otherwise the explicit included subset. `hasMixVoices` gates the graph when EVERYTHING is excluded
  // (an empty solo set would otherwise be interpreted as "full mix" by the views).
  const mixVoiceIds = computed<readonly number[]>(() => {
    const all = voices.value.map((v) => v.id)
    const included = all.filter((id) => !excludedFromMix.value.has(id))
    return included.length === all.length ? [] : included
  })
  const hasMixVoices = computed<boolean>(() => voices.value.some((v) => !excludedFromMix.value.has(v.id)))

  // GT-D13 (owner 2026-07-09): default = ONE VOICE -> ONE LANE (like the classic schedule editor's
  // per-voice tracks). A tonal voice starts on Base freq; noise/audiofile on Volume (no base
  // frequency, but a meaningful volume envelope). Users can then merge voices into one lane or
  // spread one voice across several lanes (different parameters) via the lane gear / + lane.
  function defaultLaneConfig(): { voiceIds: number[]; mode: GTrackMode } {
    const all = voices.value
    const tonalIds = all.filter(isTonal).map((v) => v.id)
    if (tonalIds.length > 0) return { voiceIds: tonalIds, mode: 'base' }
    // PCV-D16: a schedule of PCM voices ONLY opens in «Клипы»; any other non-tonal mix stays «Громкость».
    return { voiceIds: all.map((v) => v.id), mode: defaultModeForVoices(all) }
  }

  function laneForVoice(v: GTrackVoice): GTrackLane {
    return { id: nextLaneId++, voiceIds: [v.id], modes: [defaultModeForVoices([v])], hidden: false }
  }

  // GT-D13 refined (2026-07-11): the DEFAULT layout gives each TONAL voice its own Base-freq lane.
  // Audiofile/noise voices are NOT auto-laned — their only curve is a volume envelope, and a real
  // preset (ForestMeditation: 30 nature clips + 1 binaural) would otherwise open as a 31-lane wall.
  // Those voices stay one toggle away in the voices panel, and Phase 4 gives them real audio
  // (wave/spectrum) lanes. A schedule with NO tonal voices (e.g. an all-noise file) falls back to a
  // single Volume lane with every voice so the stack isn't empty.
  function defaultLanes(): GTrackLane[] {
    const tonal = voices.value.filter(isTonal)
    if (tonal.length > 0) return tonal.map(laneForVoice)
    const cfg = defaultLaneConfig()
    return [{ id: nextLaneId++, voiceIds: cfg.voiceIds, modes: [cfg.mode], hidden: false }]
  }

  /** Пустая дорожка по ЗАДАННОЙ конфигурации со следующим id живого счётчика. Сборка — общая
   *  (`laneFromConfigWithId`): добавленный голос и голос заготовки получают дорожку ОДНОЙ сборкой. */
  function laneFromConfig(aConfig: GTrackNewLaneConfig): GTrackLane {
    return laneFromConfigWithId(nextLaneId++, aConfig)
  }

  /**
   * NP5.6 (NP-D9): раскладка документа, который РОВНО СЕЙЧАС родился из заготовки, — дорожка на
   * КАЖДЫЙ его голос по конфигурации, пришедшей ПАРАМЕТРОМ (`applyGtrackLanesTemplate`).
   *
   * СВОЕГО ЗНАЧЕНИЯ ЗДЕСЬ НЕТ И БЫТЬ НЕ МОЖЕТ — по той же причине, по которой его нет у
   * `GTrackNewLaneConfig`: умолчание, придуманное этим композаблом, стало бы ровно тем
   * значением, которого никто не может поменять. Правило NP-D9 живёт одним экземпляром в
   * `voice-actions.ts` (`NEW_VOICE_LANE`), и сюда оно приезжает, а не копируется.
   *
   * ПОЧЕМУ ЗДЕСЬ НЕТ ОТБОРА ТОНАЛЬНЫХ (в отличие от `defaultLanes`). Отбор заведён GT-D13 ради
   * ЧУЖОГО пресета на 31 шумовой голос, который иначе открылся бы стеной. У новорождённого
   * документа голос один (`noname-template.ts`), и спрятать его значило бы открыть новый проект
   * пустой стопкой — то есть без того, ради чего шаг и сделан.
   */
  function templateLanes(aConfig: GTrackNewLaneConfig): GTrackLane[] {
    // NP7.15: правило — `templateLanesFor`, общее с записью заготовки мимо экрана (NP-D44).
    const out = templateLanesFor(voices.value.map((v) => v.id), aConfig, nextLaneId)
    nextLaneId += out.length
    return out
  }

  /** Sanitize a persisted lane list (project section or localStorage) into live lanes; null when
   *  the input holds nothing usable. Also advances nextLaneId past the restored ids.
   *  QF2 (QF-D7): `aStillLeaving` — голоса, которых в модели уже нет, но которые уберёт сам шаг
   *  журнала, переигрываемый следом (`voicesDisappearingOn`): вычищенный заранее, голос оставил бы
   *  после себя пустую дорожку вместо удалённой. */
  function mapStoredLanes(stored: unknown, aStillLeaving: ReadonlySet<number> = new Set()): GTrackLane[] | null {
    if (!Array.isArray(stored) || stored.length === 0) return null
    const validIds = new Set([...voices.value.map((v) => v.id), ...aStillLeaving])
    const restored = (stored as StoredLane[]).map((s) => mapStoredLane(s, validIds))
    nextLaneId = Math.max(nextLaneId, ...restored.map((l) => l.id + 1))
    return restored
  }

  /**
   * Раскладка открывшегося документа ПЕРВОЙ КРАСКОЙ: заготовка → localStorage → умолчание. Секция
   * проекта приезжает следом и перекрывает вторую и третью ветки (`restoreFromProject`).
   *
   * NP5.6 (NP-D9): ЗАГОТОВКА СТАРШЕ ОБОИХ ХРАНИЛИЩ, и здесь же она СРАЗУ ЗАПИСЫВАЕТСЯ. Документ,
   * который сервер только что написал заново, не имеет прошлого, а per-path запись localStorage у
   * него как раз есть: путь noname не меняется ни от «Очистить», ни от пересоздания файла (NP-D3 —
   * «путь и id остаются прежними»), так что под тем же ключом лежит раскладка ВЧЕРАШНЕЙ работы.
   * `persist()` перебивает её ровно по этому ключу (и кладёт раскладку в секцию): без него первая
   * краска следующего открытия снова подняла бы вчерашнюю дорожку, а секция засеялась бы ею через
   * ветку миграции ниже. Общего ключа у дорожек нет вовсе, так что чужим файлам эта запись
   * недоступна по устройству — в отличие от `overallGraphs`, где ту же беду пришлось обходить
   * запретом трогать localStorage.
   */
  function restoreOrDefault(aTemplate: GTrackNewLaneConfig | null): void {
    if (aTemplate !== null) {
      lanes.value = templateLanes(aTemplate)
      persist()
      return
    }
    const key = filePath.value
    const restored = key === null ? null : mapStoredLanes(loadAllStored()[key])
    lanes.value = restored !== null ? restored : defaultLanes()
  }

  /**
   * JF7.11 (owner, 2026-08-03: «Разве изменения из XML не читаются, как журналируемые действия?»).
   * They are now. The file opened with content the chain never produced — someone edited the XML
   * outside the program — so the difference between the state the log left off at and the file is
   * recorded as ONE step «Правка вне программы», silently (owner's choice: the same silence with
   * which an outside edit is picked up while the editor is open). The history continues, the file is
   * NOT rewritten (it already holds this state), and the step can be undone like any other.
   *
   * Returns the steps already on the server (hand them to the sync as `prevSteps`, so only the new
   * one is appended), or null when the change cannot be expressed as a step — then the caller keeps
   * the old behaviour and detaches.
   */
  type ExternalChangeModelView = Pick<
    GTrackModel,
    'schedule' | 'currentSignature' | 'rebasePointIdsDetailed' | 'adoptUndoJournal' | 'toScheduleWithIds'
  >

  /**
   * F-0024 (владелец 2026-08-20, после воспроизведения): вид шага — ПАРАМЕТР, потому что «файл не на
   * цепочке» бывает двух происхождений, и различает их тень. Чужие байты — «Правка вне программы»
   * (JF7.11). Наши собственные — журнал отстал от файла, и звать это правкой снаружи значит врать
   * владельцу про причину. См. развилку ниже по коду.
   */
  function adoptExternalChange(
    m: ExternalChangeModelView,
    undoChain: ProjectUndoLogChainResponse,
    kind: 'external' | 'unlogged-write' = 'external',
  ): readonly GTrackUndoStep[] | null {
    // F-0021: вместе с точками отдаём и свойства расписания файла — иначе внешняя подмена, тронувшая
    // `<loops>` (копия из бэкапа), не проходит ворота и уносит журнал целиком.
    const fileMeta: Partial<GTrackScheduleMeta> = {}
    for (const key of SCHEDULE_META_FIELDS) {
      (fileMeta as Record<string, unknown>)[key] = m.schedule[key]
    }
    const ext = planExternalChangeAdoption(
      undoChain.commits, m.schedule.voices, m.currentSignature, undoChain.refs.head, kind, fileMeta,
    )
    if (ext === null) return null
    // The state carries the LOG's ids and the FILE's content (gate-verified equal), so this rebase
    // passes its content gate and puts the model into the log's id space — JF7.8's lesson.
    if (!rebaseTook(m.rebasePointIdsDetailed(ext.stateWithIds), 'OPEN: external change')) return null
    if (!m.adoptUndoJournal(ext.journal)) return null
    undoLogPositions = ext.positionCids
    undoLogBaseScheduleWithIds = m.toScheduleWithIds()
    deepUndoHasEarlier.value = undoLogHasEarlierHistory(undoChain.commits, undoChain.hasMore)
    journalDiag('OPEN: external change journaled', {
      kind,
      steps: ext.journal.steps.length,
      cursor: ext.journal.cursor,
      changedVoices: ext.externalStep.voices.length,
      head: String(undoChain.refs.head),
    })
    refreshEditState(false)
    return ext.syncedSteps
  }

  // PR2.1 (PR-D11): the project section wins over the synchronous localStorage restore; a file whose
  // project has no section yet gets a one-time migration seeded from localStorage. Guarded by a
  // request id so a fast file switch never applies a stale response.
  let projectRestoreReqId = 0
  async function restoreFromProject(reqId: number, aTemplate: GTrackNewLaneConfig | null): Promise<void> {
    const key = filePath.value
    if (key === null) return
    // GAF1.1 (F-0167): шесть секций — придержанными: разбираются они после журнала (ниже, release), а
    // не прочитавшаяся приходит сама, когда прочтётся, — тоже не раньше него.
    const current = (): boolean => !layerDisposed && reqId === projectRestoreReqId && key === filePath.value
    const land = (aApply: (aStored: unknown) => void) => (aRead: SectionRead): void => {
      if (current() && aRead.state !== 'failed') aApply(aRead.state === 'value' ? aRead.value : null)
    }
    stopSectionFollows()
    seenEntries.clear()
    touchedEntries.clear()
    seenEntries.set(SECTION_LANE_SPECTRUM, entriesOf(laneSpectrum.value))
    seenEntries.set(SECTION_LANE_SPECTRUM_RANGE, entriesOf(laneSpectrumRange.value))
    seenEntries.set(SECTION_LANE_SPECTRUM_WINDOW, entriesOf(laneSpectrumWindow.value))
    seenEntries.set(SECTION_MIX_EXCLUDED, entriesOf(mixRecord()))
    seenEntries.set(SECTION_LINT_IGNORES, entriesOf(lintIgnoreRecord()))
    // NP5.6 (NP-D9): документ родился из заготовки — её раскладка УЖЕ на экране и уже записана
    // (restoreOrDefault). Секция описывает ПРОШЛОЕ этого пути: вчерашнюю работу владельца, а после
    // «Очистить» её и вовсе нет, и засев из localStorage подставил бы ту же вчерашнюю дорожку в секцию
    // нового документа. Поэтому прочитанное не разбирается вовсе.
    sectionFollows.set(SECTION_LANES, followProjectSection(key, SECTION_LANES, land((aStored) => {
      if (aTemplate === null) applyStoredLanes(key, aStored)
    }), true))
    sectionFollows.set(SECTION_LANE_SPECTRUM, followProjectSection(key, SECTION_LANE_SPECTRUM, land((aStored) => applyStoredSpectrum(key, aStored)), true))
    sectionFollows.set(SECTION_LANE_SPECTRUM_RANGE, followProjectSection(key, SECTION_LANE_SPECTRUM_RANGE, land((aStored) => applyStoredRange(key, aStored)), true))
    sectionFollows.set(SECTION_LANE_SPECTRUM_WINDOW, followProjectSection(key, SECTION_LANE_SPECTRUM_WINDOW, land((aStored) => applyStoredWindow(key, aStored)), true))
    sectionFollows.set(SECTION_MIX_EXCLUDED, followProjectSection(key, SECTION_MIX_EXCLUDED, land((aStored) => applyStoredMix(key, aStored)), true))
    sectionFollows.set(SECTION_LINT_IGNORES, followProjectSection(key, SECTION_LINT_IGNORES, land(applyStoredLintIgnores), true))
    const follows = [...sectionFollows.values()]
    const [undoChain, shadow] = await Promise.all([
      // VL5.2 fix: adopt from MAIN, not head — main moves atomically with every append, while
      // head is a debounced ref that can lag (races its own append; a save snapshot is a CHILD
      // of the last delta, so a stale head's ancestor walk missed it → «журнал пуст»).
      // undo-log-perf investigation (2026-07-22, owner report — ForestMeditation lost its journal
      // on reopen): a hardcoded limit:300 silently capped this to the newest 300 commits.
      // planUndoLogAdoption needs whichever snapshot's sig matches the freshly-loaded (possibly
      // never re-saved) file — for a from-scratch project that is the bootstrap ROOT snapshot,
      // commit #1, parent null. Past 300 commits that root falls outside the window and no match
      // is found (confirmed live: 531 commits on disk, all intact). First tried untilType:
      // 'snapshot' instead — wrong fix: that stops at the NEAREST snapshot walking back from main
      // (here, 4 commits from the tip), not the one that actually matches; since the file is
      // never re-saved, the only candidate is the root at the FAR end, so the fetch must walk the
      // whole chain, not stop at the first snapshot it meets. No limit: the log is already
      // GC-bounded by the owner's own undo-journal settings (VL-D6), so this is bounded by
      // whatever they've configured, not an arbitrary guess.
      readProjectUndoLogChainFor(key, { from: 'main' }),
      // shadow-model SM3.1: тень расписания — единственный источник, про который ТОЧНО известно,
      // что он описывает лежащий сейчас на диске файл: сервер сверяет хеш байтов.
      readProjectShadowFor(key),
      ...follows.map((aFollow) => aFollow.ready),
    ])
    // QF2 (замечание 3 критика): экземпляр, чья область уже остановлена, не восстанавливает ничего —
    // его ответы приходят из чужого времени (в общем прогоне bun — от стаба следующего файла).
    if (!current()) return

    // VL4.2 (VL-D5): adopt the history window from the commit log — the chain from head down to
    // the snapshot whose signature matches the freshly-loaded file; deltas above the anchor are
    // the previous session's unsaved tail and become REDO. A mismatch is no longer a loss: the
    // log stays intact on the server. An EMPTY log simply starts a fresh history — the v3
    // migration path is gone (undo-legacy-removal).
    const m = model.value
    // shadow-model SM3.1 (SM-D1): ПЕРЕД тем как журнал начнёт применять свои дельты, сажаем модель
    // в то пространство идентификаторов, в котором эти дельты и записывались.
    //
    // Почему это лучше прежнего пути. Файл идентификаторов не хранит, поэтому каждое открытие
    // чеканит их заново, а прежние привязывались обратно ПОЗИЦИОННО — от снимка журнала, про
    // который лишь предполагалось, что он описывает файл. Тень же помечена хешем БАЙТОВ файла, и
    // сервер этот хеш сверяет: matchesSource=true означает «идентификаторы принадлежат ровно тому
    // содержимому, что лежит на диске». Не совпало — тень молча не применяется, и всё работает как
    // раньше: это добавочный, а не заменяющий рубеж, пока SM4.1 не закроет миграцию.
    //
    // ТОЛЬКО при пустой истории. restoreFromProject зовётся на КАЖДОЙ перезагрузке расписания, в том
    // числе на нашей собственной после сохранения — а там модель уже несёт шаги, записанные в
    // прежних идентификаторах. Пересадка id под ними делает эти шаги неприменимыми, и отмена молча
    // отказывает (JPI2.1 честно откажется портить массив). Поймано замком T-03: во втором прогоне
    // потерялась целая отмена. Настоящее открытие приходит сюда с пустой историей — журнал
    // принимается сразу после.
    if (m !== null && shadow !== null && shadow.matchesSource && shadow.shadow !== null) {
      if (m.historySteps.length === 0) {
        const shadowRebase = m.rebasePointIdsDetailed(shadow.shadow.schedule as GnauralScheduleData)
        const rebased = rebaseTook(shadowRebase, 'OPEN: shadow ids')
        // F-0019 (владелец 2026-08-11, wakeup.gnaural: тостер «Журнал не смог применить этот шаг» и
        // пустой журнал после перезапуска). Пересадка идентификаторов ОБЯЗАНА пере-приколоть базовый
        // снимок журнала: buildModel снял его мгновением раньше — со свежечеканенными id, — и если
        // лог пуст, именно этот снимок станет КОРНЕМ. Дельты же пишутся уже в теневом пространстве,
        // и на следующем открытии корень не знает ни одного их id: замерено в логе владельца —
        // пересечение корень∩дельта = 0, тень∩дельта = 16 из 16.
        if (rebased) {
          undoLogBaseScheduleWithIds = m.toScheduleWithIds()
          // И зеркало Vue: пересадка создаёт НОВЫЕ объекты точек, а `voices` — копия, снятая до неё.
          // Без этой строки всё, что читает зеркало (график, цель формы точки с её сверкой личности
          // PTI-D1), до первой правки живёт в мёртвом пространстве идентификаторов.
          syncSchedule()
        }
        journalDiag('OPEN: shadow ids', {
          rebased,
          points: `${shadowRebase.rebasedPoints}/${shadowRebase.totalPoints}`,
          savedAt: shadow.shadow.savedAtMs,
          hash: shadow.shadow.sourceHash.slice(0, 12),
        })
      } else {
        journalDiag('OPEN: shadow ids SKIPPED — модель уже несёт историю', { steps: m.historySteps.length })
      }
    }
    if (m !== null && undoChain !== null) {
      undoLogMainTip = undoChain.refs.main
      undoLogLastSentHead = undoChain.refs.head
      undoTags.value = { ...undoChain.refs.tags } // VL-D9: the named refs feed the panel badges
      let synced: readonly GTrackUndoStep[] = []
      let ready = true
      // JF7.10: the file's own signature, taken BEFORE anything touches the model — the one thing
      // that answers «показывает ли редактор файл или что-то из журнала» without interpretation.
      const fileSig = m.currentSignature
      // editor-tabs ET3.2 (ET-D22): «очищать при закрытии» стирает журнал при закрытии вкладки и выходе,
      // а НЕ при открытии — открытием теперь бывает и переключение вкладки («Выгружать»), и восстановление
      // после перезапуска. На открытии стирается только журнал, помеченный аварийным выходом прошлого
      // сеанса (journal-wipe-on-open.ts).
      if (undoJournalSettings.value.clearOnClose && takeJournalWipeOnOpen(key)) {
        if (undoChain.commits.length > 0) void clearProjectUndoLogFor(key)
      } else if (undoChain.commits.length > 0) {
        // F-0019: обе прикидки идут по ВРЕМЕННЫМ моделям — отказ внутри них не жест пользователя.
        let plan = withReplayProbe(() => planUndoLogAdoption(undoChain.commits, m.currentSignature))
        let rebaseRefused = false
        let externalSynced: readonly GTrackUndoStep[] | null = null
        if (plan === null && undoChain.refs.head !== null && undoChain.refs.head !== undoChain.refs.main) {
          // VL5.2 round 2: the anchor may be a SIDE snapshot of a mid-history save — it lives
          // off the main line and is reachable only through the head ref.
          const headChain = await readProjectUndoLogChainFor(key, { from: 'head', limit: 50 })
          if (layerDisposed || reqId !== projectRestoreReqId || key !== filePath.value || m !== model.value) return
          if (headChain !== null && headChain.commits.length > 0) {
            plan = withReplayProbe(() => planUndoLogAdoption(undoChain.commits, m.currentSignature, headChain.commits))
          }
        }
        // F-0022 (владелец, 2026-08-12): «Подвинул точку. Закрыл программу. Перезаписал gnaural файл
        // из архива… Перемещения есть в журнале, но они серые… хронологически undo должно отменить
        // замену файла, а потом перемещение точки».
        //
        // Копия из архива СОВПАЛА с записанным состоянием (у него — с базовым снимком), и журнал
        // прочитал это как «курсор стоит здесь»: правки уехали в повтор. Для нашей собственной
        // перемотки это верно — так курсор и переживает перезапуск, — но здесь байты НЕ наши, и
        // тогда совпадение случайно: подмена файла произошла ПОСЛЕ правок, а не вместо них.
        //
        // Различает их тень: matchesSource=false — сервер сверил хеш, на диске не наша последняя
        // запись. Тогда подмена записывается шагом поверх head, и отмена идёт по хронологии. Тени
        // нет вовсе (свежая машина, миграция) — судить не по чему, оставляем прежнее поведение.
        if (
          plan !== null && undoChain.refs.head !== null &&
          shadow !== null && shadow.shadow !== null && !shadow.matchesSource
        ) {
          const headPosition = plan.positionCids.indexOf(undoChain.refs.head)
          if (headPosition >= 0 && headPosition !== plan.journal.cursor) {
            const asExternal = withReplayProbe(() => adoptExternalChange(m, undoChain))
            if (asExternal !== null) {
              journalDiag('OPEN: файл совпал с ЗАПИСАННЫМ состоянием, но байты не наши — подмена записана шагом', {
                matchedCursor: plan.journal.cursor,
                headPosition,
                steps: asExternal.length + 1,
              })
              externalSynced = asExternal
              plan = null
            }
          }
        }
        if (plan !== null) {
          // BM1.3 (BM-D2) + JF7.8: align the model's fresh point ids with the log's id space BEFORE
          // the point-form deltas apply. A .gnaural file stores NO point ids, so every open mints new
          // ones (segmentsToPoints) while the log's deltas address points BY id.
          // The reference is the state at the plan's CURSOR — not the anchor snapshot. Since replay
          // adoption (JF7.3) the file normally sits several deltas ABOVE the anchor, so rebasing
          // against the anchor failed its content gate and silently left the ids foreign. Then every
          // undo removed NOTHING (no id matched) and spliced the recorded points back in, growing the
          // voice and scrambling its order — the owner's «в нём полная каша, точки перепутаны
          // местами» (2026-08-02). A journal that cannot address the model is worse than no journal:
          // refuse it instead of letting it corrupt the track.
          const state = plan.stateWithIds
          const stateHasIds = state !== null && state.voices.some((v) => v.entries.some((e) => e.pointId !== undefined))
          const stateRebase = stateHasIds ? m.rebasePointIdsDetailed(state!) : null
          if (stateRebase !== null && rebaseTook(stateRebase, 'OPEN: journal anchor')) {
            undoLogBaseScheduleWithIds = m.toScheduleWithIds()
          } else if (!stateHasIds) {
            // A legacy id-less anchor: its whole-voice deltas still apply. Force an id-carrying
            // snapshot on the next edit so future restarts re-anchor cleanly.
            undoLogDeltasSinceSnapshot = UNDO_LOG_SNAPSHOT_EVERY
          } else {
            journalDiag('OPEN: journal REFUSED — point ids do not rebase onto the file state', {
              anchor: plan.anchorCid,
              cursor: plan.journal.cursor,
              steps: plan.journal.steps.length,
              points: `${stateRebase?.rebasedPoints ?? 0}/${stateRebase?.totalPoints ?? 0}`,
            })
            plan = null
            rebaseRefused = true
          }
        }
        if (plan !== null && m.adoptUndoJournal(plan.journal)) {
          undoLogPositions = plan.positionCids
          synced = plan.journal.steps
          // undo-journal-earlier-history-gate EH-D1: the «Ранняя история…» pager shows ONLY when
          // the log really holds DISPLAYABLE history older than the adopted window — the owner's
          // rule is «no button that discovers it has nothing to show». Three anchor-relative tests
          // failed that rule before JF7.8 settled it: the anchor says nothing about what the panel
          // displays, because the adopted window carries EVERY fetched delta, below the anchor
          // included. See undoLogHasEarlierHistory — only a CUT fetch leaves something to page in.
          deepUndoHasEarlier.value = undoLogHasEarlierHistory(undoChain.commits, undoChain.hasMore)
          journalDiag('OPEN: journal ADOPTED', {
            steps: plan.journal.steps.length,
            cursor: plan.journal.cursor,
            anchor: plan.anchorCid,
            commits: undoChain.commits.length,
            head: String(undoChain.refs.head),
          })
          // BM1.4 (владелец, приёмка фазы 1): reopen at the LEFT-OFF position, not at the anchor.
          // JF7.10 (owner, 2026-08-03): the walk to the head ref is GONE — THE FILE WINS.
          //
          // BM1.4 replayed the window to `refs.head` on open, so an exit at an undone middle came
          // back exactly there. That predates write-through: since JF1.1 an undo WRITES the file
          // too (the trail shows «auto-write fires … cursor=7» → «file written»), so the file
          // already holds the left-off state and adoption lands the cursor on it by itself — the
          // walk is a no-op in every normal reopen. The one case where it did move the model is the
          // case where it must not: the file changed since we wrote it, adoption matched some other
          // position, and the walk then silently replaced the FILE's content with the journal's —
          // «в редакторе молча отобразятся старые параметры из журнала, а не новые из файла».
          //
          // What the walk used to heal — a crash inside the 250 ms debounce, where the file is one
          // step behind the log — heals better without it: the un-written tail stays REDOABLE, shown
          // in the journal, one «вперёд» away, instead of being silently re-applied over a file the
          // owner may have edited on purpose.
          refreshEditState(false)
          // F-0006 (SHR-D1, owner 2026-08-07: «чинить»): the quick-close corner of the JF7.10 trade
          // gets its walk back — GATED. The journal commit is one fast POST (plus its pagehide
          // flush) while the file write is a four-stage round (~600 ms) that dies with the window,
          // so «переместил точку и быстро закрыл» lands here with the file one gesture behind the
          // log and the tail dimmed. JF7.10 refused the walk because the file might be the owner's
          // deliberate outside edit — but the shadow (SM3.1, born AFTER that decision) settles
          // provenance: matchesSource means the server hash-verified that the bytes on disk are OUR
          // OWN last write, so «файл — истина» and «журнал — истина» agree and replaying the
          // un-written tail to refs.head merely finishes what the auto-write started. A touched
          // file (hash mismatch) keeps today's behaviour — JF7.10's motivating case stays intact.
          // The walk reuses m.redo() with its JPI2.1 applicability guard (a refusal stops cleanly,
          // nothing half-applied); refreshEditState(false) then recomputes dirty against the FILE
          // and schedules the healing write (QA-I03). No re-append: only the cursor moves, and the
          // server's head already names the target.
          const headCid = undoChain.refs.head
          if (shadow !== null && shadow.matchesSource && shadow.shadow !== null && headCid !== null && !m.inTransaction) {
            const target = plan.positionCids.indexOf(headCid)
            const from = m.historyCursor
            if (target > from) {
              // F-0019: догон хвоста — тоже НЕ жест пользователя (программа только что открылась).
              // Отказ здесь честно ложится в след, но окном пользователя не дёргает.
              withReplayProbe(() => {
                while (m.historyCursor < target && m.redo()) { /* JPI2.1 guard may stop the walk early */ }
              })
              journalDiag('OPEN: un-written tail replayed to head — the shadow proves the file is our own last write (F-0006)', {
                from,
                target,
                cursor: m.historyCursor,
                head: String(headCid),
              })
              syncSchedule()
              refreshEditState(false)
            }
          }
          // F-0022: `??=`, а не `=` — приём внешней правки мог уже отработать выше (совпадение с
          // записанным состоянием при чужих байтах). Второй вызов пересадил бы модель повторно.
        } else if (
          plan === null && !rebaseRefused &&
          (externalSynced ??= withReplayProbe(() => adoptExternalChange(m, undoChain, unloggedWriteKind(shadow)))) !== null
        ) {
          // JF7.11: the file is not on the chain, but the difference IS an edit — made outside the
          // program. It became one journal step; the history continues instead of detaching.
          //
          // F-0024 (владелец 2026-08-20: «делаем (а)»): ЧЬЯ это правка — решает тень, а не догадка.
          // Ночной прогон 2026-08-12 показал картину, где журнал перестал принимать записи, а
          // write-through продолжал писать файл; следующее открытие честно видело расхождение и
          // называло его «Правкой вне программы» — хотя байты в файле наши собственные, и владелец
          // читал в панели ложную причину («правил кто-то снаружи») вместо истинной («журнал
          // отстал»). Тень отвечает на этот вопрос точно: сервер сверяет sha256 файла с хешем,
          // снятым СРАЗУ ПОСЛЕ нашей же записи (schedule-shadow.ts), а пишется она после каждой
          // записи файла. Соседние ветки этим уже пользуются — F-0022 выше (чужие байты при
          // совпавшем состоянии) и догон хвоста F-0006 ниже, — а эта единственная не спрашивала.
          //
          // Премиса измерена, а не предположена (JLR-D4, колонка 6 стенда T-52): за 25 жестов
          // прогонов 2026-08-19 тень описывала файл в 100% случаев, включая жест, чей POST повис в
          // зомби-сокете на 20 с. Ворота и содержимое шага не меняются — меняется только ярлык,
          // поэтому цена ошибки здесь минимальна: шаг остаётся отменяемым, файл не переписывается.
          synced = externalSynced
        } else if (plan === null && !rebaseRefused) {
          // undo-log-perf investigation (2026-07-22): the limit:300 fix needs live confirmation it
          // actually found the right anchor this time — print what got fetched and how close each
          // candidate snapshot's sig came, instead of guessing from a second silent refusal.
          const sig = m.currentSignature
          const snapshots = undoChain.commits.filter((c) => c.type === 'snapshot')
          const detail = snapshots
            .map((c) => {
              const s = snapshotSig(c) ?? ''
              let i = 0
              while (i < s.length && i < sig.length && s[i] === sig[i]) i += 1
              return `${c.cid}(seq=${c.seq},len=${s.length},diffAt=${i})`
            })
            .join(', ')
          journalDiag('OPEN: journal REFUSED — no chain state matches the file (journal shows empty)', {
            replay: lastReplayReport === '' ? 'no usable base snapshot' : lastReplayReport,
            commits: undoChain.commits.length,
            hasMore: undoChain.hasMore,
            main: String(undoChain.refs.main),
            head: String(undoChain.refs.head),
            sigLen: sig.length,
            snapshots: detail === '' ? 'none' : detail,
          })
        }
      }
      undoLogReady = ready
      // JF7.10 (owner, 2026-08-03): the decisive line. showsFile=false means the editor is NOT
      // displaying the file it just loaded — whatever moved it, cursor/steps/dirty name it.
      journalDiag('OPEN: after restore', {
        cursor: m.historyCursor,
        steps: m.historySteps.length,
        dirty: m.isDirty,
        showsFile: sameScheduleContent(m.currentSignature, fileSig), // VCH-D2: content, not colour
        sizes: m.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
      })
      // F-0003: a corrupted file re-opens into a corrupted model, and then every later gesture looks
      // guilty. Arm the tripwire per open and check the restored state FIRST, so the trail says
      // plainly whether the damage arrived with the file or was done in this session.
      resetJournalTripwire()
      journalTripwire(m.schedule, 'OPEN: after restore')
      // shadow-model SM4.1 (миграция): у проектов, заведённых до теней, её нет — строим на первом же
      // открытии. Момент выбран не случайно: здесь журнал уже выровнял идентификаторы модели под своё
      // пространство, то есть в тень уйдут ровно те, которые адресуют дельты. Условия жёсткие:
      //   dirty=false — модель должна описывать файл, иначе тень будет помечена хешем чужого
      //                 содержимого и на следующем открытии молча не применится;
      //   showsFile   — по той же причине: журнал мог увести состояние от файла.
      // Ошибка записи ничего не ломает: без тени работает прежний путь (SM-D7).
      if (
        m === model.value && key === filePath.value
        && !m.isDirty && sameScheduleContent(m.currentSignature, fileSig)
        && (shadow === null || !shadow.matchesSource)
      ) {
        journalDiag('OPEN: shadow migrate', { had: shadow?.shadow !== null && shadow?.shadow !== undefined })
        void writeProjectShadowFor(key, m.toScheduleWithIds())
      }
      // BM1.5 (req 6): the toolbar icon indicates branch PRESENCE — load the summaries eagerly
      // (panel open or not), so branches show the moment the journal opens.
      if (ready) void loadUndoBranches()
      // Edits made before this restore resolved (fast fingers) sync now via the normal diff.
      if (ready && m === model.value && m.historySteps.length > synced.length) syncUndoLog(m, synced)
    } else if (m !== null) {
      console.warn('[undo-diag] undo-log chain fetch failed; history sync stays off for this file until reopen')
    }

    // Порядок разбора — прежний: дорожки, спектр, диапазон, окно, микс, скрытия.
    for (const follow of follows) follow.release()
  }

  // GAF1.1: разбор прочитанной секции. `null` — секции НЕТ (и только это: не прочитавшаяся сюда не приходит).
  function applyStoredLanes(key: string, storedLanes: unknown): void {
    if (storedLanes === null) {
      // No section yet -> one-time migration seeded from localStorage (already applied on screen).
      // QF2 (QF-D7): засев — без пометки позиции журнала: localStorage её не знает.
      const local = loadAllStored()[key]
      if (Array.isArray(local) && local.length > 0) writeProjectSectionFor(key, SECTION_LANES, stampLanesSection(local, null))
    } else {
      // QF2 (F-0068, QF-D7): секция сказала, какой позиции журнала она соответствует. Отстала от
      // показанной (крах между отправкой журнала и отправкой секции — измерено) — её догоняет след тех
      // же шагов, что прошёл курсор; совпала или пометки нет — поведение прежнее.
      const stored = readLanesSection(storedLanes)
      const moves = movesSinceJournalStamp(stored.journalAt)
      const mappedLanes = mapStoredLanes(stored.lanes, voicesDisappearingOn(moves))
      // An existing-but-empty section means "no lanes stored": keep the defaults, do NOT reseed.
      // QF2 (замечание 2 критика): след догоняет только раскладку, взятую ИЗ ЭТОЙ секции, — пометка
      // говорит о ней, а не об умолчании или первой краске. Пустая/битая секция — как прежде: умолчание
      // на экране, секция не перезаписывается (PR-D13: умолчания в проект не сеем).
      if (mappedLanes !== null) {
        lanes.value = mappedLanes
        replaySectionLifecycle(SECTION_LANES, moves, LIFECYCLE_TRACE_LANES, stored.journalAt)
      }
    }
  }
  function applyStoredSpectrum(key: string, storedSpectrum: unknown): void {
    if (storedSpectrum !== null && typeof storedSpectrum === 'object') {
      const out: Record<number, SpectrogramSettings> = {}
      for (const [idStr, raw] of Object.entries(storedSpectrum)) out[Number(idStr)] = mergeStoredSettings(raw)
      laneSpectrum.value = out
    } else {
      const local = loadAllSpectrum()[key]
      if (local !== undefined && local !== null && Object.keys(local).length > 0) {
        writeProjectSectionFor(key, SECTION_LANE_SPECTRUM, local)
      }
    }
  }
  function applyStoredRange(key: string, storedRange: unknown): void {
    if (storedRange !== null && typeof storedRange === 'object') {
      const out: Record<number, LaneSpectrumRange> = {}
      for (const [idStr, raw] of Object.entries(storedRange)) {
        const r = sanitizeLaneSpectrumRange(raw)
        if (r !== null) out[Number(idStr)] = r
      }
      laneSpectrumRange.value = out
    } else {
      const local = loadAllSpectrumRange()[key]
      if (local !== undefined && local !== null && Object.keys(local).length > 0) {
        writeProjectSectionFor(key, SECTION_LANE_SPECTRUM_RANGE, local)
      }
    }
  }
  function applyStoredWindow(key: string, storedWindow: unknown): void {
    if (storedWindow !== null && typeof storedWindow === 'object') {
      const out: Record<number, number> = {}
      for (const [idStr, raw] of Object.entries(storedWindow)) {
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) out[Number(idStr)] = raw
      }
      laneSpectrumWindow.value = out
    } else {
      const local = loadAllSpectrumWindow()[key]
      if (local !== undefined && local !== null && Object.keys(local).length > 0) {
        writeProjectSectionFor(key, SECTION_LANE_SPECTRUM_WINDOW, local)
      }
    }
  }
  function applyStoredMix(key: string, storedMix: unknown): void {
    if (storedMix === null) {
      const local = loadAllMix()[key]
      if (Array.isArray(local) && local.length > 0) writeProjectSectionFor(key, SECTION_MIX_EXCLUDED, stampMixSection(local, null))
    } else {
      // QF2 (QF-D7): то же, что у дорожек выше, — своей пометкой: секции пишутся порознь и отстают порознь.
      const stored = readMixSection(storedMix)
      if (stored.excluded !== null) {
        excludedFromMix.value = new Set(stored.excluded.filter((n): n is number => typeof n === 'number'))
        const moves = movesSinceJournalStamp(stored.journalAt)
        replaySectionLifecycle(SECTION_MIX_EXCLUDED, moves, LIFECYCLE_TRACE_MIX, stored.journalAt)
        // GAF-D4: шаги, переигранные по пометке, могли быть сделаны ДО правки владельца, пока секция не
        // читалась (добавил голос, исключил его из микса), — последнее слово за правкой.
        const touched = touchedEntries.get(SECTION_MIX_EXCLUDED)
        if (moves.length > 0 && touched !== undefined && touched.size > 0) {
          const next = new Set(excludedFromMix.value)
          for (const [id, value] of touched) {
            if (value === undefined) next.delete(Number(id))
            else next.add(Number(id))
          }
          excludedFromMix.value = next
          persistMix()
        }
      }
    }
  }
  function applyStoredLintIgnores(storedLintIgnores: unknown): void {
    // LP3.2: скрытия линта. Санитайзер строгий — правило сверяется со списком известных: файл
    // проекта переживает версии редактора, и неизвестное правило иначе висело бы мёртвым скрытием.
    if (Array.isArray(storedLintIgnores)) {
      lintIgnores.value = storedLintIgnores.flatMap((raw): GTrackLintIgnore[] => {
        if (typeof raw !== 'object' || raw === null) return []
        const { voiceId, rule } = raw as { voiceId?: unknown; rule?: unknown }
        return typeof voiceId === 'number' && isGTrackLintRule(rule) ? [{ voiceId, rule }] : []
      })
    }
  }

  // Edit state (dirty / undo / redo). Declared BEFORE the immediate schedule watch so that watch can
  // refresh it when the model is rebuilt (on file switch AND after a Save reload) — otherwise the
  // flags would keep the previous file's/edit's values.
  const dirty = ref(false)
  const canUndo = ref(false)
  const canRedo = ref(false)
  // UG3.1 (req 3): a reactive mirror of the action log for the operations panel. The model mutates
  // its history container in place, so a fresh array copy per refresh is what makes Vue re-render.
  const undoSteps = shallowRef<readonly GTrackUndoStep[]>([])
  const undoCursor = ref(0)
  // PR2.2 (PR-D8): every user-edit path already funnels through refreshEditState(), so it doubles
  // as the undo-journal persist hook. The model rebuild (and journal adoption itself) pass false —
  // persisting there would overwrite the stored journal with an empty baseline before it is adopted.
  // PS7.1 (владелец 2026-08-10, приёмка П7 не прошла): «при отмене добавления точки активной должна
  // стать точка, если она вообще была, та, которая была активной на момент добавления».
  //
  // Механизм универсальный, а не «для вставки»: каждый шаг запоминает выделение, каким оно было В
  // МОМЕНТ ЖЕСТА, и отмена этого шага его возвращает. Иначе выделение остаётся ПОЗИЦИОННЫМ и после
  // удаления вставленной точки тот же индекс указывает уже на следующую — ровно то, что владелец и
  // увидел (была #2, добавил, отменил, стала #3).
  //
  // PS7.2 (владелец 2026-08-11: «Нужно расширить формат журнала»): пометка живёт В САМОМ ШАГЕ и
  // едет в журнал, поэтому переживает перезапуск. Первая версия держала её в карте сессии — шаги,
  // поднятые с диска, откатывались по-старому. Ставим зонд модели: она снимает выделение в НАЧАЛЕ
  // транзакции, до того как операция успеет его переставить. Правила снятия и восстановления —
  // в step-selection.ts (проверяемы юнитами в обе стороны, как того требует F-0010).
  const attachSelectionProbe = (aModel: GTrackModel): GTrackModel => {
    aModel.selectionProbe = () => captureStepSelection(selection.value, aModel.schedule.voices)
    aModel.deltaIdMismatchReporter = reportDeltaIdMismatch // ET2.2: отказ дельты — флаг ЭТОГО слоя
    return aModel
  }

  function refreshEditState(persistJournal = true): void {
    const perfStart = perfNow()
    const m = model.value
    const prevSteps = undoSteps.value
    // JF7.5: the owner's ACTIONS as the model sees them — one line per committed gesture.
    if (m !== null && m.historySteps.length !== prevSteps.length) {
      const last = m.historySteps[m.historySteps.length - 1]
      journalDiag('edit committed', {
        kind: last?.kind ?? '-',
        step: last?.id ?? '-',
        steps: m.historySteps.length,
        cursor: m.historyCursor,
        was: prevSteps.length,
      })
    }
    dirty.value = m?.isDirty ?? false
    canUndo.value = m?.canUndo ?? false
    canRedo.value = m?.canRedo ?? false
    undoSteps.value = m === null ? [] : [...m.historySteps] // UG3.1: new ref -> panel re-renders
    undoCursor.value = m?.historyCursor ?? 0
    // JF1.1 (JF-D2): write-through — the file follows the journal. Any refresh that leaves the
    // model dirty schedules the debounced save; a refresh that reached the saved baseline (undo
    // back to it, markSaved) cancels nothing — the timer re-checks dirty when it fires.
    // JF1.2: while a file conflict awaits arbitration, nothing schedules.
    if (dirty.value && fileConflict.value === null) scheduleAutoWrite()
    const journalStart = perfNow()
    refreshPersistedIds(computePersistedJournal()) // UG4.1b: keep the doomed marking fresh
    perfLogVerbose('refreshEditState:computePersistedJournal', journalStart)
    // VL4.2: the hook that used to write the whole v3 journal now diffs the history against the
    // synced position map and queues the increment. The persistJournal=false paths (rebuild,
    // adoption) set the map themselves — a diff there would mis-parent the chain.
    if (persistJournal && m !== null) {
      const syncStart = perfNow()
      syncUndoLog(m, prevSteps)
      perfLogVerbose('refreshEditState:syncUndoLog', syncStart)
    }
    perfLogVerbose('refreshEditState', perfStart, m === null ? {} : scheduleSize(m.schedule))
  }

  // JF1.2 (JF-D9): arbitration for an EXTERNAL change to the current file. Two detectors feed one
  // state: buildModel holds a same-path reload that would drop unwritten edits, and saveEdits
  // refuses to overwrite a file whose mtime moved outside our own writes. While a conflict is
  // pending the auto-write stays suspended; the dialog (TracksPanel) calls resolveFileConflict.
  const fileConflict = shallowRef<GTrackFileConflict | null>(null)
  let lastKnownFileMtime: number | null = null
  let adoptExternalReload = false
  // NP7.13 (владелец: «Файл изменён снаружи … Хотя никто не трогал этот файл»). Оба детектора выше
  // узнавали о НАШЕЙ записи только из ОТВЕТА на неё: saveEdits сдвигал базу mtime из ответа, а
  // buildModel считал перезагрузку своей по флагу post-save, который взводится тоже после ответа.
  // Запись, дошедшая до диска с потерянным ответом (обрыв после rename; повтор POST получает 409,
  // потому что первый экземпляр уже сдвинул mtime), и уведомление сервера, обогнавшее ответ, обе
  // выглядели внешней правкой. Теперь «своя» — это то, что ЛЕЖИТ НА ДИСКЕ: запись помнит своё
  // содержимое, пока её судьба не выяснена, и сверяется с диском, когда ответ не пришёл или пришёл
  // позже перезагрузки. Внешняя правка — всё ещё то, чего мы не писали: её ловят те же два детектора.
  interface OwnWrite {
    readonly path: string
    /** Ровно то, что ушло в POST: сверка с диском — побайтная, без допусков. */
    readonly content: string
    /** Флаги post-save (JF7.4 / F-0004) для перезагрузки, которую эта запись вызвала. */
    readonly stepId: string | null
    readonly cursor: number
    /** LER-D1 (F-0134): подпись содержимого модели, ушедшего в эту запись, — третья половина того же теста. */
    readonly signature: string
    /** true — судьбу записи ещё выясняет сам saveEdits; false — ответ потерян и диск молчал:
     *  выяснять будет следующий контакт (перезагрузка или запись). */
    inFlight: boolean
  }
  let ownWrite: OwnWrite | null = null

  // voice-block-restore VBR-D3 (F-0137): текст файла, который клиент знает как ТЕКУЩИЙ, — источник блока, который
  // удаление голоса кладёт в свой шаг (fileBlock), чтобы отмена вернула в файл прежний блок, а не новый из модели.
  // Удаление — один синхронный жест без сети, поэтому текст держится заранее. Что его даёт:
  //  * документ, который запись (saveEdits) прочитала перед патчем, — это и есть диск в эту минуту; легла запись —
  //    ровно отправленный текст;
  //  * свежее чтение после КАЖДОЙ перестройки/выдачи расписания, кроме перезагрузки своей записи (её текст уже
  //    записан выше): открытие, смена файла, внешняя правка, повторная выдача стора. Внешняя правка, меняющая только
  //    незнакомые модели теги, приходит как повторная выдача с той же подписью («dump equals the model BASE») —
  //    без перечтения здесь остался бы устаревший блок, а устаревший блок хуже никакого: возвращает чужое.
  // Поколение: любая более поздняя запись или чтение вытесняет летящее чтение. Пока чтение летит (и когда диск не
  // ответил), текста нет — удаление идёт шагом без поля и говорит об этом строкой следа, а не догадкой.
  // Документ до летящей записи и после неё годятся оба: блок этого голоса в них различается только тем, что проход 1
  // перепишет при возврате (записи, entrycount, description, mono).
  let knownDocument: { readonly path: string; readonly content: string } | null = null
  let knownDocumentGen = 0
  function establishKnownDocument(aPath: string, aContent: string): void {
    knownDocumentGen += 1
    knownDocument = { path: aPath, content: aContent }
  }
  function refreshKnownDocument(aPath: string | null): void {
    const gen = ++knownDocumentGen
    knownDocument = null
    if (aPath === null || !aPath.toLowerCase().endsWith('.gnaural')) return
    void audioApi
      .fetchEditorDocument(aPath)
      .then((doc) => {
        if (gen !== knownDocumentGen || filePath.value !== aPath || typeof doc.content !== 'string') return
        knownDocument = { path: aPath, content: doc.content }
      })
      .catch(() => {
        /* текста нет — удаление скажет об этом строкой следа (VBR-D3) */
      })
  }
  /** VBR-D3: блок голоса в известном тексте файла — или null и строка следа с причиной. */
  function knownFileBlockOf(aVoiceId: number): string | null {
    const path = filePath.value
    const doc = knownDocument
    const reason = doc === null
      ? 'текст файла неизвестен (чтение не пришло или не удалось)'
      : doc.path !== path
        ? 'известный текст — другого файла'
        : null
    const block = reason === null ? extractVoiceBlockLine(doc!.content, aVoiceId) : null
    if (block === null) {
      journalDiag('voice-remove: шаг без fileBlock — отмена запишет блок из модели (VBR-D3)', {
        voice: aVoiceId,
        reason: reason ?? 'голоса нет в известном тексте файла (ещё не записан)',
      })
    }
    return block
  }
  /** Перезагрузка того же файла, пришедшая, пока своя запись не выяснена, — ждёт её исхода. */
  let parkedReload: GnauralScheduleData | null = null
  function resolveFileConflict(choice: 'reload' | 'keepMine'): void {
    const conflict = fileConflict.value
    if (conflict === null) return
    fileConflict.value = null
    lastKnownFileMtime = null // both outcomes adopt a fresh baseline at the next contact
    ownWrite = null // NP7.13: арбитраж решил судьбу файла — прежняя запись больше не «своя»
    parkedReload = null
    if (choice === 'reload') {
      adoptExternalReload = true
      if (conflict.pendingData !== null) {
        buildModel(conflict.pendingData)
      } else {
        void useAudioStore().loadGnauralSchedule(conflict.path, true, 'conflict-reload')
      }
      return
    }
    // keepMine: the next write deliberately overwrites the external version. The patch runs over
    // the freshly fetched document, so external changes OUTSIDE the model's voices still survive.
    scheduleAutoWrite()
  }

  // JF1.1 (JF-D2): the write-through scheduler. Runs the SAME saveEdits path as the manual button
  // (fetch document → patch → optimistic-mtime save → post-save reload through the buildModel
  // guards) on the undo-log tick. Declared here, right after refreshEditState which calls it —
  // everything it reads at RUN time (saving, dragging, saveEdits) is declared later in this
  // factory, but the timer only fires after setup completes (see setup-order TDZ, TE4.8).
  // QF1 (F-0070): таймер один на дебаунс и на повтор отказавшей записи — второго цикла не бывает по
  // построению. Часы приходят параметром (замок задаёт паузы явно), в продакшене — настоящие.
  const retryClock = aOptions.writeRetryClock ?? realWriteRetryClock
  let autoWriteTimer: unknown = null
  /** true — в таймере стоит ПОВТОР отказавшей записи, а не дебаунс правки. */
  let autoWriteRetryArmed = false
  /** QF1: выход/операция дописывают сами (writePendingNow); автозапись тем временем ждёт их. */
  let flushInProgress = false
  let scheduleAfterFlush = false
  function cancelAutoWriteTimer(): void {
    if (autoWriteTimer !== null) retryClock.clearTimeout(autoWriteTimer)
    autoWriteTimer = null
    autoWriteRetryArmed = false
  }
  function scheduleAutoWrite(): void {
    // QF1: пока ждём повтора «занят», новая правка своего таймера не заводит и паузу не сокращает:
    // держатель лечится только временем, долбить файл на каждый жест незачем, а повтор и так запишет
    // ТЕКУЩЕЕ состояние модели. Прочий отказ (сервер отверг содержимое, сервер вернулся) от правки
    // зависеть МОЖЕТ — там правка пробует сразу, обычным дебаунсом; серия при этом та же.
    if (autoWriteRetryArmed && writeRetrySeries?.failure.kind === 'busy') return
    // QF1: выход/операция дописывают сами (writePendingNow) — запомнить и завести после них.
    if (flushInProgress) {
      scheduleAfterFlush = true
      return
    }
    cancelAutoWriteTimer()
    autoWriteTimer = retryClock.setTimeout(() => {
      autoWriteTimer = null
      void runAutoWrite()
    }, UNDO_PUT_DEBOUNCE_MS)
  }

  // QF1 (F-0070, QF-D1): серия отказов записи текущего файла. Правило (паузы, порог плашки, какие
  // отказы «занят») — в write-retry.ts; здесь только состояние. Отказ записи на Windows бывает
  // мгновенным (кто-то читает документ в миг rename) и затяжным (программа держит его открытым), и до
  // этой правки он ждал СЛЕДУЮЩЕЙ правки — без неё файл не догонял редактор вовсе (18 с в находке).
  interface WriteRetrySeries {
    readonly path: string
    /** Время первого отказа серии — от него меряется порог плашки. */
    readonly since: number
    readonly failures: number
    /** Последний отказ серии — его вид решает паузу и подпись. */
    readonly failure: WriteFailure
  }
  let writeRetrySeries: WriteRetrySeries | null = null
  /** Плашка: null — молчим (записано, или занятость ещё не дольше порога). Одна на всю серию. */
  const writeRetryNotice = shallowRef<WriteRetryNotice | null>(null)
  /** Последняя серия, брошенная без записи (для замка и следа; показчик получает событие). */
  const writeRetryAbandoned = shallowRef<{ readonly path: string; readonly cause: WriteFailureCause } | null>(null)
  /** QF1: только общий синглтон говорит с глобальной плашкой; экземпляры замков молчат. */
  const publishNotices = aOptions.publishNotices === true
  function setWriteRetryNotice(aNotice: WriteRetryNotice | null): void {
    // ET2.4: плашка ведётся по файлу — и снятие называет файл, чью плашку снимает (прежняя плашка слоя).
    const path = aNotice?.path ?? writeRetryNotice.value?.path
    writeRetryNotice.value = aNotice
    if (publishNotices) emitWriteRetryEvent(path === undefined ? { type: 'notice', notice: aNotice } : { type: 'notice', notice: aNotice, path })
  }

  /** Запись не удалась: завести повтор с растущей паузой и, если пора, показать плашку. */
  function noteWriteFailure(aPath: string, aError: unknown): void {
    const failure = describeWriteFailure(aError)
    const { kind } = failure
    const now = retryClock.now()
    const series: WriteRetrySeries = writeRetrySeries !== null && writeRetrySeries.path === aPath
      ? { path: aPath, since: writeRetrySeries.since, failures: writeRetrySeries.failures + 1, failure }
      : { path: aPath, since: now, failures: 1, failure }
    writeRetrySeries = series
    const delayMs = writeRetryDelayMs(kind, series.failures)
    const shown = writeRetryNotice.value
    const noticeDue = shown !== null || writeRetryNoticeDue(kind, now - series.since)
    // Обновляется только при смене смысла: одинаковый повтор не трогает плашку вовсе.
    if (noticeDue && (shown === null || shown.kind !== kind || shown.cause !== failure.cause || shown.path !== aPath || shown.code !== failure.code)) {
      setWriteRetryNotice({ kind, cause: failure.cause, path: aPath, code: failure.code })
    }
    journalDiag('file write FAILED — повтор', {
      kind,
      cause: failure.cause,
      failures: series.failures,
      sinceMs: now - series.since,
      retryInMs: delayMs,
      notice: writeRetryNotice.value !== null,
      error: failure.message,
    })
    cancelAutoWriteTimer()
    autoWriteRetryArmed = true
    autoWriteTimer = retryClock.setTimeout(() => {
      autoWriteTimer = null
      autoWriteRetryArmed = false
      if (!writeRetryStillOwned()) {
        endWriteRetrySeries('owner gone', true)
        return
      }
      void runAutoWrite()
    }, delayMs)
  }

  /**
   * QF1: повтор пишет только файл, который этот слой ещё ведёт И который приложение ещё держит открытым.
   * Первая отказавшая попытка — ответ на правку; повтор же идёт сам, через секунды, и обязан убедиться,
   * что его хозяин жив: область слоя не остановлена, путь тот же, а стор аудио АКТИВНОЙ пинии
   * держит этот файл в какой-нибудь вкладке. ET2.4 (ET-D2): прежде условием было «файл ПОКАЗАН»
   * (`displayFilePath`) — пока вкладка одна, это одно и то же; когда вкладок несколько, повтор файла
   * открытой, но не активной вкладки обязан жить, пока вкладка открыта (закрыта — серия кончается как
   * «owner gone», с событием «правки не записаны»). В приложении пиния одна. Во всём прогоне `bun test`
   * модули общие: экземпляр, брошенный прошлым файлом (общий синглтон держит свою давно не активную
   * пинию), без этой проверки повторял бы запись в стаб `fetch` СЛЕДУЮЩЕГО файла — поймано на
   * `new-project-defaults.test.ts` первым же полным прогоном.
   */
  function writeRetryStillOwned(): boolean {
    const series = writeRetrySeries
    if (series === null) return true
    if (layerDisposed || filePath.value !== series.path) return false
    try {
      return useAudioStore().editorTabs.some((aTab) => isSameProjectPath(aTab.path, series.path))
    } catch {
      return false // активной пинии нет — держать файл открытым некому
    }
  }
  /** Область слоя остановлена: таймеры дебаунса и повтора уходят вместе с ней. */
  let layerDisposed = false
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      // ET2.2: слой уходит вместе со своей вкладкой (её заменили или закрыли). Ждущий повтор хозяина
      // больше не найдёт — серия кончается здесь же и так же, как кончил бы её сам повтор («owner
      // gone»): плашка «повторяю…» не висит за ушедшим слоем, и брошенная правка не исчезает молча.
      endWriteRetrySeries('owner gone', true)
      layerDisposed = true
      stopSectionFollows()
      cancelAutoWriteTimer()
    })
  }

  /**
   * Серия кончилась: записано, писать больше нечего, файл сменили или поднят конфликт.
   * `aAbandoned` — кончилась БЕЗ записи, а правки в файл так и не легли (сменили файл, слой ушёл):
   * плашка при этом не имеет права просто исчезнуть — «после успеха плашка уходит», и молчаливое
   * исчезновение прочиталось бы как «записано». Вместо неё — разовое сообщение (показчик плашки).
   */
  function endWriteRetrySeries(aWhy: string, aAbandoned = false): void {
    const series = writeRetrySeries
    if (series === null && writeRetryNotice.value === null && !autoWriteRetryArmed) return
    journalDiag('file write: серия отказов закрыта', { why: aWhy, failures: series?.failures ?? 0, abandoned: aAbandoned })
    writeRetrySeries = null
    if (writeRetryNotice.value !== null) setWriteRetryNotice(null)
    if (autoWriteRetryArmed) cancelAutoWriteTimer()
    if (aAbandoned && series !== null) {
      writeRetryAbandoned.value = { path: series.path, cause: series.failure.cause }
      if (publishNotices) emitWriteRetryEvent({ type: 'abandoned', path: series.path, cause: series.failure.cause })
    }
  }

  /**
   * LWW-D3 (F-0136): «середина жеста» — открытая транзакция модели (живая правка поля PCV-D18, групповая
   * правка) или тяга точки. ОДНО условие на обе точки записи: автозапись до старта (runAutoWrite) и
   * сама запись после ожидания документа (saveEdits), — чтобы правило не разошлось при следующей правке.
   * `dragging` объявлен ниже (тяга); читается только во время записи, не при создании слоя.
   */
  function gestureOpen(aModel: LiveGTrackModel): boolean {
    return aModel.inTransaction || dragging
  }

  async function runAutoWrite(): Promise<void> {
    const m = model.value
    if (m === null || filePath.value === null || !dirty.value) {
      // Писать нечего (отменили до сохранённого, сменили файл): занятый файл больше никому не нужен.
      endWriteRetrySeries('nothing to write')
      return
    }
    if (fileConflict.value !== null) {
      // JF1.2: suspended until the owner arbitrates. QF1: и серия повторов кончилась — дальше решает
      // диалог, а «повторяю…» под ним было бы неправдой.
      endWriteRetrySeries('conflict')
      return
    }
    // Mid-gesture states never reach the file: a save inside an open transaction or a point drag
    // would persist a half-state, and the post-save reload could race the drag's model reference.
    if (saving.value || gestureOpen(m)) {
      journalDiag('auto-write postponed', { saving: saving.value, inTxn: m.inTransaction, dragging })
      scheduleAutoWrite()
      return
    }
    try {
      journalDiag('auto-write fires', { steps: m.historySteps.length, cursor: m.historyCursor, retry: writeRetrySeries?.failures ?? 0 })
      // LWW-D1: 'deferred' — жест открылся, пока запись ждала документ; ждём его конца тем же таймером.
      const outcome = await saveEdits()
      if (outcome === 'skip' || outcome === 'deferred') scheduleAutoWrite()
    } catch (error) {
      // QF1 (F-0070): повтор уже заведён самим saveEdits (noteWriteFailure) — для любого вызывающего,
      // не только для автозаписи. Здесь только след и консоль.
      console.error('[gtrack] auto-write failed; retry scheduled', error)
      // NP7.13: до этой строки отказ записи уходил ТОЛЬКО в консоль, а у WebView2 консоли не видно:
      // в следе владельца за «auto-write fires» не шло ничего, и почему — сказать было нельзя.
      journalDiag('auto-write FAILED', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  // UG4.1 (req 5) + VL-D6: the bounds come from the settings dialog; the default is «хранить
  // всегда». Since VL4.2 the same numbers are forwarded to the SERVER as the undo-log GC policy
  // (the log is unbounded otherwise), while
  // computePersistedJournal below keeps approximating what that GC would trim, so the panel's
  // doomed-row marking retains its meaning. «Очищать при закрытии проекта» = the log is wiped
  // on restore and never appended to: history lives only in memory for the session.
  const { settings: undoJournalSettings } = useUndoJournalSettings()
  const EMPTY_JOURNAL: GTrackUndoJournal = { version: 3, currentSig: '', cursor: 0, steps: [] }

  /** What the CURRENT settings would let survive on disk — the single source of truth shared by the
   *  actual write and the panel's doomed-row marking (UG4.1b, req 13). */
  function computePersistedJournal(): GTrackUndoJournal | null {
    const m = model.value
    if (m === null) return null
    const s = undoJournalSettings.value
    if (s.clearOnClose) return EMPTY_JOURNAL
    return trimUndoJournal(m.exportUndoJournal(s.maxSteps > 0 ? s.maxSteps : Number.MAX_SAFE_INTEGER), {
      maxAgeMs: s.maxAgeDays > 0 ? s.maxAgeDays * 24 * 60 * 60 * 1000 : undefined,
      maxBytes: s.maxSizeKb > 0 ? s.maxSizeKb * 1024 : undefined,
      nowMs: Date.now(),
    })
  }

  // UG4.1b (req 13): ids of the steps that WILL survive closing the file under the current
  // settings. The panel marks everything else as doomed (amber stripe + divider).
  const persistedUndoStepIds = shallowRef<ReadonlySet<string>>(new Set())
  function refreshPersistedIds(journal: GTrackUndoJournal | null): void {
    persistedUndoStepIds.value = new Set((journal?.steps ?? []).map((st) => st.id))
  }

  // --- undo-log sync (undo-versioned-log VL4.2) -----------------------------------------------
  // The append-only commit log replaces the whole-journal v3 write. undoLogPositions maps
  // history POSITIONS (0..steps.length) to the topmost server-chain cid of that state: a delta
  // advances a position, a snapshot/meta re-labels the current one. The map is what gives every
  // new delta its parent and every cursor its head ref.
  /** The reactive ref unwraps the class structurally (private members drop out of the proxy
   *  type) — the sync engine is typed against the public surface it actually touches. */
  type UndoLogModelView = Pick<
    GTrackModel,
    'historyCursor' | 'historySteps' | 'currentSignature' | 'savedSignature' | 'schedule' | 'adoptUndoJournal' | 'toScheduleWithIds'
  >

  let undoLogPositions: (string | null)[] = [null]
  let undoLogMainTip: string | null = null // server refs.main as of the last sync point
  let undoLogLastSentHead: string | null = null
  let undoLogDeltasSinceSnapshot = 0
  let undoLogReady = false // adoption/migration finished for the current file
  // OB3.4: a fork cut synced positions — the abandoned tail becomes a listed branch once the
  // next append moves main past it; the flag tells the append handler to refresh the list then.
  let undoLogForkPending = false
  // BM1.3 (BM-D2): the SAVED state annotated with the model's point ids — the baseline snapshot
  // payload, so a future adoption rebases onto the same id space the deltas reference.
  let undoLogBaseScheduleWithIds: GnauralScheduleData | null = null
  let lastBuiltScheduleData: GnauralScheduleData | null = null
  const UNDO_LOG_SNAPSHOT_EVERY = 50 // VL-D5: an anchor snapshot every K deltas without a save

  function undoLogGcPolicy(): ProjectUndoLogGcPolicy | undefined {
    const s = undoJournalSettings.value
    const policy: { maxCommits?: number; maxAgeMs?: number; maxBytes?: number } = {}
    if (s.maxSteps > 0) policy.maxCommits = s.maxSteps
    if (s.maxAgeDays > 0) policy.maxAgeMs = s.maxAgeDays * 24 * 60 * 60 * 1000
    if (s.maxSizeKb > 0) policy.maxBytes = s.maxSizeKb * 1024
    return Object.keys(policy).length > 0 ? policy : undefined
  }

  /**
   * JF7.1 (владелец, 2026-08-02): «Я написал руками gnaural файл, загрузил его в редактор,
   * поредактировал и после этого хочу вернуть "всё как было" и стереть историю правок» — ONE action
   * on the «Исходное состояние» row: put the state back to position 0 (write-through then rewrites
   * the file with the original content) and wipe the journal whole — in memory and on the server,
   * branches and tags included. `undoLogBaseScheduleWithIds` is re-pinned to the restored state, so
   * the next edit bootstraps its baseline snapshot from THIS state rather than from the edited one.
   */
  function resetToInitialAndClearHistory(): boolean {
    settleLiveEdit() // PCV-D18: a field being typed into does not make this refuse
    const m = model.value
    if (m === null || m.inTransaction) return false
    rollbackToCursor(0)
    undoLogBaseScheduleWithIds = m.toScheduleWithIds()
    clearUndoHistory('all')
    return true
  }

  /**
   * JF7.2 (owner, 2026-08-02: «Я удалил проект wakeup через диалог в настройках и открыл wakeup
   * снова. Откуда взялись данные для панели "Отменённые ветки (12)"?»): the project — and with it
   * the whole server log — can vanish under a running client. Nothing told us: the file did not
   * change, so the model is not rebuilt and restoreFromProject never re-runs, leaving the branch
   * list, deep rows, tags and the position map describing a log that no longer exists.
   *
   * This drops every piece of state that MIRRORS the server log, keeping the model and its
   * in-memory history: the next edit re-bootstraps the log from a fresh baseline.
   */
  /**
   * F-0013 (владелец, 2026-08-10): «если мы удаляем проект у открытого файла, то нужно
   * предупреждать пользователя, что вся текущая история будет удалена и, если он с этим согласен,
   * то удалять текущий журнал из памяти и UI».
   *
   * Удаляется ИСТОРИЯ, а не правки: clearHistory('all') трогает только шаги и курсор, схема и файл
   * остаются как есть — на графике ничего не дёргается, просто отменять больше нечего. Серверный
   * лог уже удалён вместе с проектом, поэтому сюда не входит ни один сетевой вызов (иначе он ушёл
   * бы в мёртвый id и вернулся 404).
   */
  /**
   * F-0014 (владелец, 2026-08-10): «если в момент закрытия программы не закончилась запись журнала
   * на диск, то надо дождаться окончания записи и только потом выйти из программы».
   *
   * Довести до диска ВСЁ, что осталось незаписанным: сам файл (write-through идёт своим дебаунсом
   * в 250 мс — при мгновенном закрытии правка теряется вместе с журналом, измерено) и очередь
   * журнала. Ждать выход обязан обоих: запись файла тянет за собой теневую запись и журнальный
   * коммит, поэтому порядок здесь — файл, потом флаш очередей.
   */
  async function flushPendingWritesBeforeExit(): Promise<void> {
    await writePendingNow('exit')
    await flushPendingProjectWritesAwaited()
  }

  /**
   * QF1 (F-0070, замечание критика 5): то же доведение до диска перед ОПЕРАЦИЕЙ над файлом
   * («Сохранить как», «Переименовать»), но отказ не глотается. Копия читает ДИСК: незаписанная правка
   * в неё не попала бы, а редактор затем открыл бы копию — правки не осталось бы ни в копии, ни в
   * исходнике (только в журнале), и молча. Поэтому — `UnwrittenEditsError` с причиной, и операция
   * отказывает с понятной подписью (stores/project-name.ts).
   */
  async function flushPendingWritesBeforeOperation(): Promise<void> {
    const failure = await writePendingNow('operation')
    await flushPendingProjectWritesAwaited()
    if (failure !== null) throw new UnwrittenEditsError(failure.cause, failure.message)
  }

  /**
   * Дописать незаписанное СЕЙЧАС (выход, операция над файлом). null — файл догнал модель или писать
   * нечего; иначе — отказ последней попытки. «Занят» повторяется в пределах первых трёх пауз правила
   * (EXIT_BUSY_RETRY_BUDGET_MS, см. write-retry.ts — в бюджете выхода AppCore 7 с); прочее — нет: сеть
   * уже отработала свои попытки в resilient-request. Если не вышло, серия повторов продолжается
   * обычным порядком (её таймер оставлен заведённым последним отказом).
   */
  async function writePendingNow(aFor: 'exit' | 'operation'): Promise<WriteFailure | null> {
    // QF1: и дебаунс, и ждущий повтор отказавшей записи — дописываем сами, сейчас (F-0070: именно
    // выход и донёс правку до диска, когда повтора не было).
    cancelAutoWriteTimer()
    // Ждём уже идущее сохранение, потом дописываем то, что не успело начаться.
    // Срок — терпеливый (LAD2.5): запись, которой не хватает процессора, — не зависшая.
    let patience = true
    const stopWaiting = startPatientTimer(() => { patience = false }, SAVING_WAIT_MS)
    while (patience && saving.value) {
      await new Promise((aResolve) => setTimeout(aResolve, 50))
    }
    stopWaiting()
    if (!dirty.value) return null
    if (saving.value || fileConflict.value !== null) {
      // Запись идёт дольше ожидания или файл в арбитраже: правки в файле нет, и сказать это обязаны.
      return { kind: 'failed', cause: fileConflict.value !== null ? 'conflict' : 'internal', code: null, message: 'write still pending' }
    }
    journalDiag(aFor === 'exit' ? 'exit: незаписанная правка — дописываю файл перед выходом' : 'operation: незаписанная правка — дописываю файл перед операцией', {})
    // Пока дописываем здесь, автозапись не заводит параллельной попытки: правка, пришедшая в паузу,
    // будет записана следующей же попыткой этого цикла или, если он кончился, — дебаунсом после него.
    flushInProgress = true
    try {
      return await writePendingLoop(aFor)
    } finally {
      flushInProgress = false
      if (scheduleAfterFlush) {
        scheduleAfterFlush = false
        if (dirty.value && fileConflict.value === null) scheduleAutoWrite()
      }
    }
  }
  async function writePendingLoop(aFor: 'exit' | 'operation'): Promise<WriteFailure | null> {
    const startedAt = retryClock.now()
    for (let attempt = 1; ; attempt += 1) {
      let failure: WriteFailure | null = null
      try {
        const outcome = await saveEdits()
        if (outcome === 'conflict') failure = { kind: 'failed', cause: 'conflict', code: null, message: 'conflict' }
        else if (outcome === 'skip' && dirty.value) failure = { kind: 'failed', cause: 'internal', code: null, message: 'write skipped' }
        // LWW-D2 (F-0136): правка поля открылась, пока запись ждала документ, — запись её не закрывает
        // (это закрыло бы набор на середине), и операция над файлом отказывает с причиной, а не идёт
        // дальше на устаревшем файле. Выход: правку закроет штатный путь закрытия, отказ лишь в след.
        else if (outcome === 'deferred' && dirty.value) failure = { kind: 'failed', cause: 'internal', code: null, message: 'write deferred: a field edit is open' }
      } catch (error) {
        failure = describeWriteFailure(error)
      }
      if (failure === null) return null
      const pause = writeRetryDelayMs('busy', attempt)
      if (failure.kind !== 'busy' || retryClock.now() - startedAt + pause > EXIT_BUSY_RETRY_BUDGET_MS) return failure
      journalDiag('flush: файл занят — короткий повтор', { for: aFor, attempt, pauseMs: pause })
      // Пауза — на часах слоя (замок задаёт её явно); повтор серии, заведённый отказом, снимается:
      // дописываем здесь, одним циклом.
      cancelAutoWriteTimer()
      await new Promise<void>((aResolve) => { retryClock.setTimeout(aResolve, pause) })
      if (!dirty.value) return null
    }
  }

  function forgetJournalAfterProjectDelete(): void {
    settleLiveEdit()
    const m = model.value
    if (m !== null && !m.inTransaction) m.clearHistory('all', 0)
    journalDiag('journal: проект удалён владельцем — история сессии очищена из памяти и UI', {})
    forgetServerJournalState()
  }

  function forgetServerJournalState(): void {
    const key = filePath.value
    if (key !== null) discardPendingUndoLogFor(key)
    undoLogPositions = [null]
    undoLogMainTip = null
    undoLogLastSentHead = null
    undoLogDeltasSinceSnapshot = 0
    undoLogForkPending = false
    deepUndoRows.value = []
    deepUndoHasMore.value = false
    deepUndoLoaded.value = false
    deepUndoHasEarlier.value = false
    deepUndoNextFrom = null
    undoTags.value = {}
    undoBranches.value = []
    undoBranchesLoaded.value = false
    undoBranchRowsByTip.value = new Map()
    refreshEditState(false)
  }

  function resetUndoLogSync(data: GnauralScheduleData | null): void {
    undoLogPositions = [null]
    undoLogMainTip = null
    undoLogLastSentHead = null
    undoLogDeltasSinceSnapshot = 0
    undoLogReady = false
    undoLogForkPending = false
    undoLogBaseScheduleWithIds = null
    lastBuiltScheduleData = data
    deepUndoRows.value = []
    deepUndoHasMore.value = false
    deepUndoLoaded.value = false
    deepUndoHasEarlier.value = false
    deepUndoNextFrom = null
    undoTags.value = {}
    undoBranches.value = []
    undoBranchesLoaded.value = false
    undoBranchRowsByTip.value = new Map()
  }

  /** Queue a snapshot commit of the given state at the model's CURRENT cursor position.
   *  flush: snapshots skip the debounce — they must not sit in a queue the keepalive unload
   *  flush would refuse to carry (VL4.1). */
  function queueUndoLogSnapshot(m: UndoLogModelView, sig: string, schedule: unknown): void {
    const key = filePath.value
    // ET3.2 (ET-D22): журнал пишется и при «очищать при закрытии» — стирает его закрытие вкладки и выход.
    if (key === null || !undoLogReady) return
    const position = m.historyCursor
    const parent = undoLogPositions[position] ?? null
    if (parent === null && undoLogPositions.some((cid) => cid !== null && cid !== undefined)) {
      return // an unsynced hole below this position — cannot chain, skip the anchor
    }
    const cid = `s${Date.now().toString(36)}-${position}`
    const commit: ProjectUndoLogCommitInput = {
      cid,
      parent: parent ?? undoLogMainTip,
      type: 'snapshot',
      atMs: Date.now(),
      payload: { sig, schedule },
    }
    undoLogPositions[position] = cid
    undoLogDeltasSinceSnapshot = 0
    undoLogLastSentHead = cid

    if (position >= m.historySteps.length) {
      // Cursor at the line tip: the snapshot EXTENDS the line — main advances with it (queue).
      queueProjectUndoLogCommitsFor(key, [commit], { gc: undoLogGcPolicy(), flush: true })
      queueProjectUndoLogRefsFor(key, { head: cid })
      return
    }

    // VL5.2 round 2 (owner: «записи журнала должны жить, пока я не почищу их сам»): a save at a
    // MID-history position must NOT hijack main off the line tip — otherwise the redo tail above
    // the cursor becomes an unreachable orphan after a restart. The snapshot hangs off its
    // position as a SIDE commit (advanceMain: false), the head ref marks it, and adoption finds
    // it through the head chain. Pending deltas are drained first so the parent exists.
    void (async () => {
      await flushProjectUndoLogFor(key)
      const result = await appendProjectUndoLogNowFor(key, [commit], { advanceMain: false })
      if (result === null || result.rejectedFrom !== null) {
        console.warn('[undo-log] mid-history save snapshot append failed — adoption after restart may miss the redo tail')
        return
      }
      queueProjectUndoLogRefsFor(key, { head: cid })
    })()
  }

  /** The refreshEditState hook: diff the history against the synced position map, queue the new
   *  deltas (their cids ARE the step ids — server-side idempotency absorbs any re-send), keep
   *  the head ref on the cursor, and drop an anchor snapshot every K deltas (VL-D5). A truncated
   *  redo tail just shortens the map — its commits stay in the log as an orphan branch (VL-D2). */
  function syncUndoLog(m: UndoLogModelView, prevSteps: readonly GTrackUndoStep[]): void {
    const key = filePath.value
    // ET3.2 (ET-D22): журнал пишется и при «очищать при закрытии» — стирает его закрытие вкладки и выход.
    if (key === null || !undoLogReady) return
    const perfStart = perfNow()

    const steps = m.historySteps
    let prefix = 0
    while (prefix < prevSteps.length && prefix < steps.length && prevSteps[prefix]!.id === steps[prefix]!.id) prefix += 1
    if (undoLogPositions.length > prefix + 1) {
      undoLogForkPending = true // synced commits above the fork are about to become a branch
    }
    undoLogPositions.length = Math.min(undoLogPositions.length, prefix + 1)

    const batch: ProjectUndoLogCommitInput[] = []
    if (steps.length > prefix) {
      if (undoLogPositions[prefix] === null || undoLogPositions[prefix] === undefined) {
        const allEmpty = undoLogPositions.every((cid) => cid === null || cid === undefined)
        if (!allEmpty) {
          console.warn('[undo-diag] undo-log sync skipped: unsynced position below the new step (graft boundary)')
          return
        }
        // F-0013 (владелец, 2026-08-10: «удалить проект … журнал пуст»): пустая карта позиций при
        // НЕПУСТОЙ истории означает, что лог под нами исчез или был сброшен (проект удалён из
        // настроек, сервер отверг цепочку с unknown-parent). Раньше здесь стоял тот же warn и
        // выход — журнал переставал писаться до перезагрузки, молча. Переукореняемся с НУЛЯ:
        // базовый снимок плюс ВСЕ шаги сессии. Коммиты идемпотентны по cid (их cid — id шагов),
        // поэтому повторная отправка безопасна.
        if (prefix !== 0) {
          journalDiag('undo-log: позиции потеряны — переукореняю журнал целиком', { steps: steps.length, prefix })
          prefix = 0
        }
        // Baseline (VL-D5): the first delta of an empty/foreign log chains onto a snapshot of
        // the LOADED file state, which itself chains onto the server main tip (or roots).
        // BM1.3: the id-annotated twin is preferred — the deltas above reference those ids.
        // JF7.1: the sig is computed FROM the payload (snapshotSig readers match it against file
        // content) — m.savedSignature described the SAVED state, which equals the payload only in
        // the fresh-open case; after the below-window prune the payload is position 0's state.
        const baseCid = `s${Date.now().toString(36)}-base`
        let baseSchedule = undoLogBaseScheduleWithIds ?? lastBuiltScheduleData
        // F-0019: последний рубеж перед диском. Корень в ЧУЖОМ пространстве идентификаторов — это
        // мёртвый журнал, и узнаётся это только на следующем запуске, сутки спустя. Причину (тень
        // пересаживает id уже после того, как buildModel снял базу) чинит место выше; здесь стоит
        // сторож на случай любого другого пути, который забудет пере-приколоть базу.
        //
        // Что делаем, когда поймали: укореняем журнал ЖИВЫМ состоянием — снимок описывает позицию
        // «сейчас», шаги этой сессии в лог не попадают (в памяти они остаются, отмена работает).
        // Потерять начало сессии — плохо; отдать журнал целиком, как сейчас, — хуже.
        let rootAtPosition = 0
        const liveWithIds = m.toScheduleWithIds()
        if (!baseSharesPointIdentity(baseSchedule as IdentitySchedule | null, liveWithIds)) {
          journalDiag('*** КОРЕНЬ ЖУРНАЛА В ЧУЖОМ ПРОСТРАНСТВЕ ID — укореняю по живому состоянию ***', {
            steps: steps.length,
            prefix,
            dropped: steps.length - prefix,
          })
          console.warn('[undo-diag] root snapshot rejected: foreign point-id space (F-0019) — rooting the log at the live state')
          baseSchedule = liveWithIds
          rootAtPosition = steps.length
          prefix = steps.length
        }
        batch.push({
          cid: baseCid,
          parent: undoLogMainTip,
          type: 'snapshot',
          atMs: Date.now(),
          payload: {
            sig: baseSchedule === null ? m.savedSignature : scheduleContentSignature(baseSchedule as GnauralScheduleData, preparseVoiceIds.value),
            schedule: baseSchedule,
          },
        })
        undoLogPositions[rootAtPosition] = baseCid
      }
      for (let i = prefix; i < steps.length; i += 1) {
        const step = steps[i]!
        batch.push(stepToCommitInput(step, undoLogPositions[i]!))
        undoLogPositions[i + 1] = step.id
      }
      undoLogDeltasSinceSnapshot += steps.length - prefix
    }
    if (batch.length > 0) {
      // JF7.5: what the journal is asked to persist for this edit — the client half of the pair the
      // server logs on arrival.
      journalDiag('journal queue', {
        commits: batch.length,
        kinds: batch.map((c) => c.type[0]).join(''),
        first: batch[0]!.cid,
        parent: String(batch[0]!.parent),
        prefix,
        steps: steps.length,
      })
      // JPI7.1: head едет ВМЕСТЕ с пакетом. Отдельной очередью со своим дебаунсом он терялся —
      // измерено: клиент посчитал head=<новая вершина>, коммит записался, а PUT со ссылкой до
      // сервера не дошёл вовсе, и после перезапуска курсор оказывался на шаг позади.
      queueProjectUndoLogCommitsFor(key, batch, {
        gc: undoLogGcPolicy(),
        ...(undoLogPositions[m.historyCursor] === undefined || undoLogPositions[m.historyCursor] === null
          ? {}
          : { head: undoLogPositions[m.historyCursor]! }),
      })
      const withBatch = undoLogPositions[m.historyCursor] ?? null
      if (withBatch !== null) undoLogLastSentHead = withBatch
    }

    if (undoLogDeltasSinceSnapshot >= UNDO_LOG_SNAPSHOT_EVERY) {
      queueUndoLogSnapshot(m, m.currentSignature, m.toScheduleWithIds()) // BM1.3: anchors carry ids
    }

    // JPI7.1: head — это позиция КУРСОРА в серверном журнале, и именно из неё после перезапуска
    // берётся, сколько шагов считать применёнными. Если positions[cursor] пуст, ссылка НЕ
    // обновляется вовсе и на сервере остаётся прежняя — то есть курсор после рестарта окажется не
    // там, где был. Логируем и обновление, и пропуск: у владельца head застрял на базовом снимке
    // при main, ушедшем на 27 коммитов вперёд.
    const head = undoLogPositions[m.historyCursor] ?? null
    if (head !== null && head !== undoLogLastSentHead) {
      undoLogLastSentHead = head
      queueProjectUndoLogRefsFor(key, { head })
      journalDiag('refs head', { head, cursor: m.historyCursor, steps: m.historySteps.length })
    } else if (head === null) {
      journalDiag('refs head SKIPPED — позиция курсора не синхронизирована', {
        cursor: m.historyCursor,
        steps: m.historySteps.length,
        positions: undoLogPositions.length,
        lastSent: String(undoLogLastSentHead),
      })
    }
    perfLogVerbose('syncUndoLog', perfStart, { queued: batch.length })
  }

  // --- deep history + checkout + tags (VL5.1) -------------------------------------------------
  // The panel's in-memory window covers the adopted steps; everything OLDER lives only in the
  // log. Deep rows page down the parent chain from position 0; «Применить» on one reconstructs
  // that state (snapshot anchor + redo of the deltas above it) and applies it as ONE normal
  // 'checkout' edit — the rollback itself lands in the history and is undoable.
  const deepUndoRows = shallowRef<readonly GTrackDeepUndoRow[]>([])
  const deepUndoHasMore = ref(false)
  const deepUndoLoaded = ref(false)
  const deepUndoLoading = ref(false)
  // undo-journal-earlier-history-gate EH-D1 (owner 2026-07-24, «зачем "Ранняя история…", если клик
  // её прячет»): whether the log holds any commit OLDER than the adopted window — i.e. whether the
  // «Ранняя история…» pager has anything to fetch. Set from the oldest fetched commit's parent at
  // adoption (parent === null = the window starts at the log root / a GC graft root, nothing older);
  // false until then. undoLogPositions[0] cannot answer this: adoption overwrites it with position
  // 0's own snapshot cid, so it is non-null even for a root-anchored window (EH-D1).
  const deepUndoHasEarlier = ref(false)
  let deepUndoNextFrom: string | null = null
  const undoTags = shallowRef<Readonly<Record<string, string>>>({})
  const DEEP_UNDO_PAGE = 50

  function deepRowOfCommit(commit: ProjectUndoLogCommit): GTrackDeepUndoRow {
    if (commit.type === 'delta') {
      const step = commitToStep(commit)
      if (step !== null) {
        return { cid: commit.cid, type: 'delta', kind: step.kind, label: step.label, atMs: commit.atMs, step }
      }
    }
    return {
      cid: commit.cid,
      type: commit.type === 'snapshot' ? 'snapshot' : 'meta',
      kind: commit.type,
      label: '',
      atMs: commit.atMs,
      step: null,
    }
  }

  // undo-orphan-branches (OB-D1/OB-D5): the abandoned branches — flat tip summaries plus lazily
  // fetched per-branch chains (the ordinary chain GET from=tip&limit=commits, OB-D5). Selection
  // and «Применить» reuse the deep-row checkout path unchanged (OB-D2).
  const undoBranches = shallowRef<readonly ProjectUndoLogBranch[]>([])
  const undoBranchesLoaded = ref(false)
  const undoBranchesLoading = ref(false)
  const undoBranchRowsByTip = shallowRef<ReadonlyMap<string, readonly GTrackDeepUndoRow[]>>(new Map())

  async function loadUndoBranches(): Promise<void> {
    const key = filePath.value
    if (key === null || !undoLogReady || undoBranchesLoading.value) return
    const perfStart = perfNow()
    undoBranchesLoading.value = true
    try {
      const branches = await readProjectUndoLogBranchesFor(key)
      if (key !== filePath.value) return
      // JF7.2 (owner: «в журнале несколько пустых веток»): a branch made only of anchor snapshots
      // has nothing to show — snapshots are storage machinery and never become rows (JF1.4 round
      // 5), so listing such a tip offers an expander that opens empty. The server already counts
      // them, so the filter costs nothing and the «Отменённые ветки (N)» badge becomes honest.
      undoBranches.value = (branches ?? []).filter((b) => b.commits - b.snapshots > 0)
      undoBranchesLoaded.value = true
      undoBranchRowsByTip.value = new Map()
      perfLog('loadUndoBranches', perfStart, { branches: undoBranches.value.length })
    } finally {
      undoBranchesLoading.value = false
    }
  }

  async function loadUndoBranchSteps(tip: string): Promise<void> {
    const key = filePath.value
    const branch = undoBranches.value.find((aBranch) => aBranch.tip === tip)
    if (key === null || branch === undefined || undoBranchRowsByTip.value.has(tip)) return
    const chain = await readProjectUndoLogChainFor(key, { from: tip, limit: branch.commits })
    if (chain === null || key !== filePath.value) return
    const next = new Map(undoBranchRowsByTip.value)
    // JF1.4 round 5 (owner: «какой в них смысл для пользователя?»): anchor snapshots are storage
    // machinery — a snapshot sits at the SAME position as its neighbouring delta, so checking out
    // either gives the identical state. They stay in the log (checkout/adoption read them) but are
    // not events and are not shown.
    next.set(tip, chain.commits.filter((c) => c.type !== 'snapshot').map(deepRowOfCommit))
    undoBranchRowsByTip.value = next
  }

  /** OB-D3: delete the tip's exclusive suffix; 'tagged' surfaces the 409-protection distinctly. */
  async function deleteUndoBranch(tip: string): Promise<'ok' | 'tagged' | 'failed'> {
    const key = filePath.value
    if (key === null) return 'failed'
    const result = await deleteProjectUndoLogBranchFor(key, tip)
    if (result === null) return 'failed'
    if ('error' in result) return result.error.includes('tagged') ? 'tagged' : 'failed'
    undoBranchesLoaded.value = false
    await loadUndoBranches()
    return 'ok'
  }

  /** Fetch the next page of pre-window history (newest-first pages appended at the end). */
  async function loadDeepUndoHistory(): Promise<void> {
    const key = filePath.value
    if (key === null || !undoLogReady || deepUndoLoading.value) return
    const firstLoad = !deepUndoLoaded.value
    const from = firstLoad ? undoLogPositions[0] : deepUndoNextFrom
    if (from === null || from === undefined) {
      deepUndoLoaded.value = true
      deepUndoHasMore.value = false
      return
    }
    deepUndoLoading.value = true
    try {
      const chain = await readProjectUndoLogChainFor(key, { from, limit: DEEP_UNDO_PAGE + 1 })
      if (chain === null || key !== filePath.value) return
      // The first page starts AT position 0's own commit — drop it, the «initial» row covers it.
      const commits = firstLoad ? chain.commits.slice(1) : chain.commits
      const last = commits[commits.length - 1] ?? (firstLoad ? chain.commits[0] : undefined)
      deepUndoNextFrom = last === undefined ? null : last.parent
      // JF1.4 round 5: snapshots are hidden from the view (same state as the neighbouring delta),
      // but the pagination above walks the UNfiltered chain — a snapshot-heavy page must not stall.
      deepUndoRows.value = [...deepUndoRows.value, ...commits.filter((c) => c.type !== 'snapshot').map(deepRowOfCommit)]
      deepUndoHasMore.value = deepUndoNextFrom !== null
      deepUndoLoaded.value = true
    } finally {
      deepUndoLoading.value = false
    }
  }

  /** BM2.2: rebuild the schedule state AT a log commit (snapshot anchor + redo of the deltas
   *  above it) — the shared reconstruction behind checkout (VL5.1) and merge (BM-D5). */
  async function reconstructLogStateAt(key: string, cid: string): Promise<GTrackModel | 'no-snapshot' | 'failed'> {
    const chain = await readProjectUndoLogChainFor(key, { from: cid, untilType: 'snapshot', limit: 300 })
    if (chain === null || key !== filePath.value) return 'failed'
    const anchor = chain.commits[chain.commits.length - 1]
    const anchorSig = anchor === undefined ? null : snapshotSig(anchor)
    if (anchor === undefined || anchorSig === null) return 'no-snapshot'

    let temp: GTrackModel
    try {
      const payload = anchor.payload as { schedule?: unknown }
      // BM1.3: old periodic snapshots stored the editable (points) shape — normalize both forms.
      const schedule = normalizeScheduleData(payload.schedule)
      if (schedule === null) return 'failed'
      temp = new GTrackModel(schedule, [], createGTrackHistory())
      temp.deltaIdMismatchReporter = reportDeltaIdMismatch // ET2.2: реконструкция по жесту — флаг этого слоя
    } catch {
      return 'failed'
    }
    if (temp.currentSignature !== anchorSig) return 'failed' // foreign snapshot payload

    const deltas = [...chain.commits].reverse().filter((c) => c.type === 'delta')
    const steps: GTrackUndoStep[] = []
    for (const c of deltas) {
      const step = commitToStep(c)
      if (step === null) return 'failed'
      steps.push(step)
    }
    if (steps.length > 0) {
      if (!temp.adoptUndoJournal({ version: 3, currentSig: temp.currentSignature, cursor: 0, steps })) return 'failed'
      while (temp.canRedo) {
        if (!temp.redo()) return 'failed'
      }
    }
    return temp
  }

  /** Id-free content projection — live and reconstructed states may differ only in point ids. */
  function pointsContent(points: readonly GTrackPoint[]): string {
    return JSON.stringify(points.map((p) => [p.timeSec, p.baseFreq, p.beatFreqHalf, p.volL, p.volR]))
  }

  /** Reconstruct the state of `cid` (snapshot anchor + redo) and apply it as a checkout edit. */
  async function checkoutUndoCommit(cid: string): Promise<'ok' | 'no-snapshot' | 'mismatch' | 'failed'> {
    settleLiveEdit()
    const key = filePath.value
    const live = model.value
    if (key === null || live === null || !undoLogReady || live.inTransaction) return 'failed'

    const temp = await reconstructLogStateAt(key, cid)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (temp === 'no-snapshot' || temp === 'failed') return temp

    // Voice-composition gate (UC-D6: voices are never added/removed by edits) + preparse locks.
    const targetVoices = new Map(temp.schedule.voices.map((v) => [v.id, v]))
    if (live.schedule.voices.length !== targetVoices.size) return 'mismatch'
    const changed: Array<{ id: number; points: GTrackPoint[] }> = []
    for (const liveVoice of live.schedule.voices) {
      const targetVoice = targetVoices.get(liveVoice.id)
      if (targetVoice === undefined) return 'mismatch'
      if (pointsContent(liveVoice.points) !== pointsContent(targetVoice.points)) {
        if (!live.isVoiceEditable(liveVoice.id)) return 'mismatch'
        changed.push({ id: liveVoice.id, points: [...targetVoice.points] })
      }
    }
    if (changed.length === 0) return 'ok'

    // F-0003: a checkout REPLACES whole voices with a state rebuilt from the server log (snapshot +
    // redo of the deltas above it). If that reconstruction ever yields a voice holding two states at
    // once, this is the line that installs it into the live model — so record the sizes going in.
    journalDiag('checkout apply', {
      cid,
      voices: changed.length,
      sizes: changed.map((c) => `${c.id}:${c.points.length}`).join(','),
      liveSizes: live.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
    })
    live.edit(() => {
      for (const c of changed) live.replaceVoicePoints(c.id, c.points)
    }, 'checkout')
    syncSchedule()
    refreshEditState() // the normal diff queues the checkout delta into the log
    journalTripwire(live.schedule, `checkoutUndoCommit(${cid})`)
    return 'ok'
  }

  /** BM2.2 (BM-D5/M5): reconstruct base (fork parent) + theirs (branch tip) and compute the pure
   *  three-way plan. The caller shows the conflict dialog when plan.conflicts is non-empty. */
  async function planUndoBranchMergeFor(tip: string): Promise<PlannedBranchMerge | 'no-base' | 'failed'> {
    settleLiveEdit()
    const key = filePath.value
    const live = model.value
    if (key === null || live === null || !undoLogReady || live.inTransaction) return 'failed'
    const branch = undoBranches.value.find((b) => b.tip === tip)
    if (branch === undefined) return 'failed'
    if (canMergeBranch(branch) === 'no-base') return 'no-base'

    const baseState = await reconstructLogStateAt(key, branch.forkParent!)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (baseState === 'no-snapshot') return 'no-base' // M5: no anchor below the fork
    if (baseState === 'failed') return 'failed'
    const theirsState = await reconstructLogStateAt(key, tip)
    if (key !== filePath.value || live !== model.value) return 'failed'
    if (theirsState === 'no-snapshot') return 'no-base'
    if (theirsState === 'failed') return 'failed'

    return {
      tip,
      plan: planBranchMerge(baseState.schedule, live.schedule, theirsState.schedule),
      oursSig: live.currentSignature,
    }
  }

  /** BM2.2 (M3): apply the resolved merge as ONE kind='merge' transaction — undoable by Ctrl-Z,
   *  the branch itself stays untouched (append-only log). */
  function applyUndoBranchMergeFor(
    planned: PlannedBranchMerge,
    choices: ReadonlyMap<string, MergeChoice>,
  ): { applied: number } | 'stale' | 'nothing' | 'failed' {
    settleLiveEdit()
    const live = model.value
    if (live === null || live.inTransaction) return 'failed'
    if (!sameScheduleContent(live.currentSignature, planned.oursSig)) return 'stale' // VCH-D2: a recolour is not a move
    const resolved = resolveBranchMerge(live.schedule, planned.plan, choices)
    if (resolved.length === 0) return 'nothing'
    // F-0003: the merge is the one path that legitimately combines TWO states of a voice. It sorts
    // its output, so it cannot produce the unsorted concatenation on its own — but a point set that
    // arrives here already doubled would be installed verbatim, so log the sizes on both sides.
    journalDiag('branch merge apply', {
      tip: planned.tip,
      voices: resolved.length,
      sizes: resolved.map((v) => `${v.voiceId}:${v.points.length}`).join(','),
      liveSizes: live.schedule.voices.map((v) => `${v.id}:${v.points.length}`).join(','),
    })
    try {
      live.edit(() => {
        for (const v of resolved) live.replaceVoicePoints(v.voiceId, v.points)
      }, 'merge')
    } catch (error) {
      console.warn('[undo-log] branch merge failed:', error instanceof Error ? error.message : error)
      return 'failed'
    }
    syncSchedule()
    refreshEditState() // the normal diff queues the merge commit into the log
    journalTripwire(live.schedule, `applyUndoBranchMergeFor(${planned.tip})`)
    return { applied: resolved.length }
  }

  /** VL-D9: tags are named refs; a tagged commit (and its chain) survives GC. */
  function setUndoTag(name: string, cid: string): void {
    const key = filePath.value
    const trimmed = name.trim()
    if (key === null || trimmed === '' || trimmed.length > 64) return
    undoTags.value = { ...undoTags.value, [trimmed]: cid }
    queueProjectUndoLogRefsFor(key, { tags: { [trimmed]: cid } })
  }

  function deleteUndoTag(name: string): void {
    const key = filePath.value
    if (key === null) return
    const next: Record<string, string> = { ...undoTags.value }
    delete next[name]
    undoTags.value = next
    queueProjectUndoLogRefsFor(key, { tags: { [name]: null } })
  }

  /** The server-chain cid of a history position (0 = initial); null while unsynced. */
  function undoLogCidAt(position: number): string | null {
    return undoLogPositions[position] ?? null
  }

  // A cut batch (409) means the chain diverged under us (another tab): drop the queue and
  // re-anchor on the server main tip — the next baseline/save snapshot re-roots cleanly.
  // F-0013 (владелец, 2026-08-10): проект удалили под нами («Удалить проект» в настройках, чистка
  // папки снаружи). Его id мёртв, наши позиции указывают на коммиты, которых больше нет. Забываем
  // позиции и ПЕРЕОТПРАВЛЯЕМ журнал сессии целиком: prevSteps=[] заставляет syncUndoLog начать с
  // нуля — базовый снимок и все шаги. Без этого сессия дописывалась бы в никуда и после
  // перезапуска панель была бы пуста (ровно то, что владелец увидел).
  // ET2.2: событие чужого файла (другой вкладки, ушедшего файла) этого слоя не касается.
  const ownsEventPath = (aPath: string | null): boolean => isSameProjectPath(aPath, filePath.value)
  const offProjectGone = onProjectGone((_aProjectId, aPath) => {
    if (!ownsEventPath(aPath)) return
    journalDiag('undo-log: проект исчез — переукореняю журнал сессии', {})
    undoLogPositions = [null]
    undoLogMainTip = null
    undoLogLastSentHead = null
    undoLogDeltasSinceSnapshot = 0
    const m = model.value
    if (m !== null && undoLogReady) syncUndoLog(m, [])
  })

  const offUndoLogAppendResult = onUndoLogAppendResult((_projectId, aPath, result) => {
    if (!ownsEventPath(aPath)) return
    if (result.rejectedFrom === null) {
      // OB3.4 (req 5): the fork's abandoned tail is a branch only once main moved past it — the
      // first CONFIRMED append after a fork invalidates the list, and the panel (bottom section
      // open or the inline toggle on) refetches it live.
      if (undoLogForkPending) {
        undoLogForkPending = false
        undoBranchesLoaded.value = false
        // BM1.5 (req 6): refresh immediately — the presence icon must turn on even with the
        // branches UI closed.
        void loadUndoBranches()
      }
      return
    }
    console.warn(`[undo-log] append rejected at ${result.rejectedFrom} for ${String(filePath.value)} (chain diverged?) — pending discarded, main tip re-synced`)
    const key = filePath.value
    if (key !== null) discardPendingUndoLogFor(key)
    undoLogMainTip = result.refs.main
    // F-0013: сервер отверг цепочку и говорит, что лога БОЛЬШЕ НЕТ (main пуст) — значит наши
    // позиции указывают на коммиты, которых не существует. Забываем их: следующая правка
    // переукоренит журнал целиком (см. syncUndoLog). Без этого клиент до перезагрузки молча
    // упирался бы в те же мёртвые cid, и сессия осталась бы без журнала на диске.
    if (result.refs.main === null) {
      journalDiag('undo-log: сервер сообщил о пустом логе — позиции забыты, журнал переукоренится', {})
      undoLogPositions = [null]
      undoLogLastSentHead = null
      undoLogDeltasSinceSnapshot = 0
    }
  })
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      offProjectGone()
      offUndoLogAppendResult()
    })
  }

  // UG4.1b + VL-D6: a settings change refreshes the doomed marking immediately and hands the
  // new GC policy to the server (an empty append runs GC only when the policy is violated);
  // clearOnClose ON wipes the server log, OFF re-roots on the next edit.
  watch(undoJournalSettings, (next) => {
    refreshPersistedIds(computePersistedJournal())
    const key = filePath.value
    if (key === null) return
    // ET3.2 (ET-D22): включение «очищать при закрытии» журнал сейчас не стирает — сотрут его закрытие
    // вкладки или выход; до тех пор он пишется, как без настройки.
    if (!next.clearOnClose && undoLogReady) {
      queueProjectUndoLogCommitsFor(key, [], { gc: undoLogGcPolicy(), flush: true })
    }
  })

  // GT3.7 (GT-D9): ids of generator ("preparse") voices, recovered from the SOURCE XML (the dump
  // does not flag provenance). Fed into the model so those voices are edit-locked and rendered
  // distinctly, until the user explicitly fixes them.
  const preparseVoiceIds = ref<number[]>([])

  // UG2.1 (undo-global-journal, UG-D1): the undo history container SURVIVES model rebuilds — one
  // container per file, passed into every model built for it; a genuine content change resets it.
  // postSaveReloadPath marks the reload that follows OUR OWN save: the dump differs from the edited
  // state only by float formatting, so the history is carried over and the dump becomes the base.
  let history = createGTrackHistory()
  let modelPath: string | null = null
  let postSaveReloadPath: string | null = null
  // JF7.4: the id of the model's last history step when the save request went out — the honest test
  // for «did the model move on while the save was in flight» (see the postSave branch below).
  let postSaveStepId: string | null = null
  // F-0004 (USR-D1): …and the CURSOR at that same moment. Undo/redo move the cursor WITHOUT touching
  // the step list, so the step-id test alone lets a reload that raced a run of undos rebase the model
  // onto a state the cursor has already left. Both halves together define «the model has not moved».
  let postSaveCursor: number | null = null
  // LER-D1 (F-0134): …and the CONTENT at that same moment. A live field edit (PCV-D18) or a drag holds
  // an open transaction — the model moves with no step and no cursor change — and any other path that
  // changes the model without a step looks the same. The content test is the general rule; the open
  // transaction is named on its own because it is the case T-05 measured (67 REBASE out of 67).
  let postSaveSignature: string | null = null

  // pcm-viz PCV-D18: the anchor of the OPEN live edit — what the field addressed when its typing began.
  // Every later value of the same field is applied to the state before the edit (GTrackModel.liveEdit),
  // so it must address the same point — not whatever the selection says now (a crossover moved it).
  // Declared HERE, above buildModel: the immediate schedule watcher runs buildModel during setup, and
  // buildModel drops the anchor with its model (LER-D3) — a later `let` would be in its TDZ.
  let liveAnchor: unknown = null

  /**
   * LER-D3 (F-0134): the model `aModel` is about to be REPLACED. An open transaction on it — a live
   * field edit or a drag — belongs to the model being dropped and is CANCELLED there: settling it would
   * write a step into a history that is being discarded and, on a file switch, journal it under the
   * new path. The form's anchor goes with its model: a live edit on the new model starts afresh.
   * (Same-path external content while a transaction is open never gets here — that is HELD below.)
   */
  function dropOpenEditWith(aModel: LiveGTrackModel | null): void {
    if (aModel !== null && aModel.inTransaction) {
      journalDiag('model replaced with an open edit — cancelled on the old model (LER-D3)', { liveKey: aModel.liveEditKey })
      aModel.cancelEdit() // a drag's own end (pointerup → endPointDrag) then finds no transaction and clears `dragging`
    }
    liveAnchor = null
  }

  function buildModel(data: GnauralScheduleData | null): void {
    const path = filePath.value
    const prev = model.value
    const samePath = prev !== null && path !== null && path === modelPath
    modelPath = path
    const postSave = samePath && postSaveReloadPath !== null && postSaveReloadPath === path
    const postSaveStep = postSaveStepId
    const postSaveCur = postSaveCursor
    const postSaveSig = postSaveSignature
    postSaveReloadPath = null
    postSaveStepId = null
    postSaveCursor = null
    postSaveSignature = null
    // VBR-D3: всякая выдача расписания, кроме перезагрузки своей записи, может нести чужую правку файла — текст,
    // из которого удаление берёт блок голоса, перечитывается (см. knownDocument).
    if (!postSave) refreshKnownDocument(data === null ? null : path)

    // NP7.4 (NP-D30): документ по этому пути ТОЛЬКО ЧТО написан заготовкой («Очистить», старт с
    // `created === true`) — значит, приехавшее содержимое не «то же самое, что было», а новый документ,
    // даже если по подписи совпало с базой модели. Владелец дословно: «„Очистить“ всегда возвращает
    // раскладку графиков к заготовке, даже если файл уже совпадал с ней». Ворота ниже пропустили бы
    // такое перечитывание («skip — dump equals the model BASE»): перестройки нет, раскладка прежняя, а
    // метка доживает до ЧУЖОЙ перестройки и срабатывает там (находка NP5.6). Поэтому при метке на этот
    // путь ворота обходятся, и дальше идёт ТА ЖЕ полная перестройка, что и при отличающемся файле:
    // одна дорога для обоих случаев, а не вторая копия её хвоста. Истории терять нечего — «Очистить»
    // её уже забыло (`forgetJournalAfterProjectDelete`), а старт приходит сюда без модели.
    const bornFromTemplate = isGtrackLanesTemplatePending(path)
    if (bornFromTemplate && data !== null && prev !== null && samePath) {
      journalDiag('buildModel: born from the template — content gates bypassed, full rebuild (NP-D30)', {
        steps: prev.historySteps.length,
        dirty: prev.isDirty,
        sameAsBase: scheduleContentSignature(data, preparseVoiceIds.value) === prev.savedSignature,
      })
    }

    if (data !== null && prev !== null && samePath && !bornFromTemplate) {
      // voice-color-history VCH-D2 (F-0146): the voices' colours come from the project section, which
      // the server mixes into every dump — the model takes them over FIRST, with no step and no
      // rebuild, and every gate below compares content without them (sameScheduleContent). A dump
      // that differs only in colour is then the «skip» it always was for mute; one that differs in
      // colour AND content goes on to the branch the content alone would have chosen.
      const recolored = prev.adoptVoiceColors(data)
      if (recolored > 0) {
        syncSchedule()
        journalDiag('buildModel: voice colours taken from the dump — no step, no rebuild (VCH-D2)', { voices: recolored, steps: prev.historySteps.length, cursor: prev.historyCursor })
      }
      const newSig = scheduleContentSignature(data, preparseVoiceIds.value)
      // UG2.1 content guard: the store re-emits the schedule with UNCHANGED file content on every
      // load/play (ws schedule-changed -> forced reload) — the owner-confirmed history killer
      // (UG1.1). Content equal to the model's saved base means there is nothing to rebuild: keep
      // the model, its unsaved edits and its history.
      if (sameScheduleContent(newSig, prev.savedSignature)) {
        journalDiag('buildModel: skip — dump equals the model BASE (edits+history kept)', { steps: prev.historySteps.length, cursor: prev.historyCursor, dirty: prev.isDirty })
        return
      }
      // The file caught up with the edited state byte-exactly (save round-trip without float
      // drift): just move the saved baseline.
      if (sameScheduleContent(newSig, prev.currentSignature)) {
        prev.markSaved()
        refreshEditState()
        // JF1.4 (owner, 2026-08-02): the VL4.2 eager save-anchor snapshot is GONE. It made sense
        // while «Сохранить» was a deliberate user action; under write-through every gesture burst
        // "saves", so the eager anchor wrote a FULL-schedule snapshot per burst (and per undo step
        // via the mid-history side branch), flooding the log with «Сохранение (снапшот)» rows.
        // Anchors still land every UNDO_LOG_SNAPSHOT_EVERY deltas — enough for checkout/adoption.
        lastBuiltScheduleData = data
        undoLogBaseScheduleWithIds = prev.toScheduleWithIds()
        journalDiag('buildModel: skip — dump equals the EDITED state; markSaved', { steps: prev.historySteps.length, cursor: prev.historyCursor })
        return
      }
      // Our own save round-trip WITH float drift (the dump reformats numbers): rebuild on the dump
      // but KEEP the history (UG-D4: the in-memory carry-over needs no signature gate — same file,
      // same session; steps swap whole voices, so they stay applicable). refreshEditState() then
      // re-persists the journal signed against the dump, so it survives a session restart too.
      if (postSave) {
        // JF7.4 (owner, 2026-08-02: «подвигал точку, вышел, открыл заново — в журнале ничего нет»).
        // The auto-write (JF1.1) fires every 250 ms, so the model can move WHILE a save is in
        // flight; the reload then carries a document BEHIND the model. Rebuilding on it silently
        // dropped edits AND re-minted every point id (adoptPointIdsFrom copies positionally, and
        // the counts no longer matched) — measured on the owner's real log: replay produced a
        // phantom 87th point and adoption refused the journal. «The model has moved» has two
        // independent halves, and both honest tests are needed: new steps appended (JF7.4), and a
        // cursor moved by undo/redo, which touches no step ids (F-0004/USR-D1). Either way the
        // model is the source of truth: keep it. The rebase below stays legal only when NEITHER
        // moved — then the signature drift is float formatting, which the branch exists for.
        //
        // USR-D2 + IER-D1 (F-0005): keeping the model is only half the job. The reload runs inside
        // saveEdits while `saving` blocks other writers, so the dump IS the file's current content —
        // and the saved base must follow it (base = dump signature, savedCursor unknown, dirty
        // recomputed), or dirty keeps being measured against a base the file no longer holds. The
        // killer is the INVERSE edit landing mid-flight (▼ then ▲): a NEW step that returns the
        // content byte-exactly to the old base — its refreshEditState sees dirty=false and
        // schedules nothing, while the file already holds the intermediate state. The step-half
        // used to keep the stale base and return silently, so nothing ever healed the file
        // (T-15 part B: table 140, file 139.9 forever). With the base rebased, dirty means
        // «differs from the FILE», and refreshEditState below schedules the healing write exactly
        // when one is needed — and stays quiet when the in-flight edit happens to match the dump.
        //
        // LER-D1 (F-0134, owner 2026-11-26): two more halves. An OPEN TRANSACTION (a live field edit
        // or a drag) moves the model with neither a step nor a cursor change; the rebase then built
        // the new model on the dump WITHOUT the typed value and copied ids positionally from the
        // model where the typed point had already crossed its neighbours — every id in the voice
        // shifted, and the field's commit moved a foreign point. And, as the general rule, CONTENT
        // that differs from what this save carried: any change without a step keeps the model too.
        // The live edit then goes on on the same model, and its step reaches the file with the next
        // auto-write (the self-healing below).
        const lastStepId = prev.historySteps[prev.historySteps.length - 1]?.id ?? null
        const stepsMoved = lastStepId !== postSaveStep
        const cursorMoved = postSaveCur !== null && prev.historyCursor !== postSaveCur
        const txnOpen = prev.inTransaction
        const contentMoved = postSaveSig !== null && !sameScheduleContent(prev.currentSignature, postSaveSig) // VCH-D2
        if (stepsMoved || cursorMoved || txnOpen || contentMoved) {
          const reasons = [
            stepsMoved ? 'шаги' : '',
            cursorMoved ? 'курсор' : '',
            txnOpen ? 'транзакция' : '',
            contentMoved ? 'содержимое' : '',
          ].filter((r) => r !== '').join('+')
          journalDiag('buildModel: post-save reload BEHIND the model — model kept, base rebased to the dump (JF7.4/F-0004/F-0005/LER-D1)', {
            reasons,
            liveKey: prev.liveEditKey,
            savedAtStep: String(postSaveStep),
            lastStep: String(lastStepId),
            savedAtCursor: postSaveCur,
            cursor: prev.historyCursor,
            dirtyAfter: !sameScheduleContent(newSig, prev.currentSignature),
          })
          prev.rebaseSavedSignature(newSig)
          lastBuiltScheduleData = data
          refreshEditState(false) // dirty пересчитан; журнал не менялся — только планирование записи
          return
        }
        // BM1.3 (BM-D2): the rebuilt model minted FRESH point ids while the carried history's
        // point-form deltas reference the previous model's — copy them over positionally
        // (same structure, only float formatting drifted). PS-D2: the serial counters ride along,
        // so a retired serial stays retired across the rebuild. The constructor only clamps the
        // shared history's cursor (already in range here), so a rebuilt model that is then refused
        // leaves the kept one untouched.
        const rebuilt = new GTrackModel(data, preparseVoiceIds.value, history)
        const refusal = rebuilt.adoptPointIdsFrom(prev.schedule, prev.serialCountersSnapshot())
        if (refusal !== null) {
          // LER-D2 (F-0134): a positional pair that is NOT the same point — a path past the LER-D1
          // guard, since a pure format drift never crosses points. The rebase would hand every
          // carried step a shifted identity; keep the model instead, exactly as the BEHIND branch
          // does (base on the dump, dirty recomputed, the healing write follows), and say so.
          journalDiag('buildModel: post-save REBASE REFUSED — positional ids would cross points; model kept, base rebased to the dump (LER-D2)', {
            voiceId: refusal.voiceId,
            index: refusal.index,
            previousSec: refusal.previousSec,
            rebuiltSec: refusal.rebuiltSec,
            nearerSec: refusal.nearerSec,
          })
          prev.rebaseSavedSignature(newSig)
          lastBuiltScheduleData = data
          refreshEditState(false)
          return
        }
        // LER-D3: no transaction can be open here (the guard above keeps the model when one is); the
        // call keeps the rule «the anchor does not outlive its model» in one place.
        dropOpenEditWith(prev)
        model.value = attachSelectionProbe(rebuilt)
        selection.value = null
        syncSchedule()
        refreshEditState()
        // JF1.4: no eager save-anchor here either (see the guard above) — write-through made every
        // burst a "save", and the every-K policy already keeps checkout/adoption anchored.
        lastBuiltScheduleData = data
        undoLogBaseScheduleWithIds = model.value.toScheduleWithIds()
        journalDiag('buildModel: post-save REBASE — new model on the dump, history carried', { steps: model.value.historySteps.length, cursor: model.value.historyCursor })
        return
      }
    }

    // NP7.13: наша запись в этот файл ещё не выяснена (ответ в пути или потерян), а перезагрузка
    // уже здесь — это почти наверняка уведомление о НАШЕЙ записи, обогнавшее ответ. Решать по ней
    // «своя/чужая» сейчас нечем: флаг post-save взводит только ответ, а дамп с моделью, ушедшей
    // вперёд, не совпадает ни с базой, ни с текущим — и уходил в HELD (ложный диалог), а без правок
    // в полёте — в полную перестройку с потерей истории. Перезагрузка паркуется до исхода записи:
    // дошёл ответ — её заменит перезагрузка post-save; ответа нет — решает сверка с диском.
    if (data !== null && prev !== null && samePath && !adoptExternalReload && ownWrite !== null && ownWrite.path === path) {
      parkedReload = data
      journalDiag('buildModel: PARKED — своя запись в этот файл ещё не выяснена', {
        inFlight: ownWrite.inFlight,
        steps: prev.historySteps.length,
        cursor: prev.historyCursor,
      })
      if (!ownWrite.inFlight) void settleUnansweredWrite()
      return
    }

    // JF1.2 (JF-D9): a same-path reload with EXTERNAL content while the model holds unwritten
    // edits — rebuilding would drop them, and the pending auto-write would then overwrite the
    // external version. Hold the reload (keep the model, stash the data) until the owner
    // arbitrates; «перечитать» re-enters through adoptExternalReload.
    //
    // LER-D3 (F-0134): an OPEN transaction is an unwritten edit too — a live field edit (or a drag)
    // commits, and only then recomputes dirty, at its end; until then `isDirty` describes the state
    // before it. Rebuilding here dropped the typed value, and the form went on with its target's index
    // on the new model — a foreign point (the F-0134 mechanism by the other replacement site).
    if (data !== null && prev !== null && samePath && (prev.isDirty || prev.inTransaction) && !adoptExternalReload) {
      fileConflict.value = { path: path!, pendingData: data }
      journalDiag('buildModel: HELD — external change vs unwritten edits (conflict raised)', { steps: prev.historySteps.length, inTxn: prev.inTransaction })
      endWriteRetrySeries('conflict') // QF1: дальше решает диалог, повторять нечего
      return
    }
    adoptExternalReload = false
    fileConflict.value = null // a rebuild supersedes any pending arbitration (file switch / clean adopt)
    lastKnownFileMtime = null
    // NP7.13: перестройка (другой файл или принятая внешняя версия) — прежняя запись больше не
    // «своя» для новой модели, и припаркованное относится к прошлой.
    ownWrite = null
    parkedReload = null
    // QF1: новая модель (другой файл или принятая внешняя версия) — серия отказов прежней кончилась.
    endWriteRetrySeries('rebuild', prev !== null && prev.isDirty)

    // Genuine content change (file switch / external edit / preparse or voiceState overlay):
    // full rebuild. UG1.1: log what is lost; the disk journal may still be re-adopted below.
    if (prev !== null) {
      // JF7.5: THE branch that drops the in-memory history and re-mints every point id — the one
      // that has been eating the journal. Log why the dump matched neither the saved nor the edited
      // state, so the answer lands in the trail instead of in the next round of guessing.
      const dumpSig = data === null ? '' : scheduleContentSignature(data, preparseVoiceIds.value)
      journalDiag('buildModel: FULL REBUILD — history dropped, point ids re-minted', {
        canUndo: prev.canUndo,
        canRedo: prev.canRedo,
        dirty: prev.isDirty,
        steps: prev.historySteps.length,
        cursor: prev.historyCursor,
        vsSaved: sigDiff(dumpSig, prev.savedSignature),
        vsCurrent: sigDiff(dumpSig, prev.currentSignature),
      })
    }
    history = createGTrackHistory()
    resetUndoLogSync(data) // VL4.2: a fresh file = a fresh position map; restoreFromProject re-arms it
    dropOpenEditWith(prev) // LER-D3: file switch / accepted external version / template / no data
    model.value = data === null ? null : attachSelectionProbe(new GTrackModel(data, preparseVoiceIds.value, history))
    // BM1.3: capture the saved state WITH the fresh construction ids — the baseline payload.
    undoLogBaseScheduleWithIds = model.value === null ? null : model.value.toScheduleWithIds()
    selection.value = null
    focusedStop.value = null // AH2.1: a fresh file (or a rebuild) starts with no focus
    syncSchedule()
    refreshEditState(false) // reset dirty/undo/redo to the freshly-loaded (saved) baseline
    restoreSpectrum() // GT8.1: per-lane spectrum overrides are per file
    restoreSpectrumRange() // SA2.1: manual Y-range fields are per file too
    restoreSpectrumWindow() // SA3.1: the auto-window seeds are per file too
    restoreMix() // owner 2026-07-13: per-voice overall-mix exclusions are per file
    // LP3.2: скрытия — тоже per file. Сбрасываем СРАЗУ (страховки в localStorage у них нет), а
    // настоящее значение приедет из секции проекта ниже; иначе чужие скрытия пережили бы смену файла.
    lintIgnores.value = []
    stopSectionFollows() // GAF1.1: секции прежнего файла (и прежнего восстановления) больше не ждём
    const reqId = ++projectRestoreReqId
    if (model.value === null) {
      lanes.value = []
      return
    }
    // NP5.6 (NP-D9): метка «этот путь родился из заготовки прямо сейчас» снимается ЗДЕСЬ, и снимается
    // БЕЗУСЛОВНО — чьим бы файлом эта перестройка ни была. Живёт она ровно одно восстановление
    // (приём NP5.4, `use-overall-graphs.ts:73`): факт известен только тому, кто дёргал ручку, а на
    // диске заготовка неотличима от файла, доведённого до того же содержимого, — значит метка,
    // пережившая своё открытие, однажды подставила бы раскладку заготовки ЧУЖОМУ документу.
    // Несовпадение пути гасит её здесь же: `takeGtrackLanesTemplate` отдаёт `null`.
    //
    // QF10 (F-0076): погашенная ЧУЖОЙ перестройкой, метка не уносит с собой раскладку noname — та уже
    // лежит в его хранилищах с момента рождения (`applyNonameViewTemplate`), и следующее открытие
    // noname, в сеансе или после перезапуска, поднимет её по ветке без метки.
    //
    // ПОСЛЕ выхода «модели нет», а не до него, и это условие работы метки. `schedule` — computed по
    // кэшу стора аудио: между «путь сменился» и «дамп приехал» он законно бывает `null`, и такая
    // перестройка НИЧЕГО не показывает (дорожек нет вовсе). Съев метку там, мы бы отдали
    // новорождённому документу умолчание — то есть ровно тот дефект, ради которого шаг и делается,
    // и притом в самом обычном порядке событий.
    const template = takeGtrackLanesTemplate(filePath.value)
    restoreOrDefault(template)
    // PR2.1: localStorage above gives the instant first paint; the project section then wins.
    void restoreFromProject(reqId, template)
  }

  // Rebuild the model + lane config whenever the schedule (file) changes.
  watch(schedule, (data) => buildModel(data), { immediate: true })

  // GT3.7: fetch the raw .gnaural when the file changes, mark its generator voices, and rebuild the
  // model so they lock. Guarded by a request id (fast file switches) and skipped for non-gnaural
  // paths (the editor endpoint only serves .gnaural).
  let preparseReqId = 0
  watch(
    filePath,
    (path) => {
      preparseVoiceIds.value = []
      if (path === null || !path.toLowerCase().endsWith('.gnaural')) return
      const reqId = ++preparseReqId
      void audioApi
        .fetchEditorDocument(path)
        .then((doc) => {
          if (reqId !== preparseReqId) return // superseded by a newer file selection
          preparseVoiceIds.value = [...findPreparseVoiceIds(doc.content)]
          // Rebuild only when the ids arrived AFTER the schedule and no edit is in progress.
          if (schedule.value !== null && !dirty.value) buildModel(schedule.value)
        })
        .catch(() => {
          /* fetch failed (e.g. non-gnaural) -> treat as no generator voices */
        })
    },
    { immediate: true },
  )

  // --- operations ---
  function addLane(): number {
    // GT10.14 (owner req. 63): "+ lane" adds an EMPTY lane; voices are added via its gear.
    // GT10.28 (owner req. 77): return the new id so the caller can scroll to + highlight it.
    const id = nextLaneId++
    lanes.value = [
      ...lanes.value,
      { id, voiceIds: [], modes: [defaultLaneConfig().mode], hidden: false },
    ]
    persist()
    return id
  }
  // GT10.44 (owner 2026-07-13): fully REMOVE the lane (not hide it) and return a snapshot so the
  // caller can offer an Undo that restores it at the same position.
  function removeLane(id: number): { lane: GTrackLane; index: number } | null {
    const index = lanes.value.findIndex((l) => l.id === id)
    if (index < 0) return null
    const lane = lanes.value[index]!
    // AH2.1: hand the focus to a surviving neighbour BEFORE the list shrinks (the helper needs the
    // pre-removal order to know which lane was "next"). AH2.4: only the LANE stops are known here —
    // if the last lane goes, the focus clears rather than stepping onto an overall graph, and the
    // next arrow press picks the stack up again.
    focusedStop.value = focusAfterRemoval(visibleLaneStops.value, laneFocusStop(id), focusedStop.value)
    lanes.value = lanes.value.filter((l) => l.id !== id)
    persist()
    return { lane, index }
  }
  /** GT10.44: restore a removed lane at its previous index (Undo of removeLane). */
  function restoreLane(lane: GTrackLane, index: number): void {
    if (lanes.value.some((l) => l.id === lane.id)) return // already back
    const next = lanes.value.slice()
    next.splice(Math.min(Math.max(index, 0), next.length), 0, lane)
    lanes.value = next
    nextLaneId = Math.max(nextLaneId, lane.id + 1)
    persist()
  }
  function setLaneMode(id: number, mode: GTrackMode): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, modes: [mode] } : l))
    persist()
  }
  // VS4.1 (owner phase 4): check/uncheck one display mode. Unchecking the LAST mode is allowed —
  // such a lane leaves the visible stack (VS-D5; setLaneHidden(false) re-seeds a default mode).
  function toggleLaneMode(id: number, mode: GTrackMode, on: boolean): void {
    lanes.value = lanes.value.map((l) => {
      if (l.id !== id) return l
      const set = new Set(l.modes)
      if (on) set.add(mode)
      else set.delete(mode)
      return { ...l, modes: GTRACK_MODES.filter((m) => set.has(m)) }
    })
    persist()
  }
  // GT4.3 (GT-D17): the lane's solo audio (off / wave / spectrum / both of its voice set).
  function setLaneSolo(id: number, soloMode: GTrackSoloMode): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, soloMode } : l))
    persist()
  }
  // GT4.2 (GT-D17): where the solo audio shows — inline under the curves vs a sub-lane below.
  function setLaneSoloInline(id: number, soloInline: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, soloInline } : l))
    persist()
  }
  // owner 2026-07-14: toggle the beat-band shading on a Base-freq lane (per-lane, persisted).
  function setLaneBeatBand(id: number, beatBand: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, beatBand } : l))
    persist()
  }
  // VB-D1 (owner 2026-07-17): toggle the balance-corridor shading on a Volume lane (per-lane, persisted).
  function setLaneBalanceBand(id: number, balanceBand: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, balanceBand } : l))
    persist()
  }
  /** PCV-D5: the owner's explicit «Клипы» choice — stored as given (`false` survives a restart).
   *  PCV2.4: the lane setters persist THEMSELVES (there is no watcher on `lanes`); PCV2.1 shipped this one
   *  without `persist()`, and the off-switch was lost on every restart — caught by T-170. */
  function setLaneClipBand(id: number, clipBand: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, clipBand } : l))
    persist()
  }
  /** PCV-D15: the owner's explicit «Полоса клипов» choice — stored as given; persists ITSELF (no watcher on lanes). */
  function setLaneClipStrip(id: number, clipStrip: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, clipStrip } : l))
    persist()
  }
  /** lane-panel LNP-D24 (п. 15): the audio form's gesture — clip view and balance — as ONE change of the lane (modes,
   *  capsules, hidden curves; applyLaneAudioView); persists ITSELF (no watcher on lanes). */
  function setLaneAudioView(id: number, view: LaneAudioView): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? applyLaneAudioView(l, view) : l))
    persist()
  }
  // GT11.5 (owner 2026-07-14): fold/unfold a track (its curve + solo sub-lanes) from the header bar.
  function toggleLaneFolded(id: number): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, folded: !(l.folded ?? false) } : l))
    persist()
  }
  /**
   * AH3.3 (audacity-hotkeys, AH-D10): fold/unfold EVERY lane at once (Ctrl+Shift+C / Ctrl+Shift+X).
   * One assignment and one persist() — N calls to toggleLaneFolded would rewrite the whole lane list
   * and hit localStorage once per lane. Returns whether anything actually changed, so a no-op
   * command can leave the key to something else.
   */
  function setAllLanesFolded(folded: boolean): boolean {
    if (lanes.value.every((l) => (l.folded ?? false) === folded)) return false
    lanes.value = lanes.value.map((l) => ((l.folded ?? false) === folded ? l : { ...l, folded }))
    persist()
    return true
  }
  // GT11.8 (owner 2026-07-14): hide/show a lane's solo wave/spectrum SUB-graph (persisted per file).
  // LS-D14 (owner 2026-08-14): the «Gnaural расписание» checkbox — hide the lane's curves without
  // touching WHICH curves it has, and without dropping the track from the stack.
  function setLaneCurvesHidden(id: number, hidden: boolean): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, curvesHidden: hidden } : l))
    persist()
  }
  function setLaneSoloGraphHidden(id: number, which: 'wave' | 'spectrum', hidden: boolean): void {
    const key = which === 'wave' ? 'soloWaveHidden' : 'soloSpectrumHidden'
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, [key]: hidden } : l))
    persist()
  }
  // GT11.7 (owner 2026-07-14): resize a single gtrack graph (curve / solo wave / solo spectrum),
  // clamped, persisted per file.
  function setLaneGraphHeight(id: number, which: 'curve' | 'wave' | 'spectrum', h: number, mode?: GTrackMode): void {
    // VS4.1: a curve resize targets ONE mode graph of the stack when `mode` is given.
    if (which === 'curve' && mode !== undefined) {
      lanes.value = lanes.value.map((l) =>
        l.id === id ? { ...l, modeHeights: { ...(l.modeHeights ?? {}), [mode]: clampHeight(h) } } : l,
      )
      persist()
      return
    }
    const key = which === 'curve' ? 'curveHeight' : which === 'wave' ? 'soloWaveHeight' : 'soloSpectrumHeight'
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, [key]: clampHeight(h) } : l))
    persist()
  }
  // GT11.7 refinement (owner 2026-07-14): Ctrl-resize — set the SAME height on EVERY graph (curve +
  // solo wave/spectrum) of every lane that shares a voice with `id`, so a voice's graphs resize as one.
  function setVoiceGraphsHeight(id: number, h: number): void {
    const src = lanes.value.find((l) => l.id === id)
    if (src === undefined) return
    const voiceSet = new Set(src.voiceIds)
    const clamped = clampHeight(h)
    lanes.value = lanes.value.map((l) =>
      l.voiceIds.some((v) => voiceSet.has(v))
        // VS4.1: clearing modeHeights makes every mode graph follow the uniform curveHeight.
        ? { ...l, curveHeight: clamped, soloWaveHeight: clamped, soloSpectrumHeight: clamped, modeHeights: undefined }
        : l,
    )
    persist()
  }
  // GT11.7 (owner 2026-07-14): Shift-resize — set EVERY gtrack graph (all lanes' curve + solo
  // wave/spectrum) to one height. The overall wave/spectrum are handled by the panel.
  function setAllLanesGraphsHeight(h: number): void {
    const clamped = clampHeight(h)
    lanes.value = lanes.value.map((l) => ({ ...l, curveHeight: clamped, soloWaveHeight: clamped, soloSpectrumHeight: clamped, modeHeights: undefined }))
    persist()
  }
  // GT10.4 (owner req. 48): solo-wave colour + opacity.
  function setLaneSoloWaveStyle(id: number, color: string, opacity: number): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, soloWaveColor: color, soloWaveOpacity: opacity } : l))
    persist()
  }
  // LCL-D1: the lane's own colour; null or a value not in form = «не задан» (the field is dropped, not stored as junk).
  function setLaneColor(id: number, color: string | null): void {
    const own = laneOwnColor(color)
    lanes.value = lanes.value.map((l) => {
      if (l.id !== id) return l
      const { color: _old, ...rest } = l
      return own === null ? rest : { ...rest, color: own }
    })
    persist()
  }
  // VS2.5 (VS-D4 rev 2): lin/dB for the lane's solo wave (edited from the shared waveform dialog).
  function setLaneSoloWaveScale(id: number, scale: 'linear' | 'db'): void {
    lanes.value = lanes.value.map((l) => (l.id === id ? { ...l, soloWaveScale: scale } : l))
    persist()
  }
  function toggleLaneVoice(id: number, voiceId: number): void {
    const shown = clipStripsShown() // PCV-D25: before the change
    lanes.value = keepStrips(lanes.value.map((l) => {
      if (l.id !== id) return l
      const has = l.voiceIds.includes(voiceId)
      return { ...l, voiceIds: has ? l.voiceIds.filter((v) => v !== voiceId) : [...l.voiceIds, voiceId] }
    }), shown)
    persist()
  }
  function setLaneHidden(id: number, hidden: boolean): void {
    // AH6.2 (owner 2026-07-29): a hidden lane leaves the visible stack, so the keyboard focus has to
    // move on — same hand-off removeLane does, and it needs the pre-hide order to know which lane was
    // "next". Applies to the header eye too, not just Shift+C: focus stuck on an invisible row would
    // leave the track commands acting on nothing.
    if (hidden) {
      focusedStop.value = focusAfterRemoval(visibleLaneStops.value, laneFocusStop(id), focusedStop.value)
    }
    lanes.value = lanes.value.map((l) => {
      if (l.id !== id) return l
      // VS4.1 (VS-D5): un-hiding a lane whose modes were all unchecked re-seeds its default mode —
      // otherwise "show" would produce a lane that still renders nothing.
      const modes = !hidden && l.modes.length === 0
        ? [l.voiceIds.length > 0 ? defaultModeForVoices(l.voiceIds.map(voiceById)) : defaultLaneConfig().mode]
        : l.modes
      return { ...l, hidden, modes }
    })
    persist()
  }
  /** Reorder: move lane `dragId` to the position of `targetId` (swap-through as the pointer moves). */
  function swapLanes(dragId: number, targetId: number): void {
    const arr = lanes.value.slice()
    const i = arr.findIndex((l) => l.id === dragId)
    const j = arr.findIndex((l) => l.id === targetId)
    if (i < 0 || j < 0 || i === j) return
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
    lanes.value = arr
    persist()
  }
  /** graph-dragbars GD4.1 (GD-D6): put the lane order back to a snapshot — what Esc does mid-drag.
   *  Ids absent from `order` keep their relative place at the end, so a snapshot taken before a lane
   *  was added or removed still leaves a valid list rather than dropping lanes on the floor. */
  function reorderLanes(order: readonly number[]): void {
    const byId = new Map(lanes.value.map((l) => [l.id, l]))
    const out: GTrackLane[] = []
    for (const id of order) {
      const lane = byId.get(id)
      if (lane !== undefined && !out.includes(lane)) out.push(lane)
    }
    for (const lane of lanes.value) if (!out.includes(lane)) out.push(lane)
    lanes.value = out
    persist()
  }

  // --- GT3.1: vertex selection (ephemeral; not persisted) ---
  // PM2.1 (owner 2026-07-23): the point-edit mode (GT3.1, made global by GT10.5) is gone together with
  // its per-lane API (isLanePointMode/toggleLanePointMode) — every lane is always interactive.
  /** The selected vertex within a given lane, or null (for passing to that lane's GTrackView). */
  function selectionForLane(id: number): GTrackPointRef | null {
    const sel = selection.value
    return sel !== null && sel.laneId === id ? { voiceId: sel.voiceId, pointIndex: sel.pointIndex } : null
  }
  function selectPoint(laneId: number, point: GTrackPointRef | null): void {
    const perfStart = perfNow()
    selection.value = point === null ? null : { laneId, voiceId: point.voiceId, pointIndex: point.pointIndex }
    // MSR-D1: a single vertex click is the anchor for a subsequent Shift+click range.
    multiAnchor.value = point === null ? null : { voiceId: point.voiceId, pointIndex: point.pointIndex }
    perfLog('selectPoint (sync)', perfStart)
    // Splits "a simple click feels slow" into its 3 possible causes: JS above (sync), Vue
    // reactivity + component re-render (nextTick), or the canvas redraw/browser paint (rAF x2).
    // visibilityInfo is attached because a backgrounded/unfocused tab throttles rAF (and to a
    // lesser extent nextTick) almost to zero — a huge number here can be that, not real cost.
    void nextTick(() => perfLog('selectPoint -> nextTick (Vue re-render done)', perfStart, visibilityInfo()))
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => perfLog('selectPoint -> paint', perfStart, visibilityInfo())))
    }
  }
  function clearSelection(): void {
    selection.value = null
  }

  // --- GT3.15 (owner req. 30): Ctrl/Shift-accumulated multi-selection (ephemeral, not persisted).
  // Keyed "voiceId:pointIndex" so it can span multiple voices/lanes. Scope decision: multi-select
  // drives the inspector's TABLE mode (view/edit VALUE fields + bulk delete); it does not support
  // group-dragging (each drag still moves exactly the one vertex under the pointer) and the table
  // does not edit time (time edits use crossover reindexing, which would desync these keys — the
  // single-point inspector still edits time for one point at a time).
  const multiSelection = ref<Set<string>>(new Set())
  // MSR-D1 (owner 2026-07-23): the anchor for a Shift+click RANGE select — the last point selected
  // singly (selectPoint) or toggled by a Ctrl+click (toggleMultiSelect). A Shift-range does NOT move
  // it, so repeated Shift+clicks extend from the same origin. Per-voice: a range is only defined
  // within one voice's index order (MSR-D2).
  const multiAnchor = ref<{ voiceId: number; pointIndex: number } | null>(null)
  function multiSelectionKey(voiceId: number, pointIndex: number): string {
    return `${voiceId}:${pointIndex}`
  }
  function isMultiSelected(voiceId: number, pointIndex: number): boolean {
    return multiSelection.value.has(multiSelectionKey(voiceId, pointIndex))
  }
  // JF4.1: a multi-selection used to be refused when it MIXED a captured track's voices with
  // uncaptured ones — one gesture could not land in two journals. There is one journal now, so any
  // selection is commitable and the rule (with its own module) is gone.
  function toggleMultiSelect(voiceId: number, pointIndex: number): void {
    const key = multiSelectionKey(voiceId, pointIndex)
    const next = new Set(multiSelection.value)
    // GT10.42 (owner 2026-07-12): seed the current single selection so the FIRST Ctrl/Shift-click
    // already makes two selected points (opening the table), instead of needing a third click.
    const sel = selection.value
    if (next.size === 0 && sel !== null) {
      const selKey = multiSelectionKey(sel.voiceId, sel.pointIndex)
      if (selKey !== key) next.add(selKey)
    }
    if (next.has(key)) next.delete(key)
    else next.add(key)
    multiSelection.value = next
    // MSR-D1: this is now the "last selected" point — a following Shift+click ranges from here.
    multiAnchor.value = { voiceId, pointIndex }
  }
  /**
   * MSR-D1 (owner 2026-07-23, req 1): Shift+click a vertex selects the inclusive range of points
   * between the anchor (last singly/Ctrl-selected point) and this one, UNION-ed with what is already
   * accumulated. Range is per-voice (MSR-D2): a Shift+click in a different voice than the anchor just
   * adds that one point and re-anchors there. The anchor is NOT moved by a range select, so repeated
   * Shift+clicks extend from the same origin.
   */
  function rangeMultiSelect(voiceId: number, pointIndex: number): void {
    const anchor = multiAnchor.value ?? selection.value
    if (anchor === null || anchor.voiceId !== voiceId) {
      toggleMultiSelect(voiceId, pointIndex) // seeds + re-anchors here (MSR-D2)
      return
    }
    const voice = voiceById(voiceId)
    if (voice === undefined) return
    const lo = Math.min(anchor.pointIndex, pointIndex)
    const hi = Math.max(anchor.pointIndex, pointIndex)
    const next = new Set(multiSelection.value)
    // GT10.42: seed the current single selection so a lone click + Shift-click already opens the table.
    const sel = selection.value
    if (sel !== null) next.add(multiSelectionKey(sel.voiceId, sel.pointIndex))
    for (let i = lo; i <= hi && i < voice.points.length; i++) next.add(multiSelectionKey(voiceId, i))
    multiSelection.value = next
    // anchor intentionally left in place — see the doc comment.
  }
  function clearMultiSelection(): void {
    multiSelection.value = new Set()
    multiAnchor.value = null
  }
  /** The multi-selection resolved to live point data (drops entries whose point no longer exists). */
  const multiSelectionPoints = computed(() => {
    const out: Array<{ voiceId: number; pointIndex: number; point: GTrackPoint }> = []
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const voiceId = Number(voiceIdStr)
      const pointIndex = Number(pointIndexStr)
      const p = voiceById(voiceId)?.points[pointIndex]
      if (p !== undefined) out.push({ voiceId, pointIndex, point: p })
    }
    return out
  })
  /**
   * GT3.15: set only the VALUE fields of a point (base/beat/volL/volR) — never time — so a table
   * row edit can never trigger crossover reindexing (which would desync the multi-selection's
   * "voiceId:pointIndex" keys against the other selected rows).
   */
  function setPointValues(
    ref_: GTrackPointRef,
    patch: { baseFreq: number; beatFreqHalf: number; volL: number; volR: number },
    aLive = false, // PCV-D18: a value typed into the row, see applyFieldEdit
  ): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(ref_.voiceId)) return false
    const perfStart = perfNow()
    const ok = applyFieldEdit(`row:${ref_.voiceId}:${ref_.pointIndex}`, 'point-edit', ref_, (lm, aRef) =>
      lm.setPointFields(aRef.voiceId, aRef.pointIndex, patch), aLive)
    if (ok && !aLive) perfLog('setPointValues', perfStart, scheduleSize(m.schedule))
    return ok
  }
  /**
   * track-editor TE2.3: run ONE caller-supplied transaction against the live model and do the
   * standard post-edit refresh. Every other op here is point-shaped; the editor's «Применить»
   * replays a batch of staged changes (voice fields now, points in phase C) and must land as
   * exactly ONE journal step — which is what commitEdit gives a single transaction. The mutator
   * gets the live model so it can call any of its operations; a throw rolls the whole batch back
   * (edit() cancels and rethrows) and nothing is committed.
   */
  // `model` is a deep ref, so Vue unwraps the class instance into a structural shape — a callback
  // typed with the nominal GTrackModel would not accept it. Take the unwrapped shape instead.
  type LiveGTrackModel = NonNullable<typeof model.value>
  function applyEditTransaction(
    mutate: (aModel: LiveGTrackModel) => void,
    kind: string,
  ): boolean {
    const m = model.value
    if (m === null) return false
    const perfStart = perfNow()
    try {
      m.edit(() => mutate(m), kind)
    } catch {
      return false
    }
    afterEdit()
    perfLog('applyEditTransaction', perfStart, scheduleSize(m.schedule))
    return true
  }

  // --- new-project NP1.4 (NP-D6): жизненный цикл ГОЛОСА и его след в дорожках ------------------
  // Модель про дорожки ничего не знает — она лишь перевозит членство из мутатора в lifecycle-дельту
  // (NP1.2). Здесь вторая половина решения: кто это членство снимает, кто применяет его к раскладке
  // и кто переигрывает его на отмене/повторе. Сами правила — в voice-lifecycle-lanes.ts, без Vue,
  // и там же заперты юнитами; отсюда в них уходят два шва — снимок дорожки и её разбор обратно.

  /** Снимок дорожки для дельты: её сохранённая форма (та же, что уезжает в секцию проекта, PR2.1)
   *  плюс место в списке. Голос из снимка ВЫЧЕРКНУТ: членство описывает `position`, и второй
   *  экземпляр той же правды — ровно то место, где две половины расходятся. */
  function laneSnapshotFor(aLane: GTrackLane, aIndex: number, aVoiceId: number): GTrackVoiceLaneSnapshot {
    return {
      ...storedLaneSnapshot({ ...aLane, voiceIds: aLane.voiceIds.filter((id) => id !== aVoiceId) }),
      laneIndex: aIndex,
    }
  }

  /** Поднять дорожку из снимка ТЕМ ЖЕ разбором, что и загрузка секции: воссозданная дорожка не
   *  должна ничем отличаться от поднятой с диска. Приведение через `unknown` честнее вида: снимок —
   *  это `StoredLane` плюс `laneIndex`, о котором модель знает, а разбор — нет, и лишнее поле он
   *  просто не читает. Счётчик id двигается, как в restoreLane (GT10.44): вернувшаяся дорожка не
   *  должна столкнуться с будущей. */
  function laneFromSnapshot(aSnapshot: GTrackVoiceLaneSnapshot): GTrackLane {
    const lane = mapStoredLane(aSnapshot as unknown as StoredLane, new Set(voices.value.map((v) => v.id)))
    nextLaneId = Math.max(nextLaneId, lane.id + 1)
    return lane
  }

  /** AH2.1: фокус отдаём соседу ДО того, как список сожмётся — помощнику нужен ПРЕЖНИЙ порядок,
   *  чтобы знать, какая дорожка была «следующей» (то же делает removeLane, GT10.44). */
  function handOffFocus(aGoneLaneIds: readonly number[]): void {
    for (const id of aGoneLaneIds) {
      focusedStop.value = focusAfterRemoval(visibleLaneStops.value, laneFocusStop(id), focusedStop.value)
    }
  }

  /**
   * Эфемерное после того, как голос ИСЧЕЗ.
   *
   * Выделение на исчезнувшем голосе обязано сняться: индекс точки в голосе, которого нет, — ровно
   * тот способ показать не ту точку, из-за которого заведён step-selection (PS7.2).
   *
   * МИКС ЗДЕСЬ БОЛЬШЕ НЕ ЧИСТИТСЯ (NP7.6). До NP-D29 тут жило «решение NP1.4 про микс»: id
   * исчезнувшего голоса вычищался из множества исключённых, возвращённый отменой голос приходил в
   * микс ПО УМОЛЧАНИЮ, и «был исключён» удаления не переживало — осознанная потеря. Владелец выбрал
   * обратное («возвращать всё»), и исключение стало тем, чем уже был цвет с приглушением (NP5.5):
   * записью в lifecycle-дельте, которую переигрывает `applyLifecycleMix`. Уборка id на исчезновении
   * там же и осталась — у правила в voice-state-model.ts, одной строкой с возвратом.
   */
  function forgetDisappearedVoice(aVoiceId: number): void {
    if (selection.value?.voiceId === aVoiceId) selection.value = null
    if (multiAnchor.value?.voiceId === aVoiceId) multiAnchor.value = null
    const prefix = `${aVoiceId}:`
    if ([...multiSelection.value].some((k) => k.startsWith(prefix))) {
      multiSelection.value = new Set([...multiSelection.value].filter((k) => !k.startsWith(prefix)))
    }
  }

  interface PlannedLane {
    readonly lane: GTrackLane
    readonly index: number
    readonly refs: GTrackVoiceLaneRef[]
  }
  /** Дорожка, которую заводит добавление голоса. Id мятся СЕЙЧАС, до транзакции: ссылка в дельту
   *  нужна раньше, чем модель вернёт id голоса. Отказ транзакции оставляет в нумерации дыру — id
   *  дорожки обязан быть лишь уникальным (как и id голоса, NP-D6), и дыра дешевле отката счётчика,
   *  который к тому времени мог уйти вперёд. */
  function planNewLane(aConfig: GTrackNewLaneConfig, aIndex: number): PlannedLane {
    // NP5.6: сборка дорожки по конфигурации — ОБЩАЯ с раскладкой заготовки (`laneFromConfig`), и
    // общая нарочно: у добавленного голоса и у голоса заготовки одно и то же правило NP-D9, а две
    // сборки одного значения разошлись бы на первом же поле (соло, порядок режимов).
    const lane = laneFromConfig(aConfig)
    return {
      lane,
      index: aIndex,
      refs: [{ laneId: lane.id, position: 0, lane: { ...storedLaneSnapshot(lane), laneIndex: aIndex } }],
    }
  }
  function insertPlannedLane(aPlan: PlannedLane, aVoiceId: number): void {
    const next = lanes.value.slice()
    next.splice(Math.max(0, Math.min(aPlan.index, next.length)), 0, { ...aPlan.lane, voiceIds: [aVoiceId] })
    lanes.value = next
  }

  /**
   * NP5.5: состояние голоса в секции проекта — то, что уезжает в lifecycle-дельту рядом с дорожками.
   *
   * СПРАШИВАЕТСЯ У ДАМПА, а не у секции, и это решение, а не обход. Секция читается только
   * асинхронно, а снять запись надо ДО транзакции (после неё голоса уже нет) — асинхронный
   * `removeVoice` заразил бы ожиданием весь путь жеста. Дамп при этом отвечает на тот же вопрос
   * ТОЧНЕЕ: секция подмешана в него сервером (project-voice-state.ts), то есть его три поля и есть
   * действующее состояние голоса — ровно то, что владелец видит и слышит.
   *
   * `null` — дампа нет или он этого голоса не знает (голос добавлен в этой сессии и до файла ещё не
   * доехал). Это честное «состояния нет»: запись такому голосу уже вычистило его собственное
   * добавление, и отмена обязана оставить секцию без неё.
   */
  function voiceStateOf(aVoiceId: number): VoiceStateEntry | null {
    const voice = schedule.value?.voices.find((v) => v.id === aVoiceId)
    return voice === undefined ? null : { color: voice.color, hidden: voice.hidden, muted: voice.muted }
  }

  /** NP5.5 + NP7.6: ВСЁ, что уходящий голос держит в секциях проекта, — одной записью для дельты.
   *  Исключение из микса спрашивается у множества в памяти: оно и есть действующее состояние (секция
   *  лишь его отложенная копия), и читается синхронно — как и нужно до транзакции. */
  function projectRecordOf(aVoiceId: number): GTrackVoiceProjectRecord {
    return { voiceState: voiceStateOf(aVoiceId), mixExcluded: excludedFromMix.value.has(aVoiceId) }
  }

  /**
   * NP5.5: след шага жизненного цикла в секции `voiceState`. Правило — в voice-state-model.ts,
   * ввод-вывод — в use-voice-state.ts; здесь только адрес файла и решение «звать или нет».
   *
   * Ошибка записи не откатывает жест: голос уже добавлен или возвращён, а секция — вид, а не
   * содержимое. Уронить на ней всю операцию было бы хуже (тот же довод, что у `applyVoiceStateToDump`
   * на сервере).
   */
  function applyLifecycleVoiceState(aStep: GTrackUndoStep | undefined, aSide: LifecycleSide): void {
    const key = filePath.value
    if (key === null || stepLifecycleVoices(aStep, aSide).appearing.length === 0) return
    void applyVoiceStateLifecycle(key, aStep, aSide).catch(() => undefined)
  }

  /**
   * NP7.6 (NP-D29): след шага жизненного цикла в секции `mixExcluded` — то же, что выше для
   * `voiceState`, по правилу-двойнику (voice-state-model.ts). Множество живёт в памяти, поэтому
   * решение синхронное; запись секции — прежним `persistMix` (дебаунс и сброс на смене файла).
   */
  function applyLifecycleMix(aStep: GTrackUndoStep | undefined, aSide: LifecycleSide): void {
    const next = mixExcludedAfterLifecycleStep(excludedFromMix.value, aStep, aSide)
    if (next === null) return
    excludedFromMix.value = next
    persistMix()
  }

  /**
   * NP5.5 + NP7.6: след шага во ВСЕХ секциях проекта, которые ключуются id голоса. Одна функция на
   * все входы — живой жест (удаление, добавление, дубль: это ПОВТОР собственного шага) и переигрывание
   * журнала (отмена, повтор, откат): список секций, переписанный у каждого входа, расходится молча.
   */
  function applyLifecycleProjectState(aStep: GTrackUndoStep | undefined, aSide: LifecycleSide): void {
    // QF2: список секций живёт в ОДНОМ месте — applyLifecycleStep; здесь только его часть.
    applyLifecycleStep(aStep, aSide, LIFECYCLE_TRACE_PROJECT)
  }

  /** NP5.5: шаг, который только что лёг в журнал, — источник дельт для правила выше. */
  function lastCommittedStep(): GTrackUndoStep | undefined {
    const m = model.value
    return m === null ? undefined : m.historySteps[m.historyCursor - 1]
  }

  /**
   * NP1.4 (NP-D6): удалить голос целиком. Членство в дорожках снимается ДО транзакции и уезжает в
   * lifecycle-дельту — дорожки живут в секции проекта, журнал их не хранит, и без этой записи
   * отмене некуда возвращать голос. Снимок кладётся только к дорожкам, которые удаление опустошит:
   * воссоздавать придётся ровно их.
   *
   * NP5.5: тем же порядком и по той же причине снимается состояние голоса (цвет/приглушение) —
   * СЕКЦИЮ САМО УДАЛЕНИЕ НЕ ТРОГАЕТ, запись нужна отмене на случай, когда id уже занял добавленный
   * голос и запись вычистил.
   *
   * NP7.6 (NP-D29): той же записью — исключение из общих графиков. После транзакции id из множества
   * убирает не этот код, а правило шага (`applyLifecycleProjectState`, сторона повтора): живое
   * удаление и его повтор из журнала — одно движение, а не два похожих.
   */
  function removeVoice(voiceId: number): boolean {
    if (model.value === null || !voices.value.some((v) => v.id === voiceId)) return false
    const refs = laneRefsForVoice(lanes.value, voiceId, (aLane, aIndex) => laneSnapshotFor(aLane, aIndex, voiceId))
    // VBR-D2/VBR-D3 (F-0137): блок голоса в файле — тем же путём, что и записи секций: отмена вернёт его в файл
    // байт в байт. Неизвестен — шаг без поля (отмена пишет блок из модели, как прежде) и строка следа.
    const fileBlock = knownFileBlockOf(voiceId)
    const record: GTrackVoiceProjectRecord = fileBlock === null ? projectRecordOf(voiceId) : { ...projectRecordOf(voiceId), fileBlock }
    const shown = clipStripsShown() // PCV-D25: before the transaction — the voice still exists
    const ok = applyEditTransaction((m) => (m as unknown as GTrackModel).removeVoice(voiceId, refs, record), 'voice-remove')
    if (!ok) return false
    const { lanes: next, removed } = lanesAfterVoiceRemoved(lanes.value, voiceId)
    handOffFocus(removed.map((l) => l.id))
    lanes.value = keepStrips(next, shown)
    forgetDisappearedVoice(voiceId)
    applyLifecycleProjectState(lastCommittedStep(), 'redo')
    persist()
    return true
  }

  /**
   * NP1.4 (NP-D6): добавить голос. `lane` — конфигурация дорожки, которую голос получит; `null` —
   * дорожку не заводить (голос есть, но нигде не показан — то же положение, в котором живут
   * шумовые голоса корпуса, GT-D13).
   */
  function addVoice(spec: GTrackVoiceSpec, lane: GTrackNewLaneConfig | null = null, index?: number): number | null {
    if (model.value === null) return null
    const at = index ?? voices.value.length
    const plan = lane === null ? null : planNewLane(lane, lanes.value.length)
    let newId: number | null = null
    const ok = applyEditTransaction((m) => {
      newId = (m as unknown as GTrackModel).addVoice(spec, at, plan?.refs ?? [])
    }, 'voice-add')
    if (!ok || newId === null) return null
    // NP5.5: id нового голоса — это id недавно удалённого, и секция проекта ключуется именно им.
    // NP7.6: то же про исключение из микса — новый голос в общих графиках.
    applyLifecycleProjectState(lastCommittedStep(), 'redo')
    if (plan !== null) {
      insertPlannedLane(plan, newId)
      persist()
    }
    return newId
  }

  /**
   * NP1.4 (NP-D6): дубликат голоса. Раскладка копии по умолчанию (`lane` не задан) повторяет ПЕРВУЮ
   * дорожку оригинала и встаёт сразу за ней: копия ложится сразу за оригиналом и в расписании
   * (модель, NP-D6), а дорожка, оказавшаяся где-то ещё, читалась бы как чужая. Оригинал не показан
   * ни в одной дорожке — копия своей тоже не заводит: сделать её виднее оригинала значило бы решить
   * за владельца. `null` — не заводить дорожку явно.
   *
   * NP7.10 (NP-D37): `overrides` — то, что владелец выбрал в диалоге дублирования (имя, цвет,
   * Моно/Стерео). К дорожке копии они отношения не имеют: её вид по-прежнему решает оригинал.
   */
  function duplicateVoice(
    voiceId: number,
    overrides?: GTrackVoiceDuplicateOverrides,
    lane?: GTrackNewLaneConfig | null,
  ): number | null {
    if (model.value === null || !voices.value.some((v) => v.id === voiceId)) return null
    const ownIndex = lanes.value.findIndex((l) => l.voiceIds.includes(voiceId))
    const own = ownIndex < 0 ? null : lanes.value[ownIndex]!
    const config = lane !== undefined
      ? lane
      : (own === null ? null : { modes: own.modes, soloMode: own.soloMode ?? 'off' })
    const plan = config === null ? null : planNewLane(config, own === null ? lanes.value.length : ownIndex + 1)
    let newId: number | null = null
    const ok = applyEditTransaction((m) => {
      newId = (m as unknown as GTrackModel).duplicateVoice(voiceId, overrides, plan?.refs ?? [])
    }, 'voice-add')
    if (!ok || newId === null) return null
    // NP5.5: копия — это тоже ПОЯВЛЕНИЕ голоса (NP-D6: «voice-duplicate = voice-add с копией»), и
    // свободный id ей достаётся ровно тем же способом. Цвет копия берёт у оригинала ЧЕРЕЗ МОДЕЛЬ, а
    // не через секцию покойника.
    applyLifecycleProjectState(lastCommittedStep(), 'redo')
    if (plan !== null) {
      insertPlannedLane(plan, newId)
      persist()
    }
    return newId
  }

  /**
   * NP1.4 (NP-D6): переиграть след ОДНОГО шага журнала в дорожках — единственное место, где
   * раскладка узнаёт про отмену/повтор жизненного цикла голоса. Зовётся из undoEdit, redoEdit и
   * отката журнала, и всегда ПОСЛЕ того, как состояние уже восстановлено: воссозданная дорожка
   * поднимается через mapStoredLane, а он отбрасывает id голосов, которых в расписании нет.
   *
   * Шаг без lifecycle-дельт не стоит ни перезаписи списка, ни записи секции — таких шагов
   * подавляющее большинство (любая правка точки).
   */
  function applyLifecycleLanes(aStep: GTrackUndoStep | undefined, aSide: LifecycleSide): void {
    const { disappearing, appearing } = stepLifecycleVoices(aStep, aSide)
    if (disappearing.length === 0 && appearing.length === 0) return
    const shown = clipStripsShown() // PCV-D25: the cache still holds what the lanes showed with the leaving voice
    const next = lanesAfterLifecycleStep(lanes.value, aStep, aSide, laneFromSnapshot)
    handOffFocus(lanes.value.filter((l) => !next.some((n) => n.id === l.id)).map((l) => l.id))
    lanes.value = keepStrips(next, shown)
    for (const delta of disappearing) forgetDisappearedVoice(delta.voiceId)
    persist()
  }

  /**
   * NP5.5: ВЕСЬ след шага жизненного цикла в секциях проекта — и дорожки, и состояние голоса
   * (с NP7.6 — и исключение из микса, см. applyLifecycleProjectState).
   *
   * Отдельной функцией, а не двумя вызовами у каждого потребителя: мест, где журнал переигрывается,
   * три (отмена, повтор, откат журнала), и список из двух действий, переписанный трижды, — ровно та
   * пара, которая расходится молча. Переиграть половину следа — это «отмена сработала, голос на
   * месте», но приглушение у него чужое, и сказать об этом некому.
   *
   * QF2 (QF-D7): `aTraces` сужает след до части секций — его зовёт ЕЩЁ И открытие проекта
   * (`replaySectionLifecycle`), четвёртый вход той же дороги. По умолчанию — все три, как всегда.
   */
  function applyLifecycleStep(
    aStep: GTrackUndoStep | undefined,
    aSide: LifecycleSide,
    aTraces: ReadonlySet<LifecycleTrace> = LIFECYCLE_TRACE_ALL,
  ): void {
    if (aTraces.has('lanes')) applyLifecycleLanes(aStep, aSide)
    if (aTraces.has('voiceState')) applyLifecycleVoiceState(aStep, aSide)
    if (aTraces.has('mix')) applyLifecycleMix(aStep, aSide)
  }

  /**
   * QF2 (F-0068, QF-D7): позиция журнала ПОКАЗАННОГО состояния — пометка, с которой пишутся секции
   * `gtrackLanes` и `mixExcluded` (lifecycle-section-stamp.ts). Курсор к моменту записи уже стоит:
   * живой жест пишет секцию после транзакции, отмена/повтор/откат — после хода (applyLifecycleStep),
   * усыновление и догон — до разбора секций. null — позиция не синхронизирована с журналом (журнал
   * не принят, «очищать при закрытии», дыра в карте): секция тогда честно говорит «не знаю».
   */
  function currentJournalAt(): string | null {
    const m = model.value
    return m === null ? null : undoLogPositions[m.historyCursor] ?? null
  }

  /** QF2: ходы курсора от позиции, названной пометкой секции, до показанной. Пусто — пометки нет,
   *  или её нет в окне журнала (сборка мусора, журнал очищен, коммит так и не доехал): тогда секция
   *  берётся как есть, ровно как до QF-D7. */
  function movesSinceJournalStamp(aJournalAt: string | null): LifecycleMove[] {
    const m = model.value
    if (m === null || aJournalAt === null) return []
    const at = journalPositionOf(aJournalAt, undoLogPositions, m.historySteps)
    return at < 0 ? [] : historyMovesBetween(m.historySteps, at, m.historyCursor)
  }

  /**
   * QF2 (F-0068, QF-D7): догнать ОДНУ секцию до показанной позиции журнала — тем же следом шага, что
   * у отмены и повтора, и только ею.
   *
   * ПОЧЕМУ БЕЗ `voiceState`. Её след шага пишется НЕМЕДЛЕННО (`applyVoiceStateLifecycle` →
   * `writeProjectSectionNowFor`), то есть уходит на сервер раньше коммита журнала с его дебаунсом:
   * если журнал этот шаг знает, секция его уже знает тоже. Переиграть шаг поверх неё — значит
   * повторить его ещё раз поверх правок, сделанных ПОСЛЕ него: появление голоса вычищает его запись
   * (NP5.5), и приглушение, поставленное новому голосу до выхода, пропало бы. Замерено (QF2, случай A:
   * выход с незаписанным файлом). Пометки у неё нет и быть не может без сервера — её форму читает
   * сервер (`applyVoiceStateToDump`), — а сверять без пометки нечем.
   */
  function replaySectionLifecycle(
    aSection: string,
    aMoves: readonly LifecycleMove[],
    aTraces: ReadonlySet<LifecycleTrace>,
    aJournalAt: string | null,
  ): void {
    if (aMoves.length === 0) return
    journalDiag('OPEN: секция догоняет журнал по своей пометке (F-0068, QF-D7)', {
      section: aSection,
      from: String(aJournalAt),
      to: String(currentJournalAt()),
      moves: aMoves.map((aMove) => `${aMove.side}:${aMove.step?.kind ?? '-'}`).join(','),
    })
    for (const move of aMoves) applyLifecycleStep(move.step, move.side, aTraces)
  }

  /** JF6.2 (JF-D16): «Циклическое расписание» — a DOCUMENT-level property, so it is not routed by
   *  voice capture and never staged: it is one edit on the live model, one journal step, one write. */
  const cyclic = computed(() => scheduleRef.value?.cyclic ?? true)
  function setCyclic(value: boolean): boolean {
    return setScheduleMeta({ cyclic: value })
  }

  /** JF6.4: the «Свойства расписания» dialog's read and write paths. A patch of several fields is
   *  ONE transaction, so the dialog's «Применить» is one journal row and one file write. */
  const scheduleMeta = computed<GTrackScheduleMeta | null>(() => {
    const s = scheduleRef.value
    if (s === null) return null
    return {
      title: s.title, author: s.author, description: s.description, loopCount: s.loopCount,
      overallVolL: s.overallVolL, overallVolR: s.overallVolR, stereoSwap: s.stereoSwap, cyclic: s.cyclic,
    }
  })
  function setScheduleMeta(patch: Partial<GTrackScheduleMeta>): boolean {
    return applyEditTransaction((m) => (m as unknown as GTrackModel).setScheduleMeta(patch), 'schedule-props')
  }
  /**
   * track-editor TE3.2 (TE-D7): set a point's TIME from a table cell. GT3.15 kept time out of the
   * table because a crossover move reindexes the points and desyncs the "voiceId:pointIndex" keys.
   * The owner's clamp rule removes that: movePoint bounds the time to the neighbours' interval (the
   * LAST point has no upper bound — clampPointTime uses +Infinity there), so the order NEVER changes
   * and the keys stay valid. Typing past a neighbour clamps instead of failing. Negative input is
   * floored at 0. zero-anchor-chunks ZAC-D1: the FIRST point's time stays 0 whatever is typed (the
   * model pins it — movePoint/clampPointTime); its cell is read-only on screen (ZAC1.2).
   */
  function setPointTime(ref_: GTrackPointRef, timeSec: number, aLive = false): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(ref_.voiceId)) return false
    if (!Number.isFinite(timeSec)) return false
    const liveKey = `row-time:${ref_.voiceId}:${ref_.pointIndex}`
    // PTB-D3: the TYPED value is judged, before the neighbours' clamp — the cell refuses what was typed.
    if (!pointTimeWithinEngineLimit(timeSec)) return refuseFieldEdit(liveKey, 'point-move')
    const perfStart = perfNow()
    // PCV-D18: a time typed into the row lands at once — the clamp keeps the order, so the key holds.
    const ok = applyFieldEdit(liveKey, 'point-move', ref_, (lm, aRef) =>
      lm.movePoint(aRef.voiceId, aRef.pointIndex, Math.max(0, timeSec)), aLive)
    if (ok && !aLive) perfLog('setPointTime', perfStart, scheduleSize(m.schedule))
    return ok
  }
  /**
   * GT3.16: apply value-field edits to SEVERAL points as ONE undo unit (table "Apply all").
   * TE3.2: an edit may now also carry a clamped TIME — see setPointTime for why that is safe for the
   * positional keys. Time is applied before the values of the same row, both inside the one
   * transaction, so the batch is still exactly ONE undo step. Non-editable voices are skipped.
   */
  function setMultiplePointValues(
    edits: ReadonlyArray<{ ref: GTrackPointRef; patch: { baseFreq: number; beatFreqHalf: number; volL: number; volR: number }; timeSec?: number }>,
    aLive = false, // PCV-D18: a value typed into the bulk-SET cell, see applyFieldEdit
  ): boolean {
    const m = model.value
    if (m === null || edits.length === 0) return false
    const perfStart = perfNow()
    // The key names the rows, so a live edit of the same rows needs no anchor: the values are this call's.
    const key = `rows:${edits.map((e) => `${e.ref.voiceId}:${e.ref.pointIndex}`).join(',')}`
    // PTB-D3: one row past the engine's limit refuses the whole batch — it is ONE undo unit (GT3.16).
    if (edits.some((e) => e.timeSec !== undefined && Number.isFinite(e.timeSec) && !pointTimeWithinEngineLimit(e.timeSec))) {
      return refuseFieldEdit(key, 'point-edit')
    }
    const ok = applyFieldEdit(key, 'point-edit', null, (lm) => {
      for (const { ref: ref_, patch, timeSec } of edits) {
        if (!lm.isVoiceEditable(ref_.voiceId)) continue
        if (timeSec !== undefined && Number.isFinite(timeSec)) {
          lm.movePoint(ref_.voiceId, ref_.pointIndex, Math.max(0, timeSec))
        }
        lm.setPointFields(ref_.voiceId, ref_.pointIndex, patch)
      }
    }, aLive)
    if (ok && !aLive) perfLog('setMultiplePointValues', perfStart, { ...scheduleSize(m.schedule), edits: edits.length })
    return ok
  }

  /** GT3.15: bulk-delete every point in the multi-selection as ONE undo unit. */
  function removeMultiSelection(): void {
    const m = model.value
    if (m === null || multiSelection.value.size === 0) return
    const perfStart = perfNow()
    const byVoice = new Map<number, number[]>()
    for (const { voiceId, pointIndex } of multiSelectionPoints.value) {
      const arr = byVoice.get(voiceId) ?? []
      arr.push(pointIndex)
      byVoice.set(voiceId, arr)
    }
    m.edit(() => {
      for (const [voiceId, indices] of byVoice) {
        if (!m.isVoiceEditable(voiceId)) continue
        for (const idx of [...indices].sort((a, b) => b - a)) { // highest index first (no reshift)
          const voice = m.schedule.voices.find((v) => v.id === voiceId)
          if (voice === undefined || voice.points.length <= 2) break // model's min-2-points floor
          try { m.removePoint(voiceId, idx) } catch { /* already gone / race — skip */ }
        }
      }
    }, 'point-remove')
    clearMultiSelection()
    syncSchedule()
    refreshEditState()
    perfLog('removeMultiSelection', perfStart, scheduleSize(m.schedule))
  }
  /**
   * GT3.15: keep the multi-selection's "voiceId:pointIndex" keys valid across array-shifting edits
   * elsewhere in the SAME voice — a single-point remove/insert shifts every later index by one.
   * (removeMultiSelection's own bulk removals don't need this: they clear the whole set after.)
   */
  function reindexMultiSelectionAfterRemoval(voiceId: number, removedIndex: number): void {
    if (multiSelection.value.size === 0) return
    const next = new Set<string>()
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const vId = Number(voiceIdStr)
      const pIdx = Number(pointIndexStr)
      if (vId !== voiceId || pIdx < removedIndex) { next.add(key); continue }
      if (pIdx === removedIndex) continue // that vertex is gone — drop it
      next.add(multiSelectionKey(vId, pIdx - 1))
    }
    multiSelection.value = next
  }
  function reindexMultiSelectionAfterInsert(voiceId: number, insertedIndex: number): void {
    if (multiSelection.value.size === 0) return
    const next = new Set<string>()
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const vId = Number(voiceIdStr)
      const pIdx = Number(pointIndexStr)
      next.add(vId === voiceId && pIdx >= insertedIndex ? multiSelectionKey(vId, pIdx + 1) : key)
    }
    multiSelection.value = next
  }
  /**
   * GT3.15: a crossover re-sort (drag or the single-point dialog's time field) can move an
   * ARBITRARY range of points in the same voice — the model only reports the one explicitly-moved
   * point's new index, not how everything else shifted. Rather than risk a table row silently
   * pointing at the wrong vertex, drop that voice's multi-selection entries defensively.
   */
  function dropMultiSelectionForVoice(voiceId: number): void {
    if (multiSelection.value.size === 0) return
    const prefix = `${voiceId}:`
    if (![...multiSelection.value].some((k) => k.startsWith(prefix))) return
    const next = new Set([...multiSelection.value].filter((k) => !k.startsWith(prefix)))
    multiSelection.value = next
  }

  // --- GT3.9 (GT-D15): voice-panel operations. The slide-over panel drives voices; these map its
  // per-voice controls onto the lane model (visibility = hidden of all lanes containing the voice;
  // graph type = mode of all lanes containing the voice; no lane -> one is created).
  function lanesForVoice(voiceId: number): GTrackLane[] {
    return lanes.value.filter((l) => l.voiceIds.includes(voiceId))
  }
  function isVoiceVisible(voiceId: number): boolean {
    return lanesForVoice(voiceId).some((l) => !l.hidden)
  }
  /** The graph type shown for a voice (its first lane's mode), or null when it has no lane. */
  function voiceMode(voiceId: number): GTrackMode | null {
    // VS4.1: a multi-mode lane has no single representative mode -> null (the list shows "mixed").
    const l = lanesForVoice(voiceId)[0]
    if (l === undefined) return null
    return l.modes.length === 1 ? l.modes[0]! : null
  }
  function defaultModeForVoice(voiceId: number): GTrackMode {
    // PCV-D16: the lane the voice panel (`setVoiceVisible`) creates for a PCM voice opens in «Клипы».
    return defaultModeForVoices([voiceById(voiceId)])
  }
  /**
   * lane-panel LNP2.3 (LNP-D3): «+ дорожка» у голоса без дорожки — дорожка из одного этого голоса в режиме ПО ГОЛОСУ
   * (PCV-D16: у PCM-голоса — «Клипы»). Та же дорожка, что глаз голоса создавал в «Списке треков» (setVoiceVisible ниже
   * зовёт сюда же — одна реализация). Возвращает id новой дорожки.
   */
  function addLaneForVoice(voiceId: number): number {
    const id = nextLaneId++
    lanes.value = [...lanes.value, { id, voiceIds: [voiceId], modes: [defaultModeForVoice(voiceId)], hidden: false }]
    persist()
    return id
  }
  function setVoiceVisible(voiceId: number, visible: boolean): void {
    const owned = lanesForVoice(voiceId)
    if (owned.length === 0) {
      if (visible) addLaneForVoice(voiceId)
      return
    }
    lanes.value = lanes.value.map((l) => (l.voiceIds.includes(voiceId) ? { ...l, hidden: !visible } : l))
    persist()
  }
  function setVoiceMode(voiceId: number, mode: GTrackMode): void {
    const owned = lanesForVoice(voiceId)
    if (owned.length === 0) {
      lanes.value = [...lanes.value, { id: nextLaneId++, voiceIds: [voiceId], modes: [mode], hidden: false }]
    } else {
      lanes.value = lanes.value.map((l) => (l.voiceIds.includes(voiceId) ? { ...l, modes: [mode] } : l))
    }
    persist()
  }
  // Bulk actions (owner req. 20).
  /** All voices merged into ONE lane (mode = the first visible lane's, else the default). */
  function mergeAllIntoOneLane(): void {
    const modes = lanes.value.find((l) => !l.hidden && l.modes.length > 0)?.modes ?? [defaultLaneConfig().mode]
    lanes.value = [{ id: nextLaneId++, voiceIds: voices.value.map((v) => v.id), modes: modes.slice(), hidden: false }]
    persist()
  }
  /** One lane per voice — EVERY voice (the explicit "spread everything", incl. audiofile/noise). */
  function spreadPerVoiceLanes(): void {
    lanes.value = voices.value.map(laneForVoice)
    persist()
  }
  /**
   * GT3.18 (owner req. 38): show EVERY graph type for EVERY voice — one lane per (voice × mode).
   * Lanes are grouped by voice (all of a voice's modes are contiguous) so the per-voice accent
   * stripe/title (GT-D20) reads as a block.
   */
  function showAllModesPerVoice(): void {
    const next: GTrackLane[] = []
    for (const v of voices.value) {
      // PCV-D16: a PCM voice gets «Клипы»/«Громкость»/«Баланс» (no frequency graphs), the others — no «Клипы».
      for (const mode of allModesForVoice(v)) {
        next.push({ id: nextLaneId++, voiceIds: [v.id], modes: [mode], hidden: false })
      }
    }
    lanes.value = next
    persist()
  }
  /**
   * VS4.1 (owner, VS-D5г): the NEW track-list layout — ONE lane per voice with EVERY display mode
   * checked (a per-mode graph stack inside the lane), unlike showAllModesPerVoice's lane-per-mode.
   */
  function allModesOneLanePerVoice(): void {
    lanes.value = voices.value.map((v) => ({ id: nextLaneId++, voiceIds: [v.id], modes: allModesForVoice(v), hidden: false }))
    persist()
  }
  /** Show every voice in the given graph type (applies to all lanes). */
  function setAllLanesMode(mode: GTrackMode): void {
    lanes.value = lanes.value.map((l) => ({ ...l, modes: [mode] }))
    persist()
  }
  function setAllLanesHidden(hidden: boolean): void {
    lanes.value = lanes.value.map((l) => ({ ...l, hidden }))
    persist()
  }
  const allLanesHidden = computed(() => lanes.value.length > 0 && lanes.value.every((l) => l.hidden))

  // --- GT3.2: vertex drag (one undo unit per drag) + undo/redo ---
  // (dirty / canUndo / canRedo / refreshEditState are declared above the schedule watch.)

  /** Begin a drag transaction for a vertex (no-op if the voice is not editable, e.g. preparse). */
  // The drag holds ONE transaction across begin/move/end. JF4.1: it used to remember WHICH model the
  // gesture was routed to; with capture gone that is always the live one, and what still matters is
  // only that a drag is in progress — the debounced write must not persist a half-gesture (JF1.1).
  let dragging = false
  function beginPointDrag(ref_: GTrackPointRef): boolean {
    settleLiveEdit() // PCV-D18: pointerdown comes before the field's blur — finish its edit first
    const m = model.value
    if (m === null || !m.isVoiceEditable(ref_.voiceId)) return false
    dragging = true
    m.beginEdit('point-move')
    // F-0003: the drag opens a transaction, and EVERY undo/redo/rollback refuses to run while one is
    // open (silently — `if (m.inTransaction) return`). A drag whose pointerup never arrives is
    // therefore enough to explain «the first rollback did nothing», so the trail must pair every
    // begin with its end.
    journalDiag('drag BEGIN', {
      voiceId: ref_.voiceId,
      pointIndex: ref_.pointIndex,
      points: m.schedule.voices.find((v) => v.id === ref_.voiceId)?.points.length ?? -1,
      dragMode: pointDragMode.value,
      multiSel: multiSelection.value.size,
    })
    return true
  }
  // GT3.10 (GT-D16): point-drag mode is a persisted EDITOR SETTING (owner req. 18): 'clamp' keeps
  // the point between its neighbours; 'crossover' lets it pass them (stable re-sort, drag follows
  // the point under its new index). Default = crossover (the owner's requested behaviour).
  const STORAGE_DRAG_MODE_KEY = (): string => viewKey('gtrack-point-drag-mode')
  function loadDragMode(): GTrackPointDragMode {
    try {
      return localStorage.getItem(STORAGE_DRAG_MODE_KEY()) === 'clamp' ? 'clamp' : 'crossover'
    } catch {
      return 'crossover'
    }
  }
  const pointDragMode = ref<GTrackPointDragMode>(loadDragMode())
  function setPointDragMode(mode: GTrackPointDragMode): void {
    pointDragMode.value = mode
    try { localStorage.setItem(STORAGE_DRAG_MODE_KEY(), mode) } catch { /* ignore */ }
  }

  // TS-D2 (owner 2026-07-18): the base-frequency display scale is a persisted GLOBAL editor setting,
  // exactly like pointDragMode above (not per-lane, not in the schedule model). 'log' by default =
  // the classic auto axis (gtrack-render.gtrackAxis); 'linear' forces a linear base axis. Only
  // mode='base' lanes honour it.
  const STORAGE_BASE_SCALE_KEY = (): string => viewKey('gtrack-base-scale')
  function loadBaseScale(): GTrackBaseScale {
    try {
      return localStorage.getItem(STORAGE_BASE_SCALE_KEY()) === 'linear' ? 'linear' : 'log'
    } catch {
      return 'log'
    }
  }
  const baseScaleMode = ref<GTrackBaseScale>(loadBaseScale())
  function setBaseScaleMode(mode: GTrackBaseScale): void {
    baseScaleMode.value = mode
    try { localStorage.setItem(STORAGE_BASE_SCALE_KEY(), mode) } catch { /* ignore */ }
  }

  // JF3.5 (JF-D6): the persisted «autosave» property is gone — a field commits on blur/Enter on
  // every surface, and the journal makes an unwanted value cheap to take back.

  // GT11.14 (owner 2026-07-15): the point-tool state (Select/Add/Delete + its persisted
  // 'mindwave-gtrack-point-tool' key) was REMOVED — the tools duplicated existing gestures, and a
  // tool persisted as 'add' silently disabled vertex dragging across restarts (GT11.12).
  /**
   * GT3.14: delete a point by direct reference. Does NOT touch the
   * global selection unless it already pointed at this exact vertex — so using the Delete tool
   * doesn't hijack an unrelated point that's currently selected/inspected elsewhere.
   */
  function deletePointAt(laneId: number, ref_: GTrackPointRef): boolean {
    void laneId // kept for API symmetry with GTrackSelection; not needed to locate the point
    const m = model.value
    if (m === null || !m.isVoiceEditable(ref_.voiceId)) return false
    const perfStart = perfNow()
    try {
      m.edit(() => m.removePoint(ref_.voiceId, ref_.pointIndex), 'point-remove')
    } catch {
      return false
    }
    const sel = selection.value
    if (sel !== null && sel.voiceId === ref_.voiceId && sel.pointIndex === ref_.pointIndex) {
      selection.value = null
    }
    reindexMultiSelectionAfterRemoval(ref_.voiceId, ref_.pointIndex)
    syncSchedule()
    refreshEditState()
    perfLog('deletePointAt', perfStart, scheduleSize(m.schedule))
    return true
  }

  // MSR-D3 (owner 2026-07-23, req 2): a drag on a vertex that is part of a ≥2 multi-selection moves
  // the WHOLE selection as a rigid block. Originals (time + the lane-mode value) are snapshotted on
  // the first frame; the block then follows the grabbed vertex by a shared Δtime/Δvalue.
  let groupDragOrigins: Map<string, { voiceId: number; pointIndex: number; timeSec: number; value: number }> | null = null
  let groupDragAnchorKey: string | null = null
  function resetGroupDrag(): void {
    groupDragOrigins = null
    groupDragAnchorKey = null
  }
  /**
   * MSR-D3/D4: move every multi-selected point by the grabbed vertex's Δtime/Δvalue. Uses CLAMP
   * semantics regardless of pointDragMode: Δtime is bounded so no selected point crosses a
   * NON-selected neighbour, which keeps every array index — and thus the "voiceId:pointIndex" keys —
   * stable through the whole drag. Value is applied per-point via valuePatchForMode (each point clamps
   * to its mode's range independently). Runs inside the transaction opened by beginPointDrag.
   */
  function dragGroupBlock(m: NonNullable<typeof model.value>, ref_: GTrackPointRef, timeSec: number, modeValue: number, mode: GTrackMode): void {
    if (groupDragOrigins === null) {
      groupDragOrigins = new Map()
      for (const { voiceId, pointIndex, point } of multiSelectionPoints.value) {
        groupDragOrigins.set(multiSelectionKey(voiceId, pointIndex), { voiceId, pointIndex, timeSec: point.timeSec, value: pointValue(point, mode) })
      }
      groupDragAnchorKey = multiSelectionKey(ref_.voiceId, ref_.pointIndex)
    }
    if (groupDragAnchorKey === null) return
    applyGroupMove(m, groupDragOrigins, groupDragAnchorKey, timeSec, modeValue, mode)
    syncSchedule()
  }
  type GroupOrigins = ReadonlyMap<string, { voiceId: number; pointIndex: number; timeSec: number; value: number }>
  /**
   * The rigid block move itself — shared by the mouse group drag (origins snapshotted on its first frame) and the
   * keyboard nudge of PCV-D22 (origins read from the state before its live edit). The anchor moves to
   * (timeSec, modeValue); every origin follows by the same Δtime/Δvalue, Δtime clamped so no selected point crosses a
   * NON-selected neighbour (keys stay valid).
   */
  function applyGroupMove(m: NonNullable<typeof model.value>, aOrigins: GroupOrigins, aAnchorKey: string, timeSec: number, modeValue: number, mode: GTrackMode): void {
    const anchor = aOrigins.get(aAnchorKey)
    if (anchor === undefined) return
    const dv = modeValue - anchor.value
    let minDt = Number.NEGATIVE_INFINITY
    let maxDt = Number.POSITIVE_INFINITY
    for (const o of aOrigins.values()) {
      const voice = m.schedule.voices.find((v) => v.id === o.voiceId)
      if (voice === undefined) continue
      // zero-anchor-chunks ZAC-D3: a voice's FIRST point does not move in time (it stays at 0 — ZAC-D1),
      // so it does not bound the block either; for the point after it, it is a fixed neighbour at 0,
      // which the floor below already expresses.
      if (o.pointIndex === 0) continue
      minDt = Math.max(minDt, -o.timeSec) // floor every point's time at 0
      const prev = o.pointIndex - 1
      if (prev >= 0 && !multiSelection.value.has(multiSelectionKey(o.voiceId, prev))) {
        minDt = Math.max(minDt, voice.points[prev]!.timeSec - o.timeSec)
      }
      const nextI = o.pointIndex + 1
      if (nextI < voice.points.length && !multiSelection.value.has(multiSelectionKey(o.voiceId, nextI))) {
        maxDt = Math.min(maxDt, voice.points[nextI]!.timeSec - o.timeSec)
      }
    }
    if (minDt > maxDt) return // fully pinned this frame — leave the block where it is
    const dt = Math.max(minDt, Math.min(maxDt, timeSec - anchor.timeSec))
    for (const o of aOrigins.values()) {
      if (!m.isVoiceEditable(o.voiceId)) continue
      const voice = m.schedule.voices.find((v) => v.id === o.voiceId)
      const p = voice?.points[o.pointIndex]
      if (voice === undefined || p === undefined) continue
      const patch = valuePatchForMode(p, mode, o.value + dv, voice.mono)
      // ZAC-D3: the first point takes the value move only (setPointFields would pin its time at 0 anyway).
      m.setPointFields(o.voiceId, o.pointIndex, o.pointIndex === 0 ? patch : { timeSec: o.timeSec + dt, ...patch })
    }
  }

  /** Live-move the dragged vertex: time per the drag mode (clamp/crossover), value per the lane mode. */
  function dragPoint(ref_: GTrackPointRef, timeSec: number, modeValue: number, mode: GTrackMode): void {
    const m = model.value
    if (m === null || !m.inTransaction) return
    // MSR-D3: group drag takes over when the grabbed vertex is part of a ≥2 multi-selection.
    if (multiSelection.value.size >= 2 && multiSelection.value.has(multiSelectionKey(ref_.voiceId, ref_.pointIndex))) {
      dragGroupBlock(m, ref_, timeSec, modeValue, mode)
      return
    }
    moveSinglePoint(m, ref_, timeSec, modeValue, mode)
    syncSchedule()
  }
  /** One point to (timeSec, modeValue): time per the drag mode (clamp/crossover), value per the lane mode; the
   *  selection follows a crossover. Shared by the mouse drag and the keyboard nudge of PCV-D22. Returns the point's
   *  index after the move (null — no such point). */
  function moveSinglePoint(m: NonNullable<typeof model.value>, ref_: GTrackPointRef, timeSec: number, modeValue: number, mode: GTrackMode): number | null {
    const voice = m.schedule.voices.find((v) => v.id === ref_.voiceId)
    const p = voice?.points[ref_.pointIndex]
    if (voice === undefined || p === undefined) return null
    const patch = valuePatchForMode(p, mode, modeValue, voice.mono)
    if (pointDragMode.value === 'crossover') {
      // Cross neighbours: the model re-sorts and hands back the point's new index; keep the
      // selection on the same (moved) point so the lane's drag follows it.
      const newIndex = m.movePointCrossing(ref_.voiceId, ref_.pointIndex, timeSec)
      // F-0003: only a REAL crossing is logged — a pointermove that keeps the index would flood the
      // trail. This is the moment every positional key in the app (table rows, multi-selection,
      // journal step targets) is invalidated, so it has to be visible.
      if (newIndex !== ref_.pointIndex) {
        journalDiag('drag CROSSOVER re-index', {
          voiceId: ref_.voiceId,
          from: ref_.pointIndex,
          to: newIndex,
          timeSec: Number(timeSec.toFixed(3)),
          points: m.schedule.voices.find((v) => v.id === ref_.voiceId)?.points.length ?? -1,
        })
      }
      if (Object.keys(patch).length > 0) m.setPointFields(ref_.voiceId, newIndex, patch)
      const sel = selection.value
      if (sel !== null && sel.voiceId === ref_.voiceId) {
        selection.value = { laneId: sel.laneId, voiceId: sel.voiceId, pointIndex: newIndex }
      }
      dropMultiSelectionForVoice(ref_.voiceId) // GT3.15: an arbitrary re-sort can't be reindexed
      return newIndex
    }
    const clampedTime = clampPointTime(voice.points, ref_.pointIndex, timeSec)
    m.setPointFields(ref_.voiceId, ref_.pointIndex, { timeSec: clampedTime, ...patch })
    return ref_.pointIndex
  }

  // --- pcm-viz PCV-D22 (владелец пп. 19–20): Ctrl+стрелки двигают выделенные точки ---------------------------------
  /**
   * Что двигают Ctrl+стрелки: все точки множественного выделения (≥ 2 — группой, якорь — последняя Ctrl-щёлкнутая,
   * MSR-D1), иначе одну — её или единственную выделенную. null — двигать нечего.
   */
  function nudgeTargets(): { readonly anchor: GTrackPointRef; readonly group: boolean } | null {
    const multi = multiSelection.value
    if (multi.size >= 2) {
      const a = multiAnchor.value
      const key = a !== null && multi.has(multiSelectionKey(a.voiceId, a.pointIndex)) ? multiSelectionKey(a.voiceId, a.pointIndex) : [...multi][0]!
      const [voiceId, pointIndex] = key.split(':').map(Number) as [number, number]
      return { anchor: { voiceId, pointIndex }, group: true }
    }
    if (multi.size === 1) {
      const [voiceId, pointIndex] = [...multi][0]!.split(':').map(Number) as [number, number]
      return { anchor: { voiceId, pointIndex }, group: false }
    }
    const sel = selection.value
    return sel === null ? null : { anchor: { voiceId: sel.voiceId, pointIndex: sel.pointIndex }, group: false }
  }
  /**
   * Живой шаг сдвига: якорь — в (timeSec, modeValue) режима `mode` (modeValue null — значение не трогается: у клипа в
   * полосе и партитуре оси значения нет), остальные выделенные — за ним, как при групповой тяге. Это живая правка
   * PCV-D18 с ключом 'nudge': каждый шаг считается от состояния ДО правки (поэтому вызывающий передаёт ПОЛНОЕ смещение
   * от начала удержания Ctrl), отпускание Ctrl (settleLiveEdit) или любой другой жест закрывают её одним шагом журнала.
   * Точки, ключи и якорь берутся из состояния до правки — обычное выделение за перескоком поедет само
   * (moveSinglePoint). Множественное из ОДНОЙ точки (так его оставляет Ctrl-клик, обычного выделения у вершины
   * нет) перескок сносит (GT3.15) — здесь оно возвращается на сдвинутую точку, иначе следующее нажатие стрелки не
   * нашло бы цели (проба PCV3.8: удержание двигало точку на один пиксель).
   */
  function nudgeSelection(aAnchor: GTrackPointRef, aGroup: boolean, timeSec: number, modeValue: number | null, mode: GTrackMode): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(aAnchor.voiceId)) return false
    const groupKeys = aGroup ? [...multiSelection.value] : []
    const soleMulti = !aGroup && multiSelection.value.size === 1
    let movedTo: GTrackPointRef | null = null
    const ok = applyFieldEdit('nudge', 'point-move', { anchor: aAnchor, groupKeys }, (lm, a) => {
      const anchorPoint = lm.schedule.voices.find((v) => v.id === a.anchor.voiceId)?.points[a.anchor.pointIndex]
      if (anchorPoint === undefined) return
      const value = modeValue ?? pointValue(anchorPoint, mode)
      if (a.groupKeys.length >= 2) {
        const origins = new Map<string, { voiceId: number; pointIndex: number; timeSec: number; value: number }>()
        for (const key of a.groupKeys) {
          const [voiceId, pointIndex] = key.split(':').map(Number) as [number, number]
          const p = lm.schedule.voices.find((v) => v.id === voiceId)?.points[pointIndex]
          if (p !== undefined) origins.set(key, { voiceId, pointIndex, timeSec: p.timeSec, value: pointValue(p, mode) })
        }
        applyGroupMove(lm, origins, multiSelectionKey(a.anchor.voiceId, a.anchor.pointIndex), timeSec, value, mode)
      } else {
        const index = moveSinglePoint(lm, a.anchor, timeSec, value, mode)
        if (index !== null) movedTo = { voiceId: a.anchor.voiceId, pointIndex: index }
      }
    }, true)
    if (soleMulti && movedTo !== null) {
      const to: GTrackPointRef = movedTo
      multiSelection.value = new Set([multiSelectionKey(to.voiceId, to.pointIndex)])
      multiAnchor.value = { voiceId: to.voiceId, pointIndex: to.pointIndex }
    }
    return ok
  }
  /** Ключ открытой живой правки ('nudge', 'point-form', 'row:…') или null — вызывающему, чтобы понять, своя ли она. */
  function liveEditKey(): string | null {
    return model.value?.liveEditKey ?? null
  }
  /**
   * GT11.4: live-set the dragged beat-band edge's beatFreqHalf (half the binaural beat, i.e. the
   * band's half-width on the Base graph). Runs inside the SAME transaction opened by beginPointDrag
   * (one undo unit) and, because GTrackModel is the single source (GT-D16), the change syncs to the
   * voice's other lanes (a Beat lane shows 2·beatFreqHalf) automatically. Time/index are untouched.
   */
  function dragPointBeat(ref_: GTrackPointRef, beatFreqHalf: number): void {
    const m = model.value
    if (m === null || !m.inTransaction) return
    const voice = m.schedule.voices.find((v) => v.id === ref_.voiceId)
    const p = voice?.points[ref_.pointIndex]
    if (voice === undefined || p === undefined) return
    m.setPointFields(ref_.voiceId, ref_.pointIndex, { beatFreqHalf: Math.max(0, beatFreqHalf) })
    syncSchedule()
  }
  /**
   * VB2.1 (VB-D3 variant A): live-set the dragged balance-corridor edge — re-splits volL/volR to the
   * new stereo `balance` at FIXED total (volume unchanged), so the corridor stays centred on the
   * volume line and only its width changes. Runs inside the SAME transaction opened by beginPointDrag
   * (one undo unit); GTrackModel is the single source (GT-D16), so a Balance lane of the same voice
   * updates automatically. Time/index untouched. A mono voice or silence yields an empty patch.
   */
  function dragPointBalance(ref_: GTrackPointRef, balance: number): void {
    const m = model.value
    if (m === null || !m.inTransaction) return
    const voice = m.schedule.voices.find((v) => v.id === ref_.voiceId)
    const p = voice?.points[ref_.pointIndex]
    if (voice === undefined || p === undefined) return
    m.setPointFields(ref_.voiceId, ref_.pointIndex, valuePatchForMode(p, 'balance', balance, voice.mono))
    syncSchedule()
  }
  function endPointDrag(): void {
    resetGroupDrag() // MSR-D3: end of the gesture — drop the block snapshot
    const m = model.value
    dragging = false
    journalDiag('drag END', { inTxn: m === null ? 'no-model' : m.inTransaction })
    if (m === null || !m.inTransaction) return
    const perfStart = perfNow()
    m.commitEdit()
    afterEdit()
    perfLog('endPointDrag', perfStart, scheduleSize(m.schedule))
  }
  /**
   * VF1.2 (viewport-follow-point, VF-D5): открыта ли drag-транзакция ПРЯМО СЕЙЧАС. Геттер, а не
   * ref: флаг и так живёт в замыкании (guard отложенной автозаписи, JF1.1), читателю нужен только
   * ответ в момент срабатывания. Нужен потому, что селекция меняется ПОСРЕДИ жеста: в дефолтном
   * режиме crossover (GT-D16) пересечение соседа переприсваивает selection.value, и watch по
   * идентичности панил бы вьюпорт под курсором.
   */
  function isPointDragOpen(): boolean {
    return dragging
  }
  function cancelPointDrag(): void {
    resetGroupDrag() // MSR-D3: gesture aborted — drop the block snapshot
    const m = model.value
    dragging = false
    journalDiag('drag CANCEL', { inTxn: m === null ? 'no-model' : m.inTransaction })
    if (m === null || !m.inTransaction) return
    m.cancelEdit()
    syncSchedule()
    journalTripwire(m.schedule, 'cancelPointDrag')
  }
  // --- GT3.3/GT3.6: point dialog + add/remove operations ---
  function getVoice(voiceId: number): GTrackVoice | undefined {
    return voiceById(voiceId)
  }
  function getPoint(ref_: GTrackPointRef): GTrackPoint | null {
    return voiceById(ref_.voiceId)?.points[ref_.pointIndex] ?? null
  }
  // --- GT3.7 (GT-D9, owner req. 10-11): preparse (generator) voices ---
  function isVoicePreparse(voiceId: number): boolean {
    return voiceById(voiceId)?.preparse ?? false
  }
  /**
   * Owner req. 11: "fix / make editable" — bake the generator's expanded points into concrete,
   * editable points (clears the preparse flag) as one undo unit. Irreversible in the file (the
   * generator node is lost on Save), so the caller must warn the user first (GT-D9 / R6).
   */
  function fixPreparseVoice(voiceId: number): boolean {
    const m = model.value
    if (m === null) return false
    try {
      m.fixPreparseVoice(voiceId)
    } catch {
      return false
    }
    syncSchedule()
    refreshEditState()
    return true
  }
  // --- pcm-viz PCV-D18: live field edits ---------------------------------------------------------
  // (The anchor `liveAnchor` is declared above buildModel — LER-D3: the immediate schedule watcher
  // runs buildModel during setup, before this line.)
  /**
   * PCV-D18 (владелец п. 15): one entry for every field that edits a point. `aLive` — a value typed
   * mid-edit: it reaches the model at once inside the field's open transaction. Otherwise — the
   * field's commit (blur/Enter): with a live edit of THIS field open it applies the final value and
   * closes it as ONE step; without one it is today's one-shot edit. A drag holding the transaction
   * refuses a live value (false) — the field commits on its blur instead, like before.
   */
  function applyFieldEdit<TAnchor>(
    aKey: string,
    aKind: string,
    aAnchor: TAnchor,
    aMutate: (aModel: LiveGTrackModel, aAnchor: TAnchor) => void,
    aLive: boolean,
  ): boolean {
    const m = model.value
    if (m === null) return false
    if (!aLive && m.liveEditKey !== aKey) {
      try {
        m.edit(() => aMutate(m, aAnchor), aKind)
      } catch {
        return false
      }
      afterEdit()
      return true
    }
    if (m.liveEditKey !== null && m.liveEditKey !== aKey) settleLiveEdit()
    if (m.inTransaction && m.liveEditKey === null) return false
    if (m.liveEditKey === null) {
      liveAnchor = aAnchor
      journalDiag('live BEGIN', { key: aKey, kind: aKind })
    }
    const anchor = liveAnchor as TAnchor
    try {
      m.liveEdit(aKey, aKind, () => aMutate(m, anchor))
    } catch {
      syncSchedule()
      return false
    }
    if (aLive) syncSchedule()
    else settleLiveEdit()
    return true
  }
  /**
   * point-time-bound PTB-D3 (F-0121): a typed time the engine cannot count (voice-duration-limit.ts) is
   * refused — it reaches neither the model nor the journal nor the file. When the field already has a
   * live edit open (a legal «1.5e3» on the way to «1.5e31»), the refusal re-applies NOTHING to the state
   * before the edit — the same rule PCV-D18 uses for every value: the model depends only on the last
   * value, and a refused value means «no change». The field's end then settles a no-op (no step).
   */
  function refuseFieldEdit(aKey: string, aKind: string): false {
    const m = model.value
    if (m !== null && m.liveEditKey === aKey) {
      m.liveEdit(aKey, aKind, () => { /* PTB-D3: back to the state before the edit */ })
      syncSchedule()
    }
    return false
  }
  /**
   * PCV-D18: close the open live field edit as one journal step. Called by the field's own end
   * (blur/Enter) and FIRST by every path that would otherwise refuse or throw inside an open
   * transaction — undo/redo, journal checkout and rollback, saving, a drag. The model also settles it
   * on its own in beginEdit/undo/redo; this entry adds the post-edit refresh the journal needs.
   */
  function settleLiveEdit(): boolean {
    const m = model.value
    if (m === null) return false
    const key = m.liveEditKey
    if (!m.settleLiveEdit()) return false
    liveAnchor = null
    journalDiag('live END', { key })
    afterEdit()
    return true
  }

  /**
   * Apply the point dialog: set every field in ONE undo unit. Time uses crossover semantics
   * (an exact time may legitimately pass neighbours); the selection follows the new index.
   * PCV-D18: `aLive` — the value typed so far, applied in the form's live edit (applyFieldEdit).
   */
  function applyPointEdit(
    ref_: GTrackPointRef,
    patch: { timeSec: number; baseFreq: number; beatFreqHalf: number; volL: number; volR: number },
    aLive = false,
  ): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(ref_.voiceId)) return false
    // PTB-D3: the form's time past the engine's limit — refused whole, with the values typed beside it.
    if (!pointTimeWithinEngineLimit(patch.timeSec)) return refuseFieldEdit('point-form', 'point-edit')
    const perfStart = perfNow()
    const ok = applyFieldEdit('point-form', 'point-edit', ref_, (lm, aRef) => {
      const ni = lm.movePointCrossing(aRef.voiceId, aRef.pointIndex, patch.timeSec)
      lm.setPointFields(aRef.voiceId, ni, {
        baseFreq: patch.baseFreq,
        beatFreqHalf: patch.beatFreqHalf,
        volL: patch.volL,
        volR: patch.volR,
      })
      const sel = selection.value
      if (sel !== null && sel.voiceId === aRef.voiceId) {
        selection.value = { laneId: sel.laneId, voiceId: sel.voiceId, pointIndex: ni }
      }
      dropMultiSelectionForVoice(aRef.voiceId) // GT3.15: crossover re-sort — can't be reindexed
    }, aLive)
    if (ok && !aLive) perfLog('applyPointEdit', perfStart, scheduleSize(m.schedule))
    return ok
  }
  /** GT3.6: insert an interpolated point at timeSec and select it. False when not possible. */
  function insertPointAt(laneId: number, voiceId: number, timeSec: number): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(voiceId)) return false
    const perfStart = perfNow()
    try {
      let idx = -1
      // PS7.2: что было активно ДО вставки, модель снимет сама на beginEdit (selectionProbe) —
      // присваивание ниже происходит уже после коммита и пометке не мешает.
      m.edit(() => { idx = m.insertPoint(voiceId, timeSec) }, 'point-insert')
      selection.value = { laneId, voiceId, pointIndex: idx }
      reindexMultiSelectionAfterInsert(voiceId, idx)
    } catch {
      return false // outside segments / preparse-locked / degenerate voice
    }
    syncSchedule()
    refreshEditState()
    perfLog('insertPointAt', perfStart, scheduleSize(m.schedule))
    return true
  }
  /**
   * NP6.1 (NP-D15/NP-D16): умолчания для правила шага — ЕДИНСТВЕННЫЙ их источник в программе, стор
   * Настроек (NP3.1). Второй копии чисел здесь нет и быть не может: ни длительности, ни частоты, ни
   * громкости этот файл не называет.
   *
   * Стор спрашивается В МОМЕНТ ЖЕСТА, а не при постройке слоя: слой — синглтон процесса в
   * отсоединённой области (`effectScope`), он строится раньше, чем владелец успевает что-нибудь
   * поправить в Настройках, и захваченный при постройке объект отдавал бы вчерашние значения.
   *
   * Деление на 2 — та самая граница GT-D6: в `NewProjectDefaults.beatFreq` частота ПОЛНАЯ (роль
   * поля объявлена в `noname-template.ts:41-44`), модель хранит половину. Пересчёт стоит здесь,
   * потому что здесь читается стор; чистое правило получает уже модельные единицы и о показе
   * ничего не знает.
   */
  function newPointDefaults(): NewPointDefaults {
    const defaults = useNewProjectDefaultsStore().defaults

    return {
      durationSec: defaults.durationSec,
      baseFreq: defaults.baseFreq,
      beatFreqHalf: defaults.beatFreq / 2,
      volL: defaults.volL,
      volR: defaults.volR,
    }
  }
  /**
   * new-project NP6.1 (NP-D15) — «Добавить после»: ЕДИНСТВЕННЫЙ живой оп этого жеста.
   *
   * Правило шага сюда ПРИХОДИТ (`addPointAfter` в point-table-ops — чистое, без Vue и без модели), а
   * здесь только две вещи, которых у чистого правила быть не может: умолчания из стора Настроек и
   * транзакция журнала. Все входы (кнопка инспектора, табличный Append, пункт меню «Добавить после»,
   * табличная половина редактора дорожки) зовут ЭТУ функцию — раньше их было три, и каждый решал
   * по-своему: инспектор ставил середину и не умел последнюю точку, таблица клала `+1 с`, меню не
   * умело ничего.
   *
   * `pointIndex === null` — «после последней»; так спрашивает таблица, у которой адреса точки нет.
   *
   * ФОКУС ПРИНАДЛЕЖИТ ЖЕСТУ, А НЕ ПРАВИЛУ, поэтому `laneId` необязателен, и это не полумера: жест,
   * адресованный ТОЧКЕ в дорожке (кнопка её же панели, пункт меню раздела «Точка: №N»), переводит
   * выделение на добавленную — ровно то, что делает `insertPointAt` над двойным щелчком; табличный
   * Append адресован НАБОРУ строк и каретку не трогал никогда. Сведение их к одному поведению было
   * бы не унификацией правила, а незаказанной правкой двух поверхностей.
   */
  function addPointAfter(voiceId: number, pointIndex: number | null, laneId: number | null = null): boolean {
    const m = model.value
    if (m === null || !m.isVoiceEditable(voiceId)) return false
    const voice = voiceById(voiceId)
    if (voice === undefined) return false
    const added = addPointAfterOp(voice.points, pointIndex, newPointDefaults())
    if (added === null) return false
    const perfStart = perfNow()
    // PS7.2: активную ДО вставки точку модель снимает сама на beginEdit (selectionProbe), поэтому
    // выделение переставляется уже ПОСЛЕ коммита — как и в insertPointAt.
    if (!applyEditTransaction((live) => { live.replaceVoicePoints(voiceId, added.points) }, 'point-insert')) return false
    if (laneId !== null) {
      selection.value = { laneId, voiceId, pointIndex: added.index }
      reindexMultiSelectionAfterInsert(voiceId, added.index)
    }
    perfLog('addPointAfter', perfStart, scheduleSize(m.schedule))
    return true
  }
  /**
   * new-project NP6.2 (NP-D14, требование владельца п.4 и п.12: «Добавлять точки на график можно в
   * режиме Free Hand … одиночный клик = новая точка») — ЕДИНСТВЕННЫЙ живой оп режима.
   *
   * ЧТО ЗДЕСЬ, А ЧЕГО НЕТ. Правило «какую кривую взял клик и что с ней делать» приходит из
   * `free-hand-point.ts` — чистого, без Vue и без модели. Перевод «значение оси режима → поля точки»
   * делает `valuePatchForMode` — ТОТ ЖЕ, которым идёт перетаскивание вершины: второе мнение о том,
   * что такое «громкость 0,6» на оси Volume, разошлось бы с первым в тот же день. Здесь остаются
   * ровно три вещи, которых у чистого правила быть не может: живая модель, умолчания Настроек для
   * ПУСТОГО голоса (NP-D16, тот же `newPointDefaults`, что у «Добавить после») и транзакция журнала.
   *
   * ВИД ШАГА — `point-insert`, тот же, что у NP6.1 и у Ctrl-клика по кривой. Добавление точки — одно
   * событие журнала, как бы к нему ни пришли; NP6.1 снял отсюда отдельный 'append-point' ровно за это.
   *
   * ПАНЕЛЬ ТОЧКИ НЕ ОТКРЫВАЕТСЯ (NP-D14), и это свойство ЭТОГО опа: панель открывает
   * `openPointDialog` в TracksPanel, сюда он не зовётся. Выделение при этом переезжает на
   * добавленную точку — как у `insertPointAt` и у «Добавить после»: уже открытая панель обязана
   * показывать ту точку, которую владелец только что поставил, а закрытая так и останется закрытой.
   */
  function addFreeHandPoint(
    laneId: number,
    voiceId: number,
    timeSec: number,
    value: number,
    mode: GTrackMode,
  ): GTrackFreeHandOutcome {
    const m = model.value
    if (m === null || !m.isVoiceEditable(voiceId)) return 'blocked'
    // Годность чисел проверяется ЗДЕСЬ: они пришли из пикселей, а чистое правило про их
    // происхождение ничего не знает и своего исхода для «не число» не имеет.
    if (!Number.isFinite(timeSec) || !Number.isFinite(value)) return 'blocked'
    const voice = voiceById(voiceId)
    if (voice === undefined) return 'blocked'
    const plan = planFreeHandPoint(voice.points, timeSec)
    if (plan.kind === 'refuse') return plan.reason
    // ОТ ЧЕГО считается значение: точка КРИВОЙ в этот момент. За концами набора кривая плоская, то
    // есть это копия крайней точки — ровно «значения — копия последней точки» из NP-D15, и второй
    // формулировки того же здесь нет. У пустого голоса кривой нет вовсе, и четвёрку дают умолчания.
    const base = curvePointAt(voice.points, plan.timeSec) ?? emptyVoicePoint(plan.timeSec)
    const patch = valuePatchForMode(base, mode, value, voice.mono)
    const perfStart = perfNow()
    let idx = -1
    // PS7.2: активную ДО вставки точку модель снимает сама на beginEdit (selectionProbe), поэтому
    // выделение переставляется уже ПОСЛЕ коммита — как в insertPointAt и addPointAfter.
    const ok = applyEditTransaction((live) => {
      idx = plan.kind === 'insert'
        ? live.insertPoint(voiceId, plan.timeSec, patch)
        : live.appendPoint(voiceId, plan.timeSec, {
          baseFreq: base.baseFreq,
          beatFreqHalf: base.beatFreqHalf,
          volL: base.volL,
          volR: base.volR,
          ...patch,
        })
    }, 'point-insert')
    if (!ok) return 'blocked'
    selection.value = { laneId, voiceId, pointIndex: idx }
    reindexMultiSelectionAfterInsert(voiceId, idx)
    perfLog('addFreeHandPoint', perfStart, scheduleSize(m.schedule))
    return 'added'
  }
  /** NP6.2: первая точка ПУСТОГО голоса — значения из Настроек (NP-D16), время от правила (там 0:
   *  формат хранит длительности, и первая точка стоит в нуле по построению). Стор спрашивается в
   *  момент жеста и только когда он вправду нужен — см. шапку `newPointDefaults`. */
  function emptyVoicePoint(aTimeSec: number): GTrackPoint {
    const defaults = newPointDefaults()
    return {
      id: '',
      timeSec: aTimeSec,
      baseFreq: defaults.baseFreq,
      beatFreqHalf: defaults.beatFreqHalf,
      volL: defaults.volL,
      volR: defaults.volR,
    }
  }
  /** GT3.6: remove the currently selected point (Delete key). False when blocked (min 2 points). */
  function removeSelectedPoint(): boolean {
    const sel = selection.value
    const m = model.value
    if (sel === null || m === null || !m.isVoiceEditable(sel.voiceId)) return false
    const perfStart = perfNow()
    try {
      // PS7.2: отмена удаления возвращает выделение на удалённую точку — её адрес модель снимает
      // на beginEdit, когда точка ещё существует.
      m.edit(() => m.removePoint(sel.voiceId, sel.pointIndex), 'point-remove')
    } catch {
      return false
    }
    reindexMultiSelectionAfterRemoval(sel.voiceId, sel.pointIndex)
    selection.value = null
    syncSchedule()
    refreshEditState()
    perfLog('removeSelectedPoint', perfStart, scheduleSize(m.schedule))
    return true
  }

  // --- GT9.3 (owner req. 42, GT-D21): confirmed auto-fixes for lint diagnostics (undoable) ---
  // GT10.26: the algorithms live in gtrack-lint.ts as PURE functions (bun-tested on real presets);
  // this layer only syncs the Vue mirror + edit state after a successful apply.
  function fixEndClick(voiceId: number): boolean {
    const m = model.value
    if (m === null) return false
    if (!applyEndClickFix(m, voiceId)) return false
    syncSchedule()
    refreshEditState()
    return true
  }
  function fixLoopClick(voiceId: number): boolean {
    const m = model.value
    if (m === null) return false
    if (!applyLoopClickFix(m, voiceId)) return false
    syncSchedule()
    refreshEditState()
    return true
  }

  // LP2.2 (LP-D7, бывший BK4): схлопывание кластера нулевых сегментов. Отличается от соседей
  // вторым аргументом: правило zero-run срабатывает у голоса НЕСКОЛЬКО раз, поэтому чинится не
  // «голос», а конкретный кластер — тот, на который показывает диагностика.
  function fixLoopClickReverse(voiceId: number): boolean {
    const m = model.value
    if (m === null) return false
    if (!applyLoopClickFixReverse(m, voiceId)) return false
    syncSchedule()
    refreshEditState()
    return true
  }

  function fixZeroRun(voiceId: number, pointIndex: number): boolean {
    const m = model.value
    if (m === null) return false
    if (!applyZeroRunFix(m, voiceId, pointIndex)) return false
    syncSchedule()
    refreshEditState()
    return true
  }

  /**
   * PS7.3: возвращает true, когда выделение определил ЖУРНАЛ (шаг нёс пометку). Значение не
   * декоративное: поверх отмены живёт эвристика GT10.36 в инспекторе точки, и она обязана уступить
   * записанному факту, а не спорить с ним. Ровно из-за этой надстройки починка PS7.1/PS7.2 не
   * доехала до владельца: его Ctrl+Z идёт через undoWithFocus, и тот переставлял выделение ПОСЛЕ.
   */
  function undoEdit(): boolean {
    settleLiveEdit() // PCV-D18: Ctrl+Z right after typing takes the typed edit back
    const m = model.value
    if (m === null || m.inTransaction) return false // never undo mid-drag (the model would throw)
    // PS7.1: шаг, который сейчас откатывается, — тот, что стоит ПЕРЕД курсором.
    const undoneStep = m.historySteps[m.historyCursor - 1]
    if (!m.undo()) return false
    syncSchedule()
    refreshEditState()
    // NP1.4 (NP-D6): дорожки — секция проекта, а не журнал, поэтому их след шага переигрывает слой
    // дорожек, и делает это ПОСЛЕ восстановления состояния (см. applyLifecycleStep).
    applyLifecycleStep(undoneStep, 'undo')
    // PS7.2: решение принимает чистое правило, по УЖЕ восстановленному состоянию. undefined —
    // шаг о выделении ничего не знает (записан до PS7.2 либо пришёл из реплея): не трогаем.
    const restored = resolveStepSelection(undoneStep, m.schedule.voices, lanes.value)
    if (restored === undefined) return false
    selection.value = restored
    return true
  }
  function redoEdit(): void {
    settleLiveEdit()
    const m = model.value
    if (m === null || m.inTransaction) return
    // NP1.4: шаг, который сейчас применится ВПЕРЁД, стоит НА курсоре (у отмены — перед ним).
    const redoneStep = m.historySteps[m.historyCursor]
    if (m.redo()) {
      syncSchedule()
      refreshEditState()
      applyLifecycleStep(redoneStep, 'redo')
    }
  }

  /** UG3.2 (req 7/8): clear the history (whole / older-than / undone tail). State is untouched;
   *  the journal re-persists so the disk copy shrinks too. */
  function clearUndoHistory(mode: 'all' | 'before' | 'redo-tail', cursorPos = 0): void {
    settleLiveEdit()
    const m = model.value
    if (m === null || m.inTransaction) return
    m.clearHistory(mode, cursorPos)
    // VL4.2: keep the position map aligned with the trimmed window. 'all' also clears the
    // SERVER log (req 7 «целиком») — the next edit re-roots it with a baseline snapshot;
    // 'before' re-bases position 0, 'redo-tail' shrinks inside the sync prefix-truncation.
    if (mode === 'all') {
      const key = filePath.value
      undoLogPositions = [null]
      undoLogMainTip = null
      undoLogLastSentHead = null
      undoLogDeltasSinceSnapshot = 0
      deepUndoRows.value = []
      deepUndoHasMore.value = false
      deepUndoLoaded.value = false
      deepUndoHasEarlier.value = false // JF7.1: nothing is left below the window either
      deepUndoNextFrom = null
      undoTags.value = {}
      undoBranches.value = []
      undoBranchesLoaded.value = false
      undoBranchRowsByTip.value = new Map()
      if (key !== null) {
        discardPendingUndoLogFor(key)
        void clearProjectUndoLogFor(key)
      }
    } else if (mode === 'before') {
      undoLogPositions = [undoLogPositions[Math.min(cursorPos, undoLogPositions.length - 1)] ?? null]
    }
    refreshEditState()
  }

  /** UG3.1 (req 3/8): jump the history to cursor position `target` (0 = the initial state,
   *  steps.length = everything applied) — a run of undo()/redo() applied as ONE visual update.
   *  The two-step confirmation (select, then «Применить») lives in the panel; this is the apply. */
  function rollbackToCursor(target: number): boolean {
    settleLiveEdit()
    const m = model.value
    // F-0003: the owner reported «the first rollback did not move the graph, the second did». Both
    // ways out of here are SILENT — an open transaction refuses outright, and a cursor that cannot
    // walk returns moved=false — so the trail has to record which one happened.
    if (m === null || m.inTransaction) {
      journalDiag('rollback REFUSED', { target, reason: m === null ? 'no model' : 'in transaction' })
      return false
    }
    const clamped = Math.max(0, Math.min(Math.floor(target), m.historySteps.length))
    const cursorBefore = m.historyCursor
    // PS7.2: откат журнала — та же отмена, только на несколько шагов. Возвращает пользователя
    // САМЫЙ СТАРЫЙ из откатываемых шагов, поэтому пометку берём с него; вперёд (повтор) правило
    // не работает — там жест ещё не совершён.
    const undoneStep = clamped < cursorBefore ? m.historySteps[clamped] : undefined
    let moved = false
    // NP1.4 (NP-D6): откат берёт несколько шагов за раз, и след В ДОРОЖКАХ есть у каждого — поэтому
    // шаг снимается перед КАЖДЫМ движением курсора, а не один раз на весь откат. Применяются они
    // ниже, ПОСЛЕ syncSchedule: воссоздание дорожки поднимается через mapStoredLane, а тот отбросит
    // id голоса, которого в отражении расписания ещё нет. Условия циклов те же, что были: движение
    // прекращается на первом же отказе модели.
    const walked: LifecycleMove[] = [] // QF2: та же пара, что и путь открытия от пометки секции
    while (m.historyCursor > clamped) {
      const step = m.historySteps[m.historyCursor - 1]
      if (!m.undo()) break
      moved = true
      walked.push({ step, side: 'undo' })
    }
    while (m.historyCursor < clamped) {
      const step = m.historySteps[m.historyCursor]
      if (!m.redo()) break
      moved = true
      walked.push({ step, side: 'redo' })
    }
    journalDiag('rollback', {
      target,
      clamped,
      cursorBefore,
      cursorAfter: m.historyCursor,
      steps: m.historySteps.length,
      moved,
    })
    if (moved) {
      syncSchedule()
      refreshEditState()
      for (const done of walked) applyLifecycleStep(done.step, done.side)
      const restored = resolveStepSelection(undoneStep, m.schedule.voices, lanes.value)
      if (restored !== undefined) selection.value = restored
    }
    journalTripwire(m.schedule, `rollbackToCursor(${clamped})`)
    return moved
  }

  // PW5.6: persist unsaved gtrack curve edits back to the .gnaural (extracted from TracksPanel so the
  // AudioPage voice-patch guard can reuse it). Throws on a server error; on success reloads the
  // schedule (rebuilds the model at the saved baseline). useAudioStore is read at CALL time so the
  // pure composable stays creatable without an active Pinia (the unit tests do exactly that).
  const saving = ref(false)
  async function saveEdits(): Promise<'saved' | 'unchanged' | 'nochange' | 'skip' | 'deferred' | 'conflict'> {
    settleLiveEdit() // PCV-D18: the file never gets the middle of a typed edit (the auto-write waits for it)
    const m = model.value
    const fp = filePath.value
    // 2026-08-13: у КАЖДОГО выхода без записи теперь своя строка следа. Дважды подряд разбор упирался
    // в одно и то же место: «auto-write fires» есть, «file written» нет, и почему — не сказать. Ветвей
    // четыре, и они означают разное (нечего писать / переключили файл / файл тронули снаружи), а
    // молчали одинаково. Строка стоит ноль, пока след включён, и отвечает на вопрос сразу.
    if (m === null || fp === null || saving.value) {
      journalDiag('file NOT written: нечем или занято', { hasModel: m !== null, hasPath: fp !== null, saving: saving.value })
      return 'skip'
    }
    if (!dirty.value) {
      journalDiag('file NOT written: модель не считает себя грязной', { cursor: m.historyCursor, steps: m.historySteps.length })
      endWriteRetrySeries('nothing to write')
      return 'nochange'
    }
    saving.value = true
    // QF1: легла ли запись. Отказ ПОСЛЕ этого (перезагрузка post-save) — не отказ записи, его не повторяем.
    let landed = false
    try {
      // QF1: об отказе записи говорит плашка серии повторов — тост IW2.4 здесь был бы вторым сообщением.
      const doc = await audioApi.fetchEditorDocument(fp, undefined, WRITE_REQUEST_OPTIONS)
      // JF1.1: the auto-write fires 250 ms after the last edit, so the file can be SWITCHED while
      // the fetch is in flight — patching the new model into the old document would cross files.
      if (model.value !== m || filePath.value !== fp) {
        journalDiag('file NOT written: файл переключили, пока летел запрос', { was: fp, now: String(filePath.value) })
        return 'skip'
      }
      establishKnownDocument(fp, doc.content) // VBR-D3: это и есть диск в эту минуту (в том числе при конфликте ниже)
      // JF1.2 (JF-D9): the mtime moved outside our own writes — the file was changed externally.
      // Overwriting it silently is the one forbidden outcome; hold the write, raise the dialog.
      if (lastKnownFileMtime !== null && doc.modifiedAtMs !== lastKnownFileMtime) {
        // NP7.13: …или его сдвинула НАША прошлая запись, чей ответ потерян. Своя она ровно тогда, когда
        // на диске лежит байт в байт то, что мы отправили; всё остальное — по-прежнему внешняя правка.
        const unanswered = ownWrite
        if (unanswered !== null && unanswered.path === fp && doc.content === unanswered.content) {
          journalDiag('own write FOUND on disk — its answer was lost; baseline moved', {
            was: lastKnownFileMtime,
            now: doc.modifiedAtMs,
            atStep: String(unanswered.stepId),
          })
          ownWrite = null
        } else {
          journalDiag('file NOT written: mtime разошёлся — поднят диалог конфликта', {
            expected: lastKnownFileMtime,
            actual: doc.modifiedAtMs,
            cursor: m.historyCursor,
          })
          ownWrite = null
          parkedReload = null // «перечитать» диалога берёт свежий файл сам
          fileConflict.value = { path: fp, pendingData: null }
          // QF1: настоящая внешняя правка — по-прежнему конфликт, и повтор здесь не решает ничего:
          // дальше решает владелец в диалоге, а «повторяю…» на плашке было бы неправдой.
          endWriteRetrySeries('conflict')
          return 'conflict'
        }
      }
      // NP7.13: документ, на котором строится эта запись, И ЕСТЬ известное состояние файла. До этой
      // строки база бралась только из ответа, и первая запись после открытия с потерянным ответом
      // оставляла её пустой: следующая запись затирала чужую правку, не сверяясь ни с чем.
      lastKnownFileMtime = doc.modifiedAtMs
      // LWW-D1 (F-0136, владелец 2026-12-06: «Файл никогда не получает недонабранное значение»): за время
      // ожидания документа открылся жест — живая правка поля, групповая правка, тяга. settleLiveEdit выше
      // закрыл лишь правку, начатую ДО записи; эту запись не закрывает (LWW-D2: недонабранное стало бы
      // шагом журнала) и в файл не несёт — ни набираемое, ни состояние «до правки». Запись откладывается
      // до конца жеста: конец правки делает модель грязной и заводит автозапись (refreshEditState).
      // Стоит ПОСЛЕ сдвига базы mtime: документ прочитан и есть диск в эту минуту (в том числе когда
      // выше нашлась своя запись с потерянным ответом — иначе следующая запись сочла бы её чужой).
      if (gestureOpen(m)) {
        journalDiag('file NOT written: открылась правка, пока ждали документ — запись отложена до её конца', {
          inTxn: m.inTransaction,
          liveKey: String(m.liveEditKey),
          dragging,
        })
        return 'deferred'
      }
      const patched = patchGnauralXml(doc.content, m.schedule, {
        preserveVoiceIds: findPreparseVoiceIds(doc.content),
        // VBR-D4 (F-0137): голос, вернувшийся отменой удаления, идёт в файл прежним блоком.
        restoredVoiceBlocks: m.restoredVoiceBlocks,
      })
      // JF7.4: the state the FILE will hold, named by the history step that produced it. Captured
      // here, before the request goes out — an edit made while it is in flight moves the model past
      // this id, and the reload must then keep the model instead of rebuilding on a stale document.
      const patchedAtStepId = m.historySteps[m.historySteps.length - 1]?.id ?? null
      const patchedAtCursor = m.historyCursor // F-0004: вторая половина теста «модель не двигалась»
      const patchedAtSignature = m.currentSignature // LER-D1 (F-0134): и третья — содержимое
      const written: OwnWrite = { path: fp, content: patched, stepId: patchedAtStepId, cursor: patchedAtCursor, signature: patchedAtSignature, inFlight: true }
      ownWrite = written
      let res: { readonly changed: boolean; readonly modifiedAtMs: number }
      try {
        res = await audioApi.saveEditorDocument({ path: fp, content: patched, expectedModifiedAtMs: doc.modifiedAtMs }, undefined, WRITE_REQUEST_OPTIONS)
      } catch (error) {
        // NP7.13: ответа нет — но запись могла ЛЕЧЬ (обрыв после rename, повтор POST получил 409 от
        // своего же первого экземпляра). Правду знает только диск.
        const onDisk = await ownWriteOnDisk(written)
        journalDiag('file write: ответа нет — сверка с диском', {
          error: error instanceof Error ? error.message : String(error),
          onDisk: onDisk === null ? 'unknown' : onDisk === false ? 'other content' : 'OUR content',
          atStep: String(patchedAtStepId),
        })
        if (onDisk === null) {
          // Диск не ответил тоже: судьбу выяснит следующий контакт — перезагрузка (её припаркуют и
          // сверят) или запись (её проверка mtime узнает своё содержимое).
          written.inFlight = false
          refreshKnownDocument(fp) // VBR-D3: что на диске — неизвестно
          throw error
        }
        if (onDisk === false) {
          // Не легла (или её уже перезаписали): запись больше не «своя». Припаркованная перезагрузка
          // идёт штатными сторожами — если там чужая правка, её поймает HELD. База mtime осталась на
          // документе, с которого запись строилась, — следующая запись сверится с ним.
          if (ownWrite === written) ownWrite = null
          refreshKnownDocument(fp) // VBR-D3: на диске не наше — перечитать
          if (parkedReload !== null) {
            parkedReload = null
            await useAudioStore().loadGnauralSchedule(fp, true, 'after-unanswered-write')
          }
          throw error
        }
        res = { changed: true, modifiedAtMs: onDisk }
      }
      journalDiag('file written', { changed: res.changed, atStep: String(patchedAtStepId), mtime: res.modifiedAtMs, wasMtime: doc.modifiedAtMs })
      lastKnownFileMtime = res.modifiedAtMs // our own write moves the baseline (JF1.2)
      if (filePath.value === fp) establishKnownDocument(fp, patched) // VBR-D3: на диске теперь ровно это
      // QF1: база mtime выше сдвинута ровно так же, как у первой попытки, — повтор идёт ЭТИМ ЖЕ путём.
      landed = true
      endWriteRetrySeries('written')
      // NP7.13: перезагрузка пришла РАНЬШЕ ответа и ждёт. Вероятнее всего, это наша запись; но поверх
      // неё могла лечь чужая, и старый порядок (уведомление до ответа) такую ловил диалогом HELD —
      // ослаблять это нельзя. Поэтому флаги post-save взводятся, только если диск всё ещё держит НАШЕ.
      if (parkedReload !== null) {
        const onDisk = await ownWriteOnDisk(written)
        parkedReload = null
        if (onDisk === false) {
          journalDiag('file written, но поверх легла ЧУЖАЯ запись — перезагрузка пойдёт как внешняя', { atStep: String(patchedAtStepId) })
          if (ownWrite === written) ownWrite = null
          refreshKnownDocument(fp) // VBR-D3: поверх нашей легла чужая — перечитать
          if (model.value === m && filePath.value === fp) await useAudioStore().loadGnauralSchedule(fp, true, 'after-own-write-overwritten')
          return res.changed ? 'saved' : 'unchanged'
        }
        if (onDisk !== null) lastKnownFileMtime = onDisk
      }
      if (ownWrite === written) ownWrite = null
      // shadow-model SM2.1: тень пишется СРАЗУ ПОСЛЕ файла и до перезагрузки. Порядок здесь —
      // содержание, а не стиль: сервер штампует тень хешем файла В МОМЕНТ ЗАПИСИ, поэтому запись
      // раньше сохранения дала бы хеш прошлого содержимого, а тень на следующем открытии сошла бы
      // за устаревшую. Ошибка записи тени не срывает сохранение: без тени всё работает как раньше,
      // просто идентификаторы перечеканятся (SM-D1).
      void writeProjectShadowFor(fp, m.toScheduleWithIds())
      if (model.value !== m || filePath.value !== fp) return 'skip' // switched mid-save: the new file loads itself
      const audio = useAudioStore()
      // UG2.1: the reload below is our own save round-trip — arm buildModel to carry the undo
      // history over (post-save rebase) instead of dropping it.
      postSaveReloadPath = fp
      postSaveStepId = patchedAtStepId // JF7.4
      postSaveCursor = patchedAtCursor // F-0004 (USR-D1)
      postSaveSignature = patchedAtSignature // LER-D1 (F-0134)
      await audio.loadGnauralSchedule(fp, true, 'post-save')
      return res.changed ? 'saved' : 'unchanged'
    } catch (error) {
      // QF1 (F-0070, QF-D1): отказ записи заводит повтор ЗДЕСЬ, а не у автозаписи: ручной флаш,
      // охранник смены голоса и выход идут сюда же, и правка, не легшая из-за них, тоже обязана
      // догнать файл сама. Повтор пишет то, что будет в модели к ТОМУ моменту, — saveEdits всегда
      // строит запись из текущей модели. Сменили файл или модель за время запроса — повторять нечего.
      // Поднятый по ходу конфликт (409 + припаркованная внешняя перезагрузка → HELD) серию не заводит:
      // дальше решает диалог (замечание критика 2).
      if (!landed && model.value === m && filePath.value === fp && fileConflict.value === null) noteWriteFailure(fp, error)
      throw error
    } finally {
      saving.value = false
    }
  }

  /**
   * NP7.13: лежит ли на диске ровно то, что унесла запись `aWrite`. Число — mtime файла (да, наша),
   * `false` — там другое содержимое (не легла или уже перезаписана), `null` — диск не ответил.
   * Сверка побайтная: запись помнит отправленный текст, и «похоже» здесь не бывает.
   */
  async function ownWriteOnDisk(aWrite: OwnWrite): Promise<number | false | null> {
    try {
      const doc = await audioApi.fetchEditorDocument(aWrite.path, undefined, WRITE_REQUEST_OPTIONS)
      return doc.content === aWrite.content ? doc.modifiedAtMs : false
    } catch {
      return null
    }
  }

  /**
   * NP7.13: перезагрузка припаркована, а записи, которая её держит, уже никто не выясняет — ответ
   * потерян, и в тот раз не ответил и диск. Сверяемся сейчас: наша — база mtime сдвигается, флаги
   * post-save взводятся за неё, и припаркованное идёт в buildModel как перезагрузка своей записи;
   * чужая — идёт штатными сторожами (HELD поймает внешнюю правку). Под `saving`: автозапись тем
   * временем ждёт, иначе две сверки одного файла разошлись бы в выводах.
   */
  async function settleUnansweredWrite(): Promise<void> {
    const write = ownWrite
    if (write === null || write.inFlight || saving.value) return
    saving.value = true
    try {
      const onDisk = await ownWriteOnDisk(write)
      journalDiag('parked reload: сверка своей записи с диском', {
        onDisk: onDisk === null ? 'unknown' : onDisk === false ? 'other content' : 'OUR content',
        atStep: String(write.stepId),
      })
      if (ownWrite !== write || onDisk === null) return // перечитали/сменили файл — или диск молчит снова
      ownWrite = null
      if (onDisk !== false) lastKnownFileMtime = onDisk
      const data = parkedReload
      parkedReload = null
      // Припаркованное — последнее, что приносил стор: каждая новая перезагрузка паркуется поверх.
      // Иначе (файл сменили) оно устарело, и флаги взводить не за что.
      if (data === null || data !== schedule.value) return
      if (onDisk !== false) {
        postSaveReloadPath = write.path
        postSaveStepId = write.stepId
        postSaveCursor = write.cursor
        postSaveSignature = write.signature
      }
      buildModel(data)
    } finally {
      saving.value = false
    }
  }

  // JF1.1: best-effort flush on unload — the async four-stage chain usually dies with the window,
  // and that is safe by design, with the safety split by provenance (F-0006/SHR-D1): the journal
  // commit (a fast POST with its own pagehide flush) survives, and the next open REPLAYS the
  // un-written tail to head when the shadow proves the file is our own last write — the healing
  // auto-write then rewrites the file. A file touched outside stays the truth instead (JF7.10).
  // So no keepalive contortions for a possibly multi-hundred-KB document body.
  // ET2.2: the listener belongs to THIS layer — one per tab — and leaves with it.
  if (typeof window !== 'undefined') {
    const onPageHide = (): void => {
      if (dirty.value && !saving.value) void saveEdits()
    }
    window.addEventListener('pagehide', onPageHide)
    if (getCurrentScope() !== undefined) onScopeDispose(() => window.removeEventListener('pagehide', onPageHide))
  }

  return {
    // ET2.4 (ET-D2): путь файла этого слоя (его вкладки) — по нему цели панелей (stores/tab-bound-target.ts)
    // знают, чьей модели принадлежат; у фасада активной вкладки это путь АКТИВНОГО слоя.
    filePath: filePath as Readonly<Ref<string | null>>,
    saving,
    saveEdits,
    fileConflict,
    resolveFileConflict,
    // QF1 (F-0070): плашка «файл занят — повторяю…» читает это состояние (TracksPanel).
    writeRetryNotice: writeRetryNotice as Readonly<typeof writeRetryNotice>,
    writeRetryAbandoned: writeRetryAbandoned as Readonly<typeof writeRetryAbandoned>,
    selection,
    selectionForLane,
    selectPoint,
    clearSelection,
    beginPointDrag,
    dragPoint,
    nudgeTargets,
    nudgeSelection,
    liveEditKey,
    dragPointBeat,
    dragPointBalance,
    endPointDrag,
    cancelPointDrag,
    isPointDragOpen,
    undoEdit,
    redoEdit,
    dirty,
    canUndo,
    canRedo,
    undoSteps,
    undoCursor,
    rollbackToCursor,
    journalReplayRefused,
    // ET2.2: репортёр отказа дельты этого слоя — для дельт, применяемых вне его моделей (вид истории трека).
    reportDeltaIdMismatch,
    clearUndoHistory,
    resetToInitialAndClearHistory,
    forgetServerJournalState,
    forgetJournalAfterProjectDelete,
    flushPendingWritesBeforeExit,
    flushPendingWritesBeforeOperation,
    persistedUndoStepIds,
    deepUndoRows,
    deepUndoHasMore,
    deepUndoLoaded,
    deepUndoHasEarlier,
    deepUndoLoading,
    loadDeepUndoHistory,
    checkoutUndoCommit,
    undoTags,
    setUndoTag,
    deleteUndoTag,
    undoLogCidAt,
    undoBranches,
    undoBranchesLoaded,
    undoBranchesLoading,
    undoBranchRowsByTip,
    loadUndoBranches,
    loadUndoBranchSteps,
    deleteUndoBranch,
    planUndoBranchMergeFor,
    applyUndoBranchMergeFor,
    pointDragMode,
    setPointDragMode,
    baseScaleMode,
    setBaseScaleMode,
    deletePointAt,
    multiSelection,
    isMultiSelected,
    toggleMultiSelect,
    rangeMultiSelect,
    clearMultiSelection,
    multiSelectionPoints,
    setPointValues,
    setPointTime,
    setMultiplePointValues,
    removeMultiSelection,
    getVoice,
    getPoint,
    preparseVoiceIds,
    isVoicePreparse,
    fixPreparseVoice,
    fixEndClick,
    fixLoopClick,
    fixLoopClickReverse,
    fixZeroRun,
    allDiagnostics,
    ignoredDiagnostics,
    lintIgnores,
    ignoreDiagnostic,
    unignoreDiagnostic,
    applyPointEdit,
    applyFieldEdit,
    refuseFieldEdit,
    settleLiveEdit,
    insertPointAt,
    addPointAfter,
    addFreeHandPoint,
    removeSelectedPoint,
    isVoiceVisible,
    voiceMode,
    setVoiceVisible,
    setVoiceMode,
    isVoiceInMix,
    setVoiceInMix,
    mixVoiceIds,
    hasMixVoices,
    mergeAllIntoOneLane,
    spreadPerVoiceLanes,
    showAllModesPerVoice,
    allModesOneLanePerVoice,
    setAllLanesMode,
    setAllLanesHidden,
    allLanesHidden,
    model,
    applyEditTransaction,
    // new-project NP1.4 (NP-D6): жизненный цикл голоса. Кнопки и меню к ним подключает NP5.2 —
    // здесь только общий API, конфигурация дорожки приходит параметром (NP-D9).
    addVoice,
    removeVoice,
    duplicateVoice,
    // The schedule as a reactive ref. Reading model.schedule instead is NOT reactive (the model
    // mutates in place), so anything watching it would freeze at whatever the document said when it
    // was built. JF4.1: `voices` used to overlay a captured track's staged copy on top of this, which
    // is why the two were separate; they now describe the same thing from the same source.
    liveSchedule: scheduleRef as Readonly<typeof scheduleRef>,
    // JF6.2 (JF-D16) + JF6.4: the document's own properties and the one way to change them — a
    // normal edit, so they land in the journal as a step and write-through carries them to the file.
    cyclic,
    setCyclic,
    scheduleMeta,
    setScheduleMeta,
    lanes,
    voices,
    durationSec,
    loopCount,
    fullDurationSec,
    diagnostics,
    laneHeight,
    setLaneHeight,
    visibleLanes,
    hiddenLanes,
    // AH2.1/AH2.4 (AH-D3/AH-D14): keyboard focus over the visible stack.
    focusedStop,
    focusedLaneId,
    focusedLane,
    setFocusedStop,
    setFocusedLane,
    // new-project NP-D12: текущий голос — производная фокуса и выбора, а не отдельное состояние.
    currentVoiceId,
    visibleLaneStops,
    // graph-dragbars GD2.1: the block order is built from lane IDS, not from resolveLane's output —
    // keeping the keyboard traversal off the schedule dependency, exactly as the note above asks.
    visibleLaneIds,
    reorderLanes,
    addLane,
    addLaneForVoice,
    removeLane,
    restoreLane,
    setLaneMode,
    toggleLaneMode,
    setLaneSolo,
    setLaneSoloInline,
    setLaneBeatBand,
    setLaneBalanceBand,
    setLaneClipBand,
    setLaneClipStrip,
    setLaneAudioView,
    toggleLaneFolded,
    setAllLanesFolded,
    setLaneSoloGraphHidden,
    setLaneCurvesHidden,
    setLaneGraphHeight,
    setVoiceGraphsHeight,
    setAllLanesGraphsHeight,
    setLaneSoloWaveStyle,
    setLaneSoloWaveScale,
    setLaneColor,
    laneSpectrum,
    getLaneSpectrum,
    ensureLaneSpectrum,
    setLaneSpectrum,
    clearLaneSpectrum,
    // SA2.1: auto Y-range plumbing — the narrow manual slot + the lane toggle.
    laneSpectrumRange,
    getLaneSpectrumRange,
    setLaneSpectrumRangeField,
    clearLaneSpectrumRange,
    setLaneSpectrumAutoRange,
    // SA3.1: the auto-window seed slot.
    laneSpectrumWindow,
    getLaneSpectrumWindow,
    setLaneSpectrumWindow,
    toggleLaneVoice,
    setLaneHidden,
    swapLanes,
    isTonal,
  }
}

// ── editor-tabs ET2.2 (ET-D9): СЛОЙ ДОРОЖЕК НА ВКЛАДКУ, ФАСАД АКТИВНОЙ, PROVIDE/INJECT ─────────────────
//
// До ET2.2 здесь был ОДИН слой на приложение (PW5.6, PW-D10): привязан к показанному файлу и при смене
// файла перестраивал модель на месте. Теперь у каждой вкладки свой слой — `useGtrackLanes` над её путём
// и её расписанием, в своей отсоединённой области (`effectScope(true)`): его наблюдатели обязаны пережить
// любой компонент, а уходят — вместе с вкладкой (`scope.stop()`: таймеры записи, слушатель `pagehide`,
// серия повторов — см. `onScopeDispose` в слое).
//
// КТО КАКОЙ СЛОЙ БЕРЁТ.
//   * Поддерево панели дорожек (`TracksPanel` и то, что внутри неё) — через `injectGtrackLanes()`: слой
//     даёт ей тот, кто её монтирует (`provideGtrackLanes`). Панель по вкладке — шаг ET2.5; до него
//     страница даёт фасад.
//   * Всё, что смонтировано один раз на странице (диалоги, источники снимков отсоединённых окон, другие
//     синглтоны), — через фасад `useSharedGtrackLanes()`. Фасад — НЕ экземпляр: каждый его член
//     пересылает обращение слою АКТИВНОЙ вкладки в момент обращения. Ref-члены — `customRef`, читающий
//     `active.value[key].value` (зависимость и от смены вкладки, и от самого значения, без своего кэша —
//     `triggerRef` внутреннего значения доходит до читателя как раньше); функции — пересылка вызова.
//     Поэтому `watch(gtracks.model, …)` и `computed(() => gtracks.lanes.value)` идут за активной
//     вкладкой. Дефект — запомнить ВНУТРЕННЕЕ значение, а не фасад (`const m = gtracks.model.value` на
//     всю жизнь компонента): такой потребитель останется на старой вкладке (риск плана, замок ET-D11).
//
// СКОЛЬКО СЛОЁВ ЖИВЁТ. Слой есть только у АКТИВНОЙ вкладки: уходящая вкладка (в фазе 2 её заменяет
// открытие другого файла, ET-D10) отдаёт свой слой, возврат строит его заново — журнал принимается с
// сервера, как сегодня при смене файла. Это и есть режим «Выгружать» (ET-D4), единственный до ET4.1;
// «Модель и картинка» оставит слои фоновым вкладкам. Без вкладок фасад смотрит на «пустой» слой без файла
// (как прежний синглтон до первого выбора) — он живёт всё время.
//
// Сверка идёт по наблюдателю `audio.activeTab` с обычным сбросом (`pre`): действие стора успевает
// закончиться, и промежуточные вкладки посреди одного выбора слоёв не плодят и не губят. До сброса фасад
// смотрит на прежний слой — согласованный (его модель и его путь), в отличие от прежнего синглтона, у
// которого в этот такт путь был уже новый, а модель старая.
//
// Пиния. Реестр берёт стор аудио пинии, активной при ПЕРВОМ вызове, — как прежний синглтон (np713).

export type GtrackLanes = ReturnType<typeof useGtrackLanes>

interface GtrackLanesTabEntry {
  readonly path: ShallowRef<string>
  readonly fileKind: ShallowRef<AudioFileKind>
  readonly scope: EffectScope
  readonly lanes: GtrackLanes
}

/**
 * ET4.1 (ET-D4): слой вкладки, у которой есть смонтированная панель. В «Выгружать» — одна активная; в
 * «Модель и картинка» — активная и фоновые, которые уже открывались (восстановленные, но не открытые
 * вкладки слоя не имеют — ET-D6). Активная идёт ПЕРВОЙ: её панель стоит первой в разметке страницы, и
 * запросы «первый такой элемент на странице» (старые сценарии, ET-D11) попадают в неё, а не в скрытую.
 */
export interface MountedTabLayer {
  /** Ключ вкладки — `projectPathKey` пути (тот же, что ключ её панели). */
  readonly key: string
  readonly lanes: GtrackLanes
  readonly active: boolean
}

export interface GtrackLanesRegistry {
  readonly active: Readonly<ShallowRef<GtrackLanes>>
  /** ET4.1: слои вкладок со смонтированной панелью, активная первой (см. `MountedTabLayer`). */
  readonly mounted: Readonly<ShallowRef<readonly MountedTabLayer[]>>
  /**
   * ET4.1: выбросить слой ФОНОВОЙ вкладки файла без дописывания — его содержимое в памяти устарело (файл и
   * вид сброшены снаружи: NP-D44 «Сохранить как» из noname). Следующая активация построит слой заново из
   * хранилищ. Слой активной вкладки не трогается. `true` — слой был и выброшен.
   */
  readonly dropBackground: (aPath: string) => boolean
  readonly facade: GtrackLanes
  readonly forTab: (aPath: string) => GtrackLanes | null
  /** ET2.4: слои всех вкладок, у которых слой есть (без «пустого» слоя без файла). */
  readonly live: () => readonly GtrackLanes[]
  /** ET2.4: дописать незаписанное ВСЕХ вкладок перед выходом — параллельно, в общем сроке выхода. */
  readonly flushAllBeforeExit: () => Promise<void>
}

let gtrackLanesRegistry: GtrackLanesRegistry | null = null

function createGtrackLanesFacade(aActive: Readonly<ShallowRef<GtrackLanes>>): GtrackLanes {
  const members = (): Record<PropertyKey, unknown> => aActive.value as unknown as Record<PropertyKey, unknown>
  const forwarders = new Map<PropertyKey, unknown>()
  return new Proxy({} as GtrackLanes, {
    get(_aTarget, aKey) {
      const known = forwarders.get(aKey)
      if (known !== undefined) return known
      const sample = members()[aKey]
      let forwarder: unknown
      if (isRef(sample)) {
        forwarder = customRef(() => ({
          get: () => (members()[aKey] as Ref<unknown>).value,
          set: (aValue: unknown) => {
            (members()[aKey] as Ref<unknown>).value = aValue
          },
        }))
      } else if (typeof sample === 'function') {
        forwarder = (...aArgs: unknown[]): unknown => (members()[aKey] as (...a: unknown[]) => unknown)(...aArgs)
      } else {
        // Не член слоя (служебные ключи Vue, `then`): отвечать нечем — и запоминать нечего.
        return sample
      }
      forwarders.set(aKey, forwarder)
      return forwarder
    },
    has: (_aTarget, aKey) => aKey in members(),
    ownKeys: () => Reflect.ownKeys(members()),
    getOwnPropertyDescriptor: (_aTarget, aKey) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(members(), aKey)
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
    },
  })
}

/**
 * ET2.2: реестр слоёв вкладок над стором аудио АКТИВНОЙ пинии. Продакшен берёт его только через
 * `useSharedGtrackLanes` (один на приложение, в отсоединённой области). Экспорт — шов для замков, как
 * у `buildTrackHistorySource`: общий реестр один на весь прогон `bun test` и приходит в файл с чужой
 * моделью, поэтому замок строит свой — на своей пинии, в своей области — и останавливает его целиком.
 * Останов области реестра останавливает и слои всех его вкладок.
 */
export function buildGtrackLanesRegistry(): GtrackLanesRegistry {
  const audio = useAudioStore()
  // ET4.2 (ET-D4): сохранённый режим фона подгружается ДО первой сверки — иначе слой первой вкладки
  // строился бы по умолчанию, а потом сверка с настоящим режимом выбрасывала бы фоновые слои.
  useBackgroundTabMode()
  const entries = new Map<string, GtrackLanesTabEntry>()
  // QF1 (F-0070): плашка «правки не записаны — повторяю…» — глобальная (write-retry-notice.ts); говорят
  // с ней слои вкладок.
  const blank = useGtrackLanes(shallowRef(null), shallowRef(null), { publishNotices: true })
  const active = shallowRef<GtrackLanes>(blank)
  const mounted = shallowRef<readonly MountedTabLayer[]>([])

  function openEntry(aTab: EditorTab): GtrackLanesTabEntry {
    const path = shallowRef(aTab.path)
    const fileKind = shallowRef(aTab.fileKind)
    const scope = effectScope(true)
    const lanes = scope.run(() => useGtrackLanes(
      computed(() => (fileKind.value === 'gnaural' ? audio.gnauralScheduleFor(path.value) : null)),
      computed(() => path.value),
      { publishNotices: true },
    ))
    if (lanes === undefined) throw new Error('useSharedGtrackLanes: tab layer initialisation failed')
    return { path, fileKind, scope, lanes }
  }

  function reconcile(): void {
    const tab = audio.activeTab
    let current: GtrackLanesTabEntry | null = null
    if (tab !== null) {
      const key = projectPathKey(tab.path)
      current = entries.get(key) ?? null
      if (current === null) {
        current = openEntry(tab)
        entries.set(key, current)
      } else {
        // Тот же документ другим написанием пути: слой ведёт путь, под которым его знает стор (кэш
        // расписаний и записи — по точному пути).
        current.path.value = tab.path
        current.fileKind.value = tab.fileKind
      }
    }
    active.value = current?.lanes ?? blank
    // ET4.1 (ET-D4): в «Выгружать» слой уходящей вкладки уходит с ней; в «Модель и картинка» (и «Держит
    // всё») слой остаётся, пока вкладка открыта, — уходит с закрытием. Новый уже стоит в фасаде — останов
    // старого не оставляет фасад смотреть в пустоту ни на такт.
    const keepBackground = backgroundKeepsPanel(backgroundTabMode.value)
    const openKeys = new Set(audio.editorTabs.map((aTab) => projectPathKey(aTab.path)))
    for (const [key, entry] of entries) {
      if (entry === current || (keepBackground && openKeys.has(key))) continue
      entries.delete(key)
      entry.scope.stop()
    }
    publishMounted(current)
  }
  function publishMounted(aCurrent: GtrackLanesTabEntry | null): void {
    const layers: MountedTabLayer[] = []
    for (const [key, entry] of entries) {
      const layer = { key, lanes: entry.lanes, active: entry === aCurrent }
      if (layer.active) layers.unshift(layer)
      else layers.push(layer)
    }
    mounted.value = layers
  }
  watch(() => [audio.activeTab, audio.editorTabs, backgroundTabMode.value] as const, reconcile, { immediate: true })
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      for (const entry of entries.values()) entry.scope.stop()
      entries.clear()
    })
  }

  return {
    active,
    mounted,
    dropBackground: (aPath) => {
      const key = projectPathKey(aPath)
      const entry = entries.get(key)
      if (entry === undefined || entry.lanes === active.value) return false
      entries.delete(key)
      entry.scope.stop()
      publishMounted([...entries.values()].find((aEntry) => aEntry.lanes === active.value) ?? null)
      return true
    },
    facade: createGtrackLanesFacade(active),
    forTab: (aPath) => entries.get(projectPathKey(aPath))?.lanes ?? null,
    live: () => [...entries.values()].map((aEntry) => aEntry.lanes),
    flushAllBeforeExit: () => {
      // Вкладок нет — дописывать нечего, кроме общих очередей проекта (секции, журнал): их несёт «пустой» слой.
      const layers = entries.size > 0 ? [...entries.values()].map((aEntry) => aEntry.lanes) : [blank]
      return flushLayersBeforeExit(layers)
    },
  }
}

/**
 * ET2.4: выход дописывает все вкладки. Слои дописывают параллельно (у выхода AppCore общий бюджет
 * ~7 с, последовательное ожидание сложило бы паузы «занят»); каждый — свой файл и свои очереди
 * журнала. Отказ сохраняет прежнюю семантику одного слоя: ждём всех, и если хоть один не дописал
 * (бросил), бросаем первую причину — вызывающий («Выход») пишет предупреждение и всё равно выходит.
 * Экспорт — шов для замков (слои строит реестр; в фазе 2 живой слой один).
 */
export async function flushLayersBeforeExit(aLayers: readonly GtrackLanes[]): Promise<void> {
  const results = await Promise.allSettled(aLayers.map((aLayer) => aLayer.flushPendingWritesBeforeExit()))
  const failed = results.find((aResult): aResult is PromiseRejectedResult => aResult.status === 'rejected')
  if (failed !== undefined) throw failed.reason
}

function gtrackLanesRegistryInstance(): GtrackLanesRegistry {
  if (gtrackLanesRegistry === null) {
    gtrackLanesRegistry = effectScope(true).run(buildGtrackLanesRegistry) ?? null
    if (gtrackLanesRegistry === null) throw new Error('useSharedGtrackLanes: initialisation failed')
  }
  return gtrackLanesRegistry
}

/** ET2.2 (ET-D9): фасад слоя АКТИВНОЙ вкладки — для диалогов, отсоединённых окон и синглтонов страницы. */
export function useSharedGtrackLanes(): GtrackLanes {
  return gtrackLanesRegistryInstance().facade
}

/** ET2.2: сам слой активной вкладки как реактивное значение (меняется вместе с активной вкладкой). */
export function activeGtrackLanes(): Readonly<ShallowRef<GtrackLanes>> {
  return gtrackLanesRegistryInstance().active
}

/** ET4.1: выбросить слой фоновой вкладки файла без дописывания (см. `GtrackLanesRegistry.dropBackground`). */
export function dropBackgroundGtrackLanes(aPath: string): boolean {
  return gtrackLanesRegistryInstance().dropBackground(aPath)
}

/** ET4.1: слои вкладок со смонтированной панелью (активная первой) — их рамки рисует страница. */
export function mountedGtrackLanes(): Readonly<ShallowRef<readonly MountedTabLayer[]>> {
  return gtrackLanesRegistryInstance().mounted
}

/** ET2.4: слои всех вкладок, у которых слой сейчас есть (в фазе 2 — слой единственной вкладки). */
export function liveGtrackLanes(): readonly GtrackLanes[] {
  return gtrackLanesRegistryInstance().live()
}

/** ET2.4: выход дописывает файлы и очереди ВСЕХ вкладок (см. `flushLayersBeforeExit`). */
export function flushAllGtrackLanesBeforeExit(): Promise<void> {
  return gtrackLanesRegistryInstance().flushAllBeforeExit()
}

/** ET2.2: слой открытой вкладки по пути файла; `null` — у вкладки слоя нет (её нет или она выгружена). */
export function gtrackLanesForTab(aPath: string): GtrackLanes | null {
  return gtrackLanesRegistryInstance().forTab(aPath)
}

const GTRACK_LANES_KEY: InjectionKey<GtrackLanes> = Symbol('gtrack-lanes')

/** ET2.2 (ET-D9): дать поддереву (панели дорожек вкладки) её слой. Зовётся в setup монтирующего. */
export function provideGtrackLanes(aLanes: GtrackLanes): void {
  provide(GTRACK_LANES_KEY, aLanes)
}

/**
 * ET2.2 (ET-D9): слой своей вкладки в поддереве панели дорожек. Без поставщика — фасад активной (так
 * панель живёт до ET2.5, где её монтируют по вкладке).
 */
export function injectGtrackLanes(): GtrackLanes {
  return inject(GTRACK_LANES_KEY, null) ?? useSharedGtrackLanes()
}
