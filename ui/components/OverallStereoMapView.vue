<template>
  <!-- pcm-viz PCV3.5 (PCV-D12, «Стерео-карта»): the OVERALL graph that shows WHERE each PCM launch sits in the stereo
       picture. x = time (the lane graphs' window and margins), y = the launch's ACTUAL balance (the clip's own stereo
       image times the point's volumes, not the point's volumes alone), +1 (right) at the top as on the lanes' balance
       axis; a circle per launch, its AREA the launch's mean level (the loudest launch of the project is a full row
       across), the fill the clip's timbre (PCV-D8), the outline the voice colour. The geometry is derived from units
       (pcm-stereo-map.ts): a tick per 0.2 of balance, a tick interval = one row of text (the score's and the voice
       levels' unit), half a row of margin above and below. Hover = the clip tooltip of the score plus the balance and the
       level; a click on a circle = «select this launch point» (the host's onScoreSelectPoint); a click elsewhere = seek.
       Circles that overlap: the one drawn last (schedule voice order, then time) is on top and takes the hit. -->
  <div
    class="overall-stereo-map"
    :style="{ height: `${plotH}px` }"
    data-overall-stereo-map
    :data-stereo-map-circles="inView.length"
    :data-selected-voice="selection?.voiceId"
    :data-selected-point="selection?.pointIndex"
  >
    <canvas
      ref="canvasEl"
      class="overall-stereo-map__canvas"
      :class="{ 'overall-stereo-map__canvas--hit': hover !== null }"
      role="img"
      :aria-label="t('audio.tracksOverallStereoMap')"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
      @click="onClick"
    />
    <app-tooltip :at="hoverAnchor" class="overall-stereo-map__tooltip">
      <template v-if="hoverTooltip !== null">
        <div class="overall-stereo-map__tooltip-name">{{ hoverTooltip.name }}</div>
        <div class="overall-stereo-map__tooltip-grid">
          <template v-for="row in hoverTooltip.rows" :key="row.label">
            <span class="overall-stereo-map__tooltip-label">{{ row.label }}</span>
            <span class="overall-stereo-map__tooltip-value">{{ row.value }}</span>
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
import { clipFillColor } from '../composables/clip-strip'
import type { GTrackPointRef } from '../composables/use-gtrack-lanes'
import type { GTrackVoice } from '../composables/gtrack-model'
import { GTRACK_AXIS_MARGIN } from '../composables/gtrack-plot-margins'
import { voiceDotColor } from '../composables/gtrack-voice-color'
import { clipShapeOf, formatClipSec } from '../composables/pcm-clip-capsules'
import { CLIP_LABEL_FONT, measureClipRowHeight } from '../composables/pcm-clip-draw'
import { pcmClipTooltip } from '../composables/pcm-clip-tooltip'
import { scoreVoices } from '../composables/pcm-score'
import {
  STEREO_MAP_OUTLINE_PX,
  formatBalance,
  stereoCircleDiameter,
  stereoMapCircles,
  stereoMapHeight,
  stereoMapHitAt,
  stereoMapInView,
  stereoMapMaxLevel,
  stereoMapTicks,
  stereoMapY,
  type StereoCircle,
  type StereoMapSource,
} from '../composables/pcm-stereo-map'
import { powerDb } from '../composables/pcm-voice-levels'
import type { PcmTimbreScale } from '../composables/pcm-timbre'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { fractionToTime, fullWindow, timeToFraction, type TimeWindow } from '../composables/spectrogram-viewport'

const props = defineProps<{
  /** ALL the schedule's voices in schedule order — the map picks the PCM ones itself (a voice's colour index is its
   *  place in THIS list, as on the lanes' curves, in the score and in the voice levels). */
  voices: readonly GTrackVoice[]
  /** The PCM voices that are in the sound: in the mix and not muted (the host's scoreLayerSets) — the others have no circles. */
  audibleVoiceIds: readonly number[]
  durationSec: number
  /** The project's timbre scale (PCV-D8) — the host computes it; null = the circles keep the voice colour. */
  clipTimbre: PcmTimbreScale | null
  /** The globally selected point (null = none): its launch's circle gets a bright ring. */
  selection: GTrackPointRef | null
}>()

const emit = defineEmits<{
  /** A click on a circle: the launch point (voice + index of the point that starts the launch). */
  (event: 'select-point', point: GTrackPointRef): void
  /** A click elsewhere: seek the playhead to this time (the host's handleSeek, as the other overall graphs). */
  (event: 'seek', sec: number): void
}>()

// The lane graphs' shared time window — the map is aligned with them by construction (same window, same side margins).
interface SharedState {
  readonly view: Ref<TimeWindow | null>
}
const shared = inject<SharedState | null>('spectrogramShared', null)
const { t } = useI18n()
const clipStore = getClipSummaryStore()

const canvasEl = ref<HTMLCanvasElement | null>(null)
let renderFrameId = 0
let resizeObserver: ResizeObserver | null = null

// --- the model's inputs: audible PCM voices whose summary is ready --------------------------------------------------
const pcmVoices = computed(() => scoreVoices(props.voices))
const clipPaths = computed<readonly string[]>(() => [...new Set(pcmVoices.value.map((s) => s.voice.audioFilePath).filter((p) => p !== ''))])
/** A voice has circles when it is audible, has a file and its summary has arrived (refused / pending: none). */
const members = computed(() => {
  const audible = new Set(props.audibleVoiceIds)
  const out: { voice: GTrackVoice; colorIndex: number; source: StereoMapSource }[] = []
  for (const { voice, colorIndex } of pcmVoices.value) {
    if (!audible.has(voice.id) || voice.audioFilePath === '') continue
    const entry = clipStore.entry(voice.audioFilePath)
    if (entry?.state !== 'ready') continue
    out.push({
      voice,
      colorIndex,
      source: { voiceId: voice.id, points: voice.points, shape: clipShapeOf(entry.summary), rmsL: entry.summary.rmsL, rmsR: entry.summary.rmsR },
    })
  }
  return out
})
/** Every circle of the project (the loudest launch is found among ALL of them, so panning does not rescale). */
const circles = computed<StereoCircle[]>(() => stereoMapCircles(members.value.map((m) => m.source)))
const maxLevel = computed(() => stereoMapMaxLevel(circles.value))

// --- layout: a row per 0.2 of balance — the score's unit, a line of text high (measureClipRowHeight is shared) ---------
const rowH = measureClipRowHeight()
const plotH = computed(() => stereoMapHeight(rowH))

function currentView(): TimeWindow {
  return shared?.view.value ?? fullWindow(props.durationSec)
}
/** The circles whose centre (the launch's start) is in the window — the ones drawn (and the probes' count). */
const inView = computed(() => stereoMapInView(circles.value, currentView()))

// --- hidden-tab guard, as the score's: a hidden panel's canvas has zero size — draw once on return ---------------------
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

const GRID_COLOR = '#1e293b'
const AXIS_LABEL_COLOR = '#94a3b8'
const SELECTED_RING_COLOR = '#f8fafc'

function plotMetrics(): { plotX: number; plotW: number } {
  const cssW = Math.max(1, Math.floor(canvasEl.value?.clientWidth ?? 0))
  return { plotX: GTRACK_AXIS_MARGIN.left, plotW: Math.max(1, cssW - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right) }
}
/** x of a time in the current window — the one mapping the drawing and the hit test share. */
function xOfSec(aSec: number): number {
  const { plotX, plotW } = plotMetrics()
  return plotX + timeToFraction(aSec, currentView()) * plotW
}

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

  const { plotX, plotW } = plotMetrics()
  // The scale: a faint line per 0.2 of balance, R at the top, 0 in the middle, L at the bottom (the lanes' balance axis).
  const ticks = stereoMapTicks(rowH)
  ctx.fillStyle = GRID_COLOR
  for (const tick of ticks) ctx.fillRect(plotX, Math.round(tick.y) - 1, plotW, 1)
  ctx.font = CLIP_LABEL_FONT
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = AXIS_LABEL_COLOR
  ctx.fillText('R', plotX - 6, ticks[0]!.y)
  ctx.fillText('0', plotX - 6, ticks[ticks.length >> 1]!.y)
  ctx.fillText('L', plotX - 6, ticks[ticks.length - 1]!.y)

  // The circles, in the model's order: the last one is on top. Fill = the clip's timbre, outline = the voice colour.
  const styles = members.value.map((m) => {
    const color = voiceDotColor(m.voice, m.colorIndex)
    return { fill: clipFillColor(props.clipTimbre, clipStore.entry(m.voice.audioFilePath), color), stroke: color }
  })
  const max = maxLevel.value
  const sel = props.selection
  ctx.save()
  ctx.beginPath()
  ctx.rect(plotX, 0, plotW, cssH)
  ctx.clip()
  ctx.lineWidth = STEREO_MAP_OUTLINE_PX
  let selected: { x: number; y: number; r: number } | null = null
  for (const c of inView.value) {
    const r = stereoCircleDiameter(c.level, max, rowH) / 2
    const x = xOfSec(c.startSec)
    const y = stereoMapY(c.balance, rowH)
    const style = styles[c.source]!
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = style.fill
    ctx.fill()
    ctx.strokeStyle = style.stroke
    ctx.stroke()
    if (sel !== null && c.voiceId === sel.voiceId && c.pointIndex === sel.pointIndex) selected = { x, y, r }
  }
  if (selected !== null) {
    ctx.strokeStyle = SELECTED_RING_COLOR
    ctx.beginPath()
    ctx.arc(selected.x, selected.y, selected.r + STEREO_MAP_OUTLINE_PX + 1, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.restore()
}

function scheduleDraw(): void {
  if (renderFrameId !== 0) return // a frame is already pending — it will draw the latest state
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

// --- pixel -> circle (the same geometry the canvas draws) --------------------------------------------------------------
function hitAt(aEvent: { offsetX: number; offsetY: number }): StereoCircle | null {
  if (canvasEl.value === null || !(props.durationSec > 0)) return null
  const { plotX, plotW } = plotMetrics()
  if (aEvent.offsetX < plotX || aEvent.offsetX > plotX + plotW) return null
  return stereoMapHitAt(inView.value, maxLevel.value, rowH, aEvent.offsetX, aEvent.offsetY, xOfSec)
}

const hover = ref<StereoCircle | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
function onPointerMove(aEvent: PointerEvent): void {
  const next = hitAt(aEvent)
  hover.value = next
  hoverPos.value = next !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
}
function onPointerLeave(): void {
  hover.value = null
  hoverPos.value = null
}

function onClick(aEvent: MouseEvent): void {
  if (!(props.durationSec > 0)) return
  const hit = hitAt(aEvent)
  if (hit !== null) {
    emit('select-point', { voiceId: hit.voiceId, pointIndex: hit.pointIndex })
    return
  }
  // Anywhere else — empty space, a grid line, the margin: a click seeks (as the other overall graphs).
  const { plotX, plotW } = plotMetrics()
  const f = (aEvent.offsetX - plotX) / plotW
  if (f < 0 || f > 1) return
  emit('seek', Math.max(0, Math.min(props.durationSec, fractionToTime(f, currentView()))))
}

// The score's clip tooltip (file, point, how long it sounds, truncated, L/R, centroid) plus what is new here: the actual
// balance and the launch's mean level in dBFS (the dBFS of the launch's own power, before the schedule's overall volume).
// Reads the store NOW, so a summary arriving under a motionless cursor changes it.
const hoverTooltip = computed(() => {
  const c = hover.value
  if (c === null) return null
  const voice = props.voices.find((v) => v.id === c.voiceId)
  if (voice === undefined) return null
  const base = pcmClipTooltip(voice, c.pointIndex, clipStore.entry(voice.audioFilePath), t)
  if (base === null) return null
  return {
    name: base.name,
    rows: [
      ...base.rows,
      { label: t('audio.stereoMapBalance'), value: formatBalance(c.balance) },
      { label: t('audio.stereoMapLevel'), value: `${powerDb(c.power).toFixed(1)} dBFS` },
      { label: t('audio.voiceLevelsTime'), value: t('audio.voiceLevelsTimeValue', { sec: formatClipSec(c.startSec) }) },
    ],
  }
})
const hoverAnchor = computed(() => (hoverTooltip.value !== null ? hoverPos.value : null))

// --- repaint triggers: the canvas is imperative, so everything draw() reads is watched here -------------------------
watch([circles, maxLevel, plotH, () => props.durationSec], () => {
  hover.value = null // the hit is a circle of the old model
  scheduleDraw()
})
watch(() => members.value.map((m) => `${m.voice.id}:${m.voice.color ?? ''}:${m.colorIndex}`).join('|'), () => scheduleDraw())
watch(() => props.selection, () => scheduleDraw(), { deep: true })
watch(() => (props.clipTimbre === null ? '' : `${props.clipTimbre.loHz}|${props.clipTimbre.hiHz}`), () => scheduleDraw())
watch(() => shared?.view.value, () => scheduleDraw(), { deep: true })
// PCV-D14: ask for the summaries this graph needs — all PCM voices of the project, lazily, here and not in draw()
// (the store writes its reactive map; draw only reads it). A path already asked for costs nothing; the host asks as well.
watch(() => clipPaths.value.join('\n'), () => {
  for (const path of clipPaths.value) clipStore.request(path)
}, { immediate: true })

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
.overall-stereo-map {
  background: #0f172a;
  flex: 0 0 auto;
  overflow: hidden;
  position: relative;
  width: 100%;
}
.overall-stereo-map__canvas {
  display: block;
  height: 100%;
  width: 100%;
}
.overall-stereo-map__canvas--hit {
  cursor: pointer;
}

/* The tooltip's two-column grid — the same look as the score's and the voice levels'. */
.overall-stereo-map__tooltip-name {
  font-weight: 700;
  margin-bottom: 3px;
}
.overall-stereo-map__tooltip-grid {
  column-gap: 10px;
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  row-gap: 1px;
}
.overall-stereo-map__tooltip-label {
  color: var(--app-tooltip-fg-dim);
  text-align: left;
}
.overall-stereo-map__tooltip-value {
  font-variant-numeric: tabular-nums;
  text-align: left;
}
</style>

<!-- AppTooltip teleports its box to <body>, so only a global rule can cap its width (see GTrackView). -->
<style>
.overall-stereo-map__tooltip {
  max-width: 260px;
}
</style>
