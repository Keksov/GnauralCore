<template>
  <div class="waveform-view" :style="rootStyle">
    <canvas
      ref="canvasEl"
      class="waveform-view__canvas"
      role="img"
      :aria-label="t('audio.waveformCanvasLabel')"
      :class="{ 'waveform-view__canvas--seekable': seekable }"
      @wheel.prevent="onWheel"
      @click="onClick"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
    />
    <!-- Playhead overlay (2026-07-16): the moving cursor lives on its own canvas so playback repaints
         only a thin line, never the waveform body. pointer-events:none so clicks reach the body. -->
    <canvas ref="overlayEl" class="waveform-view__overlay" aria-hidden="true" />
    <span v-if="label" class="waveform-view__label-overlay">{{ label }}</span>
    <div
      v-if="stallState !== null"
      class="waveform-view__stall"
      :class="{ 'waveform-view__stall--stopped': stallState === 'stopped' }"
      role="alert"
      :data-render-stall-place="stallState"
      @click="openStall"
    >
      {{ stallText }}
    </div>
    <!-- graph-dragbars GD3.1 (GD-D7): the SF28.4 six-dot `drag_indicator` grip is GONE, and with it
         the 'reorder-grip' emit and the .waveform-view__side-actions column that held it. The handle
         every graph carries now is the colour stripe down its left edge (GraphDragBar), rendered by
         TracksPanel over the graph — the same move SI1.1 made for the lane grip. The gesture behind
         the old icon never worked (owner 2026-09-04: «у волны и спектра он не работает»); it is
         replaced rather than repaired. -->
    <!-- SF27: per-track colour/scale gear, top-right. WS1.2 (WS-D6): the OVERALL wave stack turns
         it off — its gear moved to the group's title bar (owner req 1). The gtrack lanes keep it:
         there it opens the lane's own settings, not the waveform's. -->
    <!-- lane-solo-eye LS5.1 (owner 2026-08-14): the hide-eye moved here from the LEFT column
         (side-actions) to sit next to the gear, exactly like the eye in a track's header bar. The
         OVERALL wave/spectrum stacks pass :show-hide-eye="false" — their per-channel eye lives in
         the group's title bar (LS-D9); the gtrack solo sub-lanes keep it here. -->
    <div v-if="showSettingsGear || showHideEye" class="waveform-view__actions">
      <q-btn
        v-if="showHideEye"
        dense flat round size="xs"
        icon="visibility_off"
        :aria-label="t('audio.trackHide')"
        @click.stop="emit('hide', $event)"
      >
        <app-tooltip>{{ t('audio.trackHide') }}</app-tooltip>
      </q-btn>
      <q-btn
        v-if="showSettingsGear"
        dense flat round size="xs"
        icon="settings"
        :aria-label="t('audio.waveformStyle')"
        @click.stop="emit('open-settings')"
      >
        <app-tooltip>{{ t('audio.waveformStyle') }}</app-tooltip>
      </q-btn>
    </div>
    <!-- SF24.1: readout at the cursor (time + amplitude + dBFS).
         TT2.10 (owner 2026-07-15): this one was MISSED by the TT2.4 sweep and still had the old
         hand-rolled box — it sat at +12/+12 from the pointer, i.e. straight under the arrow glyph,
         with no clamping at all. Same treatment as the spectrogram readout: AppTooltip owns the box
         and the placement; role="status" stays, since this is a live readout, not a plain hint. -->
    <app-tooltip
      :at="hoverAnchor"
      class="waveform-view__tooltip"
      role="status"
    >
      {{ hoverText }}
    </app-tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { useI18n } from 'vue-i18n'
import { useRenderStallPlace } from '../composables/render-stall-state'

import type { SpectrogramAnalysisParams } from '../protocol'
import AppTooltip from '@tooltip/AppTooltip.vue'

import { useSpectrogram } from '../composables/use-spectrogram'
import { resynthDiag } from '../composables/resynth-diag'
import { amplitudeToDb, type AudioPeak } from '../composables/audio-model'
import { peaksToColumns, WAVEFORM_DB_FLOOR, type WaveformScale } from '../composables/waveform-render'
import {
  createStaleTicker,
  drawStaleBands,
  mergeBands,
  type StaleBand,
} from '../composables/spectrogram-stale'
import {
  formatTimeSec,
  timeAxisTicksWithMinor,
} from '../composables/spectrogram-axes'
import {
  audioSpanInWindow,
  fractionToTime,
  fullWindow,
  panWindow,
  timeToFraction,
  zoomWindow,
  type AudioSpan,
  type SpectrogramSelection,
  type TimeWindow,
} from '../composables/spectrogram-viewport'

// SF22.2 + SF24.1: an Audacity-style waveform track. The peaks come from the BACKEND (the
// worker's get-peaks over the same decoded PCM as the spectrogram — variant A), so the client
// holds no authoritative audio. It reuses the SHARED time window / selection (provide/inject)
// so it stays frame-aligned with the spectrogram tracks.

interface Props {
  filePath: string | null
  /** SF24.1 fix: open with the SAME analysis params as the spectrogram track for this channel
      so the backend REUSES one analysis (peaks + tiles from it) instead of opening a separate
      one that would push past the analysis cache cap and evict others. */
  analysis?: SpectrogramAnalysisParams
  /** Channel to draw (0 = L / mono, 1 = R). */
  channel?: number
  /** Amplitude scale: linear (-1..1) or dBFS. */
  scale?: WaveformScale
  /** SF23.2: waveform colour. */
  color?: string
  label?: string
  height?: number
  playheadSec?: number | null
  seekable?: boolean
  showTimeAxisTop?: boolean
  showTimeAxisBottom?: boolean
  /** GT4.1/GT4.3 (GT-D17): for a .gnaural source, analyze a SOLO render of just these voice ids
      (all others muted). Omitted/empty = the full mix. Changing it re-opens the analysis. */
  soloVoiceIds?: readonly number[]
  /** GT7.4-R2 (owner 2026-07-13): bump to force a fresh re-open for the SAME file (after a Save). */
  reloadKey?: number
  /** WS1.2 (WS-D6): show the per-track settings gear. The OVERALL wave stack passes false — its
      gear moved to the group's title bar (owner req 1); the gtrack lanes pass nothing and keep it.
      The default MUST come from withDefaults: an absent type-only boolean casts to false, which
      would silently strip the lanes' gear. Mirrors SpectrogramView's GT10.3 prop, inverted. */
  showSettingsGear?: boolean
  /** lane-solo-eye LS4.1 (req 4): show the hide-eye drawn ON the graph. The overall stacks pass
      false — their eye lives in the group title bar now. Same withDefaults rule as the gear above:
      an absent type-only boolean would cast to false and silently strip the sub-lanes' eye. */
  showHideEye?: boolean
}
const props = withDefaults(defineProps<Props>(), {
  channel: 0,
  scale: 'linear',
  color: '#67e8f9',
  playheadSec: null,
  seekable: false,
  showTimeAxisTop: false,
  showTimeAxisBottom: false,
  showSettingsGear: true,
  showHideEye: true,
})
const emit = defineEmits<{
  (event: 'seek', sec: number): void
  (event: 'open-settings'): void
  (event: 'hide', mouseEvent: Event): void
  // GD3.1 (GD-D7): 'reorder-grip' is gone with the icon that emitted it — reordering is the drag bar's.
}>()

interface SpectrogramSharedState {
  readonly view: import('vue').Ref<TimeWindow | null>
  readonly selection: import('vue').Ref<SpectrogramSelection | null>
  readonly commitSeq: import('vue').Ref<number>
  /** IR7.4: the stretches the last Save touched, as the panel's optimistic estimate. */
  readonly editWindows?: import('vue').Ref<readonly { startSec: number; endSec: number }[]>
  /** new-project NP7.11 (NP-D39): the time axis length while Free Hand continues it past the end of
   *  the schedule; null/absent = bound the view by this graph's own duration (see GTrackView). */
  readonly axisSec?: { readonly value: number | null }
}
const shared = inject<SpectrogramSharedState | null>('spectrogramShared', null)
const { t } = useI18n()

const canvasEl = ref<HTMLCanvasElement | null>(null)
const overlayEl = ref<HTMLCanvasElement | null>(null)
// SF24.1: the waveform opens its own (lazy) backend analysis just to pull peaks; the decode is
// shared with the spectrogram's analysis (SF11.7), so this only adds a peak query, not a decode.
const spec = useSpectrogram({ refetchDebounceMs: 200, diagLabel: 'wave' })
// score-levels-wait SLW1.6 (SLW-D13, D15): «рендер завис» / «остановлено» в рамке этого графика (решение владельца
// 2026-12-17); щелчок открывает единый диалог; `cleared` своего ключа или «Перерисовать всё» файла — одно повторное
// открытие тем же путём, что перезагрузка по reloadKey.
const stallPlace = useRenderStallPlace({
  filePath: () => props.filePath,
  soloVoiceIds: () => props.soloVoiceIds,
  failure: () => spec.errorFailure.value,
  loading: () => spec.loading.value || spec.preparing.value,
  reopen: () => { void openForFile(props.filePath, true) },
})
const stallState = stallPlace.state
const openStall = stallPlace.open
const stallText = computed(() => (stallState.value === 'stopped'
  ? t('audio.renderStallPlaceStopped')
  : stallState.value === 'retrying' ? t('audio.renderStallPlaceRetrying') : ''))

const AXIS_MARGIN = { left: 46, right: 8 }
const AXIS_TIME_MARGIN = 18
const AXIS_PLAIN_MARGIN = 6
const marginTop = (): number => (props.showTimeAxisTop ? AXIS_TIME_MARGIN : AXIS_PLAIN_MARGIN)
const marginBottom = (): number => (props.showTimeAxisBottom ? AXIS_TIME_MARGIN : AXIS_PLAIN_MARGIN)

const durationSec = computed(() => spec.analysis.value?.durationSec ?? 0)
const hasAudio = computed(() => durationSec.value > 0)
/** NP7.11 (NP-D39): the bound for moving the VIEW; seeking stays bounded by the audio itself. */
function viewAxisSec(): number {
  return shared?.axisSec?.value ?? durationSec.value
}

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

// One source of truth for the plot rect + time window, shared by the body draw() and the playhead
// overlay so the two stacked canvases stay aligned.
function plotGeometry(cssW: number, cssH: number) {
  const plotX = AXIS_MARGIN.left
  const plotY = marginTop()
  const plotW = Math.max(1, cssW - AXIS_MARGIN.left - AXIS_MARGIN.right)
  const plotH = Math.max(1, cssH - marginTop() - marginBottom())
  const win = view.value
  return { plotX, plotY, plotW, plotH, win }
}

function plotWidthPx(canvas: HTMLCanvasElement): number {
  return Math.max(1, Math.floor(canvas.clientWidth) - AXIS_MARGIN.left - AXIS_MARGIN.right)
}

// SF24.1: peak columns are fetched from the backend and cached by (view + size + scale). A
// playhead-only redraw reuses the cache; a view/size/scale change triggers a debounced refetch.
let cacheSig = ''
let cacheRaw: AudioPeak[] = []
let cacheColumns = peaksToColumns([], 'linear')
// NP7.11 (NP-D39): WHERE in the window the cached peaks sit. A window reaching past the end of the
// audio (Free Hand's margin) has audio under only part of it — see audioSpanInWindow.
let cacheSpan: AudioSpan | null = null
let fetchTimer: ReturnType<typeof setTimeout> | null = null

function plotWidthNow(): number {
  const canvas = canvasEl.value
  return canvas === null ? 1 : plotWidthPx(canvas)
}

async function fetchColumns(): Promise<void> {
  if (!hasAudio.value) {
    cacheRaw = []
    cacheColumns = []
    cacheSpan = null
    return
  }
  const win = view.value
  const plotW = plotWidthNow()
  const sig = `${win.startSec}|${win.endSec}|${plotW}|${props.channel}|${durationSec.value}`
  if (sig === cacheSig && cacheRaw.length > 0) {
    cacheColumns = peaksToColumns(cacheRaw, props.scale) // scale-only change: reuse raw peaks
    return
  }
  const span = audioSpanInWindow(win, durationSec.value, plotW)
  const peaks = span === null ? [] : await spec.getPeaks(span.startSec, span.endSec, span.columns)
  // Ignore a stale response (the view moved on while we awaited).
  if (`${view.value.startSec}|${view.value.endSec}|${plotWidthNow()}|${props.channel}|${durationSec.value}` !== sig) return
  cacheRaw = peaks
  cacheColumns = peaksToColumns(peaks, props.scale)
  cacheSpan = span
  cacheSig = sig
  scheduleDraw()
}

function scheduleFetch(): void {
  if (fetchTimer !== null) clearTimeout(fetchTimer)
  fetchTimer = setTimeout(() => {
    fetchTimer = null
    void fetchColumns()
  }, 120)
}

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
  scheduleFetch()
  scheduleDraw()
  scheduleDrawPlayhead()
})

function draw(): void {
  if (skipWhileHidden()) return
  const canvas = canvasEl.value
  if (canvas === null) return
  const ctx = canvas.getContext('2d')
  if (ctx === null) return

  const cssW = Math.max(1, Math.floor(canvas.clientWidth))
  const cssH = Math.max(1, Math.floor(canvas.clientHeight))
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.max(1, Math.floor(cssW * dpr))
  canvas.height = Math.max(1, Math.floor(cssH * dpr))
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, cssW, cssH)

  const { plotX, plotY, plotW, plotH, win } = plotGeometry(cssW, cssH)
  const centerY = plotY + plotH / 2
  const halfH = plotH / 2

  if (!hasAudio.value) {
    drawAxes(ctx, plotX, plotY, plotW, plotH)
    return
  }

  // Shared time-range selection (draw the overlap with the current window).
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

  // zero line
  ctx.strokeStyle = '#334155'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(plotX, centerY)
  ctx.lineTo(plotX + plotW, centerY)
  ctx.stroke()

  // RMS band (lighter) then the min/max envelope (brighter), one column per pixel.
  // NP7.11 (NP-D39): the columns cover only the part of the window that has audio under it (the
  // whole plot unless the window reaches past the end — Free Hand's margin).
  const n = cacheColumns.length
  if (n > 0 && cacheSpan !== null) {
    const spanX = plotX + cacheSpan.offset * plotW
    const spanW = cacheSpan.fraction * plotW
    ctx.fillStyle = props.color
    ctx.globalAlpha = 0.35
    for (let i = 0; i < n; i++) {
      const col = cacheColumns[i]!
      const x = spanX + (i / n) * spanW
      const top = centerY - col.rmsU * halfH
      const bottom = centerY + col.rmsU * halfH
      ctx.fillRect(x, top, Math.max(1, spanW / n), Math.max(1, bottom - top))
    }
    ctx.globalAlpha = 1
    ctx.strokeStyle = props.color
    ctx.beginPath()
    for (let i = 0; i < n; i++) {
      const col = cacheColumns[i]!
      const x = spanX + (i / n) * spanW + 0.5
      ctx.moveTo(x, centerY - col.maxU * halfH)
      ctx.lineTo(x, centerY - col.minU * halfH)
    }
    ctx.stroke()
  }

  // IR7.1: the stretch a Save is still recomputing. The wave has no tiles — it refetches the whole
  // visible window's peaks in one request — so the range comes from the composable instead of from a
  // per-tile flag, and the drawn envelope for that stretch is the PREVIOUS revision until the new
  // peaks land. Blurring a line plot reads as a rendering fault, so here it is grain only.
  const staleBands = staleWindowBands(plotX, plotW, win)
  if (staleBands.length > 0) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(plotX, plotY, plotW, plotH)
    ctx.clip()
    drawStaleBands(ctx, staleBands, { y: plotY, height: plotH }, staleTick)
    ctx.restore()
  }

  // Playhead is drawn on the overlay canvas (drawPlayhead), not here.
  drawAxes(ctx, plotX, plotY, plotW, plotH)
}

/** Visible x-bands for the windows the backend reported as changed (empty when nothing is stale). */
function staleWindowBands(aPlotX: number, aPlotW: number, aWin: TimeWindow): StaleBand[] {
  const windows = spec.staleWindows.value
  if (windows.length === 0) return []
  const bands: StaleBand[] = []
  for (const w of windows) {
    const x0 = aPlotX + Math.max(0, Math.min(1, timeToFraction(w.startSec, aWin))) * aPlotW
    const x1 = aPlotX + Math.max(0, Math.min(1, timeToFraction(w.endSec, aWin))) * aPlotW
    if (x1 > x0) bands.push({ x: x0, width: x1 - x0 })
  }
  return mergeBands(bands)
}

// The playhead, on its own transparent canvas above the body. Redrawn on playback / view / resize
// only — the waveform body is never touched by a moving cursor.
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
  if (canvas.width !== wPx) canvas.width = wPx
  if (canvas.height !== hPx) canvas.height = hPx
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  const playhead = props.playheadSec
  if (playhead === null || !hasAudio.value) return
  const { plotX, plotY, plotW, plotH, win } = plotGeometry(cssW, cssH)
  if (playhead < win.startSec || playhead > win.endSec) return
  const px = plotX + timeToFraction(playhead, win) * plotW
  ctx.strokeStyle = '#f59e0b'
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
  ctx.font = '10px sans-serif'
  ctx.fillStyle = '#94a3b8'
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  // amplitude labels: top / centre / bottom depend on the scale.
  const topLabel = props.scale === 'db' ? '0 dB' : '+1'
  const midLabel = props.scale === 'db' ? `${WAVEFORM_DB_FLOOR} dB` : '0'
  const botLabel = props.scale === 'db' ? '0 dB' : '−1'
  ctx.fillText(topLabel, plotX - 5, plotY + 6)
  ctx.fillText(midLabel, plotX - 5, plotY + plotH / 2)
  ctx.fillText(botLabel, plotX - 5, plotY + plotH - 6)

  // time ruler (SF16.6 style) on the requested edges. SF25: brighter + taller ticks + minor ticks.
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

function scheduleDrawPlayhead(): void {
  if (overlayFrameId !== 0) cancelAnimationFrame(overlayFrameId)
  overlayFrameId = requestAnimationFrame(() => {
    overlayFrameId = 0
    drawPlayhead()
  })
}

function scheduleDraw(): void {
  if (renderFrameId !== 0) cancelAnimationFrame(renderFrameId)
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

function xFraction(aEvent: { offsetX: number }): number | null {
  const canvas = canvasEl.value
  if (canvas === null) return null
  const plotW = plotWidthPx(canvas)
  const f = (aEvent.offsetX - AXIS_MARGIN.left) / plotW
  return f < 0 || f > 1 ? null : f
}

function onWheel(aEvent: WheelEvent): void {
  if (!hasAudio.value) return
  const f = xFraction(aEvent)
  const anchor = f ?? 0.5
  const zoomIn = aEvent.deltaY < 0
  if (aEvent.shiftKey) {
    const width = view.value.endSec - view.value.startSec
    view.value = panWindow(view.value, (zoomIn ? -1 : 1) * 0.15 * width, viewAxisSec())
  } else {
    view.value = zoomWindow(view.value, zoomIn ? 0.8 : 1.25, anchor, viewAxisSec())
  }
}

function onClick(aEvent: MouseEvent): void {
  if (props.seekable !== true || !hasAudio.value) return
  const f = xFraction(aEvent)
  if (f === null) return
  emit('seek', Math.max(0, Math.min(durationSec.value, fractionToTime(f, view.value))))
}

// SF23 follow-up: Audacity-style keyboard nav, exposed for AudioPage to delegate when the
// waveform is the active track editor (e.g. Waveform-only mode, spectrogram hidden).
//   Left/Right -> seek ±1 s; Alt+Left/Right -> pan; Alt+Home/End -> view edges.
// AH4.1 (AH-D2/AH-D13): Shift+Left/Right went to the selection, and plain Home/End now seek.
const SEEK_STEP_SEC = 1
function followPlayhead(aSec: number): void {
  const win = view.value
  const margin = (win.endSec - win.startSec) * 0.1
  if (aSec < win.startSec) view.value = panWindow(win, aSec - margin - win.startSec, viewAxisSec())
  else if (aSec > win.endSec) view.value = panWindow(win, aSec + margin - win.endSec, viewAxisSec())
}
function seekBy(aDeltaSec: number): void {
  const from = props.playheadSec ?? view.value.startSec
  const next = Math.max(0, Math.min(durationSec.value, from + aDeltaSec))
  emit('seek', next)
  followPlayhead(next)
}
function handleNavKey(aEvent: KeyboardEvent): void {
  if (!hasAudio.value) return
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

const hover = ref<{ timeSec: number; amp: number } | null>(null)
// TT2.10: VIEWPORT coords (clientX/Y), as AppTooltip's cursor mode is position:fixed. Also retires
// the offsetX/Y ambiguity — those are measured from the EVENT TARGET, not necessarily the box this
// was absolutely positioned in.
const hoverPos = ref<{ x: number; y: number } | null>(null)
const hoverText = computed(() => {
  const h = hover.value
  if (h === null) return ''
  const db = amplitudeToDb(h.amp)
  // SF24.1: readout at the cursor — time + amplitude (peak of the hovered column) + dBFS.
  return `${formatTimeSec(h.timeSec)} · ${h.amp.toFixed(3)} · ${db.toFixed(1)} dB`
})
// TT2.10: hand the anchor over only while there is something to show — AppTooltip's own v-if.
// Replaces the old two-part `hover !== null && hoverPos !== null` render guard.
const hoverAnchor = computed(() => (hover.value !== null ? hoverPos.value : null))

// Amplitude at the cursor = the max magnitude of the hovered backend peak column.
// NP7.11: the fraction is of the WINDOW; the columns cover only its audio span (cacheSpan), and
// past the end of the audio there is no amplitude to report.
function ampAtFraction(aFraction: number): number {
  const n = cacheRaw.length
  const span = cacheSpan
  if (n === 0 || span === null) return 0
  const local = (aFraction - span.offset) / span.fraction
  if (local < 0 || local > 1) return 0
  const idx = Math.min(n - 1, Math.max(0, Math.floor(local * n)))
  const p = cacheRaw[idx]
  if (p === undefined) return 0
  return Math.abs(p.max) >= Math.abs(p.min) ? p.max : p.min
}

function onPointerMove(aEvent: PointerEvent): void {
  if (!hasAudio.value) {
    hover.value = null
    return
  }
  const f = xFraction(aEvent)
  if (f === null) {
    hover.value = null
    hoverPos.value = null
    return
  }
  const timeSec = fractionToTime(f, view.value)
  hover.value = { timeSec, amp: ampAtFraction(f) }
  hoverPos.value = { x: aEvent.clientX, y: aEvent.clientY }
}

function onPointerLeave(): void {
  hover.value = null
  hoverPos.value = null
}

// SF24.1: (re)open the backend analysis for this file+channel to pull peaks.
// IR5.2: `aKeepFrame` is for a RELOAD of the same path (a Save). The drawn peaks stay while the
// server re-renders — only `cacheSig` is invalidated, so the refetch below still happens and the
// wave swaps to the new revision in one step instead of blanking for the whole round-trip.
// SWR1.1 (F-0106): a superseded call (a newer one arrived while awaiting) sends no open and touches
// nothing — the newer call does that work.
let openSeq = 0
async function openForFile(aFilePath: string | null, aKeepFrame = false): Promise<void> {
  const mySeq = ++openSeq
  const keep = aKeepFrame && aFilePath !== null && aFilePath !== ''
  await spec.close(keep ? { keepFrame: true } : undefined)
  if (mySeq !== openSeq) return
  cacheSig = ''
  if (!keep) {
    cacheRaw = []
    cacheColumns = []
  }
  if (aFilePath === null || aFilePath === '') {
    scheduleDraw()
    return
  }
  try {
    // Reuse the spectrogram track's analysis (same params -> same cache key -> shared).
    const params = props.analysis ?? { window: 2048, hop: 512, data: 'magnitude' as const, channel: props.channel }
    await spec.open({ filePath: aFilePath, soloVoiceIds: props.soloVoiceIds, ...params })
  } catch {
    // ignore — draw shows the empty frame
  }
  if (mySeq !== openSeq) return
  if (durationSec.value > 0 && (shared === null || shared.view.value === null)) {
    view.value = fullWindow(durationSec.value)
  }
  // IR7.1: the new peaks have landed -> the stretch is no longer stale, so the grain comes off.
  void fetchColumns().then(() => {
    spec.clearStaleWindows()
    scheduleDraw()
  })
}

// Initialise the shared view + fetch when the analysis becomes ready.
watch(durationSec, (dur) => {
  if (dur > 0 && (shared === null || shared.view.value === null)) view.value = fullWindow(dur)
  scheduleFetch()
})
watch(view, () => { scheduleFetch(); scheduleDraw(); scheduleDrawPlayhead() }, { deep: true })
watch(() => shared?.selection.value, () => scheduleDraw(), { deep: true })
watch(() => props.scale, () => { void fetchColumns(); scheduleDraw() })
watch(() => props.color, () => scheduleDraw())
watch(() => props.channel, () => { void openForFile(props.filePath) })
// owner 2026-07-13: the overall waveform is scoped to the in-mix voice set (soloVoiceIds); re-open when
// it changes so including/excluding a voice redraws. (The solo sub-lanes pass a static set — no-op.)
watch(() => (props.soloVoiceIds ?? []).join(','), () => { void openForFile(props.filePath) })
watch(() => props.playheadSec, () => scheduleDrawPlayhead())
watch(() => props.filePath, (v) => { resynthDiag(spec.diagId, 'trigger: filePath changed'); void openForFile(v) })
// GT4.1/GT4.3: changing the solo voice set switches the source render -> re-open on the same path.
watch(() => (props.soloVoiceIds ?? []).join(','), () => { resynthDiag(spec.diagId, 'trigger: solo set changed'); void openForFile(props.filePath) })
// GT7.4-R2 (owner 2026-07-13): a Save rewrote the file (same path) -> re-open for the fresh render.
watch(() => props.reloadKey, () => {
  resynthDiag(spec.diagId, 'trigger: reloadKey (Save)', { key: props.reloadKey ?? -1 })
  spec.markStale(shared?.editWindows?.value ?? []) // IR7.4: grain now, not when the server answers
  void openForFile(props.filePath, true)
})
// SF24.1 fix: track the spectrogram track's params so we keep reusing its (reconfigured) analysis.
// IR5.4: keyed on the SERIALIZED params, not the object reference — the parent binds :analysis to a
// function-call result that is a fresh object every render, so the old reference watch re-opened
// (and blanked) this track on every re-render, a Save among them. SpectrogramView was fixed this way
// on 2026-07-16; this one and the minimap were missed.
const analysisKey = computed(() => JSON.stringify(props.analysis ?? null))
watch(analysisKey, () => {
  resynthDiag(spec.diagId, 'trigger: analysis params changed')
  void openForFile(props.filePath, true)
})

// IR7.1: animate the grain only while a stretch is actually being recomputed. The wave body is a
// line plot, so redrawing it at the ticker's rate is cheap — no separate overlay pass needed.
let staleTick = 0
const staleTicker = createStaleTicker((tick) => {
  staleTick = tick
  scheduleDraw()
})
watch(
  () => spec.staleWindows.value.length > 0,
  (hasStale) => {
    if (hasStale) staleTicker.start()
    else {
      staleTicker.stop()
      scheduleDraw()
    }
  },
)

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && canvasEl.value !== null) {
    resizeObserver = new ResizeObserver(() => {
      if (skipWhileHidden()) return
      scheduleFetch()
      scheduleDraw()
      scheduleDrawPlayhead()
    })
    resizeObserver.observe(canvasEl.value)
  }
  resynthDiag(spec.diagId, 'MOUNT', { ch: props.channel, solo: (props.soloVoiceIds ?? []).join(',') || 'mix' })
  void openForFile(props.filePath)
  scheduleDraw()
  scheduleDrawPlayhead()
})

onBeforeUnmount(() => {
  resynthDiag(spec.diagId, 'UNMOUNT', { ch: props.channel, solo: (props.soloVoiceIds ?? []).join(',') || 'mix' })
  staleTicker.stop()
  if (renderFrameId !== 0) cancelAnimationFrame(renderFrameId)
  if (overlayFrameId !== 0) cancelAnimationFrame(overlayFrameId)
  if (fetchTimer !== null) clearTimeout(fetchTimer)
  resizeObserver?.disconnect()
  void spec.close()
})
</script>

<style scoped>
.waveform-view__stall {
  align-items: center;
  background: rgba(15, 23, 42, 0.72);
  color: #fcd34d;
  display: flex;
  font-size: 13px;
  inset: 0;
  justify-content: center;
  padding: 8px;
  position: absolute;
  text-align: center;
  z-index: 7;
}

.waveform-view__stall--stopped {
  color: #fca5a5;
  cursor: pointer;
  text-decoration: underline dotted;
}

.waveform-view {
  background: #0f172a;
  display: flex;
  flex-direction: column;
  min-height: 60px;
  overflow: hidden;
  position: relative;
  width: 100%;
}

/* Playhead overlay: same rect as the body canvas (sole in-flow child of the relative root),
   transparent, click-through to the body canvas. */
.waveform-view__overlay {
  height: 100%;
  left: 0;
  pointer-events: none;
  position: absolute;
  top: 0;
  width: 100%;
}

.waveform-view__canvas {
  display: block;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
}

.waveform-view__canvas--seekable {
  cursor: pointer;
}

/* SF25: match the spectrogram's channel label — just right of the vertical axis, at the top. */
.waveform-view__label-overlay {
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

/* SF27: per-track gear, top-right corner. */
.waveform-view__actions {
  display: flex;
  gap: 2px;
  position: absolute;
  right: 4px;
  top: 2px;
  z-index: 5;
}

/* GD3.1 (GD-D7): .waveform-view__side-actions and .waveform-view__grip are gone with their elements
   — the left column of this graph is empty now, like a lane's (SI-D5). */
.waveform-view__actions .q-btn {
  color: #cbd5e1;
  opacity: 0.6;
}

.waveform-view__actions .q-btn:hover {
  opacity: 1;
}

/* TT2.10: the box (background, radius, colour, font, padding, positioning, z-index, pointer-events)
   now comes from AppTooltip — one look for every tooltip. What is left is about the READOUT rather
   than the plate, and has to live in the global block at the end of this file: AppTooltip teleports
   the box to <body>, so it carries no scope attribute and a scoped rule cannot reach it. */
</style>

<!-- TT2.10: not styling of the plate but a property of the readout, so it must survive the move —
     nowrap keeps the reading on one line (Quasar's box would otherwise wrap it at its own max-width).
     Global for the same reason as the sibling views: the box is teleported to <body> and carries no
     scope attribute. tabular-nums matches the spectrogram readout: the numbers change under the
     cursor, so the column must not jitter. -->
<style>
.waveform-view__tooltip {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
