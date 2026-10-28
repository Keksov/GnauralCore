// editor-tabs ET2.4 (ET-D2): ЦЕЛЬ ПАНЕЛИ ПРИНАДЛЕЖИТ ВКЛАДКЕ.
//
// Цели панелей (редактор дорожки, спектр дорожки, инспектор точки) жили модульным значением с ГОЛЫМ id
// дорожки или точки. Id дорожек у каждого слоя свои (счётчик с единицы), поэтому после смены файла такое
// значение указывало на дорожку ЧУЖОГО файла: панель показывала, а правка шла в чужую модель.
//
// Здесь значение хранится вместе с вкладкой, чьей модели оно принадлежит (по пути документа, сравнение —
// `projectPathKey`, то же, что у `isSameProjectPath`). Наружу — обычный `Ref<T | null>`, и потребители
// не меняются:
//   * чтение отдаёт цель АКТИВНОЙ вкладки, а на вкладке без цели — `null`, чужая цель не видна;
//   * запись ставит цель активной вкладке (`null` снимает её); без активной вкладки цели ставить некуда;
//   * цель другой вкладки при этом не трогается — вернулись на неё, и она снова видна (инспектор точки
//     после возврата сверяет её своей сверкой личности, `resolveTargetIdentity`).
// Какая вкладка «активная», решает не цель, а тот, кто её строит (`aActivePath`): путь файла слоя дорожек
// активной вкладки (`useSharedGtrackLanes().filePath` — тот же слой, чью модель цель адресует, и тот же
// момент переключения), `null` — вкладки нет. Реактивно: чтение идёт через этот путь и ячейку целей,
// поэтому наблюдатель цели срабатывает и при смене вкладки.
import { customRef, shallowRef, type Ref } from 'vue'
import { projectPathKey } from '../composables/project-name-rules'

export function createTabBoundTarget<T>(aActivePath: () => string | null | undefined): Ref<T | null> {
  const byTab = shallowRef<ReadonlyMap<string, T>>(new Map())
  const activeTabKey = (): string | null => {
    const path = aActivePath()
    return path === null || path === undefined ? null : projectPathKey(path)
  }
  return customRef<T | null>((aTrack, aTrigger) => ({
    get: () => {
      aTrack()
      const key = activeTabKey()
      return key === null ? null : byTab.value.get(key) ?? null
    },
    set: (aValue) => {
      const key = activeTabKey()
      if (key === null) return
      const next = new Map(byTab.value)
      if (aValue === null) next.delete(key)
      else next.set(key, aValue)
      byTab.value = next
      aTrigger()
    },
  }))
}
