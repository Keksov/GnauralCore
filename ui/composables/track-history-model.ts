// track-editor-detach TD4.4 (TD-D12): the wire contract of «История трека» — what crosses the
// @panel bridge when the companion rides into the editor's detached window.
//
// The journal panel itself is NOT touched (all 1679 lines of it): it already takes its journal as a
// source object (UndoJournalSource, TE-D16), so the child window can hand it a source built from a
// pushed snapshot instead of one built from the singletons it has no access to (PW-D11).
//
// Everything here is plain JSON. The steps are the journal's own step records, which are written to
// disk as JSON already — so «serializable» is not a new property we have to maintain, it is what a
// journal step has always been.
import type { GTrackUndoStep } from './gtrack-model'

export interface TrackHistorySnapshot {
  /** OLDEST FIRST, exactly as UndoJournalSource requires — the rows of THIS track. */
  readonly steps: readonly GTrackUndoStep[]
  readonly cursor: number
  /** Steps already written to the server log; a Set does not survive the wire, an array does. */
  readonly persistedIds: readonly string[]
  /** Commit id by 1-based row position (index = position − 1) — the sync `undoLogCidAt` seam. */
  readonly cids: readonly (string | null)[]
}

export const EMPTY_TRACK_HISTORY_SNAPSHOT: TrackHistorySnapshot = {
  steps: [],
  cursor: 0,
  persistedIds: [],
  cids: [],
}

/**
 * One gesture. The journal of a track has exactly one mutating action (JF-D12): «Применить» on a row
 * reconstructs the track at that position and writes the difference as ONE new entry. Tags, branches,
 * deep history and clearing are declared unavailable for this journal (TE-D16), so there is nothing
 * else the panel can ask for — and a capability the source says it lacks is a control the panel does
 * not render at all.
 */
export type TrackHistoryAction = { readonly kind: 'rollback-to'; readonly target: number }
