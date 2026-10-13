// Замок F-0025: зависший или отказавший запрос записи журнала не имеет права остановить журнал до
// конца сеанса.
//
// Ночной прогон 2026-08-12 (T-13): `refs.main` замер на первом же коммите, а файл продолжал
// писаться весь сеанс — три правки, откат по журналу и ещё одна правка не оставили в журнале ни
// следа. На следующем открытии программа честно записала расхождение как «Правку вне программы»:
// файл действительно не лежал ни на одной позиции цепочки.
//
// Механизм — в очереди `use-project`: `state.inFlight` снимается в `finally`, поэтому запрос,
// который НЕ ЗАВЕРШАЕТСЯ (сервер занят длинным рендером, сокет повис), оставляет флаг поднятым
// навсегда, и каждая следующая правка выходит из `sendUndoLogBatch` первой же строкой. Молча:
// бросить в этой ветке некому.
//
// Проверяются обе поставленные страховки:
//   1) у запроса есть СРОК — зависший append отпускает очередь;
//   2) у неудачи есть ПОВТОР по таймеру — прежде повтор случался только потому, что пользователь
//      правил дальше, и сеанс, где сбой пришёлся на последнюю правку, терял её насовсем.
//
// Подменяется ГЛОБАЛЬНЫЙ fetch, а не модуль: `mock.module` в bun действует на весь прогон и в общем
// наборе достаётся уже загруженным синглтонам чужих файлов (память «GnauralCore/ui boots in bun
// test»). Через fetch работает настоящий project-api и настоящая очередь — то, что и надо запереть.
//
// На коде ДО починки замок красный: 0 pass / 2 fail — второй батч не уходит никогда.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { ProjectUndoLogCommitInput } from '../protocol'

import { queueProjectUndoLogCommitsFor, setUndoLogAppendTimeoutMs } from './use-project'

type Behaviour = 'hang' | 'reject' | 'ok'

const appendBodies: string[] = []
let behaviour: Behaviour = 'ok'
let hangSignalAborted = false

const originalFetch = globalThis.fetch

const jsonResponse = (aValue: unknown): Response =>
  new Response(JSON.stringify(aValue), { status: 200, headers: { 'content-type': 'application/json' } })

const stubFetch = async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = String(aInput)
  const body = typeof aInit?.body === 'string' ? aInit.body : ''
  if (url.includes('/api/projects/open')) {
    const path = (JSON.parse(body) as { path: string }).path
    return jsonResponse({ id: `proj-${path}`, path, name: 'stall', createdAt: 0, updatedAt: 0 })
  }
  if (url.includes('/api/projects/undo-log/append')) {
    appendBodies.push(body)
    if (behaviour === 'reject') throw new Error('network down')
    if (behaviour === 'hang') {
      // Настоящий зависший запрос: сам не отвечает, отпускает только по сроку вызывающего.
      return await new Promise<Response>((aResolve, aReject) => {
        aInit?.signal?.addEventListener('abort', () => {
          hangSignalAborted = true
          aReject(new Error('TimeoutError'))
        })
      })
    }
    // `appended`/`skipped` — ЧИСЛА (сколько принято от начала батча), а не списки: очередь режет
    // отправленное срезом. Список вместо числа даёт NaN, батч не считается принятым, и очередь
    // повторяет его вечно — на этом тест сначала и поймал сам себя.
    const commits = (JSON.parse(body) as { commits: { cid: string }[] }).commits
    return jsonResponse({ appended: commits.length, skipped: 0, rejectedFrom: null, main: commits.at(-1)?.cid ?? null })
  }
  if (url.includes('/api/projects/undo-log/refs')) return jsonResponse({ ok: true })
  return jsonResponse({})
}

const commit = (aCid: string): ProjectUndoLogCommitInput => ({
  cid: aCid,
  parent: null,
  type: 'delta',
  atMs: 0,
  payload: { kind: 'point-move', voices: [] },
})

// В общем наборе через тот же глобальный fetch идут очереди чужих файлов — считаем ТОЛЬКО свой
// проект, иначе оракул меряет посторонний трафик (и однажды уже померил: тест падал в наборе и
// проходил в одиночку).
const sentCidsFor = (aPath: string): string[] =>
  appendBodies
    .map((aBody) => JSON.parse(aBody) as { id: string; commits: { cid: string }[] })
    .filter((aReq) => aReq.id === `proj-${aPath}`)
    .flatMap((aReq) => aReq.commits.map((aC) => aC.cid))

const waitFor = async (aWhat: () => boolean, aTimeoutMs = 4000): Promise<boolean> => {
  const deadline = Date.now() + aTimeoutMs
  while (Date.now() < deadline) {
    if (aWhat()) return true
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
  return aWhat()
}

describe('F-0025: очередь журнала не застревает на зависшем запросе', () => {
  beforeEach(() => {
    appendBodies.length = 0
    hangSignalAborted = false
    behaviour = 'ok'
    setUndoLogAppendTimeoutMs(300)
    globalThis.fetch = stubFetch as unknown as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    setUndoLogAppendTimeoutMs(20_000)
  })

  test('зависший append отпускает очередь по сроку, следующая правка уходит на сервер', async () => {
    const path = '/stall/a.gnaural'
    behaviour = 'hang'
    queueProjectUndoLogCommitsFor(path, [commit('c1')])
    expect(await waitFor(() => sentCidsFor(path).includes('c1'))).toBe(true)

    // Правка приходит, пока первый запрос ещё висит: прежде она молча оставалась в очереди навсегда.
    behaviour = 'ok'
    queueProjectUndoLogCommitsFor(path, [commit('c2')])

    // Второй батч уходит ТОЛЬКО если очередь отпустило сроком — это и есть предмет замка.
    expect(await waitFor(() => sentCidsFor(path).includes('c2'))).toBe(true)
    expect(hangSignalAborted).toBe(true) // снял её именно срок, а не что-то ещё
    // Потерянный батч не забыт: c1 уезжает вместе с c2 (append идемпотентен по cid).
    expect(sentCidsFor(path).filter((aCid) => aCid === 'c1').length).toBeGreaterThanOrEqual(2)
  })

  test('после отказа сети повтор идёт САМ, без новой правки', async () => {
    const path = '/stall/b.gnaural'
    behaviour = 'reject'
    queueProjectUndoLogCommitsFor(path, [commit('r1')])
    expect(await waitFor(() => sentCidsFor(path).includes('r1'))).toBe(true)

    behaviour = 'ok'
    // Ничего больше не делаем — правок нет. Раньше запись ждала бы следующего жеста пользователя.
    // Ждём именно ПОВТОР ЭТОГО коммита; срок щедрый — под полным набором таймеры не спешат.
    const retried = await waitFor(() => sentCidsFor(path).filter((aCid) => aCid === 'r1').length >= 2, 9000)
    expect(retried).toBe(true)
  })
})
