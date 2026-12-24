// panel-layout-tree PL6.1 (PL-D6, owner 2026-08-14: «Автоматически»): per-file panel layout.
// While a file is open EVERY layout edit is written both to the project section 'panelLayout'
// (here) and to the global localStorage default (by use-panel-layout itself) — the global is the
// fallback for files without their own layout. Opening a file applies its stored layout when
// present; when absent the current (= global) layout simply stays. Mirrors bindProjectViewState
// (use-project-view-state.ts) including its applying/restorePending guards.
// editor-tabs ET2.6 (ET-D5): the file is the ACTIVE TAB's; switching tabs applies the new file's
// layout, and an identical tree is not reassigned (the rule lives in panel-layout-tab-binding.ts).
import { usePanelLayout } from '@panel/use-panel-layout'
import { LAYOUT_VERSION, deserializeLayout } from '@panel/layout-model'
import { bindPanelLayoutToTab } from './panel-layout-tab-binding'
import { followProjectSection, writeProjectSectionFor } from './use-project'

const SECTION_NAME = 'panelLayout'

/** Wire the singleton layout tree to the active tab's project section. Call once (AudioPage). */
export function bindProjectPanelLayout(options: { readonly filePath: () => string | null }): void {
  const layout = usePanelLayout()
  bindPanelLayoutToTab({
    tree: layout.tree,
    filePath: options.filePath,
    follow: (path, onRead) => followProjectSection(path, SECTION_NAME, onRead),
    // Той же whitelist-валидацией, что читает localStorage: битая секция просто игнорируется.
    parse: (stored) => deserializeLayout(JSON.stringify(stored)),
    write: (path, tree) => writeProjectSectionFor(path, SECTION_NAME, { v: LAYOUT_VERSION, root: tree }),
  })
}
