// track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor lives in a standard
// dockable @panel window, opened by an icon in each track's bar — the same shape as the per-lane
// spectrum settings (stores/lane-spectrum-panel.ts), which is the closest precedent: ONE panel
// instance, retargeted to the track whose icon was clicked.
//
// Not a Pinia store despite living here: usePanelWindowState keeps a module-level singleton per
// panelId, which is how the track bar (TracksPanel) and the host (AudioPage's dock-wrap) reach the
// same object without prop plumbing. The target lane id rides along as a module-level ref for the
// same reason.
import type { Ref } from 'vue'
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import { createTabBoundTarget } from './tab-bound-target'

export const TRACK_EDITOR_PANEL_ID = 'track-editor'

export function useTrackEditorPanelState(): PanelWindowState {
  // PL2.2: 'right' collapsed into 'docked' — the PLACE lives in the layout tree; the fresh-install
  // right-dock default is supplied to usePanelLayout().init in AudioPage (defaultMode: 'right').
  return gnauralPanelState(TRACK_EDITOR_PANEL_ID, {
    defaultMode: 'docked',
    defaultDockSize: 460,
  })
}

/**
 * The lane the editor currently edits (null until a track icon is clicked). ET2.4 (ET-D2): the target
 * belongs to the TAB whose model owns that lane id (ids are per-layer): on another tab it reads null,
 * back on its own tab it is seen again; a write targets the active tab (stores/tab-bound-target.ts).
 */
const trackEditorTarget: Ref<number | null> = createTabBoundTarget<number>(() => useSharedGtrackLanes().filePath.value)

export function useTrackEditorTarget(): Ref<number | null> {
  return trackEditorTarget
}
