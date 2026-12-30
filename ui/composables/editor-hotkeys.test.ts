import { describe, expect, test } from 'bun:test'

import { modifierText } from '../../../HostKitCore/ui/app/client-modifier'

import {
  buildHotkeyHelp,
  classifyHotkeyFocusFacts,
  classifyHotkeySurface,
  classifyHotkeyTargetFacts,
  codeKey,
  findHotkeyCommand,
  formatHotkey,
  isHotkeyAllowedOnFocus,
  isHotkeyAllowedOnSurface,
  isHotkeyAllowedOnTarget,
  letterKey,
  matchHotkey,
  namedKey,
  type HotkeyCommand,
  type HotkeyEventLike,
  type HotkeyFocus,
  type HotkeyTarget,
  type HotkeyTargetFacts,
} from './editor-hotkeys'
import { resolveTrackEditorTargetLane } from './track-editor-target-memo'

function ev(over: Partial<HotkeyEventLike> & Pick<HotkeyEventLike, 'code' | 'key'>): HotkeyEventLike {
  return { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over }
}

const NO_FACTS: HotkeyTargetFacts = {
  isElement: true,
  inSidebar: false,
  isContentEditable: false,
  inTypingControl: false,
}

/** TE4.6: focus on the main surface — what every pre-surface test meant by its bare target. */
const main = (target: HotkeyTarget): HotkeyFocus => ({ target, surface: 'main', inOverlay: false })
const inEditor = (target: HotkeyTarget): HotkeyFocus => ({ target, surface: 'track-editor', inOverlay: false })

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
    expect(findHotkeyCommand(ev({ code: 'Digit1', key: '1', ctrlKey: true }), main('other'), commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
    expect(findHotkeyCommand(ev({ code: 'Equal', key: '=', altKey: true }), main('other'), commands, { lanes: 1 })?.id)
      .toBe('zoomIn')
  })

  // AH1.5 (owner 2026-07-29): Space reaches the transport even with a button focused — after
  // clicking Mute with the mouse, Space must resume playback, not press Mute again.
  test('Space reaches the transport outside text fields, and is dead inside one', () => {
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), main('other'), commands, { lanes: 1 })?.id).toBe('playStop')
    expect(findHotkeyCommand(ev({ code: 'Space', key: ' ' }), main('typing'), commands, { lanes: 1 })).toBeNull()
  })

  test("'always' still fires inside a text field", () => {
    expect(findHotkeyCommand(ev({ code: 'KeyS', key: 's', ctrlKey: true }), main('typing'), commands, { lanes: 1 })?.id)
      .toBe('save')
  })

  test('when() gates a matched command (no focused lane -> no track command)', () => {
    const shiftU = ev({ code: 'KeyU', key: 'U', shiftKey: true })
    expect(findHotkeyCommand(shiftU, main('other'), commands, { lanes: 1 })?.id).toBe('muteTrack')
    expect(findHotkeyCommand(shiftU, main('other'), commands, { lanes: 0 })).toBeNull()
  })

  test('an unmatched event returns null and leaves nothing fired', () => {
    expect(findHotkeyCommand(ev({ code: 'KeyQ', key: 'q' }), main('other'), commands, { lanes: 1 })).toBeNull()
    expect(fired).toEqual([])
  })
})

// TE4.6 (track-editor, TE-D13): the SURFACE scope. The plan recorded it as a hole found by reading the
// code — `guard:'always'` short-circuits before the target is examined, so Ctrl+Z pressed inside the
// per-track editor still reached the project journal. These pin the fix in both directions.
describe('hotkey surfaces (TE-D13)', () => {
  test('an undeclared command fires from any surface — that is the default', () => {
    expect(isHotkeyAllowedOnSurface(undefined, 'main')).toBe(true)
    expect(isHotkeyAllowedOnSurface(undefined, 'track-editor')).toBe(true)
  })

  test('a declared command fires only from its own surface', () => {
    expect(isHotkeyAllowedOnSurface(['main'], 'main')).toBe(true)
    expect(isHotkeyAllowedOnSurface(['main'], 'track-editor')).toBe(false)
    expect(isHotkeyAllowedOnSurface(['track-editor'], 'track-editor')).toBe(true)
  })

  test('an absent or unknown marker means the main surface (the old behaviour)', () => {
    expect(classifyHotkeySurface(null)).toBe('main')
    expect(classifyHotkeySurface(undefined)).toBe('main')
    expect(classifyHotkeySurface('')).toBe('main')
    expect(classifyHotkeySurface('something-else')).toBe('main')
    expect(classifyHotkeySurface('track-editor')).toBe('track-editor')
  })

  test('focus carries every half, and typing is still typing inside the editor', () => {
    expect(classifyHotkeyFocusFacts({ ...NO_FACTS, surface: 'track-editor', inTypingControl: true }))
      .toEqual({ target: 'typing', surface: 'track-editor', inOverlay: false })
    expect(classifyHotkeyFocusFacts(NO_FACTS)).toEqual({ target: 'other', surface: 'main', inOverlay: false })
    // TE4.8-fix: a dialog or menu is typing AND an overlay — the two are told apart, not conflated.
    expect(classifyHotkeyFocusFacts({ ...NO_FACTS, inTypingControl: true, inOverlay: true }))
      .toEqual({ target: 'typing', surface: 'main', inOverlay: true })
  })

  const run = (): void => {}
  const mainCommands: readonly HotkeyCommand<null>[] = [
    // Exactly the shape of the real table: undo is scoped, Ctrl+S deliberately is not.
    { id: 'undo', keys: [letterKey('z', { ctrl: true })], guard: 'always', surfaces: ['main'], run },
    { id: 'save', keys: [letterKey('s', { ctrl: true })], guard: 'always', run },
  ]
  const editorCommands: readonly HotkeyCommand<null>[] = [
    { id: 'editorUndo', keys: [letterKey('z', { ctrl: true })], guard: 'always', surfaces: ['track-editor'], run },
  ]
  const ctrlZ = ev({ code: 'KeyZ', key: 'z', ctrlKey: true })

  test("the project's undo does NOT fire from the editor, though its guard is 'always'", () => {
    expect(findHotkeyCommand(ctrlZ, main('typing'), mainCommands, null)?.id).toBe('undo')
    expect(findHotkeyCommand(ctrlZ, inEditor('typing'), mainCommands, null)).toBeNull()
  })

  test("the editor's undo answers only inside the editor", () => {
    expect(findHotkeyCommand(ctrlZ, inEditor('other'), editorCommands, null)?.id).toBe('editorUndo')
    // The editor's listener is on `window`, so it sees main-surface keys too and must refuse them.
    expect(findHotkeyCommand(ctrlZ, main('other'), editorCommands, null)).toBeNull()
  })

  test('a command with no surface still reaches from the editor (Ctrl+S saves the file)', () => {
    expect(findHotkeyCommand(ev({ code: 'KeyS', key: 's', ctrlKey: true }), inEditor('typing'), mainCommands, null)?.id)
      .toBe('save')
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
    expect(rows.find((r) => r.id === 'redo')?.combo).toBe(modifierText('Ctrl+Shift+Z / Ctrl+Y'))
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
    expect(formatHotkey(letterKey('s', { ctrl: true }))).toBe(modifierText('Ctrl+S'))
    expect(formatHotkey(letterKey('z', { ctrl: true, shift: true }))).toBe(modifierText('Ctrl+Shift+Z'))
    expect(formatHotkey(namedKey('Home', { alt: true }))).toBe('Alt+Home')
    expect(formatHotkey(codeKey('Comma', { shift: true }))).toBe('Shift+,')
    expect(formatHotkey(namedKey('ArrowLeft', { ctrl: true, shift: true }))).toBe(modifierText('Ctrl+Shift+←'))
    expect(formatHotkey({ code: 'Digit1', ctrl: true })).toBe(modifierText('Ctrl+1'))
  })
})

// TE4.8-fix (owner 2026-07-31: «находясь в редакторе параметров панель по Esc не закрывается»): a
// panel's own Escape needs a guard that a bare target cannot express — a text field and a floating
// overlay classify the same, yet Escape must close the panel in one case and the overlay in the other.
describe("guard 'panel' (TE4.8-fix)", () => {
  const field: HotkeyFocus = { target: 'typing', surface: 'track-editor', inOverlay: false }
  const overlay: HotkeyFocus = { target: 'typing', surface: 'track-editor', inOverlay: true }
  const plain: HotkeyFocus = { target: 'other', surface: 'track-editor', inOverlay: false }

  test("alive in the panel's own fields", () => {
    expect(isHotkeyAllowedOnFocus('panel', field)).toBe(true)
    expect(isHotkeyAllowedOnFocus('panel', plain)).toBe(true)
  })

  test('dead under a dialog or menu opened on top of it', () => {
    expect(isHotkeyAllowedOnFocus('panel', overlay)).toBe(false)
  })

  test("'editor' is still dead in a field, and 'always' still fires under an overlay", () => {
    expect(isHotkeyAllowedOnFocus('editor', field)).toBe(false)
    expect(isHotkeyAllowedOnFocus('always', overlay)).toBe(true)
  })

  test('the panel Escape reaches its command from a focused field', () => {
    const esc = ev({ code: 'Escape', key: 'Escape' })
    const commands: readonly HotkeyCommand<null>[] = [
      { id: 'closePanel', keys: [namedKey('Escape')], guard: 'panel', surfaces: ['track-editor'], run: () => {} },
    ]
    expect(findHotkeyCommand(esc, field, commands, null)?.id).toBe('closePanel')
    expect(findHotkeyCommand(esc, overlay, commands, null)).toBeNull()
    expect(findHotkeyCommand(esc, { target: 'other', surface: 'main', inOverlay: false }, commands, null)).toBeNull()
  })
})

// TE4.8-fix: the editor panel comes back on its own track after a restart. Lane ids are rebuilt each
// session, so the memo holds voice ids + the file — and must refuse to answer for another file.
describe('resolveTrackEditorTargetLane (TE4.8-fix)', () => {
  const lanes = [
    { id: 11, voiceIds: [0, 1] },
    { id: 12, voiceIds: [2] },
  ]

  test('finds the lane that holds the remembered voices, whatever its id is now', () => {
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [0, 1] }, 'a.gnaural', lanes)).toBe(11)
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [2] }, 'a.gnaural', lanes)).toBe(12)
  })

  test('falls back to a partial match when the voices were regrouped between runs', () => {
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [1, 7] }, 'a.gnaural', lanes)).toBe(11)
  })

  test('refuses another file, an empty memo and voices that are gone', () => {
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [0] }, 'b.gnaural', lanes)).toBeNull()
    expect(resolveTrackEditorTargetLane(null, 'a.gnaural', lanes)).toBeNull()
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [0] }, null, lanes)).toBeNull()
    expect(resolveTrackEditorTargetLane({ filePath: 'a.gnaural', voiceIds: [9] }, 'a.gnaural', lanes)).toBeNull()
  })
})
