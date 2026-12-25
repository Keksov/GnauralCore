// gnauralcore-audit-fixes GAF4.2 (GAF-D11): линейка времени — одна на графики дорожки, волны и спектра.
import { describe, expect, test } from 'bun:test'
import { drawTimeRulers } from './time-ruler'

interface Tick { readonly x: number; readonly fromY: number; readonly toY: number; readonly lineWidth: number; readonly color: string }
interface Label { readonly text: string; readonly x: number; readonly y: number; readonly baseline: string; readonly align: string; readonly color: string }

function draw(aWin: readonly [number, number], aBelow: boolean, aAbove: boolean, aPlotW = 400): { ticks: Tick[]; labels: Label[] } {
  const ticks: Tick[] = []
  const labels: Label[] = []
  const state = { strokeStyle: '', lineWidth: 0, textBaseline: '', textAlign: '', fillStyle: 'цвет вызывающего' }
  let from = [0, 0]
  let to = [0, 0]
  const ctx = Object.assign(state, {
    beginPath: () => undefined,
    moveTo: (x: number, y: number) => { from = [x, y] },
    lineTo: (x: number, y: number) => { to = [x, y] },
    stroke: () => { expect(to[0]).toBe(from[0]!); ticks.push({ x: from[0]!, fromY: from[1]!, toY: to[1]!, lineWidth: state.lineWidth, color: state.strokeStyle }) },
    fillText: (text: string, x: number, y: number) => { labels.push({ text, x, y, baseline: state.textBaseline, align: state.textAlign, color: state.fillStyle }) },
  })
  drawTimeRulers(ctx as unknown as CanvasRenderingContext2D, 46, 18, aPlotW, 100, aWin[0], aWin[1], aBelow, aAbove)
  return { ticks, labels }
}

describe('линейка времени', () => {
  test('под полем: деления вниз от нижнего края, подпись под большим делением', () => {
    const { ticks, labels } = draw([0, 10], true, false)
    expect(labels.map((l) => l.text)).toEqual(['0s', '2s', '4s', '6s', '8s', '10s'])
    expect(labels.map((l) => l.x)).toEqual([46, 126, 206, 286, 366, 445]) // край — внутри поля
    expect(labels.every((l) => l.y === 125 && l.baseline === 'top' && l.align === 'center')).toBe(true)
    const major = ticks.filter((t) => t.lineWidth === 1.5)
    expect(major.map((t) => t.x)).toEqual(labels.map((l) => l.x))
    expect(major.every((t) => t.fromY === 118 && t.toY === 124)).toBe(true)
    const minor = ticks.filter((t) => t.lineWidth === 1)
    expect(minor.length).toBeGreaterThan(0)
    expect(minor.length + major.length).toBe(ticks.length)
    expect(minor.every((t) => t.fromY === 118 && t.toY === 121)).toBe(true)
    expect(ticks.every((t) => t.color === '#cbd5e1')).toBe(true)
  })

  test('над полем: то же, но вверх от верхнего края', () => {
    const below = draw([0, 10], true, false)
    const above = draw([0, 10], false, true)
    expect(above.ticks.map((t) => t.x)).toEqual(below.ticks.map((t) => t.x))
    expect(above.ticks.filter((t) => t.lineWidth === 1.5).every((t) => t.fromY === 18 && t.toY === 12)).toBe(true)
    expect(above.ticks.filter((t) => t.lineWidth === 1).every((t) => t.fromY === 18 && t.toY === 15)).toBe(true)
    expect(above.labels.map((l) => l.text)).toEqual(below.labels.map((l) => l.text))
    expect(above.labels.every((l) => l.y === 11 && l.baseline === 'bottom')).toBe(true)
  })

  test('обе линейки сразу — сперва нижняя, потом верхняя; ни одной — ничего не рисуется', () => {
    const both = draw([0, 10], true, true)
    const half = both.labels.length / 2
    expect(both.labels.slice(0, half).every((l) => l.baseline === 'top')).toBe(true)
    expect(both.labels.slice(half).every((l) => l.baseline === 'bottom')).toBe(true)
    expect(draw([0, 10], false, false)).toEqual({ ticks: [], labels: [] })
  })

  test('цвет подписи — вызывающего', () => {
    expect(draw([0, 10], true, false).labels.every((l) => l.color === 'цвет вызывающего')).toBe(true)
  })

  test('плотность подписей — около одной на 90 px, но не реже четырёх и не чаще четырнадцати делений', () => {
    const count = (aPlotW: number): number => draw([0, 1000], true, false, aPlotW).labels.length
    expect(count(100)).toBeGreaterThanOrEqual(4)
    expect(count(900)).toBeGreaterThan(count(100))
    expect(count(9000)).toBe(count(1260))
  })

  test('окно не от нуля: подписаны круглые секунды внутри окна', () => {
    const { labels } = draw([61.5, 71.5], true, false)
    expect(labels.map((l) => l.text)).toEqual(['1:02', '1:04', '1:06', '1:08', '1:10'])
    expect(labels[0]!.x).toBeCloseTo(66, 6)
  })
})
