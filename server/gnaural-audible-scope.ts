// incremental-resynth IR1.1 (IR-D2): reduce a .gnaural to its AUDIBLE identity — the projection of
// the file that actually determines the rendered audio — so a render/tile cache key stops changing
// when an inaudible part of the schedule is edited.
//
// Why this is exact and not a heuristic (verified 2026-07-27 by reading the synth):
//  - A muted voice is skipped WHOLE: in the periodic update (GnauralSynth.pas:548) and in the
//    per-sample synthesis (:646); the parallel offline renderer excludes it from ctx.live. So it
//    contributes no samples AND does not consume the global pink-noise RNG (bbRand) — its entries
//    cannot influence the output of the other voices either.
//  - The ONE thing a muted voice still decides is the length of the render: calibrateVoice sums the
//    voice's entry durations for EVERY voice regardless of mute, and the schedule's total time is the
//    max over voices (GnauralSchedule.pas:670-676, :705-706) -> FtotalSamples. So a muted voice is
//    reduced to (id, total duration), not dropped.
//  - `Mute` is an EXACT string compare against "1" (GnauralSchedule.pas:729), so any other value
//    means audible. This module mirrors that comparison rather than parsing a number.
//
// Everything the reduction cannot prove inaudible is kept VERBATIM: a muted voice whose entries come
// from a `<entry type="preparse">` generator has no duration knowable from the XML (the generator
// emits the real entries at parse time), and a muted voice with an unparseable duration attribute is
// left alone too. Being conservative costs a cache miss; being wrong would serve stale audio.
//
// Pure string transform (no DOM), like gnaural-solo-render.ts — it runs in the server render path.

import { createHash } from "node:crypto"

import { NOISE_TYPE_INDEX, SAM_TYPE_INDEX } from "../ui/composables/voice-types"
import { endRuleDiscriminator } from "./gnaural-fallback-duration"

const VOICE_BLOCK = /<voice\b[^>]*>[\s\S]*?<\/voice>/g
const VOICE_ID = /<id>\s*(-?\d+)\s*<\/id>/
const VOICE_TYPE = /<type>\s*(-?\d+)\s*<\/type>/
const VOICE_MUTE_VALUE = /<voice_mute>([\s\S]*?)<\/voice_mute>/
const PREPARSE_ENTRY = /<entry\b[^>]*\btype\s*=\s*["']preparse["']/
const ENTRY_TAG = /<entry\b[^>]*>/g
const ENTRY_DURATION = /\bduration\s*=\s*["']([^"']*)["']/

// F-0009 (forest-run, owner 2026-08-07: «в каких-то ситуациях происходит ложный запрос на полный
// пересчёт»). A second, independent reduction: tags whose VALUE cannot reach the audio at all.
// Editing one of them used to move the fingerprint, miss the render cache (264 MB of WAV on the
// owner's ForestMeditation) and orphan every tile — for a schedule that sounds exactly the same.
//
// Every name below was read off the parser that turns a file into sound
// (GnauralCore/cli/core/GnauralSchedule.pas) — not guessed:
//  - `title`, `author`, `schedule_description` (:850-856) land in metadata fields and from there only
//    in the JSON dump (:901); nothing in the synthesis reads them.
//  - `loops` (:856) IS read — but every consumer of this fingerprint rewrites it to 1 BEFORE
//    rendering (spectrogram-audio-source.ts:139,186 and MindWaveCore/server/server.ts:329, whose
//    cache discriminator is literally "single-loop"). So it cannot change the bytes this key names.
//  - `date`, `graphview`, `totaltime`, `voicecount`, `totalentrycount` and the two version tags are
//    never read by the parser at all.
// Deliberately NOT here: `overallvolume_*`, `stereoswap`, `mindwave_cyclic` (JF-D16), `voice_mute`,
// `voice_mono`, `type` — all of those are read into the synthesis.
const INAUDIBLE_SCHEDULE_TAGS = [
  "title", "author", "schedule_description", "loops",
  "date", "graphview", "totaltime", "voicecount", "totalentrycount",
  "gnauralfile_version", "gnaural_version",
] as const

// Voice-level: `mindwave_color`/`mindwave_hidden` are ours and only reach the JSON dump (:927,:931);
// `entrycount` is DERIVED from the entries themselves (JF8.2 already excluded it from the planner).
const INAUDIBLE_VOICE_TAGS = ["mindwave_color", "mindwave_hidden", "entrycount"] as const

// THE TRAP (measured, GnauralSchedule.pas:790-802): for a PCM voice (`vtPCM` = 2) `<description>` is
// not a label — it IS the path of the wav file the voice plays. 30 of ForestMeditation's 31 voices
// are exactly that. So a voice's name is canonicalized ONLY when its type is not PCM; blanking it
// wholesale would let the cache answer one wav with another's audio.
const PCM_VOICE_TYPE = 2

// sam-voice SAM-D14, noise-voice NV-D20: the versions of the formulas of the voice types added since the cache exists
// (GnauralSynth.pas, vtSam and vtNoise). The cache key does not know the engine's version, and an engine without such a
// type plays the voice as a binaural one — its WAV must not be served as the sound of the new engine. Changing a formula
// means raising its number; nobody has to clear a cache by hand. Only a schedule with an AUDIBLE voice of the type
// carries the mark.
const VOICE_FORMULAS = [
  { type: SAM_TYPE_INDEX, mark: "sam:1" },
  { type: NOISE_TYPE_INDEX, mark: "noise:1" },
] as const

/** Replace the BODY of every listed tag with nothing, leaving the tags themselves in place. */
function blankTags(aXml: string, aTags: readonly string[]): string {
  let out = aXml
  for (const tag of aTags) {
    out = out.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g"), `<${tag}></${tag}>`)
  }
  return out
}

/**
 * Return `aXml` with every provably-inaudible tag body blanked (see the tables above). Shared by the
 * fingerprint below and by the incremental-resynth planner (gnaural-changed-range.ts), which asks
 * the same question about the same tags — one definition, because two would drift apart silently
 * (the same reasoning as gnauralAudibleFingerprint's own note about the HTTP and WS paths).
 *
 * Safe on any input: a tag that is absent, self-closing or already empty is left alone.
 */
export function canonicalizeInaudible(aXml: string): string {
  const withVoices = aXml.replace(VOICE_BLOCK, (block) => {
    const typeMatch = VOICE_TYPE.exec(block)
    // An unreadable type is assumed to be PCM — the conservative direction: keep the name.
    const isPcm = typeMatch === null || Number(typeMatch[1]) === PCM_VOICE_TYPE
    const blanked = blankTags(block, INAUDIBLE_VOICE_TAGS)
    return isPcm ? blanked : blankTags(blanked, ["description"])
  })
  // The schedule-level names above do not occur inside a voice block (`<schedule_description>` and
  // `<totalentrycount>` are distinct tags from the voice's `<description>` and `<entrycount>`).
  return blankTags(withVoices, INAUDIBLE_SCHEDULE_TAGS)
}

/**
 * Total duration of a voice's entries, or null when the XML does not state it (a preparse generator,
 * a missing/unparseable `duration` attribute, or no entries at all). Summed left to right, matching
 * calibrateVoice's accumulation order.
 */
function voiceTotalDuration(aVoiceBlock: string): number | null {
  if (PREPARSE_ENTRY.test(aVoiceBlock)) {
    return null
  }
  let total = 0
  let count = 0
  for (const entry of aVoiceBlock.match(ENTRY_TAG) ?? []) {
    const durationMatch = ENTRY_DURATION.exec(entry)
    if (durationMatch === null) {
      return null
    }
    const duration = Number(durationMatch[1])
    if (!Number.isFinite(duration)) {
      return null
    }
    total += duration
    count += 1
  }
  return count === 0 ? null : total
}

/**
 * Return `aXml` with every provably-inaudible voice replaced by a canonical marker carrying only what
 * still matters (its id and total duration). Audible voices, the global tags (`loops`,
 * `overallvolume_*`, `stereoswap`, ...) and every byte between voices are preserved exactly, so any
 * change outside a muted voice's entries still changes the result.
 *
 * Feed this the EFFECTIVE render input — i.e. after muteNonSoloVoices / applyVoiceMuteMap — so that
 * "muted" means "muted in the render that is about to happen", not "muted in the file on disk".
 */
export function audibleScopeXml(aXml: string): string {
  return aXml.replace(VOICE_BLOCK, (block) => {
    const muteMatch = VOICE_MUTE_VALUE.exec(block)
    if (muteMatch === null || muteMatch[1]!.trim() !== "1") {
      return block
    }
    const idMatch = VOICE_ID.exec(block)
    if (idMatch === null) {
      return block
    }
    const totalDuration = voiceTotalDuration(block)
    if (totalDuration === null) {
      return block
    }
    // Not "<voice…": the marker must not look like a voice block to a second pass of this transform.
    return `<muted-voice id="${idMatch[1]}" dur="${totalDuration.toFixed(9)}"/>`
  })
}

/** The marks of the formulas that will sound in this render, in the order of the table above. */
function formulaMarks(aXml: string): readonly string[] {
  const audible = new Set<number>()
  for (const block of aXml.match(VOICE_BLOCK) ?? []) {
    if (VOICE_MUTE_VALUE.exec(block)?.[1]?.trim() !== "1") audible.add(Number(VOICE_TYPE.exec(block)?.[1] ?? Number.NaN))
  }
  return VOICE_FORMULAS.filter(({ type }) => audible.has(type)).map(({ mark }) => mark)
}

/**
 * The content-addressed fingerprint of a .gnaural render input (wave-spectrum-cache WC-D2, narrowed
 * to audible scope by IR-D2). ONE definition, shared by MindWaveCore's HTTP render path and
 * GnauralCore's WS analysis path — they must agree byte for byte or the full-mix single-loop render
 * stops being shared between the audio player and the spectrogram.
 */
export function gnauralAudibleFingerprint(aXml: string): string {
  // Two independent reductions, both narrowing the key to what the synth can actually hear:
  // inaudible VOICES (IR-D2) and inaudible TAGS (F-0009). audibleScopeXml stays untouched so its
  // own contract — "the reduction of muted voices" — remains testable on its own.
  //
  // NP-D40 (new-project, owner 2026-09-24): the engine now ends a loop on the LONGEST timed voice
  // and silences the shorter ones, instead of stopping at the first one to end. The same text
  // therefore sounds different for exactly the schedules endRuleDiscriminator flags, and for those the
  // key must move or the disk cache would hand back the old audio, cut at the short voice. Every
  // other schedule renders byte for byte as before, and an empty update() leaves the digest exactly
  // as it was — so their WAVs and tiles stay valid. It is judged on the FULL text (before the muted
  // voices are reduced), because a muted voice still takes part in "which voice is longest".
  // The NUL cannot occur in an XML document, so the marker cannot collide with any file's own text.
  const endRule = endRuleDiscriminator(aXml)
  const digest = createHash("sha1")
    .update(canonicalizeInaudible(audibleScopeXml(aXml)))
    .update(endRule === "" ? "" : `\u0000${endRule}`)
  for (const mark of formulaMarks(aXml)) digest.update(`\u0000${mark}`) // by the same trick, none for everyone else
  return digest.digest("hex")
}
