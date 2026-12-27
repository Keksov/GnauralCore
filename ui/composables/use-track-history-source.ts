// journal-first JF3.3 (JF-D4/JF-D12): the track history panel over the MAIN journal — «журнал
// голоса/трека — производный вид общего журнала». No storage of its own any more: rows are the main
// journal's steps projected onto the track's voices (track-history-view), the cursor is the global
// cursor mapped into that projection, and «Применить» on a row is a COMPENSATING restore — one new
// live entry (kind 'checkout', «Откат к версии»), history never rewritten. The draft-log reader this
// replaces (TE4.4) goes away entirely in JF4.2; old draft logs stay on disk, untouched.
//
// Capabilities (declared, not emulated — TE-D16): rows + point-level hover diffs + row restore — yes;
// branches, deep server history, tags, clearing — no: those belong to the whole document and live in
// the main journal panel.
import { computed, effectScope, type ComputedRef, type Ref } from 'vue'
import { withDeltaIdMismatchReporter } from './gtrack-model'
import { useSharedGtrackLanes, type GtrackLanes } from './use-gtrack-lanes'
import { useTrackEditor } from './use-track-editor'
import { voiceOwnValues } from './noise-voice'
import {
  filteredCursor,
  filterStepsForVoices,
  reconstructVoiceStates,
  type TrackHistoryRow,
  type TrackVoiceState,
} from './track-history-view'
import type { UndoJournalSource } from './undo-journal-source'

let singleton: (UndoJournalSource & { readonly reload: () => Promise<void> }) | null = null

/** GAF3.5: всё, что истории трека нужно от слоя дорожек. */
export type TrackHistoryLanes = Pick<GtrackLanes,
  | 'lanes' | 'liveSchedule' | 'applyEditTransaction' | 'reportDeltaIdMismatch'
  | 'undoSteps' | 'undoCursor' | 'undoLogCidAt' | 'persistedUndoStepIds'>

/** The main journal filtered to the track the editor currently shows. */
export function useTrackHistorySource(): UndoJournalSource & { readonly reload: () => Promise<void> } {
  if (singleton !== null) return singleton
  // A DETACHED scope, like useSharedGtrackLanes: the computeds must outlive the panel component that
  // happened to ask for the source first.
  const scope = effectScope(true)
  singleton = scope.run(() => buildTrackHistorySource()) ?? null
  if (singleton === null) throw new Error('useTrackHistorySource: initialisation failed')
  return singleton
}

/**
 * The source itself. The two singletons it lives on are PARAMETERS with their usual defaults, so
 * the production call (`useTrackHistorySource`) is byte-for-byte what it was — and a test can hand
 * it its OWN lanes instance instead of the process-wide one.
 *
 * That seam is not decoration: the shared lanes composable is one object per `bun test` run, and a
 * full-suite run reaches this file carrying a NEIGHBOUR file's model and journal (measured for the
 * QA-I08 lock, reset-initial-clear-history.test.ts — four foreign steps). A lock on the singleton
 * would be green alone and red in the suite, i.e. useless exactly where it is needed. Only
 * `laneId` is taken from the editor, so that is all the second parameter is.
 */
export function buildTrackHistorySource(
  gtracks: TrackHistoryLanes = useSharedGtrackLanes(),
  laneId: Ref<number | null> = useTrackEditor().laneId,
): UndoJournalSource & { readonly reload: () => Promise<void> } {
  const laneVoiceIdSet = computed<ReadonlySet<number>>(() => {
    const id = laneId.value
    if (id === null) return new Set<number>()
    return new Set(gtracks.lanes.value.find((l) => l.id === id)?.voiceIds ?? [])
  })
  const rows = computed<readonly TrackHistoryRow[]>(() =>
    filterStepsForVoices(gtracks.undoSteps.value, laneVoiceIdSet.value))
  const cursor = computed<number>(() => filteredCursor(rows.value, gtracks.undoCursor.value))

  /** The track voices' CURRENT states — the reconstruction's starting point. */
  function currentStates(): Map<number, TrackVoiceState> {
    const out = new Map<number, TrackVoiceState>()
    const ids = laneVoiceIdSet.value
    for (const v of gtracks.liveSchedule.value?.voices ?? []) {
      if (ids.has(v.id)) out.set(v.id, { description: v.description, mono: v.mono, points: v.points, ...voiceOwnValues(v) })
    }
    return out
  }

  const empty = <T>(value: T): ComputedRef<T> => computed(() => value)

  return {
    id: 'track-history',
    capabilities: { branches: false, deepHistory: false, tags: false, clearing: false },

    undoSteps: computed(() => rows.value.map((r) => r.step)),
    undoCursor: cursor,
    // Rows ARE global steps, so the global persisted-id set answers for them directly.
    persistedUndoStepIds: gtracks.persistedUndoStepIds,
    undoLogCidAt: (position: number): string | null => {
      const row = rows.value[position - 1]
      return row === undefined ? null : gtracks.undoLogCidAt(row.globalPosition)
    },

    /**
     * «Применить» on a row (JF-D12): reconstruct the track voices at that position and write the
     * difference as ONE new live entry.
     *
     * new-project NP-D22 (владелец 2026-09-16): the reconstructed point set is applied WHATEVER its
     * length. The old `>= 2` guard was written when replaceVoicePoints itself refused a shorter
     * set; NP-D7 removed that floor (a voice may legitimately hold 0, 1 or N points), and what was
     * left here was the worse half of the bargain — on a row where the user had emptied the voice,
     * «Применить» silently kept the CURRENT points and reported success. A restore that restores
     * something else is the one outcome this button must not have.
     *
     * A `null` state means the voice did not EXIST at that row (NP-D6). Restoring that means
     * adding or removing a voice and repairing its lanes, which is NP1.4's step — until then the
     * voice is left alone rather than half-restored.
     */
    rollbackToCursor: (target: number): boolean => {
      const view = rows.value
      const clamped = Math.max(0, Math.min(Math.floor(target), view.length))
      const from = cursor.value
      if (clamped === from) return false
      // editor-tabs ET2.2: дельты здесь применяются вне модели — отказ (F-0003) говорит слою, чей это журнал.
      const states = withDeltaIdMismatchReporter(gtracks.reportDeltaIdMismatch, () =>
        reconstructVoiceStates(currentStates(), view, from, clamped))
      if (states.size === 0) return false
      return gtracks.applyEditTransaction((m) => {
        for (const [voiceId, s] of states) {
          if (s === null) continue // NP-D6/NP1.4: жизненный цикл голоса откатывает не этот шаг
          m.setVoiceDescription(voiceId, s.description)
          m.setVoiceMono(voiceId, s.mono)
          m.setVoiceOwnValues(voiceId, voiceOwnValues(s))
          m.replaceVoicePoints(voiceId, s.points.map((p) => ({ ...p })))
        }
      }, 'checkout')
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

    // The derived view is fully reactive — nothing to load; kept for the dialog's mounted hook.
    reload: async () => {},
  }
}
