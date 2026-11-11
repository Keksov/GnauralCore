// lane-panel LNP2.1 (LNP-D12): выбранная строка панели «Дорожки» — модульный синглтон.
//
// Панель одна на страницу (TrackListDialog / отсоединённое окно), а меню-глаз и клик по имени дорожки на трекбаре
// (LNP3.1) выбирают строку из экземпляров TracksPanel — поэтому выбор не в компоненте, а здесь. Хранится ПАМЯТЬ выбора
// (файл, id, состав), а не голый id: полная пересборка модели чеканит дорожкам новые id (F-0023), и без памяти состава
// выбор протух бы молча. Правило переразрешения — чистое (`resolveLanePanelSelection`, lane-panel-model.ts).
//
// Два движения:
//   * `selectLanePanelRow` — жест выбора: память = строка + состав дорожки СЕЙЧАС;
//   * `refreshLanePanelSelectionMemo` — адаптер зовёт его на каждой смене дорожек: память догоняет правки состава
//     выбранной дорожки и её новый id после пересборки, чтобы СЛЕДУЮЩАЯ пересборка узнавала её по текущему составу.
// Чтение (`resolvedLanePanelSelection`) побочных действий не имеет — его можно звать из computed.
import { ref } from 'vue'
import { resolveLanePanelSelection, type LanePanelSelection, type LanePanelSelectionMemo } from './lane-panel-model'

/** Что выбор знает о текущем документе. */
export interface LanePanelSelectionScope {
  readonly filePath: string | null
  readonly lanes: readonly { readonly id: number; readonly voiceIds: readonly number[] }[]
  /** Общие графики, которые есть в документе (id реестра). */
  readonly overallIds: readonly string[]
  /** Правило путей проекта хозяина; по умолчанию — строковое равенство. */
  readonly samePath?: (aLeft: string, aRight: string) => boolean
}

const memo = ref<LanePanelSelectionMemo | null>(null)

function memoOf(aSelection: LanePanelSelection, aScope: LanePanelSelectionScope): LanePanelSelectionMemo | null {
  if (aSelection.kind === 'overall') return { kind: 'overall', filePath: aScope.filePath, graphId: aSelection.graphId }
  const lane = aScope.lanes.find((aLane) => aLane.id === aSelection.laneId)
  return lane === undefined ? null : { kind: 'lane', filePath: aScope.filePath, laneId: lane.id, voiceIds: lane.voiceIds.slice() }
}

/** Жест выбора строки (или снятие выбора — `null`). Выбор дорожки, которой нет, выбор снимает. */
export function selectLanePanelRow(aSelection: LanePanelSelection | null, aScope: LanePanelSelectionScope): void {
  memo.value = aSelection === null ? null : memoOf(aSelection, aScope)
}

/** Текущий выбор в этом документе (реактивно читает память; без побочных действий). */
export function resolvedLanePanelSelection(aScope: LanePanelSelectionScope): LanePanelSelection | null {
  return resolveLanePanelSelection(memo.value, aScope.filePath, aScope.lanes, aScope.overallIds, aScope.samePath)
}

/**
 * Память догоняет документ: выбор разрешился в дорожку — память переписывается её текущими id и составом (только если
 * они изменились, иначе запись не трогается и наблюдатели не будятся). Не разрешился — память остаётся: дорожка может
 * вернуться отменой, и выбор вернётся с ней.
 */
export function refreshLanePanelSelectionMemo(aScope: LanePanelSelectionScope): void {
  const current = memo.value
  if (current === null || current.kind !== 'lane') return
  const resolved = resolvedLanePanelSelection(aScope)
  if (resolved === null || resolved.kind !== 'lane') return
  const next = memoOf(resolved, aScope)
  if (next === null || next.kind !== 'lane') return
  const same = next.laneId === current.laneId
    && next.voiceIds.length === current.voiceIds.length
    && next.voiceIds.every((aId, aI) => aId === current.voiceIds[aI])
  if (!same) memo.value = next
}

/** Шов для замков (`bun test` делит модули между файлами): выбора нет. Продакшен не зовёт. */
export function resetLanePanelSelectionForTests(): void {
  memo.value = null
}
