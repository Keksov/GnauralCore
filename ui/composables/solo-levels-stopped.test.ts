// ЗАМОК score-levels-wait SLW1.4 (F-0144; SLW-D13): «остановлено пользователем» доходит до стора уровней ОТКАЗОМ.
//
// Сервер на «Остановить всё» отвечает ручке уровней не 2xx (409) с телом `{ error, code: "render-stopped", key }`.
// Стор SLW1.2 (solo-levels-store.ts, не тронут с GnauralCore 3d1e9c5) обязан положить запись в `failed` — и при
// первом же ответе, и посреди переспроса «ещё считается», — а не в «готово» и не в вечный переспрос. Настоящие
// `audioApi.fetchSoloLevels`, `requestJson` и обёртка повторов; подменён только `fetch`, и только для своего пути
// (чужой трафик соседних файлов уходит в прежний `fetch` нетронутым).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { audioApi } from '../audio-api'
import { RENDER_STOPPED_CODE, type AudioSoloLevelsPending, type RenderStoppedRefusal } from '../protocol'
import { createSoloLevelsStore } from './solo-levels-store'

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

describe('SLW-D13: отказ «остановлено» в сторе уровней', () => {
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
