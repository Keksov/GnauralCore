// Замок F-0028 (план channel-height-persist, CH2.2): сохранённые высоты каналов общих графиков
// гибли на старте окна — immediate-watch срабатывал при транзиентном счётчике каналов 1 (анализа
// с сервера ещё нет) и обрезал прочитанные из localStorage [170,110] до [170]; добор после
// прихода анализа размножал уцелевшее до [170,170]. След подтверждён инструментально (CH1.1).
//
// Проверки 1 и 2 показаны красными на старой арифметике (обрезка при cur.length !== aCount) до
// применения починки — они падают именно на ней, а не проходят сами собой.
import { describe, expect, test } from 'bun:test'

import { syncChannelHeights } from './channel-heights'

const DEF = 170
const clamp = (aValue: number): number => Math.min(Math.max(aValue, 60), 400)

describe('syncChannelHeights (F-0028, CH-D1/CH-D8)', () => {
  test('транзиент старта 2 → 1 → 2 не теряет высоту второго канала', () => {
    // Старт окна: в хранилище [170,110], счётчик каналов временно 1, потом приезжает анализ (2).
    const stored = [170, 110]
    const atCountOne = syncChannelHeights(stored, 1, DEF, clamp)
    expect(syncChannelHeights(atCountOne, 2, DEF, clamp)).toEqual([170, 110])
  })

  test('на транзиенте возвращается ТА ЖЕ ссылка — deep-watch не просыпается, записей в хранилище нет (CH-D8)', () => {
    const stored = [170, 110]
    expect(syncChannelHeights(stored, 1, DEF, clamp)).toBe(stored)
    // И при точном совпадении длины тоже: никакой подмены массива без нужды.
    expect(syncChannelHeights(stored, 2, DEF, clamp)).toBe(stored)
  })

  test('рост числа каналов добирает из cur[0], а не из дефолта', () => {
    expect(syncChannelHeights([110], 2, DEF, clamp)).toEqual([110, 110])
  })

  test('пустое хранилище добирается дефолтом', () => {
    expect(syncChannelHeights([], 2, DEF, clamp)).toEqual([DEF, DEF])
  })

  test('кламп применяется к ДОБАВЛЯЕМОМУ: base вне диапазона зажимается, существующие не трогаются', () => {
    expect(syncChannelHeights([500], 2, DEF, clamp)).toEqual([500, 400])
  })

  test('вход не мутируется: добор идёт в копию', () => {
    const stored = [110]
    const next = syncChannelHeights(stored, 3, DEF, clamp)
    expect(next).toEqual([110, 110, 110])
    expect(stored).toEqual([110])
    expect(next).not.toBe(stored)
  })
})
