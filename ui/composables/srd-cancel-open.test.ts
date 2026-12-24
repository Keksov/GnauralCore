// ЗАМОК solo-render-demand SRD2.1 (F-0130, SRD-D5/D6): экземпляр `useSpectrogram` говорит серверу, что открытие в
// полёте ему больше не нужно (`spectrogram:cancel-open`), — там же, где он сам считает его перебитым:
//
//   * новое открытие перебивает прежнее, ещё не отвеченное (смена набора соло у графика полосы) — отмена прежнего;
//   * закрытие перебивает открытие в полёте (Save, смена параметров) — отмена;
//   * размонтирование с открытием в полёте — отмена;
//   * каждая отмена — один раз на открытие; отвеченное и текущее открытие не отменяются; обычная пара open → close
//     отмен не шлёт;
//   * поздний `opened` перебитого по-прежнему закрывается (AMS-D3), ответ «отменено» — без ошибки и без console.error.
//
// УХОД В ФОН — НЕ ПОВОД ДЛЯ ОТМЕНЫ (background-tab-render BTR1.1, F-0158; ET-D8, BTR-D2/D3): вкладка в фоне
// дорисовывается, и открытие, которое график оставил, уходя, не отменяют ни уход, ни размонтирование фоновой панели,
// ни возврат на то же содержимое. После возврата его отменяют другой файл, набор соло или параметры, Save и снятие
// графика — один раз, как любое перебитое. С SRD2.1 до BTR1.1 уход отменял его, и рендер фоновой вкладки обрывался.
//
// До SRD2.1 сервер узнавал о перебитом открытии только после конца его рендера — а рендер набора соло у Forest
// идёт ~75 с с обычным приоритетом: в T-05 до 19 одновременно.
//
// Фальшивый вебсокет отвечает на открытия ВРУЧНУЮ, на закрытия — сразу (как в f0131-orphan-open-close.test.ts).
import { describe, expect, spyOn, test } from 'bun:test'
import { createApp, effectScope, ref, type Ref } from 'vue'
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

function makeHarness(aActive: Ref<boolean> = ref(true)) {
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
  scope.run(() => app.runWithContext(() => { spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'srd21', active: aActive }) }))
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

describe('BTR1.1 (F-0158): открытие, оставленное уходом в фон, дорисовывается', () => {
  const FILE = 'C:/probe/btr11.gnaural'
  const params = (aOver: Record<string, unknown> = {}) => ({ filePath: FILE, window: 2048, hop: 512, soloVoiceIds: [0], ...aOver }) as never

  /** Открытие в полёте, панель ушла в фон. */
  async function leftInBackground() {
    const active = ref(true)
    const h = makeHarness(active)
    const first = h.spec.open(params()).catch(() => undefined)
    await settle()
    active.value = false
    await settle()
    return { h, active, first }
  }
  /** Возврат как у панели: ключ перезагрузки — close({keepFrame}) и open. Ответа не ждёт: обещание — в поле `opened`. */
  async function reopen(aHarness: ReturnType<typeof makeHarness>, aParams = params()) {
    await aHarness.spec.close({ keepFrame: true })
    const opened = aHarness.spec.open(aParams).catch(() => undefined)
    await settle()
    return { opened }
  }

  test('уход в фон с открытием в полёте: отмен нет, поздний opened закрыт (AMS-D3)', async () => {
    const { h, first } = await leftInBackground()
    expect(h.cancels()).toEqual([])
    h.answerOpen(0, 'A')
    await first
    await settle()
    expect(h.closes()).toEqual(['A'])
    expect(h.cancels()).toEqual([])
  })

  test('размонтирование фоновой панели следом («Выгружать»): отмен нет, поздний opened закрыт', async () => {
    const { h } = await leftInBackground()
    h.scope.stop()
    expect(h.cancels()).toEqual([])
    h.answerOpen(0, 'A')
    await settle()
    expect(h.closes()).toEqual(['A'])
  })

  test('размонтирование в том же тике, что и уход (наблюдатель не успел): отмен нет', async () => {
    const active = ref(true)
    const h = makeHarness(active)
    void h.spec.open(params()).catch(() => undefined)
    await settle()
    active.value = false
    h.scope.stop()
    await settle()
    expect(h.cancels()).toEqual([])
    h.answerOpen(0, 'A')
    await settle()
    expect(h.closes()).toEqual(['A'])
  })

  test('возврат и то же открытие: отмен нет, кадр даёт возвратное открытие', async () => {
    const { h, active, first } = await leftInBackground()
    active.value = true
    await settle()
    // Тот же запрос с другим порядком полей и полем undefined — то же содержимое.
    const back = await reopen(h, { soloVoiceIds: [0], hop: 512, channel: undefined, window: 2048, filePath: FILE } as never)
    expect(h.cancels()).toEqual([])
    h.answerOpen(0, 'A')
    h.answerOpen(1, 'A')
    await Promise.all([first, back.opened])
    await settle()
    expect(h.cancels()).toEqual([])
    expect(h.closes()).toEqual(['A']) // +1 оставленного возвращён, возвратного — держится
    expect(h.spec.analysis.value?.analysisId).toBe('A')
  })

  test('туда-сюда дважды: ни одно из оставленных не отменено', async () => {
    const { h, active } = await leftInBackground()
    active.value = true
    await settle()
    await reopen(h)
    active.value = false
    await settle()
    active.value = true
    await settle()
    await reopen(h)
    expect(h.cancels()).toEqual([])
  })

  for (const [what, over] of [
    ['другой набор соло', { soloVoiceIds: [0, 1] }],
    ['другие параметры', { window: 4096 }],
    ['другой файл', { filePath: 'C:/probe/btr11-other.gnaural' }],
  ] as const) {
    test(`возврат и ${what}: отменено ровно оставленное, один раз`, async () => {
      const { h, active } = await leftInBackground()
      active.value = true
      await settle()
      await reopen(h, params(over))
      expect(h.cancels()).toEqual([h.openId(0)])
      h.answerCancelled(0)
      h.answerOpen(1, 'B')
      await settle()
      expect(h.cancels()).toEqual([h.openId(0)])
      expect(h.spec.analysis.value?.analysisId).toBe('B')
    })
  }

  test('возврат, то же открытие, затем Save: отменены и оставленное, и возвратное — по разу', async () => {
    const { h, active } = await leftInBackground()
    active.value = true
    await settle()
    await reopen(h)
    expect(h.cancels()).toEqual([])
    await reopen(h) // Save: закрытие и новое открытие того же пути, содержимое файла уже другое
    expect(h.cancels()).toEqual([h.openId(0), h.openId(1)])
  })

  test('возврат, то же открытие, затем снятие графика на показанной вкладке: отменены оба', async () => {
    const { h, active } = await leftInBackground()
    active.value = true
    await settle()
    await reopen(h)
    h.scope.stop()
    expect(h.cancels()).toEqual([h.openId(0), h.openId(1)])
  })
})
