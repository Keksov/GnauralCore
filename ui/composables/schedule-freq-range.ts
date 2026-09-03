// spectrum-auto-range SA1.1 — analytic frequency range of a lane's schedule content.
//
// Pure model, no Vue: the union of base ± beat/2 over the points of the lane's TONAL
// voices, plus the padding + quantization rule that turns it into effective
// startHz/stopHz for the spectrogram analysis (SA-D3/SA-D4).
//
// Voice classification is the same three-way split as GnauralScheduleView.vue (its
// TONAL/WATER_ACTIVITY/BROADBAND sets — kept verbatim; that component stays on its own
// entries[] model and is deliberately NOT migrated here, see plan SA1.1):
//  - tonal voices contribute base ± beat/2 to the union;
//  - broadband voices (pink_noise / pcm) look the same under any crop — excluded;
//  - water voices (rain / waterdrops) are excluded because their fields are NOT
//    frequencies: beatFreqHalf carries the drop count and baseFreq the trigger
//    threshold (normalizeWaterDropCount / normalizeWaterTriggerThreshold), so a naive
//    "not noise => tonal" would drag junk numbers into the union.
//
// Mute is passed in as a predicate: GTrackVoice carries no muted/hidden fields
// (editableToSchedule drops them) — the caller owns that state.

import type { GTrackVoice } from './gtrack-model'

export const TONAL_VOICE_TYPES = new Set<string>([
  'binaural',
  'iso_pulse',
  'iso_pulse_alt',
])
export const WATER_ACTIVITY_VOICE_TYPES = new Set<string>([
  'rain',
  'waterdrops',
])
export const BROADBAND_VOICE_TYPES = new Set<string>([
  'pink_noise',
  'pcm',
])

export interface FreqRange {
  minHz: number
  maxHz: number
}

/** Content range of ONE voice: union of [base − beat/2, base + beat/2] over its points.
 *  Null for non-tonal voices (broadband/water/unknown) and for voices with no points. */
export function voiceFreqRange(voice: GTrackVoice): FreqRange | null {
  if (!TONAL_VOICE_TYPES.has(voice.type)) return null
  let minHz = Infinity
  let maxHz = -Infinity
  for (const p of voice.points) {
    const lo = Math.max(0, p.baseFreq - p.beatFreqHalf)
    const hi = p.baseFreq + p.beatFreqHalf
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
