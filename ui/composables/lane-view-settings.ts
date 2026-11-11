// lane-panel LNP1.1 (LNP-D6, LNP-D7, LNP-D13): настройки программы «Внешний вид → Дорожки».
//
//   * `hiddenLanesToolbarDropdown` — «Выпадашка скрытых в тулбаре» (владелец п. 5.1: «давай сделаем это
//     настройкой программы, по умолчанию off»). Умолчание — ВЫКЛ. Потребитель — выпадашка «Скрытые» в
//     `TracksPanel.vue`, но только с LNP2.3 (п. 8, LNP-D13): до того скрытые общие графики и дорожки
//     возвращаются только из неё, и пока у панели «Дорожки» нет своих строк, выпадашка рисуется как прежде.
//   * `laneNameClickOpensPanel` — «Клик по имени дорожки открывает панель» (пп. 5.2, 6). Умолчание — ВКЛ.
//     Потребитель — трекбар, LNP3.1: выключено — клик только выбирает дорожку в панели.
//
// Хранение — как у остальных настроек редактора (образец — `background-tab-mode.ts`): модульный синглтон-ref,
// его же меняет диалог настроек; localStorage по имени хоста (`viewKey`, GCY-D22). Имя ключа до установки
// плагина неизвестно, а модуль могут импортировать раньше (Quasar вычисляет граф каждого boot-файла до первой
// boot-функции) — поэтому читается ЛЕНИВО, при первом обращении, а наблюдатель записи живёт в отсоединённой
// области и не умирает вместе с компонентом, который спросил первым. Значение — не свойство файла: в
// `.gnaural` и в секции проекта не попадает.
import { effectScope, ref, watch, type Ref } from 'vue'
import { viewKey, type ViewKeyName } from '../view-keys'

/** Сохранённое значение → флаг; всё, что не `'true'`/`'false'` (мусор, пусто, чужой тип), — `null`. */
export function parseLaneViewFlag(aRaw: unknown): boolean | null {
  if (aRaw === 'true') return true
  if (aRaw === 'false') return false
  return null
}

interface LaneViewFlag {
  /** Модульный синглтон — его читают потребители и меняет диалог настроек. */
  readonly ref: Ref<boolean>
  /** ref с подгруженным сохранённым значением (первый вызов читает хранилище и заводит запись). */
  use(): Ref<boolean>
  /** Шов для замков: «ещё не читали» + умолчание. Продакшен не зовёт. */
  resetForTests(): void
}

function laneViewFlag(aKeyName: ViewKeyName, aDefault: boolean): LaneViewFlag {
  const value = ref(aDefault)
  let loaded = false
  return {
    ref: value,
    use(): Ref<boolean> {
      if (loaded) return value
      let key: string
      try {
        key = viewKey(aKeyName)
      } catch {
        // Хост ещё не назвал ключи — ничего не читаем и не «защёлкиваем»: следующее обращение повторит.
        return value
      }
      loaded = true
      try {
        const stored = parseLaneViewFlag(localStorage.getItem(key))
        if (stored !== null) value.value = stored
      } catch {
        /* приватный режим / нет хранилища — настройка живёт в сеансе */
      }
      // Наблюдатель заведён ПОСЛЕ подгрузки: подгруженное значение обратно не пишется. sync — запись видна
      // сразу после смены (тест и закрытие окна не теряют последнюю смену).
      effectScope(true).run(() => {
        watch(value, (aOn) => {
          try {
            localStorage.setItem(viewKey(aKeyName), aOn ? 'true' : 'false')
          } catch {
            /* квота / приватный режим — настройка остаётся в сеансе */
          }
        }, { flush: 'sync' })
      })
      return value
    },
    resetForTests(): void {
      loaded = false
      value.value = aDefault
    },
  }
}

/** LNP-D6: умолчание выпадашки «Скрытые» в тулбаре — выключена. */
export const DEFAULT_HIDDEN_LANES_TOOLBAR_DROPDOWN = false
/** LNP-D7: умолчание клика по имени дорожки — открывать панель. */
export const DEFAULT_LANE_NAME_CLICK_OPENS_PANEL = true

const hiddenLanesToolbarDropdownFlag = laneViewFlag('lane-hidden-toolbar-dropdown', DEFAULT_HIDDEN_LANES_TOOLBAR_DROPDOWN)
const laneNameClickOpensPanelFlag = laneViewFlag('lane-name-click-opens-panel', DEFAULT_LANE_NAME_CLICK_OPENS_PANEL)

/** LNP-D6: рисовать ли выпадашку «Скрытые» в тулбаре редактора. */
export const hiddenLanesToolbarDropdown: Ref<boolean> = hiddenLanesToolbarDropdownFlag.ref
/** LNP-D7: открывает ли клик по имени дорожки на трекбаре закрытую панель «Дорожки». */
export const laneNameClickOpensPanel: Ref<boolean> = laneNameClickOpensPanelFlag.ref

/** LNP1.1: ref настройки «выпадашка скрытых в тулбаре» с подгруженным сохранённым значением. */
export function useHiddenLanesToolbarDropdown(): Ref<boolean> {
  return hiddenLanesToolbarDropdownFlag.use()
}

/** LNP1.1: ref настройки «клик по имени дорожки открывает панель» с подгруженным сохранённым значением. */
export function useLaneNameClickOpensPanel(): Ref<boolean> {
  return laneNameClickOpensPanelFlag.use()
}

/**
 * Шов для замков (`bun test` делит модули между файлами): обе настройки — к «ещё не читали» и умолчанию.
 * Наблюдатель прежней подгрузки остаётся (пишет в то же имя), следующее обращение заводит ещё один —
 * запись дублируется, значение то же.
 */
export function resetLaneViewSettingsForTests(): void {
  hiddenLanesToolbarDropdownFlag.resetForTests()
  laneNameClickOpensPanelFlag.resetForTests()
}
