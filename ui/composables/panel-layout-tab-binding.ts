// editor-tabs ET2.6 (ET-D5): the rule behind `bindProjectPanelLayout` (use-project-panel-layout.ts),
// kept free of `@panel` and of the project store so a unit can drive the REAL watchers (the GnauralCore
// tree does not know the host's `@panel` alias in `bun test`; the same split as `tab-bound-target.ts`).
//
// The dock shows the layout of the ACTIVE TAB's file. Switching tabs applies the layout of the new
// file; a file without a layout of its own shows the COMMON one (ui-profiles UIP-D13 — before it the
// previous tab's layout was left standing); and a layout that equals the one on screen is NOT
// assigned — that would rebuild the whole dock, and files with the same layout must not move
// anything (owner, plan item 7).
//
// Showing and editing are two different things here: only an edit is written into the file. The dock says
// itself what an edit is (`onEdit`) — a change of the common layout is not one: a file with a view of its
// own has another common layout (UIP-D15), and switching to it would otherwise write over its section.
import { getCurrentScope, onScopeDispose, watch, type Ref } from 'vue'

import { projectPathKey } from './project-name-rules'
import type { SectionFollow, SectionRead } from './use-project'

/** Structural equality of two JSON-shaped trees, blind to the key order of objects. */
export function isSameLayoutTree(aLeft: unknown, aRight: unknown): boolean {
  if (aLeft === aRight) {
    return true
  }
  if (typeof aLeft !== 'object' || typeof aRight !== 'object' || aLeft === null || aRight === null) {
    return false
  }
  if (Array.isArray(aLeft) !== Array.isArray(aRight)) {
    return false
  }
  if (Array.isArray(aLeft) && Array.isArray(aRight)) {
    return aLeft.length === aRight.length && aLeft.every((aItem, aIndex) => isSameLayoutTree(aItem, aRight[aIndex]))
  }
  const left = aLeft as Record<string, unknown>
  const right = aRight as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every((aKey) => Object.prototype.hasOwnProperty.call(right, aKey) && isSameLayoutTree(left[aKey], right[aKey]))
}

export interface PanelLayoutTabBindingDeps<TTree> {
  /** The tree on screen. */
  readonly shown: Readonly<Ref<TTree>>
  /** The layout of a file without its own: the editor's, or the one of the file's own view (UIP-D15). */
  readonly common: Readonly<Ref<TTree>>
  /** Hear a person's edits of the dock, and nothing else; returns the way to stop. */
  readonly onEdit: (aListener: (aTree: TTree) => void) => () => void
  /** Put a tree on screen; not an edit, `common` stays. */
  readonly show: (aTree: TTree) => void
  /** Path of the active tab's file; null — no tab. */
  readonly filePath: () => string | null
  /** Changes when the view of the file on screen was replaced from outside: its section is read again. */
  readonly version?: (aPath: string) => number
  /** Follow the file's stored layout: `aOnRead` hears «the layout», «the file has none» or «could not be read»
   *  (F-0167) — and after the last one once more, when the read succeeds. */
  readonly follow: (aPath: string, aOnRead: (aRead: SectionRead) => void) => Pick<SectionFollow, 'stop'>
  /** Persist an edited tree into the file's section. */
  readonly write: (aPath: string, aTree: TTree) => void
  /** Whitelist-parse a stored layout; null — broken. */
  readonly parse: (aStored: unknown) => TTree | null
}

/** Wire the layout tree to the active tab's file. Call once, inside a component's setup or an effect scope. */
export function bindPanelLayoutToTab<TTree>(aDeps: PanelLayoutTabBindingDeps<TTree>): void {
  let restorePending = false
  let follow: Pick<SectionFollow, 'stop'> | null = null

  // Одинаковое дерево не перестраивает док (ET-D5).
  const showUnlessSame = (aTree: TTree): void => {
    if (!isSameLayoutTree(aTree, aDeps.shown.value)) aDeps.show(aTree)
  }

  // The key, not the raw path: another spelling of the SAME file (case, slashes) is the same tab —
  // nothing to re-read.
  const sourceNow = (): string | null => {
    const path = aDeps.filePath()
    return path === null ? null : `${aDeps.version?.(path) ?? 0}|${projectPathKey(path)}`
  }
  let onScreen = sourceNow()
  watch(
    sourceNow,
    (aSource) => {
      onScreen = aSource
      follow?.stop()
      follow = null
      restorePending = true
      const path = aDeps.filePath()
      if (aSource === null || path === null) {
        restorePending = false
        // No file — the common layout: an edit of a closed file's own would otherwise become everybody's.
        showUnlessSame(aDeps.common.value)
        return
      }
      const aKey = projectPathKey(path)
      follow = aDeps.follow(path, (aRead) => {
        const now = aDeps.filePath()
        if (now === null || projectPathKey(now) !== aKey) {
          return
        }
        restorePending = false
        // Файл без своей раскладки (или она пока не прочиталась, или битая) показывает общую.
        showUnlessSame((aRead.state === 'value' ? aDeps.parse(aRead.value) : null) ?? aDeps.common.value)
      })
    },
  )

  const stopEdits = aDeps.onEdit((aTree) => {
    // An edit is heard at once, the change of the tab — at the next flush: until then the tree is the previous file's.
    if (restorePending || sourceNow() !== onScreen) {
      return
    }
    const path = aDeps.filePath()
    if (path === null) {
      return
    }
    // GAF-D4: a layout edited before the stored one could be read is the owner's — whole; the late one is not applied.
    follow?.stop()
    aDeps.write(path, aTree)
  })
  if (getCurrentScope() !== undefined) {
    onScopeDispose(() => {
      follow?.stop()
      stopEdits()
    })
  }
}
