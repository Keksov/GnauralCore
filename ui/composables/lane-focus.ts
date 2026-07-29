// AH2.1 (audacity-hotkeys, AH-D3): the pure focus-navigation rules for the track stack. Audacity
// gives the track panel a FOCUSED track that the keyboard addresses (Up/Down move it, Shift+U mutes
// it, Shift+C deletes it); we had no such notion. These functions work on the ordered list of
// VISIBLE lane ids so they can be unit-tested without Vue — the reactive half lives in
// use-gtrack-lanes.ts.

/**
 * Move the focus by `aDelta` positions. NO wrap-around — Audacity stops at the ends, and wrapping
 * would make a held arrow key cycle forever. An absent (or stale) focus lands on the FIRST lane in
 * either direction: the first arrow press is "start navigating", not "step from nowhere".
 */
export function focusByDelta(
  aIds: readonly number[],
  aCurrent: number | null,
  aDelta: number,
): number | null {
  if (aIds.length === 0) return null
  const index = aCurrent === null ? -1 : aIds.indexOf(aCurrent)
  if (index < 0) return aIds[0] ?? null
  const next = index + aDelta
  if (next < 0 || next >= aIds.length) return aCurrent // clamped at the end, focus unchanged
  return aIds[next] ?? null
}

/** Ctrl+Home / Ctrl+End — jump to the first / last lane. */
export function focusEdge(aIds: readonly number[], aEdge: 'first' | 'last'): number | null {
  if (aIds.length === 0) return null
  return (aEdge === 'first' ? aIds[0] : aIds[aIds.length - 1]) ?? null
}

/**
 * Where the focus goes when a lane disappears (deleted by Shift+C, or hidden). `aIds` is the list
 * BEFORE the removal. Removing a lane that isn't focused leaves the focus alone; removing the
 * focused one hands it to the NEXT lane, or to the new last one when the tail was removed.
 */
export function focusAfterRemoval(
  aIds: readonly number[],
  aRemovedId: number,
  aCurrent: number | null,
): number | null {
  if (aCurrent !== aRemovedId) return aCurrent
  const remaining = aIds.filter((id) => id !== aRemovedId)
  if (remaining.length === 0) return null
  const index = aIds.indexOf(aRemovedId)
  const nextIndex = Math.min(index, remaining.length - 1)
  return remaining[nextIndex] ?? null
}

/** Drop a focus that no longer points at a visible lane (lane hidden, file reloaded, undo). */
export function clampFocus(aIds: readonly number[], aCurrent: number | null): number | null {
  if (aCurrent === null) return null
  return aIds.includes(aCurrent) ? aCurrent : null
}
