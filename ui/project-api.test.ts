// Замок NP2.4 (new-project): клиентская половина четырёх ручек NP2.1-NP2.3.
//
// Предмет — не «умеет ли слать запрос», а три вещи, каждая из которых уже ломалась в этом доме:
//
//   1) ТЕЛО И МАРШРУТ. Типы запросов объявлены на клиенте ОТДЕЛЬНО от серверных (NP-D18), и сходство
//      держит не компилятор. Значит его обязан держать замок: сервер разбирает `{defaults}`,
//      `{id, targetPath}`, `{id, newName}` — ровно эти тела и проверяются.
//   2) РАЗБОР ОТКАЗА. Новая ручка на сервере прошлой сборки даёт 404 «API route not found», и
//      отличить её от «проекта больше нет» (тоже 404!) можно только по тексту. Спутать их значит
//      либо оборвать инициализацию (память «Новая ручка ломает mounted»), либо сказать владельцу
//      «проект удалён» про совершенно целый проект.
//   3) ДОПИСКА РАСШИРЕНИЯ. Сервер `.gnaural` ТРЕБУЕТ и не дописывает — дописывает клиент, и делает
//      это ровно один помощник.
//
// Подменяется ГЛОБАЛЬНЫЙ fetch, а не модуль: `mock.module` в bun действует на весь прогон и достаётся
// уже загруженным синглтонам чужих файлов (память «GnauralCore/ui boots in bun test»). Через fetch
// работает настоящий resilient-request и настоящий requestJson — то, что и надо запереть.
import { afterEach, describe, expect, test } from 'bun:test'
import type { ProjectInfo } from './protocol'

import {
  describeProjectApiFailure,
  ensureGnauralExtension,
  isApiRouteMissingError,
  isProjectGoneError,
  projectApi,
  type NewProjectDefaults,
} from './project-api'

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

const calls: RecordedCall[] = []
const originalFetch = globalThis.fetch

/** Умолчания здесь ПРОИЗВОЛЬНЫЕ и намеренно не «красивые»: настоящие живут в сторе Настроек
 *  (NP-D16, NP3.1), и замок не должен закреплять ни одного их значения. */
const DEFAULTS: NewProjectDefaults = {
  durationSec: 1234,
  baseFreq: 111,
  beatFreq: 7,
  volL: 0.25,
  volR: 0.75,
  voiceTypeIndex: 3,
}

/** Полная форма ProjectInfo, а не «что-то с id»: ответ ручки типизирован ею, и фикстура другой
 *  формы проверяла бы сквозную передачу на объекте, какого сервер не шлёт. */
const projectFixture = (aId: string, aPath: string): ProjectInfo => ({
  id: aId,
  dir: `C:/var/projects/${aId}`,
  source: { path: aPath, sizeBytes: 900, modifiedAtMs: 1 },
  sourceStatus: 'ok',
  createdAt: '2026-09-15T00:00:00.000Z',
  updatedAt: '2026-09-15T00:00:01.000Z',
  sections: [],
  undoJournalBytes: null,
  projectBytes: 0,
})

/** Отвечает заданным телом и статусом, записывая запрос. */
const stubFetch = (aStatus: number, aPayload: unknown) =>
  async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    calls.push({
      url: String(aInput),
      method: aInit?.method ?? 'GET',
      body: typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null,
    })
    return new Response(JSON.stringify(aPayload), {
      status: aStatus,
      headers: { 'content-type': 'application/json' },
    })
  }

afterEach(() => {
  globalThis.fetch = originalFetch
  calls.length = 0
})

describe('NP2.4: тела и маршруты новых ручек (NP-D2/D3/D4/D5, NP-D16)', () => {
  test('createDefaultProject шлёт POST /api/projects/create-default с {defaults} и отдаёт payload', async () => {
    const payload = { path: 'C:/docs/noname.gnaural', project: projectFixture('noname-1', 'C:/docs/noname.gnaural'), created: true }
    globalThis.fetch = stubFetch(200, payload) as unknown as typeof fetch

    const result = await projectApi.createDefaultProject(DEFAULTS)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/projects/create-default')
    expect(calls[0]?.method).toBe('POST')
    // Именно `{ defaults: … }`, а не шесть полей в корне тела: сервер читает `body.defaults`.
    expect(calls[0]?.body).toEqual({ defaults: DEFAULTS })
    expect(result).toEqual(payload)
    expect(result.created).toBe(true)
  })

  test('resetDefaultProject шлёт POST /api/projects/reset-default с тем же телом', async () => {
    const payload = { path: 'C:/docs/noname.gnaural', project: projectFixture('noname-1', 'C:/docs/noname.gnaural') }
    globalThis.fetch = stubFetch(200, payload) as unknown as typeof fetch

    const result = await projectApi.resetDefaultProject(DEFAULTS)

    expect(calls[0]?.url).toBe('/api/projects/reset-default')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.body).toEqual({ defaults: DEFAULTS })
    expect(result).toEqual(payload)
  })

  test('copyProject шлёт POST /api/projects/copy с {id, targetPath}', async () => {
    const payload = { path: 'C:/docs/copy.gnaural', project: projectFixture('copy-2', 'C:/docs/copy.gnaural') }
    globalThis.fetch = stubFetch(200, payload) as unknown as typeof fetch

    const result = await projectApi.copyProject('src-1', 'C:/docs/copy.gnaural')

    expect(calls[0]?.url).toBe('/api/projects/copy')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.body).toEqual({ id: 'src-1', targetPath: 'C:/docs/copy.gnaural' })
    expect(result).toEqual(payload)
  })

  test('renameProject шлёт POST /api/projects/rename с {id, newName}', async () => {
    const payload = { path: 'C:/docs/new.gnaural', project: projectFixture('new-3', 'C:/docs/new.gnaural') }
    globalThis.fetch = stubFetch(200, payload) as unknown as typeof fetch

    const result = await projectApi.renameProject('src-1', 'new.gnaural')

    expect(calls[0]?.url).toBe('/api/projects/rename')
    expect(calls[0]?.method).toBe('POST')
    // Имя, а не путь: ручка переименовывает файл НА МЕСТЕ.
    expect(calls[0]?.body).toEqual({ id: 'src-1', newName: 'new.gnaural' })
    expect(result).toEqual(payload)
  })
})

describe('NP2.4: разбор отказа (память «Новая ручка ломает mounted»)', () => {
  test('404 «API route not found» — это СТАРЫЙ СЕРВЕР, а не пропавший проект', async () => {
    globalThis.fetch = stubFetch(404, { error: 'API route not found' }) as unknown as typeof fetch

    const error = await projectApi.createDefaultProject(DEFAULTS).then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(isApiRouteMissingError(error)).toBe(true)
    expect(describeProjectApiFailure(error).kind).toBe('route-missing')
    expect(describeProjectApiFailure(error).message).toBe('API route not found')
    // И главное: отказ ПРИШЁЛ значением, а не унёс с собой инициализацию — до сюда мы дошли.
    // `isProjectGoneError` на нём тоже true (статус тот же 404) — это и есть причина, по которой
    // разбор обязан идти через describeProjectApiFailure, а не через голую проверку «404 = ушёл».
    expect(isProjectGoneError(error)).toBe(true)
  })

  test('404 «Project not found» — это ушедший проект, а не отсутствующая ручка', async () => {
    globalThis.fetch = stubFetch(404, { error: 'Project not found' }) as unknown as typeof fetch

    const error = await projectApi.renameProject('gone-1', 'x.gnaural').then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(isApiRouteMissingError(error)).toBe(false)
    expect(describeProjectApiFailure(error).kind).toBe('gone')
  })

  test('409 — коллизия/занятость, текст сервера доезжает до вызывающего целиком', async () => {
    const message = 'Cannot rename: C:/docs/new.gnaural is held by another process (EBUSY) — stop playback and retry'
    globalThis.fetch = stubFetch(409, { error: message }) as unknown as typeof fetch

    const error = await projectApi.renameProject('src-1', 'new.gnaural').then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(describeProjectApiFailure(error)).toEqual({ kind: 'conflict', message })
  })

  test('400 — отказ по форме запроса (негодные умолчания NP-D16)', async () => {
    const message = 'new-project defaults: durationSec is required (the server has no default of its own, NP-D16)'
    globalThis.fetch = stubFetch(400, { error: message }) as unknown as typeof fetch

    const error = await projectApi.createDefaultProject(DEFAULTS).then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(describeProjectApiFailure(error)).toEqual({ kind: 'bad-request', message })
  })

  test('500 — «прочее»: показываем текст сервера, но своего вида ему не выдумываем', async () => {
    globalThis.fetch = stubFetch(500, { error: 'boom' }) as unknown as typeof fetch

    const error = await projectApi.copyProject('src-1', 'C:/docs/copy.gnaural').then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(describeProjectApiFailure(error)).toEqual({ kind: 'other', message: 'boom' })
  })

  test('сервер не ответил вовсе — «сеть», а не ProjectApiError', async () => {
    // Идемпотентный запрос: resilient-request отповторяет своё (для отвергнутого соединения — три
    // попытки) и бросает ИСХОДНУЮ ошибку: ProjectApiError она не является, и разбор обязан это выдержать.
    globalThis.fetch = (async () => {
      throw new Error('connection refused')
    }) as unknown as typeof fetch

    const error = await projectApi.fetchProject('src-1').then(
      () => null,
      (aError: unknown) => aError,
    )

    expect(isApiRouteMissingError(error)).toBe(false)
    expect(describeProjectApiFailure(error)).toEqual({ kind: 'network', message: 'connection refused' })
  })

  test('QF12: неидемпотентный запрос без ответа — «сеть», и исход неизвестен (повтора не было)', async () => {
    // Переименование не повторяется (F-0080): после удавшегося первого старого id нет, и повтор сказал
    // бы «проекта больше нет». Отказ — `OutcomeUnknownError`; текст исходного сбоя сохранён для консоли.
    let requests = 0
    globalThis.fetch = (async () => {
      requests += 1
      throw new Error('connection refused')
    }) as unknown as typeof fetch

    const error = await projectApi.renameProject('src-1', 'new.gnaural').then(
      () => null,
      (aError: unknown) => aError,
    )

    expect({ requests, failure: describeProjectApiFailure(error) })
      .toEqual({ requests: 1, failure: { kind: 'network', message: 'connection refused', outcomeUnknown: true } })
  })
})

describe('NP2.4: ensureGnauralExtension (NP-D5)', () => {
  test('имени без расширения расширение дописывается', () => {
    expect(ensureGnauralExtension('Медитация')).toBe('Медитация.gnaural')
    expect(ensureGnauralExtension('noname')).toBe('noname.gnaural')
  })

  test('уже набранное расширение не дублируется, и его РЕГИСТР сохраняется', () => {
    expect(ensureGnauralExtension('noname.gnaural')).toBe('noname.gnaural')
    expect(ensureGnauralExtension('NONAME.GNAURAL')).toBe('NONAME.GNAURAL')
    expect(ensureGnauralExtension('mix.Gnaural')).toBe('mix.Gnaural')
  })

  test('точка внутри имени расширением не считается — она часть имени', () => {
    expect(ensureGnauralExtension('my.preset')).toBe('my.preset.gnaural')
    expect(ensureGnauralExtension('v1.2.3')).toBe('v1.2.3.gnaural')
  })

  test('пустое имя остаётся пустым: «.gnaural» — скрытый файл, и отказ сервера был бы не про то', () => {
    expect(ensureGnauralExtension('')).toBe('')
    expect(ensureGnauralExtension('   ')).toBe('   ')
  })
})
