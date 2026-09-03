// spectrum-auto-range SA1.1 — locks for the analytic lane frequency range (SA-D3/SA-D4).
import { describe, expect, test } from 'bun:test'

import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import {
  autoSpectrumRange,
  autoWindowSeed,
  pickAutoWindow,
  quantizeR10Down,
  quantizeR10Up,
  resolveRangeFields,
  voiceFreqRange,
  voicesFreqRange,
} from './schedule-freq-range'

let seq = 0
function pt(baseFreq: number, beatFreqHalf: number): GTrackPoint {
  return { id: `p${seq++}`, timeSec: seq, baseFreq, beatFreqHalf, volL: 1, volR: 1 }
}
function voice(type: string, points: GTrackPoint[]): GTrackVoice {
  return {
    id: seq++,
    type,
    typeIndex: 0,
    description: '',
    mono: false,
    color: null,
    audioFilePath: '',
    points,
    preparse: false,
  }
}

// The real-world anchor: Nizy Face (subterranean.gnaural) — binaural, constant
// basefreq 15.313, beat 0.
const nizyFace = () => voice('binaural', [pt(15.313, 0), pt(15.313, 0)])

describe('voiceFreqRange', () => {
  test('tonal voice: union of base ± beat/2 over points', () => {
    const v = voice('binaural', [pt(100, 5), pt(200, 10)])
    expect(voiceFreqRange(v)).toEqual({ minHz: 95, maxHz: 210 })
  })

  test('lower bound clamps at 0 (beat wider than base)', () => {
    const v = voice('iso_pulse', [pt(3, 10)])
    expect(voiceFreqRange(v)).toEqual({ minHz: 0, maxHz: 13 })
  })

  test('broadband and water voices contribute nothing even with junk numbers', () => {
    // water: beatFreqHalf is a DROP COUNT and baseFreq a trigger threshold — not frequencies.
    expect(voiceFreqRange(voice('waterdrops', [pt(0.4, 250)]))).toBeNull()
    expect(voiceFreqRange(voice('rain', [pt(0.7, 40)]))).toBeNull()
    expect(voiceFreqRange(voice('pink_noise', [pt(440, 0)]))).toBeNull()
    expect(voiceFreqRange(voice('pcm', [pt(440, 0)]))).toBeNull()
  })

  test('unknown type and empty points give null', () => {
    expect(voiceFreqRange(voice('mystery', [pt(440, 0)]))).toBeNull()
    expect(voiceFreqRange(voice('binaural', []))).toBeNull()
  })
})

describe('voicesFreqRange', () => {
  test('union across tonal voices only', () => {
    const r = voicesFreqRange([
      voice('binaural', [pt(100, 0)]),
      voice('iso_pulse_alt', [pt(300, 50)]),
      voice('waterdrops', [pt(0.4, 250)]),
      voice('pcm', [pt(9999, 0)]),
    ])
    expect(r).toEqual({ minHz: 100, maxHz: 350 })
  })

  test('tone + pcm crops by the tone; tone + waterdrops likewise', () => {
    const tone = voice('binaural', [pt(200, 10)])
    expect(voicesFreqRange([tone, voice('pcm', [pt(1, 1)])])).toEqual({ minHz: 190, maxHz: 210 })
    expect(voicesFreqRange([tone, voice('waterdrops', [pt(0.4, 250)])])).toEqual({ minHz: 190, maxHz: 210 })
  })

  test('noise-only lane gives null (auto goes dark)', () => {
    expect(voicesFreqRange([voice('pink_noise', [pt(1, 1)]), voice('rain', [pt(1, 1)])])).toBeNull()
  })

  test('muted voice is excluded via the predicate (mute is NOT in the model)', () => {
    const low = voice('binaural', [pt(15.313, 0)])
    const high = voice('binaural', [pt(200, 0)])
    const mutedIds = new Set([low.id])
    expect(voicesFreqRange([low, high], (v) => mutedIds.has(v.id))).toEqual({ minHz: 200, maxHz: 200 })
    expect(voicesFreqRange([low], (v) => mutedIds.has(v.id))).toBeNull()
  })
})

describe('R10 quantization (SA-D4, §7б.6)', () => {
  test('down picks the largest grid value <= x, up the smallest >= x', () => {
    expect(quantizeR10Down(7.6565)).toBe(6.3)
    expect(quantizeR10Up(30.626)).toBe(31.5)
    expect(quantizeR10Down(523.222)).toBe(500)
    expect(quantizeR10Up(523.222)).toBe(630)
  })

  test('exact grid values stay put in both directions (no float dust)', () => {
    for (const x of [6.3, 31.5, 630, 1.25, 0.5, 8000]) {
      expect(quantizeR10Down(x)).toBe(x)
      expect(quantizeR10Up(x)).toBe(x)
    }
  })

  test('zero and negatives collapse to 0 on the way down', () => {
    expect(quantizeR10Down(0)).toBe(0)
    expect(quantizeR10Down(-5)).toBe(0)
  })
})

describe('autoSpectrumRange (pad ×0.5/×2, then quantize outward)', () => {
  test('Nizy Face 15.313 -> [6.3 … 31.5]', () => {
    expect(autoSpectrumRange([nizyFace()])).toEqual({ startHz: 6.3, stopHz: 31.5 })
  })

  test('subterranean-like mix 15.313…261.611 -> [6.3 … 630]', () => {
    const r = autoSpectrumRange([
      nizyFace(),
      voice('binaural', [pt(261.611, 0)]),
    ])
    expect(r).toEqual({ startHz: 6.3, stopHz: 630 })
  })

  test('no tonal content -> null; stop is never the 0 sentinel', () => {
    expect(autoSpectrumRange([voice('pink_noise', [pt(1, 1)])])).toBeNull()
    // all-zero tone degenerates to nothing rather than to stopHz=0 (Nyquist sentinel)
    expect(autoSpectrumRange([voice('binaural', [pt(0, 0)])])).toBeNull()
  })

  test('start may quantize to a DC-adjacent value but stop stays above it', () => {
    const r = autoSpectrumRange([voice('binaural', [pt(0.9, 0)])])
    expect(r).not.toBeNull()
    expect(r!.startHz).toBeLessThan(r!.stopHz)
    expect(r!.stopHz).toBe(2)
  })
})

describe('resolveRangeFields (SA2.1, SA-D2 rev: manual > auto > inherited, per field)', () => {
  const inherited = { start: 0, stop: 20000 }
  const auto = { startHz: 6.3, stopHz: 31.5 }

  test('auto overrides the inherited bounds', () => {
    expect(resolveRangeFields(inherited, auto, null)).toEqual({ start: 6.3, stop: 31.5 })
  })

  test('an owner-entered bound beats auto — per field, not per object', () => {
    expect(resolveRangeFields(inherited, auto, { startHz: 10 })).toEqual({ start: 10, stop: 31.5 })
    expect(resolveRangeFields(inherited, auto, { stopHz: 100 })).toEqual({ start: 6.3, stop: 100 })
    expect(resolveRangeFields(inherited, auto, { startHz: 10, stopHz: 100 })).toEqual({ start: 10, stop: 100 })
  })

  test('auto off: manual fields still apply over the inherited ones', () => {
    expect(resolveRangeFields(inherited, null, { stopHz: 100 })).toEqual({ start: 0, stop: 100 })
    expect(resolveRangeFields(inherited, null, null)).toEqual(inherited)
  })

  test('manual startHz=0 is a real entered value (falsy but defined), not "absent"', () => {
    expect(resolveRangeFields(inherited, auto, { startHz: 0 })).toEqual({ start: 0, stop: 31.5 })
  })
})

describe('pickAutoWindow / autoWindowSeed (SA1.2, SA-D6/SA-D7)', () => {
  test('Nizy Face 15.3 Hz @44.1k needs >=5765 samples for N=2 -> capped at 8192', () => {
    expect(pickAutoWindow(15.3, 44100)).toBe(8192)
  })

  test('high schedule (200 Hz) is happy with a small window -> auto <= global, no seed', () => {
    // 200 / (44100/512) = 2.32 >= 2 -> minimal window 512
    expect(pickAutoWindow(200, 44100)).toBe(512)
    expect(autoWindowSeed(200, 44100, 2048)).toBeNull()
  })

  test('seed fires only when auto is ABOVE the global window (SA-D7: only up)', () => {
    expect(autoWindowSeed(15.3, 44100, 2048)).toBe(8192)
    expect(autoWindowSeed(15.3, 44100, 8192)).toBeNull()
    expect(autoWindowSeed(15.3, 44100, 16384)).toBeNull()
  })

  test('no frequency -> no seed', () => {
    expect(pickAutoWindow(null, 44100)).toBeNull()
    expect(pickAutoWindow(0, 44100)).toBeNull()
    expect(autoWindowSeed(undefined, 44100, 2048)).toBeNull()
  })

  test('zeroPaddingFactor never enters the formula: zeros interpolate, they do not resolve', () => {
    // The lock is numeric: if someone "fixes" the formula by multiplying the resolution
    // by zeroPad (default 2), 15.3 Hz would suddenly fit into 4096 and this fails.
    expect(pickAutoWindow(15.3, 44100)).toBe(8192)
    // N=2 and N=4 are indistinguishable for Nizy Face — both hit the ceiling.
    expect(pickAutoWindow(15.3, 44100, 4)).toBe(8192)
  })

  test('ceiling is a hard cap and stays a parameter (cheap to revisit after SA3.2)', () => {
    // 1 Hz can never reach N=2 bins -> falls to the largest window the cap allows.
    expect(pickAutoWindow(1, 44100, 2, 8192)).toBe(8192)
    expect(pickAutoWindow(1, 44100, 2, 16384)).toBe(16384)
    // A raised ceiling does not inflate a window that already suffices (still minimal).
    expect(pickAutoWindow(15.3, 44100, 2, 16384)).toBe(8192)
  })
})
