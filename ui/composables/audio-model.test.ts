import { describe, expect, test } from 'bun:test'

import { AUDIO_MIN_DB, amplitudeToDb, sampleToTime, timeToSample } from './audio-model'

describe('audio-model time<->sample (SF22.1)', () => {
  test('time<->sample round-trips at a sample rate', () => {
    expect(timeToSample(2, 44100)).toBe(88200)
    expect(sampleToTime(88200, 44100)).toBeCloseTo(2, 9)
    expect(sampleToTime(100, 0)).toBe(0) // guard against /0
  })
})

describe('audio-model amplitudeToDb (SF22.1)', () => {
  test('0 dBFS at full scale, floor at silence', () => {
    expect(amplitudeToDb(1)).toBeCloseTo(0, 6)
    expect(amplitudeToDb(-1)).toBeCloseTo(0, 6) // magnitude
    expect(amplitudeToDb(0.5)).toBeCloseTo(-6.0206, 3)
    expect(amplitudeToDb(0)).toBe(AUDIO_MIN_DB)
    expect(amplitudeToDb(1e-30)).toBe(AUDIO_MIN_DB)
  })
})
