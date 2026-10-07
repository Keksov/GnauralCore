// ЗАМОК QF13 (F-0085, F-0086) — «ЗАНЯТ» НА ОТКРЫТИИ ПОВТОРЯЕТСЯ; НЕУДАЧНОЕ ЧТЕНИЕ СЕКЦИИ — НЕ «СЕКЦИИ НЕТ».
//
// F-0085. Открытие проекта файла, получившее 503 «held by another process» (держатель project.scp.json без
// общего чтения дольше 635 мс серверного повтора), кэшировалось как «не открыт» до смены файла: повтора
// не было, история правок и вид не писались (замер qf13/repro-client.test.ts на HEAD: открытий 1, через
// 6 с текущего проекта нет). Теперь — повтор по правилу QF1 (write-retry.ts), пока повторяется — ждущие
// проект ждут его, сообщение «пока не открыт, повторяю» встаёт не раньше 3 с и снимается после открытия.
//
// F-0086. Состояние голосов (use-voice-state) строит запись «прочитать — изменить — записать», и отказ
// чтения значил «секции нет»: mute собирал секцию из затравки расписания, и записи УДАЛЁННЫХ голосов
// (NP5.5: их возвращает отмена удаления) пропадали (тот же замер: на диске остался только голос 1).
// Теперь изменение ждёт базы в серии записи секции и ложится поверх неё — по порядку с прочими.
//
// КАК УСТРОЕН. Настоящие use-project, use-voice-state, project-api, resilient-request и показчик сообщения
// «проект не открыт» (installProjectOpenFailureNotice, как его ставит plugin.ts); подменены `fetch`
// (сервер с состоянием и отказами, заданными тестом), `Notify.create` (окна нет) и часы: паузы повтора
// открытия и серий секций задаёт тест, по одному таймеру за шаг.
//
// ДИСЦИПЛИНА ОБЩЕГО ПРОГОНА. Состояние серий секций — своё (isolateSectionWritesForTests), часы открытия —
// свои (setProjectOpenRetryClockForTests); свои пути и id (`qf13-…`), стаб отвечает только своим; всё
// подменённое возвращается в afterAll, открытый здесь проект закрывается.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Notify, type QNotifyCreateOptions } from 'quasar'
import { effectScope, nextTick, ref, watch } from 'vue'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'
import { projectApi } from '../project-api'
import * as projectOpenFailure from './project-open-failure'
import { installProjectOpenFailureNotice } from './request-failure-notice'
import * as useProjectModule from './use-project'
import {
  closeCurrentProject,
  isolateSectionWritesForTests,
  openProjectForFile,
  setProjectGoneHandler,
  unwrittenProjectSectionsFailure,
  useProject,
  writeProjectSectionNowFor,
} from './use-project'
import { bindProjectViewState } from './use-project-view-state'
import { applyVoiceStateLifecycle, seedProjectVoiceState, writeVoiceStatePatches } from './use-voice-state'
import { onWriteRetryEvent, writeRetryDelayMs, type WriteRetryClock, type WriteRetryEvent } from './write-retry'

const TAG = 'qf13'
/** Ответ сервера, когда project.scp.json держат без общего чтения дольше его повтора (F-0082). */
const HELD = { status: 503, error: `project.scp.json cannot be read — held by another process (EBUSY); retry: C:\\${TAG}\\projects\\p\\project.scp.json` }
const BUSY_RENAME = { status: 500, error: `EPERM: operation not permitted, rename 'C:\\${TAG}\\p\\.project.scp.json.tmp-1' -> 'C:\\${TAG}\\p\\project.scp.json'` }

// ── Подменённый сервер ────────────────────────────────────────────────────────────────────────────

type Refusal = { readonly status: number; readonly error: string }

const opensByPath = new Map<string, number>()
/** Ответы открытия по пути — по одному на попытку, по порядку: отказ, ответ после сигнала (попытка «в
 *  полёте») или другой id (проект заведён заново). Пусто — проект с id по пути. */
type OpenStep = Refusal | { readonly gate: Promise<void> } | { readonly id: string }
const openRefusals = new Map<string, OpenStep[]>()
const getRefusals: Refusal[] = []
const postRefusals: Refusal[] = []
const sectionGets: string[] = []
const sectionPosts: { readonly id: string; readonly name: string; readonly value: unknown }[] = []
const serverSections = new Map<string, Record<string, unknown>>()
let inFlight = 0

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const idOf = (aPath: string): string => `${TAG}-${aPath.split('\\').pop()!.replace('.gnaural', '')}`
const infoOf = (aPath: string): Record<string, unknown> =>
  ({ id: idOf(aPath), dir: `C:\\${TAG}\\projects\\${idOf(aPath)}`, source: { path: aPath }, sections: Object.keys(serverSections.get(idOf(aPath)) ?? {}) })
const bodyOf = (aInit?: RequestInit): Record<string, unknown> =>
  typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}

const originalFetch = globalThis.fetch
const notify = Notify as unknown as { create?: (aOptions: QNotifyCreateOptions) => unknown }
const originalCreate = notify.create
const originalWarn = console.warn

/** Сообщения «проект не открыт»: созданные (с текстом) и снятые. */
const openNotices: { readonly kind: 'create' | 'dismiss'; readonly message: string }[] = []
/** События канала по пути: `failed` / `failed:retrying` / `withdrawn`. */
const openEvents: { readonly path: string; readonly event: string }[] = []
let offNotice: (() => void) | null = null
let offFailure: (() => void) | null = null
let offWithdrawn: (() => void) | null = null
let restoreSections: (() => void) | null = null
let restoreOpenClock: (() => void) | null = null

// ── Часы повторов: открытия и серий секций ─────────────────────────────────────────────────────────

interface FakeTimer {
  readonly id: number
  readonly at: number
  readonly delay: number
  readonly callback: () => void
}
let now = 2_000_000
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
  if (timer === undefined) throw new Error('qf13: повтора нет')
  now = timer.at
  timer.callback()
  return timer.delay
}

/** Ждём УСЛОВИЯ, не времени (урок F-0001): настоящий цикл событий нужен только сети. */
async function until(aCondition: () => boolean, aMs = 4000): Promise<boolean> {
  const deadline = Date.now() + aMs
  while (!aCondition() && Date.now() < deadline) await Bun.sleep(5)
  return aCondition()
}

const settled = async (): Promise<void> => {
  await until(() => inFlight === 0)
  await Bun.sleep(2)
}

function makeTranslate(aLocale: 'ru' | 'en'): UiTranslate {
  const i18n = createI18n({ locale: aLocale, fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
  const global = i18n.global as unknown as { t: UiTranslate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

beforeAll(() => {
  console.warn = () => { /* отказы и повторы предмета замка говорливы; проверки читают состояние */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const path = url.split('?')[0]
    const body = bodyOf(aInit)
    const query = new URL(url, 'http://qf13.local').searchParams
    const ownPath = typeof body.path === 'string' && body.path.includes(`\\${TAG}\\`)
    const ownId = String(body.id ?? '').startsWith(`${TAG}-`) || (query.get('id') ?? '').startsWith(`${TAG}-`)
    if (!ownPath && !ownId) return await originalFetch(aInput as RequestInfo, aInit)
    inFlight += 1
    try {
      if (path === '/api/projects/open') {
        const docPath = body.path as string
        opensByPath.set(docPath, (opensByPath.get(docPath) ?? 0) + 1)
        const step = openRefusals.get(docPath)?.shift()
        if (step !== undefined && 'gate' in step) {
          inFlight -= 1 // висящая попытка не держит «затишье» замка
          await step.gate
          inFlight += 1
        } else if (step !== undefined && 'id' in step) {
          return json({ ...infoOf(docPath), id: step.id, dir: `C:\\${TAG}\\projects\\${step.id}` })
        } else if (step !== undefined) {
          return json({ error: step.error }, step.status)
        }
        return json(infoOf(docPath))
      }
      if (path === '/api/projects/section' && aInit?.method === 'GET') {
        const id = query.get('id') ?? ''
        const name = query.get('name') ?? ''
        sectionGets.push(`${id}|${name}`)
        const refusal = getRefusals.shift()
        if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
        return json({ id, name, value: serverSections.get(id)?.[name] ?? null })
      }
      if (path === '/api/projects/section' && aInit?.method === 'POST') {
        const post = { id: body.id as string, name: body.name as string, value: body.value }
        sectionPosts.push(post)
        const refusal = postRefusals.shift()
        if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
        serverSections.set(post.id, { ...(serverSections.get(post.id) ?? {}), [post.name]: post.value })
        return json({ id: post.id, sections: Object.keys(serverSections.get(post.id) ?? {}) })
      }
      if (path === '/api/projects/rename') {
        const fromId = body.id as string
        const newPath = `C:\\${TAG}\\${String(body.newName)}`
        serverSections.set(idOf(newPath), serverSections.get(fromId) ?? {})
        serverSections.delete(fromId)
        return json({ path: newPath, project: infoOf(newPath) })
      }
      return json(null)
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
  notify.create = (aOptions) => {
    if (!String(aOptions.classes ?? '').includes('project-open-failure-notice')) return () => undefined
    const message = String(aOptions.message ?? '')
    openNotices.push({ kind: 'create', message })
    return (aProps?: QNotifyCreateOptions) => {
      if (aProps === undefined) openNotices.push({ kind: 'dismiss', message })
    }
  }
  offNotice = installProjectOpenFailureNotice(makeTranslate('ru'))
  offFailure = projectOpenFailure.onProjectOpenFailure((aOpen) => {
    if (aOpen.path.includes(`\\${TAG}\\`)) openEvents.push({ path: aOpen.path, event: aOpen.retrying === true ? 'failed:retrying' : 'failed' })
  })
  // Новые ручки QF13 — через пространство имён и `?.`: на дереве ДО правки их нет, и замок обязан
  // краснеть там своими проверками, а не ошибкой импорта (red-before по существу).
  offWithdrawn = projectOpenFailure.onProjectOpenNoticeWithdrawn?.((aWithdrawal) => {
    if (aWithdrawal.path.includes(`\\${TAG}\\`)) openEvents.push({ path: aWithdrawal.path, event: 'withdrawn' })
  }) ?? null
  restoreSections = isolateSectionWritesForTests(clock)
  restoreOpenClock = useProjectModule.setProjectOpenRetryClockForTests?.(clock) ?? null
  // «Проект исчез» (замок C3) зовёт обработчик слоя дорожек — свой, чтобы общий синглтон не переукоренял
  // журнал чужого файла (замечание 4 критика QF8).
  previousGoneHandler = setProjectGoneHandler(() => undefined)
})

beforeEach(() => {
  getRefusals.length = 0
  postRefusals.length = 0
  timers = []
})

let previousGoneHandler: ((aProjectId: string) => void) | null = null

afterAll(async () => {
  await settled()
  setProjectGoneHandler(previousGoneHandler)
  closeCurrentProject() // открытый здесь проект — не проект соседних файлов набора
  restoreOpenClock?.()
  restoreSections?.()
  offWithdrawn?.()
  offFailure?.()
  offNotice?.()
  globalThis.fetch = originalFetch
  notify.create = originalCreate
  console.warn = originalWarn
})

const eventsOf = (aPath: string): string[] => openEvents.filter((aEntry) => aEntry.path === aPath).map((aEntry) => aEntry.event)

describe('QF13 (F-0085): «занят» на открытии проекта файла повторяется по правилу QF1', () => {
  test('503 «занят» пять раз подряд: паузы растут, ждущие получают ПРОЕКТ, сообщение встаёт через 3 с и снимается после открытия', async () => {
    const path = `C:\\${TAG}\\busy-open.gnaural`
    openRefusals.set(path, [HELD, HELD, HELD, HELD, HELD])
    const noticesBefore = openNotices.length

    let opened: unknown = 'pending'
    void openProjectForFile(path).then((aInfo) => { opened = aInfo })
    // Запись вида, начатая, пока открытие повторяется: прежде она получала «проекта нет» и выбрасывалась.
    const waitingWrite = writeProjectSectionNowFor(path, 'waveform', { zoom: 3 })
    const delays: number[] = []
    const shownAt: number[] = []
    for (let guard = 0; opened === 'pending' && guard < 20; guard += 1) {
      await settled()
      if (opened !== 'pending') break
      if (openNotices.length > noticesBefore && shownAt.length === 0) shownAt.push(delays.length)
      delays.push(fireNextRetry())
    }
    await waitingWrite
    await settled()

    // Правило QF1 «занят»: 250 мс → удвоение (потолок 5 с). Шестая попытка — открытие.
    expect(delays).toEqual([1, 2, 3, 4, 5].map((aAttempt) => writeRetryDelayMs('busy', aAttempt)))
    expect(opensByPath.get(path)).toBe(6)
    expect((opened as { id?: string } | null)?.id).toBe(idOf(path))
    expect(useProject().currentProject.value?.id).toBe(idOf(path))
    expect(useProject().projectOpenError.value).toBeNull()
    // Ждавшая запись легла в проект — не выброшена.
    expect(sectionPosts.filter((aPost) => aPost.id === idOf(path))).toEqual([{ id: idOf(path), name: 'waveform', value: { zoom: 3 } }])
    // Сообщение — ОДНО, на пятом отказе, то есть после четырёх пауз (через 3,75 с от первого: первые
    // четыре отказа — молча, как у записи), словами интерфейса, без совета «остановите воспроизведение»;
    // после открытия снято.
    expect(shownAt).toEqual([4])
    expect(eventsOf(path)).toEqual(['failed:retrying', 'withdrawn'])
    const notices = openNotices.slice(noticesBefore)
    expect(notices.map((aEntry) => aEntry.kind)).toEqual(['create', 'dismiss'])
    expect(notices[0]!.message).toBe('Проект файла «busy-open.gnaural» пока не открыт — файл в папке проектов занят другой программой, повторяю… История правок и вид этого файла запишутся, когда проект откроется.')
    expect(timers).toEqual([])
  })

  test('файл сменили, пока открытие повторяется: прежнее разрешается null сразу, его сообщение снято, текущим стал новый', async () => {
    const held = `C:\\${TAG}\\held-forever.gnaural`
    const free = `C:\\${TAG}\\free.gnaural`
    openRefusals.set(held, Array.from({ length: 30 }, () => HELD))
    let first: unknown = 'pending'
    void openProjectForFile(held).then((aInfo) => { first = aInfo })
    for (let guard = 0; !eventsOf(held).includes('failed:retrying') && guard < 20; guard += 1) {
      await settled()
      if (timers.length === 0) break // повтора нет — проверка ниже скажет об этом
      fireNextRetry()
    }
    await settled()
    expect(eventsOf(held)).toEqual(['failed:retrying'])

    await openProjectForFile(free)
    await settled()

    // Не ждём паузы до 5 с: устаревшее открытие кончается сразу и ничего не перезаписывает (QF9).
    expect({ first, timers: timers.length }).toEqual({ first: null, timers: 0 })
    expect(eventsOf(held)).toEqual(['failed:retrying', 'withdrawn'])
    expect(useProject().currentProject.value?.id).toBe(idOf(free))
    openRefusals.delete(held)
  })

  test('отказ НЕ «занят» (файла нет на диске) не повторяется: одно открытие, сообщение сразу', async () => {
    const path = `C:\\${TAG}\\missing.gnaural`
    openRefusals.set(path, [{ status: 404, error: 'Source file not found' }])
    expect(await openProjectForFile(path)).toBeNull()
    await settled()
    expect({ opens: opensByPath.get(path), timers: timers.length, events: eventsOf(path) }).toEqual({ opens: 1, timers: 0, events: ['failed'] })
  })
})

describe('QF13 (F-0086): неудачное чтение секции voiceState — не «секции нет»', () => {
  const STORED = { 1: { color: '#111111', muted: false }, 7: { color: '#777777', muted: true }, 9: { color: '#999999', muted: true } }
  /** На экране — только голос 1; 7 и 9 удалены, их записи секция хранит для отмены удаления (NP5.5). */
  const SCHEDULE = { voices: [{ id: 1, color: '#111111', hidden: false, muted: false }] }

  async function openWithStoredState(aName: string): Promise<{ readonly path: string; readonly id: string }> {
    const path = `C:\\${TAG}\\${aName}.gnaural`
    await openProjectForFile(path)
    serverSections.set(idOf(path), { voiceState: structuredClone(STORED) })
    return { path, id: idOf(path) }
  }

  const postsOf = (aId: string): unknown[] => sectionPosts.filter((aPost) => aPost.id === aId).map((aPost) => aPost.value)

  test('mute, пока секция не читается: страница не ждёт держателя, затравкой ничего не пишется, запись удалённого голоса пережила mute', async () => {
    const { path, id } = await openWithStoredState('mute-held')
    getRefusals.push(HELD)

    // Разрешается без единого выстрела таймера — страница (applyScheduleVoiceStatePatches) не стоит.
    await writeVoiceStatePatches(path, [{ voiceId: 1, muted: true }], SCHEDULE as never)
    await settled()
    // До правки здесь уже лежала секция из затравки: {1: …} — без голосов 7 и 9.
    expect(postsOf(id)).toEqual([])
    // Ждущее изменение — недописанный вид: «Сохранить как» его видит (и при «занят» откажет, QF8).
    expect(unwrittenProjectSectionsFailure(id)).toMatchObject({ kind: 'busy', cause: 'busy' })

    // Держатель ушёл: повтор читает базу и кладёт изменение поверх неё.
    expect(fireNextRetry()).toBe(writeRetryDelayMs('busy', 1))
    await settled()
    expect(serverSections.get(id)?.voiceState).toEqual({ ...STORED, 1: { color: '#111111', muted: true } })
    expect(postsOf(id)).toHaveLength(1)
    expect(unwrittenProjectSectionsFailure(id)).toBeNull()
  })

  test('пока база не прочитана, изменения встают в очередь и ложатся по порядку: цвет, след шага журнала, mute — одним чтением', async () => {
    const { path, id } = await openWithStoredState('queue-held')
    getRefusals.push(HELD)
    const getsBefore = sectionGets.length

    await writeVoiceStatePatches(path, [{ voiceId: 1, color: '#ff0000' }], SCHEDULE as never)
    // Повтор шага «добавить голос 9» (NP5.5): новый голос ничего не наследует — запись 9 уходит. До правки
    // неудачное чтение молча пропускало этот след.
    const addVoice9 = { voices: [{ op: 'add', voiceId: 9, index: 1, voice: {}, lanes: [], voiceState: null }] }
    await applyVoiceStateLifecycle(path, addVoice9 as never, 'redo')
    await writeVoiceStatePatches(path, [{ voiceId: 1, muted: true }], SCHEDULE as never)
    await settled()
    // Значение неизвестно — следующие изменения сервер не читают и ничего не пишут.
    expect({ gets: sectionGets.length - getsBefore, posts: postsOf(id) }).toEqual({ gets: 1, posts: [] })

    fireNextRetry()
    await settled()
    expect(serverSections.get(id)?.voiceState).toEqual({ 1: { color: '#ff0000', muted: true }, 7: STORED[7] })
    expect(postsOf(id)).toHaveLength(1)
  })

  test('засев первого открытия при неудачном чтении не переписывает секцию значениями файла', async () => {
    const { path, id } = await openWithStoredState('seed-held')
    getRefusals.push(HELD)

    await seedProjectVoiceState(path, { voices: [{ id: 1, color: '#000000', hidden: true, muted: true }] } as never)
    await settled()
    if (timers.length > 0) fireNextRetry() // засев ждёт базы — держатель ушёл
    await settled()
    // До правки засев шёл дебаунсом (500 мс): дать ему время, чтобы зелёное не было «не успел».
    await Bun.sleep(700)
    await settled()

    expect(postsOf(id)).toEqual([])
    expect(serverSections.get(id)?.voiceState).toEqual(STORED)
    expect(unwrittenProjectSectionsFailure(id)).toBeNull()
  })
})

// Попутно (QF13): серия, переехавшая на новый id (переименование; с QF13 и копия), сравнивала номер СВОЕЙ
// старой отправки с номерами НОВОГО ключа — успех первой записи под новым id её не кончал: серия висела
// без таймера, с плашкой и с отказом для «Сохранить как». Поймано замком QF13 в project-name.test.ts в
// полном прогоне файла (порядок отправок соседних тестов).
describe('QF13: серия, переехавшая на новый id, кончается первой удачной записью под ним', () => {
  test('два отказа «занят» под старым id, переименование, запись под новым — серии нет', async () => {
    const path = `C:\\${TAG}\\before-rename.gnaural`
    await openProjectForFile(path)
    postRefusals.push(BUSY_RENAME, BUSY_RENAME)
    await writeProjectSectionNowFor(path, 'overallGraphs', { rows: 4 })
    await settled()
    fireNextRetry() // вторая отправка под старым id — снова «занят»
    await settled()
    expect(unwrittenProjectSectionsFailure(idOf(path))).toMatchObject({ kind: 'busy' })

    const renamed = await projectApi.renameProject(idOf(path), 'after-rename.gnaural')
    fireNextRetry()
    await settled()

    expect(sectionPosts.at(-1)).toEqual({ id: renamed.project.id, name: 'overallGraphs', value: { rows: 4 } })
    expect({ old: unwrittenProjectSectionsFailure(idOf(path)), renamed: unwrittenProjectSectionsFailure(renamed.project.id), timers: timers.length })
      .toEqual({ old: null, renamed: null, timers: 0 })
  })
})

// ── Второй проход критика QF13 (review-f0084-f0087.md) ────────────────────────────────────────────

const SCHED = { voices: [{ id: 1, color: '#111111', hidden: false, muted: false }] }
const postsFor = (aId: string): unknown[] => sectionPosts.filter((aPost) => aPost.id === aId).map((aPost) => aPost.value)

// Замечание 2 (major): mute/цвет/скрыть ждали повторяющегося открытия — страница стояла, а trackStateBusy
// молча глотал следующие клики (проба критика C1: 133 с без разрешения). Теперь правка ждёт открытия, а
// её автор — нет; на открытии правки ложатся на прочитанную базу по порядку.
describe('QF13 (замечание 2 критика): правки вида не ждут повторяющегося открытия', () => {
  test('mute и цвет, пока открытие повторяет «занят»: разрешаются без выстрела таймера; после открытия легли на базу', async () => {
    const path = `C:\\${TAG}\\mute-while-opening.gnaural`
    const id = idOf(path)
    serverSections.set(id, { voiceState: { 1: { color: '#111111', muted: false }, 7: { color: '#777777', muted: true } } })
    openRefusals.set(path, [HELD, HELD, HELD])
    let opened: unknown = 'pending'
    void openProjectForFile(path).then((aInfo) => { opened = aInfo })
    await settled()

    let muted = false
    void writeVoiceStatePatches(path, [{ voiceId: 1, muted: true }], SCHED as never).then(() => { muted = true })
    await settled()
    // Ни одного выстрела таймера открытия: правка разрешилась, проект ещё не открыт, записи нет.
    expect({ muted, opened, posts: postsFor(id) }).toEqual({ muted: true, opened: 'pending', posts: [] })
    // Второй клик за то же ожидание — не проглочен, встаёт следом.
    await writeVoiceStatePatches(path, [{ voiceId: 1, color: '#ff0000' }], SCHED as never)

    for (let guard = 0; opened === 'pending' && timers.length > 0 && guard < 10; guard += 1) {
      fireNextRetry()
      await settled()
    }
    await settled()
    expect((opened as { id?: string } | null)?.id).toBe(id)
    expect(serverSections.get(id)?.voiceState).toEqual({ 1: { color: '#ff0000', muted: true }, 7: { color: '#777777', muted: true } })
    expect(postsFor(id)).toHaveLength(1)
    expect(unwrittenProjectSectionsFailure(id)).toBeNull()
  })

  test('файл сменили, пока mute ждал открытия: в проекты не пишется ничего, и владельцу сказано', async () => {
    const held = `C:\\${TAG}\\mute-held-forever.gnaural`
    const free = `C:\\${TAG}\\mute-free.gnaural`
    openRefusals.set(held, Array.from({ length: 30 }, () => HELD))
    void openProjectForFile(held)
    await settled()
    const events: WriteRetryEvent[] = []
    const off = onWriteRetryEvent((aEvent) => { if (aEvent.series === 'sections') events.push(aEvent) })
    try {
      // Срок — чтобы на дереве до правки (mute ждёт открытия, а оно повторяется вечно) замок краснел
      // словами, а не зависал.
      let waited = false
      await Promise.race([
        writeVoiceStatePatches(held, [{ voiceId: 1, muted: true }], SCHED as never),
        Bun.sleep(500).then(() => { waited = true }),
      ])
      expect(waited).toBe(false)
      await openProjectForFile(free)
      await settled()
    } finally {
      off()
      openRefusals.delete(held)
    }
    expect(events.filter((aEvent) => aEvent.type === 'abandoned').map((aEvent) => (aEvent as { path: string }).path)).toEqual([held])
    expect({ held: postsFor(idOf(held)), free: postsFor(idOf(free)) }).toEqual({ held: [], free: [] })
  })

  // Сервер (project-store.ts) с QF13 отвечает на запрет чтения 403 «no access», а не 503 «held». Клиент
  // такой отказ не повторяет и называет его своими словами (общий разбор сказал бы «нет доступа на ЗАПИСЬ»).
  test('запрет чтения файла проекта (403 «no access»): одно открытие, без повтора, сообщение — о правах на чтение', async () => {
    const store = readFileSync(resolve(import.meta.dir, '..', '..', '..', 'MindWaveCore', 'server', 'project-store.ts'), 'utf8')
    expect(store.includes('cannot be read — no access (')).toBe(true) // фраза — та, что шлёт сервер
    const path = `C:\\${TAG}\\acl-denied.gnaural`
    openRefusals.set(path, [{ status: 403, error: `project.scp.json cannot be read — no access (EPERM): C:\\${TAG}\\projects\\p\\project.scp.json` }])
    const before = openNotices.length
    expect(await openProjectForFile(path)).toBeNull()
    await settled()
    expect({ opens: opensByPath.get(path), timers: timers.length, events: eventsOf(path) }).toEqual({ opens: 1, timers: 0, events: ['failed'] })
    expect(openNotices.slice(before).map((aEntry) => aEntry.message)).toEqual([
      'Проект файла «acl-denied.gnaural» не открыт: нет прав на чтение файла проекта — проверьте права на папку проектов. Пока файл не открыт заново, история правок и вид этого файла не сохраняются.',
    ])
  })
})

// Замечание 3 (minor): успех устаревшего открытия не снимал плашку «повторяю…» (проба критика C2).
describe('QF13 (замечание 3 критика): плашка «повторяю» снимается и у устаревшего удачного открытия', () => {
  test('файл сменили, пока ПОСЛЕДНЯЯ попытка летела, — она удалась: сообщение снято', async () => {
    const a = `C:\\${TAG}\\held-then-ok.gnaural`
    const b = `C:\\${TAG}\\other-b.gnaural`
    let release: () => void = () => undefined
    const gate = new Promise<void>((aResolve) => { release = aResolve })
    openRefusals.set(a, [HELD, HELD, HELD, HELD, HELD, { gate }])
    void openProjectForFile(a)
    for (let guard = 0; guard < 20; guard += 1) {
      await settled()
      if (eventsOf(a).includes('failed:retrying') || timers.length === 0) break
      fireNextRetry()
    }
    expect(eventsOf(a)).toEqual(['failed:retrying'])
    fireNextRetry() // шестая попытка ушла и висит
    await settled()
    await openProjectForFile(b)
    release()
    await settled()
    expect(eventsOf(a)).toEqual(['failed:retrying', 'withdrawn'])
    expect(useProject().currentProject.value?.id).toBe(idOf(b))
  })
})

// Замечание 4 (minor): перенос серии на новый id через «проекта нет» (reresolve) оставлял номер отправки
// старого ключа — зомби без таймера и ложное «не приняли» для «Сохранить как» (проба критика C3).
describe('QF13 (замечание 4 критика): серия, переехавшая через «проекта нет», кончается удачной записью', () => {
  test('«занят», затем 404, переоткрытие даёт новый id, запись под ним прошла — серии нет', async () => {
    const path = `C:\\${TAG}\\relinked-gone.gnaural`
    const reborn = `${TAG}-reborn`
    openRefusals.set(path, [{ id: `${TAG}-first` }, { id: reborn }])
    await openProjectForFile(path)
    postRefusals.push(BUSY_RENAME, { status: 404, error: 'Project not found' })
    await writeProjectSectionNowFor(path, 'overallGraphs', { rows: 5 })
    await settled()
    fireNextRetry() // «занят» → 404 «проекта нет»
    await settled()
    fireNextRetry() // переоткрытие → новый id → запись
    await settled()
    expect(postsFor(reborn)).toEqual([{ rows: 5 }])
    expect({ reborn: unwrittenProjectSectionsFailure(reborn), timers: timers.length }).toEqual({ reborn: null, timers: 0 })
  })
})

// Замечание 5 (minor): пока восстановление окна ждёт открытия, правка владельца выбрасывалась, а позднее
// восстановление накладывало записанное прежде — скачок назад. Настоящая привязка bindProjectViewState,
// со «сбросом на смене файла» поверхности, зарегистрированным раньше неё (договор порядка).
describe('QF13 (замечание 5 критика): правка окна во время долгого открытия не откатывается и пишется', () => {
  test('зум владельца, пока открытие повторяет «занят»: остаётся его; нетронутая частота — восстановлена; записано', async () => {
    const path = `C:\\${TAG}\\view-while-opening.gnaural`
    const id = idOf(path)
    serverSections.set(id, { viewQf13: { time: { startSec: 0, endSec: 10 }, freq: { lo: 0.1, hi: 0.5 } } })
    openRefusals.set(path, [HELD, HELD])
    const filePath = ref<string | null>(null)
    const view = ref<{ startSec: number; endSec: number } | null>(null)
    const freq = ref<{ lo: number; hi: number } | null>(null)
    const scope = effectScope()
    scope.run(() => {
      watch(filePath, () => {
        view.value = null
        freq.value = null
      })
      bindProjectViewState({ sectionName: 'viewQf13', filePath: () => filePath.value, view, freqView: freq })
    })
    try {
      void openProjectForFile(path)
      filePath.value = path
      await nextTick()
      await settled()
      // Поверхность, узнав длительность, ставит «весь вид» поверх null (GTrackView/WaveformView/
      // SpectrogramView) — инициализация, не жест (R2-1); владелец зумит уже показанное окно.
      view.value = { startSec: 0, endSec: 60 }
      await nextTick()
      view.value = { startSec: 2, endSec: 4 } // жест владельца, пока восстановление ждёт
      await nextTick()
      for (let guard = 0; timers.length > 0 && guard < 10; guard += 1) {
        fireNextRetry()
        await settled()
      }
      await settled()
      await nextTick()
      expect({ view: view.value, freq: freq.value }).toEqual({ view: { startSec: 2, endSec: 4 }, freq: { lo: 0.1, hi: 0.5 } })
      await Bun.sleep(650) // дебаунс записи секции (500 мс)
      await settled()
      expect(serverSections.get(id)?.viewQf13).toEqual({ time: { startSec: 2, endSec: 4 }, freq: { lo: 0.1, hi: 0.5 } })
    } finally {
      scope.stop()
    }
  })
})

// Второй проход критика QF13, R2-1 (major): «весь вид», который поверхность ставит САМА поверх null после
// сброса на смене файла, принимался за правку владельца — записанное окно файла терялось при обычной
// смене A → B → A (замер критика в приложении: секция A после возврата — 0–60 с вместо 5–9).
describe('QF13 (R2-1 критика): инициализация окна поверхностью — не правка владельца', () => {
  test('null → «весь вид» в окне ожидания: записанное окно файла побеждает и не перезаписывается', async () => {
    const path = `C:\\${TAG}\\view-init-while-opening.gnaural`
    const id = idOf(path)
    const STORED = { time: { startSec: 5, endSec: 9 }, freq: null }
    serverSections.set(id, { viewQf13: STORED })
    openRefusals.set(path, [HELD])
    const filePath = ref<string | null>(null)
    const view = ref<{ startSec: number; endSec: number } | null>(null)
    const freq = ref<{ lo: number; hi: number } | null>(null)
    const scope = effectScope()
    scope.run(() => {
      watch(filePath, () => {
        view.value = null
        freq.value = null
      })
      bindProjectViewState({ sectionName: 'viewQf13', filePath: () => filePath.value, view, freqView: freq })
    })
    try {
      void openProjectForFile(path)
      filePath.value = path
      await nextTick()
      await settled()
      view.value = { startSec: 0, endSec: 60 } // поверхность узнала длительность: «весь вид» поверх null
      await nextTick()
      for (let guard = 0; timers.length > 0 && guard < 10; guard += 1) {
        fireNextRetry()
        await settled()
      }
      await settled()
      await nextTick()
      expect(view.value).toEqual({ startSec: 5, endSec: 9 })
      await Bun.sleep(650) // дебаунс записи секции: если бы «весь вид» сочли правкой, он лёг бы сюда
      await settled()
      expect(serverSections.get(id)?.viewQf13).toEqual(STORED)
    } finally {
      scope.stop()
    }
  })
})
