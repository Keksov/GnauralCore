// AH4 (audacity-hotkeys, AH-D1/AH-D6/AH-D13): the pure time-axis rules behind the keyboard's
// position and selection commands. Vue-free and DOM-free so they can be unit-tested; TracksPanel
// binds them to the shared selection and the transport.
//
// A span here is time only. The shared selection also carries a frequency band (topLo/topHi); the
// caller keeps that, and seeds the full band for a selection made from the keyboard.

export interface TimeSpan {
  readonly startSec: number
  readonly endSec: number
}

/** Audacity's "long period" default, used by Shift+, / Shift+. (AH-D13). */
export const LONG_JUMP_SEC = 15
/** Step for ←/→ and for extending/contracting the selection — Audacity uses one for both. */
export const SEEK_STEP_SEC = 1

function clampSec(aSec: number, aDurationSec: number): number {
  if (!(aSec > 0)) return 0
  return aSec > aDurationSec ? aDurationSec : aSec
}

function span(aOneSec: number, aOtherSec: number, aDurationSec: number): TimeSpan {
  const lo = clampSec(Math.min(aOneSec, aOtherSec), aDurationSec)
  const hi = clampSec(Math.max(aOneSec, aOtherSec), aDurationSec)
  return { startSec: lo, endSec: hi }
}

/**
 * Shift+← / Shift+→ — grow the selection outward by a step (Audacity's Selection Extend Left/Right).
 * With no selection yet the playhead seeds a zero-width one, so the first press selects exactly one
 * step from the current position — the same thing Audacity does from its cursor.
 */
export function selectionExtend(
  aSelection: TimeSpan | null,
  aPlayheadSec: number,
  aSide: 'left' | 'right',
  aStepSec: number,
  aDurationSec: number,
): TimeSpan {
  const base = aSelection ?? { startSec: aPlayheadSec, endSec: aPlayheadSec }
  return aSide === 'left'
    ? span(base.startSec - aStepSec, base.endSec, aDurationSec)
    : span(base.startSec, base.endSec + aStepSec, aDurationSec)
}

/**
 * Ctrl+Shift+→ / Ctrl+Shift+← — shrink the selection from one side (Audacity's Selection Contract
 * Left/Right). Contracting past zero width does NOT invert the span: the selection is dropped
 * instead, which is the only sensible end state for a model that has no zero-width "cursor
 * selection". Nothing to contract with no selection.
 */
export function selectionContract(
  aSelection: TimeSpan | null,
  aSide: 'left' | 'right',
  aStepSec: number,
): TimeSpan | null {
  if (aSelection === null) return null
  const next = aSide === 'left'
    ? { startSec: aSelection.startSec + aStepSec, endSec: aSelection.endSec }
    : { startSec: aSelection.startSec, endSec: aSelection.endSec - aStepSec }
  return next.endSec - next.startSec <= 0 ? null : next
}

/**
 * Shift+J / Shift+K (owner 2026-07-29) — grow the selection to the next point BEYOND the matching
 * edge, so holding the key walks outward point by point. The first version measured from the
 * playhead, which made repeated presses idempotent: the playhead never moves, so the same point kept
 * being selected.
 *
 * With no selection the playhead seeds a zero-width one, so the first press still selects from the
 * position to the neighbouring point. Returns null when there is no point left on that side — the
 * caller leaves the selection alone (no wrap-around, matching J/K themselves).
 */
export function selectionExtendToPoint(
  aSelection: TimeSpan | null,
  aPlayheadSec: number,
  aTimes: readonly number[],
  aSide: 'left' | 'right',
  aDurationSec: number,
): TimeSpan | null {
  const base = aSelection ?? { startSec: aPlayheadSec, endSec: aPlayheadSec }
  if (aSide === 'left') {
    const target = prevPointTime(aTimes, base.startSec)
    return target === null ? null : span(target, base.endSec, aDurationSec)
  }
  const target = nextPointTime(aTimes, base.endSec)
  return target === null ? null : span(base.startSec, target, aDurationSec)
}

/**
 * Ctrl+Shift+K / Ctrl+Shift+J (owner 2026-07-29) — shrink the selection to the next point INSIDE it.
 * The side follows Audacity's crossed convention already used by Ctrl+Shift+←/→: the key names the
 * direction the boundary travels, so contracting from the left moves the left edge rightward.
 *
 * Returns null (drop the selection) when the shrink would collapse it, including the case where the
 * selection holds no point to stop at — by points there is nowhere left to shrink to. Same rule as
 * the arrow-driven contract.
 */
export function selectionContractToPoint(
  aSelection: TimeSpan | null,
  aTimes: readonly number[],
  aSide: 'left' | 'right',
): TimeSpan | null {
  if (aSelection === null) return null
  if (aSide === 'left') {
    const target = nextPointTime(aTimes, aSelection.startSec)
    if (target === null || target >= aSelection.endSec) return null
    return { startSec: target, endSec: aSelection.endSec }
  }
  const target = prevPointTime(aTimes, aSelection.endSec)
  if (target === null || target <= aSelection.startSec) return null
  return { startSec: aSelection.startSec, endSec: target }
}

/**
 * Shift+Home / Shift+End — select from the playhead to a target time. Audacity's "Selection to
 * Start/End" reduces to this.
 */
export function selectionToTarget(
  aPlayheadSec: number,
  aTargetSec: number,
  aDurationSec: number,
): TimeSpan | null {
  const result = span(aPlayheadSec, aTargetSec, aDurationSec)
  return result.endSec - result.startSec <= 0 ? null : result
}

/** Shift+, / Shift+. and Home / End — a plain clamped seek target. */
export function seekTarget(aFromSec: number, aDeltaSec: number, aDurationSec: number): number {
  return clampSec(aFromSec + aDeltaSec, aDurationSec)
}

/**
 * J / K (AH-D6) — the focused lane's point nearest to the left / right of the current position.
 * `aTimes` need not be sorted. Returns null at the outer point (no wrap-around, matching the way
 * Up/Down stop at the ends of the stack).
 *
 * The comparison is strict, so holding J walks point by point instead of sticking to the one the
 * playhead already sits on. EPSILON absorbs the float error of a seek that landed on a point.
 */
const POINT_EPSILON_SEC = 1e-6
export function prevPointTime(aTimes: readonly number[], aFromSec: number): number | null {
  let best: number | null = null
  for (const time of aTimes) {
    if (time >= aFromSec - POINT_EPSILON_SEC) continue
    if (best === null || time > best) best = time
  }
  return best
}
export function nextPointTime(aTimes: readonly number[], aFromSec: number): number | null {
  let best: number | null = null
  for (const time of aTimes) {
    if (time <= aFromSec + POINT_EPSILON_SEC) continue
    if (best === null || time < best) best = time
  }
  return best
}
