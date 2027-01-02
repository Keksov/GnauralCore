// panel-layout-tree PL6.1 (PL-D6, owner 2026-08-14: «Автоматически»): per-file panel layout.
// While a file is open EVERY layout edit is written both to the project section 'panelLayout'
// (here) and to the common localStorage layout (by use-panel-layout itself) — the common one is
// shown for files without their own. Showing a file writes neither (UIP-D13 of plan ui-profiles).
// editor-tabs ET2.6 (ET-D5): the file is the ACTIVE TAB's; switching tabs applies the new file's
// layout, and an identical tree is not reassigned (the rule lives in panel-layout-tab-binding.ts).
import { usePanelLayout } from '@panel/use-panel-layout'
import { LAYOUT_VERSION, deserializeLayout, serializeLayout } from '@panel/layout-model'
import { provideViewInForce } from '../ui-profiles/view-in-force'
import { fileViewVersion } from './file-view'
import { bindPanelLayoutToTab } from './panel-layout-tab-binding'
import { followProjectSection, writeProjectSectionFor } from './use-project'

const SECTION_NAME = 'panelLayout'

/** Wire the singleton layout tree to the active tab's project section. Call once (AudioPage). */
export function bindProjectPanelLayout(options: { readonly filePath: () => string | null }): void {
  const layout = usePanelLayout()
  provideViewInForce('panel-layout', () => serializeLayout(layout.tree.value))
  bindPanelLayoutToTab({
    shown: layout.tree,
    common: layout.common,
    onEdit: layout.onEdit,
    version: fileViewVersion,
    show: layout.showTree,
    filePath: options.filePath,
    follow: (path, onRead) => followProjectSection(path, SECTION_NAME, onRead),
    // Той же whitelist-валидацией, что читает localStorage: битая секция просто игнорируется.
    parse: (stored) => deserializeLayout(JSON.stringify(stored)),
    write: (path, tree) => writeProjectSectionFor(path, SECTION_NAME, { v: LAYOUT_VERSION, root: tree }),
  })
}
