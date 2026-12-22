// ЗАМОК QF8 (F-0073, F-0081) — ЗАПИСЬ СЕКЦИИ ПРОЕКТА НЕ ТЕРЯЕТСЯ МОЛЧА; «ПРОЕКТ ИСЧЕЗ» ОТКРЫВАЕТ ЕГО ЗАНОВО.
//
// F-0073. Запись секции (`project.scp.json`) отвечала 500 «EPERM rename …project.scp.json.tmp-…»
// (3 из 22 прогонов np34, QF4), а клиент писал только console.warn: раскладка дорожек, вид графиков,
// исключение из микса терялись, повтора не было. Сервер теперь повторяет rename сам (замок —
// MindWaveCore/server/project-store.test.ts, блоки QF8), но в ограниченном бюджете: дальше — клиент, по
// правилу QF1 (решение владельца QF-D1, write-retry.ts): повтор с растущей паузой, плашка при
// затянувшемся отказе, одна на серию, уходит после записи; пишется ТЕКУЩЕЕ значение. Гарантии QF1 —
// и у выхода (бюджет «занят»), и у «Сохранить как»/«Переименовать» (недописанное — отказ операции).
// Недописанное принадлежит ПРОЕКТУ: «Очистить» и удаление его выбрасывают, переименование переносит.
//
// F-0081. После «проект исчез» getProjectForPath отдавал для того же пути старый id из кэша открытия и
// проект заново не открывал (замер критика QF9: открытий 1, id p1) — запись шла в мёртвый id.
//
// КАК УСТРОЕН. Настоящий use-project (очередь секций, журнал, кэш открытия), настоящий project-api и
// resilient-request, настоящий показчик плашки (installWriteRetryNotice, как его ставит plugin.ts);
// подменены `fetch` (сервер с состоянием секций, отказывающий по очереди, заданной тестом),
// `Notify.create` (окна нет) и часы повтора секций: паузы между попытками задаёт тест, по одному
// таймеру за шаг, — порядок и длительности проверяются явно, без ожидания секунд.
//
// ДИСЦИПЛИНА ОБЩЕГО ПРОГОНА (`bun test` делит модули между файлами). Состояние серий секций — СВОЁ
// (isolateSectionWritesForTests): серия, оставленная соседним файлом, не поднимает здесь плашку и не
// портит счёт, а наши — её не трогают (замечание 3 критика QF8: прежде 6 красных от одной чужой серии).
// Обработчик «проект исчез» — своя подписка (onProjectGone, снимается в afterAll); слой дорожек чужого
// файла наше событие не переукореняет — он отвечает только на свой путь (замечание 4, ET2.2). Свои пути и id (`f0073-…`),
// стаб отвечает только своим; часы, `fetch`, Notify и обработчик возвращаются в afterAll.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Notify, type QNotifyCreateOptions } from 'quasar'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'
import { FAST_CLOCK_TEST_MS, installFastClock } from '../../../HostKitCore/ui/app/fast-clock.testing'
import { projectApi } from '../project-api'
import { onRequestFailure } from '../resilient-request'
import {
  closeCurrentProject,
  flushPendingProjectWritesAwaited,
  getProjectForPath,
  isolateSectionWritesForTests,
  openProjectForFile,
  pendingSectionRetryCount,
  queueProjectUndoLogCommitsFor,
  readProjectSectionFor,
  onProjectGone,
  unwrittenProjectSectionsFailure,
  useProject,
  writeProjectSectionFor,
  writeProjectSectionNowFor,
} from './use-project'
import { WRITE_BUSY_NOTICE_AFTER_MS, onWriteRetryEvent, writeRetryDelayMs, type WriteRetryClock, type WriteRetryEvent } from './write-retry'
import { installWriteRetryNotice } from './write-retry-notice'

const TAG = 'f0073'
const EPERM_TEXT = "EPERM: operation not permitted, rename 'C:\\f0073\\projects\\p\\.project.scp.json.tmp-1' -> 'C:\\f0073\\projects\\p\\project.scp.json'"
const BUSY = { status: 500, error: EPERM_TEXT } as const
const RESET_PATH = `C:\\${TAG}\\documents\\noname.gnaural`

// ── Подменённый сервер ────────────────────────────────────────────────────────────────────────────

type Refusal = { readonly status: number; readonly error: string } | 'network'

interface SectionPost {
  readonly id: string
  readonly name: string
  readonly value: unknown
}

/** Сколько раз открывали путь. Id проекта — `f0073-<имя>-<поколение>`: открытие идемпотентно (тот же
 *  путь — тот же id), а поколение растёт, только если проект этого поколения «исчез» и открытие
 *  заводит его заново, — так видно, в какой проект ушла запись. */
const opensByPath = new Map<string, number>()
const generationByPath = new Map<string, number>()
const sectionPosts: SectionPost[] = []
const sectionRefusals: Refusal[] = []
/** Секции «на диске» сервера: id → имя → значение. */
const serverSections = new Map<string, Record<string, unknown>>()
/** Проекты, которых «нет»: запись и дописка журнала в них — 404 «Project not found». */
const goneProjects = new Set<string>()
const appendIds: string[] = []
/** Открытие пути ждёт сигнала (гонка открытий QF9). */
const heldOpens = new Map<string, Promise<void>>()
/** reset-default ждёт сигнала. */
let heldReset: Promise<void> | null = null
let inFlight = 0
/** Ближайшая запись секции отвечает не раньше этого (LAD2.5: серверу не на чем работать). */
let heldSection: Promise<void> | null = null

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

const nameOf = (aPath: string): string => aPath.split('\\').pop()!.replace('.gnaural', '')
const projectFor = (aPath: string): Record<string, unknown> => {
  let generation = generationByPath.get(aPath) ?? 1
  if (goneProjects.has(`${TAG}-${nameOf(aPath)}-${generation}`)) generation += 1
  generationByPath.set(aPath, generation)
  const id = `${TAG}-${nameOf(aPath)}-${generation}`
  return { id, dir: `C:\\${TAG}\\projects\\${id}`, source: { path: aPath }, sections: Object.keys(serverSections.get(id) ?? {}) }
}

const bodyOf = (aInit?: RequestInit): Record<string, unknown> =>
  typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}

const originalFetch = globalThis.fetch
const notify = Notify as unknown as { create?: (aOptions: QNotifyCreateOptions) => unknown }
const originalCreate = notify.create
const originalWarn = console.warn
const originalError = console.error

/** Что ушло в Notify: создания и обновления плашек (по классу) и разовые сообщения. */
const notifies: { readonly kind: 'create' | 'update' | 'dismiss'; readonly classes: string; readonly message: string; readonly caption: string }[] = []
const sectionEvents: WriteRetryEvent[] = []
const editToasts: string[] = []
/** Кого и о каком id звал обработчик «проект исчез» — свой, вместо общего синглтона дорожек. */
const goneHandled: string[] = []
let offNotice: (() => void) | null = null
let offEvents: (() => void) | null = null
let offToasts: (() => void) | null = null
let restoreSections: (() => void) | null = null
let offGone: (() => void) | null = null

// ── Часы повтора секций ───────────────────────────────────────────────────────────────────────────

interface FakeTimer {
  readonly id: number
  readonly at: number
  readonly delay: number
  readonly callback: () => void
}
let now = 1_000_000
let timers: FakeTimer[] = []
let nextTimerId = 1
const clock: WriteRetryClock = {
  now: () => now,
  setTimeout: (aCallback, aDelayMs) => {
    const timer = { id: nextTimerId++, at: now + aDelayMs, delay: aDelayMs, callback: aCallback }
    timers.push(timer)
    return timer.id
  },
  clearTimeout: (aHandle) => {
    timers = timers.filter((aTimer) => aTimer.id !== aHandle)
  },
}

/** Выстрелить ближайший таймер повтора; вернуть его паузу. */
function fireNextRetry(): number {
  timers.sort((aLeft, aRight) => aLeft.at - aRight.at)
  const timer = timers.shift()
  if (timer === undefined) throw new Error('f0073: повтора нет — серия не заведена или уже кончилась')
  now = timer.at
  timer.callback()
  return timer.delay
}

/** Ждём УСЛОВИЯ, не времени (урок F-0001): настоящий цикл событий нужен только сети и дебаунсу. */
async function until(aCondition: () => boolean, aMs = 4000): Promise<boolean> {
  const deadline = Date.now() + aMs
  while (!aCondition() && Date.now() < deadline) await Bun.sleep(5)
  return aCondition()
}

const settled = async (): Promise<void> => {
  await until(() => inFlight === 0)
  await Bun.sleep(1)
}

/** Довести до конца промис, который сам ждёт пауз на НАШИХ часах (флаш с бюджетом «занят»). */
async function drive<T>(aPromise: Promise<T>): Promise<{ readonly value: T; readonly pauses: number[] }> {
  let done = false
  let value: T | undefined
  void aPromise.then((aValue) => { done = true; value = aValue })
  const pauses: number[] = []
  for (let guard = 0; !done && guard < 200; guard += 1) {
    await settled()
    if (done) break
    if (timers.length > 0) pauses.push(fireNextRetry())
    else await Bun.sleep(5)
  }
  await settled()
  return { value: value as T, pauses }
}

function makeTranslate(aLocale: 'ru' | 'en'): UiTranslate {
  const i18n = createI18n({ locale: aLocale, fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
  const global = i18n.global as unknown as { t: UiTranslate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

beforeAll(() => {
  console.warn = () => { /* отказы и повторы предмета замка говорливы; проверки читают состояние */ }
  console.error = () => { /* resilient-request сообщает о сдавшихся запросах */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const path = url.split('?')[0]
    const body = bodyOf(aInit)
    const queryId = new URL(url, 'http://f0073.local').searchParams.get('id') ?? ''
    const ownPath = typeof body.path === 'string' && body.path.includes(`\\${TAG}\\`)
    const ownId = (typeof body.id === 'string' && body.id.startsWith(`${TAG}-`)) || queryId.startsWith(`${TAG}-`)
    const ownReset = path === '/api/projects/reset-default' && heldReset !== null
    if (!ownPath && !ownId && !ownReset) return await originalFetch(aInput as RequestInfo, aInit)
    inFlight += 1
    try {
      if (path === '/api/projects/open') {
        const docPath = body.path as string
        const hold = heldOpens.get(docPath)
        opensByPath.set(docPath, (opensByPath.get(docPath) ?? 0) + 1)
        if (hold !== undefined) await hold
        return json(projectFor(docPath))
      }
      if (path === '/api/projects/section' && aInit?.method === 'POST') {
        const post = { id: body.id as string, name: body.name as string, value: body.value }
        sectionPosts.push(post)
        if (heldSection !== null) {
          const held = heldSection
          heldSection = null
          await held
        }
        if (goneProjects.has(post.id)) return json({ error: 'Project not found' }, 404)
        const refusal = sectionRefusals.shift()
        if (refusal === 'network') throw new TypeError('Failed to fetch')
        if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
        serverSections.set(post.id, { ...(serverSections.get(post.id) ?? {}), [post.name]: post.value })
        return json({ id: post.id, sections: Object.keys(serverSections.get(post.id) ?? {}) })
      }
      if (path === '/api/projects/undo-log/append') {
        appendIds.push(body.id as string)
        if ([...goneProjects].some((aGone) => body.id === aGone)) return json({ error: 'Project not found' }, 404)
        // QA-I66: подтверждается РОВНО принятое — иначе очередь журнала пересылала бы пачку вечно.
        const commits = Array.isArray(body.commits) ? body.commits : []
        return json({ appended: commits.length, skipped: 0, rejectedFrom: null, refs: { main: null, head: null, tags: {} } })
      }
      if (ownReset) {
        // «Очистить»: тот же путь, тот же id, секций нет.
        await heldReset
        const project = projectFor(RESET_PATH)
        serverSections.delete(project.id as string)
        return json({ path: RESET_PATH, project: { ...project, sections: [] } })
      }
      if (path === '/api/projects' && aInit?.method === 'DELETE') {
        serverSections.delete(queryId)
        return new Response(null, { status: 204 })
      }
      if (path === '/api/projects/rename') {
        const fromId = body.id as string
        const newPath = `C:\\${TAG}\\${String(body.newName)}`
        const project = projectFor(newPath)
        serverSections.set(project.id as string, serverSections.get(fromId) ?? {})
        serverSections.delete(fromId)
        return json({ path: newPath, project })
      }
      return json(null)
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
  notify.create = (aOptions) => {
    const entry = { classes: String(aOptions.classes ?? ''), message: String(aOptions.message ?? ''), caption: String(aOptions.caption ?? '') }
    notifies.push({ kind: 'create', ...entry })
    return (aProps?: QNotifyCreateOptions) => {
      notifies.push(aProps === undefined
        ? { kind: 'dismiss', ...entry }
        : { kind: 'update', classes: String(aProps.classes ?? ''), message: String(aProps.message ?? ''), caption: String(aProps.caption ?? '') })
    }
  }
  offNotice = installWriteRetryNotice(makeTranslate('ru'))
  offEvents = onWriteRetryEvent((aEvent) => {
    if (aEvent.series === 'sections') sectionEvents.push(aEvent)
  })
  offToasts = onRequestFailure((aFailure) => {
    if (aFailure.label === '/api/projects/section') editToasts.push(aFailure.message)
  })
  restoreSections = isolateSectionWritesForTests(clock)
  offGone = onProjectGone((aProjectId) => {
    goneHandled.push(aProjectId)
  })
})

beforeEach(() => {
  sectionRefusals.length = 0
  timers = []
})

afterAll(async () => {
  await settled()
  offGone?.()
  restoreSections?.()
  offToasts?.()
  offEvents?.()
  offNotice?.()
  closeCurrentProject() // открытый здесь проект — не проект соседних файлов набора
  globalThis.fetch = originalFetch
  notify.create = originalCreate
  console.warn = originalWarn
  console.error = originalError
})

const plaques = (aFrom: number): typeof notifies => notifies.slice(aFrom).filter((aEntry) => aEntry.classes === 'write-retry-notice-sections')

describe('QF8 (F-0073): отказавшая запись секции повторяется по правилу QF1', () => {
  test('«занят»: повтор без новых записей, паузы растут, плашка не раньше 3 с — одна, словами интерфейса, уходит после записи', async () => {
    const path = `C:\\${TAG}\\busy.gnaural`
    sectionRefusals.push(BUSY, BUSY, BUSY, BUSY, BUSY)
    const before = { posts: sectionPosts.length, notifies: notifies.length, events: sectionEvents.length }

    // До правки — одна попытка, и всё (console.warn): замер исполнителя QF8 на этом же модуле.
    const shownAfterFailure: boolean[] = []
    await writeProjectSectionNowFor(path, 'gtrackLanes', { journalAt: 'c7', lanes: ['mode:base'] })
    await settled()
    shownAfterFailure.push(plaques(before.notifies).length > 0)
    const delays: number[] = []
    while (timers.length > 0) {
      delays.push(fireNextRetry())
      await settled()
      if (delays.length < 5) shownAfterFailure.push(plaques(before.notifies).length > 0) // пятый повтор — запись
    }

    const posts = sectionPosts.slice(before.posts)
    expect(delays).toEqual([1, 2, 3, 4, 5].map((aAttempt) => writeRetryDelayMs('busy', aAttempt)))
    expect(posts).toHaveLength(6)
    // Повтор пишет ТО ЖЕ значение с той же пометкой шага журнала (QF2): новее него ничего не было.
    expect(posts.every((aPost) => JSON.stringify(aPost.value) === JSON.stringify({ journalAt: 'c7', lanes: ['mode:base'] }))).toBe(true)
    // Плашка встала на ПЯТОМ отказе — через 3,75 с от первого (0,25 + 0,5 + 1 + 2 ≥ 3 с), не раньше:
    // первые четыре (0 … 1,75 с) — молча, как велел владелец.
    expect(WRITE_BUSY_NOTICE_AFTER_MS).toBe(3_000)
    expect(shownAfterFailure).toEqual([false, false, false, false, true])
    const events = sectionEvents.slice(before.events)
    expect(events.map((aEvent) => aEvent.type === 'notice' ? (aEvent.notice === null ? 'clear' : `${aEvent.notice.kind}:${aEvent.notice.cause}:${aEvent.notice.code}`) : aEvent.type))
      .toEqual(['busy:busy:EPERM', 'clear'])
    const plaque = notifies.slice(before.notifies)
    expect(plaque.map((aEntry) => `${aEntry.kind}:${aEntry.classes}`))
      .toEqual(['create:write-retry-notice-sections', 'dismiss:write-retry-notice-sections'])
    // Слова интерфейса (замечание 6 критика): это настройки вида ПРОЕКТА, а вторая строка называет
    // документ, а не служебный project.scp.json.
    expect(plaque[0]!.message).toBe('Настройки вида проекта пока не сохранены — файл проекта занят другой программой, повторяю…')
    expect(plaque[0]!.caption).toBe('busy.gnaural · EPERM')
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('новое значение во время паузы «занят» своей отправки не заводит; повтор пишет ТЕКУЩЕЕ', async () => {
    const path = `C:\\${TAG}\\current.gnaural`
    sectionRefusals.push(BUSY, BUSY)
    const before = sectionPosts.length

    await writeProjectSectionNowFor(path, 'mixExcluded', { journalAt: 'c1', voices: [1] })
    await settled()
    expect(fireNextRetry()).toBe(250) // второй отказ
    await settled()
    // Подсистема записала новее — с новой пометкой шага журнала (QF2).
    writeProjectSectionFor(path, 'mixExcluded', { journalAt: 'c2', voices: [1, 2] })
    await Bun.sleep(700) // дебаунс записи секции (500 мс) прошёл
    await settled()
    expect(sectionPosts.length - before).toBe(2) // своей отправки у нового значения не было
    // …а пока не записано, оно и есть самое свежее: чтение отдаёт его, а не серверное.
    expect(await readProjectSectionFor<unknown>(path, 'mixExcluded')).toEqual({ journalAt: 'c2', voices: [1, 2] })

    expect(fireNextRetry()).toBe(500)
    await settled()
    expect(sectionPosts.slice(before).map((aPost) => (aPost.value as { journalAt: string }).journalAt)).toEqual(['c1', 'c1', 'c2'])
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('сервер не отвечает: плашка СРАЗУ, с причиной; тоста IW2.4 «повторите правку» нет; после записи уходит', async () => {
    const path = `C:\\${TAG}\\offline.gnaural`
    sectionRefusals.push('network', 'network', 'network') // обёртка отповторяет соединение три раза
    const before = { notifies: notifies.length, toasts: editToasts.length }

    await writeProjectSectionNowFor(path, 'waveform', { zoom: 2 })
    await settled()
    const shown = notifies.slice(before.notifies)
    expect(shown.map((aEntry) => `${aEntry.kind}:${aEntry.classes}`)).toEqual(['create:write-retry-notice-sections'])
    expect(shown[0]!.message).toBe('Настройки вида проекта не сохранены: сервер не отвечает. Повторяю реже, пока не получится.')
    expect(fireNextRetry()).toBe(writeRetryDelayMs('failed', 1))
    await settled()
    expect(notifies.slice(before.notifies).map((aEntry) => aEntry.kind)).toEqual(['create', 'dismiss'])
    expect(editToasts.length - before.toasts).toBe(0)
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('флаш на смене файла отправляет недописанное сразу, не дожидаясь паузы', async () => {
    const path = `C:\\${TAG}\\flush.gnaural`
    sectionRefusals.push(BUSY)
    const before = sectionPosts.length
    await writeProjectSectionNowFor(path, 'laneSpectrum', { on: true })
    await settled()
    expect(timers.length).toBe(1)
    await flushPendingProjectWritesAwaited(2000)
    expect(sectionPosts.length - before).toBe(2)
    expect(timers.length).toBe(0)
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('выход ждёт недописанное, пока на машине нет свободного процессора (LAD2.5, F-0151); мёртвый сервер выход не держит', async () => {
    const path = `C:\\${TAG}\\starved.gnaural`
    const clock = installFastClock()
    try {
      const busyExit = async (): Promise<number> => {
        sectionRefusals.push(BUSY)
        await writeProjectSectionNowFor(path, 'laneSpectrum', { on: true })
        await settled()
        heldSection = clock.sleep(30_000)
        const from = performance.now()
        return await flushPendingProjectWritesAwaited().then(() => performance.now() - from)
      }
      const starving = clock.starve(32_000)
      expect(await busyExit()).toBeGreaterThan(25_000)
      expect(pendingSectionRetryCount()).toBe(0)
      await starving
      // Процессор свободен, а сервер молчит — выход уходит в прежние 5 с.
      expect(await busyExit()).toBeLessThan(10_000)
      await clock.sleep(30_000)
      await settled()
    } finally {
      clock.restore()
    }
    expect(pendingSectionRetryCount()).toBe(0)
  }, FAST_CLOCK_TEST_MS)

  test('выход: «занят» дописывается в бюджете QF1 (паузы 250, 500, 1000), дальше серия ждёт своего повтора', async () => {
    // Замечание 7 критика: одна попытка на выходе теряла секцию без слова — повтора после выхода нет.
    const path = `C:\\${TAG}\\exit.gnaural`
    sectionRefusals.push(BUSY, BUSY)
    const before = sectionPosts.length
    await writeProjectSectionNowFor(path, 'lintIgnores', [{ voiceId: 1 }])
    await settled()
    const healed = await drive(flushPendingProjectWritesAwaited(10_000))
    expect({ posts: sectionPosts.length - before, pauses: healed.pauses, left: pendingSectionRetryCount() })
      .toEqual({ posts: 3, pauses: [250], left: 0 })

    // Держатель не уходит: четыре попытки за выход (0 + 250 + 500 + 1000 мс = бюджет 1,75 с), не больше.
    sectionRefusals.push(BUSY, BUSY, BUSY, BUSY, BUSY, BUSY)
    const stuckBefore = sectionPosts.length
    await writeProjectSectionNowFor(path, 'lintIgnores', [{ voiceId: 2 }])
    await settled()
    const stuck = await drive(flushPendingProjectWritesAwaited(10_000))
    expect({ posts: sectionPosts.length - stuckBefore, pauses: stuck.pauses.slice(0, 3), armed: timers.length, left: pendingSectionRetryCount() })
      .toEqual({ posts: 1 + 4, pauses: [250, 500, 1000], armed: 1, left: 1 })
    // Серия жива — она и допишет (держатель ушёл).
    sectionRefusals.length = 0
    fireNextRetry()
    await settled()
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('«Сохранить как»/«Переименовать»: недописанные секции проекта — отказ, а не молчаливая копия старого', async () => {
    const path = `C:\\${TAG}\\strict.gnaural`
    const project = await getProjectForPath(path)
    sectionRefusals.push(BUSY)
    await writeProjectSectionNowFor(path, 'voiceState', { 1: { muted: true } })
    await settled()
    expect(unwrittenProjectSectionsFailure(project!.id)).toMatchObject({ kind: 'busy', cause: 'busy' })
    fireNextRetry()
    await settled()
    expect(unwrittenProjectSectionsFailure(project!.id)).toBeNull()
  })
})

describe('QF8: недописанное принадлежит ПРОЕКТУ — сброс и удаление выбрасывают, переименование переносит', () => {
  test('«Очистить»: недописанное стёртого проекта НЕ ложится в чистый noname (сценарий критика)', async () => {
    // Ход stores/project-new.ts::resetNonameAndReopen: флаш перед записью → reset-default → перечитывание.
    await openProjectForFile(RESET_PATH)
    const project = await getProjectForPath(RESET_PATH)
    const id = project!.id
    sectionRefusals.push(BUSY)
    await writeProjectSectionNowFor(RESET_PATH, 'mixExcluded', { journalAt: 'c-old', voices: [1] })
    await settled()
    // «Очистить»: флаш перед записью — держатель ещё держит.
    sectionRefusals.push(BUSY, BUSY, BUSY, BUSY)
    await drive(flushPendingProjectWritesAwaited(10_000))
    expect(pendingSectionRetryCount()).toBe(1)
    const postsBeforeReset = sectionPosts.length

    // reset-default идёт; повтор, выстреливший во время запроса, ждёт его исхода.
    let releaseReset: () => void = () => undefined
    heldReset = new Promise<void>((aResolve) => { releaseReset = aResolve })
    const reset = projectApi.resetDefaultProject({} as never)
    await until(() => inFlight > 0)
    while (timers.length > 0) fireNextRetry()
    await settled()
    expect(sectionPosts.length).toBe(postsBeforeReset)
    releaseReset()
    await reset
    heldReset = null
    // Перечитывание файла открывает noname заново — openProjectForFile сначала флашит.
    await openProjectForFile(RESET_PATH)
    await settled()

    expect({ posts: sectionPosts.length - postsBeforeReset, sections: serverSections.get(id) ?? {}, left: pendingSectionRetryCount(), timers: timers.length })
      .toEqual({ posts: 0, sections: {}, left: 0, timers: 0 })
  })

  test('удаление проекта (Настройки): его недописанное не воскрешает проект', async () => {
    const path = `C:\\${TAG}\\deleted.gnaural`
    const project = await getProjectForPath(path)
    sectionRefusals.push(BUSY)
    await writeProjectSectionNowFor(path, 'waveform', { zoom: 5 })
    await settled()
    const postsBefore = sectionPosts.length
    await projectApi.deleteProject(project!.id)
    expect({ left: pendingSectionRetryCount(), timers: timers.length }).toEqual({ left: 0, timers: 0 })
    await flushPendingProjectWritesAwaited(2000)
    expect(sectionPosts.length).toBe(postsBefore)
  })

  test('переименование: недописанное едет за проектом под новый id', async () => {
    const path = `C:\\${TAG}\\before-rename.gnaural`
    const project = await getProjectForPath(path)
    sectionRefusals.push(BUSY)
    await writeProjectSectionNowFor(path, 'overallGraphs', { rows: 3 })
    await settled()
    const renamed = await projectApi.renameProject(project!.id, 'after-rename.gnaural')
    fireNextRetry()
    await settled()
    expect(sectionPosts.at(-1)).toEqual({ id: renamed.project.id, name: 'overallGraphs', value: { rows: 3 } })
    expect(serverSections.get(renamed.project.id)).toEqual({ overallGraphs: { rows: 3 } })
    expect(pendingSectionRetryCount()).toBe(0)
  })
})

describe('QF8 (F-0081): после «проект исчез» тот же путь открывается заново', () => {
  test('журнал получил 404 — следующая запись открывает проект заново, он становится текущим; журнал переукоренён один раз', async () => {
    const path = `C:\\${TAG}\\gone.gnaural`
    const first = await openProjectForFile(path)
    expect(first?.id).toBe(`${TAG}-gone-1`)
    goneProjects.add(`${TAG}-gone-1`)
    const handledBefore = goneHandled.length

    queueProjectUndoLogCommitsFor(path, [{ cid: 'c1' } as never], { flush: true })
    await until(() => appendIds.includes(`${TAG}-gone-1`))
    await settled()

    // До правки здесь возвращался кэш открытия: id gone-1, открытий 1 (замер критика QF9).
    const resolved = await getProjectForPath(path)
    expect({ id: resolved?.id, opens: opensByPath.get(path) }).toEqual({ id: `${TAG}-gone-2`, opens: 2 })
    expect(useProject().currentProject.value?.id).toBe(`${TAG}-gone-2`)
    // И дальше — из кэша, без новых открытий.
    expect((await getProjectForPath(path))?.id).toBe(`${TAG}-gone-2`)
    expect(opensByPath.get(path)).toBe(2)
    expect(goneHandled.slice(handledBefore)).toEqual([`${TAG}-gone-1`])
  })

  test('секция получила 404 — журнал переукоренён сразу, повтор находит проект заново и пишет ТЕКУЩЕЕ значение туда', async () => {
    const path = `C:\\${TAG}\\section-gone.gnaural`
    await openProjectForFile(path)
    goneProjects.add(`${TAG}-section-gone-1`)
    const before = sectionPosts.length
    const notifiesBefore = notifies.length
    const handledBefore = goneHandled.length

    await writeProjectSectionNowFor(path, 'gtrackLanes', { journalAt: 'c3', lanes: ['a'] })
    await settled()
    // Замечание 5 критика: как у журнала (F-0013) — переукоренить СРАЗУ, а не после первой правки.
    expect(goneHandled.slice(handledBefore)).toEqual([`${TAG}-section-gone-1`])
    expect(fireNextRetry()).toBe(writeRetryDelayMs('failed', 1))
    await settled()
    // Переоткрытие вылечило — плашки «не записано» не было вовсе (не мигает на секунду).
    expect(notifies.slice(notifiesBefore)).toEqual([])

    expect(sectionPosts.slice(before).map((aPost) => aPost.id)).toEqual([`${TAG}-section-gone-1`, `${TAG}-section-gone-2`])
    expect(sectionPosts.at(-1)!.value).toEqual({ journalAt: 'c3', lanes: ['a'] })
    expect(useProject().currentProject.value?.id).toBe(`${TAG}-section-gone-2`)
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('проект исчезает и после переоткрытия — серия брошена ОДНИМ сообщением словами интерфейса, повторы кончились', async () => {
    const path = `C:\\${TAG}\\always-gone.gnaural`
    await openProjectForFile(path)
    goneProjects.add(`${TAG}-always-gone-1`).add(`${TAG}-always-gone-2`)
    const before = { posts: sectionPosts.length, notifies: notifies.length }

    await writeProjectSectionNowFor(path, 'overallGraphs', { rows: 2 })
    await settled()
    fireNextRetry()
    await settled()

    expect(sectionPosts.length - before.posts).toBe(2)
    expect(timers.length).toBe(0)
    const abandoned = notifies.slice(before.notifies).filter((aEntry) => aEntry.classes === 'write-retry-abandoned-sections')
    // «Не найден» — ПРОЕКТ, документ на месте (замечание 6 критика).
    expect(abandoned.map((aEntry) => aEntry.message)).toEqual(['Настройки вида проекта «always-gone.gnaural» не сохранены (проект не найден).'])
    expect(pendingSectionRetryCount()).toBe(0)
  })

  test('проект документа НЕ на экране исчез — серия брошена сообщением, проект заново не заводится, журнал файла на экране не тронут', async () => {
    // Замечание 8 критика: повтор по 404 заводил заново проект, удалённый владельцем.
    const away = `C:\\${TAG}\\away.gnaural`
    const onScreen = `C:\\${TAG}\\on-screen.gnaural`
    const awayProject = await getProjectForPath(away)
    await openProjectForFile(onScreen)
    // У документа не на экране висит повтор секции…
    sectionRefusals.push(BUSY)
    await writeProjectSectionNowFor(away, 'voiceState', { 2: { muted: true } })
    await settled()
    // …а владелец удалил его проект мимо этой вкладки (или его снесли снаружи).
    goneProjects.add(awayProject!.id)
    const before = { notifies: notifies.length, opens: opensByPath.get(away) ?? 0, handled: goneHandled.length }
    fireNextRetry()
    await settled()

    expect({
      opens: (opensByPath.get(away) ?? 0) - before.opens,
      timers: timers.length,
      left: pendingSectionRetryCount(),
      handled: goneHandled.slice(before.handled),
      current: useProject().currentProject.value?.id,
      abandoned: notifies.slice(before.notifies).filter((aEntry) => aEntry.classes === 'write-retry-abandoned-sections').length,
    }).toEqual({ opens: 0, timers: 0, left: 0, handled: [], current: `${TAG}-on-screen-1`, abandoned: 1 })
  })

  test('файл сменили, пока проект переоткрывался: поздний ответ не делает прежний файл текущим (QF9)', async () => {
    const pathA = `C:\\${TAG}\\race-a.gnaural`
    const pathB = `C:\\${TAG}\\race-b.gnaural`
    await openProjectForFile(pathA)
    goneProjects.add(`${TAG}-race-a-1`)
    queueProjectUndoLogCommitsFor(pathA, [{ cid: 'c1' } as never], { flush: true })
    await until(() => appendIds.includes(`${TAG}-race-a-1`))
    await settled()

    let release: () => void = () => undefined
    heldOpens.set(pathA, new Promise<void>((aResolve) => { release = aResolve }))
    const reopen = getProjectForPath(pathA) // переоткрытие A как текущего — летит
    await until(() => opensByPath.get(pathA) === 2)
    await openProjectForFile(pathB)
    release()
    heldOpens.delete(pathA)
    expect((await reopen)?.id).toBe(`${TAG}-race-a-2`)
    expect(useProject().currentProject.value?.id).toBe(`${TAG}-race-b-1`)
  })

  test('после смены файла прежний путь не становится текущим, а поздний 404 его журнала не переукореняет журнал файла на экране', async () => {
    const pathA = `C:\\${TAG}\\left-a.gnaural`
    const pathB = `C:\\${TAG}\\left-b.gnaural`
    await openProjectForFile(pathA)
    await openProjectForFile(pathB)
    goneProjects.add(`${TAG}-left-a-1`)
    const handledBefore = goneHandled.length
    queueProjectUndoLogCommitsFor(pathA, [{ cid: 'c1' } as never], { flush: true })
    await until(() => appendIds.includes(`${TAG}-left-a-1`))
    await settled()

    expect(goneHandled.slice(handledBefore)).toEqual([])
    expect((await getProjectForPath(pathA))?.id).toBe(`${TAG}-left-a-2`)
    expect(useProject().currentProject.value?.id).toBe(`${TAG}-left-b-1`)
  })
})
