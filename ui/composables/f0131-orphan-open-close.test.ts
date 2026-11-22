// ЗАМОК analysis-memory AMS1.1 (F-0131, AMS-D3): каждый ответ `spectrogram:opened` — это +1 к счёту открытых
// графиков анализа на сервере, и сервер щадит от бюджета памяти только анализ со счётом больше нуля. Значит, ответ,
// который экземпляр `useSpectrogram` себе не взял, обязан вернуть свой +1 закрытием, иначе анализ показанного файла
// становится невытесняемым навсегда (F-0131 возвращается при быстрой смене соло):
//
//   * открытие перебито закрытием (смена параметров, Save, размонтирование) — ответ пришёл, его id закрыт;
//   * два открытия подряд (перебитое и новое) — закрыт ровно перебитый ответ, новое держит свой анализ;
//   * экземпляр размонтирован с открытием в полёте — ответ дослушан и закрыт, после чего подписка снята;
//   * обычная пара open → close — ровно одно закрытие, лишних нет.
//
// Фальшивый вебсокет отвечает на открытия ВРУЧНУЮ (`answerOpen`), остальное — сразу.
import { describe, expect, test } from 'bun:test'
import { createApp, effectScope, ref } from 'vue'
import type { SpectrogramAnalysisInfo, SpectrogramClientMessage, SpectrogramServerMessage } from '../protocol'

import { GNAURAL_WS_KEY } from '../plugin'
import { useSpectrogram, type UseSpectrogram } from './use-spectrogram'

function analysisInfo(aId: string): SpectrogramAnalysisInfo {
  return {
    analysisId: aId, sampleRate: 44100, windowSize: 2048, hopSize: 512, fftLength: 2048, zeroPaddingFactor: 1,
    binCount: 64, frameCount: 8000, durationSec: 92.9, channelCount: 1, data: 'magnitude', fscale: 'lin',
    scale: 'log', startHz: 0, stopHz: 22050, mode: 'combined',
  }
}

function makeHarness() {
  let handler: ((aMessage: SpectrogramServerMessage) => void) | null = null
  const sent: SpectrogramClientMessage[] = []
  const openRequests: string[] = []
  const deliver = (aRequestId: string, aReply: Record<string, unknown>): void => {
    queueMicrotask(() => handler?.({ requestId: aRequestId, ...aReply } as SpectrogramServerMessage))
  }
  const ws = {
    connectionState: { value: 'open' },
    send: () => true,
    sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
      sent.push(aMessage)
      if (aMessage.type === 'spectrogram:open') openRequests.push(aMessage.requestId)
      else if (aMessage.type === 'spectrogram:close') deliver(aMessage.requestId, { type: 'spectrogram:closed', analysisId: aMessage.analysisId })
      return true
    },
    onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void): (() => void) => {
      handler = aHandler
      return () => { handler = null }
    },
  }
  const app = createApp({})
  app.provide(GNAURAL_WS_KEY, ws as never)
  let spec = null as unknown as UseSpectrogram
  const scope = effectScope()
  scope.run(() => app.runWithContext(() => { spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'f0131', active: ref(true) }) }))
  return {
    spec,
    scope,
    sent,
    /** Ответить на k-е открытие (с нуля) анализом aId. */
    answerOpen: (aIndex: number, aId: string): void => deliver(openRequests[aIndex]!, { type: 'spectrogram:opened', analysis: analysisInfo(aId) }),
    closes: (): string[] => sent.filter((aMessage) => aMessage.type === 'spectrogram:close').map((aMessage) => (aMessage as { analysisId: string }).analysisId),
    listening: (): boolean => handler !== null,
  }
}

const settle = async (aTimes = 4): Promise<void> => {
  for (let i = 0; i < aTimes; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}
const PARAMS = { filePath: 'C:/probe/f0131.gnaural', window: 2048, hop: 512 } as never

describe('F-0131: ответ открытия, который экземпляр не взял, закрывается (AMS-D3)', () => {
  test('обычная пара open → close: ровно одно закрытие', async () => {
    const h = makeHarness()
    const opened = h.spec.open(PARAMS)
    await settle()
    h.answerOpen(0, 'A')
    await opened
    await h.spec.close()
    await settle()
    expect(h.closes()).toEqual(['A'])
  })

  test('открытие перебито закрытием: пришедший id закрыт', async () => {
    const h = makeHarness()
    const opened = h.spec.open(PARAMS).catch(() => undefined)
    await settle()
    await h.spec.close() // analysisId ещё null — само закрытие на сервер не уходит
    expect(h.closes()).toEqual([])
    h.answerOpen(0, 'A')
    await opened
    await settle()
    expect(h.closes()).toEqual(['A'])
  })

  test('два открытия подряд: закрыт перебитый ответ, новый анализ держится', async () => {
    const h = makeHarness()
    const first = h.spec.open(PARAMS).catch(() => undefined)
    await settle()
    await h.spec.close({ keepFrame: true }) // Save: закрыть с кадром и открыть заново
    const second = h.spec.open(PARAMS)
    await settle()
    h.answerOpen(1, 'B') // новое открытие отвечает первым
    await second
    h.answerOpen(0, 'A') // перебитое — позже
    await first
    await settle()
    expect(h.closes()).toEqual(['A'])
    expect(h.spec.analysis.value?.analysisId).toBe('B')
    await h.spec.close()
    await settle()
    expect(h.closes()).toEqual(['A', 'B'])
  })

  test('перебитое открытие вернуло тот же id, что и новое (заплатка дважды): закрыт один раз, анализ держится', async () => {
    const h = makeHarness()
    const first = h.spec.open(PARAMS).catch(() => undefined)
    await settle()
    await h.spec.close({ keepFrame: true })
    const second = h.spec.open(PARAMS)
    await settle()
    h.answerOpen(0, 'A')
    await first
    h.answerOpen(1, 'A')
    await second
    await settle()
    // На сервере у A было +2 (два открытия) — одно закрытие оставляет ему +1, ровно за этот экземпляр.
    expect(h.closes()).toEqual(['A'])
    expect(h.spec.analysis.value?.analysisId).toBe('A')
  })

  test('размонтирован с открытием в полёте: ответ дослушан и закрыт, затем подписка снята', async () => {
    const h = makeHarness()
    void h.spec.open(PARAMS).catch(() => undefined)
    await settle()
    await h.spec.close() // onBeforeUnmount графика
    h.scope.stop() // onScopeDispose -> dispose()
    expect(h.listening()).toBe(true) // ждёт ответа своего открытия
    h.answerOpen(0, 'A')
    await settle()
    expect(h.closes()).toEqual(['A'])
    expect(h.listening()).toBe(false)
  })

  test('размонтирован без открытий в полёте: подписка снята сразу', async () => {
    const h = makeHarness()
    const opened = h.spec.open(PARAMS)
    await settle()
    h.answerOpen(0, 'A')
    await opened
    await h.spec.close()
    h.scope.stop()
    expect(h.listening()).toBe(false)
    await settle()
    expect(h.closes()).toEqual(['A'])
  })
})
