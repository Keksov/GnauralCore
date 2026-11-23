// ЗАМОК solo-render-demand SRD2.1 (F-0130, SRD-D5/D6): экземпляр `useSpectrogram` говорит серверу, что открытие в
// полёте ему больше не нужно (`spectrogram:cancel-open`), — там же, где он сам считает его перебитым:
//
//   * новое открытие перебивает прежнее, ещё не отвеченное (смена набора соло у графика полосы) — отмена прежнего;
//   * закрытие перебивает открытие в полёте (Save, смена параметров, уход в фон) — отмена;
//   * размонтирование с открытием в полёте — отмена;
//   * каждая отмена — один раз на открытие; отвеченное и текущее открытие не отменяются; обычная пара open → close
//     отмен не шлёт;
//   * поздний `opened` перебитого по-прежнему закрывается (AMS-D3), ответ «отменено» — без ошибки и без console.error.
//
// До SRD2.1 сервер узнавал о перебитом открытии только после конца его рендера — а рендер набора соло у Forest
// идёт ~75 с с обычным приоритетом: в T-05 до 19 одновременно.
//
// Фальшивый вебсокет отвечает на открытия ВРУЧНУЮ, на закрытия — сразу (как в f0131-orphan-open-close.test.ts).
import { describe, expect, spyOn, test } from 'bun:test'
import { createApp, effectScope, ref } from 'vue'
import { SPECTROGRAM_OPEN_CANCELLED, type SpectrogramAnalysisInfo, type SpectrogramClientMessage, type SpectrogramServerMessage } from '../protocol'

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
  scope.run(() => app.runWithContext(() => { spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'srd21', active: ref(true) }) }))
  return {
    spec,
    scope,
    sent,
    openId: (aIndex: number): string => openRequests[aIndex]!,
    answerOpen: (aIndex: number, aId: string): void => deliver(openRequests[aIndex]!, { type: 'spectrogram:opened', analysis: analysisInfo(aId) }),
    answerCancelled: (aIndex: number): void => deliver(openRequests[aIndex]!, { type: 'spectrogram:error', error: SPECTROGRAM_OPEN_CANCELLED }),
    cancels: (): string[] => sent.filter((aMessage) => aMessage.type === 'spectrogram:cancel-open').map((aMessage) => aMessage.requestId),
    closes: (): string[] => sent.filter((aMessage) => aMessage.type === 'spectrogram:close').map((aMessage) => (aMessage as { analysisId: string }).analysisId),
  }
}

const settle = async (aTimes = 4): Promise<void> => {
  for (let i = 0; i < aTimes; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}
const solo = (aIds: readonly number[]) => ({ filePath: 'C:/probe/srd21.gnaural', window: 2048, hop: 512, soloVoiceIds: aIds }) as never

describe('SRD2.1: перебитое открытие отменяется на сервере (spectrogram:cancel-open)', () => {
  test('новое открытие перебивает прежнее в полёте: отмена ровно прежнего, новое не отменено', async () => {
    const h = makeHarness()
    const first = h.spec.open(solo([0])).catch(() => undefined)
    await settle()
    const second = h.spec.open(solo([0, 1]))
    await settle()
    expect(h.cancels()).toEqual([h.openId(0)])
    h.answerOpen(1, 'B')
    await second
    h.answerOpen(0, 'A') // гонка: сервер успел зарегистрировать перебитое — AMS-D3 закрывает
    await first
    await settle()
    expect(h.closes()).toEqual(['A'])
    expect(h.cancels()).toEqual([h.openId(0)])
    expect(h.spec.analysis.value?.analysisId).toBe('B')
  })

  test('три открытия подряд: каждое прежнее отменено один раз', async () => {
    const h = makeHarness()
    const opens = [[0], [1], [2]].map((aIds) => h.spec.open(solo(aIds)).catch(() => undefined))
    await settle()
    expect(h.cancels()).toEqual([h.openId(0), h.openId(1)])
    h.answerCancelled(0)
    h.answerCancelled(1)
    h.answerOpen(2, 'C')
    await Promise.all(opens)
    await settle()
    expect(h.cancels()).toEqual([h.openId(0), h.openId(1)])
    expect(h.closes()).toEqual([])
  })

  test('закрытие перебивает открытие в полёте: отмена', async () => {
    const h = makeHarness()
    const opened = h.spec.open(solo([3])).catch(() => undefined)
    await settle()
    await h.spec.close({ keepFrame: true })
    expect(h.cancels()).toEqual([h.openId(0)])
    h.answerCancelled(0)
    await opened
    await settle()
    expect(h.closes()).toEqual([])
  })

  test('размонтирование с открытием в полёте: отмена; поздний opened всё равно закрыт (AMS-D3)', async () => {
    const h = makeHarness()
    void h.spec.open(solo([4])).catch(() => undefined)
    await settle()
    h.scope.stop() // onScopeDispose -> dispose(), без close()
    expect(h.cancels()).toEqual([h.openId(0)])
    h.answerOpen(0, 'D')
    await settle()
    expect(h.closes()).toEqual(['D'])
  })

  test('ответ «отменено» на перебитое открытие: без ошибки экземпляра и без console.error', async () => {
    const consoleError = spyOn(console, 'error')
    try {
      const h = makeHarness()
      const first = h.spec.open(solo([5])).catch(() => undefined)
      await settle()
      const second = h.spec.open(solo([6]))
      await settle()
      h.answerCancelled(0)
      await first
      h.answerOpen(1, 'F')
      await second
      await settle()
      expect(h.spec.error.value).toBeNull()
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  test('обычная пара open → close: ни одной отмены', async () => {
    const h = makeHarness()
    const opened = h.spec.open(solo([7]))
    await settle()
    h.answerOpen(0, 'G')
    await opened
    await h.spec.close()
    await settle()
    expect(h.cancels()).toEqual([])
    expect(h.closes()).toEqual(['G'])
  })
})
