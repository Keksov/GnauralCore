// ui-profiles UIP3.2 (UIP-D3, C5): the view as it is on screen now. The storage holds the editor's common view, while a
// file with a view of its own shows its own (UIP-D13) — saving a profile then takes what the person sees. Whoever shows
// such a value says here how to read it; for every other name the storage is up to date, it is written at every change.
import { readFileView } from '../composables/file-view'
import type { ViewKeyName } from '../view-keys'
import { collectUiProfileValues, type UiProfileValues } from './ui-profile'

/** A name kept per file as well: these three are the sections a project has of its own. */
export type PerFileViewName = Extract<ViewKeyName, 'tracks-waveform' | 'tracks-overall-folded'> | 'panel-layout'

const shown = new Map<PerFileViewName, () => string>()

/** The last one to call answers: the active tab's panel takes over from the one before it. */
export function provideViewInForce(aName: PerFileViewName, aRead: () => string): void {
  shown.set(aName, aRead)
}

/** UIP-D15: a file may have a view of its own; its values are then in its project, not in the browser's storage. */
let activeFile: () => string | null = () => null
export function setViewInForceFile(aPath: () => string | null): void {
  activeFile = aPath
}

export function collectViewInForce(): UiProfileValues {
  return collectUiProfileValues((aName) => shown.get(aName as PerFileViewName)?.() ?? readFileView(activeFile(), aName))
}
