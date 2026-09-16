// new-project NP1.4 (NP-D6, дословно): «Членство в дорожках — часть дельты (дорожки — секция, не
// журнал): remove вычищает voiceId из дорожек и удаляет опустевшие; undo возвращает голос в те же
// дорожки на те же позиции, воссоздавая удалённые дорожки по снимку.»
//
// Правила вынесены из композабла по той же причине, по которой туда же уехали правила выделения
// (step-selection.ts, PS7.2): слой дорожек — Vue-композабл, и юнит на нём возможен только целым
// харнессом, а промахнуться здесь можно молча и в обе стороны:
//   * не вычистить исчезнувший голос — дорожка держит мёртвый id, и он уезжает в секцию проекта
//     (PR2.1), где переживёт и перезапуск, и сам файл;
//   * не вернуть голос на ПРЕЖНЮЮ позицию или не воссоздать опустевшую дорожку — отмена
//     «сработала», голос на месте, а раскладка у владельца уже другая, и сказать об этом некому.
//
// Модуль чистый: ни Vue, ни сети, ни localStorage. Из модели берутся типы и один предикат.
import { isLifecycleDelta, type GTrackUndoStep, type GTrackVoiceLaneRef, type GTrackVoiceLaneSnapshot, type GTrackVoiceLifecycleDelta } from './gtrack-model'

/** Дорожка в терминах ЭТИХ правил: свой идентификатор и список голосов по порядку. Всем остальным,
 *  чем дорожка богата (режимы, высоты, соло, флаги), правило не распоряжается и переносит как есть —
 *  поэтому функции ниже обобщены по типу дорожки, а не переписаны на её урезанную копию. */
export interface VoiceLifecycleLane {
  readonly id: number
  readonly voiceIds: number[]
}

/** Как слой дорожек снимает дорожку в дельту (GTrackVoiceLaneSnapshot) и как поднимает её обратно.
 *  Обе стороны — параметры, а не импорт: сохранённая форма дорожки (`StoredLane`) и её разбор
 *  (`mapStoredLane`) живут в композабле, и импорт оттуда сделал бы этот модуль Vue-зависимым, а
 *  зависимость — кольцевой. */
export type LaneSnapshotFn<TLane> = (aLane: TLane, aIndex: number) => GTrackVoiceLaneSnapshot
export type LaneFromSnapshotFn<TLane> = (aSnapshot: GTrackVoiceLaneSnapshot) => TLane

/** Сторона применения шага: отмена или повтор. */
export type LifecycleSide = 'undo' | 'redo'

/** Заменить список голосов, сохранив дорожку целиком. Приведение говорит компилятору ровно то, что
 *  уже гарантировано разворотом: кроме `voiceIds` не меняется ни одно поле (вывод обобщённого
 *  разворота TypeScript сузить до `TLane` не умеет). */
function withVoiceIds<TLane extends VoiceLifecycleLane>(aLane: TLane, aVoiceIds: number[]): TLane {
  return { ...aLane, voiceIds: aVoiceIds } as TLane
}

/**
 * (а) Членство голоса в дорожках — то, что уезжает в lifecycle-дельту (NP-D6). Одна ссылка на
 * КАЖДОЕ вхождение: список голосов дорожки — массив, и повтор в нём (секция, написанная руками, или
 * чужой версией) обязан восстановиться ровно таким, каким был.
 *
 * `aSnapshotOf` задан — к ссылкам тех дорожек, которые это удаление ОПУСТОШИТ, добавляется снимок:
 * только их и придётся воссоздавать, у пережившей дорожки воссоздавать нечего. Снимок берётся уже
 * БЕЗ этого голоса — членство описывает `position`, а второй экземпляр той же правды ровно то место,
 * где две половины расходятся.
 */
export function laneRefsForVoice<TLane extends VoiceLifecycleLane>(
  aLanes: readonly TLane[],
  aVoiceId: number,
  aSnapshotOf?: LaneSnapshotFn<TLane>,
): GTrackVoiceLaneRef[] {
  const refs: GTrackVoiceLaneRef[] = []
  aLanes.forEach((lane, laneIndex) => {
    const emptied = lane.voiceIds.length > 0 && lane.voiceIds.every((id) => id === aVoiceId)
    let snapshot: GTrackVoiceLaneSnapshot | undefined
    lane.voiceIds.forEach((id, position) => {
      if (id !== aVoiceId) return
      if (aSnapshotOf !== undefined && emptied && snapshot === undefined) snapshot = aSnapshotOf(lane, laneIndex)
      refs.push(snapshot === undefined ? { laneId: lane.id, position } : { laneId: lane.id, position, lane: snapshot })
    })
  })
  return refs
}

/**
 * (б) Дорожки после исчезновения голоса: id вычищен отовсюду, опустевшие дорожки ушли.
 *
 * `removed` — сами ушедшие дорожки (живой вид, не сохранённый): снимок для журнала к этому моменту
 * уже снят в ссылках, а вызывающему нужны они сами — чтобы передать фокус соседу так же, как это
 * делает removeLane (GT10.44).
 *
 * Дорожки, которых голос не касался, возвращаются ТЕМИ ЖЕ ссылками: на тождестве объекта дорожки
 * стоит кэш resolveLane, и лишняя копия перерисовала бы весь стек.
 */
export function lanesAfterVoiceRemoved<TLane extends VoiceLifecycleLane>(
  aLanes: readonly TLane[],
  aVoiceId: number,
): { lanes: TLane[]; removed: TLane[] } {
  const lanes: TLane[] = []
  const removed: TLane[] = []
  for (const lane of aLanes) {
    if (!lane.voiceIds.includes(aVoiceId)) {
      lanes.push(lane)
      continue
    }
    const voiceIds = lane.voiceIds.filter((id) => id !== aVoiceId)
    // Пустая ИЗНАЧАЛЬНО дорожка («+ дорожка» заводит именно такую, GT10.14) сюда не попадает —
    // в ветку выше её уводит отсутствие голоса. Уходит ровно та, которую опустошило это удаление.
    if (voiceIds.length === 0) {
      removed.push(lane)
      continue
    }
    lanes.push(withVoiceIds(lane, voiceIds))
  }
  return { lanes, removed }
}

/**
 * (в) Дорожки после возвращения голоса: он встаёт в те же дорожки на те же позиции, а дорожки,
 * которых больше нет, воссоздаются по снимку на прежнем месте В СПИСКЕ.
 *
 * Порядок внутри функции — содержание, а не стиль: сперва воссоздание (по возрастанию `laneIndex`,
 * как restoreLane, GT10.44), потом вставка голоса — включая и в только что воссозданную дорожку,
 * потому что снимок хранит её БЕЗ него.
 *
 * Ссылка без снимка на дорожку, которой уже нет (шаг из чужого журнала, дорожку удалили руками),
 * молча пропускается: голос вернётся без неё. Придумывать дорожку, о которой ничего не известно,
 * хуже, чем показать голос в оставшихся.
 */
export function lanesAfterVoiceRestored<TLane extends VoiceLifecycleLane>(
  aLanes: readonly TLane[],
  aVoiceId: number,
  aRefs: readonly GTrackVoiceLaneRef[],
  aFromSnapshot: LaneFromSnapshotFn<TLane>,
): TLane[] {
  const out = aLanes.slice()
  const snapshots = new Map<number, GTrackVoiceLaneSnapshot>()
  for (const ref of aRefs) {
    if (ref.lane === undefined || snapshots.has(ref.laneId)) continue
    if (out.some((l) => l.id === ref.laneId)) continue // дорожка на месте — воссоздавать нечего
    snapshots.set(ref.laneId, ref.lane)
  }
  for (const snapshot of [...snapshots.values()].sort((a, b) => a.laneIndex - b.laneIndex)) {
    out.splice(Math.max(0, Math.min(snapshot.laneIndex, out.length)), 0, aFromSnapshot(snapshot))
  }

  const positionsByLane = new Map<number, number[]>()
  for (const ref of aRefs) {
    const positions = positionsByLane.get(ref.laneId)
    if (positions === undefined) positionsByLane.set(ref.laneId, [ref.position])
    else positions.push(ref.position)
  }
  return out.map((lane) => {
    const positions = positionsByLane.get(lane.id)
    if (positions === undefined) return lane
    // Сколько вхождений НЕ ХВАТАЕТ. Голос, который в дорожке уже есть, второй раз не вставляется:
    // иначе повторное применение того же шага (откат журнала мимо него и обратно) удваивало бы его.
    const missing = positions.length - lane.voiceIds.filter((id) => id === aVoiceId).length
    if (missing <= 0) return lane
    const voiceIds = lane.voiceIds.slice()
    for (const position of [...positions].sort((a, b) => a - b).slice(positions.length - missing)) {
      voiceIds.splice(Math.max(0, Math.min(position, voiceIds.length)), 0, aVoiceId)
    }
    return withVoiceIds(lane, voiceIds)
  })
}

/**
 * Какие lifecycle-дельты шага на этой стороне УБИРАЮТ голос, а какие ВОЗВРАЩАЮТ. Отмена `add` — то
 * же исчезновение, что и `remove`; отмена `remove` — возвращение. Повтор зеркален.
 */
export function stepLifecycleVoices(
  aStep: Pick<GTrackUndoStep, 'voices'> | undefined,
  aSide: LifecycleSide,
): { disappearing: GTrackVoiceLifecycleDelta[]; appearing: GTrackVoiceLifecycleDelta[] } {
  const disappearing: GTrackVoiceLifecycleDelta[] = []
  const appearing: GTrackVoiceLifecycleDelta[] = []
  for (const delta of aStep?.voices ?? []) {
    if (!isLifecycleDelta(delta)) continue
    const gone = aSide === 'undo' ? delta.op === 'add' : delta.op === 'remove'
    ;(gone ? disappearing : appearing).push(delta)
  }
  return { disappearing, appearing }
}

/**
 * (г) Раскладка после применения ОДНОГО шага журнала к дорожкам.
 *
 * Сперва ВСЕ исчезновения, потом ВСЕ возвращения, и это тоже содержание: `laneIndex` снимка — место
 * дорожки в списке ДО того, как она ушла, поэтому список обязан сперва сжаться до прежней длины, а
 * уже потом принимать вставки. Шаг «замена голоса» (одним жестом remove + add, NP1.2) идёт ровно
 * через эту пару.
 */
export function lanesAfterLifecycleStep<TLane extends VoiceLifecycleLane>(
  aLanes: readonly TLane[],
  aStep: Pick<GTrackUndoStep, 'voices'> | undefined,
  aSide: LifecycleSide,
  aFromSnapshot: LaneFromSnapshotFn<TLane>,
): TLane[] {
  const { disappearing, appearing } = stepLifecycleVoices(aStep, aSide)
  let out = aLanes.slice()
  for (const delta of disappearing) out = lanesAfterVoiceRemoved(out, delta.voiceId).lanes
  for (const delta of appearing) out = lanesAfterVoiceRestored(out, delta.voiceId, delta.lanes, aFromSnapshot)
  return out
}
