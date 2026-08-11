// PS7.2 (владелец, 2026-08-11): «Нужно расширить формат журнала, нужно запоминать текущий активный
// узел, если это применимо к операции». Продолжение PS7.1: там активная точка на момент жеста жила в
// карте сессии и умирала вместе с ней — шаги, поднятые с диска после перезапуска, откатывались
// по-старому. Теперь пометка едет В САМОМ ШАГЕ (gtrack-model: GTrackUndoStep.selection) и, значит,
// через журнал.
//
// Правила снятия и восстановления вынесены сюда, а не оставлены в слое дорожек, ровно по причине
// F-0010/undo-journal-selection: SFC и композабл юнитами не покрываются, а правило должно быть
// проверяемым в ОБЕ стороны. Промахнуться тут можно двумя способами, и оба тихие:
//   * восстановить точку, которой в возвращённом состоянии уже нет (индекс из чужого состояния);
//   * НЕ восстановить там, где владелец ждёт возврата.
//
// Модуль чистый: никакого Vue, никакой сети, формы аргументов — минимум, который нужен правилу.
import type { GTrackStepSelection, GTrackUndoStep } from './gtrack-model'

/** Голос в том состоянии, к которому применяют правило (модель после отмены). */
export interface StepSelectionVoice {
  readonly id: number
  readonly points: readonly { readonly id: string }[]
}

/** Дорожка редактора: один голос может быть показан в нескольких. */
export interface StepSelectionLane {
  readonly id: number
  readonly voiceIds: readonly number[]
  readonly hidden?: boolean
}

/** Адрес активной точки в терминах слоя дорожек (структурно — GTrackSelection). */
export interface StepSelectionTarget {
  readonly laneId: number
  readonly voiceId: number
  readonly pointIndex: number
}

/**
 * Снять пометку с текущего выделения. `null` на входе — активной точки нет, и это ЗНАЧИМОЕ значение:
 * отмена такого шага обязана снять выделение, а не оставить его как есть.
 */
export function captureStepSelection(
  aSelection: StepSelectionTarget | null,
  aVoices: readonly StepSelectionVoice[],
): GTrackStepSelection | null {
  if (aSelection === null) return null
  const voice = aVoices.find((v) => v.id === aSelection.voiceId)
  return {
    voiceId: aSelection.voiceId,
    pointIndex: aSelection.pointIndex,
    // Id — адрес, переживающий перезапуск; индекс остаётся вторым адресом на случай, когда
    // идентичность пере-минтили (JPI2.2) или шаг пришёл из журнала без id.
    pointId: voice?.points[aSelection.pointIndex]?.id ?? null,
    laneId: aSelection.laneId,
  }
}

/**
 * Прочитать пометку из полезной нагрузки коммита. Формат журнала переживает нас, поэтому чужая или
 * покалеченная запись обязана читаться как «шаг ничего не знает» (undefined), а не как выделение
 * на выдуманной точке.
 *
 * undefined — поля не было (всё, что записано до PS7.2) либо оно не нашей формы;
 * null — активной точки НЕ было;
 * значение — точка.
 */
export function parseStepSelection(aRaw: unknown): GTrackStepSelection | null | undefined {
  if (aRaw === null) return null
  if (aRaw === undefined || typeof aRaw !== 'object') return undefined
  const raw = aRaw as Record<string, unknown>
  if (typeof raw.voiceId !== 'number' || typeof raw.pointIndex !== 'number') return undefined
  if (!Number.isFinite(raw.voiceId) || !Number.isInteger(raw.pointIndex) || raw.pointIndex < 0) return undefined
  return {
    voiceId: raw.voiceId,
    pointIndex: raw.pointIndex,
    pointId: typeof raw.pointId === 'string' && raw.pointId !== '' ? raw.pointId : null,
    laneId: typeof raw.laneId === 'number' && Number.isFinite(raw.laneId) ? raw.laneId : -1,
  }
}

/**
 * Что сделать с выделением после отмены шага `aStep`, применительно к УЖЕ восстановленному
 * состоянию.
 *
 * undefined — не трогать (шаг без пометки: записан до PS7.2, пришёл из реплея/усыновления);
 * null — снять («если она вообще была» из требования владельца);
 * значение — поставить сюда.
 *
 * Точка ищется сперва по id: индекс из чужого состояния — это ровно тот способ показать не ту
 * точку, из-за которого требование и появилось. Индекс остаётся запасным адресом и принимается
 * только пока он внутри голоса.
 */
export function resolveStepSelection(
  aStep: Pick<GTrackUndoStep, 'selection'> | undefined,
  aVoices: readonly StepSelectionVoice[],
  aLanes: readonly StepSelectionLane[],
): StepSelectionTarget | null | undefined {
  const mark = aStep?.selection
  if (mark === undefined) return undefined
  if (mark === null) return null
  const voice = aVoices.find((v) => v.id === mark.voiceId)
  if (voice === undefined) return undefined // голоса больше нет — возвращать некуда, и молчать честнее
  const byId = mark.pointId === null ? -1 : voice.points.findIndex((p) => p.id === mark.pointId)
  const pointIndex = byId >= 0 ? byId : mark.pointIndex
  if (pointIndex >= voice.points.length) return undefined
  const laneId = resolveLaneId(mark, aLanes)
  if (laneId === null) return undefined // голос ни в одной дорожке не показан — выделять нечего
  return { laneId, voiceId: mark.voiceId, pointIndex }
}

/** Дорожка жеста, если она ещё показывает этот голос; иначе — любая видимая, показывающая его. */
function resolveLaneId(aMark: GTrackStepSelection, aLanes: readonly StepSelectionLane[]): number | null {
  const own = aLanes.find((l) => l.id === aMark.laneId)
  if (own !== undefined && own.voiceIds.includes(aMark.voiceId)) return own.id
  const visible = aLanes.find((l) => l.hidden !== true && l.voiceIds.includes(aMark.voiceId))
  if (visible !== undefined) return visible.id
  return aLanes.find((l) => l.voiceIds.includes(aMark.voiceId))?.id ?? null
}
