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
// QF12 (F-0080): всё это — про запрос, объявленный идемпотентным (`idempotent: true`); неидемпотентный
// идёт одной попыткой — его свойства в конце файла.
import { afterEach, describe, expect, test } from 'bun:test'

import { idempotent, longWork, onRequestFailure, OutcomeUnknownError, resilientFetch, singleAttemptTimeoutMs } from './resilient-request'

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
        idempotent: true,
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
    const response = await resilientFetch('/api/projects', undefined, { firstTimeoutMs: 60, retryTimeoutMs: 30, idempotent: true })
    expect(response.status).toBe(200)
    expect(calls.length).toBe(6)
  })

  test('отмена вызывающим не порождает повторов', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const controller = new AbortController()
    const promise = resilientFetch('/api/projects/section?name=x', { signal: controller.signal }, {
      firstTimeoutMs: 5000,
      retryTimeoutMs: 5000,
      idempotent: true,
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
    const response = await resilientFetch('/api/projects/info?id=dead', undefined, { idempotent: true })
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
    await expect(resilientFetch('/api/projects', undefined, { idempotent: true })).rejects.toThrow()
    off()
    // Мёртвый сервер отвечает отказом сразу, и молотить по нему восемь раз незачем — это другой
    // случай, чем молчащее соединение, и он обязан различаться в следе.
    expect(calls.length).toBe(3)
    expect(failures).toEqual(['network'])
  })
})

// QF12 (F-0080): повтор — только у запроса, объявленного идемпотентным. Здесь — свойства самой обёртки на
// коротких сроках; по каждому методу API настоящим вызовом — request-idempotency.test.ts.
describe('QF12 (F-0080): неидемпотентный запрос идёт одной попыткой', () => {
  const SHORT = { firstTimeoutMs: 60, retryTimeoutMs: 30 } as const

  test('молчание: одна попытка со сроком всей серии, отказ — «исход неизвестен», свидетель извещён', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const failures: string[] = []
    const off = onRequestFailure((aFailure) => failures.push(`${aFailure.attempts}:${aFailure.reason}`))
    const started = Date.now()
    const error = await resilientFetch('/api/projects/copy', { method: 'POST' }, SHORT).then(() => null, (aError: unknown) => aError)
    const elapsed = Date.now() - started
    off()

    expect({ calls: calls.length, unknown: error instanceof OutcomeUnknownError, reason: (error as OutcomeUnknownError | null)?.reason, failures })
      .toEqual({ calls: 1, unknown: true, reason: 'timeout', failures: ['1:timeout'] })
    // Срок попытки — не первый срок серии, а вся серия: столько ждал бы владелец и идемпотентного запроса.
    const budget = singleAttemptTimeoutMs(SHORT)
    expect(budget).toBeGreaterThan(SHORT.firstTimeoutMs)
    expect(calls[0]!.signal).not.toBeNull()
    expect(elapsed).toBeGreaterThanOrEqual(budget - 20)
    expect(elapsed).toBeLessThan(5000)
  })

  test('ответ позже срока первой попытки, но в пределах серии — доходит до вызывающего, второго запроса нет', async () => {
    // Именно случай находки: занятый сервер выполнил запрос и ответил поздно.
    const lateMs = SHORT.firstTimeoutMs * 3
    expect(lateMs).toBeLessThan(singleAttemptTimeoutMs(SHORT))
    globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
      calls.push({ url: String(aInput), signal: aInit?.signal ?? null })
      return await new Promise<Response>((aResolve, aReject) => {
        const timer = setTimeout(() => aResolve(new Response('{"path":"C:/x.gnaural"}', { status: 200 })), lateMs)
        aInit?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          aReject(aInit.signal!.reason)
        })
      })
    }) as unknown as typeof fetch

    const response = await resilientFetch('/api/projects/copy', { method: 'POST' }, SHORT)
    expect({ status: response.status, calls: calls.length }).toEqual({ status: 200, calls: 1 })
  })

  test('обрыв: одна попытка, отказ — «исход неизвестен»; у идемпотентного тот же обрыв повторяется', async () => {
    globalThis.fetch = (async (aInput: unknown): Promise<Response> => {
      calls.push({ url: String(aInput), signal: null })
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    const once = await resilientFetch('/api/projects/rename', { method: 'POST' }).then(() => null, (aError: unknown) => aError)
    const onceCalls = calls.length
    calls.length = 0
    const repeated = await resilientFetch('/api/projects/section', { method: 'POST' }, { idempotent: true }).then(() => null, (aError: unknown) => aError)

    expect({
      once: [onceCalls, once instanceof OutcomeUnknownError, (once as OutcomeUnknownError | null)?.reason],
      // Идемпотентный отказ — прежнего типа: правило повтора записи (write-retry.ts) различает его по TypeError.
      repeated: [calls.length, repeated instanceof TypeError],
    }).toEqual({ once: [1, true, 'network'], repeated: [3, true] })
  })

  test('F-0088: долгая работа (`longWork`) — одна попытка со сроком серии, отказ обычный, а не «исход неизвестен»', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const started = Date.now()
    const error = await resilientFetch('/api/audio/schedule?path=x', undefined, longWork(SHORT)).then(() => null, (aError: unknown) => aError)
    const elapsed = Date.now() - started
    expect({ calls: calls.length, unknown: error instanceof OutcomeUnknownError, timeout: error instanceof DOMException && error.name === 'TimeoutError' })
      .toEqual({ calls: 1, unknown: false, timeout: true })
    expect(elapsed).toBeGreaterThanOrEqual(singleAttemptTimeoutMs(SHORT) - 20)
  })

  test('F-0088 (замечание 8 критика QF12): обрыв соединения у долгой работы повторяется, как у идемпотентной', async () => {
    globalThis.fetch = (async (aInput: unknown): Promise<Response> => {
      calls.push({ url: String(aInput), signal: null })
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    const long = await resilientFetch('/api/audio/schedule?path=x', undefined, longWork(SHORT)).then(() => null, (aError: unknown) => aError)
    const longCalls = calls.length
    calls.length = 0
    await resilientFetch('/api/audio/schedule?path=x', undefined, idempotent(SHORT)).catch(() => undefined)
    // Отвергнутое соединение долгую работу не начинало: повтор на новом сокете ей безопасен и полезен.
    expect({ long: longCalls, idempotent: calls.length, type: long instanceof TypeError }).toEqual({ long: calls.length, idempotent: 3, type: true })
  })

  test('отмена вызывающим — не «исход неизвестен», а его собственная отмена, как прежде', async () => {
    globalThis.fetch = hangingFetch as unknown as typeof fetch
    const controller = new AbortController()
    const promise = resilientFetch('/api/projects/copy', { method: 'POST', signal: controller.signal }, { firstTimeoutMs: 5000 })
    const reason = new DOMException('Ушли со страницы', 'AbortError')
    setTimeout(() => controller.abort(reason), 50)
    const error = await promise.then(() => null, (aError: unknown) => aError)
    expect({ calls: calls.length, unknown: error instanceof OutcomeUnknownError }).toEqual({ calls: 1, unknown: false })
  })
})
