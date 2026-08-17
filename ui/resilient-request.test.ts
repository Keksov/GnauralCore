// Замок обёртки пути правки (IW2.2/IW2.3, F-0026).
//
// Предмет — не «умеет ли повторять», а три свойства, без которых починка не работает:
//   1) молчащий запрос ОТПУСКАЕТ по сроку, а не ждёт вечно (ровно этим терялась правка);
//   2) повторов больше, чем соединений в пуле браузера: замер на живом дефекте показал, что первые
//      пять попыток обрываются, а успешна шестая — «просто повторить» один раз недостаточно;
//   3) отмена ОТ ВЫЗЫВАЮЩЕГО (сменили файл, ушли со страницы) повторов не порождает — иначе
//      обёртка воевала бы с собственным приложением.
// Плюс: ответ сервера любого кода — это ОТВЕТ, повторять его нельзя (иначе 404 превратится в
// восемь 404 и вчетверо больше следа).
import { afterEach, describe, expect, test } from 'bun:test'

import { onRequestFailure, resilientFetch } from './resilient-request'

const originalFetch = globalThis.fetch

interface Call {
  readonly url: string
  readonly signal: AbortSignal | null
}

const calls: Call[] = []

/** Запрос, который НЕ отвечает никогда — отпускает только по сроку вызывающего (как зомби-сокет). */
const hangingFetch = async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
  calls.push({ url: String(aInput), signal: aInit?.signal ?? null })
  return await new Promise<Response>((_aResolve, aReject) => {
    aInit?.signal?.addEventListener('abort', () => {
      aReject(new DOMException('signal timed out', 'TimeoutError'))
    })
  })
}

/** Молчит N первых попыток, потом отвечает — так вёл себя отравленный пул на замере. */
const hangUntilAttempt = (aGoodAttempt: number) =>
  async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    calls.push({ url: String(aInput), signal: aInit?.signal ?? null })
    if (calls.length >= aGoodAttempt) {
      return new Response('{"ok":true}', { status: 200 })
    }
    return await new Promise<Response>((_aResolve, aReject) => {
      aInit?.signal?.addEventListener('abort', () => {
        aReject(new DOMException('signal timed out', 'TimeoutError'))
      })
    })
  }

afterEach(() => {
  globalThis.fetch = originalFetch
  calls.length = 0
})

describe('F-0026: обёртка пути правки не даёт запросу висеть вечно', () => {
  test('молчащий запрос отпускает по сроку и повторяется больше раз, чем соединений в пуле', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const failures: string[] = []
    const off = onRequestFailure((aFailure) => failures.push(`${aFailure.label}:${aFailure.attempts}:${aFailure.reason}`))

    const started = Date.now()
    await expect(
      resilientFetch('/api/audio/editor?path=x', undefined, {
        firstTimeoutMs: 60,
        retryTimeoutMs: 30,
        label: 'audio/editor',
      }),
    ).rejects.toThrow()
    off()

    // Пул Chromium — 6 соединений на хост; повторов обязано быть больше, иначе последняя попытка
    // снова достанется мёртвому сокету.
    expect(calls.length).toBeGreaterThan(6)
    // И всё это — за обозримое время, а не «навсегда», как было до починки.
    expect(Date.now() - started).toBeLessThan(5000)
    // Отказ обязан стать ВИДИМЫМ (IW-D5): о нём узнаёт слой UI, а не только консоль.
    expect(failures.length).toBe(1)
    expect(failures[0]).toBe(`audio/editor:${calls.length}:timeout`)
  })

  test('повтор доходит до живого соединения — как на замере, где успешной была шестая попытка', async () => {
    globalThis.fetch = hangUntilAttempt(6) as unknown as typeof fetch
    const response = await resilientFetch('/api/projects', undefined, { firstTimeoutMs: 60, retryTimeoutMs: 30 })
    expect(response.status).toBe(200)
    expect(calls.length).toBe(6)
  })

  test('отмена вызывающим не порождает повторов', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const controller = new AbortController()
    const promise = resilientFetch('/api/projects/section?name=x', { signal: controller.signal }, {
      firstTimeoutMs: 5000,
      retryTimeoutMs: 5000,
    })
    setTimeout(() => controller.abort(new DOMException('Ушли со страницы', 'AbortError')), 50)
    await expect(promise).rejects.toThrow()
    expect(calls.length).toBe(1)
  })

  test('ответ сервера любого кода возвращается как есть, без повторов', async () => {
    globalThis.fetch = (async (aInput: unknown): Promise<Response> => {
      calls.push({ url: String(aInput), signal: null })
      return new Response('{"error":"Project not found"}', { status: 404 })
    }) as unknown as typeof fetch
    const response = await resilientFetch('/api/projects/info?id=dead')
    expect(response.status).toBe(404)
    expect(calls.length).toBe(1)
  })

  test('сервер не слушает — попыток немного, отказ приходит быстро', async () => {
    globalThis.fetch = (async (aInput: unknown): Promise<Response> => {
      calls.push({ url: String(aInput), signal: null })
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    const failures: string[] = []
    const off = onRequestFailure((aFailure) => failures.push(aFailure.reason))
    await expect(resilientFetch('/api/projects')).rejects.toThrow()
    off()
    // Мёртвый сервер отвечает отказом сразу, и молотить по нему восемь раз незачем — это другой
    // случай, чем молчащее соединение, и он обязан различаться в следе.
    expect(calls.length).toBe(3)
    expect(failures).toEqual(['network'])
  })
})
