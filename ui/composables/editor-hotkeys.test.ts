import { describe, expect, test } from 'bun:test'

import {
  buildHotkeyHelp,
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

  test('the player sidebar, contenteditable and a text control count as typing', () => {
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, inSidebar: true })).toBe('typing')
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, isContentEditable: true })).toBe('typing')
    expect(classifyHotkeyTargetFacts({ ...NO_FACTS, inTypingControl: true })).toBe('typing')
  })

  test('the canvas is not typing', () => {
    expect(classifyHotkeyTargetFacts(NO_FACTS)).toBe('other')
  })
})

describe('isHotkeyAllowedOnTarget (AH-D9)', () => {
  test("'always' survives a text field (Ctrl+S, Ctrl+Z)", () => {
    expect(isHotkeyAllowedOnTarget('always', 'typing')).toBe(true)
  })

  test("'editor' is dead only in a text field", () => {
    expect(isHotkeyAllowedOnTarget('editor', 'typing')).toBe(false)
    expect(isHotkeyAllowedOnTarget('editor', 'other')).toBe(true)
  })
})

describe('findHotkeyCommand', () => {
  const fired: string[] = []
  const run = (aContext: { lanes: number }, _e: KeyboardEvent): void => void aContext
  const commands: readonly HotkeyCommand<{ lanes: number }>[] = [
    { id: 'save', keys: [letterKey('s', { ctrl: true })], guard: 'always', run },
    { id: 'playStop', keys: [namedKey('Space')], run },
    { id: 'muteTrack', keys: [letterKey('u', { shift: true })], when: (c) => c.lanes > 0, run },
    { id: 'zoomIn', keys: [{ code: 'Digit1', ctrl: true }, { code: 'Equal', alt: true }], run },
  ]

  test('finds by any of a command’s key alternatives (AH-D11 browser-reserved duplicates)', () => {
    expect(findHotkeyCommand(ev({ code: 'Digit1', key: '1', ctrlKey: true }), 'other', commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
    expect(findHotkeyCommand(ev({ code: 'Equal', key: '=', altKey: true }), 'other', commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
  })

  // AH1.5 (owner 2026-07-29): Space reaches the transport even with a button focused — after
  // clicking Mute with the mouse, Space must resume playback, not press Mute again.
  test('Space reaches the transport outside text fields, and is dead inside one', () => {
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), 'other', commands, { lanes: 1 })?.id).toBe('playStop')
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), 'typing', commands, { lanes: 1 })).toBeNull()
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

// AH7.1 (AH-D12): the help panel is DERIVED from the command table, so a binding can never exist in
// the editor while being missing from the list.
describe('buildHotkeyHelp', () => {
  const run = (): void => {}
  const t = (key: string): string => `<${key}>`
  const commands: readonly HotkeyCommand<null>[] = [
    { id: 'closeA', keys: [namedKey('Escape')], titleKey: 'k.close', group: 'panels', run },
    { id: 'closeB', keys: [namedKey('Escape')], run }, // undocumented duplicate — must not appear
    { id: 'redo', keys: [letterKey('z', { ctrl: true, shift: true }), letterKey('y', { ctrl: true })], titleKey: 'k.redo', group: 'edit', run },
    { id: 'play', keys: [{ code: 'Space', key: ' ' }], titleKey: 'k.play', group: 'transport', run },
  ]

  test('sections follow HOTKEY_GROUPS order, and empty ones are dropped', () => {
    expect(buildHotkeyHelp(commands, t).map((s) => s.group)).toEqual(['transport', 'edit', 'panels'])
  })

  test('a command without a titleKey stays out of the list', () => {
    const ids = buildHotkeyHelp(commands, t).flatMap((s) => s.rows.map((r) => r.id))
    expect(ids).toEqual(['play', 'redo', 'closeA'])
  })

  test('every combination of one command lands in a single row', () => {
    const rows = buildHotkeyHelp(commands, t).flatMap((s) => s.rows)
    expect(rows.find((r) => r.id === 'redo')?.combo).toBe('Ctrl+Shift+Z / Ctrl+Y')
    expect(rows.find((r) => r.id === 'play')?.combo).toBe('Space')
  })

  test('titles and section names go through the caller’s translator', () => {
    const help = buildHotkeyHelp(commands, t)
    expect(help[0]?.title).toBe('<audio.hotkeyGroup_transport>')
    expect(help[0]?.rows[0]?.title).toBe('<k.play>')
  })

  test('rows carry the "works in a text field too" flag straight off the guard', () => {
    const withGuard: readonly HotkeyCommand<null>[] = [
      { id: 'save', keys: [letterKey('s', { ctrl: true })], guard: 'always', titleKey: 'k.save', group: 'edit', run },
      { id: 'del', keys: [namedKey('Delete')], titleKey: 'k.del', group: 'edit', run },
    ]
    const rows = buildHotkeyHelp(withGuard, t)[0]?.rows ?? []
    expect(rows.map((r) => r.alwaysActive)).toEqual([true, false])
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
