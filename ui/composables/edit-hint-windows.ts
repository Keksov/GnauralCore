// IR7.4 (owner 2026-07-28): "между моментом сохранения и блюром графиков происходит заметная
// задержка."
//
// The staleness marking used to come from the SERVER's authoritative `patchedWindows`, which arrive
// with the open response — i.e. AFTER the full re-render (5.7 s on ForestMeditation). The recomputed
// tiles then land a fraction of a second later, so the indication was visible for almost no time at
// all. Feedback has to start when the user presses Save.
//
// The client can answer "which stretch did I just edit?" on its own, because the schedule model it
// already holds carries ABSOLUTE times per entry. That answer is only a HINT: the server's windows
// replace it as soon as they arrive, and nothing is invalidated on its basis. So the bias here is the
// OPPOSITE of gnaural-changed-range's — there, too narrow risks stale audio in a cached WAV; here,
// too narrow just means part of the recomputed region is not marked, while too wide only blurs a bit
// more than strictly necessary for a few seconds. When in doubt, widen.
//
// Pure model transform — no Vue, no canvas.

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { VOICE_POINT_PARAMS } from './voice-point-params'

export interface EditHintWindow {
  readonly startSec: number
  readonly endSec: number
}

/** Everything the synth reads from one entry. Two entries with the same signature sound the same. */
const entrySignature = (aEntry: GnauralScheduleEntry): string =>
  [
    aEntry.durationSec,
    aEntry.baseFreqStart,
    aEntry.baseFreqEnd,
    aEntry.beatFreqHalfStart,
    aEntry.beatFreqHalfEnd,
    aEntry.volLStart,
    aEntry.volLEnd,
    aEntry.volRStart,
    aEntry.volREnd,
    // SAM-D15: «none» against «none» is no change
    ...VOICE_POINT_PARAMS.flatMap((param) => [aEntry[param.startKey] ?? '', aEntry[param.endKey] ?? '']),
  ].join(',')

/** Merge overlapping/touching windows so one continuous edit is one band, not several. */
export function mergeHintWindows(aWindows: readonly EditHintWindow[]): EditHintWindow[] {
  const sorted = [...aWindows]
    .filter((w) => w.endSec > w.startSec)
    .sort((a, b) => a.startSec - b.startSec)
  const out: EditHintWindow[] = []
  for (const window of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && window.startSec <= last.endSec) {
      if (window.endSec > last.endSec) out[out.length - 1] = { startSec: last.startSec, endSec: window.endSec }
      continue
    }
    out.push(window)
  }
  return out
}

/**
 * The stretches of the timeline this edit can have touched, as an immediate optimistic hint.
 *
 * Returns [] when there is nothing to compare against (a first load) — no hint is better than a
 * wrong one. A change the per-entry comparison cannot localize (a different voice set, a voice whose
 * total duration moved) yields the WHOLE schedule, because in that case every later position may
 * have shifted.
 */
export function editHintWindows(
  aPrevious: GnauralScheduleData | null | undefined,
  aCurrent: GnauralScheduleData | null | undefined,
): EditHintWindow[] {
  if (aPrevious == null || aCurrent == null) return []
  const whole = (): EditHintWindow[] => [
    { startSec: 0, endSec: Math.max(aPrevious.totalTimeSec, aCurrent.totalTimeSec) },
  ]

  const previousById = new Map(aPrevious.voices.map((voice) => [voice.id, voice]))
  if (previousById.size !== aCurrent.voices.length) return whole()

  const windows: EditHintWindow[] = []
  for (const voice of aCurrent.voices) {
    const before = previousById.get(voice.id)
    if (before === undefined) return whole() // a voice appeared -> the mix changed everywhere
    // A voice that got longer or shorter moves the schedule's total time and every absolute position
    // after the edit. Not localizable from entry times alone.
    if (before.totalDurationSec !== voice.totalDurationSec) return whole()

    const now = voice.entries
    const then = before.entries
    let prefix = 0
    while (
      prefix < now.length &&
      prefix < then.length &&
      entrySignature(now[prefix]!) === entrySignature(then[prefix]!)
    ) {
      prefix += 1
    }
    if (prefix === now.length && now.length === then.length) continue // untouched voice

    let suffix = 0
    while (
      suffix < now.length - prefix &&
      suffix < then.length - prefix &&
      entrySignature(now[now.length - 1 - suffix]!) === entrySignature(then[then.length - 1 - suffix]!)
    ) {
      suffix += 1
    }

    // Reach back one entry unconditionally: entry j-1 interpolates toward entry j's start values, so
    // it sounds different too. The server decides this conditionally; a hint does not need to be that
    // careful, and being one entry wide is the harmless direction.
    const first = Math.max(0, prefix - 1)
    const last = Math.min(now.length - 1, now.length - 1 - suffix)
    const from = now[first]
    const to = now[last]
    if (from === undefined || to === undefined) return whole()
    windows.push({ startSec: from.startSec, endSec: to.endSec })
  }
  return mergeHintWindows(windows)
}
