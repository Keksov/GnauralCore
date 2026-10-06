// QF2 (F-0068, QF-D7): правила пометки позиции журнала в секциях — края, которые связка в
// f0068-open-tail-lifecycle.test.ts проходит только одним путём.
import { describe, expect, test } from 'bun:test'

import type { GTrackUndoStep } from './gtrack-model'
import {
  historyMovesBetween,
  journalPositionOf,
  readLanesSection,
  readMixSection,
  stampLanesSection,
  stampMixSection,
  voicesDisappearingOn,
} from './lifecycle-section-stamp'

/** Шаг ровно той формы, какую читает правило: id и дельты голосов. */
const step = (aId: string, aVoices: unknown[] = []): GTrackUndoStep =>
  ({ id: aId, kind: 'point-edit', label: aId, voices: aVoices }) as unknown as GTrackUndoStep
const lifecycle = (aOp: 'add' | 'remove', aVoiceId: number): unknown =>
  ({ voiceId: aVoiceId, op: aOp, index: 0, voice: { id: aVoiceId, points: [] }, lanes: [] })

describe('QF-D7: форма секций', () => {
  test('запись — новая форма; чтение понимает обе', () => {
    const lanes = [{ id: 1, voiceIds: [0] }]
    expect(stampLanesSection(lanes, 'c1')).toEqual({ lanes, journalAt: 'c1' })
    expect(readLanesSection(stampLanesSection(lanes, 'c1'))).toEqual({ lanes, journalAt: 'c1' })
    expect(readLanesSection(stampLanesSection(lanes, null))).toEqual({ lanes, journalAt: null })
    expect(stampMixSection([2], 'c1')).toEqual({ excluded: [2], journalAt: 'c1' })
    expect(readMixSection(stampMixSection([2], 'c1'))).toEqual({ excluded: [2], journalAt: 'c1' })
  })

  test('массив — форма до QF-D7: те же данные, пометки нет', () => {
    expect(readLanesSection([{ id: 1 }])).toEqual({ lanes: [{ id: 1 }], journalAt: null })
    expect(readMixSection([1, 2])).toEqual({ excluded: [1, 2], journalAt: null })
  })

  test('мусор — «данных нет», а не исключение; мусорная пометка — «пометки нет»', () => {
    for (const junk of [null, undefined, 5, 'x', {}, { lanes: 'x' }, { excluded: {} }]) {
      expect(readLanesSection(junk).lanes).toBeNull()
      expect(readMixSection(junk).excluded).toBeNull()
    }
    expect(readLanesSection({ lanes: [], journalAt: 7 }).journalAt).toBeNull()
    expect(readMixSection({ excluded: [], journalAt: '' }).journalAt).toBeNull()
  })
})

describe('QF-D7: позиция, которую называет пометка', () => {
  const steps = [step('a'), step('b'), step('c')]

  test('по карте позиций — включая базу окна и снимок, переименовавший позицию', () => {
    expect(journalPositionOf('base', ['base', 'a', 'snap-b', 'c'], steps)).toBe(0)
    expect(journalPositionOf('snap-b', ['base', 'a', 'snap-b', 'c'], steps)).toBe(2)
  })

  test('по id шага — когда позицию после пометки переименовал снимок', () => {
    expect(journalPositionOf('b', ['base', 'a', 'snap-b', 'c'], steps)).toBe(2)
  })

  test('нет в окне — -1 (сборка мусора, журнал очищен, коммит не доехал)', () => {
    expect(journalPositionOf('gone', ['base', 'a', 'b', 'c'], steps)).toBe(-1)
    expect(journalPositionOf('a', [null], [])).toBe(-1)
  })
})

describe('QF-D7: путь от пометки до показанной позиции — как у отката журнала', () => {
  const steps = [step('a'), step('b'), step('c')]

  test('вперёд — шаг НА курсоре, снизу вверх', () => {
    expect(historyMovesBetween(steps, 1, 3).map((m) => `${m.side}:${m.step!.id}`)).toEqual(['redo:b', 'redo:c'])
  })

  test('назад — шаг ПЕРЕД курсором, сверху вниз', () => {
    expect(historyMovesBetween(steps, 3, 1).map((m) => `${m.side}:${m.step!.id}`)).toEqual(['undo:c', 'undo:b'])
  })

  test('на месте — пусто', () => {
    expect(historyMovesBetween(steps, 2, 2)).toEqual([])
  })

  test('исчезающие голоса — по стороне хода: повтор удаления и отмена добавления', () => {
    const moves = [
      { step: step('r', [lifecycle('remove', 2)]), side: 'redo' as const },
      { step: step('u', [lifecycle('add', 5)]), side: 'undo' as const },
      { step: step('k', [lifecycle('add', 7)]), side: 'redo' as const }, // появление — не исчезновение
    ]
    expect([...voicesDisappearingOn(moves)].sort()).toEqual([2, 5])
  })
})
