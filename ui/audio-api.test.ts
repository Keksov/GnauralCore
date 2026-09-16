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

import { audioApi } from './audio-api'
import { liveVoiceMuteItems } from './composables/voice-state-model'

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
