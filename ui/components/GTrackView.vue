<template>
  <div class="gtrack-view" :class="{ 'gtrack-view--underlay': inlineUnderlay }" :style="rootStyle">
    <canvas
      ref="canvasEl"
      class="gtrack-view__canvas"
      role="img"
      :aria-label="t('audio.gtrackCanvasLabel')"
      :class="{
        'gtrack-view__canvas--seekable': seekable,
        'gtrack-view__canvas--point': hoverPoint !== null,
        'gtrack-view__canvas--value-edge': hoverEdge !== null,
      }"
      @wheel.prevent="onWheel"
      @click="onClick"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="finishInterruptedDrag"
      @lostpointercapture="finishInterruptedDrag"
      @pointerleave="onPointerLeave"
    />
    <!-- Playhead overlay (2026-07-16): the moving cursor lives on its own canvas so playback (up to
         ~10 Hz) repaints only a thin line, never the body — draw() used to reallocate + repaint the
         whole lane on every tick. pointer-events:none so clicks still reach the body canvas. -->
    <canvas ref="overlayEl" class="gtrack-view__overlay" aria-hidden="true" />
    <!-- GT3.18 (GT-D20): the per-voice accent stripe that used to sit on this edge is GONE —
         graph-dragbars GD3.1 (GD-D5) put a stripe of the same colour in the same place that is also
         the graph's drag handle (GraphDragBar, rendered by TracksPanel over every graph). Two
         stripes down one edge would have been one too many; grouping a voice's lanes by colour is
         unchanged, and the tinted label below still comes from `accentColor`. -->
    <span
      v-if="label"
      class="gtrack-view__label-overlay"
      :style="accentColor ? { color: accentColor } : undefined"
    >{{ label }}</span>
    <!-- GT3.7 (owner req. 10): mark a lane that contains a generated (preparse) voice. -->
    <span v-if="hasPreparse" class="gtrack-view__badge">{{ t('audio.gtrackGenerated') }}</span>
    <!-- pcm-viz PCV-D17: a frequency graph of PCM voices only — nothing is plotted, so say why. -->
    <span v-if="nothingToPlot" class="gtrack-view__no-plot" data-gtrack-no-plot="1">{{ t(mode === 'clips' ? 'audio.gtrackClipNoClips' : 'audio.gtrackClipNoFrequency') }}</span>
    <!-- ME1.1 (ME-D1, owner 2026-09-04: «иконка-глаз в каждом типе графика»): the hide-eye every
         schedule graph now carries, in the same top-right corner as the solo wave/spectrum ones
         (LS-D10, WaveformView.__actions). No gear beside it — a lane's gear lives in the track bar
         (VS1.1). SI-D5 is untouched: that decision emptied the LEFT column.
         The click hides THIS mode's graph by unchecking the mode itself (ME-D2) — one source of
         truth with the mode checkboxes in LaneViewDropdown, no second visibility flag. -->
    <div class="gtrack-view__actions" :class="{ 'gtrack-view__actions--under-axis': showTimeAxisTop }">
      <q-btn
        dense flat round size="xs"
        icon="visibility_off"
        :aria-label="t('audio.gtrackGraphHide')"
        @click.stop="emit('hide', $event)"
      >
        <app-tooltip>{{ t('audio.gtrackGraphHide') }}</app-tooltip>
      </q-btn>
    </div>
    <!-- SI4.1 (SI-D5, owner 2026-09-04: «весь левый бар трека становится чистым от иконок»): the
         left side-actions column is GONE, and with it the `showSideActions` prop and the VS4.3 rule
         that only the first graph of a multi-mode stack drew it. Nothing overlays the plot's top-left
         corner any more. Where its occupants went:
           * drag grip (six dots) → the track bar's colour stripe, now wide and dotted (SI1.1);
           * mute (BK8a) → the track bar, left of the fold toggle (SI2.1);
           * overall-mix `graphic_eq` (owner 2026-07-13) → the track bar, left of the gear (SI3.1);
           * hide-eye → the track bar, next to the gear (LS5.6/LS-D1, 2026-08-14);
           * delete-lane → removed outright (GT10.44, owner 2026-07-29); a lane is only a display
             grouping, the icon read as a harsher second "hide" and its undo toast was the only way
             back. Deleting a lane stays in the lane's settings dialog. -->
    <!-- VS1.1: the lane's settings gear lives OUT of the canvas, in the track's header bar
         (TracksPanel) — the header is visible even when the track is folded. -->
    <!-- GT3.13: hover-a-vertex tooltip (time + parameters). Hidden while actively dragging.
         TT2.3 (owner req. 1/3): the box, its teleport and its placement now belong to AppTooltip —
         this component only says WHERE the pointer is and WHAT to show. That is what moved the
         tooltip from under the cursor (it used to sit +14/+14 down-right of the hotspot, i.e. right
         beneath the arrow glyph) to above it, and it keeps GT3.17's never-clipped behaviour, since
         AppTooltip teleports to <body> and clamps to the viewport too. -->
    <app-tooltip :at="hoverAnchor" class="gtrack-view__tooltip">
      <template v-if="hoverTooltip !== null">
        <div class="gtrack-view__tooltip-name">{{ hoverTooltip.name }}</div>
        <!-- GT3.19: two-column grid — parameter names | values, both left-aligned. -->
        <div class="gtrack-view__tooltip-grid">
          <template v-for="row in hoverTooltip.rows" :key="row.label">
            <span class="gtrack-view__tooltip-label">{{ row.label }}</span>
            <span class="gtrack-view__tooltip-value">{{ row.value }}</span>
          </template>
        </div>
      </template>
    </app-tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import { PERF_LOG_ENABLED, perfLog, perfNow, trackMount, trackUnmount } from '../composables/perf-log'

import { pointBalance, pointBeatFreq, pointVolume, type GTrackPoint, type GTrackVoice } from '../composables/gtrack-model'
import {
  axisWithRange,
  balanceEdgeToBalance,
  gtrackAxis,
  isVolumeAxisMode,
  modeHasNothingToPlot,
  pointValue,
  unitToValue,
  valueToUnit,
  voicePlottedInMode,
  type GTrackBaseScale,
  type GTrackMode,
} from '../composables/gtrack-render'
import { voiceDotColor } from '../composables/gtrack-voice-color'
// new-project NP6.2 (NP-D14): правило режима Free Hand — чистое, без канвы. Отсюда берётся и
// «кривая под курсором без ограничения [first,last]», и выбор цели среди голосов дорожки.
import { curvePointAt, pickFreeHandTarget } from '../composables/free-hand-point'
import { formatTimeSec, timeAxisTicksWithMinor } from '../composables/spectrogram-axes'
// pcm-viz PCV2.1: the capsule geometry is pure (pcm-clip-capsules.ts); summaries come from the
// session store (PCV-D14 — asked lazily, only for PCM voices of a volume graph with «Клипы» on).
import { getClipSummaryStore } from '../composables/clip-summary-store'
import {
  clipShapeOf,
  formatClipSec,
  hatchSegments,
  pcmCapsuleHitAt,
  pcmCapsules,
  pcmCurveRuns,
  pcmHatchHitAt,
  pcmHatchSpans,
  tornEdgePolyline,
} from '../composables/pcm-clip-capsules'
import { pcmClipLaunches, type PcmClipShape } from '../composables/pcm-clip-events'
import { PCM_TYPE_INDEX } from '../composables/voice-types'
// pcm-viz PCV2.3 (PCV-D8): the capsule's fill is the clip's timbre colour on the project-wide scale.
import { formatCentroidHz, pcmTimbreColor, type PcmTimbreScale } from '../composables/pcm-timbre'
import {
  FULL_UNIT,
  fractionToTime,
  fullWindow,
  panUnitWindow,
  panWindow,
  revealSec,
  timeToFraction,
  zoomUnitWindow,
  zoomWindow,
  type SpectrogramSelection,
  type TimeWindow,
  type UnitWindow,
} from '../composables/spectrogram-viewport'

// GT2.1 — a gtrack lane in the Audio stack (GT-D2). It draws one or more voices' schedule curves
// under a display mode (Base / Beat / Volume / Stereo balance, GT-D6) over the SHARED time window
// (provide/inject) so it zooms/pans frame-aligned with the waveform + spectrogram lanes.
// GT3.1 introduced a separate point-EDIT mode for vertex interaction; PM2.1 (owner 2026-07-23) removed
// it — the plain graph is always interactive: hover + click a vertex to inspect it, Ctrl-drag to move
// it, Ctrl/Shift-click to accumulate a multi-selection.

/** A vertex reference within this lane. */
export interface GTrackPointRef {
  readonly voiceId: number
  readonly pointIndex: number
}

/** GT11.4: a beat-band edge reference — a point plus which edge (base+beat/2 or base-beat/2). */
interface BeatEdgeRef {
  readonly voiceId: number
  readonly pointIndex: number
  readonly edge: 'upper' | 'lower'
}

/** VB2.1: a balance-corridor edge reference — a point plus WHICH CHANNEL edge (volR = right, volL =
 *  left), per-channel rather than max/min so a left-heavy point reads differently from a right-heavy
 *  one. Structurally like BeatEdgeRef; shares the hoverEdge state (whose beat edge is 'upper'|'lower'). */
interface BalanceEdgeRef {
  readonly voiceId: number
  readonly pointIndex: number
  readonly edge: 'volR' | 'volL'
}

interface Props {
  voices: readonly GTrackVoice[]
  mode: GTrackMode
  /** Schedule total time — used for the standalone full window + nav bounds. NP7.11: the VIEW's
   *  bounds come from the shared `axisSec` when the host provides one (see viewAxisSec). */
  durationSec: number
  label?: string
  height?: number
  playheadSec?: number | null
  seekable?: boolean
  showTimeAxisTop?: boolean
  showTimeAxisBottom?: boolean
  /** GT3.1: the currently-selected vertex in THIS lane (null = none). */
  selection?: GTrackPointRef | null
  /** GT3.15: Ctrl/Shift-accumulated multi-selection, keyed "voiceId:pointIndex" (shared, spans lanes). */
  multiSelected?: ReadonlySet<string> | null
  /** GT3.18 (GT-D20): per-voice accent colour for single-voice lanes — a left stripe + tinted title
   *  visually group a voice's lanes. null = no accent (multi-voice lane). */
  accentColor?: string | null
  /** GT4.2 (GT-D17): punch a transparent hole in the plot area so a solo audio layer behind this
   *  lane shows through under the curves; also makes the lane root background transparent. */
  inlineUnderlay?: boolean
  /* SI2.1 (SI-D3): `muted` is gone with the mute button it drove — the lane's mute lives in the track
     bar now, where TracksPanel already holds the state (laneMuted). */
  /* SI3.1 (SI-D3): `inMix` is gone with the graph-inclusion button it drove — the lane's mix toggle
     lives in the track bar now, off TracksPanel's own laneInMix. */
  /** owner 2026-07-14: shade the binaural beat band (base ± beat/2) around the base curve, like the
   *  Schedule tab. Only has an effect in 'base' mode. Controlled by a per-lane setting. */
  showBeatBand?: boolean
  /** VB-D1 (owner 2026-07-17): shade the stereo-balance corridor [volL, volR] around the volume mean
   *  line. Only has an effect in 'volume' mode. Controlled by a per-lane setting. */
  showBalanceBand?: boolean
  /** pcm-viz PCV-D5/PCV-D6: draw the PCM clip capsules under the volume curve (and the curve solid
   *  where a clip sounds, dashed where it is silent). The host passes the RESOLVED switch
   *  (resolveLaneClipBand — absent = on for PCM). Only has an effect in 'volume' mode. */
  showClipBand?: boolean
  /** pcm-viz PCV2.3 (PCV-D8): the timbre scale of the WHOLE project (centroid range of all its PCM clips,
   *  pcm-timbre.ts) — the host computes it, the capsule fill takes its colour off it. null = no scale (yet):
   *  the capsules keep the voice colour. Imperative canvas: watched below, it only feeds draw(). */
  clipTimbre?: PcmTimbreScale | null
  /* SI4.1 (SI-D5): `showSideActions` is gone with the column it gated — see the template. */
  /** TS-D4 (owner 2026-07-18): the display scale for the base-frequency axis (global editor setting).
   *  Only affects mode==='base'. Defaults to 'log' (the classic auto axis). */
  baseScaleMode?: GTrackBaseScale
  /** new-project NP6.2 (NP-D14): the host's Free Hand mode is ON. A single UNMODIFIED click then
   *  becomes «add a point here» — it neither opens the point panel nor moves the playhead. The mode
   *  itself is the host's state (TracksPanel, not persisted); this lane only obeys it. */
  freeHand?: boolean
}
const props = withDefaults(defineProps<Props>(), {
  playheadSec: null,
  seekable: false,
  showTimeAxisTop: false,
  showTimeAxisBottom: false,
  selection: null,
  multiSelected: null,
  accentColor: null,
  inlineUnderlay: false,
  showBeatBand: false,
  showBalanceBand: false,
  showClipBand: false,
  clipTimbre: null,
  baseScaleMode: 'log',
  freeHand: false,
})
const emit = defineEmits<{
  (event: 'seek', sec: number): void
  /** ME1.1 (ME-D1/ME-D2): the hide-eye drawn on the graph. The host unchecks THIS mode for the lane,
      so the eye and the mode checkbox move one and the same state. */
  (event: 'hide', mouseEvent: Event): void
  /* SI2.1/SI3.1 (SI-D3): 'toggle-mute' and 'toggle-in-mix' are gone with their buttons — the track
     bar calls onToggleLaneMuted/onToggleLaneInMix directly, so neither click travels through this
     component any more. */
  /* SI1.1 (SI-D4): 'reorder-grip' is gone — the lane's drag handle is the colour stripe in the track
     bar now, and TracksPanel starts the drag there directly. WaveformView/SpectrogramView keep the
     event: their channel grips (SF28.3) were not part of the move. */
  (event: 'select-point', point: GTrackPointRef | null): void
  (event: 'drag-start', point: GTrackPointRef): void
  (event: 'drag-move', payload: { point: GTrackPointRef; timeSec: number; value: number }): void
  /** GT11.4: drag a beat-band edge (base ± beat/2) on the Base graph — sets the point's beatFreqHalf. */
  (event: 'drag-beat-move', payload: { point: GTrackPointRef; beatFreqHalf: number }): void
  /** VB2.1: drag a balance-corridor edge on the Volume graph — sets the point's stereo balance. */
  (event: 'drag-balance-move', payload: { point: GTrackPointRef; balance: number }): void
  (event: 'drag-end'): void
  /** GT3.3: double-click on a vertex — open the point parameters dialog. */
  (event: 'edit-point', point: GTrackPointRef): void
  /** GT3.6: double-click on a curve — add an interpolated point there. */
  (event: 'add-point', payload: { voiceId: number; timeSec: number }): void
  /** new-project NP6.2 (NP-D14): a single click in Free Hand mode. Distinct from 'add-point' on
   *  purpose: that one is the Ctrl gesture, carries no value (the point interpolates) and opens the
   *  point panel afterwards — all three differ here. The VALUE is the mode axis value under the
   *  cursor; which mode that is the host knows and supplies, exactly as it does for 'drag-move'. */
  (event: 'free-hand-point', payload: { voiceId: number; timeSec: number; value: number }): void
  /** GT3.15: Ctrl+click on a vertex — toggle it in the multi-selection. */
  (event: 'toggle-multi-select', point: GTrackPointRef): void
  /** MSR-D1: Shift+click on a vertex — select the range from the anchor to this point. */
  (event: 'range-multi-select', point: GTrackPointRef): void
  /** GT10.10: a press-release with no movement — the drag transaction should be cancelled. */
  (event: 'drag-cancel'): void
}>()

interface SpectrogramSharedState {
  readonly view: import('vue').Ref<TimeWindow | null>
  readonly selection: import('vue').Ref<SpectrogramSelection | null>
  readonly commitSeq: import('vue').Ref<number>
  /** new-project NP7.11 (NP-D39): the length of the time axis while it differs from the graphs' own
   *  durations — Free Hand continues it past the end of the schedule. null (or absent) = every graph
   *  bounds its view by its own duration, as it always has. */
  readonly axisSec?: { readonly value: number | null }
}
const shared = inject<SpectrogramSharedState | null>('spectrogramShared', null)
const { t } = useI18n()

/** NP7.11 (NP-D39): the bound for everything that MOVES THE VIEW (wheel zoom/pan, Alt-pan, reveal).
 *  Seeking stays bounded by `durationSec`: the margin is room to draw in, not playback time. */
function viewAxisSec(): number {
  return shared?.axisSec?.value ?? props.durationSec
}

const canvasEl = ref<HTMLCanvasElement | null>(null)
const overlayEl = ref<HTMLCanvasElement | null>(null)
// GT3.1: the vertex under the cursor (null = none). GT3.17: tracked regardless of point mode.
const hoverPoint = ref<GTrackPointRef | null>(null)
// GT11.4 / VB2.1: the value-axis edge under the cursor (beat band in Base mode, balance corridor in
// Volume mode), or null. Vertex hover wins. The two shapes are identical; hoverEdge holds either.
const hoverEdge = ref<BeatEdgeRef | BalanceEdgeRef | null>(null)
// pcm-viz PCV2.2: the clip capsule (or hatched segment of a refused file) under the cursor — a launch of a
// PCM voice, addressed by its point. Lowest priority: only set where no vertex and no edge is hit.
interface ClipHoverRef { readonly voiceId: number; readonly pointIndex: number; readonly refused: boolean }
const hoverClip = ref<ClipHoverRef | null>(null)
// GT3.13/3.17: cursor VIEWPORT position (clientX/Y) for the hover tooltip; null while not hovering /
// while dragging. Viewport coords because the tooltip is teleported to <body> + position:fixed.
const hoverPos = ref<{ x: number; y: number } | null>(null)
const HIT_RADIUS_PX = 8

// TT2.3: AppTooltip owns measuring, placing and clamping (GT3.17's job) — it only needs the anchor,
// and only while there is something to show.
const hoverAnchor = computed(() => (hoverTooltip.value !== null ? hoverPos.value : null))

const AXIS_MARGIN = { left: 46, right: 8 }
const AXIS_TIME_MARGIN = 18
// GT10.34 (owner 2026-07-12): reserve enough vertical room for the largest vertex marker (point
// mode, selected = baseR 3.5 + 2, plus its stroke) so a curve running along the top/bottom edge of
// the lane isn't drawn with its nodes clipped in half.
const AXIS_PLAIN_MARGIN = 10
const marginTop = (): number => (props.showTimeAxisTop ? AXIS_TIME_MARGIN : AXIS_PLAIN_MARGIN)
const marginBottom = (): number => (props.showTimeAxisBottom ? AXIS_TIME_MARGIN : AXIS_PLAIN_MARGIN)
// GT10.34 (owner 2026-07-12): inset the value axis by the vertex radius so a curve at the extreme
// value (min/max) draws its NODES just inside the plot band instead of on its very edge — otherwise
// the bottom half of those markers is clipped by the lane. Applied to BOTH the draw mapping and the
// hit-tests so clicks still land on the drawn node. (This also aligns the extreme nodes with the
// axis end labels, which drawAxes already insets by ~6px.)
const VERTEX_VPAD = 6
function valueUnitToY(plotY: number, plotH: number, unit: number): number {
  return plotY + VERTEX_VPAD + (1 - unit) * Math.max(1, plotH - 2 * VERTEX_VPAD)
}
function yToValueUnit(plotY: number, plotH: number, offsetY: number): number {
  return Math.max(0, Math.min(1, 1 - (offsetY - plotY - VERTEX_VPAD) / Math.max(1, plotH - 2 * VERTEX_VPAD)))
}

// VSF4.1: цвет голоса — из общего модуля (см. его шапку). Своя копия под именем colorForVoice жила
// здесь до 2026-08-22 и совпадала с ним побайтово; на этом совпадении и держалось то, ради чего
// палитра вообще одна — точка в панели того же цвета, что кривая этой дорожки.

const hasData = computed(() => props.durationSec > 0 && props.voices.length > 0)
// GT3.7: true when any voice in this lane is a locked generator (preparse) voice.
const hasPreparse = computed(() => props.voices.some((v) => v.preparse))
const nothingToPlot = computed(() => hasData.value && modeHasNothingToPlot(props.voices, props.mode))
// pcm-viz PCV2.1 (PCV-D5, PCV-D14): the clip files this graph draws capsules for — none unless it is a
// volume graph with «Клипы» on. A PCM voice whose file the engine did not resolve (empty path) has
// nothing to summarise; it keeps the plain curve.
const clipStore = getClipSummaryStore()
/**
 * PCV-D15: how this graph draws its PCM voices' clips — 'blocks' on the clip lane (always), 'capsules' on a
 * volume graph with «Капсулы» on, null = the plain curve.
 */
const clipUnderlay = computed<'blocks' | 'capsules' | null>(() =>
  props.mode === 'clips' ? 'blocks' : props.mode === 'volume' && props.showClipBand ? 'capsules' : null,
)
const clipPaths = computed<readonly string[]>(() =>
  clipUnderlay.value !== null
    ? [...new Set(props.voices.filter((v) => v.typeIndex === PCM_TYPE_INDEX && v.audioFilePath !== '').map((v) => v.audioFilePath))]
    : [],
)
/** The clip's shape when this voice draws capsules now (summary ready); null = the plain curve. */
function clipShapeFor(voice: GTrackVoice): PcmClipShape | null {
  if (clipUnderlay.value === null) return null
  if (voice.typeIndex !== PCM_TYPE_INDEX || voice.audioFilePath === '') return null
  const entry = clipStore.entry(voice.audioFilePath)
  return entry?.state === 'ready' ? clipShapeOf(entry.summary) : null
}
/**
 * pcm-viz PCV2.3 (PCV-D8): the colour of a PCM voice's capsule FILL — its clip's timbre on the project's
 * scale. No scale (no centroid known in the project) — the voice colour, as before PCV2.3. The outline and
 * the launch mark stay the voice colour (drawClipCapsules).
 */
function clipFillColorFor(voice: GTrackVoice, voiceColor: string): string {
  const scale = props.clipTimbre
  if (scale === null) return voiceColor
  const entry = clipStore.entry(voice.audioFilePath)
  if (entry?.state !== 'ready') return voiceColor
  return pcmTimbreColor(scale, entry.summary.centroidHz ?? null)
}
/**
 * pcm-viz PCV2.2: the engine's words when it REFUSED this voice's file (store entry `refused`), else null.
 * `loading` and `failed` are «we do not know» — the plain curve, no hatching.
 */
function clipRefusalFor(voice: GTrackVoice): string | null {
  if (clipUnderlay.value === null) return null
  if (voice.typeIndex !== PCM_TYPE_INDEX || voice.audioFilePath === '') return null
  const entry = clipStore.entry(voice.audioFilePath)
  return entry?.state === 'refused' ? entry.reason : null
}
// GT10.34-followup: the freq axes gain headroom so a vertex can be dragged past the current data
// range (otherwise the max/min point sits on the edge and clamps to itself). Active while a vertex is
// being dragged (GT10.39-followup; PM2.1 dropped the point-edit mode, which also used to enable it).
const autoAxis = computed(() => gtrackAxis(props.voices, props.mode, dragging.value, props.mode === 'base' && props.showBeatBand, props.baseScaleMode))

// GT11.13 (owner 2026-07-15): the value (Y) view — a NORMALIZED [0,1] window over the auto-fit range
// above, exactly the model SpectrogramView uses for its frequency band (freqView). {0,1} = the full
// auto range, so zooming out simply clamps back to it. Per-lane and in-memory, like freqView's own
// per-view fallback. The window maps to real values through the axis, so a log base-freq axis stays
// log (unitToValue), matching how the spectrogram's band maps onto its frequency scale.
const MIN_Y_SPAN = 0.02
const yView = ref<UnitWindow>(FULL_UNIT)
const axis = computed(() => {
  const auto = autoAxis.value
  const v = yView.value
  if (v.lo <= 0 && v.hi >= 1) return auto
  return axisWithRange(auto, unitToValue(v.lo, auto), unitToValue(v.hi, auto))
})

const internalView = ref<TimeWindow>({ startSec: 0, endSec: 0 })
const view = computed<TimeWindow>({
  get: () => shared?.view.value ?? internalView.value,
  set: (v) => {
    if (shared) shared.view.value = v
    else internalView.value = v
  },
})

const rootStyle = computed(() =>
  props.height !== undefined ? { height: `${props.height}px`, flex: '0 0 auto' } : {},
)

let renderFrameId = 0
let overlayFrameId = 0
let resizeObserver: ResizeObserver | null = null

// One source of truth for the plot rect + time->x mapping, shared by the body draw() and the
// playhead overlay so the two stacked canvases can never drift out of alignment.
function plotGeometry(cssW: number, cssH: number) {
  const plotX = AXIS_MARGIN.left
  const plotY = marginTop()
  const plotW = Math.max(1, cssW - AXIS_MARGIN.left - AXIS_MARGIN.right)
  const plotH = Math.max(1, cssH - marginTop() - marginBottom())
  const win = view.value
  const timeToX = (sec: number): number => plotX + timeToFraction(sec, win) * plotW
  return { plotX, plotY, plotW, plotH, win, timeToX }
}

function plotWidthPx(canvas: HTMLCanvasElement): number {
  return Math.max(1, Math.floor(canvas.clientWidth) - AXIS_MARGIN.left - AXIS_MARGIN.right)
}

let drawCallCount = 0
// editor-tabs ET4.1 (ET-D4, «Модель и картинка»): в панели ФОНОВОЙ вкладки (скрыта, холст нулевого
// размера) график не рисует и не слушает наблюдатель размера — иначе перерисовка стёрла бы кадр, который
// при возврате обязан стоять сразу. Пропущенное помечается и выполняется один раз по возврату.
const panelActive = injectTabPanelActive()
let missedWhileHidden = false
function skipWhileHidden(): boolean {
  if (panelActive.value) return false
  missedWhileHidden = true
  return true
}
watch(panelActive, (aActive) => {
  if (!aActive || !missedWhileHidden) return
  missedWhileHidden = false
  scheduleDrawAll()
})

function draw(): void {
  if (skipWhileHidden()) return
  const canvas = canvasEl.value
  if (canvas === null) return
  const ctx = canvas.getContext('2d')
  if (ctx === null) return
  const perfStart = perfNow()
  drawCallCount += 1

  const cssW = Math.max(1, Math.floor(canvas.clientWidth))
  const cssH = Math.max(1, Math.floor(canvas.clientHeight))
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.max(1, Math.floor(cssW * dpr))
  canvas.height = Math.max(1, Math.floor(cssH * dpr))
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, cssW, cssH)

  const { plotX, plotY, plotW, plotH, win, timeToX } = plotGeometry(cssW, cssH)

  // GT4.2 (GT-D17): inline underlay — punch a transparent hole in the plot area so a solo
  // waveform/spectrogram layer positioned BEHIND this lane shows through under the curves. The
  // axis gutters stay opaque (the bg fill above), hiding the underlay's own axis labels. The lane
  // root's CSS background is made transparent in this mode so the hole reveals the layer behind.
  if (props.inlineUnderlay) {
    ctx.clearRect(plotX, plotY, plotW, plotH)
  }

  if (!hasData.value) {
    drawAxes(ctx, plotX, plotY, plotW, plotH)
    return
  }

  const ax = axis.value
  const valueToY = (value: number): number => valueUnitToY(plotY, plotH, valueToUnit(value, ax))
  // GT11.18 (owner 2026-07-20): a segment between two points is linear in the VALUE (that is what the
  // model, the classic editor and the audio engine interpolate) — on a log/symlog axis that is NOT a
  // straight line on screen. Drawing it with a bare lineTo bent the curve away from the real one by
  // tens of pixels on a wide-ratio segment (wakeup.gnaural voice 1: 0 Hz -> 49.6 Hz over 9 s), and
  // since voiceCurveAtPixel hit-tests the TRUE curve, its 14 px band sat off the drawn line: Ctrl+Click
  // add-point only worked near the vertices. Sample the segment instead. No-op on a linear axis.
  const lineToSampled = (t0: number, v0: number, t1: number, v1: number): void => {
    const x1 = timeToX(t1)
    if (ax.scale !== 'linear' && v0 !== v1) {
      const x0 = timeToX(t0)
      const steps = Math.min(64, Math.max(1, Math.round(Math.abs(x1 - x0) / CURVE_SAMPLE_PX)))
      for (let s = 1; s < steps; s += 1) {
        const f = s / steps
        ctx.lineTo(x0 + (x1 - x0) * f, valueToY(v0 + (v1 - v0) * f))
      }
    }
    ctx.lineTo(x1, valueToY(v1))
  }

  // Shared time-range selection.
  const sel = shared?.selection.value ?? null
  if (sel !== null) {
    const a = timeToFraction(Math.min(sel.timeStartSec, sel.timeEndSec), win)
    const b = timeToFraction(Math.max(sel.timeStartSec, sel.timeEndSec), win)
    const x0 = plotX + Math.max(0, Math.min(1, a)) * plotW
    const x1 = plotX + Math.max(0, Math.min(1, b)) * plotW
    if (x1 > x0) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.15)'
      ctx.fillRect(x0, plotY, x1 - x0, plotH)
    }
  }

  // Mid gridline.
  ctx.strokeStyle = '#1e293b'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(plotX, plotY + plotH / 2)
  ctx.lineTo(plotX + plotW, plotY + plotH / 2)
  ctx.stroke()

  // Voice curves (clipped to the plot area).
  ctx.save()
  ctx.beginPath()
  ctx.rect(plotX, plotY, plotW, plotH)
  ctx.clip()
  props.voices.forEach((voice, vi) => {
    const pts = voice.points
    // PCV-D17: skipped, not filtered out of the list — `vi` is the voice's colour index.
    if (pts.length === 0 || !voicePlottedInMode(voice, props.mode)) return
    const color = voiceDotColor(voice, vi)
    // owner 2026-07-14: shade the binaural beat band (base ± beat/2) under the base curve — the two
    // carrier frequencies the ears actually hear — mirroring the Schedule tab. 'base' mode only.
    if (props.mode === 'base' && props.showBeatBand) {
      ctx.beginPath()
      for (let i = 0; i < pts.length; i += 1) {
        const upper = (p: GTrackPoint): number => p.baseFreq + p.beatFreqHalf
        if (i === 0) ctx.moveTo(timeToX(pts[0]!.timeSec), valueToY(upper(pts[0]!)))
        else lineToSampled(pts[i - 1]!.timeSec, upper(pts[i - 1]!), pts[i]!.timeSec, upper(pts[i]!))
      }
      for (let i = pts.length - 1; i >= 0; i -= 1) {
        const lower = (p: GTrackPoint): number => p.baseFreq - p.beatFreqHalf
        const prev = pts[i + 1] ?? pts[i]!
        lineToSampled(prev.timeSec, lower(prev), pts[i]!.timeSec, lower(pts[i]!))
      }
      ctx.closePath()
      ctx.fillStyle = color
      ctx.globalAlpha = 0.18
      ctx.fill()
      ctx.globalAlpha = 1
      // GT11.4: small draggable handles on each band edge (base ± beat/2); the hovered/dragged edge
      // grows and gets a white ring, mirroring the vertex affordance. Locked (preparse) voices get none.
      if (!voice.preparse) {
        for (let i = 0; i < pts.length; i += 1) {
          if (pts[i]!.beatFreqHalf <= 0) continue
          const hx = timeToX(pts[i]!.timeSec)
          for (const edge of ['upper', 'lower'] as const) {
            const val = edge === 'upper' ? pts[i]!.baseFreq + pts[i]!.beatFreqHalf : pts[i]!.baseFreq - pts[i]!.beatFreqHalf
            const active = (hoverEdge.value?.voiceId === voice.id && hoverEdge.value?.pointIndex === i && hoverEdge.value?.edge === edge)
              || (beatDragRef?.voiceId === voice.id && beatDragRef?.pointIndex === i)
            ctx.beginPath()
            ctx.arc(hx, valueToY(val), active ? 3.5 : 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.globalAlpha = active ? 1 : 0.65
            ctx.fill()
            ctx.globalAlpha = 1
            if (active) {
              ctx.strokeStyle = '#ffffff'
              ctx.lineWidth = 1.5
              ctx.stroke()
            }
          }
        }
      }
    }
    // pcm-viz PCV2.1 (PCV-D6): a PCM voice with its clip summary in hand draws CAPSULES instead of the
    // filled envelope — the fill only where the clip sounds, the clip's mirrored peaks inside it. The
    // capsules are an underlay: vertices, the balance corridor and every drag work exactly as before.
    const clipShape = clipShapeFor(voice)
    // PCV2.2 (PCV-D6): the engine refused this voice's file — hatching under the curve over every segment
    // (the length of a segment needs no summary), and the curve itself dashed below.
    const clipRefused = clipShape === null && clipRefusalFor(voice) !== null
    // PCV-D15: on the clip lane the same capsules are full-height BLOCKS with the file name inside.
    const blocks = clipUnderlay.value === 'blocks'
    if (clipShape !== null) {
      drawClipCapsules(ctx, pts, clipShape, color, clipFillColorFor(voice, color), plotX, plotW, win, valueToY, blocks ? clipFileName(voice) : null)
    } else if (clipRefused) {
      drawClipHatching(ctx, pts, color, plotX, plotW, win, valueToY, blocks)
    } else if (props.mode === 'volume') {
      // GT2.8: Volume lanes draw classic-editor style FILLED envelopes under each voice's curve.
      ctx.beginPath()
      const y0 = valueToY(0)
      ctx.moveTo(timeToX(pts[0]!.timeSec), y0)
      for (let i = 0; i < pts.length; i += 1) {
        ctx.lineTo(timeToX(pts[i]!.timeSec), valueToY(pointValue(pts[i]!, props.mode)))
      }
      ctx.lineTo(timeToX(pts[pts.length - 1]!.timeSec), y0)
      ctx.closePath()
      ctx.fillStyle = color
      ctx.globalAlpha = 0.22
      ctx.fill()
      ctx.globalAlpha = 1
    }
    // VB fix (owner 2026-07-18): the balance corridor draws the L and R channel envelopes as DISTINCT
    // colours (cyan = L, orange = R), with a light fill between them. Its WIDTH (|volR−volL| =
    // 2·volume·|balance|) is identical for +balance and −balance, so max/min shading alone made a
    // left-heavy point look exactly like a right-heavy one — the two coloured lines swap instead. The
    // per-channel handles are draggable (VB-D3 A: symmetric, volume fixed). The volume axis only —
    // «Громкость» and the clip lane (PCV-D15).
    if (isVolumeAxisMode(props.mode) && props.showBalanceBand) {
      const balCh = [
        { key: 'volR' as const, col: '#fb923c', label: 'R' },
        { key: 'volL' as const, col: '#38bdf8', label: 'L' },
      ]
      // fill between the two channel envelopes — the balance spread (magnitude)
      ctx.beginPath()
      for (let i = 0; i < pts.length; i += 1) {
        const x = timeToX(pts[i]!.timeSec)
        if (i === 0) ctx.moveTo(x, valueToY(pts[i]!.volR))
        else ctx.lineTo(x, valueToY(pts[i]!.volR))
      }
      for (let i = pts.length - 1; i >= 0; i -= 1) {
        ctx.lineTo(timeToX(pts[i]!.timeSec), valueToY(pts[i]!.volL))
      }
      ctx.closePath()
      ctx.fillStyle = color
      ctx.globalAlpha = 0.12
      ctx.fill()
      ctx.globalAlpha = 1
      // each channel as its own coloured envelope line + an L/R label at the right edge
      for (const ch of balCh) {
        ctx.beginPath()
        for (let i = 0; i < pts.length; i += 1) {
          const x = timeToX(pts[i]!.timeSec)
          const y = valueToY(pts[i]![ch.key])
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = ch.col
        ctx.lineWidth = 1.25
        ctx.stroke()
        ctx.fillStyle = ch.col
        ctx.font = '9px sans-serif'
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(ch.label, Math.min(timeToX(pts[pts.length - 1]!.timeSec) + 3, plotX + plotW - 8), valueToY(pts[pts.length - 1]![ch.key]))
      }
      // draggable per-channel handles; the hovered/dragged one grows + gets a white ring. Centred
      // points (volL == volR, no spread) and locked (preparse) voices get none.
      if (!voice.preparse) {
        for (let i = 0; i < pts.length; i += 1) {
          if (pts[i]!.volL === pts[i]!.volR) continue
          const hx = timeToX(pts[i]!.timeSec)
          for (const ch of balCh) {
            const active = (hoverEdge.value?.voiceId === voice.id && hoverEdge.value?.pointIndex === i && hoverEdge.value?.edge === ch.key)
              || (balanceDragRef?.voiceId === voice.id && balanceDragRef?.pointIndex === i)
            ctx.beginPath()
            ctx.arc(hx, valueToY(pts[i]![ch.key]), active ? 3.5 : 2, 0, Math.PI * 2)
            ctx.fillStyle = ch.col
            ctx.globalAlpha = active ? 1 : 0.8
            ctx.fill()
            ctx.globalAlpha = 1
            if (active) {
              ctx.strokeStyle = '#ffffff'
              ctx.lineWidth = 1.5
              ctx.stroke()
            }
          }
        }
      }
    }
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    if (clipShape !== null) {
      // PCV2.1 (п. 2 предложения): the same polyline, cut where the clip ends — solid while it sounds,
      // dashed (and dimmer) where the volume is set but nothing plays. The volume axis is linear, so
      // the runs are straight lines.
      const runs = pcmCurveRuns(pts, clipShape.durationSec)
      for (const sounding of [true, false]) {
        ctx.setLineDash(sounding ? (voice.preparse ? [4, 3] : []) : CLIP_SILENT_DASH)
        ctx.globalAlpha = sounding ? 1 : CLIP_SILENT_ALPHA
        ctx.beginPath()
        for (const run of runs) {
          if (run.sounding !== sounding) continue
          ctx.moveTo(timeToX(run.t0), valueToY(run.v0))
          ctx.lineTo(timeToX(run.t1), valueToY(run.v1))
        }
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    } else {
      // GT3.7 (GT-D9): a generated (preparse) voice draws dashed — it's locked until "fixed".
      if (voice.preparse) ctx.setLineDash([4, 3])
      // PCV2.2: a refused clip is silent everywhere — the whole curve is the dim short dash.
      else if (clipRefused) ctx.setLineDash(CLIP_SILENT_DASH)
      if (clipRefused) ctx.globalAlpha = CLIP_SILENT_ALPHA
      ctx.beginPath()
      for (let i = 0; i < pts.length; i += 1) {
        const v = pointValue(pts[i]!, props.mode)
        if (i === 0) ctx.moveTo(timeToX(pts[0]!.timeSec), valueToY(v))
        else lineToSampled(pts[i - 1]!.timeSec, pointValue(pts[i - 1]!, props.mode), pts[i]!.timeSec, v)
      }
      ctx.stroke()
      ctx.globalAlpha = 1
    }
    ctx.setLineDash([])
    // Vertex dots (hover/selected/multi highlights below). PM2.1: the point-edit mode used to draw
    // them at 3.5 px; with the mode gone the plain 2 px size is the only one.
    const baseR = 2
    // GT10.34 (owner 2026-07-12): keep the whole dot inside the CANVAS. A value at/below the axis
    // min (a sub-1 Hz base freq, a constant voice on the bottom line, an out-of-range volume) would
    // otherwise draw the marker on (or beyond) the canvas edge and clip it in half. Clamp the dot's
    // centre so its full radius (+ ring stroke) always fits.
    const dotPad = baseR + 2 + 2 // largest ring radius + stroke
    const clampDotY = (yy: number): number => Math.max(dotPad, Math.min(cssH - dotPad, yy))
    for (let i = 0; i < pts.length; i += 1) {
      const x = timeToX(pts[i]!.timeSec)
      const y = clampDotY(valueToY(pointValue(pts[i]!, props.mode)))
      // GT3.17: the hover ring anchors the always-on tooltip.
      const isHover = hoverPoint.value?.voiceId === voice.id && hoverPoint.value?.pointIndex === i
      const isSelected = props.selection?.voiceId === voice.id && props.selection?.pointIndex === i
      // GT3.15: multi-selected vertices get their own amber ring, distinct from the single/hover ring.
      const isMulti = props.multiSelected?.has(`${voice.id}:${i}`) ?? false
      ctx.beginPath()
      ctx.arc(x, y, isSelected || isMulti ? baseR + 2 : isHover ? baseR + 1.5 : baseR, 0, Math.PI * 2)
      // GT3.7: generated/locked points are hollow (background fill + coloured ring); regular points
      // are solid. Hover/selection/multi rings still draw on top for both.
      if (voice.preparse) {
        ctx.fillStyle = '#0f172a'
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.stroke()
      } else {
        ctx.fillStyle = color
        ctx.fill()
      }
      if (isMulti) {
        ctx.strokeStyle = '#fbbf24'
        ctx.lineWidth = 2
        ctx.stroke()
      } else if (isSelected || isHover) {
        ctx.strokeStyle = isSelected ? '#ffffff' : 'rgba(255, 255, 255, 0.7)'
        ctx.lineWidth = isSelected ? 2 : 1
        ctx.stroke()
      }
    }
  })
  ctx.restore()

  // Playhead is drawn on the overlay canvas (drawPlayhead), not here.
  drawAxes(ctx, plotX, plotY, plotW, plotH)
  perfLog(`GTrackView[${props.mode}] draw`, perfStart, { calls: drawCallCount, voices: props.voices.length })
}

// pcm-viz PCV2.1: the silent stretch of a PCM voice's volume curve — short dashes, dimmed, so it never
// reads as the generator-locked [4, 3] dash.
const CLIP_SILENT_DASH = [2, 3]
const CLIP_SILENT_ALPHA = 0.7
// Capsule fills: the band the clip sounds in (envelope 0..V) and the clip's mirrored peaks inside it.
const CLIP_BAND_ALPHA = 0.14
const CLIP_PEAKS_ALPHA = 0.5
const CLIP_OUTLINE_ALPHA = 0.9

/**
 * PCV-D6: one capsule per launch visible in the window (geometry — pcmCapsules). Column values are in
 * axis units 0..1; x runs through column centres, clamped to the capsule's exact edges so the start of
 * a launch and the end of the clip land on their own pixels. The outline and the launch mark are the voice
 * colour — on a lane with several PCM voices each voice's capsules carry their own; the two fills (the
 * sounding band and the peaks) are `fillColor`, the clip's timbre colour (PCV2.3, PCV-D8).
 */
function drawClipCapsules(
  ctx: CanvasRenderingContext2D,
  pts: readonly GTrackPoint[],
  shape: PcmClipShape,
  color: string,
  fillColor: string,
  plotX: number,
  plotW: number,
  win: TimeWindow,
  valueToY: (value: number) => number,
  blockLabel: string | null = null,
): void {
  const y0 = valueToY(0)
  // PCV-D15: a non-null label = the clip lane — full-height blocks, the file name inside where it fits.
  const block = blockLabel !== null
  const labelW = block ? labelWidth(ctx, blockLabel) : 0
  for (const c of pcmCapsules(pts, shape, { startSec: win.startSec, endSec: win.endSec, plotW, block })) {
    const n = c.envelope.length
    const xStart = plotX + c.startPx
    const xEnd = plotX + c.endPx
    const xAt = (i: number): number => plotX + Math.min(c.endPx, Math.max(c.startPx, c.col0 + i + 0.5))
    // the band the clip sounds in: 0..envelope
    ctx.beginPath()
    ctx.moveTo(xStart, y0)
    ctx.lineTo(xStart, valueToY(c.envelope[0]!))
    for (let i = 0; i < n; i += 1) ctx.lineTo(xAt(i), valueToY(c.envelope[i]!))
    // PCV2.2: a launch cut off by the next point (c.tornEdge) ends in a torn edge, not a straight one.
    lineDownTo(ctx, xEnd, valueToY(c.envelope[n - 1]!), y0, c.tornEdge)
    ctx.closePath()
    ctx.fillStyle = fillColor
    ctx.globalAlpha = CLIP_BAND_ALPHA
    ctx.fill()
    // the mirrored peaks: top left->right, bottom back
    ctx.beginPath()
    ctx.moveTo(xStart, valueToY(c.top[0]!))
    for (let i = 0; i < n; i += 1) ctx.lineTo(xAt(i), valueToY(c.top[i]!))
    lineDownTo(ctx, xEnd, valueToY(c.top[n - 1]!), valueToY(c.bottom[n - 1]!), c.tornEdge)
    for (let i = n - 1; i >= 0; i -= 1) ctx.lineTo(xAt(i), valueToY(c.bottom[i]!))
    ctx.lineTo(xStart, valueToY(c.bottom[0]!))
    ctx.closePath()
    ctx.globalAlpha = CLIP_PEAKS_ALPHA
    ctx.fill()
    ctx.strokeStyle = color
    ctx.lineWidth = 1
    ctx.globalAlpha = CLIP_OUTLINE_ALPHA
    ctx.stroke()
    // the launch mark: where the clip starts from its beginning
    if (c.startVisible) {
      ctx.beginPath()
      ctx.moveTo(Math.round(xStart) + 0.5, y0)
      ctx.lineTo(Math.round(xStart) + 0.5, valueToY(c.envelope[0]!))
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    if (blockLabel !== null && xEnd - xStart >= labelW + 2 * CLIP_LABEL_PAD_PX) {
      ctx.font = CLIP_LABEL_FONT
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillStyle = CLIP_LABEL_COLOR
      ctx.fillText(blockLabel, xStart + CLIP_LABEL_PAD_PX, valueToY(1) + CLIP_LABEL_PAD_PX)
    }
  }
}

// PCV-D15: the file name inside a clip block — drawn only where the whole name fits, never cut.
const CLIP_LABEL_FONT = '10px sans-serif'
const CLIP_LABEL_COLOR = '#e2e8f0'
const CLIP_LABEL_PAD_PX = 4
function labelWidth(ctx: CanvasRenderingContext2D, aText: string): number {
  ctx.font = CLIP_LABEL_FONT
  return ctx.measureText(aText).width
}
/** The clip's file name (no folders) — what the block is labelled with. */
function clipFileName(voice: GTrackVoice): string {
  const path = voice.audioFilePath !== '' ? voice.audioFilePath : voice.description
  return path.split(/[\\/]/).pop() ?? path
}

/** Down the capsule's right edge from yFrom to yTo: straight, or torn (pcm-clip-capsules tornEdgePolyline). */
function lineDownTo(ctx: CanvasRenderingContext2D, x: number, yFrom: number, yTo: number, torn: boolean): void {
  if (!torn) {
    ctx.lineTo(x, yFrom)
    ctx.lineTo(x, yTo)
    return
  }
  for (const p of tornEdgePolyline(x, yFrom, yTo)) ctx.lineTo(p.x, p.y)
}

// pcm-viz PCV2.2: the hatching of a clip the engine refused — diagonal strokes, the voice colour.
const CLIP_HATCH_SPACING_PX = 6
const CLIP_HATCH_ALPHA = 0.6
const CLIP_HATCH_FILL_ALPHA = 0.06

/**
 * PCV-D6: «клип, который движок не загрузит, — штриховка на всю длину отрезка». One hatched area per
 * segment (the polygon under the straight volume line from the point to the next one), clipped to it.
 * Geometry — pcmHatchSpans/hatchSegments; here only the strokes.
 */
function drawClipHatching(
  ctx: CanvasRenderingContext2D,
  pts: readonly GTrackPoint[],
  color: string,
  plotX: number,
  plotW: number,
  win: TimeWindow,
  valueToY: (value: number) => number,
  block = false,
): void {
  const y0 = valueToY(0)
  for (const s of pcmHatchSpans(pts, { startSec: win.startSec, endSec: win.endSec, plotW }, props.durationSec)) {
    const xS = plotX + s.startPx
    const xE = plotX + s.endPx
    // PCV-D15: on the clip lane the refused segment is hatched full height, like the block it stands for.
    const yS = valueToY(block ? 1 : s.vStart)
    const yE = valueToY(block ? 1 : s.vEnd)
    ctx.save()
    ctx.beginPath()
    ctx.moveTo(xS, y0)
    ctx.lineTo(xS, yS)
    ctx.lineTo(xE, yE)
    ctx.lineTo(xE, y0)
    ctx.closePath()
    ctx.fillStyle = color
    ctx.globalAlpha = CLIP_HATCH_FILL_ALPHA
    ctx.fill()
    ctx.clip()
    ctx.strokeStyle = color
    ctx.lineWidth = 1
    ctx.globalAlpha = CLIP_HATCH_ALPHA
    ctx.beginPath()
    for (const h of hatchSegments(xS, xE, Math.min(yS, yE), y0, CLIP_HATCH_SPACING_PX)) {
      ctx.moveTo(h.x0, h.y0)
      ctx.lineTo(h.x1, h.y1)
    }
    ctx.stroke()
    ctx.restore()
  }
}

// The playhead, on its own transparent canvas above the body. Redrawn on playback / view / resize
// only — the body is never touched by a moving cursor.
function drawPlayhead(): void {
  if (skipWhileHidden()) return
  const canvas = overlayEl.value
  if (canvas === null) return
  const ctx = canvas.getContext('2d')
  if (ctx === null) return

  const cssW = Math.max(1, Math.floor(canvas.clientWidth))
  const cssH = Math.max(1, Math.floor(canvas.clientHeight))
  const dpr = window.devicePixelRatio || 1
  const wPx = Math.max(1, Math.floor(cssW * dpr))
  const hPx = Math.max(1, Math.floor(cssH * dpr))
  // Only reallocate the backing store on an actual size change; a plain playback tick just clears.
  if (canvas.width !== wPx) canvas.width = wPx
  if (canvas.height !== hPx) canvas.height = hPx
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  const playhead = props.playheadSec
  if (playhead === null || !hasData.value) return
  const { plotY, plotH, win, timeToX } = plotGeometry(cssW, cssH)
  if (playhead < win.startSec || playhead > win.endSec) return
  const px = timeToX(playhead)
  ctx.strokeStyle = '#f59e0b'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(px, plotY)
  ctx.lineTo(px, plotY + plotH)
  ctx.stroke()
}

function drawAxes(
  ctx: CanvasRenderingContext2D,
  plotX: number,
  plotY: number,
  plotW: number,
  plotH: number,
): void {
  const ax = axis.value
  ctx.font = '10px sans-serif'
  ctx.fillStyle = '#94a3b8'
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  ctx.fillText(ax.topLabel, plotX - 5, plotY + 6)
  ctx.fillText(ax.midLabel, plotX - 5, plotY + plotH / 2)
  ctx.fillText(ax.botLabel, plotX - 5, plotY + plotH - 6)

  // Time ruler on the requested edges (same style as the waveform/spectrogram lanes).
  const win = view.value
  ctx.textAlign = 'center'
  const targetMajor = Math.max(4, Math.min(14, Math.round(plotW / 90)))
  const { major, minor, majorStep } = timeAxisTicksWithMinor(win.startSec, win.endSec, targetMajor)
  const tickX = (position: number): number =>
    Math.min(plotX + plotW - 1, Math.max(plotX, plotX + position * plotW))
  const drawRuler = (edgeY: number, dir: number, baseline: CanvasTextBaseline): void => {
    ctx.strokeStyle = '#cbd5e1'
    ctx.lineWidth = 1
    for (const tick of minor) {
      const x = tickX(tick.position)
      ctx.beginPath()
      ctx.moveTo(x, edgeY)
      ctx.lineTo(x, edgeY + dir * 3)
      ctx.stroke()
    }
    ctx.lineWidth = 1.5
    ctx.textBaseline = baseline
    for (const tick of major) {
      const x = tickX(tick.position)
      ctx.beginPath()
      ctx.moveTo(x, edgeY)
      ctx.lineTo(x, edgeY + dir * 6)
      ctx.stroke()
      ctx.fillText(formatTimeSec(tick.value, majorStep), x, edgeY + dir * 7)
    }
  }
  if (props.showTimeAxisBottom) drawRuler(plotY + plotH, 1, 'top')
  if (props.showTimeAxisTop) drawRuler(plotY, -1, 'bottom')
}

let scheduleDrawRequestCount = 0
let scheduleDrawCoalescedCount = 0
// undo-log perf investigation (2026-07-22): the previous cancel-then-reschedule pattern
// (cancelAnimationFrame + requestAnimationFrame on every call) resets the frame's arrival time on
// every single request — if requests keep arriving faster than the browser gets a turn to run the
// pending frame (pointer events can outpace the display's refresh rate), the draw is perpetually
// postponed and NEVER fires. Confirmed live: GTrackView[volume]'s executed count froze while
// requested/coalesced kept climbing for 30+ consecutive calls. Fixed by only ever having AT MOST one
// frame in flight — a request while one is already pending is a no-op (draw() reads live state
// anyway, so the already-scheduled frame paints the latest data regardless of how many redundant
// requests arrived meanwhile), which guarantees a frame within ~1 tick of the first request in a
// burst instead of being pushed out indefinitely.
function scheduleDraw(): void {
  scheduleDrawRequestCount += 1
  const alreadyPending = renderFrameId !== 0
  if (alreadyPending) scheduleDrawCoalescedCount += 1
  if (PERF_LOG_ENABLED && scheduleDrawRequestCount % 5 === 0) {
    console.info(
      `[gtrack-perf] GTrackView[${props.mode}] scheduleDraw: requested=${scheduleDrawRequestCount} `
      + `coalesced=${scheduleDrawCoalescedCount} executed=${drawCallCount}`,
    )
  }
  if (alreadyPending) return // a frame is already pending — it will draw the latest state when it fires
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

function scheduleDrawPlayhead(): void {
  if (overlayFrameId !== 0) return // a frame is already pending — see scheduleDraw
  overlayFrameId = requestAnimationFrame(() => {
    overlayFrameId = 0
    drawPlayhead()
  })
}

// The view (zoom/pan) and a resize move the playhead's x and reflow the body — redraw both layers.
function scheduleDrawAll(): void {
  scheduleDraw()
  scheduleDrawPlayhead()
}

function xFraction(aEvent: { offsetX: number }): number | null {
  const canvas = canvasEl.value
  if (canvas === null) return null
  const plotW = plotWidthPx(canvas)
  const f = (aEvent.offsetX - AXIS_MARGIN.left) / plotW
  return f < 0 || f > 1 ? null : f
}

function onWheel(aEvent: WheelEvent): void {
  if (!hasData.value) return
  const zoomIn = aEvent.deltaY < 0
  const zoomFactor = zoomIn ? 0.8 : 1.25
  // GT11.13 (owner 2026-07-15): the SAME modifier map as SpectrogramView.onWheel, so the gesture is
  // identical on both graphs — Alt+Shift = Y pan, Alt = Y zoom about the pointer, Shift = time pan,
  // plain OR Ctrl = time zoom. Zooming Y back out clamps to the full range (no extra control).
  if (aEvent.altKey && aEvent.shiftKey) {
    yView.value = panUnitWindow(yView.value, (zoomIn ? 1 : -1) * 0.15 * (yView.value.hi - yView.value.lo))
    scheduleDraw()
    return
  }
  if (aEvent.altKey) {
    const rect = plotRect()
    if (rect === null) return
    // yTop 0 = top -> anchorBottom = 1 - yTop (same derivation as SpectrogramView).
    const yTop = Math.min(1, Math.max(0, (aEvent.offsetY - rect.plotY) / rect.plotH))
    yView.value = zoomUnitWindow(yView.value, zoomFactor, 1 - yTop, MIN_Y_SPAN)
    scheduleDraw()
    return
  }
  const f = xFraction(aEvent)
  const anchor = f ?? 0.5
  if (aEvent.shiftKey) {
    const width = view.value.endSec - view.value.startSec
    view.value = panWindow(view.value, (zoomIn ? -1 : 1) * 0.15 * width, viewAxisSec())
  } else {
    view.value = zoomWindow(view.value, zoomIn ? 0.8 : 1.25, anchor, viewAxisSec())
  }
}

// Shared plot geometry (same as draw()), for hit-testing + cursor→value mapping.
function plotRect(): { plotX: number; plotY: number; plotW: number; plotH: number } | null {
  const canvas = canvasEl.value
  if (canvas === null) return null
  const cssW = Math.max(1, Math.floor(canvas.clientWidth))
  const cssH = Math.max(1, Math.floor(canvas.clientHeight))
  return {
    plotX: AXIS_MARGIN.left,
    plotY: marginTop(),
    plotW: Math.max(1, cssW - AXIS_MARGIN.left - AXIS_MARGIN.right),
    plotH: Math.max(1, cssH - marginTop() - marginBottom()),
  }
}

// GT3.1: find the vertex nearest to a canvas pixel (within HIT_RADIUS_PX), across all voices.
function pointAtPixel(offsetX: number, offsetY: number): GTrackPointRef | null {
  const rect = plotRect()
  if (rect === null || !hasData.value) return null
  const { plotX, plotY, plotW, plotH } = rect
  const win = view.value
  const ax = axis.value
  let best: GTrackPointRef | null = null
  let bestDist = HIT_RADIUS_PX
  for (const voice of props.voices) {
    if (!voicePlottedInMode(voice, props.mode)) continue
    for (let i = 0; i < voice.points.length; i += 1) {
      const p = voice.points[i]!
      const x = plotX + timeToFraction(p.timeSec, win) * plotW
      const y = valueUnitToY(plotY, plotH, valueToUnit(pointValue(p, props.mode), ax))
      const dist = Math.hypot(x - offsetX, y - offsetY)
      if (dist <= bestDist) {
        bestDist = dist
        best = { voiceId: voice.id, pointIndex: i }
      }
    }
  }
  return best
}

// GT11.4: find the beat-band edge (base ± beat/2 at a point) nearest a canvas pixel, within
// HIT_RADIUS_PX. Only in Base mode with the band shown; skips locked (preparse) voices and points
// with no band (beatFreqHalf <= 0, edges coincide with the base vertex).
function beatEdgeAtPixel(offsetX: number, offsetY: number): BeatEdgeRef | null {
  if (props.mode !== 'base' || !props.showBeatBand) return null
  const rect = plotRect()
  if (rect === null || !hasData.value) return null
  const { plotX, plotY, plotW, plotH } = rect
  const win = view.value
  const ax = axis.value
  let best: BeatEdgeRef | null = null
  let bestDist = HIT_RADIUS_PX
  for (const voice of props.voices) {
    if (voice.preparse || !voicePlottedInMode(voice, props.mode)) continue
    for (let i = 0; i < voice.points.length; i += 1) {
      const p = voice.points[i]!
      if (p.beatFreqHalf <= 0) continue
      const x = plotX + timeToFraction(p.timeSec, win) * plotW
      const yUp = valueUnitToY(plotY, plotH, valueToUnit(p.baseFreq + p.beatFreqHalf, ax))
      const yLo = valueUnitToY(plotY, plotH, valueToUnit(p.baseFreq - p.beatFreqHalf, ax))
      const dUp = Math.hypot(x - offsetX, yUp - offsetY)
      if (dUp <= bestDist) { bestDist = dUp; best = { voiceId: voice.id, pointIndex: i, edge: 'upper' } }
      const dLo = Math.hypot(x - offsetX, yLo - offsetY)
      if (dLo <= bestDist) { bestDist = dLo; best = { voiceId: voice.id, pointIndex: i, edge: 'lower' } }
    }
  }
  return best
}

// VB2.1: find the balance-corridor edge (max/min of volL,volR at a point) nearest a canvas pixel,
// within HIT_RADIUS_PX. Only in Volume mode with the corridor shown; skips locked (preparse) voices
// and centred points (volL == volR, edges coincide with the volume line).
function balanceEdgeAtPixel(offsetX: number, offsetY: number): BalanceEdgeRef | null {
  if (!isVolumeAxisMode(props.mode) || !props.showBalanceBand) return null
  const rect = plotRect()
  if (rect === null || !hasData.value) return null
  const { plotX, plotY, plotW, plotH } = rect
  const win = view.value
  const ax = axis.value
  let best: BalanceEdgeRef | null = null
  let bestDist = HIT_RADIUS_PX
  for (const voice of props.voices) {
    if (voice.preparse) continue
    for (let i = 0; i < voice.points.length; i += 1) {
      const p = voice.points[i]!
      if (p.volL === p.volR) continue
      const x = plotX + timeToFraction(p.timeSec, win) * plotW
      const yR = valueUnitToY(plotY, plotH, valueToUnit(p.volR, ax))
      const yL = valueUnitToY(plotY, plotH, valueToUnit(p.volL, ax))
      const dR = Math.hypot(x - offsetX, yR - offsetY)
      if (dR <= bestDist) { bestDist = dR; best = { voiceId: voice.id, pointIndex: i, edge: 'volR' } }
      const dL = Math.hypot(x - offsetX, yL - offsetY)
      if (dL <= bestDist) { bestDist = dL; best = { voiceId: voice.id, pointIndex: i, edge: 'volL' } }
    }
  }
  return best
}

// pcm-viz PCV2.2: the PCM launch whose capsule (summary ready) or hatched segment (file refused) lies under
// the cursor, or null. Volume graph with «Клипы» on only; the last voice wins (it is drawn on top). Pure
// decision — pcmCapsuleHitAt/pcmHatchHitAt over the launch model; here only the pixel -> (time, value) step.
function clipHitAtPixel(offsetX: number, offsetY: number): ClipHoverRef | null {
  if (clipUnderlay.value === null || !hasData.value) return null
  const blocks = clipUnderlay.value === 'blocks'
  if (xFraction({ offsetX }) === null) return null
  const tv = cursorToTimeValue(offsetX, offsetY)
  if (tv === null) return null
  for (let vi = props.voices.length - 1; vi >= 0; vi -= 1) {
    const voice = props.voices[vi]!
    if (voice.typeIndex !== PCM_TYPE_INDEX || voice.audioFilePath === '' || voice.points.length === 0) continue
    const entry = clipStore.entry(voice.audioFilePath)
    if (entry?.state === 'ready') {
      const launches = pcmClipLaunches(voice.points, clipShapeOf(entry.summary).durationSec)
      const hit = pcmCapsuleHitAt(launches, tv.timeSec, tv.value, blocks)
      if (hit !== null) return { voiceId: voice.id, pointIndex: hit.pointIndex, refused: false }
    } else if (entry?.state === 'refused') {
      const hit = pcmHatchHitAt(pcmClipLaunches(voice.points, Infinity), tv.timeSec, tv.value, props.durationSec, blocks)
      if (hit !== null) return { voiceId: voice.id, pointIndex: hit.pointIndex, refused: true }
    }
  }
  return null
}

// GT3.2: map a cursor pixel to (time, mode-value), clamped to the plot + axis range.
function cursorToTimeValue(offsetX: number, offsetY: number): { timeSec: number; value: number } | null {
  const rect = plotRect()
  if (rect === null) return null
  const { plotX, plotY, plotW, plotH } = rect
  const fx = Math.max(0, Math.min(1, (offsetX - plotX) / plotW))
  const uy = yToValueUnit(plotY, plotH, offsetY)
  // GT2.8: inverse-map through the axis (handles the log frequency scale).
  return { timeSec: fractionToTime(fx, view.value), value: unitToValue(uy, axis.value) }
}

// GT3.2: drag state. A drag runs from pointerdown-on-a-vertex to pointerup as one undo unit.
let dragRef: GTrackPointRef | null = null
// GT10.10 (owner req. 55): distinguish a CLICK (no movement -> open the dialog) from a DRAG.
let dragStart: { x: number; y: number } | null = null
let dragMoved = false
// PM1.1 (PM-D1/PM-D2): this drag started under Ctrl/Shift, so a press-release WITHOUT movement is a
// multi-select click, not "open the inspector" — and the select-point emit is deferred until the
// gesture proves itself a real drag (the host clears the multi-selection on select-point, which
// would wipe the very accumulation this gesture is building).
let dragMultiSelect = false
// MSR-D1 (MSG1.1): this modifier-press started under Shift — a press-release WITHOUT movement is a
// RANGE select (anchor..this point), not the single-point toggle a Ctrl-press does.
let dragRange = false
// MSR-D3 (MSG2.1): the grabbed vertex is part of a ≥2 multi-selection, so a real drag moves the WHOLE
// group. Suppresses the deferred select-point emit (which would clear the multi-selection this drag
// must preserve — the same @select-point→clearMultiSelection trap as PM-D2).
let dragGroup = false
const DRAG_THRESHOLD_PX = 3
// GT10.39-followup (owner 2026-07-12): a vertex drag makes the axis 'editable' too, so a Ctrl-drag
// in NORMAL mode gets the same headroom as point-edit mode (drag a vertex past the data range).
const dragging = ref(false)

// GT11.4: separate drag state for a beat-band edge — the move sets beatFreqHalf, not the mode value.
let beatDragRef: GTrackPointRef | null = null
let beatDragStart: { x: number; y: number } | null = null
let beatDragMoved = false

// VB2.1: separate drag state for a balance-corridor edge — the move sets the point's balance (volume
// fixed), not the mode value. balanceDragSign captures which channel was louder at drag start (VB-D3
// A: the sign is preserved; the corridor only changes width).
let balanceDragRef: GTrackPointRef | null = null
let balanceDragStart: { x: number; y: number } | null = null
let balanceDragMoved = false
let balanceDragSign = 1

function beginVertexDrag(aEvent: PointerEvent, hit: GTrackPointRef, aMultiSelect = false, aRange = false, aGroup = false): void {
  // PM1.1 (PM-D2): under a modifier the selection emit waits for the first real movement — see
  // dragMultiSelect above.
  dragMultiSelect = aMultiSelect
  // MSR-D1: Shift press-release-without-movement means a range select on pointerup (see onPointerUp).
  dragRange = aRange
  // MSR-D3: a drag on an already-selected vertex moves the whole multi-selection (see onPointerMove).
  dragGroup = aGroup
  if (!aMultiSelect) emit('select-point', hit)
  dragging.value = true
  dragRef = hit
  dragStart = { x: aEvent.offsetX, y: aEvent.offsetY }
  dragMoved = false
  ;(aEvent.currentTarget as HTMLElement).setPointerCapture(aEvent.pointerId)
  aEvent.preventDefault()
  emit('drag-start', hit)
}

// GT11.4: start dragging a beat-band edge. Reuses the drag-start/drag-end transaction (one undo
// unit), but the move maps to beatFreqHalf (via drag-beat-move), not the mode value.
function beginBeatEdgeDrag(aEvent: PointerEvent, edge: BeatEdgeRef): void {
  const ref_: GTrackPointRef = { voiceId: edge.voiceId, pointIndex: edge.pointIndex }
  emit('select-point', ref_)
  dragging.value = true
  beatDragRef = ref_
  beatDragStart = { x: aEvent.offsetX, y: aEvent.offsetY }
  beatDragMoved = false
  ;(aEvent.currentTarget as HTMLElement).setPointerCapture(aEvent.pointerId)
  aEvent.preventDefault()
  emit('drag-start', ref_)
}

// VB2.1: start dragging a balance-corridor edge. Reuses the drag-start/drag-end transaction (one undo
// unit), but the move maps to the point's balance (via drag-balance-move), not the mode value. The
// louder-channel sign is captured now and preserved for the whole drag (VB-D3 A).
function beginBalanceEdgeDrag(aEvent: PointerEvent, edge: BalanceEdgeRef): void {
  const ref_: GTrackPointRef = { voiceId: edge.voiceId, pointIndex: edge.pointIndex }
  const voice = props.voices.find((v) => v.id === edge.voiceId)
  const p = voice?.points[edge.pointIndex]
  const sign = p === undefined ? 1 : Math.sign(pointBalance(p))
  balanceDragSign = sign === 0 ? 1 : sign
  emit('select-point', ref_)
  dragging.value = true
  balanceDragRef = ref_
  balanceDragStart = { x: aEvent.offsetX, y: aEvent.offsetY }
  balanceDragMoved = false
  ;(aEvent.currentTarget as HTMLElement).setPointerCapture(aEvent.pointerId)
  aEvent.preventDefault()
  emit('drag-start', ref_)
}

function onPointerDown(aEvent: PointerEvent): void {
  if (!hasData.value || aEvent.button !== 0) return
  // GT10.10 (owner reqs 57-58): Ctrl — click a vertex to drag it, click a curve to add a node.
  // PM2.1 (owner 2026-07-23): with the point-edit mode gone this is the ONLY pointerdown path; an
  // unmodified press is left to onClick (inspector on a vertex, playhead on empty space).
  // PM1.1 (PM-D1/PM-D3): Ctrl OR Shift on a vertex enters the same drag, whose press-release-without-
  // movement toggles the multi-selection (see onPointerUp) — that is the point mode's one real
  // feature, now on the plain graph. Everything else (add node, band edges) stays on Ctrl.
  if (aEvent.ctrlKey || aEvent.metaKey || aEvent.shiftKey) {
    const hit = pointAtPixel(aEvent.offsetX, aEvent.offsetY)
    if (hit !== null) {
      // MSR-D1: Shift selects a range on release, Ctrl toggles a single point.
      // MSR-D3: dragging a vertex that is already in a ≥2 multi-selection moves the whole group.
      const inMulti = props.multiSelected?.has(`${hit.voiceId}:${hit.pointIndex}`) ?? false
      const isGroup = inMulti && (props.multiSelected?.size ?? 0) >= 2
      beginVertexDrag(aEvent, hit, true, aEvent.shiftKey, isGroup)
      return
    }
  }
  if (aEvent.ctrlKey || aEvent.metaKey) {
    // GT11.4: Ctrl-drag a beat-band edge to resize the beat (base ± beat/2), like Ctrl-drag a vertex.
    const beatEdge = beatEdgeAtPixel(aEvent.offsetX, aEvent.offsetY)
    if (beatEdge !== null) {
      beginBeatEdgeDrag(aEvent, beatEdge)
      return
    }
    // VB2.1: Ctrl-drag a balance-corridor edge to edit the balance (Volume mode), like the beat edge.
    const balanceEdge = balanceEdgeAtPixel(aEvent.offsetX, aEvent.offsetY)
    if (balanceEdge !== null) {
      beginBalanceEdgeDrag(aEvent, balanceEdge)
      return
    }
    const curve = voiceCurveAtPixel(aEvent.offsetX, aEvent.offsetY)
    if (curve !== null) emit('add-point', curve)
  }
}

function onPointerMove(aEvent: PointerEvent): void {
  // GT11.4: an active beat-band-edge drag maps the cursor's frequency to beatFreqHalf = |cursor − base|
  // (the band is symmetric in Hz, so either edge sets the same half-width; both edges move).
  if (beatDragRef !== null) {
    const ref_ = beatDragRef
    if (!beatDragMoved && beatDragStart !== null) {
      if (Math.hypot(aEvent.offsetX - beatDragStart.x, aEvent.offsetY - beatDragStart.y) < DRAG_THRESHOLD_PX) return
      beatDragMoved = true
    }
    const tv = cursorToTimeValue(aEvent.offsetX, aEvent.offsetY)
    const voice = props.voices.find((v) => v.id === ref_.voiceId)
    const p = voice?.points[ref_.pointIndex]
    if (tv !== null && p !== undefined) {
      emit('drag-beat-move', { point: ref_, beatFreqHalf: Math.max(0, Math.abs(tv.value - p.baseFreq)) })
    }
    hoverPos.value = null
    return
  }
  // VB2.1: an active balance-corridor-edge drag maps the cursor amplitude to the point's balance,
  // keeping the volume line fixed and the louder-channel sign captured at drag start (VB-D3 A).
  if (balanceDragRef !== null) {
    const ref_ = balanceDragRef
    if (!balanceDragMoved && balanceDragStart !== null) {
      if (Math.hypot(aEvent.offsetX - balanceDragStart.x, aEvent.offsetY - balanceDragStart.y) < DRAG_THRESHOLD_PX) return
      balanceDragMoved = true
    }
    const tv = cursorToTimeValue(aEvent.offsetX, aEvent.offsetY)
    const voice = props.voices.find((v) => v.id === ref_.voiceId)
    const p = voice?.points[ref_.pointIndex]
    if (tv !== null && p !== undefined) {
      emit('drag-balance-move', { point: ref_, balance: balanceEdgeToBalance(pointVolume(p), tv.value, balanceDragSign) })
    }
    hoverPos.value = null
    return
  }
  if (dragRef !== null) {
    // GT10.10: ignore sub-threshold jitter so a plain click stays a click (opens the dialog).
    if (!dragMoved && dragStart !== null) {
      if (Math.hypot(aEvent.offsetX - dragStart.x, aEvent.offsetY - dragStart.y) < DRAG_THRESHOLD_PX) return
      dragMoved = true
      // PM1.1 (PM-D2): the modifier press turned out to be a DRAG, not a multi-select click — select
      // the vertex now (the host resets the multi-selection here, which is the wanted behaviour for
      // a drag), so the inspector follows it exactly like an unmodified drag.
      // MSR-D4: ...but NOT for a group drag — emitting select-point would clear the very
      // multi-selection the group move needs (the host's @select-point → clearMultiSelection).
      if (dragMultiSelect && !dragGroup) {
        dragMultiSelect = false
        emit('select-point', dragRef)
      }
    }
    const tv = cursorToTimeValue(aEvent.offsetX, aEvent.offsetY)
    if (tv !== null) emit('drag-move', { point: dragRef, timeSec: tv.timeSec, value: tv.value })
    hoverPos.value = null // GT3.13: no hover tooltip while actively dragging
    return
  }
  // GT3.17 (owner req. 34): hover hit-test + tooltip run REGARDLESS of point mode (hit-test on the
  // canvas doesn't block seeking; clicks are handled separately).
  const next = pointAtPixel(aEvent.offsetX, aEvent.offsetY)
  const prev = hoverPoint.value
  if (next?.voiceId !== prev?.voiceId || next?.pointIndex !== prev?.pointIndex) {
    hoverPoint.value = next
    scheduleDraw()
  }
  // GT11.4: track the hovered beat-band edge (vertex hover wins) for the resize cursor + highlight.
  const nextEdge = next === null ? (beatEdgeAtPixel(aEvent.offsetX, aEvent.offsetY) ?? balanceEdgeAtPixel(aEvent.offsetX, aEvent.offsetY)) : null
  const prevEdge = hoverEdge.value
  if (nextEdge?.voiceId !== prevEdge?.voiceId || nextEdge?.pointIndex !== prevEdge?.pointIndex || nextEdge?.edge !== prevEdge?.edge) {
    hoverEdge.value = nextEdge
    scheduleDraw()
  }
  // GT11.15 (owner 2026-07-15): the anchor must be set for a beat-band edge too, not just a vertex —
  // the edges are nodes of the same point and were the one hoverable thing with no tooltip. Hence
  // AFTER nextEdge is known: it used to be decided from `next` alone, a few lines up.
  // pcm-viz PCV2.2 (PCV-D5/PCV-D6): a clip capsule (or a hatched segment) under the cursor gets its own
  // tooltip — but ONLY where no vertex and no edge is hit: those win, exactly as before, and a drag never
  // reaches this line (it returned above), so the capsule is never in the way of an edit.
  const nextClip = next === null && nextEdge === null ? clipHitAtPixel(aEvent.offsetX, aEvent.offsetY) : null
  const prevClip = hoverClip.value
  if (nextClip?.voiceId !== prevClip?.voiceId || nextClip?.pointIndex !== prevClip?.pointIndex || nextClip?.refused !== prevClip?.refused) {
    hoverClip.value = nextClip
  }
  hoverPos.value = next !== null || nextEdge !== null || nextClip !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
}

function onPointerUp(aEvent: PointerEvent): void {
  // GT11.4: finish a beat-band-edge drag (commit the transaction = one undo unit). A press-release
  // with no movement opens the point dialog (Beat freq field), mirroring a vertex click.
  if (beatDragRef !== null) {
    const ref_ = beatDragRef
    const moved = beatDragMoved
    beatDragRef = null
    beatDragStart = null
    dragging.value = false
    try { (aEvent.currentTarget as HTMLElement).releasePointerCapture(aEvent.pointerId) } catch { /* ignore */ }
    if (moved) emit('drag-end')
    else { emit('drag-cancel'); emit('edit-point', ref_) }
    return
  }
  // VB2.1: finish a balance-corridor-edge drag (commit = one undo unit). A press-release with no
  // movement opens the point dialog (Balance field), mirroring the beat-edge and vertex behaviour.
  if (balanceDragRef !== null) {
    const ref_ = balanceDragRef
    const moved = balanceDragMoved
    balanceDragRef = null
    balanceDragStart = null
    dragging.value = false
    try { (aEvent.currentTarget as HTMLElement).releasePointerCapture(aEvent.pointerId) } catch { /* ignore */ }
    if (moved) emit('drag-end')
    else { emit('drag-cancel'); emit('edit-point', ref_) }
    return
  }
  if (dragRef === null) return
  const ref_ = dragRef
  const clicked = !dragMoved
  const multiSelect = dragMultiSelect
  const rangeSelect = dragRange
  dragRef = null
  dragStart = null
  dragMultiSelect = false
  dragRange = false
  dragGroup = false
  dragging.value = false
  try { (aEvent.currentTarget as HTMLElement).releasePointerCapture(aEvent.pointerId) } catch { /* ignore */ }
  if (clicked) {
    // GT10.10 (owner req. 55): a press-release without movement is a CLICK — cancel the (empty)
    // drag transaction and open the point dialog.
    emit('drag-cancel')
    // PM1.1 (PM-D1): ...unless the click carried Ctrl/Shift — then it accumulates the multi-selection
    // (the point mode's gesture, now on the plain graph). The unmodified click still opens the
    // inspector, so the dialog is not lost: a modified one used to open it too, redundantly.
    // MSR-D1: Shift selects the range anchor..this; Ctrl toggles just this point.
    if (multiSelect) {
      if (rangeSelect) emit('range-multi-select', ref_)
      else emit('toggle-multi-select', ref_)
    } else emit('edit-point', ref_)
    return
  }
  emit('drag-end')
}

/**
 * JPI4.1 (F-0003, второй симптом): жест ПРЕРВАЛИ — браузер отобрал указатель (pointercancel /
 * lostpointercapture без pointerup) или дорожка уходит из-под курсора прямо во время драга.
 *
 * Измерено 2026-08-05: без этого «drag BEGIN» оставался без пары, транзакция модели висела ОТКРЫТОЙ,
 * и каждое движение журнала после этого отказывало МОЛЧА — у undo, redo и rollbackToCursor первой
 * строкой стоит `if (m.inTransaction) return`. Ровно то, на что жаловался владелец: «при откате
 * график не менялся с первого раза, а только со второго» (второй раз работал потому, что следующий
 * жест закрывал осиротевшую транзакцию собой).
 *
 * Уже сделанное движение ФИКСИРУЕТСЯ, а не отменяется: оно на экране и в модели, а молчаливый откат
 * видимого изменения — это ровно тот класс потерь, из которого выросла вся эта фича. Нажатие без
 * движения отменяется, как обычный клик.
 */
function finishInterruptedDrag(): void {
  if (dragRef === null && beatDragRef === null && balanceDragRef === null) return
  const moved = dragMoved || beatDragMoved || balanceDragMoved
  dragRef = null
  dragStart = null
  dragMoved = false
  dragMultiSelect = false
  dragRange = false
  dragGroup = false
  beatDragRef = null
  beatDragStart = null
  beatDragMoved = false
  balanceDragRef = null
  balanceDragStart = null
  balanceDragMoved = false
  dragging.value = false
  // Раздельно, а не тернарником в аргументе: у emit перегрузки на каждое событие.
  if (moved) emit('drag-end')
  else emit('drag-cancel')
}

function onPointerLeave(): void {
  if (hoverPoint.value !== null) { hoverPoint.value = null; scheduleDraw() }
  if (hoverEdge.value !== null) { hoverEdge.value = null; scheduleDraw() } // GT11.4
  hoverClip.value = null // PCV2.2
  hoverPos.value = null
}

// GT3.13 (owner req. 25): tooltip data for the hovered vertex — voice name, time, base/beat freq,
// L/R volumes, and derived Volume/Balance (GT-D6). GT3.19 (owner req. 39): a name header + rows of
// {label, value} rendered as a two-column grid (labels | values, both left-aligned).
interface TooltipRow { readonly label: string; readonly value: string }

/**
 * pcm-viz PCV2.2 (PCV-D6): the tooltip over a clip capsule — file, launch, how long it sounds of how long
 * the segment is, truncated or not, volume L/R at the launch, the clip's centroid (PCV2.3). Over a
 * hatched segment — the engine's refusal and its reason. Both read the store NOW, so a summary arriving
 * under a motionless cursor changes the text.
 */
function clipHoverTooltip(hc: ClipHoverRef): { name: string; rows: TooltipRow[] } | null {
  const voice = props.voices.find((v) => v.id === hc.voiceId)
  if (voice === undefined || voice.audioFilePath === '') return null
  const entry = clipStore.entry(voice.audioFilePath)
  const name = voice.description.trim() !== '' ? voice.description : `#${voice.id}`
  const fileRow: TooltipRow = { label: t('audio.gtrackClipFile'), value: voice.audioFilePath.split(/[\\/]/).pop() ?? voice.audioFilePath }
  const pointRow: TooltipRow = { label: t('audio.gtrackPointLabel'), value: `${hc.pointIndex + 1}/${voice.points.length}` }
  if (entry?.state === 'refused') {
    return { name, rows: [fileRow, pointRow, { label: t('audio.gtrackClipLabel'), value: t('audio.gtrackClipRefusedValue', { reason: entry.reason }) }] }
  }
  if (entry?.state !== 'ready') return null
  const clipSec = clipShapeOf(entry.summary).durationSec
  const launch = pcmClipLaunches(voice.points, clipSec).find((l) => l.pointIndex === hc.pointIndex)
  if (launch === undefined) return null
  const play = formatClipSec(launch.playSec)
  const sounds = Number.isFinite(launch.entrySec)
    ? t('audio.gtrackClipSoundsOf', { play, entry: formatClipSec(launch.entrySec) })
    : t('audio.gtrackClipSoundsToEnd', { play })
  return {
    name,
    rows: [
      fileRow,
      pointRow,
      { label: t('audio.gtrackClipSounds'), value: sounds },
      {
        label: t('audio.gtrackClipTruncated'),
        value: launch.truncated ? t('audio.gtrackClipTruncatedYes', { clip: formatClipSec(clipSec) }) : t('audio.gtrackClipTruncatedNo'),
      },
      { label: 'L/R', value: `${launch.volLStart.toFixed(3)} / ${launch.volRStart.toFixed(3)}` },
      // PCV2.3 (PCV-D6, PCV-D8): the clip's centroid — the number behind the fill colour; null = silence.
      {
        label: t('audio.gtrackClipCentroid'),
        value: entry.summary.centroidHz === null || entry.summary.centroidHz === undefined
          ? t('audio.gtrackClipSilence')
          : t('audio.gtrackClipCentroidValue', { hz: formatCentroidHz(entry.summary.centroidHz) }),
      },
    ],
  }
}

const hoverTooltip = computed<{ name: string; rows: TooltipRow[] } | null>(() => {
  // GT11.15 (owner 2026-07-15): a hovered beat-band edge describes the SAME point as a vertex does —
  // it is drawn at base ± beat/2 of it — so it gets the same readout. Vertex still wins when both are
  // under the cursor, matching the hit-test order in onPointerMove.
  const hp = hoverPoint.value ?? hoverEdge.value
  if (hp === null) return hoverClip.value !== null ? clipHoverTooltip(hoverClip.value) : null
  const voice = props.voices.find((v) => v.id === hp.voiceId)
  const p = voice?.points[hp.pointIndex]
  if (voice === undefined || p === undefined) return null
  const name = voice.description.trim() !== '' ? voice.description : `#${voice.id}`
  const rows: TooltipRow[] = [
    // PS-D3 (owner req 2): «#серийник позиция/всего» — опознание точки прямо на канве. Строка
    // безопасна для драг-харнесса: canvas-drag ищет по образцам времени (\d+:\d\d) и «Hz».
    {
      label: t('audio.gtrackPointLabel'),
      value: `${p.serial !== undefined ? `#${p.serial} ` : ''}${hp.pointIndex + 1}/${voice.points.length}`,
    },
    { label: t('audio.gtrackPointTime'), value: formatTimeSec(p.timeSec) },
    { label: t('audio.gtrackPointBase'), value: `${p.baseFreq.toFixed(1)} Hz` },
    { label: t('audio.gtrackPointBeat'), value: `${pointBeatFreq(p).toFixed(1)} Hz` },
    { label: 'L/R', value: `${p.volL.toFixed(3)} / ${p.volR.toFixed(3)}` },
    { label: t('audio.gtrackMode_volume'), value: pointVolume(p).toFixed(2) },
  ]
  if (!voice.mono) rows.push({ label: t('audio.gtrackMode_balance'), value: pointBalance(p).toFixed(2) })
  return { name, rows }
})

function onClick(aEvent: MouseEvent): void {
  // GT10.10: Ctrl-clicks are edit gestures (drag vertex / add node), never a seek.
  // PM1.1 (PM-D1/PM-D3): Shift joins them — a Shift-click on a vertex has already toggled the
  // multi-selection on pointerup, and the browser's trailing click must neither open the inspector on
  // top of it nor (when a Shift-drag was released over empty space) jump the playhead there.
  if (aEvent.ctrlKey || aEvent.metaKey || aEvent.shiftKey) return
  // GT10.25 (owner req. 74): a single click on a vertex opens its dialog.
  // SK2.3 (seek-any-graph, SK-D4): `hasData` gates ONLY this hit-test now. It used to return from
  // the whole handler, so a click on an EMPTY lane (just added, no voices yet) was silently dead —
  // the same hole as the overall graphs' seekable gate, seen from the other side: there is no vertex
  // to hit there, but the time axis is the very same one, and the owner's rule is «a click on ANY
  // graph moves the playhead». Seeking needs a time axis, not data: `durationSec > 0` below.
  // new-project NP7.11 (NP-D38, владелец: «клик по существующей точке должен быть таким же как и в
  // обычном режиме»): попадание в вершину проверяется ДО ветки Free Hand и режима не спрашивает —
  // вершина выделяется и открывает «Свойства точки» в любом режиме. NP6.2 ставил режим выше этой
  // проверки, и клик по подсвеченной вершине уходил в добавление нового узла.
  const hit = hasData.value ? pointAtPixel(aEvent.offsetX, aEvent.offsetY) : null
  if (hit !== null) {
    emit('edit-point', hit)
    return
  }
  // new-project NP6.2 (NP-D14, владелец п.4/п.12: «одиночный клик = новая точка») — клик по
  // ПУСТОМУ месту графика. Ветка стоит ПОСЛЕ модификаторов и вершины и ПЕРЕД seek:
  //  * после модификаторов — Ctrl/Shift-жесты режимом не меняются вовсе (их ветки в onPointerDown
  //    не тронуты, а здесь они как и прежде уходят возвратом выше);
  //  * после вершины — NP-D38 (см. выше): «панель точки не открывается» из NP-D14 относится к
  //    пустому месту, а не к клику по точке;
  //  * перед seek — NP-D14 требует, чтобы seek по пустому месту в режиме был подавлен. Поэтому
  //    возврат здесь БЕЗУСЛОВНЫЙ: даже когда цели не нашлось, клик в режиме не должен
  //    «провалиться» в перемещение позиции.
  if (props.freeHand) {
    // Годность абсциссы спрашивается тем же `xFraction`, каким её спрашивает seek ниже: клик по полю
    // осей жестом не является, а `cursorToTimeValue` сам по себе этого не скажет — он ЗАЖИМАЕТ долю
    // в [0,1] и на клик левее графика ответил бы началом видимого окна.
    if (xFraction(aEvent) !== null) {
      const tv = cursorToTimeValue(aEvent.offsetX, aEvent.offsetY)
      const voiceId = tv === null ? null : freeHandTargetVoice(aEvent.offsetY, tv.timeSec)
      if (tv !== null && voiceId !== null) emit('free-hand-point', { voiceId, timeSec: tv.timeSec, value: tv.value })
    }
    return
  }
  // GT10.32 (revised 2026-07-12): a click on EMPTY space DOES move the playhead (owner wants the
  // position cursor to follow the click). Keyboard arrows also seek (seekBy).
  if (props.seekable !== true || props.durationSec <= 0) return
  const f = xFraction(aEvent)
  if (f === null) return
  emit('seek', Math.max(0, Math.min(props.durationSec, fractionToTime(f, view.value))))
}

// GT3.6: the voice whose curve is nearest to a canvas pixel (linear interpolation of the mode
// value between surrounding points), within a vertical threshold. Approximate for balance/volume
// (lerp of derived values) — fine for hit-testing.
const CURVE_HIT_PX = 14
// GT11.18: max screen step between samples of a curve segment on a non-linear axis (see lineToSampled).
const CURVE_SAMPLE_PX = 3
function voiceCurveAtPixel(offsetX: number, offsetY: number): { voiceId: number; timeSec: number } | null {
  const rect = plotRect()
  if (rect === null || !hasData.value) return null
  const { plotX, plotY, plotW, plotH } = rect
  const fx = (offsetX - plotX) / plotW
  if (fx < 0 || fx > 1) return null
  const timeSec = fractionToTime(fx, view.value)
  const ax = axis.value
  let best: number | null = null
  let bestDist = CURVE_HIT_PX
  for (const voice of props.voices) {
    const pts = voice.points
    if (pts.length < 2 || !voicePlottedInMode(voice, props.mode)) continue
    if (timeSec <= pts[0]!.timeSec || timeSec >= pts[pts.length - 1]!.timeSec) continue
    let seg = -1
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (timeSec >= pts[i]!.timeSec && timeSec <= pts[i + 1]!.timeSec) { seg = i; break }
    }
    if (seg < 0) continue
    const a = pts[seg]!
    const b = pts[seg + 1]!
    const span = b.timeSec - a.timeSec
    const f = span > 0 ? (timeSec - a.timeSec) / span : 0
    const v = pointValue(a, props.mode) + f * (pointValue(b, props.mode) - pointValue(a, props.mode))
    const y = valueUnitToY(plotY, plotH, valueToUnit(v, ax))
    const dist = Math.abs(y - offsetY)
    if (dist <= bestDist) {
      bestDist = dist
      best = voice.id
    }
  }
  return best === null ? null : { voiceId: best, timeSec }
}

/**
 * new-project NP6.2 (NP-D14): ЦЕЛЬ клика в режиме Free Hand — «кривая под курсором
 * (`voiceCurveAtPixel` БЕЗ ограничения `[first,last]`), иначе кривая единственного/первого голоса
 * дорожки в режиме той полосы, куда кликнули».
 *
 * ОТДЕЛЬНАЯ ФУНКЦИЯ, А НЕ ФЛАГ У `voiceCurveAtPixel`. Та отвечает Ctrl-жесту «добавить узел на
 * кривой» и обязана молчать там, где кривой нет: её отказ за пределами `[first,last]` — не
 * недосмотр, а её работа. Здесь вопрос другой: за последней точкой жест ДОБАВЛЯЕТ точку в конец, а
 * левее первой — внятно отказывает, и оба ответа требуют, чтобы цель нашлась. Снятие ограничения
 * прямо в той функции поменяло бы поведение Ctrl-ветки — то самое, чего NP-D14 запрещает касаться.
 *
 * Пиксели считаются здесь (геометрия канвы — дело компонента), ВЫБОР делает чистое правило.
 */
function freeHandTargetVoice(offsetY: number, timeSec: number): number | null {
  const rect = plotRect()
  if (rect === null) return null
  const { plotY, plotH } = rect
  const ax = axis.value
  // PCV-D17: an unplotted voice is not a candidate — the picker's fallback (first candidate) would
  // otherwise hand a click on an empty frequency graph to a PCM voice and give it a 0 Hz carrier point.
  const candidates = props.voices.filter((voice) => voicePlottedInMode(voice, props.mode)).map((voice) => {
    const point = curvePointAt(voice.points, timeSec)
    return {
      voiceId: voice.id,
      y: point === null ? null : valueUnitToY(plotY, plotH, valueToUnit(pointValue(point, props.mode), ax)),
    }
  })
  return pickFreeHandTarget(candidates, offsetY, CURVE_HIT_PX)
}

// Audacity-style keyboard nav (parity with the waveform lane), exposed for AudioPage delegation.
const SEEK_STEP_SEC = 1
function followPlayhead(aSec: number): void {
  view.value = revealSec(view.value, aSec, viewAxisSec())
}
function seekBy(aDeltaSec: number): void {
  const from = props.playheadSec ?? view.value.startSec
  const next = Math.max(0, Math.min(props.durationSec, from + aDeltaSec))
  emit('seek', next)
  followPlayhead(next)
}
function handleNavKey(aEvent: KeyboardEvent): void {
  if (!hasData.value) return
  const span = view.value.endSec - view.value.startSec
  const axis = viewAxisSec()
  switch (aEvent.key) {
    case 'Home':
      view.value = panWindow(view.value, -axis - span, axis)
      break
    case 'End':
      view.value = panWindow(view.value, axis + span, axis)
      break
    case 'ArrowLeft':
      if (aEvent.altKey) view.value = panWindow(view.value, -0.15 * span, axis)
      else seekBy(-SEEK_STEP_SEC)
      break
    case 'ArrowRight':
      if (aEvent.altKey) view.value = panWindow(view.value, 0.15 * span, axis)
      else seekBy(SEEK_STEP_SEC)
      break
    default:
      return
  }
  aEvent.preventDefault()
}
defineExpose({ handleNavKey })

watch(() => props.durationSec, (dur) => {
  if (dur > 0 && (shared === null || shared.view.value === null)) view.value = fullWindow(dur)
  scheduleDraw()
})
watch(view, () => scheduleDrawAll(), { deep: true })
watch(() => shared?.selection.value, () => scheduleDraw(), { deep: true })
watch(() => props.mode, () => scheduleDraw())
watch(() => props.voices, () => scheduleDraw(), { deep: true })
watch(() => props.playheadSec, () => scheduleDrawPlayhead())
watch(() => props.selection, (sel) => {
  // GT3.10 crossover: while dragging, the composable re-homes the point (new index) and updates
  // the selection — keep the local drag reference following the same point.
  if (dragRef !== null && sel !== null && sel.voiceId === dragRef.voiceId) {
    dragRef = { voiceId: sel.voiceId, pointIndex: sel.pointIndex }
  }
  scheduleDraw()
})
watch(() => props.multiSelected, () => scheduleDraw())
watch(() => props.inlineUnderlay, () => scheduleDraw())
// TS-D4 fix (owner 2026-07-21): the canvas is imperative — a prop that only feeds draw() repaints
// NOTHING unless it is watched here. baseScaleMode (log <-> linear axis) and the two band toggles
// were missing, so switching the base scale looked like a dead control: the axis computed changed,
// the pixels did not, and the lane only caught up on the next unrelated redraw (pan/zoom/edit).
watch(() => props.baseScaleMode, () => scheduleDraw())
watch(() => props.showBeatBand, () => scheduleDraw())
watch(() => props.showBalanceBand, () => scheduleDraw())
watch(() => props.showClipBand, () => scheduleDraw())
// pcm-viz PCV2.3 (PCV-D8): the project's timbre scale — a new clip's summary arriving elsewhere in the
// project can move the range and recolour every capsule here. Watched by value, not identity: the host's
// computed hands a fresh object on every recompute.
watch(() => (props.clipTimbre === null ? '' : `${props.clipTimbre.loHz}|${props.clipTimbre.hiHz}`), () => scheduleDraw())
// pcm-viz PCV2.1 (PCV-D14): ask for the summaries this graph needs — lazily, here and not in draw()
// (the store writes its reactive map; draw only reads it). A path already asked for costs nothing.
watch(() => clipPaths.value.join('\n'), () => {
  for (const path of clipPaths.value) clipStore.request(path)
}, { immediate: true })
// A summary arriving (or replaced by a new revision) repaints: draw() reads the store outside any effect.
watch(() => clipPaths.value.map((path) => clipStore.entry(path)), () => scheduleDraw())

onMounted(() => {
  trackMount(`GTrackView[${props.mode}]`)
  if (typeof ResizeObserver !== 'undefined' && canvasEl.value !== null) {
    resizeObserver = new ResizeObserver(() => {
      if (skipWhileHidden()) return
      scheduleDrawAll()
    })
    resizeObserver.observe(canvasEl.value)
  }
  if (props.durationSec > 0 && (shared === null || shared.view.value === null)) {
    view.value = fullWindow(props.durationSec)
  }
  scheduleDrawAll()
})

onBeforeUnmount(() => {
  // JPI4.1: дорожка уходит — если жест ещё открыт, pointerup ей уже не достанется никогда.
  finishInterruptedDrag()
  trackUnmount(`GTrackView[${props.mode}]`)
  if (renderFrameId !== 0) cancelAnimationFrame(renderFrameId)
  if (overlayFrameId !== 0) cancelAnimationFrame(overlayFrameId)
  resizeObserver?.disconnect()
})
</script>

<style scoped>
.gtrack-view {
  background: #0f172a;
  display: flex;
  flex-direction: column;
  min-height: 60px;
  overflow: hidden;
  position: relative;
  width: 100%;
}

/* GT4.2: with an inline underlay behind, the lane root is transparent so the plot-area hole
   (punched in the canvas) reveals the solo audio layer; the canvas keeps the axis gutters opaque. */
.gtrack-view--underlay {
  background: transparent;
}

.gtrack-view__canvas {
  display: block;
  /* GT10.34 (owner 2026-07-12): flex-basis 0 (not auto) so the canvas fills the lane by GROWTH and
     ignores its own intrinsic (attribute) height. With flex-basis:auto the canvas was laid out at
     its bitmap height and overflowed the lane; overflow:hidden then clipped the bottom margin, so
     value=min vertices (curve along the lane's bottom edge) showed only half. Stays in flow, so
     width:100% + the curve render are unaffected. */
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
}

/* Playhead overlay: same rect as the body canvas (the canvas is the only in-flow child, so inset:0
   of the position:relative root matches it), transparent, and click-through to the body canvas. */
.gtrack-view__overlay {
  height: 100%;
  left: 0;
  pointer-events: none;
  position: absolute;
  top: 0;
  width: 100%;
}

.gtrack-view__canvas--seekable {
  cursor: pointer;
}

/* GT3.1 / GT3.20 (owner req. 40): over an editable vertex in select mode use the pointing-hand
   cursor — its hotspot is the fingertip (at the node) while the hand body sits down-right, off the
   node, so the point stays visible while hovering and dragging (unlike grab, whose centered hotspot
   covered it). */
.gtrack-view__canvas--point {
  cursor: pointer;
}

/* GT11.4 / VB2.1: over a draggable value-axis edge (beat band in Base mode, balance corridor in
   Volume mode) — vertical resize. */
.gtrack-view__canvas--value-edge {
  cursor: ns-resize;
}

.gtrack-view__label-overlay {
  background: rgba(15, 23, 42, 0.5);
  border-radius: 3px;
  color: #e2e8f0;
  font-size: 12px;
  font-weight: 700;
  left: 50px;
  padding: 0 4px;
  pointer-events: none;
  position: absolute;
  top: 4px;
  z-index: 4;
}

/* ME1.1 (ME-D1): the hide-eye's corner — the same geometry the solo wave/spectrum graphs use
   (.waveform-view__actions), so the eye sits in one place across every graph of a track. */
.gtrack-view__actions {
  display: flex;
  gap: 2px;
  position: absolute;
  right: 4px;
  top: 2px;
  z-index: 5;
}

/* The FIRST graph of the stack carries the time ruler along its top edge (AXIS_TIME_MARGIN = 18px),
   and at top:2px the button sat on the ruler, hiding its last label. There it drops below the band.
   Waveform/spectrogram never hit this: their sub-lanes draw no top ruler. */
.gtrack-view__actions--under-axis {
  top: 20px;
}

.gtrack-view__actions .q-btn {
  color: #cbd5e1;
  opacity: 0.6;
}

.gtrack-view__actions .q-btn:hover {
  opacity: 1;
}

/* GT3.18 (GT-D20): the accent stripe is gone with its element (GD3.1/GD-D5) — GraphDragBar draws it
   now, at the same z-index 6 and in the same colour, with dots and a grip. */

/* GT3.7: "generated" badge for a lane containing a preparse (locked) voice. */
.gtrack-view__no-plot {
  color: #94a3b8;
  font-size: 12px;
  left: 50%;
  pointer-events: none;
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  white-space: nowrap;
}
.gtrack-view__badge {
  background: rgba(251, 191, 36, 0.18);
  border: 1px solid rgba(251, 191, 36, 0.5);
  border-radius: 3px;
  color: #fbbf24;
  font-size: 10px;
  font-weight: 700;
  left: 50px;
  letter-spacing: 0.02em;
  padding: 0 4px;
  pointer-events: none;
  position: absolute;
  top: 22px;
  z-index: 4;
}

/* SI1.1/SI4.1 (SI-D4/SI-D5): .gtrack-view__side-actions and .gtrack-view__grip are gone with their
   elements — every lane action lives in the track bar now (TracksPanel), the drag handle among them
   as .tracks-panel__gtrack-header-stripe--grip. */

/* GT3.13: hover-a-vertex tooltip (multi-line — voice, time, frequencies, volumes).
   GT3.17: teleported to <body>, position:fixed in viewport coords, above every lane/panel. */
/* TT2.3: the box itself (background, border, radius, colour, padding, fixed positioning, z-index and
   pointer-events) now comes from AppTooltip, so every tooltip in the app looks the same — the local
   copies of those values are gone. Only the width cap is still ours; see the global block below for
   why it cannot live here. */

/* GT3.19: two-column tooltip (labels | values, both left-aligned). */
.gtrack-view__tooltip-name {
  font-weight: 700;
  margin-bottom: 3px;
}

.gtrack-view__tooltip-grid {
  column-gap: 10px;
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  row-gap: 1px;
}

/* TT2.7: AppTooltip's dark plate has luminance to spare, so the label/value split is carried by
   colour again and the old font-weight crutch is gone (on the grey plate there was only ~6:1 in
   total, all of it needed for legibility). Labels ~5.7:1, values ~11.9:1 — both readable, plainly
   distinct.
   Dim via AppTooltip's variable, NOT `opacity` (owner 2026-07-15: the labels "blurred, as if
   semibold"): an opacity < 1 composites the text into its own layer and loses Windows' subpixel
   antialiasing, so the glyphs soften and read heavier beside un-dimmed text. And not a local hex
   either — that is what rotted when the plate changed under it. The variable is the one thing that
   is neither. tabular-nums stays: it stops the value column jittering as digits change. */
.gtrack-view__tooltip-label {
  color: var(--app-tooltip-fg-dim);
  text-align: left;
}

.gtrack-view__tooltip-value {
  font-variant-numeric: tabular-nums;
  text-align: left;
}
</style>

<!-- TT2.3: AppTooltip renders the tooltip box and teleports it to <body>, so it is not a descendant
     of this component and carries no scope attribute — a `scoped` rule can never match it. The inner
     rows above are slot content, compiled in THIS component's scope, so they stay scoped as before.
     Only the width cap has to be global: without it a long voice name would stretch the tooltip out
     to Quasar's 95vw default. -->
<style>
.gtrack-view__tooltip {
  max-width: 260px;
}
</style>
