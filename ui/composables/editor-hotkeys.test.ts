import { describe, expect, test } from 'bun:test'

import {
  classifyHotkeyTargetFacts,
  codeKey,
  findHotkeyCommand,
  formatHotkey,
  isHotkeyAllowedOnTarget,
  letterKey,
  matchHotkey,
  namedKey,
  type HotkeyCommand,
  type HotkeyEventLike,
  type HotkeyTargetFacts,
} from './editor-hotkeys'

function ev(over: Partial<HotkeyEventLike> & Pick<HotkeyEventLike, 'code' | 'key'>): HotkeyEventLike {
  return { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over }
}

const NO_FACTS: HotkeyTargetFacts = {
  isElement: true,
  inSidebar: false,
  isContentEditable: false,
  inTypingControl: false,
  inButton: false,
}

describe('matchHotkey', () => {
  test('letter matches by physical code in a non-latin layout (AH-D8)', () => {
    // Russian layout: the J key reports event.key='о'. A letter-only match would go dead (UG2.2b).
    expect(matchHotkey(ev({ code: 'KeyJ', key: 'о' }), letterKey('j'))).toBe(true)
    expect(matchHotkey(ev({ code: 'KeyJ', key: 'j' }), letterKey('j'))).toBe(true)
  })

  test('letter also matches by logical key when the layout moved it (AZERTY M)', () => {
    expect(matchHotkey(ev({ code: 'Semicolon', key: 'm' }), letterKey('m'))).toBe(true)
  })

  test('letter case is irrelevant (Shift+S reports key="S")', () => {
    expect(matchHotkey(ev({ code: 'KeyS', key: 'S', shiftKey: true }), letterKey('s', { shift: true }))).toBe(true)
  })

  test('modifiers are exact — an absent flag means "must not be held"', () => {
    expect(matchHotkey(ev({ code: 'KeyJ', key: 'j', ctrlKey: true }), letterKey('j'))).toBe(false)
    expect(matchHotkey(ev({ code: 'KeyJ', key: 'j', shiftKey: true }), letterKey('j'))).toBe(false)
    expect(matchHotkey(ev({ code: 'KeyJ', key: 'j', altKey: true }), letterKey('j'))).toBe(false)
  })

  test('Meta counts as Ctrl (macOS parity)', () => {
    expect(matchHotkey(ev({ code: 'KeyS', key: 's', metaKey: true }), letterKey('s', { ctrl: true }))).toBe(true)
  })

  test('punctuation matches physically only — Shift changes event.key (AH-D8)', () => {
    // Shift+, reports key='<' on a US layout and 'Б' on a russian one; only the code is stable.
    const longJumpLeft = codeKey('Comma', { shift: true })
    expect(matchHotkey(ev({ code: 'Comma', key: '<', shiftKey: true }), longJumpLeft)).toBe(true)
    expect(matchHotkey(ev({ code: 'Comma', key: 'Б', shiftKey: true }), longJumpLeft)).toBe(true)
    expect(matchHotkey(ev({ code: 'Period', key: '>', shiftKey: true }), longJumpLeft)).toBe(false)
  })

  test('named keys match', () => {
    expect(matchHotkey(ev({ code: 'Home', key: 'Home' }), namedKey('Home'))).toBe(true)
    expect(matchHotkey(ev({ code: 'Home', key: 'Home', altKey: true }), namedKey('Home', { alt: true }))).toBe(true)
    expect(matchHotkey(ev({ code: 'Home', key: 'Home', altKey: true }), namedKey('Home'))).toBe(false)
  })

  test('Ctrl+Shift+Left is distinct from Shift+Left (contract vs extend, AH-D13)', () => {
    const extend = namedKey('ArrowLeft', { shift: true })
    const contract = namedKey('ArrowLeft', { ctrl: true, shift: true })
    expect(matchHotkey(ev({ code: 'ArrowLeft', key: 'ArrowLeft', shiftKey: true }), extend)).toBe(true)
    expect(matchHotkey(ev({ code: 'ArrowLeft', key: 'ArrowLeft', shiftKey: true }), contract)).toBe(false)
    const both = ev({ code: 'ArrowLeft', key: 'ArrowLeft', shiftKey: true, ctrlKey: true })
    expect(matchHotkey(both, extend)).toBe(false)
    expect(matchHotkey(both, contract)).toBe(true)
  })
})

describe('classifyHotkeyTargetFacts', () => {
  test('a non-element target blocks nothing', () => {
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, isElement: false, inTypingControl: true })).toBe('other')
  })

  test('typing wins over button (a button inside a dialog still counts as typing context)', () => {
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, inTypingControl: true, inButton: true })).toBe('typing')
  })

  test('the player sidebar and contenteditable count as typing', () => {
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, inSidebar: true })).toBe('typing')
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, isContentEditable: true })).toBe('typing')
  })

  test('a plain button is its own class, not typing', () => {
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, inButton: true })).toBe('button')
  })

  test('the canvas is neither', () => {
    expect(classifyHotkeyTargetFacts(NO_FACTS)).toBe('other')
  })
})

describe('isHotkeyAllowedOnTarget (AH-D9)', () => {
  test("'always' survives a text field (Ctrl+S, Ctrl+Z)", () => {
    expect(isHotkeyAllowedOnTarget('always', 'typing')).toBe(true)
  })

  test("'editor' is dead in a text field but ALIVE on a focused button", () => {
    // The bug this fixes: the old guard treated a focused lane gear like a text field, so every
    // hotkey died after a single click on it.
    expect(isHotkeyAllowedOnTarget('editor', 'typing')).toBe(false)
    expect(isHotkeyAllowedOnTarget('editor', 'button')).toBe(true)
    expect(isHotkeyAllowedOnTarget('editor', 'other')).toBe(true)
  })

  test("'editor-strict' also yields to a focused button (Space activates it)", () => {
    expect(isHotkeyAllowedOnTarget('editor-strict', 'button')).toBe(false)
    expect(isHotkeyAllowedOnTarget('editor-strict', 'other')).toBe(true)
  })
})

describe('findHotkeyCommand', () => {
  const fired: string[] = []
  const run = (aContext: { lanes: number }, _e: KeyboardEvent): void => void aContext
  const commands: readonly HotkeyCommand<{ lanes: number }>[] = [
    { id: 'save', keys: [letterKey('s', { ctrl: true })], guard: 'always', run },
    { id: 'playStop', keys: [namedKey('Space')], guard: 'editor-strict', run },
    { id: 'muteTrack', keys: [letterKey('u', { shift: true })], when: (c) => c.lanes > 0, run },
    { id: 'zoomIn', keys: [{ code: 'Digit1', ctrl: true }, { code: 'Equal', alt: true }], run },
  ]

  test('finds by any of a command’s key alternatives (AH-D11 browser-reserved duplicates)', () => {
    expect(findHotkeyCommand(ev({ code: 'Digit1', key: '1', ctrlKey: true }), 'other', commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
    expect(findHotkeyCommand(ev({ code: 'Equal', key: '=', altKey: true }), 'other', commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
  })

  test('the guard filters before the keys — Space on a button falls through to nothing', () => {
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), 'button', commands, { lanes: 1 })).toBeNull()
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), 'other', commands, { lanes: 1 })?.id).toBe('playStop')
  })

  test("'always' still fires inside a text field", () => {
    expect(findHotkeyCommand(ev({ code: 'KeyS', key: 's', ctrlKey: true }), 'typing', commands, { lanes: 1 })?.id)
      .toBe('save')
  })

  test('when() gates a matched command (no focused lane -> no track command)', () => {
    const shiftU = ev({ code: 'KeyU', key: 'U', shiftKey: true })
    expect(findHotkeyCommand(shiftU, 'other', commands, { lanes: 1 })?.id).toBe('muteTrack')
    expect(findHotkeyCommand(shiftU, 'other', commands, { lanes: 0 })).toBeNull()
  })

  test('an unmatched event returns null and leaves nothing fired', () => {
    expect(findHotkeyCommand(ev({ code: 'KeyQ', key: 'q' }), 'other', commands, { lanes: 1 })).toBeNull()
    expect(fired).toEqual([])
  })
})

describe('formatHotkey (AH-D12 help panel labels)', () => {
  test('letters, named keys, punctuation and arrows', () => {
    expect(formatHotkey(letterKey('s', { ctrl: true }))).toBe('Ctrl+S')
    expect(formatHotkey(letterKey('z', { ctrl: true, shift: true }))).toBe('Ctrl+Shift+Z')
    expect(formatHotkey(namedKey('Home', { alt: true }))).toBe('Alt+Home')
    expect(formatHotkey(codeKey('Comma', { shift: true }))).toBe('Shift+,')
    expect(formatHotkey(namedKey('ArrowLeft', { ctrl: true, shift: true }))).toBe('Ctrl+Shift+←')
    expect(formatHotkey({ code: 'Digit1', ctrl: true })).toBe('Ctrl+1')
  })
})
