// track-editor TE4.4 follow-up (owner, 2026-07-30): the journal panel's ORDER INVARIANT, written down
// and checkable.
//
// The panel renders one component for every journal, but it relies on its source handing steps in
// CHRONOLOGICAL order — oldest first. It prepends the synthetic «Исходное состояние» row, numbers the
// undo cursor upward from it, and reverses the whole list itself for the «newest first» view. The main
// journal satisfies this for free (GTrackHistory.steps is an append-only array), so the rule was never
// written down — and the first second implementation, the per-track draft source, broke it: the initial
// row stayed at the bottom while new rows piled up right above it.
//
// A shared component is only as shared as its contract, so the rule now lives here, is verified by the
// panel in development, and is unit-tested. Vue-free on purpose: `bun test` must be able to load it.
import type { GTrackUndoStep } from './gtrack-model'

/**
 * The index of the first step that breaks the oldest-first order, or null when the list is fine.
 * Equal timestamps are allowed (a batch can share one `atMs`) — only going BACK in time is a breach.
 */
export function findOutOfOrderStep(steps: readonly GTrackUndoStep[]): number | null {
  for (let i = 1; i < steps.length; i += 1) {
    if (steps[i]!.atMs < steps[i - 1]!.atMs) return i
  }
  return null
}

/**
 * Development guard for a journal source. Returns a message when the source violates the order
 * invariant, so the caller can warn once instead of the panel silently rendering upside down.
 */
export function describeStepOrderBreach(sourceId: string, steps: readonly GTrackUndoStep[]): string | null {
  const index = findOutOfOrderStep(steps)
  if (index === null) return null
  return `[undo-journal] source "${sourceId}" supplied steps out of chronological order at index ${index} `
    + `(${steps[index - 1]!.atMs} then ${steps[index]!.atMs}). The panel expects OLDEST FIRST — it adds the `
    + 'initial-state row itself and reverses the list for the newest-first view.'
}
