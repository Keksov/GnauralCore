<template>
  <!-- pcm-viz PCV2.9 (PCV-D15, «Полоса клипов»): a low strip of clip blocks above a lane's graph stack — one
       row per PCM voice of the lane, in ANY mode, so a lane can keep its tonal curves and still show its
       clips. The blocks are the ones of the «Клипы» mode (pcm-clip-draw.ts), without a curve and without
       vertices. READ-ONLY: hover = the capsule's tooltip, a click on a block = «select this launch point»
       (the host selects it exactly as a click on a vertex does). The selection is mirrored into
       data-selected-* — the one thing a probe can read back without the host's store. -->
  <div
    class="clip-strip"
    :style="{ height: `${stripH}px` }"
    :data-clip-strip-lane="laneId"
    :data-clip-strip-rows="rows.length"
    :data-selected-voice="selection?.voiceId"
    :data-selected-point="selection?.pointIndex"
  >
    <canvas
      ref="canvasEl"
      class="clip-strip__canvas"
      :class="{ 'clip-strip__canvas--hit': hover !== null }"
      role="img"
      :aria-label="t('audio.gtrackClipStrip')"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @pointerleave="onPointerLeave"
      @click="onClick"
    />
    <app-tooltip :at="hoverAnchor" class="clip-strip__tooltip">
      <template v-if="hoverTooltip !== null">
        <div class="clip-strip__tooltip-name">{{ hoverTooltip.name }}</div>
        <div class="clip-strip__tooltip-grid">
          <template v-for="row in hoverTooltip.rows" :key="row.label">
            <span class="clip-strip__tooltip-label">{{ row.label }}</span>
            <span class="clip-strip__tooltip-value">{{ row.value }}</span>
          </template>
        </div>
      </template>
    </app-tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import { getClipSummaryStore } from '../composables/clip-summary-store'
import {
  clipFillColor,
  clipStripHeightPx,
  clipStripHitAt,
  clipStripRowAt,
  clipStripRows,
  clipStripVoices,
} from '../composables/clip-strip'
import type { GTrackPointRef } from '../composables/use-gtrack-lanes'
import type { GTrackVoice } from '../composables/gtrack-model'
import { GTRACK_AXIS_MARGIN } from '../composables/gtrack-plot-margins'
import { voiceDotColor } from '../composables/gtrack-voice-color'
import { clipShapeOf } from '../composables/pcm-clip-capsules'
import { pcmClipLaunches } from '../composables/pcm-clip-events'
import { CLIP_LABEL_PAD_PX, clipFileName, clipLabelMeasure, drawClipCapsules, drawClipHatching, drawClipNameLabels, measureClipRowHeight } from '../composables/pcm-clip-draw'
import { CLIP_NAME_GAP_PX, clipNameLabelAt, rowClipNameLabels, type ClipNameLabel } from '../composables/clip-name-labels'
import { pcmClipTooltip } from '../composables/pcm-clip-tooltip'
import type { PcmTimbreScale } from '../composables/pcm-timbre'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { createScoreDrag, type ScoreDrag, type ScoreDragApi } from '../composables/pcm-score'
import { fractionToTime, fullWindow, timeToFraction, type TimeWindow } from '../composables/spectrogram-viewport'

const props = defineProps<{
  /** All the lane's voices in lane order — the strip picks the PCM ones itself (the colour index of a voice is
   *  its place in THIS list, as on the lane's curves). */
  voices: readonly GTrackVoice[]
  durationSec: number
  /** The lane this strip belongs to (data-clip-strip-lane — the probes' address). */
  laneId: number
  /** The project's timbre scale (PCV-D8) — the host computes it; null = the blocks keep the voice colour. */
  clipTimbre: PcmTimbreScale | null
  /** The lane's selected point (null = none): its launch's block gets a bright frame. */
  selection: GTrackPointRef | null
  /** PCV-D22: the lanes layer's two operations a Ctrl-drag of a block runs through (the score's drag, PCV-D10). */
  dragApi: ScoreDragApi
}>()

const emit = defineEmits<{
  /** A click on a block: the launch point (voice + index of the point that starts the launch). */
  (event: 'select-point', point: GTrackPointRef): void
  /** PCV-D22: a Ctrl-click (no movement) on a block — the launch point joins/leaves the selection, as a vertex's. */
  (event: 'toggle-multi-select', point: GTrackPointRef): void
}>()

// The lane graphs' shared time window — the strip is aligned with them by construction (same window, same side
// margins), it never owns a view of its own.
interface SharedState {
  readonly view: Ref<TimeWindow | null>
}
const shared = inject<SharedState | null>('spectrogramShared', null)
const { t } = useI18n()
const clipStore = getClipSummaryStore()

const canvasEl = ref<HTMLCanvasElement | null>(null)
let renderFrameId = 0
let resizeObserver: ResizeObserver | null = null

// --- layout: one row per PCM voice, the row as high as a line of the label text -------------------------------------
const stripVoices = computed(() => clipStripVoices(props.voices))
const clipPaths = computed<readonly string[]>(() => [...new Set(stripVoices.value.map((s) => s.voice.audioFilePath).filter((p) => p !== ''))])

// The label font's line height (+ the label's padding above and below), measured once by the canvas
// (pcm-clip-draw.ts — the score's rows are as high).
const rowH = measureClipRowHeight()
const rows = computed(() => clipStripRows(stripVoices.value.length, rowH))
const stripH = computed(() => clipStripHeightPx(rows.value.length, rowH))

function currentView(): TimeWindow {
  return shared?.view.value ?? fullWindow(props.durationSec)
}

// --- hidden-tab guard, as GTrackView's: a hidden panel's canvas has zero size — draw once on return ----------------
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
  scheduleDraw()
})

// --- colour of a block's fill: the clip's timbre on the project's scale (as GTrackView) ------------------------------
function fillColorFor(voice: GTrackVoice, voiceColor: string): string {
  return clipFillColor(props.clipTimbre, clipStore.entry(voice.audioFilePath), voiceColor)
}

const SELECTED_FRAME_COLOR = '#f8fafc'

// PCV3.10 (PCV-D23): the file names stand in the left field of their rows, right-aligned to the axis. The layout of the
// last draw is kept for the hover — what is under the pointer is what was drawn.
const NAME_FIELD_RIGHT = GTRACK_AXIS_MARGIN.left - CLIP_NAME_GAP_PX
let nameLabels: readonly ClipNameLabel[] = []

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
  if (!(props.durationSec > 0)) return

  const plotX = GTRACK_AXIS_MARGIN.left
  const plotW = Math.max(1, cssW - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right)
  const win = currentView()
  for (const row of rows.value) {
    const { voice, colorIndex } = stripVoices.value[row.index]!
    if (voice.audioFilePath === '' || voice.points.length === 0) continue
    const color = voiceDotColor(voice, colorIndex)
    const bottom = row.top + row.height
    // A block is the row's whole height: value 1 at the top, 0 at the bottom.
    const valueToY = (value: number): number => bottom - value * row.height
    const entry = clipStore.entry(voice.audioFilePath)
    ctx.save()
    ctx.beginPath()
    ctx.rect(plotX, row.top, plotW, row.height)
    ctx.clip()
    let clipSec = Infinity
    if (entry?.state === 'ready') {
      const shape = clipShapeOf(entry.summary)
      clipSec = shape.durationSec
      drawClipCapsules(ctx, voice.points, shape, color, fillColorFor(voice, color), plotX, plotW, win, valueToY, true)
    } else if (entry?.state === 'refused') {
      drawClipHatching(ctx, voice.points, color, plotX, plotW, win, valueToY, props.durationSec, true)
    }
    // The selected launch: a bright frame round its block.
    const sel = props.selection
    if (sel !== null && sel.voiceId === voice.id && (entry?.state === 'ready' || entry?.state === 'refused')) {
      const launch = pcmClipLaunches(voice.points, clipSec).find((l) => l.pointIndex === sel.pointIndex)
      if (launch !== undefined) {
        const end = entry?.state === 'ready' ? launch.startSec + launch.playSec : Math.min(launch.startSec + launch.entrySec, props.durationSec)
        const x0 = plotX + timeToFraction(launch.startSec, win) * plotW
        const x1 = plotX + timeToFraction(end, win) * plotW
        ctx.strokeStyle = SELECTED_FRAME_COLOR
        ctx.lineWidth = 1
        ctx.strokeRect(x0 + 0.5, row.top + 0.5, Math.max(1, x1 - x0 - 1), row.height - 1)
      }
    }
    ctx.restore()
  }
  const sources = stripVoices.value.map((s) => ({ voiceId: s.voice.id, colorIndex: s.colorIndex, name: clipFileName(s.voice) }))
  nameLabels = rowClipNameLabels(rows.value, sources, NAME_FIELD_RIGHT - CLIP_LABEL_PAD_PX, clipLabelMeasure(ctx))
  drawClipNameLabels(ctx, nameLabels, NAME_FIELD_RIGHT, (l) => {
    const voice = stripVoices.value.find((s) => s.voice.id === l.voiceId)?.voice
    return voice === undefined ? '#94a3b8' : voiceDotColor(voice, l.colorIndex ?? 0)
  })
}

function scheduleDraw(): void {
  if (renderFrameId !== 0) return // a frame is already pending — it will draw the latest state
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

// --- hover and click: pixel -> row -> voice -> launch ---------------------------------------------------------------
interface ClipHoverRef { readonly voiceId: number; readonly pointIndex: number }
const hover = ref<ClipHoverRef | null>(null)
/** PCV-D23: the tooltip lines of the name under the pointer (the whole of a cut name); null — no name tooltip. */
const hoverNameLines = ref<readonly string[] | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)

function hitAt(aEvent: { offsetX: number; offsetY: number }): ClipHoverRef | null {
  const canvas = canvasEl.value
  if (canvas === null || !(props.durationSec > 0)) return null
  const plotW = Math.max(1, Math.floor(canvas.clientWidth) - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right)
  const f = (aEvent.offsetX - GTRACK_AXIS_MARGIN.left) / plotW
  if (f < 0 || f > 1) return null
  const row = clipStripRowAt(rows.value, aEvent.offsetY)
  if (row === null) return null
  const voice = stripVoices.value[row.index]!.voice
  if (voice.audioFilePath === '') return null
  const hit = clipStripHitAt(voice.points, clipStore.entry(voice.audioFilePath), fractionToTime(f, currentView()), props.durationSec)
  return hit === null ? null : { voiceId: voice.id, pointIndex: hit.pointIndex }
}

// --- pcm-viz PCV-D22 (владелец пп. 19–20): Ctrl-тяга блока — время запуска, Ctrl-клик — в выделение ---------------------
// The strip is otherwise read-only (a plain click selects and opens the launch point). Under Ctrl a press on a block is
// the score's drag (createScoreDrag: setPointTime live, clamped by the neighbours, one journal step); a press-release
// without movement toggles the launch into the selection, so Ctrl+arrows can move it. The native click that follows the
// pointerup of a Ctrl-press is swallowed — it would open the inspector on top of the toggle.
let ctrlPress: { pointerId: number; x0: number; y0: number; hit: ClipHoverRef; drag: ScoreDrag } | null = null
let swallowClick = false
function plotWidth(): number {
  const canvas = canvasEl.value
  return canvas === null ? 1 : Math.max(1, Math.floor(canvas.clientWidth) - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right)
}
function onPointerDown(aEvent: PointerEvent): void {
  if (aEvent.button !== 0 || !(aEvent.ctrlKey || aEvent.metaKey)) return
  const hit = hitAt(aEvent)
  const point = hit === null ? undefined : props.voices.find((v) => v.id === hit.voiceId)?.points[hit.pointIndex]
  const canvas = canvasEl.value
  if (hit === null || point === undefined || canvas === null) return
  ctrlPress = {
    pointerId: aEvent.pointerId, x0: aEvent.clientX, y0: aEvent.clientY, hit,
    drag: createScoreDrag(props.dragApi, { voiceId: hit.voiceId, pointIndex: hit.pointIndex }, point.timeSec, plotWidth(), currentView()),
  }
  canvas.setPointerCapture?.(aEvent.pointerId)
  aEvent.preventDefault()
}
function endCtrlPress(): void {
  const canvas = canvasEl.value
  if (ctrlPress !== null && canvas !== null && canvas.hasPointerCapture?.(ctrlPress.pointerId)) canvas.releasePointerCapture(ctrlPress.pointerId)
  ctrlPress = null
}
function onPointerUp(aEvent: PointerEvent): void {
  const press = ctrlPress
  if (press === null) return
  endCtrlPress()
  swallowClick = true
  if (press.drag.end(aEvent.clientX - press.x0) === 'click') {
    emit('toggle-multi-select', { voiceId: press.hit.voiceId, pointIndex: press.hit.pointIndex })
  }
}
function onPointerCancel(): void {
  ctrlPress?.drag.cancel()
  endCtrlPress()
}

function onPointerMove(aEvent: PointerEvent): void {
  if (ctrlPress !== null) {
    ctrlPress.drag.move(aEvent.clientX - ctrlPress.x0, aEvent.clientY - ctrlPress.y0)
    return
  }
  const next = hitAt(aEvent)
  if (next?.voiceId !== hover.value?.voiceId || next?.pointIndex !== hover.value?.pointIndex) hover.value = next
  // PCV-D23: a cut name in the left field shows the whole name.
  const name = next === null ? clipNameLabelAt(nameLabels, aEvent.offsetX, aEvent.offsetY, NAME_FIELD_RIGHT) : null
  hoverNameLines.value = name?.tooltip ?? null
  hoverPos.value = next !== null || hoverNameLines.value !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
}
function onPointerLeave(): void {
  hover.value = null
  hoverNameLines.value = null
  hoverPos.value = null
}
function onClick(aEvent: MouseEvent): void {
  if (swallowClick) {
    swallowClick = false
    return
  }
  const hit = hitAt(aEvent)
  if (hit !== null) emit('select-point', { voiceId: hit.voiceId, pointIndex: hit.pointIndex })
}

// The same text as a capsule's tooltip (pcm-clip-tooltip.ts); reads the store NOW, so a summary arriving under a
// motionless cursor changes it.
const hoverTooltip = computed(() => {
  const h = hover.value
  if (h === null) return hoverNameLines.value !== null ? { name: hoverNameLines.value.join('\n'), rows: [] } : null
  const voice = props.voices.find((v) => v.id === h.voiceId)
  if (voice === undefined) return null
  return pcmClipTooltip(voice, h.pointIndex, clipStore.entry(voice.audioFilePath), t)
})
const hoverAnchor = computed(() => (hoverTooltip.value !== null ? hoverPos.value : null))

// --- repaint triggers: the canvas is imperative, so everything draw() reads is watched here -------------------------
watch(() => props.voices, () => scheduleDraw(), { deep: true })
watch(() => props.durationSec, () => scheduleDraw())
watch(() => props.selection, () => scheduleDraw(), { deep: true })
watch(() => (props.clipTimbre === null ? '' : `${props.clipTimbre.loHz}|${props.clipTimbre.hiHz}`), () => scheduleDraw())
watch(() => shared?.view.value, () => scheduleDraw(), { deep: true })
watch(rows, () => scheduleDraw())
// PCV-D14: ask for the summaries this strip needs — lazily, here and not in draw() (the store writes its reactive
// map; draw only reads it). A path already asked for costs nothing.
watch(() => clipPaths.value.join('\n'), () => {
  for (const path of clipPaths.value) clipStore.request(path)
}, { immediate: true })
// A summary arriving (or replaced by a new revision) repaints: draw() reads the store outside any effect.
watch(() => clipPaths.value.map((path) => clipStore.entry(path)), () => scheduleDraw())

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && canvasEl.value !== null) {
    resizeObserver = new ResizeObserver(() => {
      if (skipWhileHidden()) return
      scheduleDraw()
    })
    resizeObserver.observe(canvasEl.value)
  }
  scheduleDraw()
})

onBeforeUnmount(() => {
  if (renderFrameId !== 0) cancelAnimationFrame(renderFrameId)
  resizeObserver?.disconnect()
})
</script>

<style scoped>
.clip-strip {
  background: #0f172a;
  flex: 0 0 auto;
  overflow: hidden;
  position: relative;
  width: 100%;
}
.clip-strip__canvas {
  display: block;
  height: 100%;
  width: 100%;
}
.clip-strip__canvas--hit {
  cursor: pointer;
}

/* The tooltip's two-column grid — the same look as the lane graphs' (GTrackView). */
.clip-strip__tooltip-name {
  font-weight: 700;
  margin-bottom: 3px;
  white-space: pre-line; /* PCV-D23: a name tooltip may list several names, one per line */
}
.clip-strip__tooltip-grid {
  column-gap: 10px;
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  row-gap: 1px;
}
.clip-strip__tooltip-label {
  color: var(--app-tooltip-fg-dim);
  text-align: left;
}
.clip-strip__tooltip-value {
  font-variant-numeric: tabular-nums;
  text-align: left;
}
</style>

<!-- AppTooltip teleports its box to <body>, so only a global rule can cap its width (see GTrackView). -->
<style>
.clip-strip__tooltip {
  max-width: 260px;
}
</style>
