// ЗАМОК pcm-viz PCV3.2 (PCV-D10, PCV-D18, владелец п. 14) — перетаскивание блока партитуры на НАСТОЯЩЕМ слое дорожек.
//
// «Правка в партитуре: перетаскивание блока по времени двигает точку запуска — существующая операция `setPointTime`
// с её ограничениями соседей и тем же журналом правок; других правок в партитуре нет.» Жест — `createScoreDrag`
// (pcm-score.ts), тот же код, что зовёт OverallScoreView.vue; здесь он ходит по настоящему `useGtrackLanes`.
// Что запирается:
//   * пока указатель идёт, модель двигается сразу (живое значение), зажатая соседями; шага журнала ещё нет;
//   * отпускание — ровно ОДИН шаг журнала; Ctrl+Z (`undoEdit`) возвращает исходное время;
//   * обрыв жеста (pointercancel, Esc) — исходное время и закрытие правки: шага нет, транзакция не осталась открытой;
//   * клик без сдвига и «ушёл и вернулся» шагов не дают.
// Слой дорожек — СВОЙ экземпляр в своём effectScope (образец — live-field-edit.test.ts): общий синглтон приходит в
// файл с моделью соседа. Пути файла нет: журнал на сервер и запись файла здесь не участвуют.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { GTRACK_DRAG_THRESHOLD_PX } from './gtrack-plot-margins'
import { createScoreDrag } from './pcm-score'
import { useGtrackLanes } from './use-gtrack-lanes'

const entry = (startSec: number, endSec: number): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: 0, baseFreqEnd: 0,
  beatFreqHalfStart: 0, beatFreqHalfEnd: 0,
  volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
})

/** Один PCM-голос, точки 0, 10, 20, 30, 40 (+ замыкающая цикличного формата на 60). */
const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 10), entry(10, 20), entry(20, 30), entry(30, 40), entry(40, 60)]
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 60, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{
      id: 7, type: 'pcm', typeIndex: 2, description: 'clip.wav',
      hidden: false, muted: false, mono: false, color: null, audioFilePath: 'C:\\clips\\clip.wav',
      totalDurationSec: 60, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData
}
const V = 7
const REF = { voiceId: V, pointIndex: 2 } // the point at 20 s
const WIN = { startSec: 0, endSec: 60 }
const PLOT_W = 60 // 1 px = 1 s

describe('PCV3.2: перетаскивание блока партитуры — слой дорожек', () => {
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
    return { g, stop: () => scope.stop() }
  }
  type Layer = Awaited<ReturnType<typeof harness>>['g']
  const times = (g: Layer): number[] => g.voices.value[0]!.points.map((p) => p.timeSec)
  const T = GTRACK_DRAG_THRESHOLD_PX

  test('контроль: блок — PCM-голос, точка 2 на 20 с, шагов журнала нет', async () => {
    const { g, stop } = await harness()
    expect(g.voices.value[0]!.typeIndex).toBe(2)
    expect(times(g)).toEqual([0, 10, 20, 30, 40, 60])
    expect(g.undoSteps.value).toHaveLength(0)
    stop()
  })

  test('тяга: модель двигается сразу и зажата соседями, шага нет; отпускание — один шаг; Ctrl+Z возвращает время', async () => {
    const { g, stop } = await harness()
    const drag = createScoreDrag(g, REF, 20, PLOT_W, WIN)
    expect(drag.move(5, 0)).toBe(true)
    expect(times(g)[2]).toBe(25) // видно в модели до отпускания
    expect(g.undoSteps.value).toHaveLength(0) // правка открыта — шага ещё нет
    expect(drag.move(30, 0)).toBe(true) // 50 с — за соседом (30 с)
    expect(times(g)[2]).toBe(30) // зажим между соседями, порядок точек цел
    expect(drag.move(-15, 0)).toBe(true) // 5 с — перед предыдущей (10 с)
    expect(times(g)[2]).toBe(10)
    expect(drag.move(8, 0)).toBe(true)
    expect(times(g)[2]).toBe(28) // итог зависит только от последнего положения
    expect(drag.end(8)).toBe('drag')
    expect(times(g)).toEqual([0, 10, 28, 30, 40, 60])
    expect(g.undoSteps.value).toHaveLength(1) // ровно ОДИН шаг на всю тягу
    expect(g.settleLiveEdit()).toBe(false) // и правка закрыта

    expect(g.undoEdit()).toBe(true)
    expect(times(g)).toEqual([0, 10, 20, 30, 40, 60]) // Ctrl+Z вернул время
    expect(g.canUndo.value).toBe(false) // шаг один, и он снят
    expect(g.canRedo.value).toBe(true)
    stop()
  })

  test('обрыв жеста: исходное время живым значением и закрытие — шага нет, транзакция не осталась', async () => {
    const { g, stop } = await harness()
    const drag = createScoreDrag(g, REF, 20, PLOT_W, WIN)
    drag.move(7, 0)
    expect(times(g)[2]).toBe(27)
    drag.cancel()
    expect(times(g)).toEqual([0, 10, 20, 30, 40, 60])
    expect(g.undoSteps.value).toHaveLength(0)
    expect(g.canUndo.value).toBe(false)
    expect(g.settleLiveEdit()).toBe(false) // правка закрыта, открытой транзакции нет
    // Слой дорожек после обрыва работает: следующая правка проходит и даёт свой шаг.
    expect(g.setPointTime(REF, 22)).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('клик без сдвига и «ушёл и вернулся» шагов не дают', async () => {
    const { g, stop } = await harness()
    const click = createScoreDrag(g, REF, 20, PLOT_W, WIN)
    expect(click.move(T - 1, 0)).toBe(false)
    expect(click.end(T - 1)).toBe('click')
    expect(times(g)[2]).toBe(20)
    expect(g.undoSteps.value).toHaveLength(0)

    const there = createScoreDrag(g, REF, 20, PLOT_W, WIN)
    there.move(6, 0)
    expect(times(g)[2]).toBe(26)
    there.move(0.5, 0) // обратно, почти к прежнему положению
    expect(there.end(0)).toBe('drag') // отпустил ровно в исходном
    expect(times(g)[2]).toBe(20)
    expect(g.undoSteps.value).toHaveLength(0) // возврат к прежнему значению шага не даёт
    stop()
  })

  test('тяга по другому окну: пиксели считаются от окна графиков, а не от длины расписания', async () => {
    const { g, stop } = await harness()
    // Окно 15..25 с на 100 px: 10 px = 1 с.
    const drag = createScoreDrag(g, REF, 20, 100, { startSec: 15, endSec: 25 })
    drag.move(20, 0)
    expect(times(g)[2]).toBe(22)
    drag.end(20)
    expect(times(g)[2]).toBe(22)
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })
})
