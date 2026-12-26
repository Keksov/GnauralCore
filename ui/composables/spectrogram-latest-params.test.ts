// ЗАМОК spectrum-lost-change SLC1.1 (F-0178, QA-I128): график спектра приходит к последним выбранным параметрам, даже
// если они сменились, пока прежний запрос графика (открытие файла или смена) не отвечен.
//
// Модуль настоящий, подставной только сервер: каждый запрос висит, пока тест не ответит на него сам, — момент смены от
// скорости машины не зависит. `outcome` — то, что в графике делает openNewest/spec.reconfigure.
import { describe, expect, test } from 'bun:test'

import { createLatestParams } from './spectrogram-latest-params'

interface Params { readonly window: number }
interface Request {
  readonly kind: 'open' | 'change'
  readonly window: number | undefined
  answer(aOk?: boolean): Promise<void>
}

const DEBOUNCE_MS = 5
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i += 1) await Promise.resolve() }
const debounced = async (): Promise<void> => {
  await new Promise((aResolve) => setTimeout(aResolve, DEBOUNCE_MS * 4))
  await settle()
}

function makeGraph(aWindow: number | null = 2048) {
  let wanted = aWindow ?? undefined
  let analysis = false
  const requests: Request[] = []
  const request = (aKind: Request['kind'], aWindowSent: number | undefined): Promise<void> =>
    new Promise<void>((aResolve, aReject) => {
      requests.push({
        kind: aKind,
        window: aWindowSent,
        answer: async (aOk = true) => {
          if (aOk) aResolve()
          else aReject(new Error('refused'))
          await settle()
        },
      })
    })
  const latest = createLatestParams<Params>({
    wanted: () => (wanted === undefined ? undefined : { window: wanted }),
    changeable: () => analysis,
    change: async (aParams) => { await request('change', aParams.window) },
    debounceMs: DEBOUNCE_MS,
  })
  return {
    latest,
    requests,
    sent: () => requests.map((aRequest) => `${aRequest.kind}:${aRequest.window}`),
    choose: (aNext: number) => { wanted = aNext; latest.touched() },
    /** Как openForPath: отказ открытия оставляет график без анализа (blankFrame). */
    open: (aKeepAnalysis = false) => {
      if (!aKeepAnalysis) analysis = false
      return latest.open(async (aTake) => {
        try {
          await request('open', aTake()?.window)
          analysis = true
          return true
        } catch {
          analysis = false
          return false
        }
      })
    },
  }
}
type Graph = ReturnType<typeof makeGraph>
const last = (aGraph: Graph): Request => aGraph.requests.at(-1)!

/** Файл открыт с окном 2048, запросов в полёте нет. */
async function openedGraph(): Promise<Graph> {
  const graph = makeGraph()
  void graph.open()
  await last(graph).answer()
  expect(graph.sent()).toEqual(['open:2048'])
  return graph
}
/** То же, и смена на 16384 отправлена, но не отвечена. */
async function changingGraph(): Promise<Graph> {
  const graph = await openedGraph()
  graph.choose(16384)
  await debounced()
  expect(graph.sent()).toEqual(['open:2048', 'change:16384'])
  return graph
}

describe('F-0178: последняя смена параметров спектра не теряется', () => {
  test('смена до ответа на прежнюю смену уходит после него, один раз', async () => {
    const graph = await changingGraph()
    graph.choose(4096)
    await debounced()
    expect(graph.requests.length).toBe(2) // до ответа — ничего
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:4096'])
    await last(graph).answer()
    await debounced()
    expect(graph.requests.length).toBe(3)
  })

  test('три смены подряд: средняя не отправлена', async () => {
    const graph = await changingGraph()
    graph.choose(8192)
    await debounced()
    graph.choose(4096)
    await debounced()
    await last(graph).answer()
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:4096'])
  })

  test('возврат к прежнему значению до ответа: график приходит к нему', async () => {
    const graph = await changingGraph()
    graph.choose(2048)
    await debounced()
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:2048'])
  })

  test('смена во время открытия файла уходит после ответа на открытие', async () => {
    const graph = makeGraph()
    void graph.open()
    graph.choose(4096)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048'])
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'change:4096'])
  })

  test('то же, когда прежний кадр остаётся на экране (переоткрытие после «Сохранить»)', async () => {
    const graph = await openedGraph()
    void graph.open(true)
    graph.choose(4096)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048', 'open:2048'])
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'open:2048', 'change:4096'])
  })

  test('параметры появились, пока файл открывался без них', async () => {
    const graph = makeGraph(null)
    void graph.open()
    graph.choose(4096)
    await debounced()
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:undefined', 'change:4096'])
  })

  test('сервер ответил другими значениями — второй смены нет: сверяется отправленное', async () => {
    const graph = makeGraph()
    // Ответ сервера модулю не виден вовсе; здесь закреплено, что после удачного ответа без новой смены — тишина.
    void graph.open()
    await last(graph).answer()
    graph.choose(3000)
    await debounced()
    await last(graph).answer()
    graph.latest.touched() // те же параметры, новый объект
    await debounced()
    expect(graph.sent()).toEqual(['open:2048', 'change:3000'])
  })

  test('смена отказана: то же значение само не повторяется, новое уходит', async () => {
    const graph = await changingGraph()
    await last(graph).answer(false)
    graph.latest.touched()
    await debounced()
    expect(graph.requests.length).toBe(2)
    graph.choose(4096)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:4096'])
  })

  test('смена отказана, а новое значение уже ждёт — оно уходит сразу', async () => {
    const graph = await changingGraph()
    graph.choose(4096)
    await debounced()
    await last(graph).answer(false)
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:4096'])
  })

  test('открытие отказано: смены нет, причина остаётся на графике', async () => {
    const graph = makeGraph()
    void graph.open()
    graph.choose(4096)
    await debounced()
    await last(graph).answer(false)
    graph.choose(8192)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048'])
  })

  test('ответ пришёл, пока ползунок ещё ведут: одна отправка, с последним значением', async () => {
    const graph = await changingGraph()
    graph.choose(8192)
    await last(graph).answer() // дребезг не истёк
    expect(graph.requests.length).toBe(2)
    graph.choose(4096)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'change:4096'])
  })

  test('туда и обратно за время дребезга — отправлять нечего', async () => {
    const graph = await openedGraph()
    graph.choose(4096)
    graph.choose(2048)
    await debounced()
    expect(graph.sent()).toEqual(['open:2048'])
  })

  test('перебитый запрос ничего не досылает: сверку делает ответ нового открытия', async () => {
    const graph = await changingGraph()
    const change = last(graph)
    void graph.open(true) // берёт уже выбранное 16384
    graph.choose(4096)
    await debounced()
    await change.answer(false) // «superseded»
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'open:16384'])
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'change:16384', 'open:16384', 'change:4096'])
  })

  test('открытие перебито открытием: ответ первого молчит', async () => {
    const graph = makeGraph()
    void graph.open()
    const first = last(graph)
    void graph.open()
    graph.choose(4096)
    await debounced()
    await first.answer()
    expect(graph.sent()).toEqual(['open:2048', 'open:2048'])
    await last(graph).answer()
    expect(graph.sent()).toEqual(['open:2048', 'open:2048', 'change:4096'])
  })

  test('график снят: ни таймер, ни ответ ничего не отправляют', async () => {
    const graph = await changingGraph()
    graph.choose(4096)
    await debounced()
    graph.latest.dispose()
    await last(graph).answer()
    graph.latest.touched()
    await debounced()
    expect(graph.requests.length).toBe(2)
  })
})
