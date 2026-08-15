// track-editor-detach TD4.4 (TD-D12): build the «История трека» snapshot from the authoritative
// source in the MAIN window. TrackHistoryDialog pushes it over the bridge to the companion's remote,
// which rebuilds an UndoJournalSource out of it.
//
// Must run where the singletons are live: main window only.
import { computed, type ComputedRef } from 'vue'
import { useTrackHistorySource } from './use-track-history-source'
import { EMPTY_TRACK_HISTORY_SNAPSHOT, type TrackHistorySnapshot } from './track-history-model'
import type { GTrackUndoStep } from './gtrack-model'

/**
 * TD4.6 (TD-D7), found live by the two-window probe: a journal step cannot go on the wire as it is.
 * `model` in use-gtrack-lanes is a DEEP ref, so a step read out of it carries Vue Proxies nested
 * inside — `steps[i].voices[j].points[k].before` was the first one — and structuredClone answers a
 * DataCloneError that lands in the SENDER's catch: the other window simply never receives the rows,
 * with every unit test still green. Unwrapping the top level (toRaw) is NOT enough; the copy has to
 * be deep.
 *
 * A JSON round trip is exactly right here, and not a hack: a step IS a JSON record — that is the
 * form it is written to disk in. What would be wrong is paying for the whole history on every push,
 * so the copies are cached by step id. Steps are append-only and never mutated once recorded, which
 * is what makes the cache correct rather than merely fast.
 */
const plainSteps = new Map<string, GTrackUndoStep>()

function toPlainStep(step: GTrackUndoStep): GTrackUndoStep {
  const cached = plainSteps.get(step.id)
  if (cached !== undefined) return cached
  const copy = JSON.parse(JSON.stringify(step)) as GTrackUndoStep
  plainSteps.set(step.id, copy)
  return copy
}

export function useTrackHistorySnapshot(): ComputedRef<TrackHistorySnapshot> {
  const source = useTrackHistorySource()

  return computed<TrackHistorySnapshot>(() => {
    const live = source.undoSteps.value
    if (live.length === 0) return EMPTY_TRACK_HISTORY_SNAPSHOT
    const steps = live.map(toPlainStep)
    // Another file (or a cleared journal) leaves stale copies behind; drop them once the cache has
    // clearly outgrown what is on screen, so a long session cannot accumulate them for ever.
    if (plainSteps.size > steps.length * 4 + 64) {
      const alive = new Set(steps.map((s) => s.id))
      for (const id of [...plainSteps.keys()]) {
        if (!alive.has(id)) plainSteps.delete(id)
      }
    }
    return {
      steps,
      cursor: source.undoCursor.value,
      // A Set crosses structuredClone intact, but the snapshot stays plain JSON by contract
      // (TD-D7) — the remote turns this array back into a Set on the other side.
      persistedIds: [...source.persistedUndoStepIds.value],
      // undoLogCidAt is a SYNC call in the source contract, and the child cannot make a sync round
      // trip — so the answers travel with the rows, one per 1-based position.
      cids: steps.map((_, index) => source.undoLogCidAt(index + 1)),
    }
  })
}
