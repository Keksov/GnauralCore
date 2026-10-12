// ЗАМОК QF13 (nit 6 критика QF13, решение координатора) — СТАРТ: «ЗАНЯТ» У create-default ПОВТОРЯЕТСЯ.
//
// С QF13 (F-0087) create-default отвечает 503 «held by another process (EBUSY)», когда при поиске проекта
// noname занят файл ДРУГОГО проекта (запасной обход locateProject), — а держат noname сам — 409 с той же
// фразой. Это определённый отказ (сервер ничего не записал), а не неизвестный исход QF12: повтор безопасен.
// До правки старт отказывал с первого же ответа (сообщение старта QF9). Теперь — повтор по правилу QF1 в
// его молчаливой части (250 → 500 → 1000 мс); переживший её держатель — сообщение старта, как прежде.
//
// Стор НАСТОЯЩИЙ (память «GnauralCore/ui boots in bun test»), сеть — ГЛОБАЛЬНЫЙ fetch (через настоящие
// resilient-request и requestJson), часы паузы — свои (ручка для тестов: через пространство имён, чтобы
// на дереве до правки замок краснел проверками, а не ошибкой импорта). Чужой трафик — пустым ответом.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'

const CREATE_DEFAULT_URL = '/api/projects/create-default'
const OPEN_URL = '/api/projects/open'
const NONAME_PATH = 'C:/Users/1/AppData/Local/KKSoundCore/documents/noname.gnaural'
const HELD = { status: 503, error: 'Cannot tell whether this file already has a project: the project file of other-1a2b3c4d is held by another process (EBUSY); retry' }

const storage = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = {
  getItem: (aKey: string): string | null => storage.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storage.set(aKey, aValue),
  removeItem: (aKey: string): void => void storage.delete(aKey),
  clear: (): void => storage.clear(),
}

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

let createCalls = 0
/** Ответы create-default по порядку; пусто — «создан». */
let createScript: { readonly status: number; readonly error: string }[] = []

const originalFetch = globalThis.fetch
globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = String(aInput)
  const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: string }) : null
  if (url === CREATE_DEFAULT_URL) {
    createCalls += 1
    const refusal = createScript.shift()
    if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
    return json({ path: NONAME_PATH, project: { id: 'noname-deadbeef', source: { path: NONAME_PATH } }, created: false })
  }
  if (url === OPEN_URL) {
    return json({ id: 'noname-deadbeef', dir: 'C:\\projects\\noname-deadbeef', source: { path: body?.path ?? NONAME_PATH }, sections: [] })
  }
  return json({})
}) as unknown as typeof fetch

const startupModule = await import('./startup-project')
const { closeCurrentProject } = await import('../composables/use-project')

/** Паузы, которые стор попросил у своих часов, — время идёт ровно на них, без настоящего ожидания. */
let pauses: number[] = []
let now = 7_000_000
const restoreClock = (startupModule as { setStartupBusyRetryClockForTests?: (aClock: unknown) => () => void }).setStartupBusyRetryClockForTests?.({
  now: () => now,
  setTimeout: (aCallback: () => void, aDelayMs: number) => {
    pauses.push(aDelayMs)
    now += aDelayMs
    queueMicrotask(aCallback)
    return 0
  },
  clearTimeout: () => undefined,
}) ?? null

/** ОДНА Pinia на файл (дисциплина общего прогона): «перезапуск» — это снятый и заново заведённый стор старта. */
const pinia = createPinia()
setActivePinia(pinia)
// SLS-D2 (F-0091): старт решает только по известному состоянию движка — сервер подключён и молчит.
// Стор аудио в этой Pinia один на файл, и «перезапуск» его не снимает: снимок лежит на весь файл.
const { useAudioStore } = await import('./audio')
useAudioStore().handleStatus({ type: 'audio_status', transportState: 'idle', renderState: 'idle' })

beforeEach(() => {
  createCalls = 0
  createScript = []
  pauses = []
})

afterAll(() => {
  restoreClock?.()
  closeCurrentProject() // открытый здесь noname — не проект соседних файлов набора
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

/** Свежий запуск программы: свежий стор старта (признак запуска — его состояние) в той же Pinia. */
async function startOnce(): Promise<{ readonly outcome: unknown; readonly opened: string[] }> {
  startupModule.useStartupProjectStore().$dispose()
  delete pinia.state.value['startup-project']
  const opened: string[] = []
  const outcome = await startupModule.useStartupProjectStore().openDefaultProjectAtStartup({
    openPath: (aPath) => {
      opened.push(aPath)
    },
  })
  return { outcome, opened }
}

describe('QF13: «занят» у create-default на старте повторяется (правило QF1, молчаливая часть)', () => {
  test('503 «занят» дважды, затем ответ — noname открыт; паузы 250 и 500 мс', async () => {
    createScript = [HELD, HELD]
    const { outcome, opened } = await startOnce()
    expect({ calls: createCalls, pauses, kind: (outcome as { kind: string }).kind, opened })
      .toEqual({ calls: 3, pauses: [250, 500], kind: 'opened', opened: [NONAME_PATH] })
  })

  test('держатель не уходит: после молчаливой части — сообщение старта («занят»), а не вечное ожидание', async () => {
    createScript = Array.from({ length: 10 }, () => HELD)
    const { outcome, opened } = await startOnce()
    expect({ calls: createCalls, pauses, kind: (outcome as { kind: string }).kind, stage: (outcome as { stage?: string }).stage, opened })
      .toEqual({ calls: 4, pauses: [250, 500, 1000], kind: 'failed', stage: 'request', opened: [] })
  })

  test('отказ не «занят» (старый сервер: маршрута нет) не повторяется', async () => {
    createScript = [{ status: 404, error: 'API route not found' }]
    const { outcome } = await startOnce()
    expect({ calls: createCalls, pauses, kind: (outcome as { kind: string }).kind }).toEqual({ calls: 1, pauses: [], kind: 'failed' })
  })
})
