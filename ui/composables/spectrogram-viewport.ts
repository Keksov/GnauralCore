import { chooseZoom } from './spectrogram-render'

// Pure (Vue-free) time-viewport model for spectrogram zoom/pan (U3.2). A viewport
// is a visible [startSec, endSec] window inside [0, durationSec]; the composable
// drives the worker get-tile via setView(window, zoomTier).

export interface TimeWindow {
  readonly startSec: number
  readonly endSec: number
}

/** A spectrogram area selection: time span + top-fraction band [0..1] (0=top). */
export interface SpectrogramSelection {
  readonly timeStartSec: number
  readonly timeEndSec: number
  readonly topLo: number
  readonly topHi: number
}

/** Smallest visible window (guards against zooming in to nothing). */
export const MIN_WINDOW_SEC = 0.02

export function fullWindow(aDurationSec: number): TimeWindow {
  return { startSec: 0, endSec: Math.max(MIN_WINDOW_SEC, aDurationSec) }
}

/** Clamp a window into [0, duration], keeping width where possible, min width enforced. */
export function clampWindow(aWindow: TimeWindow, aDurationSec: number): TimeWindow {
  const duration = Math.max(MIN_WINDOW_SEC, aDurationSec)
  let width = Math.min(duration, Math.max(MIN_WINDOW_SEC, aWindow.endSec - aWindow.startSec))
  let start = aWindow.startSec
  if (start < 0) start = 0
  if (start + width > duration) start = duration - width
  if (start < 0) start = 0
  return { startSec: start, endSec: start + width }
}

/**
 * Zoom around an anchor fraction (0..1) within the current window. factor < 1
 * zooms in (narrows), factor > 1 zooms out. The anchored time stays put.
 */
export function zoomWindow(
  aWindow: TimeWindow,
  aFactor: number,
  aAnchorFraction: number,
  aDurationSec: number,
): TimeWindow {
  const duration = Math.max(MIN_WINDOW_SEC, aDurationSec)
  const width = Math.max(MIN_WINDOW_SEC, aWindow.endSec - aWindow.startSec)
  const anchor = aAnchorFraction < 0 ? 0 : aAnchorFraction > 1 ? 1 : aAnchorFraction
  const anchorSec = aWindow.startSec + anchor * width
  const newWidth = Math.min(duration, Math.max(MIN_WINDOW_SEC, width * aFactor))
  const start = anchorSec - anchor * newWidth
  return clampWindow({ startSec: start, endSec: start + newWidth }, duration)
}

/** Pan by a time delta, keeping the width (clamped at the edges). */
export function panWindow(aWindow: TimeWindow, aDeltaSec: number, aDurationSec: number): TimeWindow {
  const width = aWindow.endSec - aWindow.startSec
  return clampWindow(
    { startSec: aWindow.startSec + aDeltaSec, endSec: aWindow.startSec + aDeltaSec + width },
    aDurationSec,
  )
}

/** Default reveal margin: the point lands 10% of the window width inside the nearer edge. */
export const REVEAL_MARGIN_FRACTION = 0.1

/**
 * Keep a time visible: if it falls outside the window, pan the view minimally so it sits just
 * inside the nearer edge (Audacity-style follow), leaving a margin of `aMarginFraction` of the
 * window width. A time already inside the window returns the SAME window object — callers rely on
 * that to stay a no-op.
 *
 * VF1.0 (VF-D4): extracted from the two identical followPlayhead copies (GTrackView.vue,
 * SpectrogramView.vue, which differed only in where they read the duration) so the gesture is the
 * SAME BY CONSTRUCTION rather than a lookalike copy that can drift — same precedent as
 * zoomUnitWindow (GT11.13). viewport-follow-point reuses it for the selected point.
 */
export function revealSec(
  aWindow: TimeWindow,
  aSec: number,
  aDurationSec: number,
  aMarginFraction: number = REVEAL_MARGIN_FRACTION,
): TimeWindow {
  const margin = (aWindow.endSec - aWindow.startSec) * aMarginFraction
  if (aSec < aWindow.startSec) {
    return panWindow(aWindow, aSec - margin - aWindow.startSec, aDurationSec)
  }
  if (aSec > aWindow.endSec) {
    return panWindow(aWindow, aSec + margin - aWindow.endSec, aDurationSec)
  }
  return aWindow
}

/** True when the window covers (essentially) the whole clip. */
/**
 * A NORMALIZED [0,1] view window over some full range — the spectrogram's frequency band (SF15.1)
 * and, since GT11.13, a gtrack lane's value (Y) range. {lo:0, hi:1} = the full range.
 */
export interface UnitWindow {
  readonly lo: number
  readonly hi: number
}
export const FULL_UNIT: UnitWindow = { lo: 0, hi: 1 }

/**
 * Zoom a normalized view window about an anchor (0 = bottom, 1 = top); factor < 1 zooms in. Clamped
 * to [0,1] and to aMinSpan, so zooming out simply lands back on the full range.
 *
 * GT11.13: extracted verbatim from SpectrogramView's local zoomFreq so the gtrack lane's Alt+wheel is
 * the SAME gesture BY CONSTRUCTION (both call this) rather than a lookalike copy that can drift.
 */
export function zoomUnitWindow(aWindow: UnitWindow, aFactor: number, aAnchorBottom: number, aMinSpan: number): UnitWindow {
  const span = Math.max(aMinSpan, aWindow.hi - aWindow.lo)
  const anchorFraction = Math.min(1, Math.max(0, aAnchorBottom))
  const anchor = aWindow.lo + anchorFraction * span
  let newSpan = Math.min(1, Math.max(aMinSpan, span * aFactor))
  let lo = anchor - anchorFraction * newSpan
  if (lo < 0) lo = 0
  if (lo + newSpan > 1) lo = 1 - newSpan
  if (lo < 0) {
    lo = 0
    newSpan = 1
  }
  return { lo, hi: lo + newSpan }
}

/** Pan a normalized view window by a fraction delta, clamped to [0,1] (span preserved). */
export function panUnitWindow(aWindow: UnitWindow, aDelta: number): UnitWindow {
  const span = aWindow.hi - aWindow.lo
  let lo = aWindow.lo + aDelta
  if (lo < 0) lo = 0
  if (lo + span > 1) lo = 1 - span
  return { lo, hi: lo + span }
}

export function isFullWindow(aWindow: TimeWindow, aDurationSec: number): boolean {
  return aWindow.startSec <= 1e-6 && aWindow.endSec >= aDurationSec - 1e-6
}

/**
 * AH3.1 (audacity-hotkeys, AH-D10): a window of `aSpanSec` centred on a time — Audacity's Zoom
 * Normal (Ctrl+2), which snaps to a fixed scale around the cursor rather than fitting the clip.
 */
export function windowAroundSec(
  aCenterSec: number,
  aSpanSec: number,
  aDurationSec: number,
): TimeWindow {
  const span = Math.max(MIN_WINDOW_SEC, aSpanSec)
  const start = aCenterSec - span / 2
  return clampWindow({ startSec: start, endSec: start + span }, aDurationSec)
}

/**
 * AH3.1 (AH-D10): Zoom Toggle (Shift+Z). Audacity flips between two configurable zoom presets; we
 * have no preset setting, so the pair is "the whole clip" and "the last window you were zoomed to".
 * Returns both the next view and the window to remember, so the caller keeps no branching of its
 * own. From the full view with nothing remembered the view stays put — a first Shift+Z on an
 * untouched clip must not invent a zoom level.
 */
export function zoomTogglePlan(
  aWindow: TimeWindow,
  aRemembered: TimeWindow | null,
  aDurationSec: number,
): { readonly view: TimeWindow; readonly remember: TimeWindow | null } {
  if (isFullWindow(aWindow, aDurationSec)) {
    if (aRemembered === null) return { view: aWindow, remember: null }
    return { view: clampWindow(aRemembered, aDurationSec), remember: aRemembered }
  }
  return { view: fullWindow(aDurationSec), remember: aWindow }
}

/** Fraction (0..1 inside the window) of a time within the window; may be <0 or >1. */
export function timeToFraction(aSec: number, aWindow: TimeWindow): number {
  const width = aWindow.endSec - aWindow.startSec
  if (width <= 0) return 0
  return (aSec - aWindow.startSec) / width
}

/** Inverse of timeToFraction: a window-relative fraction back to seconds. */
export function fractionToTime(aFraction: number, aWindow: TimeWindow): number {
  return aWindow.startSec + aFraction * (aWindow.endSec - aWindow.startSec)
}

/**
 * new-project NP7.11 (NP-D39): the part of a view window that has AUDIO under it, and where in the
 * window it sits (`offset`/`fraction` — fractions of the window width).
 *
 * The waveform peaks query clamps its range to the decoded samples and spreads ALL the requested
 * buckets over what is left (TFftwAnalysis.ComputePeaks, SpectrumCore). A window reaching past the
 * end of the audio — Free Hand's margin on the time axis — therefore came back as a wave STRETCHED
 * across the whole plot, out of step in time with the curves, the spectrum tiles and the playhead
 * drawn over the same window. So ask for the covered part only, with the columns it really takes,
 * and draw it there.
 *
 * A window wholly inside the audio yields ITSELF with every column (offset 0, fraction 1): the query
 * is then exactly the one made before this existed. null — no audio anywhere in the window.
 */
export interface AudioSpan {
  readonly startSec: number
  readonly endSec: number
  readonly columns: number
  readonly offset: number
  readonly fraction: number
}

export function audioSpanInWindow(aWindow: TimeWindow, aAudioSec: number, aColumns: number): AudioSpan | null {
  const width = aWindow.endSec - aWindow.startSec
  if (!(width > 0) || !(aAudioSec > 0) || !(aColumns >= 1)) return null
  const startSec = Math.max(0, aWindow.startSec)
  const endSec = Math.min(aAudioSec, aWindow.endSec)
  if (!(endSec > startSec)) return null
  if (startSec === aWindow.startSec && endSec === aWindow.endSec) {
    return { startSec, endSec, columns: aColumns, offset: 0, fraction: 1 }
  }
  const fraction = (endSec - startSec) / width
  return {
    startSec,
    endSec,
    columns: Math.max(1, Math.round(aColumns * fraction)),
    offset: (startSec - aWindow.startSec) / width,
    fraction,
  }
}

/**
 * Overview-pyramid tier for a visible window: maps the visible full-resolution
 * frame span to ~`columns` pixels (reuses chooseZoom).
 */
export function viewportZoomTier(
  aWindow: TimeWindow,
  aDurationSec: number,
  aFrameCount: number,
  aColumns: number,
): number {
  if (aDurationSec <= 0 || aFrameCount <= 0) return 0
  const width = Math.max(MIN_WINDOW_SEC, aWindow.endSec - aWindow.startSec)
  const visibleFrames = Math.max(1, Math.round((width / aDurationSec) * aFrameCount))
  return chooseZoom(visibleFrames, aColumns)
}
