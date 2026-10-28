// ЗАМОК ET2.3 (editor-tabs, ET-D10, ET-D15) — ПРОЕКТЫ ПО ПУТИ: КАРТА БЕЗ ОБЩЕГО «ТЕКУЩЕГО».
//
// Что было. useProject держал ОДИН текущий проект. getProjectForPath для пути, который не текущий и не
// открывается сейчас, звал projectApi.openProject на КАЖДЫЙ вызов — без кэша (каждая запись и чтение
// секции чужого файла — лишний запрос на сервер). А смена файла (openProjectForFile) первой строкой
// слала ВСЕ отложенные записи разом (flushPendingProjectWrites) — при нескольких вкладках открытие одной
// не вправе сбрасывать записи остальных: запись и так адресована проекту, а не «текущему».
//
// Что стало. Проекты не-текущих путей лежат в карте по пути: первый вызов открывает, параллельные делят
// одно обещание, последующие берут из карты. Отказ открытия в карту не попадает. Запись не переживает
// серверный проект: 404 «проект исчез», удаление и переименование её снимают. Устаревшее открытие (файл
// сменили) текущим не становится, но проект ЕГО пути ложится в карту. Смена файла не сбрасывает записи.
//
// КАК УСТРОЕН. Настоящие use-project, project-api и resilient-request; подменён `fetch` (сервер со счётом
// открытий по пути, воротами и отказами, заданными тестом) и часы серий секций (повторов здесь нет).
//
// ДИСЦИПЛИНА ОБЩЕГО ПРОГОНА. Свои пути (`C:\et23\…`) и id (`et23-…`); стаб отвечает только своим; серии
// секций — свои (isolateSectionWritesForTests); отложенные записи дописываются в НАШ стаб до его снятия;
// всё подменённое возвращается в afterAll, открытый здесь проект закрывается.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { projectApi } from '../project-api'
import {
  closeCurrentProject,
  flushPendingProjectWritesAwaited,
  getProjectForPath,
  isolateSectionWritesForTests,
  openProjectForFile,
  useProject,
  writeProjectSection,
  writeProjectSectionFor,
} from './use-project'
import type { WriteRetryClock } from './write-retry'

const TAG = 'et23'
const pathOf = (aName: string): string => `C:\\${TAG}\\${aName}.gnaural`
const idOf = (aName: string): string => `${TAG}-${aName}`
const nameOfPath = (aPath: string): string => aPath.split('\\').pop()!.replace('.gnaural', '')

// ── Подменённый сервер ────────────────────────────────────────────────────────────────────────────

const opens = new Map<string, number>()
/** Ворота открытия по пути: ответ ждёт сигнала (медленный сервер). */
const openGates = new Map<string, Promise<void>>()
/** Сколько ближайших открытий пути отказать (400 — без повторов обёртки). */
const openRefusals = new Map<string, number>()
/** id, чьи записи секций сервер отвергает 404 «Project not found». */
const goneIds = new Set<string>()
const sectionPosts: { readonly id: string; readonly name: string; readonly value: unknown; readonly at: number }[] = []
let inFlight = 0

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const infoOf = (aPath: string): Record<string, unknown> =>
  ({ id: idOf(nameOfPath(aPath)), dir: `C:\\${TAG}\\projects\\${idOf(nameOfPath(aPath))}`, source: { path: aPath }, sections: [] })
const bodyOf = (aInit?: RequestInit): Record<string, unknown> =>
  typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}

const originalFetch = globalThis.fetch
const originalWarn = console.warn
let restoreSections: (() => void) | null = null

/** Часы серий секций без срабатываний: повторов здесь не ждём (отказ записи заводит серию и бросает её). */
const idleClock: WriteRetryClock = {
  now: () => Date.now(),
  setTimeout: () => 0,
  clearTimeout: () => undefined,
}

const opensOf = (aName: string): number => opens.get(pathOf(aName)) ?? 0
const postsOf = (aName: string): number => sectionPosts.filter((aPost) => aPost.id === idOf(aName)).length
const currentId = (): string | null => useProject().currentProject.value?.id ?? null

async function until(aCondition: () => boolean, aMs = 4000): Promise<boolean> {
  const deadline = Date.now() + aMs
  while (!aCondition() && Date.now() < deadline) await Bun.sleep(5)
  return aCondition()
}

beforeAll(() => {
  console.warn = () => { /* отказы предмета замка говорливы; проверки читают состояние */ }
  restoreSections = isolateSectionWritesForTests(idleClock)
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const path = url.split('?')[0]
    const body = bodyOf(aInit)
    const query = new URL(url, 'http://et23.local').searchParams
    const ownPath = typeof body.path === 'string' && body.path.includes(`\\${TAG}\\`)
    const ownId = String(body.id ?? '').startsWith(`${TAG}-`) || (query.get('id') ?? '').startsWith(`${TAG}-`)
    if (!ownPath && !ownId) return await originalFetch(aInput as RequestInfo, aInit)
    inFlight += 1
    try {
      if (path === '/api/projects/open') {
        const docPath = body.path as string
        opens.set(docPath, (opens.get(docPath) ?? 0) + 1)
        const gate = openGates.get(docPath)
        if (gate !== undefined) {
          inFlight -= 1 // висящее открытие не держит «затишье»
          await gate
          inFlight += 1
        }
        const refusals = openRefusals.get(docPath) ?? 0
        if (refusals > 0) {
          openRefusals.set(docPath, refusals - 1)
          return json({ error: 'cannot open the project' }, 400)
        }
        return json(infoOf(docPath))
      }
      if (path === '/api/projects/section' && aInit?.method === 'POST') {
        const id = body.id as string
        sectionPosts.push({ id, name: body.name as string, value: body.value, at: Date.now() })
        if (goneIds.has(id)) return json({ error: 'Project not found' }, 404)
        return json({ id, sections: [body.name] })
      }
      if (path === '/api/projects' && aInit?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      if (path === '/api/projects/rename') {
        const newPath = pathOf(String(body.newName).replace('.gnaural', ''))
        return json({ path: newPath, project: infoOf(newPath) })
      }
      return json(null)
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
})

beforeEach(() => {
  closeCurrentProject()
  openGates.clear()
  openRefusals.clear()
  goneIds.clear()
})

afterAll(async () => {
  await until(() => inFlight === 0)
  // Недописанное — в НАШ стаб, пока он стоит: иначе таймеры долетят в чужой.
  await flushPendingProjectWritesAwaited(1000)
  await until(() => inFlight === 0)
  closeCurrentProject()
  restoreSections?.()
  globalThis.fetch = originalFetch
  console.warn = originalWarn
})

describe('ET2.3: проекты не-текущих путей — в карте по пути', () => {
  test('второй и параллельный getProjectForPath(B) не ходят на сервер повторно', async () => {
    await openProjectForFile(pathOf('cache-a'))
    const target = pathOf('cache-b')

    const [first, second] = await Promise.all([getProjectForPath(target), getProjectForPath(target)])
    const third = await getProjectForPath(target)
    // Тот же файл другим написанием пути (слэши, регистр) — тот же ключ карты.
    const spelled = await getProjectForPath('c:/ET23/cache-b.gnaural')

    expect({ opens: opensOf('cache-b'), ids: [first?.id, second?.id, third?.id, spelled?.id] })
      .toEqual({ opens: 1, ids: [idOf('cache-b'), idOf('cache-b'), idOf('cache-b'), idOf('cache-b')] })
  })

  test('getProjectForPath(B) не меняет текущий проект: он остаётся проектом A', async () => {
    await openProjectForFile(pathOf('keep-a'))
    expect(currentId()).toBe(idOf('keep-a'))

    const other = await getProjectForPath(pathOf('keep-b'))
    await getProjectForPath(pathOf('keep-b'))

    expect({ other: other?.id, current: currentId(), opens: opensOf('keep-b') })
      .toEqual({ other: idOf('keep-b'), current: idOf('keep-a'), opens: 1 })
    // Текущий путь — по-прежнему из текущего, без нового запроса.
    await getProjectForPath(pathOf('keep-a'))
    expect(opensOf('keep-a')).toBe(1)
  })

  test('отказ открытия не-текущего пути не кэшируется: следующий вызов пробует снова', async () => {
    await openProjectForFile(pathOf('fail-a'))
    openRefusals.set(pathOf('fail-b'), 1)

    const refused = await getProjectForPath(pathOf('fail-b'))
    const retried = await getProjectForPath(pathOf('fail-b'))
    const cached = await getProjectForPath(pathOf('fail-b'))

    expect({ refused, retried: retried?.id, cached: cached?.id, opens: opensOf('fail-b') })
      .toEqual({ refused: null, retried: idOf('fail-b'), cached: idOf('fail-b'), opens: 2 })
  })
})

describe('ET2.3: запись карты не переживает серверный проект', () => {
  test('удаление проекта (настоящий deleteProject) снимает запись: следующий вызов открывает заново', async () => {
    await openProjectForFile(pathOf('del-a'))
    await getProjectForPath(pathOf('del-b'))
    await getProjectForPath(pathOf('del-b'))
    expect(opensOf('del-b')).toBe(1)

    await projectApi.deleteProject(idOf('del-b'))
    const reopened = await getProjectForPath(pathOf('del-b'))
    await getProjectForPath(pathOf('del-b'))

    expect({ id: reopened?.id, opens: opensOf('del-b') }).toEqual({ id: idOf('del-b'), opens: 2 })
  })

  test('переименование B → B2: B2 берётся из события без запроса, запись B снята', async () => {
    await openProjectForFile(pathOf('ren-a'))
    await getProjectForPath(pathOf('ren-b'))

    const result = await projectApi.renameProject(idOf('ren-b'), 'ren-b2.gnaural')
    expect(result.path).toBe(pathOf('ren-b2'))

    const renamed = await getProjectForPath(pathOf('ren-b2'))
    expect({ id: renamed?.id, opensOfNew: opensOf('ren-b2') }).toEqual({ id: idOf('ren-b2'), opensOfNew: 0 })

    await getProjectForPath(pathOf('ren-b'))
    expect(opensOf('ren-b')).toBe(2)
  })

  test('404 «Project not found» на записи для B снимает запись: следующий вызов открывает заново', async () => {
    await openProjectForFile(pathOf('gone-a'))
    await getProjectForPath(pathOf('gone-b'))
    expect(opensOf('gone-b')).toBe(1)

    goneIds.add(idOf('gone-b'))
    writeProjectSectionFor(pathOf('gone-b'), 'view', { zoom: 1 })
    expect(await until(() => postsOf('gone-b') > 0)).toBe(true)
    await until(() => inFlight === 0)
    await Bun.sleep(5)
    goneIds.clear()

    const reopened = await getProjectForPath(pathOf('gone-b'))
    expect({ id: reopened?.id, opens: opensOf('gone-b') }).toEqual({ id: idOf('gone-b'), opens: 2 })
    // Проект файла на экране от чужого 404 не пострадал.
    expect(currentId()).toBe(idOf('gone-a'))
  })
})

describe('ET2.3: устаревшее открытие и смена файла', () => {
  test('поздний ответ устаревшего открытия A не становится текущим, но ложится в карту под путём A', async () => {
    let release: () => void = () => undefined
    openGates.set(pathOf('late-a'), new Promise<void>((aResolve) => { release = aResolve }))

    const slow = openProjectForFile(pathOf('late-a'))
    await openProjectForFile(pathOf('late-b'))
    expect(currentId()).toBe(idOf('late-b'))

    release()
    const lateInfo = await slow
    expect(lateInfo?.id).toBe(idOf('late-a'))
    openGates.clear()

    const fromMap = await getProjectForPath(pathOf('late-a'))
    expect({ current: currentId(), fromMap: fromMap?.id, opens: opensOf('late-a') })
      .toEqual({ current: idOf('late-b'), fromMap: idOf('late-a'), opens: 1 })
  })

  test('прежний текущий после смены файла остаётся в карте: его getProjectForPath не открывает заново', async () => {
    await openProjectForFile(pathOf('sw-a'))
    await openProjectForFile(pathOf('sw-b'))

    const previous = await getProjectForPath(pathOf('sw-a'))

    expect({ previous: previous?.id, current: currentId(), opens: opensOf('sw-a') })
      .toEqual({ previous: idOf('sw-a'), current: idOf('sw-b'), opens: 1 })
  })

  test('смена файла не сбрасывает отложенную запись секции прежнего: она уходит по своему дебаунсу', async () => {
    await openProjectForFile(pathOf('wr-a'))
    const queuedAt = Date.now()
    writeProjectSection('view', { zoom: 2 })

    await openProjectForFile(pathOf('wr-b'))
    // Открытие B прошло круг до сервера и обратно; запись A не должна была уйти по смене файла.
    expect(postsOf('wr-a')).toBe(0)

    expect(await until(() => postsOf('wr-a') > 0)).toBe(true)
    const sentAfter = sectionPosts.find((aPost) => aPost.id === idOf('wr-a'))!.at - queuedAt
    // Дебаунс секции — 500 мс (запас на дрожание таймеров).
    expect(sentAfter).toBeGreaterThanOrEqual(400)
    expect(sectionPosts.find((aPost) => aPost.id === idOf('wr-a'))!.value).toEqual({ zoom: 2 })
  })

  test('закрытие вкладки по-прежнему сбрасывает отложенные записи сразу', async () => {
    await openProjectForFile(pathOf('cl-a'))
    writeProjectSection('view', { zoom: 3 })

    closeCurrentProject()

    expect(await until(() => postsOf('cl-a') > 0, 300)).toBe(true)
  })
})
