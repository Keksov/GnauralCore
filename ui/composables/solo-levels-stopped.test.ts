// ЗАМОК score-levels-wait SLW1.4 (F-0144; SLW-D13): «остановлено пользователем» доходит до стора уровней ОТКАЗОМ.
//
// Сервер на «Остановить всё» отвечает ручке уровней не 2xx (409) с телом `{ error, code: "render-stopped", key }`.
// Клиент, уже открытый до обновления (кэш окна), — это стор SLW1.2: его точная копия из GnauralCore 3d1e9c5 лежит в
// solo-levels-store.slw12-copy.ts (байт в байт, sha256 сверяется ниже; в работе её не импортирует никто). Он обязан
// положить запись в `failed` — и при первом же ответе, и посреди переспроса «ещё считается», — а не в «готово» и не в
// вечный переспрос. Новый стор (SLW1.5) кладёт `stopped` — это замок solo-levels-store.test.ts. Настоящие
// `audioApi.fetchSoloLevels`, `requestJson` и обёртка повторов; подменён только `fetch`, и только для своего пути
// (чужой трафик соседних файлов уходит в прежний `fetch` нетронутым).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { audioApi } from '../audio-api'
import { RENDER_STOPPED_CODE, type AudioSoloLevelsPending, type RenderStoppedRefusal } from '../protocol'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { createSoloLevelsStore } from './solo-levels-store.slw12-copy'

/** sha256 файла ui/composables/solo-levels-store.ts в GnauralCore 3d1e9c5 (SLW1.2). */
const SLW12_STORE_SHA256 = '71ee200ce87d9f913b88735af8d28cc08cf4e45182ad42d3f4d6b09fbeed9b6e'

const PATH = 'C:\\slw14-stopped\\a.gnaural'
const ours = (aInput: unknown): boolean => String(aInput instanceof Request ? aInput.url : aInput).includes(encodeURIComponent(PATH))

const originalFetch = globalThis.fetch
let answers: Response[] = []
let asked = 0
beforeEach(() => {
  answers = []
  asked = 0
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    if (!ours(aInput)) return await originalFetch(aInput as Request, aInit)
    asked += 1
    const answer = answers.shift()
    if (answer === undefined) throw new Error('лишний запрос уровней')
    return answer
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'Content-Type': 'application/json' } })
const stopped = (): Response => {
  const body: RenderStoppedRefusal = { error: 'render stopped by the user (a.gnaural)', code: RENDER_STOPPED_CODE, key: 'C:/cache/a.sp-1.wav' }
  return json(body, 409)
}
const pending = (): Response => {
  const body: AudioSoloLevelsPending = { ok: true, pending: true, filePath: PATH, solo: [1] }
  return json(body)
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 1))
}
const makeStore = () => {
  let missing = 0
  const store = createSoloLevelsStore({
    fetch: (aPath, aSolo) => audioApi.fetchSoloLevels(aPath, aSolo),
    onRouteMissing: () => {
      missing += 1
    },
  })
  return { store, missing: () => missing }
}

describe('SLW-D13: отказ «остановлено» в сторе уровней SLW1.2 (клиент старой сборки)', () => {
  test('копия — байт в байт стор SLW1.2 (3d1e9c5)', () => {
    const bytes = readFileSync(new URL('./solo-levels-store.slw12-copy.ts', import.meta.url))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(SLW12_STORE_SHA256)
  })

  test('409 render-stopped на первый запрос — запись failed, запрос один (не повторяется), не «старый сервер»', async () => {
    const s = makeStore()
    answers.push(stopped())
    s.store.request(PATH, [1], 1)
    await settle()
    expect(s.store.entry(PATH, [1])?.state).toBe('failed')
    expect(asked).toBe(1)
    expect(s.store.routeMissing).toBe(false)
    expect(s.missing()).toBe(0)
  })

  test('«ещё считается», затем 409 посреди переспроса — запись failed, переспрос прекращён', async () => {
    const s = makeStore()
    answers.push(pending(), pending(), stopped())
    s.store.request(PATH, [1], 1, () => true)
    await settle()
    expect(s.store.entry(PATH, [1])?.state).toBe('failed')
    expect(asked).toBe(3)
    await settle()
    expect(asked).toBe(3)
  })
})

// SLW-D10 (SLW1.5): удержание сервера ≤ 1 с ≪ срока попытки, и `fetchSoloLevels` идёт с ОБЫЧНЫМИ сроками обёртки —
// первая попытка 10 000, повторы 3 000 (в SLW1.2 повторы шли со сроком 10 000). Наблюдается на настоящем вызове: каждая
// попытка «истекает» сразу (TimeoutError от fetch), а сроки, которые обёртка ставит своим таймером попытки, пишутся
// перехватом setTimeout ТОЛЬКО внутри этого вызова (AsyncLocalStorage) — ждать настоящие 16 с не нужно.
describe('SLW-D10: сроки попытки уровней — обычные', () => {
  test('первая попытка — FIRST_ATTEMPT_TIMEOUT_MS, повторы — RETRY_TIMEOUT_MS', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks')
    const { FIRST_ATTEMPT_TIMEOUT_MS, RETRY_TIMEOUT_MS } = await import('../resilient-request')
    const inCall = new AsyncLocalStorage<true>()
    const deadlines: number[] = []
    const originalSetTimeout = globalThis.setTimeout
    let arrivals = 0
    globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
      if (!ours(aInput)) return await originalFetch(aInput as Request, aInit)
      arrivals += 1
      if (arrivals < 3) throw new DOMException('срок вышел', 'TimeoutError')
      return pending()
    }) as typeof fetch
    globalThis.setTimeout = ((aHandler: (...aArgs: unknown[]) => void, aMs?: number, ...aArgs: unknown[]) => {
      // Таймеры попыток — не короче секунды; пауза между попытками (150 мс) сюда не попадает.
      if (inCall.getStore() === true && (aMs ?? 0) >= 1_000) deadlines.push(aMs ?? 0)
      return originalSetTimeout(aHandler, aMs, ...aArgs)
    }) as typeof setTimeout
    try {
      const answer = await inCall.run(true, () => audioApi.fetchSoloLevels(PATH, [1]))
      expect(answer.pending).toBe(true)
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
    expect(arrivals).toBe(3)
    expect(deadlines).toEqual([FIRST_ATTEMPT_TIMEOUT_MS, RETRY_TIMEOUT_MS, RETRY_TIMEOUT_MS])
    expect([FIRST_ATTEMPT_TIMEOUT_MS, RETRY_TIMEOUT_MS]).toEqual([10_000, 3_000])
  })
})
