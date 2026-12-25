// gnauralcore-audit-fixes GAF4.3 (GAF-D6, GAF-D11): общее окно времени и наведение графиков под дорожками.
import { describe, expect, test } from 'bun:test'
import { createApp, ref } from 'vue'
import { useGraphHover, useLaunchHover, useSharedTimeView, type LaunchRef } from './graph-hover'
import type { TimeWindow } from './spectrogram-viewport'

const at = (aX: number, aY = 0): PointerEvent => ({ offsetX: aX, offsetY: aY, clientX: aX + 100, clientY: aY + 200 }) as PointerEvent

describe('useSharedTimeView', () => {
  test('общее окно, а пока его нет — вся длительность, взятая на момент вызова', () => {
    const view = ref<TimeWindow | null>(null)
    let duration = 30
    const app = createApp({})
    app.provide('spectrogramShared', { view })
    const time = app.runWithContext(() => useSharedTimeView(() => duration))
    expect(time.sharedView()).toBeNull()
    expect(time.currentView()).toEqual({ startSec: 0, endSec: 30 })
    duration = 45
    expect(time.currentView()).toEqual({ startSec: 0, endSec: 45 })
    view.value = { startSec: 5, endSec: 7 }
    expect(time.sharedView()).toEqual({ startSec: 5, endSec: 7 })
    expect(time.currentView()).toEqual({ startSec: 5, endSec: 7 })
  })

  test('без хозяина окна — вся длительность', () => {
    const time = createApp({}).runWithContext(() => useSharedTimeView(() => 12))
    expect(time.sharedView() ?? null).toBeNull()
    expect(time.currentView()).toEqual({ startSec: 0, endSec: 12 })
  })
})

describe('useGraphHover', () => {
  test('попадание и место подсказки ставятся вместе и вместе снимаются', () => {
    const h = useGraphHover((aEvent) => (aEvent.offsetX < 10 ? { id: aEvent.offsetX } : null))
    h.onPointerMove(at(3, 4))
    expect(h.hover.value).toEqual({ id: 3 })
    expect(h.hoverPos.value).toEqual({ x: 103, y: 204 })
    h.onPointerMove(at(50))
    expect([h.hover.value, h.hoverPos.value]).toEqual([null, null])
    h.onPointerMove(at(5))
    h.onPointerLeave()
    expect([h.hover.value, h.hoverPos.value]).toEqual([null, null])
  })
})

describe('useLaunchHover', () => {
  // Слева от 10 — поле имён, до 50 — блок запуска 7/1, дальше пусто.
  const hit = (aEvent: PointerEvent): LaunchRef | null => (aEvent.offsetX >= 10 && aEvent.offsetX < 50 ? { voiceId: 7, pointIndex: 1 } : null)
  const names = (aEvent: PointerEvent): readonly string[] | null => (aEvent.offsetX < 10 ? ['длинное имя'] : null)

  test('блок: попадание; тот же блок — тот же объект, место подсказки едет за указателем', () => {
    const h = useLaunchHover(hit, names)
    h.hoverMove(at(20))
    const first = h.hover.value
    expect(first).toEqual({ voiceId: 7, pointIndex: 1 })
    h.hoverMove(at(30))
    expect(h.hover.value).toBe(first)
    expect(h.hoverPos.value).toEqual({ x: 130, y: 200 })
    expect(h.hoverNameLines.value).toBeNull()
  })

  test('другая точка того же голоса — новое попадание', () => {
    const h = useLaunchHover((aEvent) => ({ voiceId: 7, pointIndex: aEvent.offsetX }), names)
    h.hoverMove(at(1))
    h.hoverMove(at(2))
    expect(h.hover.value).toEqual({ voiceId: 7, pointIndex: 2 })
  })

  test('обрезанное имя: строки имени и место; поверх блока имя не спрашивают', () => {
    let asked = 0
    const h = useLaunchHover(hit, (aEvent) => { asked += 1; return names(aEvent) })
    h.hoverMove(at(20))
    expect(asked).toBe(0)
    h.hoverMove(at(5))
    expect([h.hover.value, h.hoverNameLines.value]).toEqual([null, ['длинное имя']])
    expect(h.hoverPos.value).toEqual({ x: 105, y: 200 })
    h.hoverMove(at(20))
    expect(h.hoverNameLines.value).toBeNull()
  })

  test('пустое место и уход указателя снимают всё', () => {
    const h = useLaunchHover(hit, names)
    h.hoverMove(at(5))
    h.hoverMove(at(80))
    expect([h.hover.value, h.hoverNameLines.value, h.hoverPos.value]).toEqual([null, null, null])
    h.hoverMove(at(5))
    h.onPointerLeave()
    expect([h.hover.value, h.hoverNameLines.value, h.hoverPos.value]).toEqual([null, null, null])
  })
})
