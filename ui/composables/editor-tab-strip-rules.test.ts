// ЗАМОК ET3.1 (план editor-tabs, ET-D2, ET-D3): ПРАВИЛА ПОЛОСЫ ВКЛАДОК — чистые функции, без стора и без DOM.
//
// Что запирается: пометка играющей вкладки и активной (сравнение путей — как у документа, ET-D1: регистр
// и слэши файл не различают); перетаскивается только вкладка, открытая пользователем (временная вкладка
// играющего файла — нет); ход `moveTab` считается по индексам `userTabs`, а не полосы; сторона указателя
// вставки; подпись вкладки — имя файла.
import { describe, expect, test } from 'bun:test'

import {
  dropIndicatorSide,
  isActiveTab,
  isDraggableTab,
  isPlayingTab,
  planTabDrop,
  tabLabel,
  userTabIndex,
} from './editor-tab-strip-rules'

const A = 'C:/tabs/a.gnaural'
const B = 'C:/tabs/b.gnaural'
const C = 'C:/tabs/c.gnaural'
/** Временная вкладка файла, который играет по запуску другого окна: в полосе есть, среди открытых нет. */
const TEMP = 'C:/runtime/other-window.gnaural'
const user = [{ path: A }, { path: B }, { path: C }]

describe('ET3.1: пометки вкладки', () => {
  test('играющая — по пути файла, который звучит; ничего не звучит — не помечена никто', () => {
    expect(isPlayingTab(B, B)).toBe(true)
    expect(isPlayingTab(A, B)).toBe(false)
    expect(isPlayingTab(A, null)).toBe(false)
  })

  test('сравнение путей — как у документа: регистр и слэши не делают другой файл', () => {
    expect(isPlayingTab('c:\\TABS\\B.gnaural', B)).toBe(true)
    expect(isActiveTab('c:\\TABS\\B.gnaural', B)).toBe(true)
    expect(isActiveTab(A, B)).toBe(false)
  })

  test('вкладок нет (активной нет) — не активна никакая', () => {
    expect(isActiveTab(A, null)).toBe(false)
  })
})

describe('ET3.1: перетаскивание', () => {
  test('тащится только открытая пользователем; временная вкладка играющего файла — нет', () => {
    expect(isDraggableTab(A, user)).toBe(true)
    expect(isDraggableTab('c:/TABS/A.gnaural', user)).toBe(true)
    expect(isDraggableTab(TEMP, user)).toBe(false)
    expect(userTabIndex(C, user)).toBe(2)
    expect(userTabIndex(TEMP, user)).toBe(-1)
  })

  test('бросок: индексы считаются по открытым пользователем (вправо — на место цели, влево — тоже)', () => {
    expect(planTabDrop(A, C, user)).toEqual({ from: 0, to: 2 })
    expect(planTabDrop(C, A, user)).toEqual({ from: 2, to: 0 })
    expect(planTabDrop(B, A, user)).toEqual({ from: 1, to: 0 })
  })

  test('бросок на себя, из/на временную вкладку, из/на неизвестный путь — хода нет', () => {
    expect(planTabDrop(A, A, user)).toBeNull()
    expect(planTabDrop(A, 'c:/tabs/A.gnaural', user)).toBeNull()
    expect(planTabDrop(TEMP, A, user)).toBeNull()
    expect(planTabDrop(A, TEMP, user)).toBeNull()
    expect(planTabDrop('C:/nowhere.gnaural', A, user)).toBeNull()
    expect(planTabDrop(A, B, [])).toBeNull()
  })

  test('результат хода применим как есть: moveTab(from, to) ставит вкладку на место цели', () => {
    // Модель `audio.moveTab`: splice(from, 1) и splice(to, 0, moved) — тот же порядок, что обещает указатель.
    const apply = (aPaths: string[], aMove: { from: number; to: number }): string[] => {
      const next = [...aPaths]
      const [moved] = next.splice(aMove.from, 1)
      next.splice(aMove.to, 0, moved!)
      return next
    }
    expect(apply([A, B, C], planTabDrop(A, C, user)!)).toEqual([B, C, A])
    expect(apply([A, B, C], planTabDrop(C, A, user)!)).toEqual([C, A, B])
    expect(apply([A, B, C], planTabDrop(B, A, user)!)).toEqual([B, A, C])
  })

  test('сторона указателя: тащим вправо — после цели, влево — перед; бросать некуда — нет указателя', () => {
    expect(dropIndicatorSide(A, C, user)).toBe('after')
    expect(dropIndicatorSide(C, A, user)).toBe('before')
    expect(dropIndicatorSide(A, A, user)).toBeNull()
    expect(dropIndicatorSide(A, TEMP, user)).toBeNull()
    expect(dropIndicatorSide(null, A, user)).toBeNull()
  })
})

describe('ET3.1: подпись вкладки', () => {
  test('имя файла — последний сегмент, слэши обоих видов', () => {
    expect(tabLabel('C:/tabs/a.gnaural')).toBe('a.gnaural')
    expect(tabLabel('C:\\tabs\\sub dir\\b.gnaural')).toBe('b.gnaural')
    expect(tabLabel('plain.wav')).toBe('plain.wav')
  })
})
