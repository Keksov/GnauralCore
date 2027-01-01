// ui-profiles UIP1.3 (UIP-D1): the component's one way to a panel's state. The framework takes any string as an id;
// here it must be listed in `panel-ids.ts`, so a new panel cannot be left out of the view profile unnoticed.
import { usePanelWindowState, type PanelWindowOptions, type PanelWindowState } from '@panel/use-panel-window'

import type { GnauralPanelId } from '../panel-ids'

export function gnauralPanelState(aPanelId: GnauralPanelId, aOptions: PanelWindowOptions = {}): PanelWindowState {
  return usePanelWindowState(aPanelId, aOptions)
}
