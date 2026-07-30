// track-editor TE4.4 (TE-D3/TE-D16): the track editor's DRAFT journal behind the same source contract
// the main journal uses, so the companion panel IS the canonical UndoJournalPanel.
//
// What it supports and what it does not (declared, not emulated — TE-D16):
//   * rows and their point-level changes — yes, synthesized from the draft chain (track-history-steps);
//   * «Применить» on a row — yes: it restores the STAGING state that row recorded, which is how
//     «вернуться к состоянию до применения» works (TE-D4);
//   * branches, deep server history, tags, clearing — no. A draft log is a short linear list; those
//     controls would be dead weight, and the discard path lives in the editor itself (TE4.5).
import { computed, effectScope, ref, watch, type ComputedRef } from 'vue'
import type { GTrackUndoStep } from './gtrack-model'
import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { readVoiceDraftChain, useDraftRevision, type TrackDraftEntry } from './track-editor-drafts'
import { draftEntriesToSteps, mergeTrackHistorySteps } from './track-history-steps'
import { useTrackEditorStaging } from './use-track-editor-staging'
import type { UndoJournalSource } from './undo-journal-source'

const steps = ref<readonly GTrackUndoStep[]>([])
const entriesByCid = new Map<string, { voiceId: number; entry: TrackDraftEntry }>()
const loading = ref(false)
let reloadSeq = 0

let singleton: (UndoJournalSource & { readonly reload: () => Promise<void> }) | null = null

/** The draft journal of the track the editor currently shows. */
export function useTrackHistorySource(): UndoJournalSource & { readonly reload: () => Promise<void> } {
  if (singleton !== null) return singleton
  // A DETACHED scope, like useSharedGtrackLanes: the watch below must outlive the panel component that
  // happened to ask for the source first. Registering it in that component's scope meant it died when
  // the panel was closed, and a reopened panel got a singleton that never reloaded again.
  const scope = effectScope(true)
  singleton = scope.run(() => buildTrackHistorySource()) ?? null
  if (singleton === null) throw new Error('useTrackHistorySource: initialisation failed')
  return singleton
}

function buildTrackHistorySource(): UndoJournalSource & { readonly reload: () => Promise<void> } {
  const audio = useAudioStore()
  const gtracks = useSharedGtrackLanes()
  const staging = useTrackEditorStaging()

  const laneVoiceIds = computed<readonly number[]>(() => {
    const id = staging.laneId.value
    if (id === null) return []
    return gtracks.lanes.value.find((l) => l.id === id)?.voiceIds ?? []
  })

  async function reload(): Promise<void> {
    const filePath = audio.displayFilePath
    const voiceIds = laneVoiceIds.value
    const seq = ++reloadSeq
    if (filePath === null || filePath === '' || voiceIds.length === 0) {
      steps.value = []
      entriesByCid.clear()
      return
    }
    loading.value = true
    try {
      const perVoice: GTrackUndoStep[][] = []
      const collected = new Map<string, { voiceId: number; entry: TrackDraftEntry }>()
      for (const voiceId of voiceIds) {
        const entries = await readVoiceDraftChain(filePath, voiceId)
        for (const entry of entries) collected.set(entry.cid, { voiceId, entry })
        perVoice.push(draftEntriesToSteps(entries, voiceId))
      }
      // A newer reload started while we were awaiting — its result wins.
      if (seq !== reloadSeq) return
      entriesByCid.clear()
      for (const [cid, value] of collected) entriesByCid.set(cid, value)
      steps.value = mergeTrackHistorySteps(perVoice)
    } finally {
      if (seq === reloadSeq) loading.value = false
    }
  }

  // Reload when the editor retargets and when a draft commit has actually LANDED (draftRevision is
  // bumped after the append resolves). Keying off the staging counter instead would race the async
  // write and always show the log one commit behind.
  const draftRevision = useDraftRevision()
  watch([() => staging.laneId.value, draftRevision], () => { void reload() }, { immediate: true })

  const empty = <T>(value: T): ComputedRef<T> => computed(() => value)

  singleton = {
    id: 'track-draft',
    // TE-D16: what a draft journal is not.
    capabilities: { branches: false, deepHistory: false, tags: false, clearing: false },

    undoSteps: computed(() => steps.value),
    // The tip IS the current state, so the cursor sits past every row: nothing is "undone" here.
    undoCursor: computed(() => steps.value.length),
    // Every row is on disk by definition — it came from the log.
    persistedUndoStepIds: computed(() => new Set(steps.value.map((s) => s.id))),
    undoLogCidAt: () => null,

    /**
     * «Применить» on a row: put the staging back to the state that row recorded. The rows are
     * newest-first and the cursor counts from the oldest, so a target of N means "the state after N
     * rows counted from the bottom".
     */
    rollbackToCursor: (target: number): boolean => {
      const ordered = [...steps.value].reverse() // oldest first
      const step = ordered[target - 1] ?? ordered[0]
      if (step === undefined) return false
      const found = entriesByCid.get(step.id)
      if (found === undefined) return false
      return staging.restoreVoiceState(found.voiceId, found.entry.payload.voice)
    },
    clearUndoHistory: () => {},

    undoTags: empty<Readonly<Record<string, string>>>({}),
    setUndoTag: () => {},
    deleteUndoTag: () => {},

    deepUndoRows: empty([]),
    deepUndoLoading: computed(() => loading.value),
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

    reload,
  }
  return singleton
}
