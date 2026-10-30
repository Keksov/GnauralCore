// Замок NP2.7 (new-project, NP-D24): клиент шлёт `voiceId` РЯДОМ с индексом.
//
// Предмет — тело запроса, а не поведение движка. Переадресация живёт на сервере
// (MindWaveCore/server/project-voice-state.ts, resolveVoiceMuteTargets) и заперта там; здесь
// запирается единственное, за что отвечает клиент и чего компилятор не удержит: поле обязано ДОЕХАТЬ
// до `/api/audio/voice-mute`. Типы запроса объявлены на клиенте отдельно от серверных (NP-D18) —
// значит сходство держит замок, а не `tsc`.
//
// Подменяется ГЛОБАЛЬНЫЙ fetch, а не модуль (как в project-api.test.ts): `mock.module` в bun
// действует на весь прогон и достаётся уже загруженным синглтонам чужих файлов. Через fetch работает
// настоящий resilient-request и настоящий requestJson — то, что и надо запереть.
import { afterEach, describe, expect, test } from 'bun:test'

import { AudioApiError, audioApi, isAudioApiRouteMissingError } from './audio-api'
import { liveVoiceMuteItems } from './composables/voice-state-model'
import { API_ROUTE_NOT_FOUND_MESSAGE, ProjectApiError, isApiRouteMissingError } from './project-api'

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

const calls: RecordedCall[] = []
const originalFetch = globalThis.fetch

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

describe('applyLiveVoiceMute: тело запроса (NP2.7 / NP-D24)', () => {
  test('РЕШАЮЩИЙ: `voiceId` уходит рядом с индексом, а не вместо него', async () => {
    globalThis.fetch = stubFetch(200, { applied: 1 }) as unknown as typeof fetch

    const result = await audioApi.applyLiveVoiceMute('C:/docs/a.gnaural', [
      { voiceIndex: 1, voiceId: 30, muted: true },
    ])

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/audio/voice-mute')
    expect(calls[0]?.method).toBe('POST')
    // Оба адреса в теле: id — тот, по которому сервер переадресует на загруженный движком состав,
    // индекс — запасной, по которому поймёт сервер прошлой сборки.
    expect(calls[0]?.body).toEqual({
      path: 'C:/docs/a.gnaural',
      items: [{ voiceIndex: 1, voiceId: 30, muted: true }],
    })
    expect(result.applied).toBe(1)
  })

  test('СКВОЗНОЙ: то, что собрал liveVoiceMuteItems, доезжает до тела без потерь', async () => {
    // Ровно путь AudioPage: дамп файла -> элементы -> POST. Без этой связки замок на чистой функции
    // остался бы замком на функции, которую никто не шлёт.
    globalThis.fetch = stubFetch(200, { applied: 2 }) as unknown as typeof fetch

    const items = liveVoiceMuteItems([{ id: 10 }, { id: 20 }, { id: 30 }], [
      { voiceId: 30, muted: true },
      { voiceId: 10, muted: false },
    ])
    await audioApi.applyLiveVoiceMute('C:/docs/a.gnaural', items)

    expect(calls[0]?.body).toEqual({
      path: 'C:/docs/a.gnaural',
      items: [
        { voiceIndex: 2, voiceId: 30, muted: true },
        { voiceIndex: 0, voiceId: 10, muted: false },
      ],
    })
  })

  test('без `voiceId` тело прежнее — поле необязательно и не подставляется само', async () => {
    globalThis.fetch = stubFetch(200, { applied: 1 }) as unknown as typeof fetch

    await audioApi.applyLiveVoiceMute('C:/docs/a.gnaural', [{ voiceIndex: 0, muted: true }])

    expect(calls[0]?.body).toEqual({ path: 'C:/docs/a.gnaural', items: [{ voiceIndex: 0, muted: true }] })
  })
})

// pcm-viz PCV1.2 (PCV-D13): сводка клипа и распознавание «сервер старой сборки».
describe('fetchClipSummary и isAudioApiRouteMissingError (PCV-D13)', () => {
  test('путь уходит закодированным в query; ответ `ok:false` — данные, а не отказ', async () => {
    const refusal = { ok: false as const, filePath: 'C:/a b/клип.wav', revision: 'r1', reason: 'engine says no' }
    globalThis.fetch = stubFetch(200, refusal) as unknown as typeof fetch

    const result = await audioApi.fetchClipSummary('C:/a b/клип.wav')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('GET')
    expect(calls[0]?.url).toBe(`/api/audio/clip-summary?path=${encodeURIComponent('C:/a b/клип.wav')}`)
    expect(result).toEqual(refusal)
  })

  test('404 «API route not found» настоящего requestJson — старый сервер', async () => {
    globalThis.fetch = stubFetch(404, { error: 'API route not found' }) as unknown as typeof fetch

    const error = await audioApi.fetchClipSummary('C:/a.wav').then(() => null, (aError: unknown) => aError)

    expect(error).toBeInstanceOf(AudioApiError)
    expect(isAudioApiRouteMissingError(error)).toBe(true)
  })

  test('распознавалка: 404 с другим текстом — нет; другой статус — нет; ProjectApiError с тем же текстом — нет', () => {
    expect(isAudioApiRouteMissingError(new AudioApiError(404, 'API route not found'))).toBe(true)
    expect(isAudioApiRouteMissingError(new AudioApiError(404, 'Audio file not found'))).toBe(false)
    expect(isAudioApiRouteMissingError(new AudioApiError(500, 'API route not found'))).toBe(false)
    expect(isAudioApiRouteMissingError(new ProjectApiError('API route not found', 404))).toBe(false)
    expect(isAudioApiRouteMissingError(new Error('API route not found'))).toBe(false)
    expect(isAudioApiRouteMissingError(undefined)).toBe(false)
  })

  test('литерал один: двойник и isApiRouteMissingError читают одну константу', () => {
    expect(new AudioApiError(404, API_ROUTE_NOT_FOUND_MESSAGE).message).toBe('API route not found')
    expect(isApiRouteMissingError(new ProjectApiError(API_ROUTE_NOT_FOUND_MESSAGE, 404))).toBe(true)
    expect(isAudioApiRouteMissingError(new AudioApiError(404, API_ROUTE_NOT_FOUND_MESSAGE))).toBe(true)
  })
})
