// ЗАМОК score-levels-wait SLW1.5 (F-0144; SLW-D15): событие `render_status` доходит до стора уровней партитуры.
//
// Тип события не начинается с `audio_`, и `handleAudioEvent` его не берёт — у него свой обработчик (`ws-routes.ts`,
// регистрирует `plugin.ts`). На `cleared` с ключом отметки стор сессии (`getSoloLevelsStore`, настоящий) спрашивает
// остановленный набор снова. Настоящие стор и `audioApi`; подменён только `fetch`, и только для своего пути — у
// стора сессии этого файла не остаётся чужого следа (путь уникальный).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'

import { renderStallRows, resetRenderStallForTests } from './composables/render-stall-state'
import { getSoloLevelsStore } from './composables/solo-levels-store'
import { RENDER_STOPPED_CODE, type AudioServerEvent, type RenderStatusEvent } from './protocol'
import { handleAudioEvent, handleConnectionState, handleRenderStatusEvent } from './ws-routes'

const PATH = 'C:\\slw15-ws-routes\\a.gnaural'
const ours = (aInput: unknown): boolean => String(aInput instanceof Request ? aInput.url : aInput).includes(encodeURIComponent(PATH))
const originalFetch = globalThis.fetch
let asked = 0
beforeAll(() => {
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    if (!ours(aInput)) return await originalFetch(aInput as Request, aInit)
    asked += 1
    return new Response(JSON.stringify({ error: 'render stopped by the user', code: RENDER_STOPPED_CODE, key: 'K-slw15' }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
})
afterAll(() => {
  globalThis.fetch = originalFetch
})
// SLW1.6: обработчик пишет и в состояние зависших рендеров (синглтон модуля) — соседям оно достаётся чистым.
afterEach(() => {
  resetRenderStallForTests()
})
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}

describe('SLW-D15: render_status в ws-регистрации компонента', () => {
  test('render_status — свой обработчик, а не аудио; прочие события он не берёт', () => {
    const cleared: RenderStatusEvent = { type: 'render_status', state: 'cleared', filePath: 'C:\\x.gnaural', keys: [], redraw: false }
    expect(handleAudioEvent(cleared as AudioServerEvent)).toBe(false)
    expect(handleRenderStatusEvent(cleared)).toBe(true)
    expect(handleRenderStatusEvent({ type: 'audio_progress' } as unknown as AudioServerEvent)).toBe(false)
  })

  test('cleared с ключом отметки — остановленный набор спрошен снова; чужой ключ — нет', async () => {
    const store = getSoloLevelsStore()
    store.request(PATH, [1], 1, () => true)
    await settle()
    expect(store.entry(PATH, [1])).toEqual({ state: 'stopped', reloadKey: 1, key: 'K-slw15' })
    expect(asked).toBe(1)
    handleRenderStatusEvent({ type: 'render_status', state: 'cleared', filePath: PATH, keys: ['K-other'], redraw: false })
    await settle()
    expect(asked).toBe(1)
    handleRenderStatusEvent({ type: 'render_status', state: 'cleared', filePath: PATH, keys: ['K-slw15'], redraw: false })
    await settle()
    expect(asked).toBe(2)
  })

  test('SLW1.6: retrying и stopped — строки единого диалога; cleared снимает; новое подключение сбрасывает до снимка', () => {
    const base = { filePath: PATH, set: 'mix', kind: 'full', rangeSec: null, stage: 'synth', what: 'mix block at frame 0', attempt: 1, stalledSec: 11, elapsedSec: 20, pid: 1, serial: 2, done: 3, total: 4, atMs: 5 } as const
    expect(handleRenderStatusEvent({ type: 'render_status', state: 'retrying', key: 'K-a', ...base })).toBe(true)
    expect(handleRenderStatusEvent({ type: 'render_status', state: 'stopped', key: 'K-b', ...base })).toBe(true)
    expect(renderStallRows().map((aRow) => `${aRow.key}:${aRow.state}`)).toEqual(['K-a:retrying', 'K-b:stopped'])
    handleRenderStatusEvent({ type: 'render_status', state: 'cleared', filePath: PATH, keys: ['K-a'], redraw: false })
    expect(renderStallRows().map((aRow) => aRow.key)).toEqual(['K-b'])
    handleConnectionState('connected')
    expect(renderStallRows()).toEqual([])
  })
})
