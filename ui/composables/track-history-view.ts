// journal-first JF3.3 (JF-D4/JF-D12): «журнал голоса — производный вид общего журнала». The track
// history panel no longer has its own storage: its rows are the MAIN journal's steps projected onto
// the track's voices, and «Применить» on a row is a COMPENSATING restore — a new live edit that
// brings those voices back to the row's state, never a rewrite of history.
//
// Vue-free on purpose: the projection, the cursor mapping and the state reconstruction are the whole
// rule, so they are tested here; the source (use-track-history-source) only feeds them and acts on
// the answers.
import { voiceOwnValues, type VoiceOwnValues } from './noise-voice'
import {
  applyPointsDeltaSide,
  isLifecycleDelta,
  isPointsDelta,
  type GTrackPoint,
  type GTrackStepVoiceDelta,
  type GTrackUndoStep,
  type GTrackVoice,
} from './gtrack-model'

/** One reconstructed voice state — the currency of the compensating restore. */
export interface TrackVoiceState extends Readonly<VoiceOwnValues> {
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
  // NP-D6: у дельты жизненного цикла сторона одна — имя у самого голоса (как в ярлыке шага модели).
  const name = isPointsDelta(delta)
    ? delta.description
    : isLifecycleDelta(delta) ? delta.voice.description : delta.after.description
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

const stateOfVoice = (voice: GTrackVoice): TrackVoiceState => {
  return { description: voice.description, mono: voice.mono, points: voice.points.map((p) => ({ ...p })), ...voiceOwnValues(voice) }
}

const stateFromDelta = (state: TrackVoiceState, delta: GTrackStepVoiceDelta, side: 'before' | 'after'): TrackVoiceState => {
  if (isPointsDelta(delta)) {
    // Compact deltas change POINTS only (non-point changes commit in the whole-voice form).
    return { ...state, points: applyPointsDeltaSide(state.points, delta.points, side) }
  }
  // NP-D6: у lifecycle-дельты сторона одна — голос, который она несёт. СУЩЕСТВОВАЛ он на этой
  // стороне или нет, решает не здесь, а reconstructVoiceStates: здесь только «вот он какой».
  if (isLifecycleDelta(delta)) return stateOfVoice(delta.voice)
  return stateOfVoice(side === 'before' ? delta.before : delta.after)
}

/**
 * Reconstruct the track's voice states at filtered position `target`, starting from the CURRENT
 * states at filtered position `cursor`. Walking down reverse-applies the rows above the target
 * ('before' side, newest first); walking up into the redo tail forward-applies ('after' side).
 * Voices the walked rows never touch keep their current state and are ABSENT from the result.
 *
 * new-project NP-D6: a voice can now also NOT EXIST at the target position (it was added later, or
 * removed earlier) — and that is a different answer from «untouched», which is what absence already
 * means here. It is carried as an entry whose value is `null`: the caller sees the voice named, and
 * sees that the row's state has no voice to restore. Acting on that — removing the voice, putting
 * it back into its lanes — is NP1.4's half; NP1.2 only stops short of pretending the voice is there.
 */
export function reconstructVoiceStates(
  current: ReadonlyMap<number, TrackVoiceState>,
  rows: readonly TrackHistoryRow[],
  cursor: number,
  target: number,
): Map<number, TrackVoiceState | null> {
  const states = new Map<number, TrackVoiceState | null>()
  // NP-D6: `has` and not `??` — a recorded `null` IS the answer «голоса здесь не было», and falling
  // through to the current state would quietly turn it back into «ничего не менялось».
  const stateOf = (voiceId: number): TrackVoiceState | null =>
    states.has(voiceId) ? states.get(voiceId)! : current.get(voiceId) ?? null
  const step = (delta: GTrackStepVoiceDelta, side: 'before' | 'after'): void => {
    if (isLifecycleDelta(delta)) {
      // The voice EXISTS on the side where the op put it: 'add' after, 'remove' before. A lifecycle
      // delta needs no prior state — it carries the whole voice — which is also why it must be
      // asked before the `state !== null` guard below: at a position where the voice was not yet
      // added there is no prior state to find, and the walk up would otherwise skip the row.
      states.set(delta.voiceId, (delta.op === 'add') === (side === 'after') ? stateOfVoice(delta.voice) : null)
      return
    }
    const state = stateOf(delta.voiceId)
    if (state !== null) states.set(delta.voiceId, stateFromDelta(state, delta, side))
  }
  if (target < cursor) {
    for (let i = cursor - 1; i >= target; i -= 1) {
      for (const delta of rows[i]!.step.voices) step(delta, 'before')
    }
  } else {
    for (let i = cursor; i < target; i += 1) {
      for (const delta of rows[i]!.step.voices) step(delta, 'after')
    }
  }
  return states
}
