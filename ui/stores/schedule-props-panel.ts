// JF6.4 (journal-first, owner 2026-08-03: «нужно создать этот диалог… А кнопка вызова этого диалога
// должна отображаться в общем тулбаре правее иконки "Список треков"»): window state for the
// «Свойства расписания» panel — the same universal @panel control every other panel here uses, with
// its own mindwave-panel-schedule-props-* localStorage keys. Floating by default, like the rest.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'

export const SCHEDULE_PROPS_PANEL_ID = 'schedule-props'

export function useSchedulePropsPanelState(): PanelWindowState {
  return gnauralPanelState(SCHEDULE_PROPS_PANEL_ID, {
    defaultMode: 'floating',
    defaultDockSize: 320,
  })
}
