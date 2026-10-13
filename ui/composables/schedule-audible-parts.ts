// F-0009 (forest-run, владелец 2026-08-07: «в каких-то ситуациях происходит ложный запрос на полный
// пересчёт»). The client half of the same question the server answers in gnaural-audible-scope.ts:
// WHICH parts of a schedule can change what the graphs show?
//
// TracksPanel bumps its reload keys and re-opens the headless meta analysis on ANY content change,
// so editing the schedule's description re-opened every lane and the whole mix — measured on the
// owner's ForestMeditation: `reload keys … voicesChanged=none` immediately followed by `meta open`.
//
// This module is the pure part, extracted so it can be unit-tested: an SFC cannot be.
//
// What is deliberately NOT here (i.e. still audible, still bumps): overall volumes, stereo swap, the
// cyclic flag (JF-D16 — it changes the last entry into a terminal one), the set and order of voices,
// and every per-voice field. Mirrors the server's list; the two must agree, or a change would move
// the client's keys while the server answers "warm" (or the reverse — a stale picture).
import type { GnauralScheduleData } from '../protocol'

export interface ScheduleAudibleParts {
  /**
   * Everything outside the voices that the render actually reads, plus the voice ids in order — a
   * change here can move ANY view's audio, so it invalidates them all.
   */
  readonly structural: string
  /** Each voice's own signature, by voice id. */
  readonly voices: ReadonlyMap<number, string>
}

/**
 * The schedule's audible projection.
 *
 * Dropped as inaudible, each for a reason measured on GnauralSchedule.pas (see the server module):
 *  - `title`, `author`, `description` — metadata; the parser keeps them, the synthesis never reads
 *    them.
 *  - `loopCount` — every render behind these graphs is single-loop (the audio source rewrites
 *    `<loops>1</loops>` before rendering), so repeats cannot change a single pixel of them.
 *  - `totalTimeSec`, `voiceCount` — derived from the voices, which are compared below one by one.
 */
export function scheduleAudibleParts(aSchedule: GnauralScheduleData | null): ScheduleAudibleParts {
  if (aSchedule == null) return { structural: '', voices: new Map() }
  const { voices, title: _t, author: _a, description: _d, loopCount: _l, totalTimeSec: _tt,
    voiceCount: _vc, ...audible } = aSchedule
  const byVoice = new Map<number, string>()
  for (const voice of voices) byVoice.set(voice.id, JSON.stringify(voice))
  return {
    structural: JSON.stringify({ ...audible, voiceIds: voices.map((v) => v.id) }),
    voices: byVoice,
  }
}

/**
 * Did anything AUDIBLE change between two projections? False means the reload keys must not move and
 * the meta analysis must not be re-opened — the picture on screen is still correct.
 */
export function audiblyChanged(aPrevious: ScheduleAudibleParts, aNext: ScheduleAudibleParts): boolean {
  if (aPrevious.structural !== aNext.structural) return true
  // A removed voice changes `voiceIds` inside `structural`, so iterating the current set is enough.
  for (const [voiceId, signature] of aNext.voices) {
    if (aPrevious.voices.get(voiceId) !== signature) return true
  }
  return false
}
