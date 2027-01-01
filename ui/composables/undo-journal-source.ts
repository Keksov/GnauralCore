// track-editor TE4.3 (TE-D16): the SOURCE contract of the journal panel.
//
// UndoJournalPanel used to read the shared gtracks singleton directly — 25 members, 14 of them straight
// from the template. The per-track editor needs the very same panel over a different journal (its
// draft log), and the owner chose a refactor over a second, lookalike panel. So the panel now takes a
// source object; `useMainUndoJournalSource()` is the one that wraps the singleton, i.e. the main
// journal keeps working through the same seam as everything new.
//
// Capabilities, not emulation: a journal that has no branches or no deep server history says so, and
// the panel hides those sections. Faking an empty branch list would put dead controls in front of the
// user (TE-D16).
import type { ComputedRef, Ref } from 'vue'
import type { ProjectUndoLogBranch } from '../protocol'
import type { GTrackUndoStep } from './gtrack-model'
import { useSharedGtrackLanes, type GTrackDeepUndoRow } from './use-gtrack-lanes'
import type { MergeChoice, PlannedBranchMerge } from './undo-branch-merge'
import type { UndoJournalSourceId } from '../view-keys'

export interface UndoJournalCapabilities {
  /** Abandoned branches: listing, merging, deleting. */
  readonly branches: boolean
  /** Server-side history below the in-memory window ("Ранняя история…"). */
  readonly deepHistory: boolean
  /** Named tags on a commit. */
  readonly tags: boolean
  /** Clearing (all / before a row / the redo tail). */
  readonly clearing: boolean
}

export interface UndoJournalSource {
  /**
   * Distinguishes one journal's UI preferences from another's (sort order, inline branches), and names
   * the source in the development order-invariant warning.
   */
  readonly id: UndoJournalSourceId
  readonly capabilities: UndoJournalCapabilities

  // ---- the in-memory window -------------------------------------------------------------------
  /**
   * OLDEST FIRST. The panel prepends the synthetic «Исходное состояние» row, numbers the cursor upward
   * from it and reverses the list itself for the newest-first view — so a newest-first source renders
   * upside down (the initial row at the bottom with new rows stacking above it). The main journal
   * satisfies this for free (an append-only array); any other source must sort ascending by `atMs`.
   * Checked in development via describeStepOrderBreach (undo-journal-order.ts).
   */
  readonly undoSteps: Ref<readonly GTrackUndoStep[]> | ComputedRef<readonly GTrackUndoStep[]>
  readonly undoCursor: Ref<number> | ComputedRef<number>
  readonly persistedUndoStepIds: Ref<ReadonlySet<string>> | ComputedRef<ReadonlySet<string>>
  readonly undoLogCidAt: (position: number) => string | null
  readonly rollbackToCursor: (target: number) => boolean
  readonly clearUndoHistory: (mode: 'all' | 'before' | 'redo-tail', cursorPos?: number) => void
  /** JF7.1 (owner): the INITIAL row's action — put the state back to «Исходное состояние» AND wipe
   *  the journal whole (memory + server log, branches and tags included). */
  readonly resetToInitial: () => boolean

  // ---- tags -----------------------------------------------------------------------------------
  readonly undoTags: Ref<Readonly<Record<string, string>>> | ComputedRef<Readonly<Record<string, string>>>
  readonly setUndoTag: (name: string, cid: string) => void
  readonly deleteUndoTag: (name: string) => void

  // ---- deep (server) history ------------------------------------------------------------------
  readonly deepUndoRows: Ref<readonly GTrackDeepUndoRow[]> | ComputedRef<readonly GTrackDeepUndoRow[]>
  readonly deepUndoLoading: Ref<boolean> | ComputedRef<boolean>
  readonly deepUndoLoaded: Ref<boolean> | ComputedRef<boolean>
  readonly deepUndoHasMore: Ref<boolean> | ComputedRef<boolean>
  readonly deepUndoHasEarlier: Ref<boolean> | ComputedRef<boolean>
  readonly loadDeepUndoHistory: () => Promise<void>
  readonly checkoutUndoCommit: (cid: string) => Promise<'ok' | 'no-snapshot' | 'mismatch' | 'failed'>

  // ---- abandoned branches ---------------------------------------------------------------------
  readonly undoBranches: Ref<readonly ProjectUndoLogBranch[]> | ComputedRef<readonly ProjectUndoLogBranch[]>
  readonly undoBranchesLoaded: Ref<boolean> | ComputedRef<boolean>
  readonly undoBranchesLoading: Ref<boolean> | ComputedRef<boolean>
  readonly undoBranchRowsByTip: Ref<ReadonlyMap<string, readonly GTrackDeepUndoRow[]>> | ComputedRef<ReadonlyMap<string, readonly GTrackDeepUndoRow[]>>
  readonly loadUndoBranches: () => Promise<void>
  readonly loadUndoBranchSteps: (tip: string) => Promise<void>
  readonly deleteUndoBranch: (tip: string) => Promise<'ok' | 'tagged' | 'failed'>
  readonly planUndoBranchMergeFor: (tip: string) => Promise<PlannedBranchMerge | 'no-base' | 'failed'>
  readonly applyUndoBranchMergeFor: (
    planned: PlannedBranchMerge,
    choices: ReadonlyMap<string, MergeChoice>,
  ) => { applied: number } | 'stale' | 'nothing' | 'failed'
}

/** The project's main undo journal — the shared gtracks singleton behind the source contract. */
export function useMainUndoJournalSource(): UndoJournalSource {
  const gtracks = useSharedGtrackLanes()
  return {
    id: 'main',
    capabilities: { branches: true, deepHistory: true, tags: true, clearing: true },
    undoSteps: gtracks.undoSteps,
    undoCursor: gtracks.undoCursor,
    persistedUndoStepIds: gtracks.persistedUndoStepIds,
    undoLogCidAt: gtracks.undoLogCidAt,
    rollbackToCursor: gtracks.rollbackToCursor,
    clearUndoHistory: gtracks.clearUndoHistory,
    resetToInitial: gtracks.resetToInitialAndClearHistory,
    undoTags: gtracks.undoTags,
    setUndoTag: gtracks.setUndoTag,
    deleteUndoTag: gtracks.deleteUndoTag,
    deepUndoRows: gtracks.deepUndoRows,
    deepUndoLoading: gtracks.deepUndoLoading,
    deepUndoLoaded: gtracks.deepUndoLoaded,
    deepUndoHasMore: gtracks.deepUndoHasMore,
    deepUndoHasEarlier: gtracks.deepUndoHasEarlier,
    loadDeepUndoHistory: gtracks.loadDeepUndoHistory,
    checkoutUndoCommit: gtracks.checkoutUndoCommit,
    undoBranches: gtracks.undoBranches,
    undoBranchesLoaded: gtracks.undoBranchesLoaded,
    undoBranchesLoading: gtracks.undoBranchesLoading,
    undoBranchRowsByTip: gtracks.undoBranchRowsByTip,
    loadUndoBranches: gtracks.loadUndoBranches,
    loadUndoBranchSteps: gtracks.loadUndoBranchSteps,
    deleteUndoBranch: gtracks.deleteUndoBranch,
    planUndoBranchMergeFor: gtracks.planUndoBranchMergeFor,
    applyUndoBranchMergeFor: gtracks.applyUndoBranchMergeFor,
  }
}
