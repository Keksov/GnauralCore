// new-project NP1.3 (NP-D8) — the voice types, as the ENGINE enumerates them.
//
// Two halves of one engine fact live here because the editor needs both: the NUMBER is what a
// `<voice>` block writes into `<type>` (GnauralSchedule.pas:14-22, `TVoiceType`), and the NAME is
// what the dump reports back as `GTrackVoice.type` (`voiceTypeToJsonName`, :178-198). A table
// carrying only one of them would need a second table beside it, and the two would drift.
//
// This is a COPY of a fact that lives in Pascal, and a copy rots. gtrack-xml.test.ts reads
// GnauralSchedule.pas as TEXT and compares both halves against this table, so a type added,
// renumbered or renamed in the engine without an edit here turns that test red — instead of the
// editor quietly writing a `<type>` the parser does not recognize and falls back to binaural on
// (parseVoiceNode: anything outside 0..8 becomes vtBinaural, silently).
//
// Pure data, no Vue: the patcher, the tests and the «новый голос» dialog (NP5.1) all read it.

/** One voice type: the number the file carries and the name the dump reports. */
export interface VoiceType {
  /** `<type>` in the file, `typeIndex` in the dump. */
  readonly index: number
  /** `type` in the dump (`voiceTypeToJsonName`). */
  readonly name: string
}

/** NP-D8: all of them, in engine order (position === index — the lock checks that too). */
export const VOICE_TYPES: readonly VoiceType[] = [
  { index: 0, name: 'binaural' },
  { index: 1, name: 'pink_noise' },
  { index: 2, name: 'pcm' },
  { index: 3, name: 'iso_pulse' },
  { index: 4, name: 'iso_pulse_alt' },
  { index: 5, name: 'waterdrops' },
  { index: 6, name: 'rain' },
  // sam-voice SAM-D1: OUR type — the original Gnaural and older builds play it as binaural.
  { index: 7, name: 'sam' },
  // noise-voice NV-D1: ours too; `pink_noise` above is the original Gnaural noise, kept as it was (NV-D3).
  { index: 8, name: 'noise' },
]

/** The index a dump name stands for. Throws rather than returning a default: an unknown name here
 *  means the table and its caller disagree, and guessing `0` would write a binaural voice. */
export function voiceTypeIndexByName(name: string): number {
  const found = VOICE_TYPES.find((t) => t.name === name)
  if (found === undefined) throw new Error(`voice-types: unknown voice type name ${name}`)
  return found.index
}

/** PVF2.1 (F-0036): the one type whose `<description>` is the ADDRESS of a wav rather than a
 *  caption. DERIVED from the table on purpose — the literal `2` spelled a second time is exactly
 *  how a table starts to lie about the engine it mirrors. */
export const PCM_TYPE_INDEX = voiceTypeIndexByName('pcm')

/** sam-voice: the one type whose points have a depth (SAM-D2). Derived for the same reason. */
export const SAM_TYPE_INDEX = voiceTypeIndexByName('sam')

/** noise-voice: «Шум», the type with a colour, movement and width (NV-D1, NV-D2). Derived for the same reason. */
export const NOISE_TYPE_INDEX = voiceTypeIndexByName('noise')

/** noise-voice NV-D9: do the points of a voice of this type have a base frequency and a beat? Those of «Шум» do not, and
 *  hold zeros there: an engine that does not know the type plays it as a binaural voice, and zeros make that silence. */
export function voiceTypeHasFrequency(aTypeIndex: number): boolean {
  return aTypeIndex !== NOISE_TYPE_INDEX
}

/**
 * sam-voice SAM-D9: may the interface turn «Моно» ON for a voice of this type? Not for SAM: its movement is the
 * difference between the ears, and the sum of the channels leaves a flutter of loudness in its place. A file that
 * already says mono is played as it is, and the flag can be turned off.
 */
export function voiceTypeTakesMono(aTypeIndex: number): boolean {
  return monoRefusalKey(aTypeIndex) === null
}

/** Why «Моно» is not turned on for a voice of this type — the i18n key of the hint; `null` — it may be. «Шум»
 *  (noise-voice NV-D18): width 0 % with a common wave gives the same sound without losing loudness. */
export function monoRefusalKey(aTypeIndex: number): string | null {
  if (aTypeIndex === SAM_TYPE_INDEX) return 'audio.samMonoHint'
  return aTypeIndex === NOISE_TYPE_INDEX ? 'audio.noiseMonoHint' : null
}
