// QF2 (F-0068, решение владельца QF-D7) — ПОМЕТКА ПОЗИЦИИ ЖУРНАЛА В СЕКЦИЯХ `gtrackLanes` и `mixExcluded`.
//
// ЗАЧЕМ. Обе секции — след ЖИВОГО состояния, и пишутся они своим дебаунсом (500 мс), а журнал —
// своим (250 мс). Шаг жизненного цикла голоса (добавить, удалить, дублировать) меняет обе секции, и
// бывает, что на сервер доехал шаг, но не его след в секции: процесс упал между двумя отправками.
// Тогда при открытии догон хвоста (F-0006) ставит модель на голову журнала, а секции остаются
// прежними — голос без дорожки, пустая дорожка удалённого голоса, id покойника в исключениях из микса.
// Измерено (QF2, сценарий B). Обратное тоже измерено (сценарий A): если секции ДОЕХАЛИ, они верны
// и несут правки вида, сделанные после шага, — и переиграть шаг поверх них значит эти правки стереть
// (исключение из микса, приглушение). Различить два случая по самим данным нельзя, поэтому секция
// теперь СКАЗЫВАЕТ, какой позиции журнала она соответствует.
//
// ЧТО ТАКОЕ ПОМЕТКА. cid позиции курсора журнала (`undoLogPositions[cursor]` слоя дорожек) в момент
// записи — то есть позиция ПОКАЗАННОГО состояния: живой жест, отмена, повтор и откат пишут секцию
// уже после того, как курсор встал. Это id шага (cid дельты и есть id шага) либо cid снимка, если
// позицию переименовал снимок; поэтому позиция ищется и по карте позиций, и по id шагов.
//
// ЧТО ДЕЛАЕТ ОТКРЫТИЕ. Путь от позиции пометки до показанной позиции — те же шаги в том же порядке,
// в каком их прошёл бы откат журнала; их след в ЭТОЙ секции переигрывает то же правило, что у отмены
// и повтора (`applyLifecycleStep`). Пометки нет (старая форма, запись мимо журнала) или её нет в окне
// журнала (сборка мусора, журнал очищен, коммит не доехал) — ничего не переигрывается: ровно
// поведение до QF-D7.
//
// Модуль чистый: ни Vue, ни сети.
import type { GTrackUndoStep } from './gtrack-model'
import { stepLifecycleVoices, type LifecycleSide } from './voice-lifecycle-lanes'

/** Один ход курсора: какой шаг он проходит и в какую сторону. Та же пара, что копит откат журнала. */
export interface LifecycleMove {
  readonly step: GTrackUndoStep | undefined
  readonly side: LifecycleSide
}

const journalAtOf = (aRaw: Record<string, unknown>): string | null =>
  typeof aRaw.journalAt === 'string' && aRaw.journalAt !== '' ? aRaw.journalAt : null

const isRecord = (aValue: unknown): aValue is Record<string, unknown> =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Новая форма секции `gtrackLanes`. Запись — всегда она. */
export function stampLanesSection<T>(aLanes: readonly T[], aJournalAt: string | null): { lanes: T[]; journalAt: string | null } {
  return { lanes: aLanes.slice(), journalAt: aJournalAt }
}

/** Новая форма секции `mixExcluded`. Запись — всегда она. */
export function stampMixSection(aExcluded: readonly number[], aJournalAt: string | null): { excluded: number[]; journalAt: string | null } {
  return { excluded: aExcluded.slice(), journalAt: aJournalAt }
}

/**
 * Прочитать секцию `gtrackLanes` любой формы. Массив — форма до QF-D7: те же дорожки, пометки нет.
 * `lanes: null` — секция не похожа ни на одну форму (её разбор дальше честно ничего не поднимет).
 */
export function readLanesSection(aRaw: unknown): { lanes: unknown[] | null; journalAt: string | null } {
  if (Array.isArray(aRaw)) return { lanes: aRaw, journalAt: null }
  if (isRecord(aRaw) && Array.isArray(aRaw.lanes)) return { lanes: aRaw.lanes, journalAt: journalAtOf(aRaw) }
  return { lanes: null, journalAt: null }
}

/** Прочитать секцию `mixExcluded` любой формы; то же правило, что у дорожек. */
export function readMixSection(aRaw: unknown): { excluded: unknown[] | null; journalAt: string | null } {
  if (Array.isArray(aRaw)) return { excluded: aRaw, journalAt: null }
  if (isRecord(aRaw) && Array.isArray(aRaw.excluded)) return { excluded: aRaw.excluded, journalAt: journalAtOf(aRaw) }
  return { excluded: null, journalAt: null }
}

/**
 * Позиция курсора (0..steps.length), которую называет пометка, или -1 — её нет в окне журнала.
 * Сперва карта позиций (там же и снимки, и база окна), потом id шагов: позицию, которую позже
 * переименовал якорный снимок, пометка, снятая до него, называет id шага.
 */
export function journalPositionOf(
  aJournalAt: string,
  aPositionCids: readonly (string | null)[],
  aSteps: readonly Pick<GTrackUndoStep, 'id'>[],
): number {
  const byPosition = aPositionCids.indexOf(aJournalAt)
  if (byPosition >= 0 && byPosition <= aSteps.length) return byPosition
  const byStep = aSteps.findIndex((aStep) => aStep.id === aJournalAt)
  return byStep < 0 ? -1 : byStep + 1
}

/**
 * Ходы курсора от позиции `aFrom` до `aTo` — в том порядке, в каком их делает откат журнала
 * (`rollbackToCursor`): назад — шаг ПЕРЕД курсором, от верхнего к нижнему; вперёд — шаг НА курсоре.
 */
export function historyMovesBetween(aSteps: readonly GTrackUndoStep[], aFrom: number, aTo: number): LifecycleMove[] {
  const moves: LifecycleMove[] = []
  for (let position = aFrom; position > aTo; position -= 1) moves.push({ step: aSteps[position - 1], side: 'undo' })
  for (let position = aFrom; position < aTo; position += 1) moves.push({ step: aSteps[position], side: 'redo' })
  return moves
}

/**
 * Голоса, которые на этом пути ИСЧЕЗАЮТ. Секция, снятая до пути, ещё держит их в дорожках, и разбор
 * секции не должен вычистить их раньше, чем это сделает сам шаг: иначе правило удаления не узнает
 * опустевшую дорожку (в ней уже нет голоса) и оставит её пустой.
 */
export function voicesDisappearingOn(aMoves: readonly LifecycleMove[]): Set<number> {
  const ids = new Set<number>()
  for (const move of aMoves) {
    for (const delta of stepLifecycleVoices(move.step, move.side).disappearing) ids.add(delta.voiceId)
  }
  return ids
}
