// AH1.1 (audacity-hotkeys, AH-D7/AH-D8/AH-D9): the pure, Vue-free half of the track-editor hotkey
// system — the key-matching rules, the focus-target classification, and the generic command-table
// lookup. The command TABLE itself (with its run/when closures) lives in TracksPanel.vue, because
// every command is a call into that component's state; only the shape and the lookup live here so
// they can be unit-tested and reused by the Ctrl+/ help panel (AH-D12).

/**
 * One key combination. Modifiers are exact-match: an absent flag means the modifier must NOT be
 * held (so `J` does not fire on `Ctrl+J`). `ctrl` covers Meta as well, for macOS parity.
 *
 * AH-D8: `code` is the PHYSICAL key ('KeyJ', 'Comma', 'Home') and is layout-independent — with the
 * russian layout `event.key` for the J key is 'о', so a letter-only match goes dead (this bit us
 * once already, UG2.2b). `key` is the LOGICAL key and keeps the semantic position on layouts that
 * move a letter to another physical key (AZERTY moves M). Give a letter hotkey BOTH and it matches
 * either way; give punctuation only `code`, because `event.key` under Shift becomes '<' / '>'.
 */
export interface HotkeySpec {
  readonly code?: string
  readonly key?: string
  readonly ctrl?: boolean
  readonly shift?: boolean
  readonly alt?: boolean
}

/**
 * AH-D9: how much focus context suppresses a command.
 *  - 'always'       — fires even inside a text field (Ctrl+S, Ctrl+Z, Ctrl+Y, Escape). These carry a
 *                     modifier or are unambiguous, and intercepting them also suppresses the
 *                     browser's own Save-page / undo behaviour.
 *  - 'editor'       — dead inside a text field, alive when focus merely sits on a button. This is
 *                     the default for the editor commands (letters, arrows, Home/End). The old
 *                     shouldIgnoreHotkey lumped buttons in with text fields, so clicking a lane gear
 *                     silently killed every hotkey until focus moved — that was the bug.
 *  - 'editor-strict'— additionally dead while a button has focus, for keys the browser uses to
 *                     ACTIVATE that button (Space, Enter). Hijacking those would break the button.
 */
export type HotkeyGuard = 'always' | 'editor' | 'editor-strict'

/** What kind of thing the event landed on — decides which guards let a command through. */
export type HotkeyTarget = 'typing' | 'button' | 'other'

export interface HotkeyCommand<TContext> {
  readonly id: string
  readonly keys: readonly HotkeySpec[]
  readonly guard?: HotkeyGuard
  /** Extra runtime condition (e.g. "a lane is focused", "playback is a local wav"). */
  readonly when?: (aContext: TContext) => boolean
  readonly run: (aContext: TContext, aEvent: KeyboardEvent) => void
}

/** The subset of KeyboardEvent the matcher reads — keeps the tests free of DOM stubs. */
export interface HotkeyEventLike {
  readonly code: string
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
}

export function matchHotkey(aEvent: HotkeyEventLike, aSpec: HotkeySpec): boolean {
  const ctrl = aEvent.ctrlKey || aEvent.metaKey
  if (ctrl !== (aSpec.ctrl ?? false)) return false
  if (aEvent.shiftKey !== (aSpec.shift ?? false)) return false
  if (aEvent.altKey !== (aSpec.alt ?? false)) return false
  // Either identification is enough: physical for a remapped layout, logical for a moved letter.
  if (aSpec.code !== undefined && aEvent.code === aSpec.code) return true
  if (aSpec.key !== undefined && aEvent.key.toLowerCase() === aSpec.key.toLowerCase()) return true
  return false
}

const TYPING_SELECTOR = 'input, textarea, select, .cm-editor, .q-dialog, .q-menu'
const BUTTON_SELECTOR = 'button, [role="button"]'
/** The player sidebar owns its own controls; hotkeys never reach into it (pre-existing rule). */
const SIDEBAR_SELECTOR = '.audio-page__sidebar'

/**
 * What the DOM says about the event target. Split out so the PRIORITY ORDER below is unit-testable
 * — the repo's tests run on bare `bun test` with no DOM, so nothing here may touch HTMLElement.
 */
export interface HotkeyTargetFacts {
  readonly isElement: boolean
  readonly inSidebar: boolean
  readonly isContentEditable: boolean
  readonly inTypingControl: boolean
  readonly inButton: boolean
}

/** AH-D9: typing beats button beats nothing. A non-element target (window) blocks nothing. */
export function classifyHotkeyTargetFacts(aFacts: HotkeyTargetFacts): HotkeyTarget {
  if (!aFacts.isElement) return 'other'
  if (aFacts.inSidebar || aFacts.isContentEditable || aFacts.inTypingControl) return 'typing'
  if (aFacts.inButton) return 'button'
  return 'other'
}

/** DOM half of AH-D9: read the facts off the target, then classify. */
export function classifyHotkeyTarget(aTarget: EventTarget | null): HotkeyTarget {
  if (!(aTarget instanceof HTMLElement)) return classifyHotkeyTargetFacts(NON_ELEMENT_FACTS)
  return classifyHotkeyTargetFacts({
    isElement: true,
    inSidebar: aTarget.closest(SIDEBAR_SELECTOR) !== null,
    isContentEditable: aTarget.isContentEditable,
    inTypingControl: aTarget.closest(TYPING_SELECTOR) !== null,
    inButton: aTarget.closest(BUTTON_SELECTOR) !== null,
  })
}

const NON_ELEMENT_FACTS: HotkeyTargetFacts = {
  isElement: false,
  inSidebar: false,
  isContentEditable: false,
  inTypingControl: false,
  inButton: false,
}

export function isHotkeyAllowedOnTarget(aGuard: HotkeyGuard, aTarget: HotkeyTarget): boolean {
  if (aGuard === 'always') return true
  if (aTarget === 'typing') return false
  if (aGuard === 'editor-strict' && aTarget === 'button') return false
  return true
}

/**
 * First command whose keys match, whose guard survives the focus target, and whose `when` holds.
 * Order in the table is the priority order — put the more specific combination first when two
 * commands could both match (they cannot, given exact modifier matching, but the table is edited
 * by hand and this keeps the rule predictable).
 */
export function findHotkeyCommand<TContext>(
  aEvent: HotkeyEventLike,
  aTarget: HotkeyTarget,
  aCommands: readonly HotkeyCommand<TContext>[],
  aContext: TContext,
): HotkeyCommand<TContext> | null {
  for (const command of aCommands) {
    if (!isHotkeyAllowedOnTarget(command.guard ?? 'editor', aTarget)) continue
    if (!command.keys.some((spec) => matchHotkey(aEvent, spec))) continue
    if (command.when !== undefined && !command.when(aContext)) continue
    return command
  }
  return null
}

/** Letter hotkey: matched physically AND logically (AH-D8). `aLetter` is a single a-z character. */
export function letterKey(aLetter: string, aModifiers: Omit<HotkeySpec, 'code' | 'key'> = {}): HotkeySpec {
  return { code: `Key${aLetter.toUpperCase()}`, key: aLetter.toLowerCase(), ...aModifiers }
}

/** Named key (Home, End, ArrowLeft, Space…): `event.code` and `event.key` agree across layouts. */
export function namedKey(aName: string, aModifiers: Omit<HotkeySpec, 'code' | 'key'> = {}): HotkeySpec {
  return { code: aName, key: aName, ...aModifiers }
}

/** Punctuation: physical only — `event.key` changes with Shift and with the layout (AH-D8). */
export function codeKey(aCode: string, aModifiers: Omit<HotkeySpec, 'code' | 'key'> = {}): HotkeySpec {
  return { code: aCode, ...aModifiers }
}

/** Human-readable label for the Ctrl+/ help panel (AH-D12) and for tooltips. */
export function formatHotkey(aSpec: HotkeySpec): string {
  const parts: string[] = []
  if (aSpec.ctrl === true) parts.push('Ctrl')
  if (aSpec.shift === true) parts.push('Shift')
  if (aSpec.alt === true) parts.push('Alt')
  parts.push(hotkeyKeyLabel(aSpec))
  return parts.join('+')
}

const CODE_LABELS: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  Digit0: '0',
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
}

function hotkeyKeyLabel(aSpec: HotkeySpec): string {
  const code = aSpec.code
  if (code !== undefined) {
    const label = CODE_LABELS[code]
    if (label !== undefined) return label
    if (code.startsWith('Key')) return code.slice(3)
    return code
  }
  const key = aSpec.key
  if (key === undefined) return '?'
  return key.length === 1 ? key.toUpperCase() : key
}
