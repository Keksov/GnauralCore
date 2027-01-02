// ui-profiles UIP3.8 (UIP-D15) — the view of a file, as the editor reads and writes it.
//
// Most files follow the common view, the values in the browser's storage. A project to which a profile was applied
// alone has a view of its own, its section `ownView`: the same names, the same strings. For such a file everything that
// would read or write the common value reads and writes the project's; a name it does not hold means the program's
// default, never the common value. Names outside OWN_VIEW_NAMES are common to all files and do not come here.
//
// Whose view it is, is known only with the answer that opens the project. Until then the page keeps what it shows, and
// what a person changes meanwhile is held by name and laid down where it belongs once that is known. A project that
// does not open stays unknown: writing the common view for it would change every other file.
import { getCurrentScope, onScopeDispose, reactive, watch } from 'vue'

import { OWN_VIEW_NAMES, PANEL_MODE_NAMES } from '../ui-profiles/profile-keys'
import { profileViewKey } from '../view-keys'
import { pathIdentityKey } from './server-platform'
import { onProjectSeen, writeProjectSectionFor } from './use-project'

export const OWN_VIEW_SECTION = 'ownView'

interface FileView {
  /** Null — the file follows the common view; undefined — not known yet. */
  own: Readonly<Record<string, string>> | null | undefined
  /** Changed by a person while it was not known. */
  held: Record<string, string>
  /** The project did not open: nothing more is coming by itself. */
  failed: boolean
}

const views = new Map<string, FileView>()
/** Grows when the values are replaced from outside: a reset, an import, a project opened after all. */
const versions = reactive(new Map<string, number>())
const listeners = new Set<(aKey: string) => void>()

function viewOf(aKey: string): FileView {
  let view = views.get(aKey)
  if (view === undefined) {
    view = { own: undefined, held: {}, failed: false }
    views.set(aKey, view)
  }
  return view
}

function readCommon(aName: string): string | null {
  try {
    return localStorage.getItem(profileViewKey(aName))
  } catch {
    return null // no storage: units, a private mode
  }
}

function writeCommon(aName: string, aValue: string): void {
  try {
    localStorage.setItem(profileViewKey(aName), aValue)
  } catch {
    // Full or absent: the value on screen still works.
  }
}

/** The project keeps no «detached»: that is a state of the page, and the place in the window is written beside it. */
const isKept = (aName: string, aValue: string): boolean => aValue !== 'detached' || !PANEL_MODE_NAMES.has(aName)

const sameValues = (aLeft: FileView['own'], aRight: FileView['own']): boolean => {
  if (aLeft === aRight) return true
  if (!aLeft || !aRight) return false
  const names = Object.keys(aLeft)
  return names.length === Object.keys(aRight).length && names.every((aName) => Object.hasOwn(aRight, aName) && aLeft[aName] === aRight[aName])
}

onProjectSeen((aPath, aInfo) => {
  const key = pathIdentityKey(aPath)
  const view = viewOf(key)
  if (aInfo === null) {
    // What is known of the file stays known: a second opening of it has failed.
    view.failed = view.own === undefined
    if (view.failed) for (const listener of [...listeners]) listener(key)
    return
  }
  const wasKnown = view.own !== undefined || view.failed
  let own = aInfo.ownView === undefined ? null : { ...aInfo.ownView }
  const changed = view.own === undefined || !sameValues(view.own, own)
  const held = Object.entries(view.held)
  view.held = {}
  view.failed = false
  if (held.length > 0) {
    if (own === null) for (const [name, value] of held) writeCommon(name, value)
    else {
      own = { ...own, ...Object.fromEntries(held.filter(([aName, aValue]) => isKept(aName, aValue))) }
      writeProjectSectionFor(aPath, OWN_VIEW_SECTION, own)
    }
  }
  view.own = own
  if (!changed) return
  if (wasKnown) versions.set(key, (versions.get(key) ?? 0) + 1)
  for (const listener of [...listeners]) listener(key)
})

/** Units only: the map outlives a test. */
export function forgetFileViewsForTests(): void {
  views.clear()
  versions.clear()
}

/** The value in force for the file under a name of OWN_VIEW_NAMES; no file — the common one. Null — the program's default. */
export function readFileView(aPath: string | null, aName: string): string | null {
  if (aPath !== null && OWN_VIEW_NAMES.has(aName)) {
    const view = views.get(pathIdentityKey(aPath))
    if (view?.own) return Object.hasOwn(view.own, aName) ? view.own[aName]! : null
    if (view?.own === undefined && view !== undefined && Object.hasOwn(view.held, aName)) return view.held[aName]!
  }
  return readCommon(aName)
}

/** A person's change made in the file. */
export function writeFileView(aPath: string | null, aName: string, aValue: string): void {
  if (aPath === null || !OWN_VIEW_NAMES.has(aName)) {
    writeCommon(aName, aValue)
    return
  }
  const view = viewOf(pathIdentityKey(aPath))
  if (view.own === undefined) {
    view.held[aName] = aValue
  } else if (view.own === null) {
    writeCommon(aName, aValue)
  } else if (isKept(aName, aValue) && view.own[aName] !== aValue) {
    view.own = { ...view.own, [aName]: aValue }
    writeProjectSectionFor(aPath, OWN_VIEW_SECTION, view.own)
  }
}

/** Where the values of a file come from. `unknown` — its project has not answered; `failed` — and will not by itself. */
export type FileViewSource =
  | { readonly kind: 'common' }
  | { readonly kind: 'own'; readonly key: string; readonly version: number }
  | { readonly kind: 'unknown'; readonly failed: boolean }

export function fileViewSource(aPath: string | null): FileViewSource {
  if (aPath === null) return { kind: 'common' }
  const key = pathIdentityKey(aPath)
  const view = views.get(key)
  if (view?.own === undefined) return { kind: 'unknown', failed: view?.failed ?? false }
  return view.own === null ? { kind: 'common' } : { kind: 'own', key, version: versions.get(key) ?? 0 }
}

const isSameSource = (aLeft: FileViewSource, aRight: FileViewSource): boolean =>
  aLeft.kind === 'own' && aRight.kind === 'own'
    ? aLeft.key === aRight.key && aLeft.version === aRight.version
    : aLeft.kind === aRight.kind

/**
 * Call `aShow` whenever the file's values come from elsewhere than the ones on screen: another file's own view, a view
 * that has just become known, one replaced from outside. Not on a change between two files that both follow the common
 * view, and not while the view is unknown. Inside an effect scope. `aShown` — what is on screen when it begins.
 */
export function followFileView(aPath: () => string | null, aShow: () => void, aShown: FileViewSource = fileViewSource(aPath())): () => void {
  // What is unknown is shown as the common view.
  let shown: FileViewSource | null = aShown.kind === 'unknown' ? { kind: 'common' } : aShown
  let path = aPath()
  const check = (): void => {
    const next = aPath()
    // The file is left with changes still held: they are on screen and belong to no view that could be there next.
    if (next !== path && path !== null && Object.keys(views.get(pathIdentityKey(path))?.held ?? {}).length > 0) shown = null
    path = next
    const source = fileViewSource(next)
    if (source.kind === 'unknown' || (shown !== null && isSameSource(source, shown))) return
    shown = source
    aShow()
  }
  check()
  const unlisten = onFileViewChange(aPath, check)
  // Synchronous: a change a person makes after the switch must already meet the new file's view.
  const unwatch = watch(aPath, check, { flush: 'sync' })
  const stop = (): void => {
    unlisten()
    unwatch()
  }
  if (getCurrentScope() !== undefined) onScopeDispose(stop)
  return stop
}

/** Hear that the view of the file `aPath` answers with has become known, has been replaced, or will not come. */
export function onFileViewChange(aPath: () => string | null, aListener: () => void): () => void {
  const listener = (aKey: string): void => {
    const path = aPath()
    if (path !== null && pathIdentityKey(path) === aKey) aListener()
  }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Reactive; grows when the view of a file already shown was replaced: whoever has read its sections reads them again. */
export function fileViewVersion(aPath: string | null): number {
  return aPath === null ? 0 : versions.get(pathIdentityKey(aPath)) ?? 0
}
