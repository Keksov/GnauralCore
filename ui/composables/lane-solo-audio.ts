// lane-solo-eye (LS-D5): the mapping between the PERSISTED soloMode and the three switches the user
// actually sees («Волна», «Спектр», «Волна+Спектр»). It lived inline in TracksPanel as five
// computeds/handlers while the form was a dialog tab; the form is a dropdown component now, so the
// mapping is a pure module — and the rule that «Волна+Спектр» (overlay: ONE combined graph) is
// mutually exclusive with the two separate graphs became a test lock instead of a comment.
import type { GTrackSoloMode } from './use-gtrack-lanes'

/** One switch of the sub-form. 'overlay' is the combined wave-over-spectrum graph (VS4.6). */
export type SoloPart = 'wave' | 'spectrum' | 'overlay'

/** Canonical order of the switches in the sub-form. */
export const SOLO_PARTS: readonly SoloPart[] = ['wave', 'spectrum', 'overlay']

export type SoloParts = Readonly<Record<SoloPart, boolean>>

/** Which switches are ON for a persisted mode. 'both' = the two SEPARATE graphs (VS3.1, R5). */
export function soloParts(mode: GTrackSoloMode): SoloParts {
  return {
    wave: mode === 'wave' || mode === 'both',
    spectrum: mode === 'spectrum' || mode === 'both',
    overlay: mode === 'overlay',
  }
}

/** Flip ONE switch; returns the mode to persist. */
export function toggleSoloPart(mode: GTrackSoloMode, part: SoloPart, on: boolean): GTrackSoloMode {
  const parts = soloParts(mode)
  // Re-asserting the value a switch already has is a no-op. Without this guard "switch Волна off"
  // while the OVERLAY is on — both separate switches read off there — would compute 'off' and wipe
  // the overlay, and "switch Волна+Спектр off" while it is already off would wipe the separate pair.
  if (parts[part] === on) return mode
  // VS4.6: the overlay is a single combined graph, so it replaces the separate pair — and switching
  // either of them on drops it back to separate graphs.
  if (part === 'overlay') return on ? 'overlay' : 'off'
  const wave = part === 'wave' ? on : parts.wave
  const spectrum = part === 'spectrum' ? on : parts.spectrum
  return wave && spectrum ? 'both' : wave ? 'wave' : spectrum ? 'spectrum' : 'off'
}

/** The sub-lane slot a part is drawn in. The overlay shares the SPECTRUM slot (VS4.6), so its
    hide flag, height and gear are the spectrum's — including which flag un-hides it. */
export function soloPartSlot(part: SoloPart): 'wave' | 'spectrum' {
  return part === 'wave' ? 'wave' : 'spectrum'
}

/** Any solo graph at all — «Размещение» is meaningless without one, so the row is hidden then. */
export function soloActive(mode: GTrackSoloMode): boolean {
  return mode !== 'off'
}
