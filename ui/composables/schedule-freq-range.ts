// spectrum-auto-range SA1.1 — analytic frequency range of a lane's schedule content.
//
// Pure model, no Vue: the union of base ± beat/2 over the points of the lane's TONAL
// voices, plus the padding + quantization rule that turns it into effective
// startHz/stopHz for the spectrogram analysis (SA-D3/SA-D4).
//
// Voice classification is the same three-way split as GnauralScheduleView.vue (its
// TONAL/WATER_ACTIVITY/BROADBAND sets — kept verbatim; that component stays on its own
// entries[] model and is deliberately NOT migrated here, see plan SA1.1):
//  - tonal voices contribute base ± beat/2 to the union; a SAM voice — base ± 2 beats (sam-voice SAM-D13): its
//    phase swing puts sidebands at base ± k·beat, and the first two hold 99 % of the power at the full 180°;
//  - broadband voices (pink_noise / noise / pcm) look the same under any crop — excluded;
//  - water voices (rain / waterdrops) are excluded because their fields are NOT
//    frequencies: beatFreqHalf carries the drop count and baseFreq the trigger
//    threshold (normalizeWaterDropCount / normalizeWaterTriggerThreshold), so a naive
//    "not noise => tonal" would drag junk numbers into the union.
//
// Mute is passed in as a predicate: GTrackVoice carries no muted/hidden fields
// (editableToSchedule drops them) — the caller owns that state.

import type { GTrackVoice } from './gtrack-model'
import { SPECTROGRAM_WINDOW_SIZES } from './spectrogram-settings'

export const TONAL_VOICE_TYPES = new Set<string>([
  'binaural',
  'iso_pulse',
  'iso_pulse_alt',
  'sam',
])
export const WATER_ACTIVITY_VOICE_TYPES = new Set<string>([
  'rain',
  'waterdrops',
])
export const BROADBAND_VOICE_TYPES = new Set<string>([
  'pink_noise',
  'noise',
  'pcm',
])

export interface FreqRange {
  minHz: number
  maxHz: number
}

/** Content range of ONE voice: union of [base − beat/2, base + beat/2] over its points (SAM: ± 2 beats).
 *  Null for non-tonal voices (broadband/water/unknown) and for voices with no points. */
export function voiceFreqRange(voice: GTrackVoice): FreqRange | null {
  if (!TONAL_VOICE_TYPES.has(voice.type)) return null
  let minHz = Infinity
  let maxHz = -Infinity
  const beatHalves = voice.type === 'sam' ? 4 : 1
  for (const p of voice.points) {
    const lo = Math.max(0, p.baseFreq - p.beatFreqHalf * beatHalves)
    const hi = p.baseFreq + p.beatFreqHalf * beatHalves
    if (lo < minHz) minHz = lo
    if (hi > maxHz) maxHz = hi
  }
  if (!Number.isFinite(minHz) || !Number.isFinite(maxHz)) return null
  return { minHz, maxHz }
}

/** Union over the lane's tonal, non-muted voices. Null when none contribute —
 *  the auto range is OFF for such a lane (SA-D3: "авто гаснет"). */
export function voicesFreqRange(
  voices: readonly GTrackVoice[],
  isMuted?: (voice: GTrackVoice) => boolean,
): FreqRange | null {
  let acc: FreqRange | null = null
  for (const v of voices) {
    if (isMuted?.(v)) continue
    const r = voiceFreqRange(v)
    if (!r) continue
    if (!acc) acc = { ...r }
    else {
      if (r.minHz < acc.minHz) acc.minHz = r.minHz
      if (r.maxHz > acc.maxHz) acc.maxHz = r.maxHz
    }
  }
  return acc
}

// SA-D4 (§7б.6, owner 2026-09-03): quantization grid is the R10 preferred-number series.
// Its job is cache-key stability (effective start/stop only move when the padded range
// crosses a step), NOT extra padding — the 1-2-5 grid was rejected for inflating the
// owner-approved ×0.5/×2 padding up to tenfold.
export const R10_MANTISSAS = [1, 1.25, 1.6, 2, 2.5, 3.15, 4, 5, 6.3, 8] as const

const R10_EPS = 1e-9

function r10Candidates(hz: number): number[] {
  const exp = Math.floor(Math.log10(hz))
  const out: number[] = []
  for (let e = exp - 1; e <= exp + 1; e++) {
    for (const m of R10_MANTISSAS) {
      // toPrecision kills float dust like 6.3 * 100 === 630.0000000000001
      out.push(Number((m * Math.pow(10, e)).toPrecision(12)))
    }
  }
  return out
}

/** Largest R10 value <= hz (0 stays 0 — a DC start bound is legal). */
export function quantizeR10Down(hz: number): number {
  if (!(hz > 0)) return 0
  let best = 0
  for (const c of r10Candidates(hz)) {
    if (c <= hz * (1 + R10_EPS) && c > best) best = c
  }
  return best
}

/** Smallest R10 value >= hz. */
export function quantizeR10Up(hz: number): number {
  if (!(hz > 0)) return 0
  let best = Infinity
  for (const c of r10Candidates(hz)) {
    if (c >= hz * (1 - R10_EPS) && c < best) best = c
  }
  return best
}

export interface AutoSpectrumRange {
  startHz: number
  stopHz: number
}

/** SA-D4: pad the content range to [min·0.5 … max·2] (BK2), then quantize the bounds
 *  outward on the R10 grid (start down, stop up). Null when the lane has no tonal
 *  content. stopHz is never 0 (0 is the "Nyquist" sentinel of the analysis config)
 *  and always > startHz. */
export function autoSpectrumRange(
  voices: readonly GTrackVoice[],
  isMuted?: (voice: GTrackVoice) => boolean,
): AutoSpectrumRange | null {
  const range = voicesFreqRange(voices, isMuted)
  if (!range) return null
  const startHz = quantizeR10Down(range.minHz * 0.5)
  let stopHz = quantizeR10Up(range.maxHz * 2)
  if (!(stopHz > 0) || !Number.isFinite(stopHz)) return null
  if (stopHz <= startHz) stopHz = quantizeR10Up(startHz * 1.01)
  return { startHz, stopHz }
}

/** SA2.1 (SA-D2 rev): the per-FIELD priority of the effective analysis bounds —
 *  a bound the owner actually entered (manual) beats the auto range; auto beats the
 *  inherited value (lane override / global settings). The manual slot is structural
 *  ({startHz?, stopHz?}) so the pure core does not depend on the lanes composable. */
export function resolveRangeFields(
  inherited: { start: number; stop: number },
  auto: AutoSpectrumRange | null,
  manual: { startHz?: number; stopHz?: number } | null,
): { start: number; stop: number } {
  return {
    start: manual?.startHz !== undefined ? manual.startHz : auto !== null ? auto.startHz : inherited.start,
    stop: manual?.stopHz !== undefined ? manual.stopHz : auto !== null ? auto.stopHz : inherited.stop,
  }
}

// ---------------------------------------------------------------------------------
// SA1.2 / SA-D6 — auto FFT window for the lowest tonal frequency.

export const AUTO_WINDOW_MIN_BINS = 2 // N: гипотеза, калибруется глазами на SA3.2
export const AUTO_WINDOW_CEILING = 8192 // §7б.7 (owner 2026-09-03): времення ось важнее; не настройка

/** SA-D6: the smallest window from SPECTROGRAM_WINDOW_SIZES that puts fMin into at
 *  least N canonical bins (fMin / (sampleRate/window) >= N), capped by the ceiling.
 *  Null when fMin is absent/non-positive — nothing to size the window for.
 *
 *  The formula DELIBERATELY ignores zeroPaddingFactor, and that is physically right:
 *  zero-padding interpolates bins, it does not resolve them — the Hann main lobe stays
 *  4·SR/window wide no matter how many zeros follow the window. Do not "fix" this by
 *  multiplying by zeroPad; the unit lock pins the numeric outcomes. */
export function pickAutoWindow(
  fMin: number | null | undefined,
  sampleRate: number,
  minBins: number = AUTO_WINDOW_MIN_BINS,
  ceiling: number = AUTO_WINDOW_CEILING,
): number | null {
  if (fMin == null || !(fMin > 0) || !(sampleRate > 0) || !(minBins > 0)) return null
  // Walk the allowed sizes up to the ceiling; the first that reaches N bins wins.
  // If none does, the largest allowed window is the closest the product can get
  // (Nizy Face: 15.3 Hz needs >=5765 samples for N=2 -> capped at 8192).
  let capped: number | null = null
  for (const w of SPECTROGRAM_WINDOW_SIZES) {
    if (w > ceiling) break
    capped = w
    if (fMin / (sampleRate / w) >= minBins) return w
  }
  return capped
}

/** SA-D7: the seed value for a freshly created spectrum sub-lane — auto only ever
 *  RAISES the window relative to the global one (a lower "minimal" window on a
 *  high-pitched schedule would silently degrade the owner's chosen resolution).
 *  Null = do not seed anything. */
export function autoWindowSeed(
  fMin: number | null | undefined,
  sampleRate: number,
  globalWindow: number,
  minBins: number = AUTO_WINDOW_MIN_BINS,
  ceiling: number = AUTO_WINDOW_CEILING,
): number | null {
  const auto = pickAutoWindow(fMin, sampleRate, minBins, ceiling)
  if (auto == null || auto <= globalWindow) return null
  return auto
}
