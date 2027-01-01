// new-project NP3.4 (NP-D4/NP-D5) — состояние окна формы имени проекта.
//
// ШТАТНАЯ ФОРМА, А НЕ СВОЙ ДИАЛОГ: план шага называет её прямо — «форма имени (штатный
// `PanelWindow`, валидация имени файла Windows)», и это то же правило, по которому здесь живут все
// остальные формы редактора (владелец отвергает самодельные окна). Ключи localStorage — обычные
// `mindwave-panel-project-name-*`: панель новая, сохранять совместимость не с чем.
//
// НЕ Pinia, как и все соседние панельные сторы: `usePanelWindowState` держит ОДНО модульное
// состояние на panelId, и потому страница-хозяин и сама форма достают один объект без пропов.
// РЕШЕНИЕ «открыта ли форма» тут при этом НЕ живёт: его принимает `stores/project-name` (запрос
// есть — форма есть), а `open` этого состояния лишь следует за ним. Так сделано потому, что
// `open` ПЕРСИСТИТСЯ, а запрос «как назвать проект» пережить перезапуск программы не должен:
// форма, всплывшая на старте с прошлым именем, — обещание разговора, которого никто не начинал.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'

export const PROJECT_NAME_PANEL_ID = 'project-name'

export function useProjectNamePanelState(): PanelWindowState {
  return gnauralPanelState(PROJECT_NAME_PANEL_ID, {
    // Плавающей по умолчанию: форма короткая и живёт секунды — отнимать у редактора колонку дока
    // ради двух полей незачем. Доком владелец при желании воспользуется сам (минимапа на месте).
    defaultMode: 'floating',
    defaultFloatRect: { x: 220, y: 160, w: 560, h: 300 },
    defaultDockSize: 320,
    minFloatW: 420,
    minFloatH: 260,
  })
}
