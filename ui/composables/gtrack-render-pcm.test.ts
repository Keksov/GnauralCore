// pcm-viz PCV2.6 (PCV-D17): a PCM voice has no carrier — the frequency graphs do not plot it, do not let
// it shape their axis, and say so when it is all they hold.
import { describe, expect, test } from 'bun:test'

import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import { GTRACK_MODES, gtrackAxis, modeHasNothingToPlot, voicePlottedInMode } from './gtrack-render'
import { PCM_TYPE_INDEX } from './voice-types'

let ptSeq = 0
function pt(over: Partial<GTrackPoint>): GTrackPoint {
  return { id: `pcm-render-${ptSeq++}`, timeSec: 0, baseFreq: 200, beatFreqHalf: 5, volL: 0.5, volR: 0.5, ...over }
}
function tone(id: number, points: GTrackPoint[]): GTrackVoice {
  return { id, type: 'tone', typeIndex: 0, description: '', mono: false, color: null, audioFilePath: '', points, preparse: false }
}
/** As the engine dumps a Forest clip voice: base and beat 0, the volume set. */
function pcm(id: number): GTrackVoice {
  return {
    id, type: 'pcm', typeIndex: PCM_TYPE_INDEX, description: 'C:/x/26Nature.wav', mono: false, color: null,
    audioFilePath: 'C:/x/26Nature.wav', preparse: false,
    points: [pt({ timeSec: 0, baseFreq: 0, beatFreqHalf: 0 }), pt({ timeSec: 60, baseFreq: 0, beatFreqHalf: 0 })],
  }
}
const meditative = tone(1, [
  pt({ timeSec: 0, baseFreq: 262, beatFreqHalf: 4 }),
  pt({ timeSec: 400, baseFreq: 249, beatFreqHalf: 2 }),
])

describe('voicePlottedInMode (PCV-D17)', () => {
  test('a PCM voice is plotted on the clip lane, volume and balance only', () => {
    const v = pcm(2)
    expect(GTRACK_MODES.filter((m) => voicePlottedInMode(v, m))).toEqual(['clips', 'volume', 'balance'])
  })
  test('every other voice is plotted in every mode but the clip lane (PCV-D15)', () => {
    expect(GTRACK_MODES.filter((m) => voicePlottedInMode(meditative, m))).toEqual(['base', 'beat', 'volume', 'balance'])
  })
})

describe('modeHasNothingToPlot (PCV-D17)', () => {
  test('a frequency graph of PCM voices only has nothing to plot', () => {
    expect(modeHasNothingToPlot([pcm(2)], 'base')).toBe(true)
    expect(modeHasNothingToPlot([pcm(2), pcm(3)], 'beat')).toBe(true)
  })
  test('one plotted voice is enough; volume and balance always plot a PCM voice', () => {
    expect(modeHasNothingToPlot([pcm(2), meditative], 'base')).toBe(false)
    expect(modeHasNothingToPlot([pcm(2)], 'volume')).toBe(false)
    expect(modeHasNothingToPlot([pcm(2)], 'balance')).toBe(false)
  })
  test('an empty graph is not «nothing to plot» — it has no data at all', () => {
    expect(modeHasNothingToPlot([], 'base')).toBe(false)
  })
})

describe('gtrackAxis ignores PCM voices on frequency graphs (PCV-D17)', () => {
  // The owner's lane (п. 12): «Meditative voice + 26Nature». The clip's 0 Hz beat used to drag the beat
  // axis down to 0; on the base axis it was already skipped as a carrier-less voice — both now by rule.
  test('beat: the axis of the mixed lane is the axis of the tone alone', () => {
    expect(gtrackAxis([meditative, pcm(2)], 'beat')).toEqual(gtrackAxis([meditative], 'beat'))
  })
  test('base: the axis of the mixed lane is the axis of the tone alone', () => {
    expect(gtrackAxis([meditative, pcm(2)], 'base')).toEqual(gtrackAxis([meditative], 'base'))
    expect(gtrackAxis([pcm(2), meditative], 'base', false, true)).toEqual(gtrackAxis([meditative], 'base', false, true))
  })
})
