// ЗАМОК spectrum-stale-tail SST1.2 (F-0169, QA-I126): причина отказа файла видна на месте графиков, а отмена, фон и
// остановленный рендер за отказ не сходят (SST-D7). Правило — на настоящем use-spectrogram с подменённым сокетом: что
// именно остаётся в `error` после перебитого открытия, решает он, а не этот замок.
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, effectScope, ref, type ComputedRef, type EffectScope } from 'vue'

import type { SpectrogramClientMessage, SpectrogramServerMessage } from '../protocol'
import { RENDER_STOPPED_CODE } from '../protocol/audio'
import { SPECTROGRAM_OPEN_CANCELLED, SPECTROGRAM_OPEN_RELEASED } from '../protocol/spectrogram'
import { GNAURAL_WS_KEY } from '../plugin'
import { useGraphRefusal } from './graph-refusal'
import { useSpectrogram, type UseSpectrogram } from './use-spectrogram'

const REASON = 'open-analysis failed: WavReader: PCM 24-bit not supported (only 16-bit)'
const scopes: EffectScope[] = []
afterAll(() => { for (const scope of scopes) scope.stop() })

/** Потребитель как мета-анализ TracksPanel: файл, флаг ожидания, настоящий use-spectrogram. Ответы даёт тест. */
function consumer() {
  let handler: ((aMessage: SpectrogramServerMessage) => void) | null = null
  const opens: string[] = []
  const cancelled: string[] = []
  const ws = {
    connectionState: { value: 'open' },
    send: () => true,
    sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
      if (aMessage.type === 'spectrogram:open') opens.push(aMessage.requestId)
      if (aMessage.type === 'spectrogram:cancel-open') cancelled.push(aMessage.requestId)
      if (aMessage.type === 'spectrogram:close') {
        queueMicrotask(() => handler?.({ type: 'spectrogram:closed', requestId: aMessage.requestId } as SpectrogramServerMessage))
      }
      return true
    },
    onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void) => {
      handler = aHandler
      return () => { handler = null }
    },
  }
  const app = createApp({})
  app.provide(GNAURAL_WS_KEY, ws as never)
  const active = ref(true)
  const filePath = ref<string | null>(null)
  const loading = ref(false)
  let spec = null as unknown as UseSpectrogram
  let refusal = null as unknown as ComputedRef<string | null>
  const scope = effectScope()
  scopes.push(scope)
  scope.run(() => app.runWithContext(() => {
    spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'test', active })
    refusal = useGraphRefusal({
      filePath: () => filePath.value,
      error: () => spec.error.value,
      failure: () => spec.errorFailure.value,
      loading: () => loading.value,
    })
  }))
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
  }
  const show = async (aPath: string | null): Promise<void> => {
    filePath.value = aPath
    loading.value = aPath !== null
    await spec.close()
    if (aPath !== null) void spec.open({ filePath: aPath }).catch(() => undefined).finally(() => { if (filePath.value === aPath) loading.value = false })
    await settle()
  }
  const reply = async (aIndex: number, aBody: Record<string, unknown>): Promise<void> => {
    handler?.({ requestId: opens[aIndex], ...aBody } as unknown as SpectrogramServerMessage)
    await settle()
  }
  const refuse = (aIndex: number, aError: string, aCode?: string): Promise<void> =>
    reply(aIndex, { type: 'spectrogram:error', error: aError, ...(aCode === undefined ? {} : { code: aCode, key: 'k' }) })
  const accept = (aIndex: number): Promise<void> =>
    reply(aIndex, { type: 'spectrogram:opened', analysis: { analysisId: `A${aIndex}`, durationSec: 1, frameCount: 10 } })
  return { active, opens, cancelled, show, refuse, accept, refusal: () => refusal.value }
}

describe('F-0169: причина отказа файла на месте графиков', () => {
  test('отказ — причина дословно; пока ответа ждут — тишина', async () => {
    const c = consumer()
    expect(c.refusal()).toBeNull()
    await c.show('C:/a24.wav')
    expect(c.refusal()).toBeNull()
    await c.refuse(0, REASON)
    expect(c.refusal()).toBe(REASON)
  })

  test('смена файла убирает отказ сразу, удачное открытие его не возвращает', async () => {
    const c = consumer()
    await c.show('C:/a24.wav')
    await c.refuse(0, REASON)
    expect(c.refusal()).toBe(REASON) // было что убирать
    await c.show('C:/good.wav')
    expect(c.refusal()).toBeNull()
    await c.accept(1)
    expect(c.refusal()).toBeNull()
  })

  test('файл закрыт — отказа нет', async () => {
    const c = consumer()
    await c.show('C:/a24.wav')
    await c.refuse(0, REASON)
    expect(c.refusal()).toBe(REASON)
    await c.show(null)
    expect(c.refusal()).toBeNull()
  })

  test('тот же файл открыт снова (правка, повтор) и удался — отказа нет', async () => {
    const c = consumer()
    await c.show('C:/a.gnaural')
    await c.refuse(0, 'gnaural render failed (exit 1): bad schedule')
    expect(c.refusal()).toBe('gnaural render failed (exit 1): bad schedule')
    await c.show('C:/a.gnaural')
    expect(c.refusal()).toBeNull()
    await c.accept(1)
    expect(c.refusal()).toBeNull()
  })

  test('перебор файлов: отменённое открытие отвечает отказом — на экране ничего', async () => {
    const c = consumer()
    await c.show('C:/slow.gnaural')
    await c.show('C:/good.wav')
    expect(c.cancelled).toEqual([c.opens[0]!]) // контроль: первое действительно отменено
    await c.refuse(0, SPECTROGRAM_OPEN_CANCELLED)
    await c.accept(1)
    expect(c.refusal()).toBeNull()
  })

  test('отмена и отпущенный файл, пришедшие на текущее открытие, и рендер, остановленный пользователем, — не отказ файла', async () => {
    const cancelled = consumer()
    await cancelled.show('C:/a.gnaural')
    await cancelled.refuse(0, SPECTROGRAM_OPEN_CANCELLED)
    expect(cancelled.refusal()).toBeNull()

    // вкладка ушла в фон, пока открытие шло: клиент сам отпустил файл
    const released = consumer()
    await released.show('C:/a.gnaural')
    await released.refuse(0, SPECTROGRAM_OPEN_RELEASED)
    expect(released.refusal()).toBeNull()

    const stopped = consumer()
    await stopped.show('C:/a.gnaural')
    await stopped.refuse(0, 'render stopped', RENDER_STOPPED_CODE)
    expect(stopped.refusal()).toBeNull()
  })

  test('вкладка в фоне: открытие ждёт возврата и не выдаёт это за отказ', async () => {
    const c = consumer()
    c.active.value = false
    await c.show('C:/a.gnaural')
    expect(c.opens).toEqual([])
    expect(c.refusal()).toBeNull()
    c.active.value = true
    await c.show('C:/a.gnaural')
    expect(c.opens.length).toBeGreaterThan(0)
    expect(c.refusal()).toBeNull()
  })
})

describe('F-0169: TracksPanel показывает причину во всех трёх местах', () => {
  const text = readFileSync(resolve(import.meta.dir, '../components/TracksPanel.vue'), 'utf8').replace(/\s+/gu, ' ')
  test('рамки общей волны и общего спектра, и место «Выберите аудиофайл…» — раньше этой подсказки', () => {
    expect(text.split('metaRefusalText !== null) &&').length - 1).toBe(2)
    const refusalAt = text.indexOf('v-else-if="metaRefusalText !== null" class="tracks-panel__refusal"')
    expect(refusalAt).toBeGreaterThan(-1)
    expect(text.indexOf('{{ noSpectrogramLabel }}')).toBeGreaterThan(refusalAt)
  })
})
