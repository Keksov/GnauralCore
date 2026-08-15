// track-editor-detach TD4.4 (TD-D12): an UndoJournalSource assembled from a PUSHED snapshot, for
// the «История трека» companion running in the editor's detached window.
//
// This is the whole trick of the phase: UndoJournalPanel already talks to its journal through an
// object (TE-D16), and that object does not have to be backed by singletons. Here the reads come
// from the snapshot the main window pushes, and the single mutation this journal has (JF-D12:
// «Применить» on a row) goes back as one bridged action. The panel cannot tell the difference — and
// so the companion behaves in the child window exactly as it does in the main one.
//
// Capabilities are declared the same way as in the live source (TE-D16: declared, not emulated), so
// the panel hides branches, deep history, tags and clearing rather than showing dead controls.
import { computed, type ComputedRef } from 'vue'
import type { UndoJournalSource } from './undo-journal-source'
import type { TrackHistoryAction, TrackHistorySnapshot } from './track-history-model'

export function useRemoteTrackHistorySource(
  snapshot: () => TrackHistorySnapshot,
  emit: (action: TrackHistoryAction) => void,
): UndoJournalSource & { readonly reload: () => Promise<void> } {
  const empty = <T>(value: T): ComputedRef<T> => computed(() => value)

  return {
    id: 'track-history',
    capabilities: { branches: false, deepHistory: false, tags: false, clearing: false },

    undoSteps: computed(() => snapshot().steps),
    undoCursor: computed(() => snapshot().cursor),
    persistedUndoStepIds: computed<ReadonlySet<string>>(() => new Set(snapshot().persistedIds)),
    undoLogCidAt: (position: number): string | null => snapshot().cids[position - 1] ?? null,

    /**
     * The rollback runs in the MAIN window, against the live model — the child has no model to
     * reconstruct from. `true` is optimistic by necessity (the answer would need a round trip); if
     * the main window declines, no new snapshot arrives and the panel simply stays where it was.
     */
    rollbackToCursor: (target: number): boolean => {
      emit({ kind: 'rollback-to', target })
      return true
    },
    clearUndoHistory: () => {},
    resetToInitial: () => false,

    undoTags: empty<Readonly<Record<string, string>>>({}),
    setUndoTag: () => {},
    deleteUndoTag: () => {},

    deepUndoRows: empty([]),
    deepUndoLoading: empty(false),
    deepUndoLoaded: empty(true),
    deepUndoHasMore: empty(false),
    deepUndoHasEarlier: empty(false),
    loadDeepUndoHistory: async () => {},
    checkoutUndoCommit: async () => 'failed' as const,

    undoBranches: empty([]),
    undoBranchesLoaded: empty(true),
    undoBranchesLoading: empty(false),
    undoBranchRowsByTip: empty(new Map()),
    loadUndoBranches: async () => {},
    loadUndoBranchSteps: async () => {},
    deleteUndoBranch: async () => 'failed' as const,
    planUndoBranchMergeFor: async () => 'failed' as const,
    applyUndoBranchMergeFor: () => 'failed' as const,

    // Nothing to load: the rows arrive by themselves whenever the main window's journal changes.
    reload: async () => {},
  }
}
