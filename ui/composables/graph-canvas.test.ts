// gnauralcore-audit-fixes GAF4.2 (GAF-D11): общее у графиков на холсте — подготовка кадра, два варианта планирования
// перерисовки, сторож скрытой вкладки. Неизменность рисунка на переносе доказана записью вызовов старой и новой
// сборки (GAF-D12); здесь — правила, которые обязаны держаться дальше.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createRenderer, defineComponent, h, nextTick, ref, type Ref } from 'vue'
import { createDrawFrame, graphCssPx, prepareGraphCanvas, prepareOverlayCanvas, useHiddenTabGuard } from './graph-canvas'
import { provideTabPanelActive } from './tab-panel-activity'

const globals = globalThis as unknown as Record<string, unknown>
const NAMES = ['window', 'requestAnimationFrame', 'cancelAnimationFrame'] as const
const before = NAMES.map((aName) => [aName, aName in globals, globals[aName]] as const)
afterAll(() => {
  for (const [name, had, value] of before) {
    if (had) globals[name] = value
    else delete globals[name]
  }
})

/** Кадры браузера руками: назначенные обработчики ждут, пока их не позовёт `runFrame`. */
let frames = new Map<number, () => void>()
let lastId = 0
const runFrame = (): void => {
  const due = [...frames.values()]
  frames = new Map()
  for (const run of due) run()
}
beforeEach(() => {
  frames = new Map()
  globals.window = { devicePixelRatio: 1.5 }
  globals.requestAnimationFrame = (aRun: () => void): number => { frames.set(++lastId, aRun); return lastId }
  globals.cancelAnimationFrame = (aId: number): void => { frames.delete(aId) }
})

/** Холст, который пишет свои вызовы и присваивания по порядку. */
function fakeCanvas(aWidth = 0, aHeight = 0): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; log: string[] } {
  const log: string[] = []
  const size = { width: aWidth, height: aHeight }
  const canvas = Object.defineProperties({}, {
    width: { get: () => size.width, set: (v: number) => { size.width = v; log.push(`width=${v}`) } },
    height: { get: () => size.height, set: (v: number) => { size.height = v; log.push(`height=${v}`) } },
  }) as HTMLCanvasElement
  const ctx = new Proxy({}, {
    get: (_t, aKey) => (...aArgs: unknown[]) => { log.push(`${String(aKey)}(${aArgs.join(',')})`) },
    set: (_t, aKey, aValue) => { log.push(`${String(aKey)}=${String(aValue)}`); return true },
  }) as CanvasRenderingContext2D
  return { canvas, ctx, log }
}

describe('подготовка кадра', () => {
  test('размер — целые CSS-пиксели, не меньше одного', () => {
    expect([graphCssPx(120.9), graphCssPx(1), graphCssPx(0), graphCssPx(-4)]).toEqual([120, 1, 1, 1])
  })

  test('основной холст: размер под плотность экрана, масштаб, очистка, фон — и так каждый кадр', () => {
    const { canvas, ctx, log } = fakeCanvas()
    const frame = ['width=151', 'height=75', 'setTransform(1.5,0,0,1.5,0,0)', 'clearRect(0,0,101,50)', 'fillStyle=#0f172a', 'fillRect(0,0,101,50)']
    prepareGraphCanvas(canvas, ctx, 101, 50)
    expect(log).toEqual(frame)
    prepareGraphCanvas(canvas, ctx, 101, 50)
    expect(log).toEqual([...frame, ...frame])
  })

  test('холст курсора: размер присваивается только при перемене, фона нет', () => {
    const { canvas, ctx, log } = fakeCanvas()
    prepareOverlayCanvas(canvas, ctx, 101, 50)
    expect(log).toEqual(['width=151', 'height=75', 'setTransform(1.5,0,0,1.5,0,0)', 'clearRect(0,0,101,50)'])
    log.length = 0
    prepareOverlayCanvas(canvas, ctx, 101, 50)
    expect(log).toEqual(['setTransform(1.5,0,0,1.5,0,0)', 'clearRect(0,0,101,50)'])
    log.length = 0
    prepareOverlayCanvas(canvas, ctx, 101, 60)
    expect(log[0]).toBe('height=90')
    expect(log).toHaveLength(3)
  })

  test('плотность экрана неизвестна — считается единицей; холст меньше пикселя не бывает', () => {
    globals.window = {}
    const { canvas, ctx, log } = fakeCanvas()
    prepareGraphCanvas(canvas, ctx, 10, 1)
    expect(log.slice(0, 3)).toEqual(['width=10', 'height=1', 'setTransform(1,0,0,1,0,0)'])
    globals.window = { devicePixelRatio: 0.5 }
    prepareGraphCanvas(canvas, ctx, 10, 1)
    expect(canvas.height).toBe(1)
  })
})

describe('планирование перерисовки', () => {
  test('просьбы до кадра складываются в одно рисование — у обоих вариантов', () => {
    for (const policy of ['keep', 'restart'] as const) {
      let drawn = 0
      const frame = createDrawFrame(() => { drawn += 1 }, policy)
      frame.request()
      frame.request()
      frame.request()
      expect(frame.pending()).toBe(true)
      expect(drawn).toBe(0)
      runFrame()
      expect(drawn).toBe(1)
      expect(frame.pending()).toBe(false)
      runFrame()
      expect(drawn).toBe(1)
    }
  })

  test('keep: назначенный кадр остаётся тем же; restart: назначается заново', () => {
    const kept = createDrawFrame(() => undefined, 'keep')
    kept.request()
    const [first] = frames.keys()
    kept.request()
    expect([...frames.keys()]).toEqual([first!])
    frames = new Map()

    const restarted = createDrawFrame(() => undefined, 'restart')
    restarted.request()
    const [second] = frames.keys()
    restarted.request()
    expect(frames.size).toBe(1)
    expect(frames.has(second!)).toBe(false)
  })

  test('просьба из самого рисования — это следующий кадр, а не потеря', () => {
    for (const policy of ['keep', 'restart'] as const) {
      let drawn = 0
      const frame = createDrawFrame(() => { drawn += 1; if (drawn === 1) frame.request() }, policy)
      frame.request()
      runFrame()
      expect(frame.pending()).toBe(true)
      runFrame()
      expect(drawn).toBe(2)
    }
  })

  test('снятый кадр не рисует; снимать нечего — ничего и не происходит', () => {
    let drawn = 0
    const frame = createDrawFrame(() => { drawn += 1 }, 'keep')
    frame.cancel()
    frame.request()
    frame.cancel()
    expect(frame.pending()).toBe(false)
    runFrame()
    expect(drawn).toBe(0)
  })
})

describe('сторож скрытой вкладки', () => {
  const nodeOps = {
    insert: () => undefined, remove: () => undefined, patchProp: () => undefined, setText: () => undefined, setElementText: () => undefined,
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), parentNode: () => null, nextSibling: () => null,
  }
  /** Настоящий компонент в настоящей панели: признак активности приходит через provide/inject. */
  function mountGuard(aActive: Ref<boolean> | null, aOnReturn: () => void): { skip: () => boolean; unmount: () => void } {
    let skip: () => boolean = () => { throw new Error('setup не вызван') }
    const Graph = defineComponent({ setup: () => { skip = useHiddenTabGuard(aOnReturn); return () => null } })
    const Panel = defineComponent({ setup: () => { if (aActive !== null) provideTabPanelActive(aActive); return () => h(Graph) } })
    const app = createRenderer(nodeOps as never).createApp(Panel)
    app.mount({} as never)
    return { skip: () => skip(), unmount: () => app.unmount() }
  }

  test('вкладка на экране — рисовать; вне панели — рисовать всегда', () => {
    let returned = 0
    expect(mountGuard(ref(true), () => { returned += 1 }).skip()).toBe(false)
    expect(mountGuard(null, () => { returned += 1 }).skip()).toBe(false)
    expect(returned).toBe(0)
  })

  test('скрыта: рисование пропускается, а пропущенное выполняется один раз по возврату', async () => {
    const active = ref(true)
    let returned = 0
    const guard = mountGuard(active, () => { returned += 1 })
    active.value = false
    await nextTick()
    expect(guard.skip()).toBe(true)
    expect(guard.skip()).toBe(true)
    expect(returned).toBe(0)
    active.value = true
    await nextTick()
    expect(returned).toBe(1)
    expect(guard.skip()).toBe(false)

    active.value = false
    await nextTick()
    active.value = true
    await nextTick()
    expect(returned).toBe(1) // за этот уход ничего не пропущено — кадр стоит прежний
  })

  test('график убрали — возврат вкладки его не трогает', async () => {
    const active = ref(false)
    let returned = 0
    const guard = mountGuard(active, () => { returned += 1 })
    guard.skip()
    guard.unmount()
    active.value = true
    await nextTick()
    expect(returned).toBe(0)
  })
})
