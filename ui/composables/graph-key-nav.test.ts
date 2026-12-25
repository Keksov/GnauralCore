// gnauralcore-audit-fixes GAF4.3 (GAF-D6, GAF-D11): ответ графика на клавиши — окно, перемотка, «клавиша моя или нет».
import { describe, expect, test } from 'bun:test'
import { createGraphKeyNav, type GraphKeyNavHost } from './graph-key-nav'
import type { TimeWindow } from './spectrogram-viewport'

function rig(aOver: Partial<{ start: number; end: number; duration: number; axis: number; playhead: number | null | undefined; data: boolean }> = {}) {
  const log: string[] = []
  const view = {
    current: { startSec: aOver.start ?? 40, endSec: aOver.end ?? 60 } as TimeWindow,
    get value(): TimeWindow { return this.current },
    set value(aNext: TimeWindow) {
      if (aNext !== this.current) log.push('view')
      this.current = aNext
    },
  }
  const duration = aOver.duration ?? 100
  const host: GraphKeyNavHost = {
    view,
    hasData: () => aOver.data ?? true,
    durationSec: () => duration,
    axisSec: () => aOver.axis ?? duration,
    playheadSec: () => ('playhead' in aOver ? aOver.playhead : 50),
    seek: (aSec) => { log.push(`seek ${aSec}`) },
  }
  const nav = createGraphKeyNav(host)
  /** true — клавиша погашена (обработана). */
  const press = (aKey: string, aAlt = false): boolean => {
    let prevented = false
    nav({ key: aKey, altKey: aAlt, preventDefault: () => { prevented = true } } as KeyboardEvent)
    return prevented
  }
  return { log, view, press }
}

describe('createGraphKeyNav', () => {
  test('стрелка: перемотка на секунду, окно на месте, пока указатель внутри', () => {
    const r = rig()
    expect(r.press('ArrowRight')).toBe(true)
    expect(r.press('ArrowLeft')).toBe(true)
    expect(r.log).toEqual(['seek 51', 'seek 49'])
    expect(r.view.value).toEqual({ startSec: 40, endSec: 60 })
  })

  test('указатель ушёл за край: сначала перемотка, потом окно, с полем в десятую ширины', () => {
    const right = rig({ playhead: 59.5 })
    right.press('ArrowRight')
    expect(right.log).toEqual(['seek 60.5', 'view'])
    expect(right.view.value).toEqual({ startSec: 42.5, endSec: 62.5 })
    const left = rig({ playhead: 40.5 })
    left.press('ArrowLeft')
    expect(left.log).toEqual(['seek 39.5', 'view'])
    expect(left.view.value).toEqual({ startSec: 37.5, endSec: 57.5 })
  })

  test('перемотка ограничена звуком, а не осью', () => {
    const end = rig({ start: 90, end: 110, duration: 100, axis: 160, playhead: 99.5 })
    end.press('ArrowRight')
    expect(end.log).toEqual(['seek 100'])
    const start = rig({ start: 0, end: 20, playhead: 0.5 })
    start.press('ArrowLeft')
    expect(start.log).toEqual(['seek 0'])
  })

  test('окно следует за указателем до конца ОСИ: поле за концом звука остаётся видно', () => {
    const r = rig({ start: 70, end: 90, duration: 100, axis: 130, playhead: 99.5 })
    r.press('ArrowRight')
    expect(r.log).toEqual(['seek 100', 'view'])
    expect(r.view.value).toEqual({ startSec: 82, endSec: 102 })
  })

  test('указателя нет — шаг от начала окна', () => {
    for (const playhead of [null, undefined]) {
      const r = rig({ playhead })
      r.press('ArrowRight')
      expect(r.log).toEqual(['seek 41'])
    }
  })

  test('Alt со стрелкой двигает окно на 15 % ширины и не перематывает', () => {
    const r = rig()
    expect(r.press('ArrowRight', true)).toBe(true)
    expect(r.view.value).toEqual({ startSec: 43, endSec: 63 })
    expect(r.press('ArrowLeft', true)).toBe(true)
    expect(r.view.value).toEqual({ startSec: 40, endSec: 60 })
    expect(r.log).toEqual(['view', 'view'])
  })

  test('Home и End — к краям ОСИ, ширина окна та же, без перемотки', () => {
    const r = rig({ axis: 130 })
    expect(r.press('End', true)).toBe(true)
    expect(r.view.value).toEqual({ startSec: 110, endSec: 130 })
    expect(r.press('Home', true)).toBe(true)
    expect(r.view.value).toEqual({ startSec: 0, endSec: 20 })
    expect(r.log).toEqual(['view', 'view'])
  })

  test('чужая клавиша и график без данных: событие идёт дальше', () => {
    const r = rig()
    expect(r.press('a')).toBe(false)
    expect(r.press('ArrowUp')).toBe(false)
    const empty = rig({ data: false })
    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) expect(empty.press(key)).toBe(false)
    expect([...r.log, ...empty.log]).toEqual([])
  })
})
