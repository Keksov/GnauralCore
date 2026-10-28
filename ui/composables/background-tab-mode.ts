// editor-tabs ET-D4 (владелец п. 4; содержание режимов — решение Claude): что держит ФОНОВАЯ вкладка
// редактора.
//
//   * `unload` — «Выгружать»: фоновая вкладка помнит только путь, её слой дорожек и панель уходят;
//     возврат — открытие файла заново (вид — из секций проекта). Режим фазы 3.
//   * `model-and-frame` — «Модель и картинка» (по умолчанию, ET4.1): слой (модель, история в памяти) и
//     панель (вид, последний нарисованный кадр) остаются — панель скрыта; анализы на сервере
//     освобождаются; при возврате кадр стоит сразу, анализы открываются заново, свежие тайлы заменяют кадр.
//   * `keep-all` — «Держит всё» (ET4.4): анализы фоновой вкладки остаются открытыми. До ET4.4 ведёт себя
//     как `model-and-frame`.
//
// Здесь только значение. Настройка (выбор режима, хранение, «смена действует сразу») — шаг ET4.2.
import { ref } from 'vue'

export type BackgroundTabMode = 'unload' | 'model-and-frame' | 'keep-all'

export const DEFAULT_BACKGROUND_TAB_MODE: BackgroundTabMode = 'model-and-frame'

/** Режим фоновых вкладок всего редактора. Читают реестр слоёв и страница. */
export const backgroundTabMode = ref<BackgroundTabMode>(DEFAULT_BACKGROUND_TAB_MODE)

/** Держит ли фоновая вкладка слой и панель (всё, кроме «Выгружать»). */
export function backgroundKeepsPanel(aMode: BackgroundTabMode): boolean {
  return aMode !== 'unload'
}
