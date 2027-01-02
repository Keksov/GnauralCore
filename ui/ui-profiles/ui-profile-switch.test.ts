// ui-profiles UIP3.3 — замки замены вида (UIP-D5, UIP-D6, UIP-D7; C4, C6, C7, E3, E4, E9, E11): порядок действий, что
// доходит до сервера и что нет, отказы, обрыв посередине, возврат. Настоящие: очередь секций (use-project), обёртка
// запросов, клиент API, передача вида новой странице и её разбор. Подменены сервер (fetch) и хранилища браузера; то, что
// делает страница — дописать вкладки, закрыть окна, перезагрузиться, — записывается.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import { closeCurrentProject, flushPendingProjectWrites, flushPendingProjectWritesAwaited, forgetKnownProjectsForTests, holdOwnView, isolateSectionWritesForTests, writeProjectSectionFor, writeProjectSectionNowFor } from '../composables/use-project'
import type { WriteRetryClock } from '../composables/write-retry'
import type { UiTranslate } from '../i18n'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiViewSwitchState } from '../protocol'
import { configureViewKeys } from '../view-keys'
import { holdMainPageLock, isOtherMainPageOpen } from './main-page'
import { takeArrivedView, takeOverView } from './pending-view'
import { loadStartUiProfile } from './start-ui-profile'
import { runUiProfileSwitch, type Unwritten } from './ui-profile-switch'
import { useUiProfileSwitch } from './use-ui-profile-switch'

const i18n = createI18n({ locale: 'ru', fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
const t: UiTranslate = (aKey, aParams) => (i18n.global as unknown as { t: UiTranslate }).t(aKey, aParams ?? {})

const hostKey = (aRest: string): string => `uip33-${aRest}`
const A = 'C:\\uip33\\a.gnaural'
const B = 'C:\\uip33\\b.gnaural'
const idOf = (aPath: string): string => `uip33-${aPath.split('\\').pop()!.split('.')[0]}`
const OWN = 'waveform'
const OTHER = 'graphLayout'

// ── хранилища браузера ───────────────────────────────────────────────────────────────────────────
const globals = globalThis as { localStorage?: unknown, sessionStorage?: unknown }
const real = (['localStorage', 'sessionStorage'] as const).map((aName) => [aName, Object.getOwnPropertyDescriptor(globalThis, aName)] as const)
const storageOf = (aMap: Map<string, string>) => ({
  getItem: (aKey: string) => aMap.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string) => { aMap.set(aKey, aValue) },
  removeItem: (aKey: string) => { aMap.delete(aKey) },
})
const local = new Map<string, string>()
const session = new Map<string, string>()
const previousKeys = configureViewKeys(hostKey)

// ── сервер ───────────────────────────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch
const sections = new Map<string, unknown>()
/** Всё, что пришло серверу, по порядку. */
let arrivals: string[]
let switchState: UiViewSwitchState
let skipped: number
type Refusal = { readonly status: number, readonly error: string } | 'silent'
let refuse: (aWhat: string) => Refusal | null
let heldPut: Promise<void> | null
let bodies: Record<string, any>[]

const server = async (aUrl: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = new URL(String(aUrl), 'http://127.0.0.1')
  const body = typeof aInit?.body === 'string' ? JSON.parse(aInit.body) as Record<string, any> : {}
  const path = url.pathname
  const answer = (aWhat: string, aBody: () => unknown, aStatus = 200): Response => {
    const refusal = refuse(aWhat)
    if (refusal === 'silent') throw new TypeError('failed to fetch')
    if (refusal !== null) return Response.json({ error: refusal.error }, { status: refusal.status })
    arrivals.push(aWhat)
    const value = aBody()
    return aStatus === 204 ? new Response(null, { status: 204 }) : Response.json(value)
  }
  if (path === '/api/projects/open' && String(body.path).includes('uip33')) return Response.json({ id: idOf(body.path as string), dir: '', source: { path: body.path }, sections: [] })
  if (path === '/api/projects/section' && aInit?.method === 'POST' && String(body.id).startsWith('uip33')) {
    const held = heldPut
    heldPut = null
    await held
    return answer(`${body.id}/${body.name}`, () => { sections.set(`${body.id}/${body.name}`, body.value); return {} })
  }
  if (!path.startsWith('/api/ui-profiles')) return realFetch(aUrl as string, aInit)
  const takeAway = (aIds: readonly string[]): unknown => {
    for (const key of [...sections.keys()]) if (aIds.some((aId) => key === `${aId}/${OWN}`)) sections.delete(key)
    return { takenAt: 'T1', skipped }
  }
  if (path === '/api/ui-profiles/switch' && aInit?.method !== 'POST') return answer('state', () => switchState)
  bodies.push(body)
  if (path === '/api/ui-profiles/switch') return answer('switch', () => takeAway(body.scope === 'all' ? [idOf(A), idOf(B)] : body.scope === 'project' ? [body.projectId as string] : []))
  if (path === '/api/ui-profiles/switch/resume') return answer('resume', () => takeAway([idOf(A), idOf(B)]))
  if (path === '/api/ui-profiles/switch/give-back') return answer('give-back', () => ({ takenAt: 'T1', skipped }))
  return answer('settle', () => null, 204)
}

// ── страница ─────────────────────────────────────────────────────────────────────────────────────
let steps: string[]
let unwritten: Unwritten | null
let onWriteOut: () => void
const page = {
  blockInput: (aOn: boolean) => { steps.push(aOn ? 'ввод закрыт' : 'ввод открыт') },
  closeDetachedPanels: async () => { steps.push('окна закрыты') },
  writeOutTabs: async () => {
    steps.push('вкладки дописаны')
    await flushPendingProjectWritesAwaited()
    onWriteOut()
    return unwritten
  },
  /** Уход страницы шлёт всё недописанное, как pagehide. */
  reload: () => {
    steps.push('перезагрузка')
    flushPendingProjectWrites()
  },
}
const TARGET = { name: 'Дом', values: { 'follow-viewport': 'false' } }
const applyTo = (aScope: 'all' | 'none' | { projectId: string }) => runUiProfileSwitch({ kind: 'apply', target: TARGET, scope: aScope }, page)
/** Проект, уже открытый страницей: запись его секции сразу встаёт в очередь. */
const openAtPage = async (aPath: string): Promise<void> => {
  await writeProjectSectionNowFor(aPath, OTHER, 0)
  arrivals = []
}
const settleQueues = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
}

/** Паузы повторов не кончаются сами: замок видит серию в ожидании. */
const frozenClock: WriteRetryClock = { now: () => 0, setTimeout: () => 1, clearTimeout: () => undefined }
/** Паузы повторов кончаются сразу, а время правила идёт: бюджет «занят» при дописывании вычерпывается без ожидания. */
const quickClock = (): WriteRetryClock => {
  let now = 0
  let left = 60
  return {
    now: () => now,
    setTimeout: (aRun, aMs) => left-- <= 0 ? 0 : setTimeout(() => { now += aMs; aRun() }, 0),
    clearTimeout: (aHandle) => { clearTimeout(aHandle as ReturnType<typeof setTimeout>) },
  }
}
let restoreSections: () => void

beforeEach(() => {
  local.clear()
  session.clear()
  globals.localStorage = storageOf(local)
  globals.sessionStorage = storageOf(session)
  globalThis.fetch = Object.assign(server, { preconnect: realFetch.preconnect }) as typeof fetch
  sections.clear()
  arrivals = []
  bodies = []
  switchState = { state: 'none' }
  skipped = 0
  refuse = () => null
  heldPut = null
  steps = []
  unwritten = null
  onWriteOut = () => undefined
  restoreSections?.()
  restoreSections = isolateSectionWritesForTests(frozenClock)
  holdOwnView([], null).release() // прошлый замок «перезагрузился»: его задержка — часть ушедшей страницы
  closeCurrentProject()
  forgetKnownProjectsForTests()
  takeArrivedView()
})
afterAll(() => {
  holdOwnView([], null).release()
  restoreSections()
  globalThis.fetch = realFetch
  configureViewKeys(previousKeys)
  for (const [name, descriptor] of real) {
    if (descriptor === undefined) delete globals[name]
    else Object.defineProperty(globalThis, name, descriptor)
  }
})

describe('порядок', () => {
  test('закрыть, дописать, спросить сервер, передать вид, перезагрузиться; новая страница его раскладывает', async () => {
    local.set('uip33-follow-viewport', 'true')
    local.set('uip33-tracks-waveform', '{}')
    local.set('uip33-menu-mru', '["x"]')
    expect(await applyTo('all')).toEqual({ kind: 'leaving' })
    expect(steps).toEqual(['ввод закрыт', 'окна закрыты', 'вкладки дописаны', 'перезагрузка'])
    expect(bodies).toEqual([{ target: TARGET, previous: { 'follow-viewport': 'true', 'tracks-waveform': '{}' }, scope: 'all' }])
    // Старая страница хранилища не трогает: её сторы затёрли бы его своими значениями.
    expect(local.get('uip33-follow-viewport')).toBe('true')

    await loadStartUiProfile(hostKey)
    expect(Object.fromEntries(local)).toEqual({ 'uip33-follow-viewport': 'false', 'uip33-menu-mru': '["x"]', 'uip33-ui-profile-mark': 'applied' })
    expect(session.size).toBe(0)
    expect(takeArrivedView()).toEqual({ outcome: 'applied', name: 'Дом', takenAt: 'T1', skipped: 0 })
    expect(takeArrivedView()).toBeNull()
  })

  test('исходный вид: ключи убраны, отметка «без профиля» — иначе пустое хранилище взяло бы профиль по умолчанию', async () => {
    local.set('uip33-follow-viewport', 'true')
    await runUiProfileSwitch({ kind: 'apply', target: { name: null, values: {} }, scope: 'none' }, page)
    arrivals = []
    await loadStartUiProfile(hostKey)
    expect([arrivals, Object.fromEntries(local)]).toEqual([[], { 'uip33-ui-profile-mark': 'declined' }])
  })

  test('пресеты спектра человека остаются рядом с пресетами профиля, чужие профилю ключи не передаются', async () => {
    const preset = (aId: string, aName: string) => ({ id: aId, name: aName, settings: { fftSize: 4096 } })
    local.set('uip33-spectrogram-user-presets', JSON.stringify([preset('user-1', 'Мой')]))
    await runUiProfileSwitch({ kind: 'apply', target: { name: 'x', values: { 'spectrogram-user-presets': JSON.stringify([preset('user-2', 'Его')]), 'audio-recent-files': '[]' } }, scope: 'none' }, page)
    takeOverView(hostKey)
    expect((JSON.parse(local.get('uip33-spectrogram-user-presets')!) as { name: string }[]).map((aPreset) => aPreset.name)).toEqual(['Мой', 'Его'])
    expect(local.has('uip33-audio-recent-files')).toBe(false)
  })
})

describe('записи своего вида', () => {
  test('ушедшая раньше дожидается ответа: сервер спрошен после неё', async () => {
    let letPutThrough = (): void => undefined
    await openAtPage(A)
    onWriteOut = () => {
      heldPut = new Promise<void>((aResolve) => { letPutThrough = aResolve })
      void writeProjectSectionNowFor(A, OWN, 'поздняя')
    }
    const running = applyTo('all')
    await settleQueues()
    expect([heldPut, arrivals]).toEqual([null, []]) // запись у сервера, ответа нет — сервер о замене ещё не спрошен
    letPutThrough()
    await running
    expect(arrivals).toEqual([`${idOf(A)}/${OWN}`, 'switch'])
    expect(sections.has(`${idOf(A)}/${OWN}`)).toBe(false)
  })

  test('при уходе страницы: вид не возвращается, прочая секция доходит', async () => {
    onWriteOut = () => {
      writeProjectSectionFor(A, OWN, 'старый вид')
      writeProjectSectionFor(A, OTHER, 'порядок')
    }
    expect(await applyTo('all')).toEqual({ kind: 'leaving' })
    await settleQueues()
    expect([...sections]).toEqual([[`${idOf(A)}/${OTHER}`, 'порядок']])
    // И после: пока страница доживает, вид не пишется вовсе.
    await writeProjectSectionNowFor(B, OWN, 'ещё один')
    expect(sections.has(`${idOf(B)}/${OWN}`)).toBe(false)
  })

  test('«для текущего»: записи вида остальных проектов не задерживаются', async () => {
    onWriteOut = () => {
      writeProjectSectionFor(A, OWN, 'a')
      writeProjectSectionFor(B, OWN, 'b')
    }
    await applyTo({ projectId: idOf(A) })
    await settleQueues()
    expect([...sections]).toEqual([[`${idOf(B)}/${OWN}`, 'b']])
  })

  // UIP-D15, случай владельца: «к текущему» менял вид у всех проектов.
  test('«для текущего»: проекту — его часть профиля, общий вид и отметка прежние; возврат — тоже', async () => {
    const values = { 'follow-viewport': 'false', 'tracks-waveform': '{"m":1}', 'panel-track-list-open': '1', 'fs-browser-view': 'list' }
    const before = { 'uip33-follow-viewport': 'true', 'uip33-tracks-waveform': '{}', 'uip33-panel-track-list-open': '0' }
    for (const [name, value] of Object.entries(before)) local.set(name, value)
    await runUiProfileSwitch({ kind: 'apply', target: { name: 'Дом', values }, scope: { projectId: idOf(A) } }, page)
    expect(bodies[0]).toMatchObject({ scope: 'project', projectId: idOf(A), ownView: { 'tracks-waveform': '{"m":1}', 'panel-track-list-open': '1' } })
    expect(Object.keys(bodies[0]!.ownView as object)).toHaveLength(2)
    await loadStartUiProfile(hostKey)
    expect(Object.fromEntries(local)).toEqual(before)
    expect(takeArrivedView()).toMatchObject({ outcome: 'applied', name: 'Дом' })

    const copy = { state: 'unfinished', takenAt: 'T1', target: { name: 'Дом', values }, previous: {}, commonKept: true } as const
    for (const kind of ['carry-on', 'return'] as const) {
      await runUiProfileSwitch({ kind, copy }, page)
      await loadStartUiProfile(hostKey)
      expect(Object.fromEntries(local)).toEqual(before)
      expect(takeArrivedView()?.outcome).toBe(kind === 'return' ? 'returned' : 'applied')
    }
  })

  test('применение не состоялось: задержанное уходит', async () => {
    refuse = (aWhat) => {
      if (aWhat !== 'switch') return null
      flushPendingProjectWrites() // срок записи вышел, пока сервер думал: она задержана
      return { status: 500, error: 'ENOSPC: no space left' }
    }
    await openAtPage(A)
    onWriteOut = () => { writeProjectSectionFor(A, OWN, 'вид') }
    expect((await applyTo('all')).kind).toBe('refused')
    await settleQueues()
    expect([arrivals, sections.get(`${idOf(A)}/${OWN}`)]).toEqual([[`${idOf(A)}/${OWN}`], 'вид'])
    expect(steps).toEqual(['ввод закрыт', 'окна закрыты', 'вкладки дописаны', 'ввод открыт'])
    expect(session.size).toBe(0)
  })
})

test('вид убран, а передать новый странице не вышло: она остаётся, убранное не возвращается', async () => {
  globals.sessionStorage = { ...storageOf(session), setItem: () => { throw new DOMException('full', 'QuotaExceededError') } }
  refuse = (aWhat) => {
    if (aWhat === 'switch') flushPendingProjectWrites()
    return null
  }
  await openAtPage(A)
  onWriteOut = () => { writeProjectSectionFor(A, OWN, 'старый вид') }
  expect((await applyTo('all')).kind).toBe('unknown')
  await settleQueues()
  expect([arrivals, steps.at(-1)]).toEqual([['switch'], 'ввод открыт'])
})

describe('отказ до сервера', () => {
  test('вкладка не дописана: применения нет, сервер не спрошен, ввод открыт', async () => {
    unwritten = { path: A, cause: 'busy' }
    expect(await applyTo('all')).toEqual({ kind: 'unwritten', path: A, cause: 'busy' })
    expect([arrivals, steps.at(-1)]).toEqual([[], 'ввод открыт'])
  })

  test('секция занятого проекта ещё запишется — применение отменено; сам вид такой секцией не мешает', async () => {
    refuse = (aWhat) => aWhat.startsWith('uip33') ? { status: 500, error: "EPERM: operation not permitted, rename 'x' -> 'y'" } : null
    restoreSections()
    restoreSections = isolateSectionWritesForTests(quickClock())
    writeProjectSectionFor(A, OTHER, 1)
    await settleQueues() // проект открыт, запись ждёт своей паузы
    expect(await applyTo('all')).toEqual({ kind: 'unwritten', path: A, cause: 'busy' })

    restoreSections()
    restoreSections = isolateSectionWritesForTests(quickClock())
    writeProjectSectionFor(A, OWN, 1)
    await settleQueues()
    expect((await applyTo('all')).kind).toBe('leaving')
  })

  test('проект только для чтения применения не запирает: его секции не запишутся никогда', async () => {
    refuse = (aWhat) => aWhat.startsWith('uip33') ? { status: 403, error: 'read-only' } : null
    await writeProjectSectionNowFor(A, OTHER, 1)
    await writeProjectSectionNowFor(A, OWN, 1)
    expect((await applyTo('all')).kind).toBe('leaving')
  })
})

describe('ещё одно окно программы', () => {
  test('вторая главная страница — отказ, отсоединённая панель — нет', async () => {
    const held: string[] = []
    const window = { location: { hash: '#/audio' } }
    const realWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const realLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(globalThis, 'window', { value: window, configurable: true })
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (aName: string) => { held.push(aName) },
        query: async () => ({ held: held.map((aName) => ({ name: aName })) }),
      },
    })
    try {
      holdMainPageLock()
      window.location.hash = '#/panel/undo-journal'
      holdMainPageLock()
      expect([held.length, await isOtherMainPageOpen()]).toEqual([1, false])
      window.location.hash = '#/audio'
      holdMainPageLock()
      expect(await applyTo('all')).toEqual({ kind: 'other-window' })
      expect([steps, arrivals]).toEqual([[], []])
    } finally {
      for (const [target, name, descriptor] of [[globalThis, 'window', realWindow], [navigator, 'locks', realLocks]] as const) {
        if (descriptor === undefined) Reflect.deleteProperty(target, name)
        else Object.defineProperty(target, name, descriptor)
      }
    }
    expect(await isOtherMainPageOpen()).toBe(false) // браузер без блокировок: чужого окна не видно, применять можно
  })
})

// ── вопросы и сообщения ──────────────────────────────────────────────────────────────────────────
const COPY = { takenAt: 'T1', target: TARGET, previous: { 'follow-viewport': 'true' }, commonKept: false } as const
describe('разговор с человеком', () => {
  let told: string[]
  let asked: string[]
  let answers: (string | boolean | null)[]
  let project: { id: string, fileName: string } | null
  const ui = () => useUiProfileSwitch({
    ...page,
    t,
    choose: async (aQuestion) => {
      asked.push(`${aQuestion.title}: ${aQuestion.choices.map((aChoice) => aChoice.label).join(' | ')}`)
      const answer = answers.shift() ?? null
      return aQuestion.choices.find((aChoice) => aChoice.value === answer)?.value ?? null
    },
    confirm: async (aQuestion) => {
      asked.push(aQuestion.title)
      return (answers.shift() ?? null) as boolean | null
    },
    tell: (aType, aMessage) => { told.push(`${aType}: ${aMessage}`) },
    activeProject: () => project,
  })
  beforeEach(() => {
    told = []
    asked = []
    answers = []
    project = { id: idOf(A), fileName: 'a.gnaural' }
  })

  test('для какого проекта: текущий, все; файла нет — «для новых»; передумал — ничего', async () => {
    answers = ['this', 'all', null]
    await ui().apply(TARGET)
    await ui().apply(TARGET)
    project = null
    await ui().apply(TARGET)
    expect(asked[0]).toBe('Применить «Дом»: Только для текущего проекта (a.gnaural) | Для всех проектов')
    expect(asked[2]).toBe('Применить «Дом»: Для новых проектов и проектов без своего вида | Для всех проектов')
    answers = ['this']
    await ui().apply(TARGET)
    expect(bodies.map((aBody) => [aBody.scope, aBody.projectId])).toEqual([['project', idOf(A)], ['all', undefined], ['none', undefined]])
  })

  test('сервер отказал — вид не изменён; не ответил — исход неизвестен, страница осталась, раздел предлагает закончить', async () => {
    answers = ['all', 'all']
    refuse = (aWhat) => aWhat === 'switch' ? { status: 500, error: 'ENOSPC: no space left' } : null
    await ui().apply(TARGET)
    expect(told).toEqual(['negative: Вид не изменён: на диске не хватает места'])
    refuse = (aWhat) => aWhat === 'switch' ? 'silent' : null
    const form = ui()
    const running = form.apply(TARGET)
    await settleQueues()
    switchState = { state: 'unfinished', ...COPY }
    await running
    expect(told[1]).toStartWith('negative: Замена вида не закончена, и её исход неизвестен.')
    expect(steps).not.toContain('перезагрузка')
  })

  test('прерванное применение: новое недоступно, программа при запуске предлагает закончить или вернуть', async () => {
    switchState = { state: 'unfinished', ...COPY }
    const form = ui()
    await form.apply(TARGET)
    expect([told, asked, bodies]).toEqual([['negative: Сначала закончите прошлое применение профиля или верните прежний вид.'], [], []])

    answers = ['carry-on']
    await form.start()
    expect(asked).toEqual(['Применение «Дом» не закончено: Закончить применение | Вернуть прежний вид'])
    expect(arrivals.at(-1)).toBe('resume')
    takeOverView(hostKey)
    expect([local.get('uip33-follow-viewport'), local.get('uip33-ui-profile-mark')]).toEqual(['false', 'applied'])

    answers = ['return']
    await form.start()
    expect(arrivals.at(-1)).toBe('give-back')
    takeOverView(hostKey)
    expect([local.get('uip33-follow-viewport'), local.get('uip33-ui-profile-mark')]).toEqual(['true', 'declined'])

    // Закрыл вопрос без ответа — он ждёт в разделе.
    arrivals = []
    await form.start()
    expect([arrivals, form.copy.value?.state]).toEqual([['settle', 'state'], 'unfinished'])
  })

  test('возврат: с подтверждением, вид и отметка — прежние', async () => {
    switchState = { state: 'finished', ...COPY, previous: { 'follow-viewport': 'true', 'ui-profile-mark': 'applied' } }
    const form = ui()
    await form.refresh()
    await form.goBack()
    expect([asked, arrivals]).toEqual([['Вернуть прежний вид'], ['state']])
    answers = [true]
    await form.goBack()
    expect(arrivals.at(-1)).toBe('give-back')
    takeOverView(hostKey)
    expect([local.get('uip33-follow-viewport'), local.get('uip33-ui-profile-mark')]).toEqual(['true', 'applied'])
  })

  test('новая страница: окончание названо серверу, пропущенные проекты — человеку', async () => {
    skipped = 2
    answers = ['all']
    await ui().apply(TARGET)
    await loadStartUiProfile(hostKey)
    bodies = []
    const form = ui()
    await form.start()
    await form.start()
    expect(bodies).toEqual([{ outcome: 'applied', takenAt: 'T1' }])
    expect(told).toEqual(['warning: Применено: «Дом». Проектов, у которых остался свой вид: 2'])
  })

  test('сервер не принял окончание: о применении сказано, страница работает, пометка остаётся серверу', async () => {
    answers = ['all']
    await ui().apply(TARGET)
    await loadStartUiProfile(hostKey)
    refuse = (aWhat) => aWhat === 'settle' ? { status: 500, error: 'EBUSY' } : null
    await ui().start()
    expect(told).toEqual(['positive: Применено: «Дом»'])
  })

  test('сервер прежней сборки: ни вопросов, ни сообщений', async () => {
    refuse = () => ({ status: 404, error: 'API route not found' })
    const form = ui()
    await form.start()
    expect([form.copy.value, told, asked]).toEqual([null, [], []])
  })

  test('предложение вида по умолчанию: «нет» запоминается, закрытый вопрос вернётся, «да» спрашивает для какого проекта', async () => {
    const startPage = async (): Promise<void> => {
      local.set('uip33-ui-profile-mark', 'offer')
      globalThis.fetch = Object.assign(async (aUrl: unknown, aInit?: RequestInit) => String(aUrl) === '/api/ui-profiles/default'
        ? Response.json({ state: 'ready', profile: { ...TARGET, savedAt: '2027-01-02T10:00:00.000Z' } })
        : server(aUrl, aInit), { preconnect: realFetch.preconnect }) as typeof fetch
      await loadStartUiProfile(hostKey)
    }
    await startPage()
    await ui().start()
    expect(local.get('uip33-ui-profile-mark')).toBe('offer')
    answers = [true, 'all']
    await ui().start()
    expect([asked.length, bodies[0]?.target.name]).toEqual([3, 'Дом'])
    session.clear() // другая установка: вид, применённый выше, к ней не относится
    answers = [false]
    await startPage()
    await ui().start()
    expect(local.get('uip33-ui-profile-mark')).toBe('declined')
  })
})
