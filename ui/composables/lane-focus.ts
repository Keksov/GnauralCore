// AH2.1/AH2.4 (audacity-hotkeys, AH-D3, AH-D14): the pure focus-navigation rules for the track
// stack. Audacity gives the track panel a FOCUSED track that the keyboard addresses (Up/Down move
// it, Shift+U mutes it, Shift+C deletes it); we had no such notion.
//
// AH2.4 (owner 2026-07-29): the focus walks the OVERALL wave/spectrum graphs too, not just the
// gtrack lanes, so a stop is identified by an opaque key rather than a lane id — see focusStopKey()
// in TracksPanel. These helpers stay generic over the key type (they only ever compare with
// indexOf/includes) so both the lane-id and the string-key callers share one tested implementation.
// The reactive half lives in lane-selection.ts.

/**
 * Move the focus by `aDelta` positions. NO wrap-around — Audacity stops at the ends, and wrapping
 * would make a held arrow key cycle forever. An absent (or stale) focus lands on the FIRST stop in
 * either direction: the first arrow press is "start navigating", not "step from nowhere".
 */
export function focusByDelta<T>(
  aStops: readonly T[],
  aCurrent: T | null,
  aDelta: number,
): T | null {
  if (aStops.length === 0) return null
  const index = aCurrent === null ? -1 : aStops.indexOf(aCurrent)
  if (index < 0) return aStops[0] ?? null
  const next = index + aDelta
  if (next < 0 || next >= aStops.length) return aCurrent // clamped at the end, focus unchanged
  return aStops[next] ?? null
}

/** Ctrl+Home / Ctrl+End — jump to the first / last stop. */
export function focusEdge<T>(aStops: readonly T[], aEdge: 'first' | 'last'): T | null {
  if (aStops.length === 0) return null
  return (aEdge === 'first' ? aStops[0] : aStops[aStops.length - 1]) ?? null
}

/**
 * Where the focus goes when a stop disappears (a lane deleted by Shift+C, or hidden). `aStops` is
 * the list BEFORE the removal. Removing a stop that isn't focused leaves the focus alone; removing
 * the focused one hands it to the NEXT stop, or to the new last one when the tail was removed.
 */
export function focusAfterRemoval<T>(
  aStops: readonly T[],
  aRemoved: T,
  aCurrent: T | null,
): T | null {
  if (aCurrent !== aRemoved) return aCurrent
  const remaining = aStops.filter((stop) => stop !== aRemoved)
  if (remaining.length === 0) return null
  const index = aStops.indexOf(aRemoved)
  const nextIndex = Math.min(index, remaining.length - 1)
  return remaining[nextIndex] ?? null
}

/** Drop a focus that no longer points at a live stop (lane hidden, file reloaded, undo). */
export function clampFocus<T>(aStops: readonly T[], aCurrent: T | null): T | null {
  if (aCurrent === null) return null
  return aStops.includes(aCurrent) ? aCurrent : null
}

// AH2.4 (AH-D14): focus-stop keys. A stop is either a lane or one of the two overall graphs, so the
// stack's focus order can mix them; TracksPanel builds the full ordered list.
export function laneFocusStop(aLaneId: number): string {
  return `lane:${aLaneId}`
}
export function laneIdOfFocusStop(aStop: string | null): number | null {
  if (aStop === null || !aStop.startsWith('lane:')) return null
  const id = Number(aStop.slice('lane:'.length))
  return Number.isFinite(id) ? id : null
}
