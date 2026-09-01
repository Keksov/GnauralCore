// VF1.1 (viewport-follow-point, VF-D3/VF-D9): «Показывать выбранную точку» — редакторская настройка
// уровня приложения, не свойство файла: модульный синглтон + localStorage ГЛАВНОГО окна, как
// use-undo-journal-settings.ts / use-point-table-prefs.ts. Хранение глобальное по слову владельца
// (VF-D9): проектная секция не растёт, поведение не разъезжается между файлами.
//
// Дефолт ВКЛЮЧЕНО: выключенный флаг делает счётчик номера точки (point-number-nav) бесполезным на
// зумированном файле — переход происходит, а точку не видно.
//
// Показов у флага ДВА (VF-D10): форма точки и блок «Свойства редактора» в панели «Список треков».
// Состояние при этом ОДНО — оба показа читают этот синглтон, каждый через своё зеркальное поле в
// своём снапшоте. Отсоединённое окно своим localStorage не владеет (PW-D11): его чекбокс — зеркало
// из снапшота, а set-действие применяется здесь, в главном окне.
import { ref, watch, type Ref } from 'vue'

const STORAGE_KEY = 'mindwave-follow-viewport'

/** VF-D9 (owner 2026-08-31): по умолчанию ВКЛЮЧЕНО. */
export const FOLLOW_VIEWPORT_DEFAULT = true

function load(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return FOLLOW_VIEWPORT_DEFAULT
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'boolean' ? parsed : FOLLOW_VIEWPORT_DEFAULT
  } catch {
    // нет localStorage (юниты, приватный режим) или мусор в ключе — настройка живёт сессионно
    return FOLLOW_VIEWPORT_DEFAULT
  }
}

const followViewport = ref<boolean>(load())

watch(followViewport, (value) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {
    /* quota/priv mode — the setting just stays session-local */
  }
})

/**
 * VF-D7: SET с явным значением, а не тогл. Равное значение — no-op по построению (ref не
 * оповещает подписчиков, когда значение то же), поэтому ни персиста, ни пересчёта снапшота, ни
 * круга по мосту на нём не происходит. Это не косметика: в отсоединённом окне чекбокс — зеркало,
 * отстающее на круг моста ПО ПОСТРОЕНИЮ, и тогл там флипал бы дважды.
 */
export function setFollowViewport(value: boolean): void {
  followViewport.value = value
}

export function useFollowViewport(): { followViewport: Ref<boolean>; setFollowViewport: typeof setFollowViewport } {
  return { followViewport, setFollowViewport }
}
