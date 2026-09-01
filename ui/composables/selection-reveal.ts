// VF1.2 (viewport-follow-point, VF-D5/VF-D6/VF-D8): ЧТО делать, когда выбранная точка не видна.
//
// Модуль намеренно Vue-free и до модели не дотягивается: вызывающий (TracksPanel — единственное
// место, где сходятся селекция и окно вьюпорта, GT-D10) разрешает время точки сам и передаёт
// готовые входы, а обратно получает ПЛАН. Так весь разбор случаев — включая те, что живой пробой
// ловятся плохо (идёт драг, точка исчезла, окно ещё не материализовано) — лежит под юнитами.
import { revealSec, type TimeWindow } from './spectrogram-viewport'

/** Ссылка на выбранную вершину — ровно то, что несёт gtracks.selection. */
export interface SelectionRevealRef {
  readonly voiceId: number
  readonly pointIndex: number
  readonly laneId: number
}

/**
 * Минимум, что планировщику нужно знать о полосе. Структурно совместимо и с сырыми lanes, и с
 * ResolvedGTrackLane, поэтому вызывающему нечего перекладывать.
 */
export interface SelectionRevealLane {
  readonly id: number
  readonly voiceIds: readonly number[]
  /** Полоса выброшена из стека глазом. */
  readonly hidden?: boolean
  /** VS-D5: полоса без единого отмеченного режима не рисуется вовсе. */
  readonly modes?: readonly unknown[]
  /** GT11.5: трек свёрнут до заголовка — кривых на экране нет. */
  readonly folded?: boolean
  /** LS-D14: кривые расписания скрыты, сам трек на месте. */
  readonly curvesHidden?: boolean
}

export interface SelectionRevealInput {
  readonly sel: SelectionRevealRef | null
  /** Предыдущая селекция — по ней различается ВХОД в голос/полосу и движение внутри (VF-D8). */
  readonly prevSel: SelectionRevealRef | null
  /** Время выбранной точки; null = точки под этим индексом уже нет (например, после undo). */
  readonly pointSec: number | null
  readonly lanes: readonly SelectionRevealLane[]
  /** Текущее временнóе окно; null = полное окно (ничего не зумировано). */
  readonly view: TimeWindow | null
  readonly durationSec: number
  /** Открыта drag-транзакция — жест идёт, вьюпорт трогать нельзя (VF-D5). */
  readonly suppressed: boolean
  /** Настройка «Показывать выбранную точку» (VF-D9). */
  readonly enabled: boolean
}

export interface SelectionRevealPlan {
  /** Новое временнóе окно (только если старое действительно надо сдвинуть). */
  readonly view?: TimeWindow
  /** Полосу прокрутить в видимую часть стека (scrollIntoView block:'nearest'). */
  readonly scrollLaneId?: number
  /** Уведомить: у голоса нет полосы, показывающей кривые. */
  readonly notice?: 'voice-hidden'
}

/** Полоса реально показывает кривые расписания (причины 4/5 из VF-D6 — это её отрицание). */
function laneShowsCurves(aLane: SelectionRevealLane): boolean {
  return aLane.hidden !== true
    && (aLane.modes === undefined || aLane.modes.length > 0)
    && aLane.folded !== true
    && aLane.curvesHidden !== true
}

/**
 * План reveal для смены селекции — или null, когда делать нечего.
 *
 * Отказы (каждый под своим юнитом):
 *   - селекции нет / настройка выключена / идёт драг → null;
 *   - точка исчезла (pointSec === null) → окно не двигаем: сдвиг в NaN хуже, чем неподвижность;
 *   - view === null (полное окно) → двигать нечего, окно НЕ материализуем;
 *   - точка уже внутри окна → revealSec возвращает то же окно, и в плане его нет.
 *
 * Уведомление о голосе без видимой полосы — только при ВХОДЕ селекции в этот голос (VF-D8):
 * watch срабатывает на КАЖДУЮ смену селекции, а серия Ctrl+Z гоняет фокус по точкам одного и того
 * же голоса (GT10.36) — без этого правила один прогон отмены дал бы тост на каждый шаг.
 * Прокрутка стека — тоже по входу, но в ПОЛОСУ: внутри одной полосы она была бы холостой, а
 * различить «полоса уже на экране» чисто нельзя (это DOM).
 */
export function selectionRevealPlan(aInput: SelectionRevealInput): SelectionRevealPlan | null {
  const { sel, prevSel, pointSec, lanes, view, durationSec, suppressed, enabled } = aInput
  if (sel === null || !enabled || suppressed) return null

  const showing = lanes.filter((lane) => lane.voiceIds.includes(sel.voiceId) && laneShowsCurves(lane))
  if (showing.length === 0) {
    // Причины 4/5 (VF-D6): показать нечего. Уведомляем только на входе в голос.
    const entered = prevSel === null || prevSel.voiceId !== sel.voiceId
    return entered ? { notice: 'voice-hidden' } : null
  }

  const plan: { view?: TimeWindow; scrollLaneId?: number } = {}

  if (view !== null && pointSec !== null && Number.isFinite(pointSec) && durationSec > 0) {
    const next = revealSec(view, pointSec, durationSec)
    if (next !== view) plan.view = next
  }

  if (prevSel === null || prevSel.laneId !== sel.laneId) {
    // Причина 3 (VF-D6): стек прокручен. Полосу берём ту, что несёт селекция, если она показывает
    // кривые; иначе первую показывающую этот голос — селекция могла остаться на свёрнутой полосе.
    const target = showing.find((lane) => lane.id === sel.laneId) ?? showing[0]
    if (target !== undefined) plan.scrollLaneId = target.id
  }

  return plan.view === undefined && plan.scrollLaneId === undefined ? null : plan
}
