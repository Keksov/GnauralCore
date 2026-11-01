// ЗАМОК pcm-viz PCV3.8 (PCV-D22, владелец пп. 19–20): Ctrl+стрелки двигают выделенные точки.
//
// Что запирается в слое дорожек (геометрия «пиксель → время/значение» — у графика, её держит проба):
//   * одна выделенная точка: шаг — живая правка, значение видно сразу, шага журнала нет до отпускания Ctrl
//     (settleLiveEdit), потом — ровно один; Ctrl+Z возвращает всё перемещение;
//   * каждое нажатие несёт ПОЛНОЕ смещение от начала удержания (правка считается от состояния до неё): три шага
//     по +1 с дают +3 с, а не +6;
//   * группа (≥ 2 выделенных) двигается блоком с общими Δвремени и Δзначения и с зажимом по невыделенным соседям;
//   * без значения (полоса клипов, партитура: оси значения нет) — двигается только время;
//   * другой жест во время удержания закрывает правку сам (тяга мышью).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { useGtrackLanes } from './use-gtrack-lanes'

const entry = (startSec: number, endSec: number, base: number): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: base, baseFreqEnd: base,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
})
/** Один голос, точки 0, 10, 20, 30, 40 (+ замыкающая); база растёт: 100, 110, 120, 130, 140. */
const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 10, 100), entry(10, 20, 110), entry(20, 30, 120), entry(30, 40, 130), entry(40, 60, 140)]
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

describe('PCV-D22: сдвиг выделения (слой дорожек)', () => {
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
  const pts = (g: Awaited<ReturnType<typeof harness>>['g']) => g.voices.value[0]!.points.map((p) => [p.timeSec, p.baseFreq])

  test('одна точка: шаги видны сразу, полное смещение от начала, отпускание Ctrl — один шаг, Ctrl+Z — всё', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 2 })
    const t = g.nudgeTargets()!
    expect(t).toEqual({ anchor: { voiceId: V, pointIndex: 2 }, group: false })
    for (const k of [1, 2, 3]) g.nudgeSelection(t.anchor, t.group, 20 + k, 120 + 2 * k, 'base')
    expect(pts(g)[2]).toEqual([23, 126]) // не 26/132: каждый шаг — от состояния до правки
    expect(g.canUndo.value).toBe(false)
    expect(g.liveEditKey()).toBe('nudge')
    g.settleLiveEdit()
    expect(g.undoSteps.value).toHaveLength(1)
    expect(g.undoEdit()).toBe(true)
    expect(pts(g)[2]).toEqual([20, 120])
    stop()
  })

  // Проба PCV3.8 поймала: Ctrl-клик кладёт вершину в множественное выделение ОДНОЙ точкой (обычного выделения у
  // неё нет), а одиночный сдвиг в режиме «перескок» сносил всё выделение голоса (GT3.15) — второе нажатие стрелки
  // уже не находило цели, и удержание двигало точку на один пиксель.
  test('Ctrl-клик (выделение из одной точки): цель переживает каждый шаг, и перескок тоже', async () => {
    const { g, stop } = await harness()
    g.setPointDragMode('crossover')
    g.toggleMultiSelect(V, 2)
    for (const k of [1, 2, 3]) {
      const t = g.nudgeTargets()!
      expect(t).toEqual({ anchor: { voiceId: V, pointIndex: 2 }, group: false })
      g.nudgeSelection(t.anchor, t.group, 20 + k, 120, 'base')
    }
    // Перескок через соседа 3 (t = 30): точка — теперь индекс 3, выделение и якорь — за ней.
    g.nudgeSelection({ voiceId: V, pointIndex: 2 }, false, 33, 120, 'base')
    expect([...g.multiSelection.value]).toEqual([`${V}:3`])
    expect(g.nudgeTargets()).toEqual({ anchor: { voiceId: V, pointIndex: 3 }, group: false })
    expect(pts(g)[3]).toEqual([33, 120])
    // Следующее нажатие после перескока (правка снова считается от состояния ДО неё, где точка — индекс 2) и
    // обратный перескок: цель на месте, сдвигается та же точка.
    g.nudgeSelection(g.nudgeTargets()!.anchor, false, 34, 120, 'base')
    expect(g.nudgeTargets()).toEqual({ anchor: { voiceId: V, pointIndex: 3 }, group: false })
    expect(pts(g)[3]).toEqual([34, 120])
    g.nudgeSelection(g.nudgeTargets()!.anchor, false, 25, 121, 'base')
    expect(g.nudgeTargets()).toEqual({ anchor: { voiceId: V, pointIndex: 2 }, group: false })
    expect(pts(g).slice(2, 4)).toEqual([[25, 121], [30, 130]])
    g.settleLiveEdit()
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('группа: Δвремени и Δзначения общие, зажим — по невыделенному соседу', async () => {
    const { g, stop } = await harness()
    g.toggleMultiSelect(V, 1)
    g.toggleMultiSelect(V, 2)
    const t = g.nudgeTargets()!
    expect(t).toEqual({ anchor: { voiceId: V, pointIndex: 2 }, group: true }) // якорь — последняя Ctrl-щёлкнутая
    g.nudgeSelection(t.anchor, t.group, 23, 125, 'base')
    expect(pts(g).slice(1, 3)).toEqual([[13, 115], [23, 125]])
    // Дальше соседа 3 (t = 30) группа не уходит: Δt зажат 30 − 20 = 10.
    g.nudgeSelection(t.anchor, t.group, 45, 125, 'base')
    expect(pts(g).slice(1, 4)).toEqual([[20, 115], [30, 125], [30, 130]])
    g.settleLiveEdit()
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('без значения (оси значения нет) — двигается только время', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 1 })
    const t = g.nudgeTargets()!
    g.nudgeSelection(t.anchor, t.group, 12.5, null, 'volume')
    expect(pts(g)[1]).toEqual([12.5, 110])
    expect(g.voices.value[0]!.points[1]!.volL).toBe(0.5)
    g.settleLiveEdit()
    stop()
  })

  test('тяга мышью во время удержания Ctrl закрывает правку сама — два шага, оба отменяемы', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 2 })
    const t = g.nudgeTargets()!
    g.nudgeSelection(t.anchor, t.group, 22, 120, 'base')
    expect(g.beginPointDrag({ voiceId: V, pointIndex: 3 })).toBe(true)
    expect(g.undoSteps.value).toHaveLength(1)
    g.dragPoint({ voiceId: V, pointIndex: 3 }, 33, 130, 'base')
    g.endPointDrag()
    expect(g.undoSteps.value).toHaveLength(2)
    expect(pts(g).slice(2, 4)).toEqual([[22, 120], [33, 130]])
    stop()
  })

  test('выделения нет — двигать нечего', async () => {
    const { g, stop } = await harness()
    expect(g.nudgeTargets()).toBeNull()
    stop()
  })
})
