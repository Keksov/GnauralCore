// pcm-viz PCV-D6, PCV-D15 — РИСОВАНИЕ КАПСУЛ/БЛОКОВ КЛИПА НА КАНВЕ, общее у двух холстов.
//
// Раньше жило в GTrackView.vue (капсулы под кривой «Громкости», блоки режима «Клипы»). PCV2.9 («Полоса клипов»,
// PCV-D15) рисует те же блоки ещё и в ClipStripView.vue, поэтому код вынесен сюда БЕЗ изменения поведения: оба
// холста зовут одни и те же функции, и блок полосы не может разойтись с блоком режима «Клипы».
//
// Геометрия — чистая, в pcm-clip-capsules.ts; здесь только штрихи. Единицы оси — 0..1, `valueToY` переводит их в
// пиксели холста: у графика это ось с запасом под вершины, у полосы клипов — строка во всю высоту.
import type { ClipNameLabel } from './clip-name-labels'
import { clipRowHeightPx, clipTextHeightPx } from './clip-strip'
import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import { hatchSegments, pcmCapsules, pcmHatchSpans, tornEdgePolyline } from './pcm-clip-capsules'
import type { PcmClipShape } from './pcm-clip-events'
import type { TimeWindow } from './spectrogram-viewport'

// Capsule fills: the band the clip sounds in (envelope 0..V) and the clip's mirrored peaks inside it.
const CLIP_BAND_ALPHA = 0.14
const CLIP_PEAKS_ALPHA = 0.5
const CLIP_OUTLINE_ALPHA = 0.9

// The clip views' text: the file names in the left field (PCV-D23 — no longer on the blocks), the score's legend.
export const CLIP_LABEL_FONT = '10px sans-serif'
export const CLIP_LABEL_PAD_PX = 4

// pcm-viz PCV2.2: the hatching of a clip the engine refused — diagonal strokes, the voice colour.
const CLIP_HATCH_SPACING_PX = 6
const CLIP_HATCH_ALPHA = 0.6
const CLIP_HATCH_FILL_ALPHA = 0.06

/**
 * PCV3.10 (PCV-D23): высота строки текста шрифта подписей в CSS-пикселях (меряет холст) — шаг столбика имён режима
 * «Клипы» и основа высоты строки полосы и партитуры.
 */
export function measureClipTextHeight(): number {
  const ctx = document.createElement('canvas').getContext('2d')
  const fontPx = Number.parseFloat(CLIP_LABEL_FONT)
  if (ctx === null) return fontPx
  ctx.font = CLIP_LABEL_FONT
  return clipTextHeightPx(ctx.measureText('Mg'), fontPx)
}

/**
 * PCV-D15: высота строки блока клипа в CSS-пикселях — строка текста подписи (меряет холст) + отступ сверху и
 * снизу. Одна для полосы клипов и партитуры (PCV3.2): строка партитуры — та же строка полосы. С PCV-D23 имя стоит
 * в левом поле строки, а не на блоке, — высота та же.
 */
export function measureClipRowHeight(): number {
  return clipRowHeightPx(measureClipTextHeight(), CLIP_LABEL_PAD_PX)
}

/** The clip's file name (no folders) — what the left field (PCV-D23) and the tooltips show. */
export function clipFileName(voice: Pick<GTrackVoice, 'audioFilePath' | 'description'>): string {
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

/**
 * PCV-D6: one capsule per launch visible in the window (geometry — pcmCapsules). Column values are in
 * axis units 0..1; x runs through column centres, clamped to the capsule's exact edges so the start of
 * a launch and the end of the clip land on their own pixels. The outline and the launch mark are the voice
 * colour — on a lane with several PCM voices each voice's capsules carry their own; the two fills (the
 * sounding band and the peaks) are `fillColor`, the clip's timbre colour (PCV2.3, PCV-D8).
 */
export function drawClipCapsules(
  ctx: CanvasRenderingContext2D,
  pts: readonly GTrackPoint[],
  shape: PcmClipShape,
  color: string,
  fillColor: string,
  plotX: number,
  plotW: number,
  win: TimeWindow,
  valueToY: (value: number) => number,
  block = false,
): void {
  const y0 = valueToY(0)
  // PCV-D15: block = the clip lane / strip — full-height blocks. PCV-D23: no file name on them (the left field has it).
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
  }
}

/**
 * PCV3.10 (PCV-D23): the names in the left field — right-aligned to the axis (as the value labels), each in its voice
 * colour, «+N» in the axis label colour. Layout and truncation — clip-name-labels.ts; here only the strokes.
 */
export function drawClipNameLabels(
  ctx: CanvasRenderingContext2D,
  labels: readonly ClipNameLabel[],
  rightX: number,
  colorOf: (label: ClipNameLabel) => string,
): void {
  ctx.font = CLIP_LABEL_FONT
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (const l of labels) {
    ctx.fillStyle = colorOf(l)
    ctx.fillText(l.text, rightX, (l.top + l.bottom) / 2)
  }
}

/** PCV3.10: the text width a name is fitted to — measured in the labels' font on the canvas that draws them. */
export function clipLabelMeasure(ctx: CanvasRenderingContext2D): (aText: string) => number {
  ctx.font = CLIP_LABEL_FONT
  return (aText) => ctx.measureText(aText).width
}

/**
 * PCV-D6: «клип, который движок не загрузит, — штриховка на всю длину отрезка». One hatched area per
 * segment (the polygon under the straight volume line from the point to the next one), clipped to it.
 * Geometry — pcmHatchSpans/hatchSegments; here only the strokes. `endCapSec` — the schedule's length (the
 * window may run past it, Free Hand): a static voice is hatched no further.
 */
export function drawClipHatching(
  ctx: CanvasRenderingContext2D,
  pts: readonly GTrackPoint[],
  color: string,
  plotX: number,
  plotW: number,
  win: TimeWindow,
  valueToY: (value: number) => number,
  endCapSec: number,
  block = false,
): void {
  const y0 = valueToY(0)
  for (const s of pcmHatchSpans(pts, { startSec: win.startSec, endSec: win.endSec, plotW }, endCapSec)) {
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
