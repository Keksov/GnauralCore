// PW1.2 (PW-D3): the file-open panel's window state, served by the universal panel composable
// (@panel). The legacy storage keys keep every FB4.x-era persisted value (mode/geometry/open)
// working without migration; prevMode is new and gets the default '<prefix>panel-*' key.
// GCY4.3 (GCY-D22): the legacy names are the host's too — `<prefix>fs-browser-*` (MindWave
// 'mindwave-fs-browser-*', exactly as before), built here when the panel's state is asked for.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'
import { FILE_OPEN_OWN_KEYS } from '../panel-ids'
import { viewKey } from '../view-keys'

export const FILE_OPEN_PANEL_ID = 'file-open'

export function useFileOpenPanelState(): PanelWindowState {
  return gnauralPanelState(FILE_OPEN_PANEL_ID, {
    storageKeys: {
      mode: viewKey(FILE_OPEN_OWN_KEYS.mode),
      'dock-size': viewKey(FILE_OPEN_OWN_KEYS['dock-size']),
      float: viewKey(FILE_OPEN_OWN_KEYS.float),
      open: viewKey(FILE_OPEN_OWN_KEYS.open),
    },
  })
}
