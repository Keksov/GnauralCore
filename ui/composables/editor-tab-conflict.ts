// editor-tabs ET4.2 (ET-D16, владелец п. 17): КОНФЛИКТ ФАЙЛА В ФОНОВОЙ ВКЛАДКЕ.
//
// «Фоновая вкладка без незаписанных правок перезагружается молча; с правками — значок на вкладке, плашка с
// выбором при активации; активная не прерывается.»
//
//   * молчаливая перезагрузка — само поведение слоя (`buildModel`: без правок внешняя версия принимается,
//     конфликт не поднимается), для фоновой вкладки её обеспечивает подписка страницы на файлы вкладок
//     (`scheduleSubscriptionPaths`, AudioPage);
//   * с правками слой поднимает `fileConflict` (JF1.2/JF-D9) — здесь два решения над ним:
//     1) `tabPathsWithConflict` — какие вкладки полосы несут значок (чистая функция над слоями реестра);
//     2) `watchFileConflictPrompt` — КОГДА открывать диалог выбора. Панель фоновой вкладки жива в KeepAlive
//        и видит свой `fileConflict`, но диалог поверх чужой (активной) вкладки — это прерывание: он
//        открывается только у активной панели. Конфликт, возникший в фоне, ждёт активации и открывается
//        тогда же — тем же диалогом (его форма и выбор «перечитать»/«оставить моё» — прежние).
import { watch, type WatchSource } from 'vue'

/** То, что нужно знать о слое вкладки полосе: путь файла и висящий конфликт. */
export interface ConflictLayerLike {
  readonly lanes: {
    readonly filePath: { readonly value: string | null }
    readonly fileConflict: { readonly value: unknown }
  }
}

/** Пути вкладок, у чьих слоёв висит конфликт файла (`fileConflict !== null`), в порядке слоёв. */
export function tabPathsWithConflict(aLayers: readonly ConflictLayerLike[]): string[] {
  const paths: string[] = []
  for (const layer of aLayers) {
    const path = layer.lanes.filePath.value
    if (path !== null && layer.lanes.fileConflict.value !== null) paths.push(path)
  }
  return paths
}

/**
 * Диалог конфликта: открыть `aShow(конфликт)` при ПЕРЕХОДЕ «нет конфликта → есть» — но только пока
 * панель активна (`aActive`); у неактивной он откладывается до её активации. Одно появление конфликта —
 * один диалог (как и было: обновление `pendingData` внутри того же конфликта подменяет значение и нового
 * диалога не открывает). Снятый конфликт (выбор в диалоге, перестройка модели) сбрасывает «уже показан» —
 * следующий конфликт откроет диалог снова. Зовётся в setup панели (наблюдатели привязаны к ней).
 */
export function watchFileConflictPrompt<C>(
  aConflict: WatchSource<C | null>,
  aActive: WatchSource<boolean>,
  aShow: (aConflict: C) => void,
): void {
  let shown = false
  watch([aConflict, aActive], ([aCurrent, aIsActive]) => {
    if (aCurrent === null) {
      shown = false
      return
    }
    if (!aIsActive || shown) return
    shown = true
    aShow(aCurrent as C)
  }, { immediate: true })
}
