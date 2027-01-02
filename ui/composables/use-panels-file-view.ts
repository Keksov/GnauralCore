// ui-profiles UIP3.8 (UIP-D15): the panels of the editor — where each is, its size, whether it is open, the dock behind
// them — show the view of the active tab's file (file-view.ts) and write into it. The panel kit knows no files: it is
// told where its values are (@panel/panel-storage) and when to read them again.
import { effectScope, nextTick, shallowRef, watch } from 'vue'
import { holdDetachedPanels, setPanelStorage, showPanelStorage } from '@panel/panel-storage'

import { OWN_VIEW_NAMES } from '../ui-profiles/profile-keys'
import { setViewInForceFile } from '../ui-profiles/view-in-force'
import { profileViewKey } from '../view-keys'
import { fileViewSource, followFileView, onFileViewChange, readFileView, writeFileView } from './file-view'

/** The page comes and goes with the host's tabs, the panels' state does not: the binding lives as long as the state. */
const filePath = shallowRef<() => string | null>(() => null)
let bound = false

export interface PanelsFileViewOptions {
  /** The active tab's file. */
  readonly filePath: () => string | null
  /** The program has opened at its start whatever it opens by itself — maybe nothing. */
  readonly started: Promise<unknown>
}

/** Called in the Audio page's setup, after the dock's `init` and before any panel is mounted. */
export function bindPanelsToFileView(aOptions: PanelsFileViewOptions): void {
  filePath.value = aOptions.filePath
  if (bound) return
  bound = true
  const path = (): string | null => filePath.value()
  setViewInForceFile(path)
  const names = new Map([...OWN_VIEW_NAMES].map((aName) => [profileViewKey(aName), aName]))
  setPanelStorage({
    getItem: (aKey) => readFileView(path(), names.get(aKey)!),
    setItem: (aKey, aValue) => writeFileView(path(), names.get(aKey)!, aValue),
  }, (aKey) => names.has(aKey))

  effectScope(true).run(() => {
    followFileView(path, showPanelStorage)

    // A panel stored as detached waits for the first file's view: that view may have it in the window.
    let started = false
    holdDetachedPanels(true)
    const release = (): void => {
      const source = fileViewSource(path())
      const isSettled = path() === null ? started : source.kind !== 'unknown' || source.failed
      if (!isSettled) return
      stop()
      holdDetachedPanels(false)
    }
    // A tick later: the view itself is shown first, whichever of the two listeners hears of it earlier.
    const later = (): void => { void nextTick(release) }
    const unlisten = onFileViewChange(path, later)
    const unwatch = watch(path, later, { flush: 'sync' })
    const stop = (): void => {
      unlisten()
      unwatch()
    }
    const begun = (): void => {
      started = true
      later()
    }
    void aOptions.started.then(begun, begun)
    later()
  })
}
