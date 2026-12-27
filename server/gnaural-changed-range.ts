// incremental-resynth IR3.1 (IR-D4): given the previous and the current .gnaural, work out WHICH
// stretch of the timeline the edit can have changed — so the renderer can resynthesize that stretch
// instead of the whole schedule.
//
// The premise (owner's, verified in IR0.1): a point edit moves only the two segments touching that
// point. In the file the points are entries with DURATIONS, so the reasoning has to be done on
// absolute times:
//
//   - Entry k of a voice covers [sum of durations before k, + its own duration). Dragging a point in
//     time changes two adjacent durations but not their SUM, so every entry after them keeps its
//     absolute position — which is why the change stays local instead of shifting the rest.
//   - calibrateVoice makes entry j interpolate toward entry j+1's start values, so a changed entry j
//     also changes the sound of entry j-1. Every changed entry therefore drags its PREDECESSOR into
//     the range.
//   - That interpolation is CYCLIC: the last entry wraps back to the first (GnauralSchedule.pas,
//     `if j + 1 >= n then e := 0`). So changing the FIRST entry also changes the voice's very last
//     one, and the result is two intervals rather than one.
//
// Anything this cannot prove local returns 'full' with a reason (IR-D11): a different voice set, a
// changed voice total duration (the render would change length), a change outside the entries
// (mute, type, the PCM file, the global loops/volume/stereo tags), or a touched preparse voice,
// whose real entries only exist after the generator has run.
//
// THE PHASE CARRY (IR-D14, measured — the naive reading of the premise is wrong for the samples).
// A binaural voice's phase is an ACCUMULATOR (`FsinPosL := FsinPosL + factor` per sample). Change a
// frequency, or change WHEN a frequency applies, and the phase at the end of the edited stretch is
// offset by some delta — and every sample after it keeps that offset for the rest of the file. So
// the SAMPLES differ all the way to the end, and splicing only the local window would leave an
// audible click at the seam of a WAV the player and the exporter also use.
//
// The speed of the movement of a «Шум» voice carries the same way (noise-voice NV-D25): the position of the wave is a sum
// over the control ticks. Its sum does not depend on where the points stand, so a point dragged where the speed is level
// stays a local edit, unlike a point of a phase-carrying voice.
//
// What does NOT carry: volumes, the movement and the width of a «Шум» voice and the depth of a SAM voice (applied per sample from the control values,
// never accumulated) and PCM position (set from the absolute frame index at every tick). A volume-only edit, or any edit to
// a PCM voice, really is local in the samples too.
//
// The GRAPHS go stale over exactly the same stretch (F-0168, SST-D11). There used to be a second,
// local range for them, on the argument that a constant phase offset multiplies every STFT frame by
// e^(j*phi) and leaves |X[k]| alone. That holds for ONE tone. The offset belongs to one voice: against
// its neighbours it moves the beating, so with two voices 20 Hz apart nearly every column of an
// ordinary (magnitude) spectrum past the edit changed; the phase modes changed with one voice too.
//
// Pure string transform + parse, no DOM — same constraints as gnaural-solo-render.ts.

// Gnaural's fixed sample rate, and the period of its control update: the per-voice interpolation is
// recomputed once every BB_UPDATE_PERIOD frames and then holds for all 16 of them. An entry boundary
// that falls mid-tick therefore keeps sounding with the PREVIOUS entry's values until the tick ends,
// which is why every interval below is snapped OUTWARD to the tick grid — measured, not assumed: an
// unsnapped range left 8 differing frames outside itself.
import { VOICE_POINT_PARAMS, clampVoicePointValue } from "../ui/composables/voice-point-params"
import { canonicalizeInaudible } from "./gnaural-audible-scope"

const SAMPLE_RATE = 44100
const UPDATE_TICK = 16

/** Frame bounds, half-open [startFrame, endFrame), always aligned to the 16-frame tick grid. */
export interface ChangedInterval {
  readonly startFrame: number
  readonly endFrame: number
}

export const frameToSec = (aFrame: number): number => aFrame / SAMPLE_RATE

const tickFloor = (aFrame: number): number => Math.floor(aFrame / UPDATE_TICK) * UPDATE_TICK
const tickCeil = (aFrame: number): number => Math.ceil(aFrame / UPDATE_TICK) * UPDATE_TICK
// Matches Round(totalDur * GNAURAL_SAMPLE_RATE) in calibrateVoice.
const secToFrame = (aSec: number): number => Math.round(aSec * SAMPLE_RATE)

const interval = (aStartSec: number, aEndSec: number): ChangedInterval => ({
  startFrame: tickFloor(secToFrame(aStartSec)),
  endFrame: tickCeil(secToFrame(aEndSec)),
})

export type GnauralChangedRange =
  | { readonly kind: "none" }
  | { readonly kind: "full"; readonly reason: string }
  | {
      readonly kind: "range"
      /** Voices whose entries actually changed. */
      readonly voiceIds: readonly number[]
      /**
       * Frames whose SAMPLES differ and therefore have to be re-synthesized. Reaches the end of the
       * schedule whenever a phase-carrying voice had a frequency or timing change — see the phase
       * carry note above. Disjoint and ascending. The graphs of the audio are stale over the same
       * frames, in every data mode (SST-D11).
       */
      readonly audioIntervals: readonly ChangedInterval[]
    }

interface ParsedEntry {
  readonly duration: number
  readonly basefreq: number
  readonly beatfreq: number
  readonly volumeLeft: number
  readonly volumeRight: number
  /** SAM-D6: the attributes only one voice type has (SAM — the depth), in the order of VOICE_POINT_PARAMS; NaN when
   *  absent or not a number (the engine takes its default). */
  readonly own: readonly number[]
}

interface ParsedVoice {
  readonly id: number
  /** Everything in the voice block except the <entries> body — mute, type, description, colour… */
  readonly shell: string
  readonly entries: readonly ParsedEntry[] | null // null = preparse (entries unknown before render)
  readonly rawEntries: string
  /** Voice types whose per-sample phase accumulates, so a frequency change carries forward. */
  readonly carriesPhase: boolean
}

interface ParsedSchedule {
  /** The file with every voice block removed — global tags, order preserved. */
  readonly globals: string
  readonly voices: readonly ParsedVoice[]
}

const VOICE_BLOCK = /<voice\b[^>]*>[\s\S]*?<\/voice>/g
const VOICE_ID = /<id>\s*(-?\d+)\s*<\/id>/
const VOICE_TYPE = /<type>\s*(-?\d+)\s*<\/type>/
// TVoiceType: 0 binaural, 2 PCM, 3/4 isochronic, 7 SAM. Binaural and isochronic drive a sine from an
// accumulated phase, SAM two of them (the carrier and the swing, SAM-D3); PCM (and the noise/water
// types, which never reach here) do not.
const PHASE_CARRYING_TYPES = new Set([0, 3, 4, 7])
const ENTRIES_BODY = /<entries\b[^>]*>([\s\S]*?)<\/entries>/
const ENTRIES_ANY = /<entries\b[^>]*>[\s\S]*?<\/entries>|<entries\b[^>]*\/>/
const ENTRY_TAG = /<entry\b[^>]*>/g
const PREPARSE_ENTRY = /<entry\b[^>]*\btype\s*=\s*["']preparse["']/
// JF8.1 (MEASURED on the owner's wakeup.gnaural, 2026-08-04): <entrycount> is the format's own
// bookkeeping — the number of entries — and it sits OUTSIDE <entries>, so it landed in the `shell`
// that is compared verbatim below. Inserting or deleting a point changes it (48 -> 49), and the
// whole edit was declared "settings outside the entries changed" -> a full re-render with the tile
// caches dropped: the hourglass and the whole-graph redraw the owner reported. Moving a point left
// it alone, which is exactly why moving patched in place and inserting did not.
// Dropping it from the comparison is safe: it carries no sound of its own, and the entries it counts
// are compared entry by entry right below, including the render-length check.
const ENTRY_COUNT = /<entrycount>[\s\S]*?<\/entrycount>/

const attr = (aEntry: string, aName: string): number => {
  const match = new RegExp(`\\b${aName}\\s*=\\s*["']([^"']*)["']`).exec(aEntry)
  if (match === null) return Number.NaN
  return Number(match[1])
}

// SAM-D6: absent, empty and not-a-number are one and the same thing to the engine — its default value.
const OWN_ATTRIBUTES = VOICE_POINT_PARAMS.map((param) => new RegExp(`\\b${param.attribute}\\s*=\\s*["']([^"']*)["']`))
const ownAttrs = (aEntry: string): number[] =>
  OWN_ATTRIBUTES.map((pattern) => {
    const match = pattern.exec(aEntry)
    return match === null || match[1]!.trim() === "" ? Number.NaN : Number(match[1])
  })

function parseEntries(aVoiceBlock: string): readonly ParsedEntry[] | null {
  if (PREPARSE_ENTRY.test(aVoiceBlock)) return null
  const body = ENTRIES_BODY.exec(aVoiceBlock)
  if (body === null) return []
  const out: ParsedEntry[] = []
  for (const tag of body[1]!.match(ENTRY_TAG) ?? []) {
    const entry: ParsedEntry = {
      duration: attr(tag, "duration"),
      basefreq: attr(tag, "basefreq"),
      beatfreq: attr(tag, "beatfreq"),
      volumeLeft: attr(tag, "volume_left"),
      volumeRight: attr(tag, "volume_right"),
      own: ownAttrs(tag),
    }
    // A duration we cannot read makes every absolute time after it meaningless -> give up.
    if (!Number.isFinite(entry.duration)) return null
    out.push(entry)
  }
  return out
}

function parseSchedule(aXml: string): ParsedSchedule {
  const voices: ParsedVoice[] = []
  // F-0009: the same canonicalization the render fingerprint uses (canonicalizeInaudible) is applied
  // to everything compared verbatim below — the globals and each voice's shell. Both sides answer
  // the same question ("can this edit change a sample?"), so they must answer it with one definition:
  // an edit that leaves the fingerprint alone but is declared 'full' here still pays for the whole
  // re-render. <entrycount> used to be excluded here by hand (JF8.1); it now comes from that shared
  // list, together with the schedule metadata, <loops> and a non-PCM voice's name.
  const globals = canonicalizeInaudible(aXml).replace(VOICE_BLOCK, (block) => {
    const idMatch = VOICE_ID.exec(block)
    const typeMatch = VOICE_TYPE.exec(block)
    const body = ENTRIES_BODY.exec(block)
    voices.push({
      id: idMatch === null ? Number.NaN : Number(idMatch[1]),
      // An unreadable type is assumed to carry phase — the conservative direction.
      carriesPhase: typeMatch === null || PHASE_CARRYING_TYPES.has(Number(typeMatch[1])),
      // Compare the voice's non-entry settings verbatim: a mute/type/PCM-path change is not a
      // localized edit, and normalizing it away would hide that. The exceptions are the ones
      // canonicalizeInaudible already blanked above — <entrycount> (DERIVED from the entries, JF8.1),
      // colour/hidden, and the NAME of a non-PCM voice. A PCM voice keeps its name: there it is the
      // path of the wav being played (F-0009).
      shell: block.replace(ENTRIES_ANY, "<entries/>"),
      entries: parseEntries(block),
      rawEntries: body === null ? "" : body[1]!,
    })
    return ""
  })
  return { globals, voices }
}

// NaN === NaN is false, so an unreadable attribute counts as "changed" — the safe direction.
// The attributes of one voice type are compared with Object.is (SAM-D15): a depth is ABSENT from every entry of every other
// voice, and "none against none" counted as a change would turn any edit into a wide re-render. It is a
// start value like the volume: the predecessor interpolates toward it, and the phase does not carry it.
const sameStartValues = (aLeft: ParsedEntry, aRight: ParsedEntry): boolean =>
  aLeft.basefreq === aRight.basefreq &&
  aLeft.beatfreq === aRight.beatfreq &&
  aLeft.volumeLeft === aRight.volumeLeft &&
  aLeft.volumeRight === aRight.volumeRight &&
  aLeft.own.every((value, index) => Object.is(value, aRight.own[index]))

const sameEntry = (aLeft: ParsedEntry, aRight: ParsedEntry): boolean =>
  aLeft.duration === aRight.duration && sameStartValues(aLeft, aRight)

// noise-voice NV-D25: the values the engine adds up over time, as indices into `own`.
const ACCUMULATED = VOICE_POINT_PARAMS.flatMap((param, index) => (param.accumulates === true ? [{ param, index }] : []))

/**
 * Did an edit move the curve of an accumulated value? `aFrom` is the first differing entry, `aSuffix` — how many at the
 * end are the same, `aReachesBack` — whether the predecessor's stretch changed too. The curve stands where it was in two
 * cases: every differing pair has the same duration and the same value, or the whole edited stretch is level at one
 * value in both revisions. The engine's value is compared, not the text: an absent attribute is the default.
 */
function accumulatedMoved(aNow: readonly ParsedEntry[], aThen: readonly ParsedEntry[], aFrom: number, aSuffix: number, aReachesBack: boolean): boolean {
  return ACCUMULATED.some(({ param, index }) => {
    const valueOf = (aEntry: ParsedEntry): number =>
      clampVoicePointValue(param, Number.isFinite(aEntry.own[index]) ? aEntry.own[index]! : param.defaultValue)
    const edited = (aEntries: readonly ParsedEntry[]): readonly ParsedEntry[] => aEntries.slice(aFrom, aEntries.length - aSuffix)
    const now = edited(aNow)
    const then = edited(aThen)
    if (now.length === then.length && now.every((entry, i) => entry.duration === then[i]!.duration && valueOf(entry) === valueOf(then[i]!))) return false
    // What the edited stretch runs into (the first entry past the last one) and, reaching back, what it comes from.
    const around = [aNow, aThen].flatMap((entries) => [
      entries[entries.length - aSuffix] ?? entries[0],
      ...(aReachesBack ? [entries[aFrom - 1] ?? entries[entries.length - 1]] : []),
    ]).filter((entry): entry is ParsedEntry => entry !== undefined)
    return new Set([...now, ...then, ...around].map(valueOf)).size > 1
  })
}

const totalDuration = (aEntries: readonly ParsedEntry[]): number =>
  aEntries.reduce((sum, entry) => sum + entry.duration, 0)

/**
 * IR6.2 (MEASURED on the owner's own save history, 2026-07-27): "did this voice get longer or
 * shorter" must be asked in FRAMES, not in exact float seconds. Inserting a point adds a term to the
 * sum above, so the same 181.042 s total comes out as 181.04199999999997 before and
 * 181.04200000000000 after — a difference of 2.8e-14 s, i.e. 1.3e-9 of ONE sample. A strict !==
 * called that a length change and sent the whole graph through a full rebuild, which is why ADDING
 * or DELETING a point blanked everything while MOVING one patched in place.
 *
 * Frames are also the honest unit: the render length is round(seconds * rate), so two totals that
 * round to the same frame count produce a render of exactly the same length — nothing downstream can
 * tell them apart, and the geometry the client's tiles are addressed by is unchanged.
 */
const sameRenderLength = (aA: number, aB: number): boolean =>
  Math.round(aA * SAMPLE_RATE) === Math.round(aB * SAMPLE_RATE)

/** Absolute start time of every entry, plus the voice end as the last element (length n+1). */
function entryBounds(aEntries: readonly ParsedEntry[]): number[] {
  const bounds = [0]
  let time = 0
  for (const entry of aEntries) {
    time += entry.duration
    bounds.push(time)
  }
  return bounds
}

function mergeIntervals(aIntervals: readonly ChangedInterval[]): ChangedInterval[] {
  const sorted = [...aIntervals].sort((a, b) => a.startFrame - b.startFrame)
  const merged: ChangedInterval[] = []
  for (const next of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && next.startFrame <= last.endFrame) {
      merged[merged.length - 1] = {
        startFrame: last.startFrame,
        endFrame: Math.max(last.endFrame, next.endFrame),
      }
      continue
    }
    merged.push(next)
  }
  return merged
}

/**
 * The stretch of the timeline an edit can have changed, or a reason why the whole schedule has to be
 * re-rendered. Identical input returns 'none'.
 */
export function computeChangedRange(aPreviousXml: string, aCurrentXml: string): GnauralChangedRange {
  if (aPreviousXml === aCurrentXml) return { kind: "none" }

  const previous = parseSchedule(aPreviousXml)
  const current = parseSchedule(aCurrentXml)

  if (previous.globals !== current.globals) {
    return { kind: "full", reason: "schedule-level tags changed" }
  }
  if (previous.voices.length !== current.voices.length) {
    return { kind: "full", reason: "the set of voices changed" }
  }

  const previousById = new Map(previous.voices.map((voice) => [voice.id, voice]))
  const voiceIds: number[] = []
  const audioIntervals: ChangedInterval[] = []
  // The render runs to the longest voice, and a phase carry runs with it.
  const scheduleEndSec = current.voices.reduce(
    (longest, voice) => (voice.entries === null ? longest : Math.max(longest, totalDuration(voice.entries))),
    0,
  )

  for (const voice of current.voices) {
    const before = previousById.get(voice.id)
    if (before === undefined) {
      return { kind: "full", reason: "the set of voices changed" }
    }
    if (before.shell !== voice.shell) {
      return { kind: "full", reason: `voice ${voice.id}: settings outside the entries changed` }
    }
    if (voice.entries === null || before.entries === null) {
      // A preparse voice: its real entries are produced by the generator at parse time, so nothing
      // here can locate them. Unchanged text still means unchanged sound, which is enough.
      if (before.rawEntries !== voice.rawEntries) {
        return { kind: "full", reason: `voice ${voice.id}: generated entries changed` }
      }
      continue
    }

    const now = voice.entries
    const then = before.entries
    // Compare from both ends: an inserted or deleted point shifts the indices in between, and the
    // common prefix/suffix is exactly the part that kept its absolute position.
    let prefix = 0
    while (prefix < now.length && prefix < then.length && sameEntry(now[prefix]!, then[prefix]!)) {
      prefix += 1
    }
    if (prefix === now.length && now.length === then.length) continue // this voice is untouched

    if (!sameRenderLength(totalDuration(now), totalDuration(then))) {
      // The voice got longer or shorter: the schedule's total time (max over voices) and every
      // absolute position after the edit may move. Not a local change (IR-D11).
      return { kind: "full", reason: `voice ${voice.id}: total duration changed` }
    }

    let suffix = 0
    while (
      suffix < now.length - prefix &&
      suffix < then.length - prefix &&
      sameEntry(now[now.length - 1 - suffix]!, then[then.length - 1 - suffix]!)
    ) {
      suffix += 1
    }

    const bounds = entryBounds(now)
    const lastChanged = now.length - 1 - suffix
    // The claim being made is that everything after `lastChanged` is not merely the same TEXT but
    // sits at the same FRAME. calibrateVoice sets each boundary as Round(running sum * rate), so two
    // revisions whose totals differ only by summation noise land on the same frame — unless a sum
    // happens to sit within that noise of a .5 boundary, where Round can tip the other way. Checking
    // the first untouched boundary directly costs nothing and removes the need to reason about it.
    if (
      suffix > 0 &&
      secToFrame(entryBounds(then)[then.length - suffix]!) !== secToFrame(bounds[now.length - suffix]!)
    ) {
      return { kind: "full", reason: `voice ${voice.id}: the unchanged tail moved by a frame` }
    }
    // A changed entry drags its PREDECESSOR in, because entry j-1 interpolates toward entry j's
    // START VALUES. When only the duration moved (a point dragged sideways, a point inserted or
    // deleted) those values are untouched and the predecessor still sounds exactly as before — so
    // the reach-back is conditional, not automatic. Getting this wrong in the other direction would
    // be the dangerous one, hence the explicit "unknown -> reach back" cases.
    const currentAtPrefix = now[prefix]
    const previousAtPrefix = then[prefix]
    const startValuesChanged =
      currentAtPrefix === undefined ||
      previousAtPrefix === undefined ||
      !sameStartValues(currentAtPrefix, previousAtPrefix)
    const firstChanged = startValuesChanged ? prefix - 1 : prefix
    const local: ChangedInterval[] = []
    if (firstChanged < 0) {
      // The first entry's START VALUES changed, and the interpolation is cyclic — the LAST entry
      // aims at them, so the voice's tail changed too. Two intervals, not one.
      local.push(interval(0, bounds[lastChanged + 1]!))
      local.push(interval(bounds[now.length - 1]!, bounds[now.length]!))
    } else {
      local.push(interval(bounds[firstChanged]!, bounds[lastChanged + 1]!))
    }

    // Does this edit move the phase? Only a frequency or a timing change does; a volume-only edit
    // leaves the accumulator alone. Compare every entry index that differs, not just the first.
    const changedCount = Math.max(now.length, then.length)
    let phaseMoved = now.length !== then.length // an inserted/deleted point re-times what follows
    for (let index = prefix; !phaseMoved && index <= changedCount - 1 - suffix; index += 1) {
      const currentEntry = now[index]
      const previousEntry = then[index]
      if (currentEntry === undefined || previousEntry === undefined) {
        phaseMoved = true
        break
      }
      phaseMoved =
        currentEntry.duration !== previousEntry.duration ||
        currentEntry.basefreq !== previousEntry.basefreq ||
        currentEntry.beatfreq !== previousEntry.beatfreq
    }
    if ((voice.carriesPhase && phaseMoved) || accumulatedMoved(now, then, prefix, suffix, startValuesChanged)) {
      audioIntervals.push({
        startFrame: Math.min(...local.map((each) => each.startFrame)),
        endFrame: tickCeil(secToFrame(Math.max(scheduleEndSec, bounds[now.length]!))),
      })
    } else {
      audioIntervals.push(...local)
    }
    voiceIds.push(voice.id)
  }

  if (voiceIds.length === 0) {
    // The text differs but nothing the synth reads does (whitespace, a comment, attribute order).
    return { kind: "none" }
  }
  return {
    kind: "range",
    voiceIds,
    audioIntervals: mergeIntervals(audioIntervals),
  }
}
