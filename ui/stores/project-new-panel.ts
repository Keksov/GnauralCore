// new-project NP3.3 (NP-D3) — состояние окна диалога «Проект→Новый».
//
// ШТАТНАЯ ФОРМА, А НЕ СВОЙ ДИАЛОГ: владелец отвергает самодельные окна, и рядом уже стоит канон —
// `stores/project-name-panel.ts` (NP3.4). Здесь тот же приём и та же причина.
//
// РЕШЕНИЕ «открыта ли форма» тут НЕ живёт: его принимает `stores/project-new` (запрос есть — форма
// есть), а `open` этого состояния лишь следует за ним. Так сделано потому, что `open` ПЕРСИСТИТСЯ,
// а вопрос «что сделать с данными noname» пережить перезапуск программы не должен: всплывший на
// старте вопрос — обещание разговора, которого никто не начинал.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'

export const PROJECT_NEW_PANEL_ID = 'project-new'

export function useProjectNewPanelState(): PanelWindowState {
  return gnauralPanelState(PROJECT_NEW_PANEL_ID, {
    // Плавающей по умолчанию — как форма имени: окно короткое и живёт секунды, отнимать у
    // редактора колонку дока ради трёх кнопок незачем.
    defaultMode: 'floating',
    defaultFloatRect: { x: 240, y: 180, w: 560, h: 320 },
    defaultDockSize: 320,
    minFloatW: 420,
    minFloatH: 280,
  })
}
