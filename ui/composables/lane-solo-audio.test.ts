import { describe, expect, test } from 'bun:test'

import { SOLO_PARTS, soloActive, soloPartSlot, soloParts, toggleSoloPart } from './lane-solo-audio'
import type { GTrackSoloMode } from './use-gtrack-lanes'

const MODES: readonly GTrackSoloMode[] = ['off', 'wave', 'spectrum', 'both', 'overlay']

describe('soloParts (LS-D5: persisted mode -> the three switches)', () => {
  test('«Оба» of the pre-VS3.1 4-way toggle is just wave+spectrum', () => {
    expect(soloParts('both')).toEqual({ wave: true, spectrum: true, overlay: false })
  })

  test('each single mode lights exactly its own switch', () => {
    expect(soloParts('off')).toEqual({ wave: false, spectrum: false, overlay: false })
    expect(soloParts('wave')).toEqual({ wave: true, spectrum: false, overlay: false })
    expect(soloParts('spectrum')).toEqual({ wave: false, spectrum: true, overlay: false })
    // The combined graph is its OWN switch — it is not "wave and spectrum both on".
    expect(soloParts('overlay')).toEqual({ wave: false, spectrum: false, overlay: true })
  })
})

describe('toggleSoloPart (LS-D5)', () => {
  test('wave and spectrum are independent and combine into «both»', () => {
    expect(toggleSoloPart('off', 'wave', true)).toBe('wave')
    expect(toggleSoloPart('wave', 'spectrum', true)).toBe('both')
    expect(toggleSoloPart('both', 'wave', false)).toBe('spectrum')
    expect(toggleSoloPart('spectrum', 'spectrum', false)).toBe('off')
  })

  // VS4.6 semantics, preserved verbatim from the dialog's setLaneSoloParts/setLaneSoloOverlay.
  test('«Волна+Спектр» replaces the separate graphs', () => {
    expect(toggleSoloPart('both', 'overlay', true)).toBe('overlay')
    expect(toggleSoloPart('off', 'overlay', true)).toBe('overlay')
    expect(toggleSoloPart('overlay', 'overlay', false)).toBe('off')
  })

  test('switching a separate graph on while in overlay drops the overlay', () => {
    expect(toggleSoloPart('overlay', 'wave', true)).toBe('wave')
    expect(toggleSoloPart('overlay', 'spectrum', true)).toBe('spectrum')
  })

  // The no-op guard: both separate switches read OFF in overlay mode, so a stray "switch it off"
  // must not compute 'off' and wipe the combined graph.
  test('switching a separate part OFF while in overlay leaves the overlay alone', () => {
    expect(toggleSoloPart('overlay', 'wave', false)).toBe('overlay')
    expect(toggleSoloPart('overlay', 'spectrum', false)).toBe('overlay')
  })

  test('switching the overlay OFF while it is already off leaves the separate graphs alone', () => {
    expect(toggleSoloPart('both', 'overlay', false)).toBe('both')
  })

  test('every mode survives a round-trip through its own switches', () => {
    for (const mode of MODES) {
      const parts = soloParts(mode)
      for (const part of SOLO_PARTS) {
        // Re-asserting the current value of a switch must not change the mode.
        expect(toggleSoloPart(mode, part, parts[part])).toBe(mode)
      }
    }
  })
})

// LS5.3: a chip that reads off because its graph is HIDDEN must light back up on a click, so the
// click has to un-hide the right slot — and the overlay's slot is the spectrum one, not its own.
describe('soloPartSlot', () => {
  test('the overlay is hidden and un-hidden through the SPECTRUM slot (VS4.6)', () => {
    expect(soloPartSlot('wave')).toBe('wave')
    expect(soloPartSlot('spectrum')).toBe('spectrum')
    expect(soloPartSlot('overlay')).toBe('spectrum')
  })
})

describe('soloActive', () => {
  test('only «off» hides the placement row', () => {
    for (const mode of MODES) expect(soloActive(mode)).toBe(mode !== 'off')
  })
})
