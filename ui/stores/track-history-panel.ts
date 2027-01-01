// track-editor TE4.4 (TE-D3, owner p. 19): «по умолчанию, история трека должна открываться как
// дополнительная панель, которую всегда видно, пока открыт редактор». A standard @panel window that
// the editor opens and closes with itself; the user may still dock or close it by hand.
//
// Not a Pinia store for the same reason as the other panel stores: usePanelWindowState keeps one
// module-level state per panelId, which is how the editor panel and AudioPage's dock-wrap reach the
// same object without plumbing.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'

export const TRACK_HISTORY_PANEL_ID = 'track-history'

export function useTrackHistoryPanelState(): PanelWindowState {
  // PL2.2: 'right' collapsed into 'docked' — the PLACE lives in the layout tree; the fresh-install
  // right-dock default is supplied to usePanelLayout().init in AudioPage (defaultMode: 'right').
  return gnauralPanelState(TRACK_HISTORY_PANEL_ID, {
    defaultMode: 'docked',
    defaultDockSize: 360,
  })
}
