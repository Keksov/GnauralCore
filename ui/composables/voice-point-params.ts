// noise-voice NV-D13: the fields of a point that only ONE voice type has, described in one table.
//
// A SAM point has a depth (sam-voice SAM-D2); a point of any other voice has none. Everything the editor does with
// such a field — read it from the dump, carry it through an operation, compare, round, write to the file, draw on a
// lane, show in a form — goes through the functions below, so a new field is a new ROW and a new key in
// `VoicePointValues`, not a pass over twenty files where a missed place is a silent loss.
//
// The fields travel by PRESENCE (SAM-D7, SAM-D15): a point of any other voice does not carry the KEY at all, so
// schedules, journals and signatures written before a type existed keep every byte. That rules out `samDepth:
// undefined` as well — a key holding `undefined` is invisible to JSON but not to `in` or a deep equal. Hence
// fragments to spread instead of bare assignments. Their keys always come in the order of the table.
//
// Pure data and transforms, no Vue: the server reads the table too (gnaural-session, gnaural-changed-range).
import { NOISE_TYPE_INDEX, SAM_TYPE_INDEX, voiceTypeHasFrequency } from './voice-types'

/** The values themselves, as a point holds them. */
export interface VoicePointValues {
  /** sam-voice SAM-D2: the largest phase difference between the ears, degrees. */
  samDepth?: number
  /** noise-voice NV-D2: how much a «Шум» voice moves, percent. */
  noiseFlow?: number
  /** noise-voice NV-D23: the speed of that movement, waves per minute. */
  noiseFlowRate?: number
  /** noise-voice NV-D2: how different the ears are, percent. */
  noiseWidth?: number
}

/** The same values as an entry of the dump carries them: at its start and at its end. */
export interface VoicePointEntryValues {
  samDepthStart?: number
  samDepthEnd?: number
  noiseFlowStart?: number
  noiseFlowEnd?: number
  noiseFlowRateStart?: number
  noiseFlowRateEnd?: number
  noiseWidthStart?: number
  noiseWidthEnd?: number
}

export type VoicePointParamKey = keyof VoicePointValues

/** The lane modes that draw one of these fields. */
export type VoicePointMode = 'depth' | 'flow' | 'flowRate' | 'width'

export interface VoicePointParam {
  /** The field of a point, and of every form, row and clipboard entry made of one. */
  readonly key: VoicePointParamKey
  readonly startKey: keyof VoicePointEntryValues
  readonly endKey: keyof VoicePointEntryValues
  /** The attribute of `<entry>`. */
  readonly attribute: string
  /** The one voice type whose points have the field. */
  readonly typeIndex: number
  /** The bounds the engine plays within: a value outside them is not what is heard. */
  readonly min: number
  readonly max: number
  /** What the engine plays where the attribute is absent, and what a new point of the voice gets. */
  readonly defaultValue: number
  /** The step of a number field, plain and with Alt. */
  readonly fineStep: number
  readonly bigStep: number
  /** What follows the number in a tooltip. */
  readonly unit: string
  /** The lane mode with this field on its axis, and the labels of that axis from top to bottom. */
  readonly mode: VoicePointMode
  /** The engine ADDS this value up over time (noise-voice NV-D25: the speed of the wave), so an edit of its curve is heard
   *  to the end of the record, not only between the neighbouring points. */
  readonly accumulates?: true
  readonly axisLabels: readonly [string, string, string]
  /** i18n: the name with the unit (form, table), the bare name (graph tooltip), the name in the journal. */
  readonly labelKey: string
  readonly nameKey: string
  readonly journalKey: string
  /** For a speed in waves per minute (NV-D23): the hints name the length of one wave in seconds too. */
  readonly wavesPerMinute?: true
}

export const VOICE_POINT_PARAMS: readonly VoicePointParam[] = [
  {
    key: 'samDepth',
    startKey: 'samDepthStart',
    endKey: 'samDepthEnd',
    attribute: 'mindwave_sam_depth',
    typeIndex: SAM_TYPE_INDEX,
    // SAM-D3: 0 — the sound stays in the centre; 180° — antiphase at the ends.
    min: 0,
    max: 180,
    // SAM-D11: a copy of SAM_DEPTH_DEFAULT in GnauralSchedule.pas; server/gnaural-sam-voice.test.ts holds them together.
    defaultValue: 90,
    fineStep: 1,
    bigStep: 10,
    unit: '°',
    mode: 'depth',
    axisLabels: ['180°', '90°', '0°'],
    labelKey: 'audio.gtrackPointDepth',
    nameKey: 'audio.gtrackMode_depth',
    journalKey: 'audio.undoField_samDepth',
  },
  // noise-voice NV-D6, NV-D8, NV-D23: the bounds and the defaults of the three curves of «Шум».
  {
    key: 'noiseFlow',
    startKey: 'noiseFlowStart',
    endKey: 'noiseFlowEnd',
    attribute: 'mindwave_noise_flow',
    typeIndex: NOISE_TYPE_INDEX,
    min: 0,
    max: 100,
    defaultValue: 0,
    fineStep: 1,
    bigStep: 10,
    unit: ' %',
    mode: 'flow',
    axisLabels: ['100%', '50%', '0%'],
    labelKey: 'audio.gtrackPointFlow',
    nameKey: 'audio.gtrackMode_flow',
    journalKey: 'audio.undoField_noiseFlow',
  },
  {
    key: 'noiseFlowRate',
    startKey: 'noiseFlowRateStart',
    endKey: 'noiseFlowRateEnd',
    attribute: 'mindwave_noise_flow_rate',
    typeIndex: NOISE_TYPE_INDEX,
    min: 1,
    max: 30,
    defaultValue: 7.5, // a wave of 8 s
    fineStep: 0.5,
    bigStep: 5,
    unit: '', // the unit is words, so it stands in the name
    mode: 'flowRate',
    accumulates: true,
    axisLabels: ['30', '15.5', '1'],
    labelKey: 'audio.undoField_noiseFlowRate', // the short name: the long one does not fit a field
    nameKey: 'audio.gtrackPointFlowRate',
    journalKey: 'audio.undoField_noiseFlowRate',
    wavesPerMinute: true,
  },
  {
    key: 'noiseWidth',
    startKey: 'noiseWidthStart',
    endKey: 'noiseWidthEnd',
    attribute: 'mindwave_noise_width',
    typeIndex: NOISE_TYPE_INDEX,
    min: 0,
    max: 100,
    defaultValue: 100,
    fineStep: 1,
    bigStep: 10,
    unit: ' %',
    mode: 'width',
    axisLabels: ['100%', '50%', '0%'],
    labelKey: 'audio.gtrackPointWidth',
    nameKey: 'audio.gtrackMode_width',
    journalKey: 'audio.undoField_noiseWidth',
  },
]

type Values = Readonly<VoicePointValues>
type EntryValues = Readonly<VoicePointEntryValues>

/** The row of a field, `undefined` for a field every point has (or for no field at all). */
export function voicePointParam(aKey: string): VoicePointParam | undefined {
  return VOICE_POINT_PARAMS.find((param) => param.key === aKey)
}

/** The row drawn by a lane mode, `undefined` for the modes of the common fields. */
export function voicePointParamOfMode(aMode: string): VoicePointParam | undefined {
  return VOICE_POINT_PARAMS.find((param) => param.mode === aMode)
}

/** Does the mode draw one of these fields? The type guard of the function above. */
export function isVoicePointMode(aMode: string): aMode is VoicePointMode {
  return voicePointParamOfMode(aMode) !== undefined
}

/** A typed or dragged value, brought to what the engine would play. */
export function clampVoicePointValue(aParam: VoicePointParam, aValue: number): number {
  return Math.max(aParam.min, Math.min(aParam.max, aValue))
}

/** The rows whose field the point has, in the order of the table. */
export function voicePointParamsIn(aPoint: Values): VoicePointParam[] {
  return VOICE_POINT_PARAMS.filter((param) => aPoint[param.key] !== undefined)
}

/** Does the point have a base frequency and a beat? One of «Шум» does not (NV-D9): the form, the table and the tooltips
 *  leave them out. Told by the point's own fields, which every point of such a voice has (NV-D16). */
export function pointHasFrequency(aPoint: Values): boolean {
  return voicePointParamsIn(aPoint).every((param) => voiceTypeHasFrequency(param.typeIndex))
}

/** NV-D23: the length of one wave, seconds, for the hint of a speed; `null` for the other fields and for no number. */
export function waveSeconds(aParam: VoicePointParam, aValue: unknown): number | null {
  if (aParam.wavesPerMinute !== true || typeof aValue !== 'number' || !Number.isFinite(aValue)) return null
  return Number((60 / clampVoicePointValue(aParam, aValue)).toFixed(1))
}

/** The fields the point has, each passed through `aChange`, as a fragment to spread. */
export function mapPointValues(
  aPoint: Values,
  aChange: (aValue: number, aParam: VoicePointParam) => number,
): VoicePointValues {
  const out: VoicePointValues = {}
  for (const param of VOICE_POINT_PARAMS) {
    const value = aPoint[param.key]
    if (value !== undefined) out[param.key] = aChange(value, param)
  }
  return out
}

/** The fields the point has, as a fragment to spread into another one. */
export function pointValues(aPoint: Values): VoicePointValues {
  return mapPointValues(aPoint, (value) => value)
}

/** What a new point of a voice of this type gets. */
export function defaultPointValues(aTypeIndex: number): VoicePointValues {
  const out: VoicePointValues = {}
  for (const param of VOICE_POINT_PARAMS) if (param.typeIndex === aTypeIndex) out[param.key] = param.defaultValue
  return out
}

/**
 * The value between two others, `aFraction` of the way from the first (SAM-D15): linear when both are there, the only
 * one there is when just one is, and none when neither is.
 */
export function valueBetween(
  aFrom: number | undefined,
  aTo: number | undefined,
  aFraction: number,
): number | undefined {
  if (aFrom === undefined) return aTo
  if (aTo === undefined) return aFrom
  return aFrom + aFraction * (aTo - aFrom)
}

/** The fields of a point placed between two others. */
export function pointValuesBetween(aFrom: Values, aTo: Values, aFraction: number): VoicePointValues {
  const out: VoicePointValues = {}
  for (const param of VOICE_POINT_PARAMS) {
    const value = valueBetween(aFrom[param.key], aTo[param.key], aFraction)
    if (value !== undefined) out[param.key] = value
  }
  return out
}

export function samePointValues(aLeft: Values, aRight: Values): boolean {
  return VOICE_POINT_PARAMS.every((param) => aLeft[param.key] === aRight[param.key])
}

/** The point with exactly these fields: what it had and `aValues` lacks is gone, key and all. */
export function withPointValues<T extends VoicePointValues>(aPoint: T, aValues: Values): T {
  const next = { ...aPoint }
  for (const param of VOICE_POINT_PARAMS) delete next[param.key]
  return Object.assign(next, pointValues(aValues))
}

/**
 * SAM-D8: a point of a voice of this type HAS every field of the type, within the engine's bounds, and has no other
 * type's field. The point itself comes back when it already is so.
 */
export function settlePointValues<T extends VoicePointValues>(aPoint: T, aTypeIndex: number): T {
  const settled: VoicePointValues = {}
  for (const param of VOICE_POINT_PARAMS) {
    if (param.typeIndex === aTypeIndex) settled[param.key] = clampVoicePointValue(param, aPoint[param.key] ?? param.defaultValue)
  }
  return samePointValues(aPoint, settled) ? aPoint : withPointValues(aPoint, settled)
}

/** The whole point as a voice of this type holds it: the fields above and, where the type has no frequencies, zeros in
 *  theirs (NV-D9). Run at every commit and on every new voice, so no gesture has to remember it. */
export function settlePoint<T extends VoicePointValues & { readonly baseFreq: number; readonly beatFreqHalf: number }>(
  aPoint: T,
  aTypeIndex: number,
): T {
  const point = settlePointValues(aPoint, aTypeIndex)
  if (voiceTypeHasFrequency(aTypeIndex) || (point.baseFreq === 0 && point.beatFreqHalf === 0)) return point
  return { ...point, baseFreq: 0, beatFreqHalf: 0 }
}

/** Dump entry → the fields of the point at its start, or at its end. */
export function entryPointValues(aEntry: EntryValues, aEdge: 'start' | 'end'): VoicePointValues {
  const out: VoicePointValues = {}
  for (const param of VOICE_POINT_PARAMS) {
    const value = aEntry[aEdge === 'start' ? param.startKey : param.endKey]
    if (value !== undefined) out[param.key] = value
  }
  return out
}

/** The points at both ends → the fields of the dump entry between them. */
export function entryValues(aStart: Values, aEnd: Values): VoicePointEntryValues {
  const out: VoicePointEntryValues = {}
  for (const param of VOICE_POINT_PARAMS) {
    const from = aStart[param.key]
    const to = aEnd[param.key]
    if (from !== undefined) out[param.startKey] = from
    if (to !== undefined) out[param.endKey] = to
  }
  return out
}
