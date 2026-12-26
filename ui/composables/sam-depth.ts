// sam-voice (SAM-D2, SAM-D3): the modulation depth of a SAM voice — the largest phase difference
// between the ears, in degrees, a parameter of the POINT that runs linearly between points.
//
// The field is OPTIONAL and travels by PRESENCE (SAM-D7, SAM-D15): a point of any other voice carries
// no such key at all, so schedules, journals and signatures written before SAM existed keep every
// byte. That rules out `samDepth: undefined` as well — hence the spreadable fragment below instead of
// a bare assignment: a key holding `undefined` is invisible to JSON but not to `in` or a deep equal.

/** SAM-D3: the bounds of the depth. 0 — the sound stays in the centre; 180° — antiphase at the ends. */
export const SAM_DEPTH_MIN = 0
export const SAM_DEPTH_MAX = 180

/** SAM-D11: what the engine plays where the attribute is absent, and what a new point of a SAM voice gets. A copy
 *  of SAM_DEPTH_DEFAULT in GnauralSchedule.pas; server/gnaural-sam-voice.test.ts holds the two together. */
export const SAM_DEPTH_DEFAULT = 90

/** A typed or dragged depth, brought to what the engine would play. */
export function clampSamDepth(aValue: number): number {
  return Math.max(SAM_DEPTH_MIN, Math.min(SAM_DEPTH_MAX, aValue))
}

/** The depth as a fragment to spread into a point: the key exists only when there is a value. */
export function samDepthPart(aValue: number | undefined): { samDepth?: number } {
  return aValue === undefined ? {} : { samDepth: aValue }
}

/**
 * The depth of a point placed between two others, `aFraction` of the way from the first (SAM-D15): linear when
 * both neighbours have one, the only one there is when just one does, and none when neither does.
 */
export function samDepthBetween(
  aFrom: number | undefined,
  aTo: number | undefined,
  aFraction: number,
): number | undefined {
  if (aFrom === undefined) return aTo
  if (aTo === undefined) return aFrom
  return aFrom + aFraction * (aTo - aFrom)
}
