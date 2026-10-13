// F-0016 (владелец, 2026-08-10: «после изменения параметров у второй точки подряд, кажется,
// происходит полная перерисовка спектра — вместе с блюром кадра появляются песочные часы и график
// спектра пропадает»).
//
// Механизм, снятый со следа его живой сессии (ui-diag.log, 19:54 UTC, ForestMeditation):
//
//   правка 1: tiles marked stale marked=2 cached=4 -> close KEEPING frame tiles=4 -> open tiles=4
//             preparing=0                              — кадр стоит, часов нет
//   правка 2: tiles marked stale marked=0 cached=4 -> loading ... tiles=0 -> open tiles=0
//             preparing=1                              — кадр стёрт, часы на 7.8 секунды
//
// Разница в том, что вторая правка приходит, ПОКА первый повторный open ещё в полёте (на реальном
// файле он идёт 9.6 с — в следе он потом так и помечен: «opened SUPERSEDED (ignored) ms=9592»).
// В этом состоянии close({keepFrame}) намеренно оставил картинку на экране, но обнулил analysisId и
// currentView. Оптимистичная разметка markStale() дергает assembleVisibleTiles(), а та первым же
// условием (`analysisId === null || currentView === null`) кладёт tiles.value = [] — то есть стирает
// ровно тот кадр, который keepFrame берёг. Дальше open() поднимает preparing=1: пусто и часы.
//
// Замок написан ДО починки и обязан падать (дисциплина PEC-D4, как у F-0005): здоровый исход — кадр
// переживает вторую правку в полёте, часов нет.
import { describe, expect, test } from 'bun:test'
import { createApp, effectScope } from 'vue'
import type { SpectrogramAnalysisInfo, SpectrogramClientMessage, SpectrogramServerMessage, SpectrogramTile } from '../protocol'

import { GNAURAL_WS_KEY } from '../plugin'
import { useSpectrogram, type UseSpectrogram } from './use-spectrogram'

const ANALYSIS_ID = 'A-1'

function analysisInfo(): SpectrogramAnalysisInfo {
  return {
    analysisId: ANALYSIS_ID,
    sampleRate: 44100,
    windowSize: 2048,
    hopSize: 512,
    fftLength: 2048,
    zeroPaddingFactor: 1,
    binCount: 64,
    frameCount: 8000,
    durationSec: 92.9,
    channelCount: 1,
    data: 'magnitude',
    fscale: 'lin',
    scale: 'log',
    startHz: 0,
    stopHz: 22050,
    mode: 'combined',
  }
}

function tileFor(aRequest: SpectrogramClientMessage & { readonly type: 'spectrogram:get-tile' }): SpectrogramTile {
  const binCount = aRequest.viewBinCount ?? 64
  // Запрос плитки говорит ВРЕМЕНЕМ (timeStartSec/timeEndSec), а плитка отвечает КАДРАМИ — обратный
  // перевод тем же шагом, каким use-spectrogram перевёл кадры во время (durationSec / frameCount).
  // Раньше здесь читались несуществующие поля запроса frameStart/frameCount, и у плиток не было
  // геометрии вовсе (undefined): разметка устаревших по окнам правки их просто не видела.
  const info = analysisInfo()
  const secPerFrame = info.durationSec / info.frameCount
  const frameStart = Math.round(aRequest.timeStartSec / secPerFrame)
  return {
    analysisId: ANALYSIS_ID,
    frameStart,
    frameCount: Math.round(aRequest.timeEndSec / secPerFrame) - frameStart,
    emittedFrameCount: 1,
    zoom: aRequest.zoom ?? 0,
    binStart: 0,
    binCount,
    data: 'magnitude',
    fscale: 'lin',
    viewStartHz: 0,
    viewStopHz: 22050,
    binFrequenciesHz: Array.from({ length: binCount }, (unused, i) => (i * 22050) / binCount),
    // Пикселей замок не рисует — он считает плитки в кадре. Пустая строка — протокольное «бинов нет»
    // (поле binsB64 в protocol/spectrogram.ts), а не выдуманное поле, мимо которого шло приведение.
    binsB64: '',
  }
}

/** Фальшивый WS: отвечает сразу на всё, КРОМЕ open-ов, помеченных как «держать в полёте». */
function makeHarness(): {
  spec: UseSpectrogram
  answerOpen: (aLocalized?: boolean) => void
  holdNextOpen: () => void
  pendingOpens: number
} {
  let handler: ((aMessage: SpectrogramServerMessage) => void) | null = null
  const heldOpens: string[] = []
  let holdNext = false
  const state = {
    spec: null as unknown as UseSpectrogram,
    answerOpen: (aLocalized = true): void => {
      const requestId = heldOpens.shift()
      if (requestId === undefined || handler === null) return
      // Тот же analysisId + patchedWindows = «локализованная» правка: сервер разрешает оставить тайлы.
      // Без patchedWindows — полный повторный анализ того же файла (сервер не смог локализовать).
      handler({
        type: 'spectrogram:opened',
        requestId,
        analysis: analysisInfo(),
        ...(aLocalized ? { patchedWindows: [{ startSec: 10, endSec: 20 }] } : {}),
      } as SpectrogramServerMessage)
    },
    holdNextOpen: (): void => {
      holdNext = true
    },
    get pendingOpens(): number {
      return heldOpens.length
    },
  }

  const ws = {
    connectionState: { value: 'open' },
    send: () => true,
    sendSpectrogram: (aMessage: SpectrogramClientMessage): boolean => {
      if (aMessage.type === 'spectrogram:open') {
        heldOpens.push(aMessage.requestId)
        if (!holdNext) queueMicrotask(() => state.answerOpen())
        holdNext = false
        return true
      }
      if (aMessage.type === 'spectrogram:get-tile') {
        queueMicrotask(() => handler?.({ type: 'spectrogram:tile', requestId: aMessage.requestId, tile: tileFor(aMessage) } as SpectrogramServerMessage))
        return true
      }
      if (aMessage.type === 'spectrogram:close') {
        queueMicrotask(() => handler?.({ type: 'spectrogram:closed', requestId: aMessage.requestId } as SpectrogramServerMessage))
        return true
      }
      return true
    },
    onSpectrogram: (aHandler: (aMessage: SpectrogramServerMessage) => void): (() => void) => {
      handler = aHandler
      return () => {
        handler = null
      }
    },
  }

  const app = createApp({})
  app.provide(GNAURAL_WS_KEY, ws as never)
  const scope = effectScope()
  scope.run(() => {
    app.runWithContext(() => {
      state.spec = useSpectrogram({ refetchDebounceMs: 0, diagLabel: 'test' })
    })
  })
  return state as never
}

const settle = async (aTimes = 6): Promise<void> => {
  for (let i = 0; i < aTimes; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}

describe('F-0016: вторая правка подряд не имеет права стирать удержанный кадр', () => {
  test('markStale во время незавершённого повторного open оставляет кадр на месте', async () => {
    const h = makeHarness()

    // Первое открытие файла + вид: тайлы приезжают и попадают в кадр.
    await h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    h.spec.setView({ timeStartSec: 0, timeEndSec: 92.9, zoom: 0, viewBinCount: 64 })
    await settle()
    expect(h.spec.tiles.value.length).toBeGreaterThan(0)
    const framedBefore = h.spec.tiles.value.length

    // ПРАВКА 1 — ровно то, что делает watch(reloadKey) в SpectrogramView.vue:
    // сначала оптимистичная разметка, затем close({keepFrame}) и повторный open.
    h.spec.markStale([{ startSec: 10, endSec: 20 }])
    h.holdNextOpen() // сервер молчит: на реальном файле этот ответ идёт секундами
    await h.spec.close({ keepFrame: true })
    void h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    await settle()
    expect(h.spec.tiles.value.length).toBe(framedBefore) // кадр удержан — это уже работало

    // ПРАВКА 2 приходит, пока первый open ещё в полёте.
    h.spec.markStale([{ startSec: 30, endSec: 40 }])
    await settle()

    expect(h.spec.tiles.value.length).toBe(framedBefore) // кадр обязан пережить и её
    expect(h.spec.preparing.value).toBe(false) // песочных часов быть не должно
  })

  test('смена вида во время незавершённого повторного open тоже не гасит кадр', async () => {
    const h = makeHarness()
    await h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    h.spec.setView({ timeStartSec: 0, timeEndSec: 92.9, zoom: 0, viewBinCount: 64 })
    await settle()
    const framedBefore = h.spec.tiles.value.length
    expect(framedBefore).toBeGreaterThan(0)

    h.holdNextOpen()
    await h.spec.close({ keepFrame: true })
    void h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    await settle()

    // Любой тик вида в этот промежуток (ResizeObserver, синхронизация с соседней дорожкой, зум)
    // раньше тоже уходил в пересборку и стирал растр.
    h.spec.setView({ timeStartSec: 10, timeEndSec: 60, zoom: 0, viewBinCount: 64 })
    await settle()

    expect(h.spec.tiles.value.length).toBe(framedBefore)
    expect(h.spec.preparing.value).toBe(false)
  })

  test('полный повторный анализ того же файла держит растр до прихода новых плиток', async () => {
    const h = makeHarness()
    await h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    h.spec.setView({ timeStartSec: 0, timeEndSec: 92.9, zoom: 0, viewBinCount: 64 })
    await settle()
    const framedBefore = h.spec.tiles.value.length
    expect(framedBefore).toBeGreaterThan(0)

    h.holdNextOpen()
    await h.spec.close({ keepFrame: true })
    const opened = h.spec.open({ filePath: 'C:/probe/f0016.wav', window: 2048, hop: 512 } as never)
    await settle()
    // Сервер не смог локализовать правку: кэш плиток обнуляется целиком. Геометрия времени та же,
    // значит старые пиксели лежат ровно там, где лягут новые — гасить их незачем.
    h.answerOpen(false)
    await opened
    expect(h.spec.tiles.value.length).toBeGreaterThan(0)
    expect(h.spec.preparing.value).toBe(false)
  })
})
