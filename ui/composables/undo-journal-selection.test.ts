// F-0010: правило «когда забывать выбранную в журнале строку». Замок держит ОБЕ стороны: лишний
// сброс = молчаливо не сработавший откат (симптом владельца), пропущенная смена формы = применение
// протухшего индекса.
import { describe, expect, test } from 'bun:test'

import { shouldResetPendingSelection, stepsShapeSignature } from './undo-journal-selection'

const steps = (...aIds: readonly string[]): readonly { id: string }[] => aIds.map((id) => ({ id }))

describe('undo-journal selection (F-0010)', () => {
  test('пересборка того же списка выбор НЕ сбрасывает — это и был дефект', () => {
    // Замерено на корпусе: undoSteps меняет идентичность массива пачками, состав тот же
    // (idsSame=true), а выбранная строка исчезала между кликом по ней и кликом по «Применить».
    const before = stepsShapeSignature(steps('a', 'b', 'c'))
    expect(shouldResetPendingSelection(before, steps('a', 'b', 'c'))).toBe(false)
  })

  test('новая правка обрезала хвост redo — выбор сбрасывается', () => {
    const before = stepsShapeSignature(steps('a', 'b', 'c'))
    expect(shouldResetPendingSelection(before, steps('a', 'b', 'd'))).toBe(true)
  })

  test('шаг добавился или исчез — выбор сбрасывается', () => {
    const before = stepsShapeSignature(steps('a', 'b'))
    expect(shouldResetPendingSelection(before, steps('a', 'b', 'c'))).toBe(true)
    expect(shouldResetPendingSelection(before, steps('a'))).toBe(true)
  })

  test('порядок шагов важен: перестановка — тоже другая форма', () => {
    const before = stepsShapeSignature(steps('a', 'b'))
    expect(shouldResetPendingSelection(before, steps('b', 'a'))).toBe(true)
  })

  test('пустой журнал и переход к пустому', () => {
    expect(shouldResetPendingSelection(stepsShapeSignature([]), [])).toBe(false)
    expect(shouldResetPendingSelection(stepsShapeSignature(steps('a')), [])).toBe(true)
  })
})
