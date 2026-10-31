<template>
  <!-- pcm-viz PCV3.4 (PCV-D11, «Громкость по голосам»): the OVERALL graph that shows who dominates the PCM layer. x = time (the
       lane graphs' window and margins), y = dBFS from 0 (top) down to the floor the data itself gives (voiceLevelsFloorDb,
       the score's derivation and the score's unit — a row per 10 dB, as high as a line of text). The TOP CONTOUR is the
       level of the sum of the voices' powers (an incoherent sum, the model of PCV-D4); under it the stream is cut into
       LAYERS, one per voice, each as thick as the voice's share of the power at that moment. A layer is coloured by its
       VOICE's colour (the layers answer «who dominates», so a layer must be recognisable as a voice — the timbre hue
       belongs to the clips of the score). Hover = which voice, its level and share; a click on a layer = «select the
       launch point that makes this sound» (the host's onScoreSelectPoint); a click on silence = seek. -->
  <div
    class="overall-voice-levels"
    :style="{ height: `${plotH}px` }"
    data-overall-voice-levels
    :data-voice-levels-floor="floorDb ?? undefined"
    :data-voice-levels-voices="sources.length"
  >
    <canvas
      ref="canvasEl"
      class="overall-voice-levels__canvas"
      :class="{ 'overall-voice-levels__canvas--hit': hover !== null }"
      role="img"
      :aria-label="t('audio.tracksOverallVoiceLevels')"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
      @click="onClick"
    />
    <app-tooltip :at="hoverAnchor" class="overall-voice-levels__tooltip">
      <template v-if="hoverTooltip !== null">
        <div class="overall-voice-levels__tooltip-name">{{ hoverTooltip.name }}</div>
        <div class="overall-voice-levels__tooltip-grid">
          <template v-for="row in hoverTooltip.rows" :key="row.label">
            <span class="overall-voice-levels__tooltip-label">{{ row.label }}</span>
            <span class="overall-voice-levels__tooltip-value">{{ row.value }}</span>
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
import type { GTrackPointRef } from '../composables/use-gtrack-lanes'
import type { GTrackVoice } from '../composables/gtrack-model'
import { GTRACK_AXIS_MARGIN } from '../composables/gtrack-plot-margins'
import { voiceDotColor } from '../composables/gtrack-voice-color'
import { clipShapeOf, formatClipSec } from '../composables/pcm-clip-capsules'
import { CLIP_LABEL_FONT, CLIP_LABEL_PAD_PX, clipFileName, measureClipRowHeight } from '../composables/pcm-clip-draw'
import { pcmClipVoiceName } from '../composables/pcm-clip-tooltip'
import { scoreLevelRows, scoreVoices } from '../composables/pcm-score'
import {
  UNIT_MASTER,
  powerDb,
  voiceLaunchPointAt,
  voiceLayerAt,
  voiceLevelColumns,
  voiceLevelUnit,
  voiceLevelsFloorDb,
  voiceShare,
  type VoiceLevelColumns,
  type VoiceLevelMaster,
  type VoiceLevelSource,
} from '../composables/pcm-voice-levels'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { fractionToTime, fullWindow, type TimeWindow } from '../composables/spectrogram-viewport'

const props = defineProps<{
  /** ALL the schedule's voices in schedule order — the graph picks the PCM ones itself (a voice's colour index is its
   *  place in THIS list, as on the lanes' curves and in the score). */
  voices: readonly GTrackVoice[]
  /** The PCM voices that are in the sound: in the mix and not muted (the host's scoreLayerSets) — the others are not summed. */
  audibleVoiceIds: readonly number[]
  durationSec: number
  /** The schedule's overall volume as the engine applies it (stereo swap included) — dBFS here are the OUTPUT's. */
  master?: VoiceLevelMaster
}>()

const emit = defineEmits<{
  /** A click on a layer: the launch point (voice + index of the point that starts the launch) that makes this sound. */
  (event: 'select-point', point: GTrackPointRef): void
  /** A click on silence: seek the playhead to this time (the host's handleSeek, as the other overall graphs). */
  (event: 'seek', sec: number): void
}>()

// The lane graphs' shared time window — the graph is aligned with them by construction (same window, same side margins).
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
const master = computed<VoiceLevelMaster>(() => props.master ?? UNIT_MASTER)
/** A voice joins the stream when it is audible, has a file and its summary has arrived (the host asks for them all). */
const members = computed(() => {
  const audible = new Set(props.audibleVoiceIds)
  const out: { voice: GTrackVoice; colorIndex: number; source: VoiceLevelSource }[] = []
  for (const { voice, colorIndex } of pcmVoices.value) {
    if (!audible.has(voice.id) || voice.audioFilePath === '') continue
    const entry = clipStore.entry(voice.audioFilePath)
    if (entry?.state !== 'ready') continue
    out.push({ voice, colorIndex, source: { voiceId: voice.id, points: voice.points, shape: clipShapeOf(entry.summary) } })
  }
  return out
})
const sources = computed<VoiceLevelSource[]>(() => members.value.map((m) => m.source))
/** The scale's floor (dBFS) from the data itself — null: no sound (no summaries yet, or every launch silent). */
const floorDb = computed(() => voiceLevelsFloorDb(sources.value, props.durationSec, master.value))

// --- layout: a row per 10 dB — the score's unit, a line of text high (measureClipRowHeight is shared with the score) ---
const rowH = measureClipRowHeight()
const plotH = computed(() => Math.max(1, scoreLevelRows(floorDb.value)) * rowH)

function currentView(): TimeWindow {
  return shared?.view.value ?? fullWindow(props.durationSec)
}

// --- the stream's columns: one per canvas pixel column, memoised by what they depend on ---------------------------------
let memo: { sources: VoiceLevelSource[]; master: VoiceLevelMaster; startSec: number; endSec: number; columns: number; cols: VoiceLevelColumns } | null = null
function columnsFor(aWin: TimeWindow, aColumns: number): VoiceLevelColumns {
  const m = memo
  if (m !== null && m.sources === sources.value && m.master === master.value && m.startSec === aWin.startSec && m.endSec === aWin.endSec && m.columns === aColumns) return m.cols
  const cols = voiceLevelColumns(sources.value, aWin, aColumns, master.value)
  memo = { sources: sources.value, master: master.value, startSec: aWin.startSec, endSec: aWin.endSec, columns: aColumns, cols }
  return cols
}

// --- hidden-tab guard, as the score's: a hidden panel's canvas has zero size — draw once on return -------------------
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

const CONTOUR_COLOR = '#e2e8f0'
const GRID_COLOR = '#1e293b'
const AXIS_LABEL_COLOR = '#94a3b8'
const LAYER_ALPHA = 0.9

function plotMetrics(): { plotX: number; plotW: number; columns: number } {
  const cssW = Math.max(1, Math.floor(canvasEl.value?.clientWidth ?? 0))
  const plotW = Math.max(1, cssW - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right)
  return { plotX: GTRACK_AXIS_MARGIN.left, plotW, columns: Math.max(1, Math.floor(plotW)) }
}
/** y of the contour for a level: 0 dB at the top, the floor at the bottom (the stream fills from the contour down to the floor). */
const contourY = (aUnit: number, aH: number): number => (1 - aUnit) * (aH - 1)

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
  const floor = floorDb.value
  if (!(props.durationSec > 0) || floor === null) return

  const { plotX, plotW, columns } = plotMetrics()
  const win = currentView()
  const H = cssH
  // The scale: a faint line per 10 dB (a row), 0 and the floor named in the left margin.
  ctx.fillStyle = GRID_COLOR
  for (let r = 1; r < scoreLevelRows(floor); r += 1) ctx.fillRect(plotX, r * rowH - 1, plotW, 1)
  ctx.font = CLIP_LABEL_FONT
  ctx.textAlign = 'right'
  ctx.fillStyle = AXIS_LABEL_COLOR
  ctx.textBaseline = 'top'
  ctx.fillText('0', plotX - 6, CLIP_LABEL_PAD_PX / 2)
  ctx.textBaseline = 'bottom'
  ctx.fillText(String(floor), plotX - 6, H - CLIP_LABEL_PAD_PX / 2)

  // The stream: the contour is the total level; the layers fill it from the contour down, thickness = share of the power.
  const cols = columnsFor(win, columns)
  const cw = plotW / columns
  const top = new Float64Array(columns)
  for (let c = 0; c < columns; c += 1) top[c] = cols.total[c]! > 0 ? contourY(voiceLevelUnit(cols.total[c]!, floor), H) : H
  const used = new Float64Array(columns) // shares laid down so far in the column
  ctx.save()
  ctx.beginPath()
  ctx.rect(plotX, 0, plotW, H)
  ctx.clip()
  ctx.globalAlpha = LAYER_ALPHA
  members.value.forEach((m, v) => {
    ctx.fillStyle = voiceDotColor(m.voice, m.colorIndex)
    for (let c = 0; c < columns; c += 1) {
      const share = voiceShare(cols, v, c)
      if (!(share > 0)) continue
      const thickness = H - top[c]!
      ctx.fillRect(plotX + c * cw, top[c]! + used[c]! * thickness, cw + 0.5, share * thickness)
      used[c]! += share
    }
  })
  ctx.globalAlpha = 1
  ctx.strokeStyle = CONTOUR_COLOR
  ctx.lineWidth = 1
  ctx.beginPath()
  let open = false
  for (let c = 0; c < columns; c += 1) {
    if (!(cols.total[c]! > 0)) {
      open = false
      continue
    }
    const x = plotX + (c + 0.5) * cw
    if (open) ctx.lineTo(x, top[c]! + 0.5)
    else ctx.moveTo(x, top[c]! + 0.5)
    open = true
  }
  ctx.stroke()
  ctx.restore()
}

function scheduleDraw(): void {
  if (renderFrameId !== 0) return // a frame is already pending — it will draw the latest state
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

// --- pixel -> column -> layer -> voice (the same columns the canvas draws) -----------------------------------------------
interface Hit {
  /** Index into `members`. */
  readonly member: number
  readonly cols: VoiceLevelColumns
  readonly column: number
}
function hitAt(aEvent: { offsetX: number; offsetY: number }): Hit | null {
  const canvas = canvasEl.value
  const floor = floorDb.value
  if (canvas === null || floor === null || !(props.durationSec > 0)) return null
  const { plotX, plotW, columns } = plotMetrics()
  const f = (aEvent.offsetX - plotX) / plotW
  if (f < 0 || f >= 1) return null
  const column = Math.min(columns - 1, Math.floor(f * columns))
  const cols = columnsFor(currentView(), columns)
  if (!(cols.total[column]! > 0)) return null
  const H = Math.max(1, Math.floor(canvas.clientHeight))
  const y0 = contourY(voiceLevelUnit(cols.total[column]!, floor), H)
  if (aEvent.offsetY < y0 || aEvent.offsetY > H) return null
  const member = voiceLayerAt(cols, column, (aEvent.offsetY - y0) / Math.max(1e-9, H - y0))
  return member < 0 ? null : { member, cols, column }
}

const hover = ref<Hit | null>(null)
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
    const m = members.value[hit.member]!
    const clipSec = m.source.shape.durationSec
    const pointIndex = voiceLaunchPointAt(m.voice.points, clipSec, hit.cols.peakSec[hit.column]!)
    if (pointIndex !== null) {
      emit('select-point', { voiceId: m.voice.id, pointIndex })
      return
    }
  }
  // Silence, above the contour, the margin: a click seeks (as the other overall graphs).
  const { plotX, plotW } = plotMetrics()
  const f = (aEvent.offsetX - plotX) / plotW
  if (f < 0 || f > 1) return
  emit('seek', Math.max(0, Math.min(props.durationSec, fractionToTime(f, currentView()))))
}

// Which voice, its level (dBFS of ITS power at that moment) and its share of the total — frozen with the hit, so a
// redraw under a motionless cursor cannot make the numbers disagree with the picture.
const hoverTooltip = computed(() => {
  const h = hover.value
  if (h === null) return null
  const m = members.value[h.member]
  if (m === undefined) return null
  const own = powerDb(h.cols.voice[h.member]![h.column]!)
  const share = voiceShare(h.cols, h.member, h.column)
  return {
    name: pcmClipVoiceName(m.voice),
    rows: [
      { label: t('audio.gtrackClipFile'), value: clipFileName(m.voice) },
      { label: t('audio.voiceLevelsTime'), value: t('audio.voiceLevelsTimeValue', { sec: formatClipSec(h.cols.peakSec[h.column]!) }) },
      { label: t('audio.voiceLevelsLevel'), value: `${own.toFixed(1)} dBFS` },
      { label: t('audio.voiceLevelsShare'), value: `${(share * 100).toFixed(1)} %` },
      { label: t('audio.voiceLevelsTotal'), value: `${powerDb(h.cols.total[h.column]!).toFixed(1)} dBFS` },
    ],
  }
})
const hoverAnchor = computed(() => (hoverTooltip.value !== null ? hoverPos.value : null))

// --- repaint triggers: the canvas is imperative, so everything draw() reads is watched here -------------------------
watch([sources, master, floorDb, plotH, () => props.durationSec], () => {
  hover.value = null // the numbers behind a hit are the old columns'
  scheduleDraw()
})
watch(() => members.value.map((m) => `${m.voice.id}:${m.voice.color ?? ''}:${m.colorIndex}`).join('|'), () => scheduleDraw())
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
.overall-voice-levels {
  background: #0f172a;
  flex: 0 0 auto;
  overflow: hidden;
  position: relative;
  width: 100%;
}
.overall-voice-levels__canvas {
  display: block;
  height: 100%;
  width: 100%;
}
.overall-voice-levels__canvas--hit {
  cursor: pointer;
}

/* The tooltip's two-column grid — the same look as the score's and the clip strip's. */
.overall-voice-levels__tooltip-name {
  font-weight: 700;
  margin-bottom: 3px;
}
.overall-voice-levels__tooltip-grid {
  column-gap: 10px;
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  row-gap: 1px;
}
.overall-voice-levels__tooltip-label {
  color: var(--app-tooltip-fg-dim);
  text-align: left;
}
.overall-voice-levels__tooltip-value {
  font-variant-numeric: tabular-nums;
  text-align: left;
}
</style>

<!-- AppTooltip teleports its box to <body>, so only a global rule can cap its width (see GTrackView). -->
<style>
.overall-voice-levels__tooltip {
  max-width: 260px;
}
</style>
