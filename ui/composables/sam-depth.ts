// sam-voice (SAM-D2, SAM-D3): the modulation depth of a SAM voice — the largest phase difference between the ears, in
// degrees, a parameter of the POINT that runs linearly between points. Its numbers are a row of the table of such
// parameters (voice-point-params.ts, NV-D13); here they are by name, for the locks of the voice type.
import { valueBetween, voicePointParam } from './voice-point-params'

const DEPTH = voicePointParam('samDepth')!

export const SAM_DEPTH_MIN = DEPTH.min
export const SAM_DEPTH_MAX = DEPTH.max
export const SAM_DEPTH_DEFAULT = DEPTH.defaultValue

/** The depth of a point placed between two others (SAM-D15). */
export const samDepthBetween = valueBetween
