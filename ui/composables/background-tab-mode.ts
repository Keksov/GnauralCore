// editor-tabs ET-D4 (владелец п. 4; содержание режимов — решение Claude): что держит ФОНОВАЯ вкладка
// редактора.
//
//   * `unload` — «Выгружать»: фоновая вкладка помнит только путь, её слой дорожек и панель уходят;
//     возврат — открытие файла заново (вид — из секций проекта). Режим фазы 3.
//   * `model-and-frame` — «Модель и картинка» (по умолчанию, ET4.1): слой (модель, история в памяти) и
//     панель (вид, последний нарисованный кадр) остаются — панель скрыта; анализы на сервере
//     освобождаются; при возврате кадр стоит сразу, анализы открываются заново, свежие тайлы заменяют кадр.
//   * `keep-all` — «Держит всё» (ET4.4): как «Модель и картинка», но анализы фоновой вкладки на сервере
//     остаются открытыми (панель их не освобождает); сторож памяти — бюджет байт сессии: сверх него уходят
//     анализы самой давней фоновой вкладки (ET-D24), и возврат к ней открывает их заново.
//
// ET4.2 (ET-D4): настройка. Значение — модульный синглтон `backgroundTabMode` (его читают реестр слоёв и
// страница, он же ref настройки в диалоге); смена действует сразу на все фоновые вкладки — реестр слоёв
// следит за ним (`buildGtrackLanesRegistry`). Хранение — localStorage, как у остальных настроек редактора
// (`use-undo-journal-settings.ts`): имя ключа — хоста (`viewKey`, GCY-D22) и до установки плагина неизвестно,
// а модуль могут импортировать раньше (Quasar вычисляет граф каждого boot-файла до первой boot-функции).
// Поэтому читается ЛЕНИВО, при первом обращении (`useBackgroundTabMode`), а следящий за записью наблюдатель
// живёт в отсоединённой области — не умирает вместе с тем компонентом, который спросил первым.
import { effectScope, ref, watch, type Ref } from 'vue'
import { viewKey } from '../view-keys'

export type BackgroundTabMode = 'unload' | 'model-and-frame' | 'keep-all'

export const DEFAULT_BACKGROUND_TAB_MODE: BackgroundTabMode = 'model-and-frame'

/** Все режимы по порядку «от лёгкого к тяжёлому» — для выбора в настройках. */
export const BACKGROUND_TAB_MODES: readonly BackgroundTabMode[] = ['unload', 'model-and-frame', 'keep-all']

/** Режим фоновых вкладок всего редактора. Читают реестр слоёв и страница. */
export const backgroundTabMode = ref<BackgroundTabMode>(DEFAULT_BACKGROUND_TAB_MODE)

/** Держит ли фоновая вкладка слой и панель (всё, кроме «Выгружать»). */
export function backgroundKeepsPanel(aMode: BackgroundTabMode): boolean {
  return aMode !== 'unload'
}

/** Сохранённое значение → режим; всё, что не режим (мусор, пусто, чужой тип), — `null`. */
export function parseBackgroundTabMode(aRaw: unknown): BackgroundTabMode | null {
  return BACKGROUND_TAB_MODES.find((aMode) => aMode === aRaw) ?? null
}

let loaded = false

/**
 * ET4.2: ref настройки с подгруженным сохранённым значением. Первый вызов читает localStorage
 * (`viewKey('editor-background-mode')`) и заводит запись каждой смены; последующие отдают тот же ref.
 * Нет сохранённого или значение негодное — ref остаётся как есть (умолчание «Модель и картинка»: читают
 * при первом обращении, пока там именно оно). Имя ключа ещё не задано хостом — ничего не читаем и не
 * «защёлкиваем»: следующее обращение повторит.
 */
export function useBackgroundTabMode(): Ref<BackgroundTabMode> {
  if (loaded) return backgroundTabMode
  let key: string
  try {
    key = viewKey('editor-background-mode')
  } catch {
    return backgroundTabMode
  }
  loaded = true
  try {
    const stored = parseBackgroundTabMode(localStorage.getItem(key))
    if (stored !== null) backgroundTabMode.value = stored
  } catch {
    /* приватный режим / нет хранилища — настройка живёт в сеансе */
  }
  // Наблюдатель заведён ПОСЛЕ подгрузки: подгруженное значение обратно не пишется. sync — запись видна
  // сразу после смены, без ожидания такта (тест и закрытие окна не теряют последнюю смену).
  effectScope(true).run(() => {
    watch(backgroundTabMode, (aMode) => {
      try {
        localStorage.setItem(viewKey('editor-background-mode'), aMode)
      } catch {
        /* квота / приватный режим — настройка остаётся в сеансе */
      }
    }, { flush: 'sync' })
  })
  return backgroundTabMode
}

/**
 * Шов для замков (`bun test` делит модули между файлами): вернуть настройку к состоянию «ещё не
 * читали» и к умолчанию. Продакшен не зовёт. Наблюдатель прежней подгрузки остаётся (он безвреден:
 * пишет в то же имя), при следующем обращении заводится ещё один — запись дублируется, значение то же.
 */
export function resetBackgroundTabModeForTests(): void {
  loaded = false
  backgroundTabMode.value = DEFAULT_BACKGROUND_TAB_MODE
}

/**
 * ET4.2 (ET-D16): за какими .gnaural-файлами просить сервер следить (`audio_subscribe_schedule`).
 * Активный — всегда (как было до вкладок). Фоновая вкладка со слоем (все режимы, кроме «Выгружать») тоже:
 * иначе внешняя правка её файла не дошла бы до слоя — ни молчаливой перезагрузки без правок, ни значка
 * конфликта с правками. «Выгружать» слоя не держит — следить не за чем. Один документ другим написанием
 * пути — одна подписка (`isSame`: правило путей проекта).
 */
export function scheduleSubscriptionPaths(
  aActiveGnauralPath: string | null,
  aTabs: readonly { readonly path: string; readonly fileKind: string }[],
  aMode: BackgroundTabMode,
  aSame: (aLeft: string, aRight: string) => boolean,
): string[] {
  const wanted: string[] = []
  const add = (aPath: string): void => {
    if (!wanted.some((aKnown) => aSame(aKnown, aPath))) wanted.push(aPath)
  }
  if (aActiveGnauralPath !== null) add(aActiveGnauralPath)
  if (backgroundKeepsPanel(aMode)) {
    for (const tab of aTabs) {
      if (tab.fileKind === 'gnaural') add(tab.path)
    }
  }
  return wanted
}
