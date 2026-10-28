// ЗАМОК ET4.1 (план editor-tabs, ET-D4 «Модель и картинка»): экземпляр `useSpectrogram` в панели ФОНОВОЙ
// вкладки с сервером не говорит, а кадр держит.
//
//   * уход в фон закрывает анализ, ОСТАВЛЯЯ тайлы (кадр), и после этого ни тайлов, ни пиков, ни открытий
//     сервер не получает — анализы файла освобождены (`spectrogram:release-file` шлёт панель);
//   * открытие, начатое в фоне, ждёт возврата и уходит на сервер только после него;
//   * возврат: переоткрытие того же файла (как после «Сохранить») держит кадр до свежих тайлов — часов нет.
//
// Фальшивый вебсокет записывает всё, что ушло; признак активности панели — обычный ref (`active`).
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

function makeHarness(aSameId = false) {
  let handler: ((aMessage: SpectrogramServerMessage) => void) | null = null
  const sent: SpectrogramClientMessage[] = []
  let opens = 0
  const ws = {
    connectionState: { value: 'open' },
    send: () => true,
    sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
      sent.push(aMessage)
      const answer = (aReply: Record<string, unknown>): void => {
        queueMicrotask(() => handler?.({ requestId: aMessage.requestId, ...aReply } as SpectrogramServerMessage))
      }
      if (aMessage.type === 'spectrogram:open') {
        opens += 1
        answer({ type: 'spectrogram:opened', analysis: analysisInfo(aSameId ? 'A-1' : `A-${opens}`) })
      } else if (aMessage.type === 'spectrogram:get-tile') {
        const secPerFrame = 92.9 / 8000
        const frameStart = Math.round(aMessage.timeStartSec / secPerFrame)
        answer({
          type: 'spectrogram:tile',
          tile: {
            analysisId: aMessage.analysisId, frameStart, frameCount: Math.round(aMessage.timeEndSec / secPerFrame) - frameStart,
            emittedFrameCount: 1, zoom: aMessage.zoom ?? 0, binStart: 0, binCount: 64, data: 'magnitude', fscale: 'lin',
            viewStartHz: 0, viewStopHz: 22050, binFrequenciesHz: [], binsB64: '',
          },
        })
      } else if (aMessage.type === 'spectrogram:close') {
        answer({ type: 'spectrogram:closed', analysisId: aMessage.analysisId })
      } else if (aMessage.type === 'spectrogram:get-peaks') {
        answer({ type: 'spectrogram:peaks', peaksB64: '', buckets: 0 })
      }
      return true
    },
    onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void): (() => void) => {
      handler = aHandler
      return () => { handler = null }
    },
  }
  const active = ref(true)
  const app = createApp({})
  app.provide(GNAURAL_WS_KEY, ws as never)
  let spec = null as unknown as UseSpectrogram
  effectScope().run(() => app.runWithContext(() => { spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'et41', active }) }))
  return { spec, active, sent }
}

const settle = async (aTimes = 8): Promise<void> => {
  for (let i = 0; i < aTimes; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}
const PARAMS = { filePath: 'C:/probe/et41.gnaural', window: 2048, hop: 512 } as never
const VIEW = { timeStartSec: 0, timeEndSec: 92.9, zoom: 0, viewBinCount: 64 }

describe('ET4.1: useSpectrogram в панели фоновой вкладки', () => {
  test('уход в фон: анализ закрыт, кадр на месте; в фоне сервер не получает ничего', async () => {
    const h = makeHarness()
    await h.spec.open(PARAMS)
    h.spec.setView(VIEW)
    await settle()
    const framed = h.spec.tiles.value.length
    expect(framed).toBeGreaterThan(0)

    h.active.value = false
    await settle()
    expect(h.sent.at(-1)?.type).toBe('spectrogram:close') // анализ закрыт уходом
    expect(h.spec.tiles.value.length).toBe(framed) // кадр держится
    const sentInBackground = h.sent.length

    // Что бы ни просил фон — сервер молчит: вид (наблюдатель размера, соседняя дорожка), пики, открытие.
    h.spec.setView({ ...VIEW, timeStartSec: 10 })
    void h.spec.getPeaks(0, 10, 100)
    const reopen = h.spec.open(PARAMS)
    await expect(h.spec.reconfigure({ window: 4096, hop: 512 } as never)).rejects.toThrow('panel inactive')
    await settle()
    expect(h.sent.length).toBe(sentInBackground)
    expect(h.spec.tiles.value.length).toBe(framed)
    expect(h.spec.preparing.value).toBe(false)

    // Возврат: ждавшее открытие уходит, кадр держится до свежих тайлов, часов нет.
    h.active.value = true
    await reopen
    await settle()
    expect(h.sent.slice(sentInBackground).some((aMessage) => aMessage.type === 'spectrogram:open')).toBe(true)
    expect(h.spec.analysis.value?.analysisId).toBe('A-2')
    expect(h.spec.tiles.value.length).toBeGreaterThan(0)
    expect(h.spec.preparing.value).toBe(false)
  })

  test('возврат как у панели: close({keepFrame}) + open — кадр держится до свежих тайлов, часов нет', async () => {
    const h = makeHarness()
    await h.spec.open(PARAMS)
    h.spec.setView(VIEW)
    await settle()
    const framed = h.spec.tiles.value.length

    h.active.value = false
    await settle()
    h.active.value = true
    // Ровно то, что делает SpectrogramView по ключу перезагрузки (ET4.1 `activationSeq`).
    await h.spec.close({ keepFrame: true })
    const opened = h.spec.open(PARAMS)
    expect(h.spec.tiles.value.length).toBe(framed) // кадр стоит сразу
    expect(h.spec.preparing.value).toBe(false)
    await opened
    h.spec.setView(VIEW)
    await settle()
    expect(h.spec.tiles.value.length).toBeGreaterThan(0)
    expect(h.spec.tiles.value.every((aTile) => aTile.analysisId === 'A-2')).toBe(true) // свежие тайлы заменили кадр
  })

  test('ET4.4: тёплое переоткрытие с ТЕМ ЖЕ id без окон («Держит всё») держит тайлы и не просит их заново', async () => {
    const h = makeHarness(true)
    await h.spec.open(PARAMS)
    h.spec.setView(VIEW)
    await settle()
    const framed = h.spec.tiles.value.length
    expect(framed).toBeGreaterThan(0)

    await h.spec.close({ keepFrame: true })
    const before = h.sent.length
    await h.spec.open(PARAMS)
    h.spec.setView(VIEW)
    await settle()
    expect(h.spec.tiles.value.length).toBe(framed)
    expect(h.spec.preparing.value).toBe(false)
    // Кэш тайлов верен целиком: ни одного нового запроса тайла (раньше кэш чистился, и кадр пустел до ответа).
    expect(h.sent.slice(before).filter((aMessage) => aMessage.type === 'spectrogram:get-tile')).toHaveLength(0)
  })
})
