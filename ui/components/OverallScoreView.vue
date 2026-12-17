<template>
  <!-- pcm-viz PCV3.2 (PCV-D10, «Партитура»): the OVERALL graph with a row per PCM voice of the schedule, in the
       schedule's voice order. A block is where the clip sounds (PCV-D4); its fill is the clip's timbre (PCV-D8) and
       its brightness the launch's volume (loudest launch of the project = fully bright), the outline the voice
       colour. Under the rows: «how many clips sound at once», one row's height per clip. Rows, blocks, hit test and
       tooltip are the clip strip's (clip-strip.ts, pcm-clip-events.ts, pcm-clip-tooltip.ts); what is new is the
       gesture: a PRESS on a block that moves is a drag — the launch point follows it (the host's setPointTime, live,
       then one journal step); a press that does not move is a click — «select this launch point»; a click anywhere
       else seeks. The selection is mirrored into data-selected-* — what a probe can read back.
       score-levels-wait SLW-D8: while the layers' levels are awaited, a text line under the canvas (DOM — the lock
       reads it) says how far the work is, or that the render stalled / was stopped; the root grows by that line. -->
  <div
    class="overall-score"
    :style="{ height: levelsNotice.length > 0 ? 'auto' : `${layout.totalHeight}px` }"
    data-overall-score
    :data-score-rows="rows.length"
    :data-score-max-count="concurrency.maxCount"
    :data-score-levels="levelsState"
    :data-score-levels-floor="levelsFloorDb ?? undefined"
    :data-selected-voice="selection?.voiceId"
    :data-selected-point="selection?.pointIndex"
  >
    <canvas
      ref="canvasEl"
      class="overall-score__canvas"
      :style="{ height: `${layout.totalHeight}px` }"
      :class="{ 'overall-score__canvas--hit': hover !== null, 'overall-score__canvas--drag': pressActive }"
      role="img"
      :aria-label="t('audio.tracksOverallScore')"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @pointerleave="onPointerLeave"
    />
    <div
      v-if="levelsNotice.length > 0"
      class="overall-score__levels-wait"
      :style="{ paddingLeft: `${GTRACK_AXIS_MARGIN.left}px` }"
      data-score-levels-wait
    >
      <span class="overall-score__levels-wait-title">{{ t('audio.scoreLevelsWaitTitle') }}</span>
      <span
        v-for="(notice, index) in levelsNotice"
        :key="notice.layer"
        class="overall-score__levels-wait-layer"
        :class="{
          'overall-score__levels-wait-layer--stall': notice.kind === 'stall',
          'overall-score__levels-wait-layer--stopped': notice.kind === 'stopped',
        }"
        :data-score-levels-wait-layer="notice.layer"
        :data-score-levels-wait-kind="notice.kind"
        :data-score-levels-wait-phase="notice.phase ?? undefined"
        :data-score-levels-wait-percent="notice.percent ?? undefined"
        :data-score-levels-wait-retry="notice.retry ?? undefined"
        @click="notice.kind === 'stopped' && openRenderStallDialog()"
      >{{ index > 0 ? ', ' : ' ' }}{{ levelsNoticeText(notice) }}</span>
    </div>
    <app-tooltip :at="hoverAnchor" class="overall-score__tooltip">
      <template v-if="hoverTooltip !== null">
        <div class="overall-score__tooltip-name">{{ hoverTooltip.name }}</div>
        <div class="overall-score__tooltip-grid">
          <template v-for="row in hoverTooltip.rows" :key="row.label">
            <span class="overall-score__tooltip-label">{{ row.label }}</span>
            <span class="overall-score__tooltip-value">{{ row.value }}</span>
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
import { clipFillColor, clipStripHitAt, clipStripRowAt, clipStripRows } from '../composables/clip-strip'
import type { GTrackPointRef } from '../composables/use-gtrack-lanes'
import type { GTrackVoice } from '../composables/gtrack-model'
import { GTRACK_AXIS_MARGIN, GTRACK_DRAG_THRESHOLD_PX } from '../composables/gtrack-plot-margins'
import { voiceDotColor } from '../composables/gtrack-voice-color'
import { pcmClipLaunches } from '../composables/pcm-clip-events'
import { CLIP_LABEL_FONT, CLIP_LABEL_PAD_PX, clipFileName, clipLabelMeasure, drawClipHatching, drawClipNameLabels, measureClipRowHeight } from '../composables/pcm-clip-draw'
import { CLIP_NAME_GAP_PX, clipNameLabelAt, rowClipNameLabels, type ClipNameLabel } from '../composables/clip-name-labels'
import { pcmClipTooltip } from '../composables/pcm-clip-tooltip'
import type { ScoreLevelsLayerNotice } from '../composables/score-levels-notice'
import { openRenderStallDialog } from '../composables/render-stall-state'
import { TIMBRE_LIGHTNESS_PCT, TIMBRE_SATURATION_PCT, pcmTimbreHue, type PcmTimbreScale } from '../composables/pcm-timbre'
import {
  createScoreDrag,
  scoreAlpha,
  scoreConcurrency,
  scoreLaunchVolume,
  scoreLayout,
  scoreLevelColumns,
  scoreLevelRows,
  scoreLevelsFloorDb,
  scoreMaxLaunchVolume,
  scoreVoices,
  type ScoreDrag,
  type ScoreDragApi,
} from '../composables/pcm-score'
import { injectTabPanelActive } from '../composables/tab-panel-activity'
import { passedThreshold } from '../composables/use-reorder-drag'
import { fractionToTime, fullWindow, timeToFraction, type TimeWindow } from '../composables/spectrogram-viewport'

const props = defineProps<{
  /** ALL the schedule's voices in schedule order — the score picks the PCM ones itself (a voice's colour index is
   *  its place in THIS list, as on the lanes' curves). */
  voices: readonly GTrackVoice[]
  durationSec: number
  /** The project's timbre scale (PCV-D8) — the host computes it; null = the blocks keep the voice colour. */
  clipTimbre: PcmTimbreScale | null
  /** The globally selected point (null = none): its launch's block gets a bright frame. */
  selection: GTrackPointRef | null
  /** The two operations of the lanes layer the drag runs through — setPointTime and settleLiveEdit. */
  dragApi: ScoreDragApi
  /** PCV3.3 (PCV-D10, PCV-D21): the two layers' levels by the engine's render — RMS per bucket of all the PCM voices
   *  of the mix and of all the other voices of the mix; null — that layer has no voices or no levels (yet). */
  layerLevels: { readonly pcm: Float32Array | null; readonly others: Float32Array | null; readonly bucketSec: number }
  /** score-levels-wait SLW-D8: what to say about the layers' levels while they are awaited (empty — no line). The host
   *  builds it with scoreLevelsLayerNotice: progress only before the first curves, stall and «stopped» always. */
  levelsNotice?: readonly ScoreLevelsLayerNotice[]
}>()
const levelsNotice = computed<readonly ScoreLevelsLayerNotice[]>(() => props.levelsNotice ?? [])

const emit = defineEmits<{
  /** A press-release on a block that did not move: the launch point (voice + index of the point that starts the launch). */
  (event: 'select-point', point: GTrackPointRef): void
  /** A click on silence / the curve: seek the playhead to this time (the host's handleSeek, as the other overall graphs). */
  (event: 'seek', sec: number): void
}>()

// The lane graphs' shared time window — the score is aligned with them by construction (same window, same side margins).
interface SharedState {
  readonly view: Ref<TimeWindow | null>
}
const shared = inject<SharedState | null>('spectrogramShared', null)
const { t } = useI18n()
const clipStore = getClipSummaryStore()

const canvasEl = ref<HTMLCanvasElement | null>(null)
let renderFrameId = 0
let resizeObserver: ResizeObserver | null = null

// --- layout: a row per PCM voice, as high as a line of the label text; the curve under them, one row per clip -----
const rowVoices = computed(() => scoreVoices(props.voices))
const clipPaths = computed<readonly string[]>(() => [...new Set(rowVoices.value.map((s) => s.voice.audioFilePath).filter((p) => p !== ''))])
const rowH = measureClipRowHeight()
const rows = computed(() => clipStripRows(rowVoices.value.length, rowH))
/** Brightness scale: the loudest launch of the project (clip length does not matter, so summaries arriving do not move it). */
const maxVolume = computed(() => scoreMaxLaunchVolume(rowVoices.value.map((s) => s.voice)))
/** «How many clips sound at once»: a voice whose summary is not ready is left out (its clip length is unknown). */
const concurrency = computed(() => scoreConcurrency(rowVoices.value.map(({ voice }) => {
  const entry = voice.audioFilePath === '' ? undefined : clipStore.entry(voice.audioFilePath)
  return { points: voice.points, clipSec: entry?.state === 'ready' ? entry.summary.durationSec : null }
})))
/** PCV3.3: the levels band's floor (dBFS) from the data itself — null: no sound in either layer, no band. */
const levelsFloorDb = computed(() => scoreLevelsFloorDb([props.layerLevels.pcm, props.layerLevels.others]))
/** SLW-D8: one layer's part of the line — «клипы — рендер 43 %», «прочие — рендер завис, повтор №1 (…)». */
function levelsNoticeText(aNotice: ScoreLevelsLayerNotice): string {
  const layer = aNotice.layer === 'pcm' ? t('audio.scoreLevelsWaitLayerPcm') : t('audio.scoreLevelsWaitLayerOthers')
  const phase = aNotice.phase === 'rendering'
    ? t('audio.scoreLevelsWaitRendering')
    : aNotice.phase === 'reading' ? t('audio.scoreLevelsWaitReading') : t('audio.scoreLevelsWaitPending')
  const state = aNotice.kind === 'stopped'
    ? t('audio.scoreLevelsWaitStopped')
    : aNotice.kind === 'stall'
      ? (aNotice.what !== null && aNotice.what !== ''
        ? t('audio.scoreLevelsWaitStallAt', { retry: aNotice.retry ?? 1, what: aNotice.what })
        : t('audio.scoreLevelsWaitStall', { retry: aNotice.retry ?? 1 }))
      : aNotice.percent !== null ? t('audio.scoreLevelsWaitPercent', { phase, percent: aNotice.percent }) : phase
  return t('audio.scoreLevelsWaitItem', { layer, state })
}
/** For probes: which layers have levels — 'pcm+others', 'pcm', 'others' or 'none'. */
const levelsState = computed(() =>
  [props.layerLevels.pcm !== null ? 'pcm' : '', props.layerLevels.others !== null ? 'others' : ''].filter((x) => x !== '').join('+') || 'none')
const layout = computed(() => scoreLayout(rows.value.length, concurrency.value.maxCount, rowH, scoreLevelRows(levelsFloorDb.value)))

function currentView(): TimeWindow {
  return shared?.view.value ?? fullWindow(props.durationSec)
}

// --- hidden-tab guard, as GTrackView's / ClipStripView's: a hidden panel's canvas has zero size — draw once on return --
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

const SELECTED_FRAME_COLOR = '#f8fafc'
/** PCV3.3: the clips' layer in the timbre scale's middle hue (clips are coloured by timbre everywhere, PCV-D8); the
 *  other voices' layer in the overall wave's colour — they are the tonal mix that wave shows. */
const LAYER_PCM_COLOR = `hsl(${pcmTimbreHue(0.5)}, ${TIMBRE_SATURATION_PCT}%, ${TIMBRE_LIGHTNESS_PCT}%)`
const LAYER_OTHERS_COLOR = '#67e8f9' // WaveformView's default colour
const CURVE_COLOR = '#94a3b8'
const SEPARATOR_COLOR = '#1e293b'
const AXIS_LABEL_COLOR = '#94a3b8'
const BLOCK_OUTLINE_ALPHA = 0.9
// PCV3.10 (PCV-D23): the names' field ends where the value labels end; the last draw's layout serves the hover.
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
  const xOf = (aSec: number): number => plotX + timeToFraction(aSec, win) * plotW

  for (const row of rows.value) {
    const { voice, colorIndex } = rowVoices.value[row.index]!
    const bottom = row.top + row.height
    ctx.fillStyle = SEPARATOR_COLOR
    ctx.fillRect(plotX, bottom - 1, plotW, 1)
    if (voice.audioFilePath === '' || voice.points.length === 0) continue
    const color = voiceDotColor(voice, colorIndex)
    const entry = clipStore.entry(voice.audioFilePath)
    ctx.save()
    ctx.beginPath()
    ctx.rect(plotX, row.top, plotW, row.height)
    ctx.clip()
    let clipSec = Infinity
    if (entry?.state === 'ready') {
      clipSec = entry.summary.durationSec
      const fill = clipFillColor(props.clipTimbre, entry, color)
      for (const launch of pcmClipLaunches(voice.points, clipSec)) {
        if (!(launch.playSec > 0)) continue
        const x0 = xOf(launch.startSec)
        const x1 = xOf(launch.startSec + launch.playSec)
        if (x1 < plotX || x0 > plotX + plotW) continue
        // Brightness = volume (the loudest launch of the project is fully bright); the outline keeps a quiet block visible.
        ctx.globalAlpha = scoreAlpha(scoreLaunchVolume(launch), maxVolume.value)
        ctx.fillStyle = fill
        ctx.fillRect(x0, row.top, x1 - x0, row.height)
        ctx.globalAlpha = BLOCK_OUTLINE_ALPHA
        ctx.strokeStyle = color
        ctx.lineWidth = 1
        ctx.strokeRect(x0 + 0.5, row.top + 0.5, Math.max(1, x1 - x0 - 1), row.height - 1)
        ctx.globalAlpha = 1
      }
    } else if (entry?.state === 'refused') {
      drawClipHatching(ctx, voice.points, color, plotX, plotW, win, (value) => bottom - value * row.height, props.durationSec, true)
    }
    // The selected launch: a bright frame round its block.
    const sel = props.selection
    if (sel !== null && sel.voiceId === voice.id && (entry?.state === 'ready' || entry?.state === 'refused')) {
      const launch = pcmClipLaunches(voice.points, clipSec).find((l) => l.pointIndex === sel.pointIndex)
      if (launch !== undefined) {
        const end = entry?.state === 'ready' ? launch.startSec + launch.playSec : Math.min(launch.startSec + launch.entrySec, props.durationSec)
        const x0 = xOf(launch.startSec)
        const x1 = xOf(end)
        ctx.strokeStyle = SELECTED_FRAME_COLOR
        ctx.lineWidth = 1
        ctx.strokeRect(x0 + 0.5, row.top + 0.5, Math.max(1, x1 - x0 - 1), row.height - 1)
      }
    }
    ctx.restore()
  }
  // PCV3.10 (PCV-D23): the file names in the left field of their rows (not on the blocks), right-aligned to the axis.
  const sources = rowVoices.value.map((s) => ({ voiceId: s.voice.id, colorIndex: s.colorIndex, name: clipFileName(s.voice) }))
  nameLabels = rowClipNameLabels(rows.value, sources, NAME_FIELD_RIGHT - CLIP_LABEL_PAD_PX, clipLabelMeasure(ctx))
  drawClipNameLabels(ctx, nameLabels, NAME_FIELD_RIGHT, (l) => {
    const voice = rowVoices.value.find((s) => s.voice.id === l.voiceId)?.voice
    return voice === undefined ? AXIS_LABEL_COLOR : voiceDotColor(voice, l.colorIndex ?? 0)
  })

  // The curve: one clip = one row's height, the bottom of the band is zero clips.
  const { steps, maxCount } = concurrency.value
  if (maxCount > 0) {
    const bandTop = layout.value.curveTop
    const bandBottom = bandTop + layout.value.curveHeight
    ctx.save()
    ctx.beginPath()
    ctx.rect(plotX, bandTop, plotW, layout.value.curveHeight)
    ctx.clip()
    ctx.fillStyle = CURVE_COLOR
    ctx.globalAlpha = 0.55
    for (const step of steps) {
      const x0 = xOf(step.startSec)
      const x1 = xOf(step.endSec)
      if (x1 < plotX || x0 > plotX + plotW) continue
      ctx.fillRect(x0, bandBottom - step.count * rowH, x1 - x0, step.count * rowH)
    }
    ctx.restore()
    ctx.fillStyle = SEPARATOR_COLOR
    ctx.fillRect(plotX, bandTop, plotW, 1)
    // The scale in the left margin: the largest number of clips at once (the band's height / one row).
    ctx.font = CLIP_LABEL_FONT
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'
    ctx.fillStyle = AXIS_LABEL_COLOR
    ctx.fillText(String(maxCount), plotX - 6, bandTop + CLIP_LABEL_PAD_PX)
  }

  // PCV3.3: the layers — the clips' level against the other voices', in dBFS: the top of the band is 0 dB, a row per
  // SCORE_DB_PER_ROW down to the floor the data itself gives (levelsFloorDb).
  const floorDb = levelsFloorDb.value
  if (floorDb !== null && layout.value.levelsHeight > 0) {
    const top = layout.value.levelsTop
    const height = layout.value.levelsHeight
    ctx.fillStyle = SEPARATOR_COLOR
    ctx.fillRect(plotX, top, plotW, 1)
    ctx.save()
    ctx.beginPath()
    ctx.rect(plotX, top, plotW, height)
    ctx.clip()
    ctx.lineWidth = 1.5
    for (const [curve, color] of [[props.layerLevels.others, LAYER_OTHERS_COLOR], [props.layerLevels.pcm, LAYER_PCM_COLOR]] as const) {
      if (curve === null) continue
      const columns = scoreLevelColumns(curve, props.layerLevels.bucketSec, win, plotX, plotW, floorDb)
      ctx.strokeStyle = color
      ctx.beginPath()
      columns.forEach((c, i) => {
        const y = top + (1 - c.unit) * (height - 1) + 0.5
        if (i === 0) ctx.moveTo(c.x, y)
        else ctx.lineTo(c.x, y)
      })
      ctx.stroke()
    }
    ctx.restore()
    // The scale and the legend in the left margin: 0 dB at the top, the floor at the bottom, the two layers' names.
    ctx.font = CLIP_LABEL_FONT
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'
    ctx.fillStyle = AXIS_LABEL_COLOR
    ctx.fillText('0', plotX - 6, top + 2)
    ctx.textBaseline = 'bottom'
    ctx.fillText(String(floorDb), plotX - 6, top + height - 2)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    let legendY = top + 2
    for (const [name, color, curve] of [[t('audio.scoreLayerClips'), LAYER_PCM_COLOR, props.layerLevels.pcm], [t('audio.scoreLayerOthers'), LAYER_OTHERS_COLOR, props.layerLevels.others]] as const) {
      if (curve === null) continue
      ctx.fillStyle = color
      ctx.fillText(name, plotX + CLIP_LABEL_PAD_PX, legendY)
      legendY += rowH
    }
  }
}

function scheduleDraw(): void {
  if (renderFrameId !== 0) return // a frame is already pending — it will draw the latest state
  renderFrameId = requestAnimationFrame(() => {
    renderFrameId = 0
    draw()
  })
}

// --- pixel -> row -> voice -> launch (the clip strip's hit test) -----------------------------------------------------
interface ScoreHitRef { readonly voiceId: number; readonly pointIndex: number }
const hover = ref<ScoreHitRef | null>(null)
/** PCV-D23: the tooltip lines of the name under the pointer (the whole of a cut name); null — no name tooltip. */
const hoverNameLines = ref<readonly string[] | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)

function plotWidth(): number {
  const canvas = canvasEl.value
  return Math.max(1, Math.floor(canvas?.clientWidth ?? 0) - GTRACK_AXIS_MARGIN.left - GTRACK_AXIS_MARGIN.right)
}
/** Fraction of the plot under offsetX, or null outside it. */
function fractionAt(aOffsetX: number): number | null {
  const f = (aOffsetX - GTRACK_AXIS_MARGIN.left) / plotWidth()
  return f < 0 || f > 1 ? null : f
}
function hitAt(aEvent: { offsetX: number; offsetY: number }): ScoreHitRef | null {
  if (canvasEl.value === null || !(props.durationSec > 0)) return null
  const f = fractionAt(aEvent.offsetX)
  if (f === null) return null
  const row = clipStripRowAt(rows.value, aEvent.offsetY)
  if (row === null) return null
  const voice = rowVoices.value[row.index]!.voice
  if (voice.audioFilePath === '') return null
  const hit = clipStripHitAt(voice.points, clipStore.entry(voice.audioFilePath), fractionToTime(f, currentView()), props.durationSec)
  return hit === null ? null : { voiceId: voice.id, pointIndex: hit.pointIndex }
}

// --- the gesture: press on a block -> drag or click; press elsewhere -> seek ---------------------------------------------
interface Press {
  readonly pointerId: number
  readonly x0: number
  readonly y0: number
  /** The block under the press (null: silence / curve / margin). */
  readonly hit: ScoreHitRef | null
  /** The drag of that block's launch point (null when the press is not on a block). */
  readonly drag: ScoreDrag | null
}
let press: Press | null = null
const pressActive = ref(false)

function endPress(): void {
  const canvas = canvasEl.value
  if (press !== null && canvas !== null && canvas.hasPointerCapture?.(press.pointerId)) canvas.releasePointerCapture(press.pointerId)
  press = null
  pressActive.value = false
  window.removeEventListener('keydown', onPressKey, true)
}
function onPressKey(aEvent: KeyboardEvent): void {
  if (aEvent.key !== 'Escape' || press === null) return
  aEvent.stopPropagation()
  press.drag?.cancel() // back to the original time, no journal step
  endPress()
}

function onPointerDown(aEvent: PointerEvent): void {
  if (aEvent.button !== 0 || !(props.durationSec > 0)) return
  const canvas = canvasEl.value
  if (canvas === null) return
  const hit = hitAt(aEvent)
  let drag: ScoreDrag | null = null
  if (hit !== null) {
    const point = props.voices.find((v) => v.id === hit.voiceId)?.points[hit.pointIndex]
    if (point !== undefined) {
      drag = createScoreDrag(props.dragApi, { voiceId: hit.voiceId, pointIndex: hit.pointIndex }, point.timeSec, plotWidth(), currentView())
    }
  }
  press = { pointerId: aEvent.pointerId, x0: aEvent.clientX, y0: aEvent.clientY, hit, drag }
  pressActive.value = true
  canvas.setPointerCapture?.(aEvent.pointerId)
  window.addEventListener('keydown', onPressKey, true)
  hover.value = null
  hoverPos.value = null
}

function onPointerMove(aEvent: PointerEvent): void {
  if (press !== null) {
    press.drag?.move(aEvent.clientX - press.x0, aEvent.clientY - press.y0)
    return
  }
  const next = hitAt(aEvent)
  if (next?.voiceId !== hover.value?.voiceId || next?.pointIndex !== hover.value?.pointIndex) hover.value = next
  // PCV-D23: a cut name in the left field shows the whole name.
  const name = next === null ? clipNameLabelAt(nameLabels, aEvent.offsetX, aEvent.offsetY, NAME_FIELD_RIGHT) : null
  hoverNameLines.value = name?.tooltip ?? null
  hoverPos.value = next !== null || hoverNameLines.value !== null ? { x: aEvent.clientX, y: aEvent.clientY } : null
}

function onPointerUp(aEvent: PointerEvent): void {
  const current = press
  if (current === null) return
  const dx = aEvent.clientX - current.x0
  const dy = aEvent.clientY - current.y0
  endPress()
  if (current.drag !== null && current.hit !== null) {
    if (current.drag.end(dx) === 'drag') return
    emit('select-point', { voiceId: current.hit.voiceId, pointIndex: current.hit.pointIndex })
    return
  }
  // Silence, the curve, a block of a voice without a point: a click seeks (as the other overall graphs), a smear does not.
  if (passedThreshold(dx, dy, GTRACK_DRAG_THRESHOLD_PX)) return
  const f = fractionAt(aEvent.offsetX)
  if (f === null) return
  emit('seek', Math.max(0, Math.min(props.durationSec, fractionToTime(f, currentView()))))
}

function onPointerCancel(): void {
  press?.drag?.cancel()
  endPress()
}
function onPointerLeave(): void {
  hover.value = null
  hoverNameLines.value = null
  hoverPos.value = null
}

// The same text as a capsule's tooltip (pcm-clip-tooltip.ts); reads the store NOW, so a summary arriving under a
// motionless cursor changes it. Over a cut name in the left field — the whole name (PCV-D23).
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
watch([rows, layout, maxVolume, concurrency], () => scheduleDraw())
watch(() => props.layerLevels, () => scheduleDraw())
// PCV-D14: ask for the summaries this score needs — all PCM voices of the project, lazily, here and not in draw()
// (the store writes its reactive map; draw only reads it). A path already asked for costs nothing. The host asks as
// well (the timbre scale needs the whole project); the store makes the second request free.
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
  press?.drag?.cancel()
  endPress()
  if (renderFrameId !== 0) cancelAnimationFrame(renderFrameId)
  resizeObserver?.disconnect()
})
</script>

<style scoped>
.overall-score {
  background: #0f172a;
  flex: 0 0 auto;
  overflow: hidden;
  position: relative;
  width: 100%;
}
.overall-score__canvas {
  display: block;
  height: 100%;
  touch-action: none;
  width: 100%;
}
/* SLW-D8: the levels line — where the levels band will be drawn, one line of small text. */
.overall-score__levels-wait {
  color: #94a3b8;
  font-size: 12px;
  line-height: 18px;
  overflow: hidden;
  padding: 0 4px 2px 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.overall-score__levels-wait-title {
  color: #cbd5e1;
}
.overall-score__levels-wait-layer--stall {
  color: #fbbf24;
}
.overall-score__levels-wait-layer--stopped {
  color: #f87171;
  /* SLW1.6: «остановлено» открывает единый диалог зависших рендеров. */
  cursor: pointer;
  text-decoration: underline dotted;
}
.overall-score__canvas--hit {
  cursor: grab;
}
.overall-score__canvas--drag {
  cursor: grabbing;
}

/* The tooltip's two-column grid — the same look as the clip strip's. */
.overall-score__tooltip-name {
  font-weight: 700;
  margin-bottom: 3px;
  white-space: pre-line; /* PCV-D23: a name tooltip may list several names, one per line */
}
.overall-score__tooltip-grid {
  column-gap: 10px;
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  row-gap: 1px;
}
.overall-score__tooltip-label {
  color: var(--app-tooltip-fg-dim);
  text-align: left;
}
.overall-score__tooltip-value {
  font-variant-numeric: tabular-nums;
  text-align: left;
}
</style>

<!-- AppTooltip teleports its box to <body>, so only a global rule can cap its width (see GTrackView). -->
<style>
.overall-score__tooltip {
  max-width: 260px;
}
</style>
