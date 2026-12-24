// editor-tabs ET2.6 (ET-D5): the rule behind `bindProjectPanelLayout` (use-project-panel-layout.ts),
// kept free of `@panel` and of the project store so a unit can drive the REAL watchers (the GnauralCore
// tree does not know the host's `@panel` alias in `bun test`; the same split as `tab-bound-target.ts`).
//
// The dock shows the layout of the ACTIVE TAB's file. Switching tabs applies the layout of the new
// file; a file without a layout of its own leaves the current (= global) one standing; and a layout
// that equals the current one is NOT assigned — assigning `tree.value` rebuilds the whole dock, and
// files with the same layout must not move anything (owner, plan item 7).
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
  /** The singleton layout tree (replaced wholesale by every dock mutation). */
  readonly tree: Ref<TTree>
  /** Path of the active tab's file; null — no tab. */
  readonly filePath: () => string | null
  /** Follow the file's stored layout: `aOnRead` hears «the layout», «the file has none» or «could not be read»
   *  (F-0167) — and after the last one once more, when the read succeeds. */
  readonly follow: (aPath: string, aOnRead: (aRead: SectionRead) => void) => Pick<SectionFollow, 'stop'>
  /** Persist the current tree into the file's section. */
  readonly write: (aPath: string, aTree: TTree) => void
  /** Whitelist-parse a stored layout; null — broken. */
  readonly parse: (aStored: unknown) => TTree | null
}

/** Wire the layout tree to the active tab's file. Call once, inside a component's setup or an effect scope. */
export function bindPanelLayoutToTab<TTree>(aDeps: PanelLayoutTabBindingDeps<TTree>): void {
  const { tree } = aDeps
  let applying = false
  let restorePending = false
  let follow: Pick<SectionFollow, 'stop'> | null = null

  // The key, not the raw path: another spelling of the SAME file (case, slashes) is the same tab —
  // nothing to re-read.
  watch(
    () => {
      const path = aDeps.filePath()
      return path === null ? null : projectPathKey(path)
    },
    (aKey) => {
      follow?.stop()
      follow = null
      restorePending = true
      const path = aDeps.filePath()
      if (aKey === null || path === null) {
        restorePending = false
        return
      }
      follow = aDeps.follow(path, (aRead) => {
        const now = aDeps.filePath()
        if (now === null || projectPathKey(now) !== aKey) {
          return
        }
        restorePending = false
        if (aRead.state !== 'value') {
          return // файл без своей раскладки (или она пока не прочиталась) — остаётся текущая (глобальная)
        }
        const parsed = aDeps.parse(aRead.value)
        if (parsed === null) {
          return
        }
        if (isSameLayoutTree(parsed, tree.value)) {
          return // одинаковое дерево не перестраивает док (ET-D5)
        }
        applying = true
        try {
          tree.value = parsed
        } finally {
          applying = false
        }
      })
    },
  )

  watch(() => tree.value, (aTree) => {
    if (applying || restorePending) {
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
  if (getCurrentScope() !== undefined) onScopeDispose(() => follow?.stop())
}
