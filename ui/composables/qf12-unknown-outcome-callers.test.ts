// ЗАМОК QF12 (F-0080), вторая очередь — НЕИЗВЕСТНЫЙ ИСХОД У ВЫЗЫВАЮЩИХ (замечания 2, 3 критика QF12 и
// п. 8 — замечание критика QF13).
//
//   * «Очистить» без ответа сервера (замечание 2). Сброс noname неидемпотентен и не повторяется; сервер
//     мог его доделать после обрыва. Прежде `reset-end` нёс `project: null` — «сброс не состоялся», и
//     use-project (QF8) пускал отложенные записи секций старого noname дальше: вид стёртого проекта
//     ложился в, может быть, чистый. Теперь событие несёт «исход неизвестен» и путь noname, и недописанное
//     noname выбрасывается, как при удачном сбросе. Отказ, на который сервер ОТВЕТИЛ, — по-прежнему «не
//     состоялся»: недописанное остаётся. Чужой проект не трогается ни в одном случае.
//   * Удаление ветки журнала (замечание 3). Повтор после удавшейся первой попытки (и устаревший список
//     панели) получает 404 «Unknown commit: <tip>» — ветки нет, цель достигнута: вызывающий отдаёт
//     `{ deleted: 0 }`, и слой дорожек перечитывает ветки так же, как после удаления. «Project not found»
//     (тоже 404) — другое: отказ. Фраза сверяется с исходником сервера.
//   * Чтение базы серии секций (п. 8). Отказ чтения продолжает серию с её плашкой — тоста свидетеля
//     рядом быть не должно (сообщение одно).
//
// КАК УСТРОЕН. Настоящие use-project, project-api, resilient-request; подменён только `fetch` (сервер с
// отказами, заданными тестом). Серии секций — своё состояние (isolateSectionWritesForTests) с часами,
// которые не идут сами: повтор не выстрелит без теста. Свои пути и id (`qf12c-…`); чужой трафик уходит
// в прежний fetch нетронутым.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { projectApi, SERVER_UNKNOWN_COMMIT_PREFIX } from '../project-api'
import { onRequestFailure, type RequestFailure } from '../resilient-request'
import {
  deleteProjectUndoLogBranchFor,
  isolateSectionWritesForTests,
  unwrittenProjectSectionsFailure,
  updateProjectSectionNowFor,
  writeProjectSectionNowFor,
} from './use-project'
import type { WriteRetryClock } from './write-retry'

const TAG = 'qf12c'
const NONAME = `C:\\${TAG}\\documents\\noname.gnaural`
const OTHER = `C:\\${TAG}\\other.gnaural`
const BRANCHES = `C:\\${TAG}\\branches.gnaural`
const SERIES = `C:\\${TAG}\\series.gnaural`
const idOf = (aPath: string): string => `${TAG}-${aPath.split('\\').pop()!.replace('.gnaural', '')}`

type Answer = Response | 'refuse'
/** Ответ «сервера» на запрос — задаёт тест. Пусто — правдоподобный успех. */
let answer: (aPath: string, aMethod: string, aBody: Record<string, unknown>) => Answer | null = () => null
const requests: string[] = []
const heard: RequestFailure[] = []

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const info = (aPath: string): Record<string, unknown> => ({ id: idOf(aPath), dir: `C:\\${TAG}\\projects\\${idOf(aPath)}`, source: { path: aPath } })
const BUSY_WRITE = { error: `EPERM: operation not permitted, rename 'C:\\${TAG}\\p\\.project.scp.json.tmp-1' -> 'C:\\${TAG}\\p\\project.scp.json'` }

const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalInfo = console.info
const originalError = console.error
let offFailure: (() => void) | null = null
let restoreSections: (() => void) | null = null

/** Часы повторов серий, которые не идут сами: таймер повтора не выстрелит посреди проверки. */
let nextTimer = 1
const clock: WriteRetryClock = {
  now: () => 1_000_000,
  setTimeout: () => nextTimer++,
  clearTimeout: () => undefined,
}

beforeAll(() => {
  console.warn = () => { /* отказы предмета замка говорливы; проверки читают состояние */ }
  console.info = () => undefined
  console.error = () => undefined
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const path = url.split('?')[0]!
    const method = aInit?.method ?? 'GET'
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    const query = new URL(url, 'http://qf12c.local').searchParams
    const own = String(body.path ?? '').includes(`\\${TAG}\\`)
      || String(body.id ?? '').startsWith(`${TAG}-`)
      || (query.get('id') ?? '').startsWith(`${TAG}-`)
      || path === '/api/projects/reset-default'
    if (!own) return await originalFetch(aInput as RequestInfo, aInit)
    requests.push(`${method} ${path}`)
    const given = answer(path, method, body)
    if (given === 'refuse') throw new TypeError(`${TAG}: connection refused`)
    if (given !== null) return given
    if (path === '/api/projects/open') return json(info(body.path as string))
    if (path === '/api/projects/section' && method === 'GET') return json({ id: query.get('id'), name: query.get('name'), value: null })
    return json({})
  }) as unknown as typeof fetch
  offFailure = onRequestFailure((aFailure) => {
    if (aFailure.message.startsWith(`${TAG}:`)) heard.push(aFailure)
  })
  restoreSections = isolateSectionWritesForTests(clock)
})

afterAll(() => {
  restoreSections?.()
  offFailure?.()
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  console.info = originalInfo
  console.error = originalError
})

/** Завести серию записи секции у проекта файла: запись получает «занят» — серия с плашкой. */
async function startSeries(aPath: string, aName: string): Promise<void> {
  const previous = answer
  answer = (aRequestPath, aMethod, aBody) =>
    aRequestPath === '/api/projects/section' && aMethod === 'POST' && aBody.id === idOf(aPath) ? json(BUSY_WRITE, 500) : previous(aRequestPath, aMethod, aBody)
  await writeProjectSectionNowFor(aPath, aName, { qf12: aName })
  answer = previous
}

const DEFAULTS = { durationSec: 60, baseFreq: 200, beatFreq: 10, volL: 0.5, volR: 0.5, voiceTypeIndex: 0 } as never

describe('QF12 (замечание 2): «Очистить» без ответа — недописанное noname не ложится в, может быть, чистый', () => {
  test('сервер не ответил на сброс: серии noname закрыты, серия чужого проекта жива', async () => {
    await startSeries(NONAME, 'gtrackLanes')
    await startSeries(OTHER, 'gtrackLanes')
    expect({ noname: unwrittenProjectSectionsFailure(idOf(NONAME)) !== null, other: unwrittenProjectSectionsFailure(idOf(OTHER)) !== null })
      .toEqual({ noname: true, other: true })

    answer = (aPath) => (aPath === '/api/projects/reset-default' ? 'refuse' : null)
    const error = await projectApi.resetDefaultProject(DEFAULTS, undefined, NONAME).then(() => null, (aError: unknown) => aError)
    answer = () => null

    expect({
      outcome: (error as Error | null)?.name,
      noname: unwrittenProjectSectionsFailure(idOf(NONAME)),
      other: unwrittenProjectSectionsFailure(idOf(OTHER)) !== null,
    }).toEqual({ outcome: 'OutcomeUnknownError', noname: null, other: true })
  })

  test('сервер ОТВЕТИЛ отказом — сброс не состоялся: недописанное noname остаётся (QF8, как прежде)', async () => {
    await startSeries(NONAME, 'mixExcluded')
    answer = (aPath) => (aPath === '/api/projects/reset-default' ? json({ error: 'noname.gnaural is held by another process (EBUSY)' }, 409) : null)
    await projectApi.resetDefaultProject(DEFAULTS, undefined, NONAME).catch(() => undefined)
    answer = () => null
    expect(unwrittenProjectSectionsFailure(idOf(NONAME)) !== null).toBe(true)
  })
})

describe('QF12 (замечание 3): удаление ветки журнала — 404 «Unknown commit» значит «ветки нет»', () => {
  test('404 «Unknown commit: <tip>» — { deleted: 0 }; «Project not found» и чужая верхушка — отказ', async () => {
    const outcomes: Record<string, unknown> = {}
    for (const [name, refusal] of [
      ['ветки нет', json({ error: `${SERVER_UNKNOWN_COMMIT_PREFIX}c7` }, 404)],
      ['проекта нет', json({ error: 'Project not found' }, 404)],
      ['не та верхушка', json({ error: `${SERVER_UNKNOWN_COMMIT_PREFIX}c8` }, 404)],
      ['под тегом', json({ error: 'Branch is tagged at c7; remove the tag first' }, 409)],
    ] as const) {
      answer = (aPath) => (aPath === '/api/projects/undo-log/delete-branch' ? refusal.clone() : null)
      const result = await deleteProjectUndoLogBranchFor(BRANCHES, 'c7')
      outcomes[name] = result !== null && 'error' in result ? 'error' : result
    }
    answer = () => null
    expect(outcomes).toEqual({ 'ветки нет': { deleted: 0 }, 'проекта нет': 'error', 'не та верхушка': 'error', 'под тегом': 'error' })
  })

  test('фраза — та, что пишет сервер (version-log-store.ts, deleteBranch, под 404)', () => {
    const store = readFileSync(resolve(import.meta.dir, '..', '..', '..', 'MindWaveCore', 'server', 'version-log-store.ts'), 'utf8')
    const deleteBranch = store.slice(store.indexOf('public async deleteBranch('), store.indexOf('public async deleteBranch(') + 400)
    expect(deleteBranch).toContain(`throw new VersionLogError(404, \`${SERVER_UNKNOWN_COMMIT_PREFIX}\${aTip}\`)`)
  })
})

describe('QF12 (п. 8, замечание критика QF13): отказ чтения базы серии — плашка серии, тоста нет', () => {
  test('сервер не ответил на чтение секции под изменение: серия заведена, свидетель молчит', async () => {
    heard.length = 0
    answer = (aPath, aMethod) => (aPath === '/api/projects/section' && aMethod === 'GET' ? 'refuse' : null)
    await updateProjectSectionNowFor(SERIES, 'voiceState', (aStored) => ({ ...(aStored as object | null ?? {}), 1: { muted: true } }))
    answer = () => null
    expect({
      reads: requests.filter((aRequest) => aRequest === 'GET /api/projects/section').length > 0,
      series: unwrittenProjectSectionsFailure(idOf(SERIES)) !== null,
      toasts: heard.map((aFailure) => `${aFailure.carries}|${aFailure.label}`),
    }).toEqual({ reads: true, series: true, toasts: [] })
  })
})
