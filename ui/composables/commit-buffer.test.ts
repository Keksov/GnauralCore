// SPC2.1: инварианты общего буфера полей (QA-I12 «фиксация по blur или Enter, и только так»).
// Каждый тест здесь оплачен находкой: F-0002 (устаревший слушатель и повторный коммит),
// F-0027/VNC3.1 (перестройка модели стирала набор), TD3.3 (второй коммит после отмены).
import { describe, expect, test } from 'bun:test'

import { useCommitBuffers } from './commit-buffer'

/** Модель поверх обычной Map — «модель» тестов, которую можно двигать под буфером. */
const modelOf = (aModel: Map<string, string>) => (aKey: string): string | undefined => aModel.get(aKey)

describe('useCommitBuffers', () => {
  test('набор живёт в буфере: показывается набранное, модель не трогается', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'нов')
    expect(bufs.display('title')).toBe('нов')
    expect(model.get('title')).toBe('старое') // ни одного шага: фиксации ещё не было
    expect(bufs.isDirty('title')).toBe(true)
  })

  test('фиксация отдаёт набранное РОВНО один раз (Enter, следом blur — один коммит)', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'новое')
    expect(bufs.commit('title')).toBe('новое')
    expect(bufs.commit('title')).toBeNull() // TD3.3: второй коммит того же набора не рождает шага
    expect(bufs.isDirty('title')).toBe(false)
  })

  test('набранное, совпавшее с моделью, шага не рождает', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'старое')
    expect(bufs.commit('title')).toBeNull()
  })

  test('фиксация без набора — no-op', () => {
    const bufs = useCommitBuffers(modelOf(new Map([['title', 'старое']])))
    expect(bufs.commit('title')).toBeNull()
    expect(bufs.display('title')).toBe('старое')
  })

  test('перестройка модели с НЕИЗМЕНИВШИМСЯ значением не топит набор (VNC-D3, F-0027)', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'набранное')
    bufs.reseed() // post-save перезагрузка вернула то же значение
    expect(bufs.display('title')).toBe('набранное')
    expect(bufs.commit('title')).toBe('набранное')
  })

  test('модель ДВИНУЛАСЬ под буфером (undo/redo/чужая правка) — поле показывает правду модели', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'набранное')
    model.set('title', 'из отмены')
    bufs.reseed()
    expect(bufs.display('title')).toBe('из отмены')
    expect(bufs.commit('title')).toBeNull() // буфера больше нет — фиксировать нечего
  })

  test('отработавший буфер уходит с пересевом, а не держит устаревший черновик', () => {
    const model = new Map([['title', 'старое']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'новое')
    const applied = bufs.commit('title')
    model.set('title', applied as string) // правка доехала до модели
    bufs.reseed()
    expect(bufs.display('title')).toBe('новое')
    expect(bufs.isDirty('title')).toBe(false)
  })

  test('поле исчезло (голос удалён, файл закрыт) — фиксировать некуда', () => {
    const model = new Map([['voice-7', 'бас']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('voice-7', 'бас 2')
    model.delete('voice-7')
    expect(bufs.commit('voice-7')).toBeNull()
    bufs.reseed()
    expect(bufs.display('voice-7')).toBe('')
  })

  test('commitAll отдаёт все незафиксированные поля по одному разу (уход с поверхности, QA-I23)', () => {
    const model = new Map([['title', 'т'], ['author', 'а'], ['loops', '1']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('title', 'новое имя')
    bufs.input('author', 'а') // совпало с моделью — в коммит не попадает
    bufs.input('loops', '3')
    expect(bufs.commitAll()).toEqual([{ key: 'title', value: 'новое имя' }, { key: 'loops', value: '3' }])
    expect(bufs.commitAll()).toEqual([]) // всё уже отработало
  })

  test('значение хранится строкой — разбор числового поля делает вызывающий на фиксации', () => {
    const bufs = useCommitBuffers(modelOf(new Map([['loops', '1']])))

    bufs.input('loops', 12)
    expect(bufs.display('loops')).toBe('12')
    bufs.input('loops', null) // очистка поля
    expect(bufs.display('loops')).toBe('')
    expect(bufs.commit('loops')).toBe('')
  })

  test('ключ адресует поле, а не объект: буферы соседних полей независимы (F-0002)', () => {
    const model = new Map([['volL', '1'], ['volR', '1']])
    const bufs = useCommitBuffers(modelOf(model))

    bufs.input('volL', '0.5')
    expect(bufs.display('volR')).toBe('1')
    expect(bufs.commit('volR')).toBeNull()
    expect(bufs.commit('volL')).toBe('0.5')
  })
})
