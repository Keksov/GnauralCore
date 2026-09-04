// SF22.1: the "digital audio model" — framework-free time↔sample↔dB helpers shared by the
// waveform renderer and the cursor readout. Since SF24.1 the peaks themselves come from the
// BACKEND (SpectrumCore worker `get-peaks` over the decoded PCM shared with the spectrogram),
// so the client holds no PCM: the client-side `computePeaks`/`sampleAt` and the reactive
// `use-audio-model.ts` wrapper were dead and removed (project-store PR6.1, 2026-09-04).

/** Per-bucket summary of a sample range: signal min/max envelope + RMS level. */
export interface AudioPeak {
  readonly min: number
  readonly max: number
  readonly rms: number
}

/** dBFS floor reported for (near-)silence, so amplitudeToDb never returns -Infinity. */
export const AUDIO_MIN_DB = -100

export function timeToSample(aTimeSec: number, aSampleRate: number): number {
  return aTimeSec * aSampleRate
}

export function sampleToTime(aSample: number, aSampleRate: number): number {
  return aSampleRate > 0 ? aSample / aSampleRate : 0
}

/** Linear amplitude (|a| in 0..1) -> dBFS, clamped to AUDIO_MIN_DB. */
export function amplitudeToDb(aAmplitude: number): number {
  const a = Math.abs(aAmplitude)
  if (a < 1e-10) return AUDIO_MIN_DB
  const db = 20 * Math.log10(a)
  return db < AUDIO_MIN_DB ? AUDIO_MIN_DB : db
}

