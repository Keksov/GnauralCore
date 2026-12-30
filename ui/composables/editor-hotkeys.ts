// AH1.1 (audacity-hotkeys, AH-D7/AH-D8/AH-D9): the pure, Vue-free half of the track-editor hotkey
// system — the key-matching rules, the focus-target classification, and the generic command-table
// lookup. The command TABLE itself (with its run/when closures) lives in TracksPanel.vue, because
// every command is a call into that component's state; only the shape and the lookup live here so
// they can be unit-tested and reused by the Ctrl+/ help panel (AH-D12).

import { holdsModifier, modifierText } from '../../../HostKitCore/ui/app/client-modifier'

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
 *  - 'always' — fires even inside a text field (Ctrl+S, Ctrl+Z, Ctrl+Y, Escape). These carry a
 *               modifier or are unambiguous, and intercepting them also suppresses the browser's own
 *               Save-page / undo behaviour.
 *  - 'editor' — dead inside a text field, alive everywhere else, INCLUDING while focus merely sits
 *               on a button. Default for every editor command.
 *
 *  - 'panel'  — TE4.8-fix: alive in its own panel's FIELDS as well, but dead under a dialog or a menu
 *               opened on top of it. For a panel's own Escape: the owner pressed Escape with the
 *               cursor in a parameter field and nothing happened, because a text control and a
 *               floating overlay are the same 'typing' to the classifier — yet Escape must close the
 *               panel in the first case and the overlay in the second.
 *
 * AH1.5 (owner 2026-07-29): there is deliberately no "yield to a focused button" class. It existed
 * for Space, on the theory that Space is how the browser presses a button — but in a mouse driven
 * editor that reads as a bug: click Mute, press Space to resume playback, and the browser re-presses
 * Mute instead. Click the gear, close the dialog, press Space, and the dialog reopens. Space belongs
 * to the transport; Enter still activates a focused button, since nothing binds it.
 */
export type HotkeyGuard = 'always' | 'editor' | 'panel'

/** What kind of thing the event landed on — decides which guards let a command through. */
export type HotkeyTarget = 'typing' | 'other'

/**
 * TE4.6 (track-editor, TE-D13): WHICH SURFACE the event came from. A guard answers "is the user
 * typing?"; a surface answers "whose command is this?" — and no guard level can answer the second
 * question. That is exactly why `guard:'always'` was not enough: Ctrl+Z pressed inside the per-track
 * editor still reached the project journal, because 'always' short-circuits before the target is even
 * looked at (isHotkeyAllowedOnTarget). Surfaces are that missing third level, and they are a scope
 * rather than a stricter guard: a command declares where it belongs, not how loudly it shouts.
 */
export type HotkeySurface = 'main' | 'track-editor'

/** Everything the dispatcher knows about where the key was pressed. */
export interface HotkeyFocus {
  readonly target: HotkeyTarget
  readonly surface: HotkeySurface
  /** TE4.8-fix: a floating layer (q-dialog / q-menu) owns the keyboard right now. */
  readonly inOverlay: boolean
}

/**
 * AH7.1 (AH-D12): the groups the help panel prints, in print order. A command without a group (or
 * without a titleKey) is not documented — that is how the two extra Escape commands stay out of the
 * list, where three identical "Escape" rows would be noise.
 */
export const HOTKEY_GROUPS = ['transport', 'navigation', 'selection', 'view', 'tracks', 'edit', 'panels'] as const
export type HotkeyGroup = (typeof HOTKEY_GROUPS)[number]

export interface HotkeyCommand<TContext> {
  readonly id: string
  readonly keys: readonly HotkeySpec[]
  readonly guard?: HotkeyGuard
  /**
   * TE4.6: the surfaces this command may fire from. ABSENT MEANS ANY — most commands genuinely are
   * global (Ctrl+S saves the file, Ctrl+/ answers, the transport plays) and scoping them all would be a
   * lie maintained by hand. Only commands that a surface OWNS list one: undo/redo and the overlay
   * Escapes belong to the main surface, so that the track editor's own undo/redo/Escape can exist.
   */
  readonly surfaces?: readonly HotkeySurface[]
  /** i18n key of the short description printed by the help panel. Absent = undocumented. */
  readonly titleKey?: string
  /** Which help-panel section the command belongs to. Absent = undocumented. */
  readonly group?: HotkeyGroup
  /** Extra runtime condition (e.g. "a lane is focused", "playback is a local wav"). */
  readonly when?: (aContext: TContext) => boolean
  readonly run: (aContext: TContext, aEvent: KeyboardEvent) => void
}

export interface HotkeyHelpRow {
  readonly id: string
  /** All the command's combinations, joined — e.g. "Ctrl+Shift+Z / Ctrl+Y". */
  readonly combo: string
  readonly title: string
  /** guard 'always' — still fires inside a text field. Marked in the panel, rather than described in
   *  prose that would drift the moment a command's guard changes. */
  readonly alwaysActive: boolean
}

export interface HotkeyHelpGroup {
  readonly group: HotkeyGroup
  readonly title: string
  readonly rows: readonly HotkeyHelpRow[]
}

/**
 * AH7.1 (AH-D12): the help panel's contents, derived from the command table itself — a hand-kept
 * second list would drift from the bindings the moment a phase lands. `aTranslate` is the caller's
 * i18n `t`, so the panel follows the locale.
 */
export function buildHotkeyHelp<TContext>(
  aCommands: readonly HotkeyCommand<TContext>[],
  aTranslate: (aKey: string) => string,
): HotkeyHelpGroup[] {
  return HOTKEY_GROUPS.map((group) => ({
    group,
    title: aTranslate(`audio.hotkeyGroup_${group}`),
    rows: aCommands
      .filter((command) => command.group === group && command.titleKey !== undefined)
      .map((command) => ({
        id: command.id,
        combo: command.keys.map(formatHotkey).join(' / '),
        title: aTranslate(command.titleKey as string),
        alwaysActive: command.guard === 'always',
      })),
  })).filter((section) => section.rows.length > 0)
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
  const ctrl = holdsModifier(aEvent)
  if (ctrl !== (aSpec.ctrl ?? false)) return false
  if (aEvent.shiftKey !== (aSpec.shift ?? false)) return false
  if (aEvent.altKey !== (aSpec.alt ?? false)) return false
  // Either identification is enough: physical for a remapped layout, logical for a moved letter.
  if (aSpec.code !== undefined && aEvent.code === aSpec.code) return true
  if (aSpec.key !== undefined && aEvent.key.toLowerCase() === aSpec.key.toLowerCase()) return true
  return false
}

const TYPING_SELECTOR = 'input, textarea, select, .cm-editor, .q-dialog, .q-menu'
/** TE4.8-fix: the subset of the above that is a floating layer rather than a place to type. */
const OVERLAY_SELECTOR = '.q-dialog, .q-menu'
/** The player sidebar owns its own controls; hotkeys never reach into it (pre-existing rule). */
const SIDEBAR_SELECTOR = '.audio-page__sidebar'

/**
 * What the DOM says about the event target. Split out so the RULE below is unit-testable — the
 * repo's tests run on bare `bun test` with no DOM, so nothing here may touch HTMLElement.
 */
export interface HotkeyTargetFacts {
  readonly isElement: boolean
  readonly inSidebar: boolean
  readonly isContentEditable: boolean
  readonly inTypingControl: boolean
  /** TE4.6: `data-hotkey-surface` of the nearest ancestor that declares one; absent = the main surface. */
  readonly surface?: string | null
  /** TE4.8-fix: inside a q-dialog / q-menu — a floating layer, not merely a text control. */
  readonly inOverlay?: boolean
}

/** AH-D9: only a place where the user could be TYPING blocks a hotkey. */
export function classifyHotkeyTargetFacts(aFacts: HotkeyTargetFacts): HotkeyTarget {
  if (!aFacts.isElement) return 'other'
  if (aFacts.inSidebar || aFacts.isContentEditable || aFacts.inTypingControl) return 'typing'
  return 'other'
}

/** TE4.6: an unknown or absent marker is the main surface — the default has to be the old behaviour. */
export function classifyHotkeySurface(aRaw: string | null | undefined): HotkeySurface {
  return aRaw === 'track-editor' ? 'track-editor' : 'main'
}

/** TE4.6: both halves of "where was this pressed", as the dispatcher needs them. */
export function classifyHotkeyFocusFacts(aFacts: HotkeyTargetFacts): HotkeyFocus {
  return {
    target: classifyHotkeyTargetFacts(aFacts),
    surface: classifyHotkeySurface(aFacts.surface),
    inOverlay: aFacts.inOverlay === true,
  }
}

/** DOM half of AH-D9: read the facts off the target, then classify. */
export function classifyHotkeyTarget(aTarget: EventTarget | null): HotkeyTarget {
  return classifyHotkeyFocus(aTarget).target
}

/**
 * SPC2.3: «поверх открыт плавающий слой» — факт о ДОКУМЕНТЕ, а не о цели события. Quasar не всегда
 * уводит фокус в открытое меню: клик по кнопке-минимапе в заголовке панели оставляет фокус на самой
 * кнопке, цель Escape остаётся внутри панели — и панель закрывалась ИЗ-ПОД собственного меню
 * (поймано блоком [E] замка T-55; ровно то, что guard 'panel' и обязан был запретить, TE4.8-fix).
 * Портал q-menu/q-dialog живёт в DOM только пока слой открыт, поэтому один запрос к документу и
 * есть ответ.
 */
function overlayIsOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector(OVERLAY_SELECTOR) !== null
}

/** DOM half of AH-D9 + TE4.6, in one read of the target. */
export function classifyHotkeyFocus(aTarget: EventTarget | null): HotkeyFocus {
  const inOverlay = overlayIsOpen()
  if (!(aTarget instanceof HTMLElement)) return classifyHotkeyFocusFacts({ ...NON_ELEMENT_FACTS, inOverlay })
  return classifyHotkeyFocusFacts({
    isElement: true,
    inSidebar: aTarget.closest(SIDEBAR_SELECTOR) !== null,
    isContentEditable: aTarget.isContentEditable,
    inTypingControl: aTarget.closest(TYPING_SELECTOR) !== null,
    surface: aTarget.closest<HTMLElement>('[data-hotkey-surface]')?.dataset.hotkeySurface ?? null,
    inOverlay: inOverlay || aTarget.closest(OVERLAY_SELECTOR) !== null,
  })
}

const NON_ELEMENT_FACTS: HotkeyTargetFacts = {
  isElement: false,
  inSidebar: false,
  isContentEditable: false,
  inTypingControl: false,
  surface: null,
  inOverlay: false,
}

export function isHotkeyAllowedOnTarget(aGuard: HotkeyGuard, aTarget: HotkeyTarget): boolean {
  // 'panel' needs the overlay bit, which a bare target does not carry — see isHotkeyAllowedOnFocus.
  return aGuard === 'always' || aGuard === 'panel' || aTarget !== 'typing'
}

/** TE4.8-fix: the guard with the full focus, which is the only form that can answer 'panel'. */
export function isHotkeyAllowedOnFocus(aGuard: HotkeyGuard, aFocus: HotkeyFocus): boolean {
  if (aGuard === 'panel') return !aFocus.inOverlay
  return isHotkeyAllowedOnTarget(aGuard, aFocus.target)
}

/** TE4.6: a command with no declared surface fires anywhere; one with a list fires only from it. */
export function isHotkeyAllowedOnSurface(
  aSurfaces: readonly HotkeySurface[] | undefined,
  aSurface: HotkeySurface,
): boolean {
  return aSurfaces === undefined || aSurfaces.includes(aSurface)
}

/**
 * First command whose keys match, whose guard survives the focus target, and whose `when` holds.
 * Order in the table is the priority order — put the more specific combination first when two
 * commands could both match (they cannot, given exact modifier matching, but the table is edited
 * by hand and this keeps the rule predictable).
 */
export function findHotkeyCommand<TContext>(
  aEvent: HotkeyEventLike,
  aFocus: HotkeyFocus,
  aCommands: readonly HotkeyCommand<TContext>[],
  aContext: TContext,
): HotkeyCommand<TContext> | null {
  for (const command of aCommands) {
    // TE4.6: the surface is checked FIRST. It is the only test 'always' cannot talk its way past, and
    // that is the point — a command of another surface must not run here whatever its guard says.
    if (!isHotkeyAllowedOnSurface(command.surfaces, aFocus.surface)) continue
    if (!isHotkeyAllowedOnFocus(command.guard ?? 'editor', aFocus)) continue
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
  return modifierText(parts.join('+'))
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
