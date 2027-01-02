// ui-profiles UIP3.1 — замки старта страницы (UIP-D9, UIP-D10; C9, E8): кому раскладывается профиль по умолчанию, кому
// он предлагается, а кому о нём ничего не говорят.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { FAST_CLOCK_TEST_MS, installFastClock } from '../../../HostKitCore/ui/app/fast-clock.testing'
import { PROFILE_KEY_NAMES } from './profile-keys'
import { loadStartUiProfile, startUiProfileOffer } from './start-ui-profile'

const globals = globalThis as { localStorage?: unknown, sessionStorage?: unknown }
const realSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const realFetch = globalThis.fetch

const hostKey = (aRest: string): string => `some-${aRest}`
const MARK = 'some-ui-profile-mark'
const PROFILE = { name: 'Образец', savedAt: '2027-01-02T10:00:00.000Z', values: { 'follow-viewport': 'off', 'menu-mru': '[]', 'fs-browser-view': 'icons' } }
const LAID_OUT = { [MARK]: 'applied', 'some-follow-viewport': 'off', 'some-fs-browser-view': 'icons' }

let stored: Map<string, string>
let requests: string[]
const keys = (): Record<string, string> => Object.fromEntries(stored)
const answerWith = (aAnswer: (aInit?: RequestInit) => Promise<Response>): void => {
  globalThis.fetch = Object.assign(async (aUrl: unknown, aInit?: RequestInit) => {
    requests.push(String(aUrl))
    return aAnswer(aInit)
  }, { preconnect: realFetch.preconnect }) as typeof fetch
}
const json = (aBody: unknown, aStatus = 200) => async (): Promise<Response> => Response.json(aBody, { status: aStatus })

beforeEach(() => {
  stored = new Map()
  requests = []
  globals.sessionStorage = { getItem: () => null } // прошлая страница ничего не передавала (UIP3.3, ui-profile-switch.test.ts)
  globals.localStorage = {
    getItem: (aKey: string) => stored.get(aKey) ?? null,
    setItem: (aKey: string, aValue: string) => { stored.set(aKey, aValue) },
    removeItem: (aKey: string) => { stored.delete(aKey) },
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
  if (realStorage === undefined) delete globals.localStorage
  else Object.defineProperty(globalThis, 'localStorage', realStorage)
  if (realSession === undefined) delete globals.sessionStorage
  else Object.defineProperty(globalThis, 'sessionStorage', realSession)
})

describe('чистое хранилище', () => {
  test('профиль разложен под ключами хоста, чужое ему имя отброшено, отметка стоит', async () => {
    answerWith(json({ state: 'ready', profile: PROFILE }))
    await loadStartUiProfile(hostKey)
    expect(requests).toEqual(['/api/ui-profiles/default'])
    expect(keys()).toEqual(LAID_OUT)
    expect(startUiProfileOffer()).toBeNull()

    // Второй старт: отметка есть — сервер не спрошен, правка человека на месте.
    stored.set('some-follow-viewport', 'on')
    await loadStartUiProfile(hostKey)
    expect(requests.length).toBe(1)
    expect(stored.get('some-follow-viewport')).toBe('on')
  })

  test('личные ключи — не вид: язык и недавние файлы профилю не мешают', async () => {
    stored.set('some-locale', 'en')
    stored.set('some-audio-recent-files', '[]')
    answerWith(json({ state: 'ready', profile: PROFILE }))
    await loadStartUiProfile(hostKey)
    expect(keys()).toEqual({ ...LAID_OUT, 'some-locale': 'en', 'some-audio-recent-files': '[]' })
  })

  test('нет файла или сервер без ручки — исходный вид, без отметки и предложения', async () => {
    for (const answer of [json({ state: 'none' }), json({ error: 'API route not found' }, 404)]) {
      answerWith(answer)
      await loadStartUiProfile(hostKey)
      expect([keys(), startUiProfileOffer()]).toEqual([{}, null])
    }
    expect(requests.length).toBe(2)
  })
})

test('любое одно значение вида — человек уже пользуется программой: сервер не спрошен, ничего не записано', async () => {
  answerWith(json({ state: 'ready', profile: PROFILE }))
  for (const name of PROFILE_KEY_NAMES) {
    stored = new Map([[hostKey(name), 'x']])
    await loadStartUiProfile(hostKey)
    expect(keys()).toEqual({ [hostKey(name)]: 'x' })
  }
  expect(requests).toEqual([])
})

describe('профиль объявлен, но не получен', () => {
  test('битый файл, сбой, непонятный ответ, обрыв — исходный вид, а следующий старт предлагает, не раскладывая', async () => {
    const bad = [
      json({ state: 'unreadable' }),
      json({ error: 'x' }, 500),
      json({ state: 'ready', profile: { name: 'без значений' } }),
      json(null),
      async () => new Response('<html>'),
      async () => { throw new TypeError('failed to fetch') },
    ]
    for (const answer of bad) {
      stored.clear()
      answerWith(answer)
      await loadStartUiProfile(hostKey)
      expect([keys(), startUiProfileOffer()]).toEqual([{ [MARK]: 'offer' }, null])

      stored.set('some-follow-viewport', 'on')
      answerWith(json({ state: 'ready', profile: PROFILE }))
      for (let start = 0; start < 2; start += 1) {
        await loadStartUiProfile(hostKey)
        expect(startUiProfileOffer()).toEqual(PROFILE)
        expect(keys()).toEqual({ [MARK]: 'offer', 'some-follow-viewport': 'on' })
      }
    }
  })

  test('файл всё ещё не читается — ждём дальше; файла больше нет — предлагать нечего; ответили «нет» — не спрашиваем', async () => {
    stored.set(MARK, 'offer')
    answerWith(json({ state: 'unreadable' }))
    await loadStartUiProfile(hostKey)
    expect([keys(), startUiProfileOffer()]).toEqual([{ [MARK]: 'offer' }, null])

    answerWith(json({ state: 'none' }))
    await loadStartUiProfile(hostKey)
    expect([keys(), startUiProfileOffer()]).toEqual([{}, null])

    requests = []
    stored.set(MARK, 'declined')
    answerWith(json({ state: 'ready', profile: PROFILE }))
    await loadStartUiProfile(hostKey)
    expect([keys(), startUiProfileOffer(), requests]).toEqual([{ [MARK]: 'declined' }, null, []])
  })

  test('сервер молчит: через 5 с страница идёт дальше, а пока нет процессора — ждёт', async () => {
    const clock = installFastClock()
    try {
      answerWith((aInit) => new Promise((_, aReject) => {
        aInit?.signal?.addEventListener('abort', () => aReject(aInit.signal?.reason as Error))
      }))
      let done = false
      const loading = loadStartUiProfile(hostKey).then(() => { done = true })
      await clock.starve(4_000)
      await clock.sleep(4_000)
      expect(done).toBe(false)
      await clock.sleep(3_500)
      await loading
      expect(keys()).toEqual({ [MARK]: 'offer' })
    } finally {
      clock.restore()
    }
  }, FAST_CLOCK_TEST_MS)
})
