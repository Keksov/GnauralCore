// VF1.2 (viewport-follow-point): замки на планировщик reveal по смене селекции.
//
// Здесь лежат ровно те случаи, которые живой пробой ловятся плохо или дорого: идёт драг, точка
// исчезла после отмены, окно ещё не материализовано, повторный вход в тот же скрытый голос.
import { describe, expect, test } from 'bun:test'

import { selectionRevealPlan, type SelectionRevealInput, type SelectionRevealLane } from './selection-reveal'

const LANES: readonly SelectionRevealLane[] = [
  { id: 10, voiceIds: [1], modes: ['base'] },
  { id: 20, voiceIds: [2], modes: ['base'] },
]
const DUR = 60
const VIEW = { startSec: 10, endSec: 20 }
const SEL = { voiceId: 1, pointIndex: 3, laneId: 10 }
const PREV_SAME_LANE = { voiceId: 1, pointIndex: 2, laneId: 10 }

function input(over: Partial<SelectionRevealInput> = {}): SelectionRevealInput {
  return {
    sel: SEL,
    prevSel: PREV_SAME_LANE,
    pointSec: 15,
    lanes: LANES,
    view: VIEW,
    durationSec: DUR,
    suppressed: false,
    enabled: true,
    ...over,
  }
}

describe('selectionRevealPlan — когда двигать нечего (VF1.2)', () => {
  test('точка ВНУТРИ окна → null (клик по видимой точке — no-op по построению)', () => {
    expect(selectionRevealPlan(input({ pointSec: 15 }))).toBeNull()
  })

  test('селекция снята → null', () => {
    expect(selectionRevealPlan(input({ sel: null, pointSec: null }))).toBeNull()
  })

  test('настройка выключена → null, даже когда точка далеко за окном', () => {
    expect(selectionRevealPlan(input({ pointSec: 55, enabled: false }))).toBeNull()
  })

  test('идёт drag-транзакция → null (VF-D5: crossover переприсваивает селекцию посреди жеста)', () => {
    // Без этого замка вьюпорт панился бы под курсором: экранные координаты отображаются во время
    // ЧЕРЕЗ окно, и точка прыгала бы из-под пальца.
    expect(selectionRevealPlan(input({ pointSec: 55, suppressed: true }))).toBeNull()
  })

  test('view === null (полное окно) → null: окно НЕ материализуем', () => {
    expect(selectionRevealPlan(input({ view: null, pointSec: 55 }))).toBeNull()
  })

  test('точка исчезла (pointSec === null) → null, а не сдвиг в NaN', () => {
    expect(selectionRevealPlan(input({ pointSec: null }))).toBeNull()
  })
})

describe('selectionRevealPlan — сдвиг окна (VF1.2 / VF-D4)', () => {
  test('точка ЗА окном → окно, сдвинутое ровно как revealSec', () => {
    const plan = selectionRevealPlan(input({ pointSec: 25 }))
    expect(plan).toEqual({ view: { startSec: 16, endSec: 26 } })
  })

  test('точка ЛЕВЕЕ окна → окно уезжает назад', () => {
    const plan = selectionRevealPlan(input({ pointSec: 8 }))
    expect(plan).toEqual({ view: { startSec: 7, endSec: 17 } })
  })

  test('нулевая длительность → окно не трогаем', () => {
    expect(selectionRevealPlan(input({ pointSec: 25, durationSec: 0 }))).toBeNull()
  })
})

describe('selectionRevealPlan — прокрутка стека (VF-D6, причина 3)', () => {
  test('селекция вошла в ДРУГУЮ полосу → полосу прокрутить', () => {
    const plan = selectionRevealPlan(input({
      sel: { voiceId: 2, pointIndex: 0, laneId: 20 },
      prevSel: PREV_SAME_LANE,
      pointSec: 15,
    }))
    expect(plan).toEqual({ scrollLaneId: 20 })
  })

  test('первая селекция (prevSel === null) → тоже прокрутка', () => {
    expect(selectionRevealPlan(input({ prevSel: null }))).toEqual({ scrollLaneId: 10 })
  })

  test('движение ВНУТРИ полосы прокрутку не даёт — только сдвиг окна', () => {
    expect(selectionRevealPlan(input({ pointSec: 25 }))).toEqual({ view: { startSec: 16, endSec: 26 } })
  })

  test('вход в другую полосу И точка за окном → и то, и другое', () => {
    const plan = selectionRevealPlan(input({
      sel: { voiceId: 2, pointIndex: 0, laneId: 20 },
      pointSec: 25,
    }))
    expect(plan).toEqual({ view: { startSec: 16, endSec: 26 }, scrollLaneId: 20 })
  })

  test('селекция висит на свёрнутой полосе, а голос показан другой → прокрутка к показывающей', () => {
    const lanes: SelectionRevealLane[] = [
      { id: 10, voiceIds: [1], modes: ['base'], folded: true },
      { id: 30, voiceIds: [1], modes: ['base'] },
    ]
    expect(selectionRevealPlan(input({ lanes, prevSel: null }))).toEqual({ scrollLaneId: 30 })
  })
})

describe('selectionRevealPlan — голос без видимых кривых (VF-D8)', () => {
  const hiddenCases: ReadonlyArray<readonly [string, SelectionRevealLane]> = [
    ['полоса скрыта глазом', { id: 10, voiceIds: [1], modes: ['base'], hidden: true }],
    ['трек свёрнут', { id: 10, voiceIds: [1], modes: ['base'], folded: true }],
    ['кривые расписания скрыты', { id: 10, voiceIds: [1], modes: ['base'], curvesHidden: true }],
    ['у полосы нет ни одного режима', { id: 10, voiceIds: [1], modes: [] }],
  ]
  for (const [name, lane] of hiddenCases) {
    test(`${name} → уведомление при входе, окно не трогаем`, () => {
      const plan = selectionRevealPlan(input({
        lanes: [lane],
        prevSel: { voiceId: 9, pointIndex: 0, laneId: 90 }, // вход из ДРУГОГО голоса
        pointSec: 55,
      }))
      expect(plan).toEqual({ notice: 'voice-hidden' })
    })
  }

  test('у голоса вообще нет полосы → то же уведомление', () => {
    const plan = selectionRevealPlan(input({
      sel: { voiceId: 7, pointIndex: 0, laneId: 70 },
      prevSel: null,
    }))
    expect(plan).toEqual({ notice: 'voice-hidden' })
  })

  test('пока селекция ходит ВНУТРИ того же скрытого голоса — молчание (серия Ctrl+Z = один тост)', () => {
    const lanes: SelectionRevealLane[] = [{ id: 10, voiceIds: [1], modes: ['base'], hidden: true }]
    const first = selectionRevealPlan(input({ lanes, prevSel: null, pointSec: 55 }))
    expect(first).toEqual({ notice: 'voice-hidden' })

    // следующий шаг отмены: тот же голос, другая точка — второго тоста быть не должно
    const next = selectionRevealPlan(input({
      lanes,
      sel: { voiceId: 1, pointIndex: 4, laneId: 10 },
      prevSel: { voiceId: 1, pointIndex: 3, laneId: 10 },
      pointSec: 56,
    }))
    expect(next).toBeNull()
  })

  test('скрытый голос при ВЫКЛЮЧЕННОЙ настройке не уведомляет вовсе', () => {
    const lanes: SelectionRevealLane[] = [{ id: 10, voiceIds: [1], modes: ['base'], hidden: true }]
    expect(selectionRevealPlan(input({ lanes, prevSel: null, enabled: false }))).toBeNull()
  })
})
