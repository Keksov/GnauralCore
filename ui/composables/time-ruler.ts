// gnauralcore-audit-fixes GAF4.2 (GAF-D11): линейка времени дорожки — одна на графики дорожки, волны и спектра
// (GTrackView, WaveformView, SpectrogramView). Линейка обзорной полосы (SpectrogramMinimap) другая: без малых делений.
//
// SF16.6: деления в духе Audacity — подпись примерно на каждые 90 px и короткие малые деления между ними.
// SF25: деления яркие и высокие, чтобы читались на тёмном поле.
import { formatTimeSec, timeAxisTicksWithMinor, type AxisTick } from './spectrogram-axes'

const RULER_COLOR = '#cbd5e1'
const MINOR_TICK_PX = 3
const MAJOR_TICK_PX = 6
const LABEL_GAP_PX = 7

/** Деление на краю поля не выходит за него: последняя колонка — внутри. */
function tickX(aPlotX: number, aPlotW: number, aPosition: number): number {
  return Math.min(aPlotX + aPlotW - 1, Math.max(aPlotX, aPlotX + aPosition * aPlotW))
}

function strokeTick(aCtx: CanvasRenderingContext2D, aX: number, aEdgeY: number, aDy: number): void {
  aCtx.beginPath()
  aCtx.moveTo(aX, aEdgeY)
  aCtx.lineTo(aX, aEdgeY + aDy)
  aCtx.stroke()
}

/** Одна линейка от края `aEdgeY`: `aDir` 1 — вниз, −1 — вверх. */
function drawRuler(
  aCtx: CanvasRenderingContext2D, aPlotX: number, aPlotW: number, aEdgeY: number, aDir: 1 | -1,
  aMajor: readonly AxisTick[], aMinor: readonly AxisTick[], aMajorStep: number,
): void {
  aCtx.strokeStyle = RULER_COLOR
  aCtx.lineWidth = 1
  for (const tick of aMinor) strokeTick(aCtx, tickX(aPlotX, aPlotW, tick.position), aEdgeY, aDir * MINOR_TICK_PX)
  aCtx.lineWidth = 1.5
  aCtx.textBaseline = aDir === 1 ? 'top' : 'bottom'
  for (const tick of aMajor) {
    const x = tickX(aPlotX, aPlotW, tick.position)
    strokeTick(aCtx, x, aEdgeY, aDir * MAJOR_TICK_PX)
    aCtx.fillText(formatTimeSec(tick.value, aMajorStep), x, aEdgeY + aDir * LABEL_GAP_PX)
  }
}

/**
 * Линейки времени поля (plotX, plotY, plotW, plotH) для окна [aStartSec, aEndSec]: под полем и (или) над ним.
 * Цвет подписи — текущий fillStyle: его ставит вызывающий вместе со шрифтом, как и для подписей своей оси.
 */
export function drawTimeRulers(
  aCtx: CanvasRenderingContext2D, aPlotX: number, aPlotY: number, aPlotW: number, aPlotH: number,
  aStartSec: number, aEndSec: number, aBelow: boolean, aAbove: boolean,
): void {
  aCtx.textAlign = 'center'
  const targetMajor = Math.max(4, Math.min(14, Math.round(aPlotW / 90)))
  const { major, minor, majorStep } = timeAxisTicksWithMinor(aStartSec, aEndSec, targetMajor)
  if (aBelow) drawRuler(aCtx, aPlotX, aPlotW, aPlotY + aPlotH, 1, major, minor, majorStep)
  if (aAbove) drawRuler(aCtx, aPlotX, aPlotW, aPlotY, -1, major, minor, majorStep)
}
