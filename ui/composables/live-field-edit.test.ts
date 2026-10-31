// ЗАМОК pcm-viz PCV2.12 (PCV-D18, владелец п. 15): «клип на графике должен сразу изменять свою позицию,
// а не дожидаться, когда фокус покинет редактор времени. Кстати, это правило нужно применять и при
// редактировании точек на графике».
//
// Что запирается — три этажа одного правила:
//   * модель (`GTrackModel.liveEdit` / `settleLiveEdit`): значение поля видно в модели до конца правки,
//     конец — ровно один шаг журнала, итог зависит только от последнего значения («12» через «1» —
//     то же, что сразу «12»), возврат к прежнему шага не даёт, любой другой жест, отмена и повтор сначала
//     закрывают правку, а транзакцию тяги живое значение не трогает;
//   * слой дорожек (`applyPointEdit` / `setPointTime` / `setMultiplePointValues` с `live`,
//     `settleLiveEdit`): форма адресует точку, с которой начался ввод, даже когда перескок соседей
//     переставил выделение; отмена сразу после ввода снимает введённое, а не отказывает молча; тяга
//     закрывает правку поля сама;
//   * буфер таблицы (`reconcileTableRows` с `aKeep`): строка, в которую вводят, своё значение из модели
//     обратно не получает — иначе зажатое соседями «1» съело бы следующую цифру.
//
// Слой дорожек — СВОЙ экземпляр в своём effectScope, как в reset-initial-clear-history.test.ts: общий
// синглтон приходит в файл с моделью соседа. Пути файла нет (`pathRef` = null): журнал на сервер и запись
// файла здесь не участвуют — предмет замка в памяти.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { GTrackModel } from './gtrack-model'
import { reconcileTableRows, type PointTableGroup } from './point-inspector-model'
import { useGtrackLanes } from './use-gtrack-lanes'

const entry = (startSec: number, endSec: number, base = 200): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: base, baseFreqEnd: base,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
})

/** Один голос, точки 0, 10, 20, 30, 40 (+ замыкающая цикличного формата). */
const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 10), entry(10, 20), entry(20, 30), entry(30, 40), entry(40, 60)]
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 60, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{
      id: 7, type: 'binaural', typeIndex: 0, description: 'voice',
      hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
      totalDurationSec: 60, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData
}
const V = 7
const times = (aModel: { schedule: { voices: readonly { points: readonly { timeSec: number }[] }[] } }): number[] =>
  aModel.schedule.voices[0]!.points.map((p) => p.timeSec)

describe('PCV-D18: GTrackModel.liveEdit', () => {
  test('значение видно в модели до конца правки, конец — ровно один шаг', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 23))
    expect(times(m)[2]).toBe(23)
    expect(m.historySteps).toHaveLength(0) // шага ещё нет — правка открыта
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 24))
    expect(times(m)[2]).toBe(24)
    expect(m.settleLiveEdit()).toBe(true)
    expect(m.historySteps).toHaveLength(1)
    expect(m.historySteps[0]!.kind).toBe('point-move')
    expect(m.liveEditKey).toBeNull()
    expect(m.inTransaction).toBe(false)
  })

  test('«12» через «1» — то же, что сразу «12»: значение применяется к состоянию ДО правки', () => {
    const direct = new GTrackModel(schedule())
    direct.edit(() => direct.movePointCrossing(V, 2, 12), 'point-edit')

    const typed = new GTrackModel(schedule())
    let index = -1
    // «1» уводит точку 2 (t=20) за точку 1 (t=10) — перескок переставляет порядок.
    typed.liveEdit('f', 'point-edit', () => { index = typed.movePointCrossing(V, 2, 1) })
    expect(index).toBe(1)
    typed.liveEdit('f', 'point-edit', () => { index = typed.movePointCrossing(V, 2, 12) })
    expect(index).toBe(2) // от состояния до правки: 12 соседа не перескакивает
    typed.settleLiveEdit()

    expect(times(typed)).toEqual(times(direct))
    expect(typed.historySteps).toHaveLength(1)
  })

  test('возврат к прежнему значению — шага нет', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 25))
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 20))
    m.settleLiveEdit()
    expect(m.historySteps).toHaveLength(0)
    expect(times(m)[2]).toBe(20)
  })

  test('другой жест сначала закрывает правку поля: два шага, оба отменяемы', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 23))
    m.edit(() => m.movePoint(V, 3, 33), 'point-move')
    expect(m.historySteps).toHaveLength(2)
    expect(times(m).slice(2, 4)).toEqual([23, 33])
  })

  test('другое поле закрывает правку прежнего', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('a', 'point-move', () => m.movePoint(V, 2, 23))
    m.liveEdit('b', 'point-move', () => m.movePoint(V, 3, 33))
    expect(m.historySteps).toHaveLength(1)
    expect(m.liveEditKey).toBe('b')
    m.settleLiveEdit()
    expect(m.historySteps).toHaveLength(2)
  })

  test('отмена сразу после ввода снимает введённое (а не бросает), повтор возвращает', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 23))
    expect(m.undo()).toBe(true)
    expect(times(m)[2]).toBe(20)
    expect(m.redo()).toBe(true)
    expect(times(m)[2]).toBe(23)
  })

  test('транзакцию тяги живое значение не трогает', () => {
    const m = new GTrackModel(schedule())
    m.beginEdit('point-move')
    m.movePoint(V, 2, 22)
    expect(() => m.liveEdit('f', 'point-edit', () => m.movePoint(V, 3, 33))).toThrow()
    expect(times(m)[2]).toBe(22) // тяга цела
    m.commitEdit()
    expect(m.historySteps).toHaveLength(1)
  })

  test('сбой мутатора откатывает правку целиком и не оставляет её открытой', () => {
    const m = new GTrackModel(schedule())
    m.liveEdit('f', 'point-move', () => m.movePoint(V, 2, 23))
    expect(() => m.liveEdit('f', 'point-move', () => { throw new Error('boom') })).toThrow('boom')
    expect(m.inTransaction).toBe(false)
    expect(m.liveEditKey).toBeNull()
    expect(times(m)[2]).toBe(20)
  })
})

describe('PCV-D18: слой дорожек', () => {
  const originalFetch = globalThis.fetch
  const originalInfo = console.info
  const originalWarn = console.warn
  beforeAll(() => {
    console.info = () => { /* синглтоны говорливы */ }
    console.warn = () => { /* без сервера транспорты деградируют — не предмет замка */ }
    globalThis.fetch = (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
    console.info = originalInfo
    console.warn = originalWarn
  })

  const harness = async () => {
    setActivePinia(createPinia())
    const scheduleRef = ref<GnauralScheduleData | null>(null)
    const pathRef = ref<string | null>(null)
    const scope = effectScope(true)
    const g = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
    scheduleRef.value = schedule()
    await nextTick()
    if (g.voices.value.length !== 1) throw new Error('модель не построилась')
    const laneId = g.lanes.value[0]?.id ?? 0
    return { g, laneId, stop: () => scope.stop() }
  }
  const voiceTimes = (g: Awaited<ReturnType<typeof harness>>['g']): number[] => g.voices.value[0]!.points.map((p) => p.timeSec)
  const patch = { baseFreq: 200, beatFreqHalf: 5, volL: 1, volR: 1 }

  test('форма: ввод виден на графике до ухода фокуса, уход — один шаг, адрес — точка начала ввода', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 2 })
    expect(g.applyPointEdit({ voiceId: V, pointIndex: 2 }, { timeSec: 1, ...patch }, true)).toBe(true)
    expect(voiceTimes(g)[1]).toBe(1) // перескок: точка ушла за соседа
    expect(g.selection.value?.pointIndex).toBe(1) // выделение поехало за ней
    expect(g.canUndo.value).toBe(false) // шага ещё нет
    // Форма шлёт адрес из ЦЕЛИ (сейчас — индекс 1), но правка обязана остаться на точке начала ввода.
    expect(g.applyPointEdit({ voiceId: V, pointIndex: 1 }, { timeSec: 12, ...patch }, true)).toBe(true)
    expect(voiceTimes(g)).toEqual([0, 10, 12, 30, 40, 60])
    expect(g.applyPointEdit({ voiceId: V, pointIndex: 2 }, { timeSec: 12, ...patch })).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1)
    expect(g.selection.value?.pointIndex).toBe(2)
    stop()
  })

  test('Ctrl+Z сразу после ввода снимает введённое (раньше отказ при открытой транзакции был молчаливым)', async () => {
    const { g, stop } = await harness()
    g.setPointTime({ voiceId: V, pointIndex: 2 }, 23, true)
    expect(g.undoEdit()).toBe(true)
    expect(voiceTimes(g)[2]).toBe(20)
    expect(g.canRedo.value).toBe(true)
    stop()
  })

  test('таблица: время зажато соседями и при вводе; конец — settleLiveEdit, один шаг', async () => {
    const { g, stop } = await harness()
    g.setPointTime({ voiceId: V, pointIndex: 2 }, 35, true)
    expect(voiceTimes(g)[2]).toBe(30) // зажим между соседями, как на коммите
    g.setPointTime({ voiceId: V, pointIndex: 2 }, 27, true)
    expect(voiceTimes(g)[2]).toBe(27)
    expect(g.settleLiveEdit()).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1)
    expect(g.settleLiveEdit()).toBe(false) // закрывать больше нечего
    stop()
  })

  test('общие поля: каждое значение — от состояния до правки, коммит — один шаг', async () => {
    const { g, stop } = await harness()
    const rows = (aBase: number) => [1, 2].map((i) => ({ ref: { voiceId: V, pointIndex: i }, patch: { ...patch, baseFreq: aBase } }))
    g.setMultiplePointValues(rows(3), true)
    g.setMultiplePointValues(rows(300), true)
    expect(g.voices.value[0]!.points.slice(1, 3).map((p) => p.baseFreq)).toEqual([300, 300])
    expect(g.setMultiplePointValues(rows(310))).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1)
    expect(g.voices.value[0]!.points.slice(1, 3).map((p) => p.baseFreq)).toEqual([310, 310])
    stop()
  })

  test('тяга закрывает правку поля сама, а живое значение во время тяги не принимается', async () => {
    const { g, stop } = await harness()
    g.setPointTime({ voiceId: V, pointIndex: 2 }, 23, true)
    expect(g.beginPointDrag({ voiceId: V, pointIndex: 3 })).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1) // правка поля закрыта шагом ДО тяги
    expect(g.setPointTime({ voiceId: V, pointIndex: 2 }, 24, true)).toBe(false)
    g.endPointDrag()
    expect(voiceTimes(g)[2]).toBe(23)
    stop()
  })
})

describe('PCV-D18: буфер таблицы при вводе', () => {
  const group = (aTime: number): PointTableGroup[] => [{
    voiceId: V, name: 'voice',
    rows: [{ voiceId: V, pointIndex: 2, timeSec: aTime, baseFreq: 200, beatFreq: 10, volL: 1, volR: 1 }],
  }]

  test('строка, в которую вводят, не получает своё значение из модели обратно', () => {
    const seeded = reconcileTableRows([], group(20))
    seeded[0]!.timeSec = 35 // набрано, модель зажала до 30
    const kept = reconcileTableRows(seeded, group(30), true, new Set([`${V}:2`]))
    expect(kept[0]!.timeSec).toBe(35)
    // Без ввода та же смена модели пересевает строку — как и раньше (отмена/повтор видны в таблице).
    const reseeded = reconcileTableRows(seeded, group(30))
    expect(reseeded[0]!.timeSec).toBe(30)
  })
})
