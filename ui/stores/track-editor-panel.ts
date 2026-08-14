// track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor lives in a standard
// dockable @panel window, opened by an icon in each track's bar — the same shape as the per-lane
// spectrum settings (stores/lane-spectrum-panel.ts), which is the closest precedent: ONE panel
// instance, retargeted to the track whose icon was clicked.
//
// Not a Pinia store despite living here: usePanelWindowState keeps a module-level singleton per
// panelId, which is how the track bar (TracksPanel) and the host (AudioPage's dock-wrap) reach the
// same object without prop plumbing. The target lane id rides along as a module-level ref for the
// same reason.
import { ref, type Ref } from 'vue'
import { usePanelWindowState, type PanelWindowState } from '@panel/use-panel-window'

export const TRACK_EDITOR_PANEL_ID = 'track-editor'

export function useTrackEditorPanelState(): PanelWindowState {
  // PL2.2: 'right' collapsed into 'docked' — the PLACE lives in the layout tree; the fresh-install
  // right-dock default is supplied to usePanelLayout().init in AudioPage (defaultMode: 'right').
  return usePanelWindowState(TRACK_EDITOR_PANEL_ID, {
    defaultMode: 'docked',
    defaultDockSize: 460,
  })
}

/** The lane the editor currently edits (null until a track icon is clicked). */
const trackEditorTarget: Ref<number | null> = ref(null)

export function useTrackEditorTarget(): Ref<number | null> {
  return trackEditorTarget
}
