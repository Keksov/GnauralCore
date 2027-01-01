// lint-problems-panel LP1.1 (LP-D2, бывший пункт бэклога BK3): состояние окна панели «Проблемы
// расписания». До этого список жил самодельным фиксированным флайаутом внутри TracksPanel и
// ЗАКРЫВАЛСЯ кликом по строке — это и был дефект BK3. Теперь это обычное окно @panel с ключами
// mindwave-panel-lint-problems-*, как у всех соседей: не закрывается по клику по построению, а
// перекрытие проблемной точки владелец решает доком/плаванием (LP-D4), а не авто-репозицией.
//
// Не Pinia — по той же причине, что и прочие панельные сторы: usePanelWindowState держит ОДНО
// модульное состояние на panelId, и тулбар TracksPanel с хостом в AudioPage достают один объект
// без пропов.
import type { PanelWindowState } from '@panel/use-panel-window'
import { gnauralPanelState } from './panel-state'

export const LINT_PROBLEMS_PANEL_ID = 'lint-problems'

export function useLintProblemsPanelState(): PanelWindowState {
  // PL2.2: место в доке живёт в дереве раскладки, поэтому здесь просто 'docked'; свежая установка
  // ставит панель СПРАВА — это задаётся в usePanelLayout().init (AudioPage), как у track-history.
  // 340px — ширина прежнего флайаута, чтобы длинные сообщения линта не переносились иначе.
  return gnauralPanelState(LINT_PROBLEMS_PANEL_ID, {
    defaultMode: 'docked',
    defaultDockSize: 340,
  })
}
