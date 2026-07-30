// track-editor TE4.4: turn a voice's DRAFT chain into the journal panel's step shape.
//
// A draft commit carries the voice's whole staged state (TE4.2), while the panel renders per-point
// deltas — that is what gives a row its change count and its «Было / Стало» detail. Since consecutive
// draft states are right there, the delta between them is computed here instead of being stored twice.
// Pure, so the diffing rule is unit-tested rather than eyeballed in the panel.
import { pointFieldsEqual, type GTrackPoint, type GTrackPointDelta, type GTrackUndoStep } from './gtrack-model'
import type { TrackDraftEntry } from './track-editor-draft-model'

/** Per-point delta between two states of ONE voice, by point id (ids survive a draft round-trip). */
export function diffVoicePoints(
  before: readonly GTrackPoint[],
  after: readonly GTrackPoint[],
): GTrackPointDelta[] {
  const beforeById = new Map(before.map((p, index) => [p.id, { point: p, index }]))
  const afterById = new Map(after.map((p, index) => [p.id, { point: p, index }]))
  const deltas: GTrackPointDelta[] = []

  for (const [id, a] of afterById) {
    const b = beforeById.get(id)
    if (b === undefined) {
      deltas.push({ id, before: null, beforeIndex: null, after: a.point, afterIndex: a.index })
      continue
    }
    if (!pointFieldsEqual(b.point, a.point)) {
      deltas.push({ id, before: b.point, beforeIndex: b.index, after: a.point, afterIndex: a.index })
    }
  }
  for (const [id, b] of beforeById) {
    if (!afterById.has(id)) {
      deltas.push({ id, before: b.point, beforeIndex: b.index, after: null, afterIndex: null })
    }
  }
  return deltas
}

/**
 * The draft entries of ONE voice (newest first, as the log returns them) as journal steps.
 *
 * Each step's delta is "this entry versus the one below it" — the entry's own change. The OLDEST entry
 * has nothing below it in the fetched window, so it diffs against itself and renders as a row with no
 * point changes: honest, since its predecessor was not read.
 */
export function draftEntriesToSteps(entries: readonly TrackDraftEntry[], voiceId: number): GTrackUndoStep[] {
  const steps: GTrackUndoStep[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const previous = entries[i + 1]
    const before = previous?.payload.voice.points ?? entry.payload.voice.points
    steps.push({
      id: entry.cid,
      kind: entry.payload.kind,
      label: entry.payload.label,
      atMs: entry.payload.atMs,
      voices: [{
        voiceId,
        description: entry.payload.voice.description,
        points: diffVoicePoints(before, entry.payload.voice.points),
      }],
    })
  }
  return steps
}

/**
 * The track's history: every voice's draft steps in ONE stream (owner p. 19 — the TRACK's history, not
 * one voice's).
 *
 * OLDEST FIRST — the order the journal panel's contract demands: it prepends the synthetic «Исходное
 * состояние» row, numbers the cursor upward from it, and reverses the whole list itself for the
 * newest-first view. Handing it newest-first (as the log returns) put the initial state at the bottom
 * with new rows piling up just above it, and flipped the sort to «initial on top» — exactly what the
 * owner saw on 2026-07-30. Ties break by id so the stream is stable across reads.
 */
export function mergeTrackHistorySteps(perVoice: readonly GTrackUndoStep[][]): GTrackUndoStep[] {
  return perVoice
    .flat()
    .sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.id.localeCompare(b.id)))
}
