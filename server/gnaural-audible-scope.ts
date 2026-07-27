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

const VOICE_BLOCK = /<voice\b[^>]*>[\s\S]*?<\/voice>/g
const VOICE_ID = /<id>\s*(-?\d+)\s*<\/id>/
const VOICE_MUTE_VALUE = /<voice_mute>([\s\S]*?)<\/voice_mute>/
const PREPARSE_ENTRY = /<entry\b[^>]*\btype\s*=\s*["']preparse["']/
const ENTRY_TAG = /<entry\b[^>]*>/g
const ENTRY_DURATION = /\bduration\s*=\s*["']([^"']*)["']/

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

/**
 * The content-addressed fingerprint of a .gnaural render input (wave-spectrum-cache WC-D2, narrowed
 * to audible scope by IR-D2). ONE definition, shared by MindWaveCore's HTTP render path and
 * GnauralCore's WS analysis path — they must agree byte for byte or the full-mix single-loop render
 * stops being shared between the audio player and the spectrogram.
 */
export function gnauralAudibleFingerprint(aXml: string): string {
  return createHash("sha1").update(audibleScopeXml(aXml)).digest("hex")
}
