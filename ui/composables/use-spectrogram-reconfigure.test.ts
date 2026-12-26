// ЗАМОК spectrum-reconfigure-race SRR1.1 (F-0177, QA-I84): от отправки `spectrogram:reconfigure` до ответа график
// ничего не просит у прежнего анализа. Сервер разбирает сообщения по очереди и прежний анализ удаляет, поэтому любой
// запрос с прежним номером после смены — отказ «no active analysis», и он оставался текстом поверх графика.
//
//   * очередь тайлов не пуста в момент смены — отказов нет, ошибки нет, плитки нового анализа пришли;
//   * масштаб сменён, пока ответа нет, — отказов нет, после ответа просятся плитки нового масштаба;
//   * пики, точка и область, спрошенные во время смены, ждут её ответа и идут с новым номером;
//   * смена отказана — на графике её причина, с прежним номером ничего не уходит, следующая смена открывает файл заново;
//   * плитки соседнего графика в общей очереди уходят как прежде;
//   * смена перебита закрытием или размонтированием — новый анализ возвращён серверу ровно одним закрытием (AMS-D3).
//
// Сервер подставной, но с двумя настоящими свойствами: отвечает строго по очереди и помнит, какие анализы живы.
// `pause()` задерживает разбор — так очередь заведомо не пуста, и момент смены не зависит от скорости машины.
import { describe, expect, test } from 'bun:test'
import { createApp, effectScope, ref, type EffectScope } from 'vue'
import type { SpectrogramAnalysisInfo, SpectrogramClientMessage, SpectrogramServerMessage } from '../protocol'

import { GNAURAL_WS_KEY } from '../plugin'
import { useSpectrogram, type UseSpectrogram } from './use-spectrogram'

const NO_ANALYSIS = 'no active analysis; send spectrogram:open first'
const DURATION_SEC = 600

function analysisInfo(aId: string): SpectrogramAnalysisInfo {
  return {
    analysisId: aId, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048, zeroPaddingFactor: 1,
    binCount: 64, frameCount: 50000, durationSec: DURATION_SEC, channelCount: 1, data: 'magnitude', fscale: 'lin',
    scale: 'log', startHz: 0, stopHz: 22050, mode: 'combined',
  }
}

type Tile = Extract<SpectrogramClientMessage, { type: 'spectrogram:get-tile' }>

function makeServer() {
  const handlers = new Set<(aMessage: SpectrogramServerMessage) => void>()
  const sent: SpectrogramClientMessage[] = []
  const inbox: SpectrogramClientMessage[] = []
  const alive = new Map<string, number>() // номер -> сколько графиков держат
  const refused: SpectrogramClientMessage[] = []
  let seq = 0
  let paused = false
  let failNextChange: string | null = null

  const answer = (aMessage: SpectrogramClientMessage): void => {
    const say = (aReply: Record<string, unknown>): void => {
      for (const handler of [...handlers]) handler({ requestId: aMessage.requestId, ...aReply } as SpectrogramServerMessage)
    }
    const mint = (): SpectrogramAnalysisInfo => {
      const id = `a${(seq += 1)}`
      alive.set(id, 1)
      return analysisInfo(id)
    }
    if (aMessage.type === 'spectrogram:open') return say({ type: 'spectrogram:opened', analysis: mint() })
    const id = (aMessage as { analysisId: string }).analysisId
    if (aMessage.type === 'spectrogram:close') {
      const count = alive.get(id)
      if (count !== undefined) alive.set(id, Math.max(0, count - 1))
      return say({ type: 'spectrogram:closed', analysisId: id })
    }
    if (!alive.has(id)) {
      refused.push(aMessage)
      return say({ type: 'spectrogram:error', error: NO_ANALYSIS })
    }
    switch (aMessage.type) {
      case 'spectrogram:reconfigure': {
        alive.delete(id)
        if (failNextChange !== null) {
          const error = failNextChange
          failNextChange = null
          return say({ type: 'spectrogram:error', error })
        }
        return say({ type: 'spectrogram:reconfigured', analysis: mint() })
      }
      case 'spectrogram:get-tile': {
        const secPerFrame = DURATION_SEC / 50000
        const frameStart = Math.round(aMessage.timeStartSec / secPerFrame)
        return say({
          type: 'spectrogram:tile',
          tile: {
            analysisId: id, frameStart, frameCount: Math.round(aMessage.timeEndSec / secPerFrame) - frameStart,
            emittedFrameCount: 1, zoom: aMessage.zoom ?? 0, binStart: 0, binCount: 64, data: 'magnitude', fscale: 'lin',
            viewStartHz: 0, viewStopHz: 22050, binFrequenciesHz: [], binsB64: '',
          },
        })
      }
      case 'spectrogram:get-peaks':
        return say({
          type: 'spectrogram:peaks', buckets: 1, sampleRate: 44100, durationSec: DURATION_SEC,
          peaksB64: btoa(String.fromCharCode(...new Uint8Array(new Float32Array([-0.5, 0.5, 0.25]).buffer))),
        })
      case 'spectrogram:point-query':
        return say({ type: 'spectrogram:point', point: { analysisId: id } })
      case 'spectrogram:area-query':
        return say({ type: 'spectrogram:area', area: { analysisId: id } })
      default:
        throw new Error(`unexpected ${aMessage.type}`)
    }
  }
  // По одному сообщению за такт: ответ приходит позже отправки, порядок — порядок прихода.
  const drain = (): void => {
    if (paused) return
    const message = inbox.shift()
    if (message === undefined) return
    answer(message)
    if (inbox.length > 0) setTimeout(drain, 0)
  }

  const ws = {
    connectionState: { value: 'open' },
    send: () => true,
    sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
      sent.push(aMessage)
      inbox.push(aMessage)
      if (inbox.length === 1) setTimeout(drain, 0)
      return true
    },
    onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void): (() => void) => {
      handlers.add(aHandler)
      return () => { handlers.delete(aHandler) }
    },
  }
  const graph = (aLabel: string): { spec: UseSpectrogram; scope: EffectScope } => {
    const app = createApp({})
    app.provide(GNAURAL_WS_KEY, ws as never)
    let spec = null as unknown as UseSpectrogram
    const scope = effectScope()
    scope.run(() => app.runWithContext(() => {
      spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: aLabel, active: ref(true) })
    }))
    return { spec, scope }
  }
  return {
    sent, refused, alive, handlers, graph,
    failNextChange: (aError: string): void => { failNextChange = aError },
    pause: (): void => { paused = true },
    resume: (): void => { paused = false; setTimeout(drain, 0) },
    tiles: (aId: string): Tile[] =>
      sent.filter((aMessage): aMessage is Tile => aMessage.type === 'spectrogram:get-tile' && aMessage.analysisId === aId),
    closes: (): string[] =>
      sent.filter((aMessage) => aMessage.type === 'spectrogram:close').map((aMessage) => (aMessage as { analysisId: string }).analysisId),
    /** Дождаться тишины: всё отправленное разобрано и новых сообщений нет. */
    quiet: async (): Promise<void> => {
      let still = 0
      let last = -1
      const deadline = Date.now() + 4000
      while (still < 5) {
        if (Date.now() > deadline) throw new Error(`server is not quiet: inbox=${inbox.length} sent=${sent.length}`)
        await new Promise((aResolve) => setTimeout(aResolve, 1))
        still = inbox.length === 0 && sent.length === last ? still + 1 : 0
        last = sent.length
      }
    },
  }
}

const tick = async (aTimes = 5): Promise<void> => {
  for (let i = 0; i < aTimes; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}
const OPEN = { filePath: 'C:/probe/f0177.gnaural', window: 2048, hop: 512 } as never
const CHANGE = { window: 16384, hop: 512 } as never
const WIDE = { timeStartSec: 0, timeEndSec: DURATION_SEC, zoom: 1, viewBinCount: 64 }
const NARROW = { timeStartSec: 0, timeEndSec: 60, zoom: 0, viewBinCount: 64 }

/** График открыт, его плитки спрошены, сервер стоит: в полёте потолок (3), остальные в общей очереди. */
async function openWithQueue(aServer: ReturnType<typeof makeServer>, aSpec: UseSpectrogram): Promise<string> {
  const info = await aSpec.open(OPEN)
  await aServer.quiet()
  aServer.pause()
  aSpec.setView(WIDE)
  await tick()
  expect(aServer.tiles(info.analysisId).length).toBe(3) // предусловие: иначе очередь пуста и раунд зелёный сам собой
  return info.analysisId
}

describe('F-0177: смена параметров не оставляет запросов к удалённому анализу', () => {
  test('очередь плиток не пуста: отказов нет, ошибки нет, плитки нового анализа пришли', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    const oldId = await openWithQueue(server, spec)

    const changed = spec.reconfigure(CHANGE)
    server.resume()
    const info = await changed
    await server.quiet()

    expect(server.refused).toEqual([])
    expect(spec.error.value).toBeNull()
    expect(server.tiles(oldId).length).toBe(3) // ушедшие до смены — и ни одной больше
    expect(server.tiles(info.analysisId).length).toBeGreaterThan(3)
    expect(spec.tiles.value.length).toBe(server.tiles(info.analysisId).length)
    expect(spec.tiles.value.every((aTile) => aTile.analysisId === info.analysisId)).toBe(true)
    expect(spec.loading.value).toBe(false)
    scope.stop()
  })

  test('масштаб сменён до ответа: отказов нет, после ответа просятся плитки нового масштаба', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    const oldId = await openWithQueue(server, spec)

    const changed = spec.reconfigure(CHANGE)
    spec.setView(NARROW)
    await tick()
    expect(server.tiles(oldId).length).toBe(3)
    server.resume()
    const info = await changed
    await server.quiet()

    expect(server.refused).toEqual([])
    expect(spec.error.value).toBeNull()
    const asked = server.tiles(info.analysisId)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((aTile) => aTile.zoom === NARROW.zoom)).toBe(true)
    expect(new Set(asked.map((aTile) => aTile.timeStartSec)).size).toBe(asked.length) // подкачка одна, без повторов
    scope.stop()
  })

  test('пики, точка и область во время смены ждут ответа и идут с новым номером', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    await openWithQueue(server, spec)

    const changed = spec.reconfigure(CHANGE)
    const peaks = spec.getPeaks(0, 10, 1)
    const point = spec.pointQuery(1, 100)
    const area = spec.areaQuery(0, 1, 10, 100)
    await tick()
    expect(server.sent.at(-1)?.type).toBe('spectrogram:reconfigure')
    server.resume()
    const info = await changed

    expect(await peaks).toEqual([{ min: -0.5, max: 0.5, rms: 0.25 }])
    expect((await point)?.analysisId).toBe(info.analysisId)
    expect((await area)?.analysisId).toBe(info.analysisId)
    await server.quiet()
    expect(server.refused).toEqual([])
    scope.stop()
  })

  test('смена отказана: на графике её причина, с прежним номером ничего, следующая смена открывает файл заново', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    const oldId = await openWithQueue(server, spec)

    server.failNextChange('reconfigure (reopen) failed: bad window')
    const refusedChange = spec.reconfigure(CHANGE).then(() => 'ok', (aError: Error) => aError.message)
    server.resume()
    expect(await refusedChange).toBe('reconfigure (reopen) failed: bad window')
    spec.setView(NARROW)
    expect(await spec.getPeaks(0, 10, 1)).toEqual([])
    await server.quiet()

    expect(spec.error.value).toBe('reconfigure (reopen) failed: bad window')
    expect(server.refused).toEqual([])
    expect(server.tiles(oldId).length).toBe(3)
    expect(spec.loading.value).toBe(false)
    expect(spec.analysis.value).not.toBeNull() // вид решает по нему, просить ли следующую смену

    const info = await spec.reconfigure({ window: 4096, hop: 512 } as never)
    await server.quiet()
    const opens = server.sent.filter((aMessage) => aMessage.type === 'spectrogram:open')
    expect(opens.length).toBe(2)
    expect(opens[1]).toMatchObject({ filePath: 'C:/probe/f0177.gnaural', window: 4096, hop: 512 })
    expect(spec.error.value).toBeNull()
    expect(server.tiles(info.analysisId).length).toBeGreaterThan(0)
    expect(server.refused).toEqual([])
    // Дальше — обычная смена, а не открытие.
    await spec.reconfigure(CHANGE)
    expect(server.sent.filter((aMessage) => aMessage.type === 'spectrogram:open').length).toBe(2)
    scope.stop()
  })

  test('плитки соседнего графика в общей очереди уходят как прежде', async () => {
    const server = makeServer()
    const own = server.graph('f0177')
    const other = server.graph('sibling')
    const neighbour = await other.spec.open(OPEN)
    await server.quiet()
    const oldId = await openWithQueue(server, own.spec)
    other.spec.setView(WIDE)
    await tick()
    expect(server.tiles(neighbour.analysisId).length).toBe(0) // стоят в очереди за нашими

    const changed = own.spec.reconfigure(CHANGE)
    server.resume()
    const info = await changed
    await server.quiet()

    expect(server.refused).toEqual([])
    expect(server.tiles(oldId).length).toBe(3)
    const planned = server.tiles(info.analysisId).length
    expect(planned).toBeGreaterThan(3)
    expect(server.tiles(neighbour.analysisId).length).toBe(planned) // тот же вид и та же длина — тот же план
    expect(other.spec.tiles.value.length).toBe(planned)
    expect(other.spec.error.value).toBeNull()
    own.scope.stop()
    other.scope.stop()
  })

  test('смена перебита закрытием: новый анализ возвращён одним закрытием, прежний номер не закрывается второй раз', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    await openWithQueue(server, spec)

    const changed = spec.reconfigure(CHANGE).then(() => 'ok', (aError: Error) => aError.message)
    await spec.close({ keepFrame: true })
    const reopened = spec.open(OPEN)
    server.resume()
    expect(await changed).toBe('spectrogram: reconfigure superseded')
    const info = await reopened
    await server.quiet()

    expect(server.closes()).toEqual(['a2']) // a1 — прежний, a2 — смена, a3 — новое открытие
    expect(info.analysisId).toBe('a3')
    expect(spec.analysis.value?.analysisId).toBe('a3')
    expect(server.alive.get('a2')).toBe(0)
    expect(server.alive.get('a3')).toBe(1)
    expect(server.refused).toEqual([])
    scope.stop()
  })

  test('размонтирован во время смены: ответ дослушан, новый анализ закрыт, подписка снята', async () => {
    const server = makeServer()
    const { spec, scope } = server.graph('f0177')
    await openWithQueue(server, spec)

    void spec.reconfigure(CHANGE).catch(() => undefined)
    await spec.close() // onBeforeUnmount графика
    scope.stop() // onScopeDispose -> dispose()
    expect(server.handlers.size).toBe(1)
    server.resume()
    await server.quiet()

    expect(server.closes()).toEqual(['a2'])
    expect(server.handlers.size).toBe(0)
    expect(server.refused).toEqual([])
  })
})
