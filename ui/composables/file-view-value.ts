// ui-profiles UIP3.8 (UIP-D15): one remembered value of the editor's look — heights, hidden channels, the minimap — that
// follows the view of its file (file-view.ts). A person's change is written there; what the program itself puts right,
// such as heights for a channel that has just appeared, is not a change and is written nowhere.
import { ref, watch, type Ref } from 'vue'

import { followFileView, readFileView, writeFileView } from './file-view'

export interface FileViewValueOptions<T> {
  readonly name: string
  readonly filePath: () => string | null
  /** Null — nothing is stored; broken text is the same. */
  readonly parse: (aStored: string | null) => T
  readonly format: (aValue: T) => string
  /** After the file's own value has been put on screen: make it fit what the file has now. */
  readonly adjust?: (aValue: T) => T
}

export interface FileViewValue<T> {
  readonly value: Ref<T>
  /** A change of the program's own. */
  readonly adjustTo: (aValue: T) => void
}

/** Call in a component's setup or an effect scope. */
export function useFileViewValue<T>(aOptions: FileViewValueOptions<T>): FileViewValue<T> {
  const load = (): T => aOptions.parse(readFileView(aOptions.filePath(), aOptions.name))
  const value = ref(load()) as Ref<T>
  let own = false
  const adjustTo = (aValue: T): void => {
    own = true
    try {
      value.value = aValue
    } finally {
      own = false
    }
  }
  // Synchronous, or the flag above would be down by the time the watcher runs.
  watch(value, (aValue) => {
    if (!own) writeFileView(aOptions.filePath(), aOptions.name, aOptions.format(aValue))
  }, { deep: true, flush: 'sync' })
  followFileView(aOptions.filePath, () => {
    const loaded = load()
    adjustTo(aOptions.adjust === undefined ? loaded : aOptions.adjust(loaded))
  })
  return { value, adjustTo }
}
