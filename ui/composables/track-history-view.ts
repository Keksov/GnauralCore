// journal-first JF3.3 (JF-D4/JF-D12): «журнал голоса — производный вид общего журнала». The track
// history panel no longer has its own storage: its rows are the MAIN journal's steps projected onto
// the track's voices, and «Применить» on a row is a COMPENSATING restore — a new live edit that
// brings those voices back to the row's state, never a rewrite of history.
//
// Vue-free on purpose (the same split as track-editor-draft-model): the projection, the cursor
// mapping and the state reconstruction are the whole rule, so they are tested here; the source
// (use-track-history-source) only feeds them and acts on the answers.
import {
  applyPointsDeltaSide,
  isPointsDelta,
  type GTrackPoint,
  type GTrackStepVoiceDelta,
  type GTrackUndoStep,
} from './gtrack-model'

/** One reconstructed voice state — the currency of the compensating restore. */
export interface TrackVoiceState {
  readonly description: string
  readonly mono: boolean
  readonly points: readonly GTrackPoint[]
}

/** A main-journal step projected onto the track: only the track's voice deltas, plus the step's
 *  position in the GLOBAL journal (for the cursor mapping and undoLogCidAt). */
export interface TrackHistoryRow {
  readonly step: GTrackUndoStep
  /** 1-based global cursor position of this step (position N = "after global step N"). */
  readonly globalPosition: number
}

const deltaLabel = (delta: GTrackStepVoiceDelta): string => {
  const name = isPointsDelta(delta) ? delta.description : delta.after.description
  return name.trim() !== '' ? name : `#${delta.voiceId}`
}

/**
 * Project the main journal onto a voice set: steps that touch none of the voices disappear, steps
 * that touch a mix keep only the track's deltas (a group edit spanning two tracks shows each track
 * its own half). The label is rebuilt from the surviving deltas so it never names foreign voices.
 */
export function filterStepsForVoices(
  steps: readonly GTrackUndoStep[],
  voiceIds: ReadonlySet<number>,
): TrackHistoryRow[] {
  const rows: TrackHistoryRow[] = []
  steps.forEach((step, index) => {
    const voices = step.voices.filter((d) => voiceIds.has(d.voiceId))
    if (voices.length === 0) return
    rows.push({
      step: voices.length === step.voices.length
        ? step
        : { ...step, voices, label: voices.map(deltaLabel).join(', ') },
      globalPosition: index + 1,
    })
  })
  return rows
}

/** The GLOBAL cursor mapped into the filtered view: how many visible rows are currently applied. */
export function filteredCursor(rows: readonly TrackHistoryRow[], globalCursor: number): number {
  let cursor = 0
  for (const row of rows) {
    if (row.globalPosition <= globalCursor) cursor += 1
    else break
  }
  return cursor
}

const stateFromDelta = (state: TrackVoiceState, delta: GTrackStepVoiceDelta, side: 'before' | 'after'): TrackVoiceState => {
  if (isPointsDelta(delta)) {
    // Compact deltas change POINTS only (non-point changes commit in the whole-voice form).
    return { ...state, points: applyPointsDeltaSide(state.points, delta.points, side) }
  }
  const voice = side === 'before' ? delta.before : delta.after
  return { description: voice.description, mono: voice.mono, points: voice.points.map((p) => ({ ...p })) }
}

/**
 * Reconstruct the track's voice states at filtered position `target`, starting from the CURRENT
 * states at filtered position `cursor`. Walking down reverse-applies the rows above the target
 * ('before' side, newest first); walking up into the redo tail forward-applies ('after' side).
 * Voices the walked rows never touch keep their current state and are absent from the result.
 */
export function reconstructVoiceStates(
  current: ReadonlyMap<number, TrackVoiceState>,
  rows: readonly TrackHistoryRow[],
  cursor: number,
  target: number,
): Map<number, TrackVoiceState> {
  const states = new Map<number, TrackVoiceState>()
  const stateOf = (voiceId: number): TrackVoiceState | null => states.get(voiceId) ?? current.get(voiceId) ?? null
  if (target < cursor) {
    for (let i = cursor - 1; i >= target; i -= 1) {
      for (const delta of rows[i]!.step.voices) {
        const state = stateOf(delta.voiceId)
        if (state !== null) states.set(delta.voiceId, stateFromDelta(state, delta, 'before'))
      }
    }
  } else {
    for (let i = cursor; i < target; i += 1) {
      for (const delta of rows[i]!.step.voices) {
        const state = stateOf(delta.voiceId)
        if (state !== null) states.set(delta.voiceId, stateFromDelta(state, delta, 'after'))
      }
    }
  }
  return states
}
