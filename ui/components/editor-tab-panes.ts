// editor-tabs ET4.1 (ET-D4, «Модель и картинка»): рамки вкладок для KeepAlive страницы.
//
// Фоновая вкладка держит свою панель дорожек ЖИВОЙ, но вне документа: страница рендерит только рамку
// активной вкладки внутри <keep-alive>, а рамки фоновых KeepAlive хранит отсоединёнными — с моделью,
// историей, видом и холстами (кадр на холсте переживает отсоединение). Разметки фоновых панелей в
// документе нет, поэтому ни один запрос по странице (сценарии, пробы) в них не попадает (ET-D11).
//
// KeepAlive решает, что хранить, по ИМЕНИ компонента (`include`). Поэтому у каждой вкладки — своя рамка
// со своим именем: закрытая вкладка выпадает из `include`, и KeepAlive размонтирует её панель. Рамка —
// бывшая EditorTabPane (ET2.5): отдаёт поддереву слой своей вкладки (provide/inject), своей разметки нет.
import { defineComponent, type Component, type PropType } from 'vue'

import { provideGtrackLanes, type GtrackLanes } from '../composables/use-gtrack-lanes'

export interface EditorTabPaneEntry {
  /** Имя компонента рамки — по нему KeepAlive хранит и выбрасывает её. */
  readonly name: string
  readonly component: Component
}

const panes = new Map<string, EditorTabPaneEntry>()
let paneSeq = 0

/** Рамка вкладки с ключом `aKey` (`projectPathKey` пути; '' — пустой редактор без вкладок). */
export function editorTabPaneFor(aKey: string): EditorTabPaneEntry {
  const known = panes.get(aKey)
  if (known !== undefined) return known
  paneSeq += 1
  const name = `EditorTabPane${paneSeq}`
  const component = defineComponent({
    name,
    props: { lanes: { type: Object as PropType<GtrackLanes>, required: true } },
    setup(aProps, { slots }) {
      // Слой берётся один раз: рамка живёт ровно столько, сколько её вкладка (ключ — путь).
      provideGtrackLanes(aProps.lanes)
      return () => slots.default?.()
    },
  })
  const entry: EditorTabPaneEntry = { name, component }
  panes.set(aKey, entry)
  return entry
}

/** Забыть рамки вкладок, которых больше нет (их KeepAlive уже выбросил по `include`). */
export function forgetEditorTabPanes(aLiveKeys: ReadonlySet<string>): void {
  for (const key of [...panes.keys()]) if (!aLiveKeys.has(key)) panes.delete(key)
}
