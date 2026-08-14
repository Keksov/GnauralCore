// panel-layout-tree PL6.1 (PL-D6, owner 2026-08-14: «Автоматически»): per-file panel layout.
// While a file is open EVERY layout edit is written both to the project section 'panelLayout'
// (here) and to the global localStorage default (by use-panel-layout itself) — the global is the
// fallback for files without their own layout. Opening a file applies its stored layout when
// present; when absent the current (= global) layout simply stays. Mirrors bindProjectViewState
// (use-project-view-state.ts) including its applying/restorePending guards.
import { watch } from 'vue'
import { usePanelLayout } from '@panel/use-panel-layout'
import { LAYOUT_VERSION, deserializeLayout } from '@panel/layout-model'
import { readProjectSectionFor, writeProjectSectionFor } from './use-project'

const SECTION_NAME = 'panelLayout'

/** Wire the singleton layout tree to the open file's project section. Call once (AudioPage). */
export function bindProjectPanelLayout(options: { readonly filePath: () => string | null }): void {
  const layout = usePanelLayout()
  let applying = false
  let restorePending = false
  let restoreReqId = 0

  watch(
    () => options.filePath(),
    (path) => {
      const reqId = ++restoreReqId
      restorePending = true
      if (path === null) {
        restorePending = false
        return
      }
      void readProjectSectionFor<unknown>(path, SECTION_NAME).then((stored) => {
        if (reqId !== restoreReqId || path !== options.filePath()) {
          return
        }
        restorePending = false
        if (stored === null) {
          return // файл без своей раскладки — остаётся текущая (глобальная)
        }
        // Той же whitelist-валидацией, что читает localStorage: битая секция просто игнорируется.
        const tree = deserializeLayout(JSON.stringify(stored))
        if (tree === null) {
          return
        }
        applying = true
        try {
          layout.tree.value = tree
        } finally {
          applying = false
        }
      })
    },
  )

  watch(layout.tree, (tree) => {
    if (applying || restorePending) {
      return
    }
    const path = options.filePath()
    if (path === null) {
      return
    }
    writeProjectSectionFor(path, SECTION_NAME, { v: LAYOUT_VERSION, root: tree })
  })
}
