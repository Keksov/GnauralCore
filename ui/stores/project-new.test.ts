// ЗАМОК NP3.3 — ЖИВАЯ ПОЛОВИНА «ПРОЕКТ→НОВЫЙ».
//
// ЧТО ЗДЕСЬ ПРЕДМЕТ, А ЧТО ЖИВЁТ В СОСЕДНЕМ ЗАМКЕ. РЕШЕНИЕ («переключить / спросить / промолчать /
// сказать, что не знает, где noname») и сам критерий «непуст» заперты в
// `composables/project-new-rules.test.ts` без единой зависимости. Здесь проверяется то, чего чистая
// функция не знает:
//
//   1. КАКАЯ РУЧКА И С КАКИМ ТЕЛОМ уходит на сервер — `reset-default {defaults}` умолчаниями
//      НАСТРОЕК (NP-D16), и что при «переключить»/«уже пуст» не уходит НИ ОДНА.
//   2. ПОРЯДОК ШАГОВ «Очистить»: флаш ДО ручки (иначе дописка журнала воссоздала бы папку, которую
//      сервер только что снёс, — F-0013), забыть журнал ПОСЛЕ ручки, перечитать файл ПОСЛЕДНИМ.
//   3. ОТКАЗ НЕ ЛОМАЕТ РАЗГОВОР: форма остаётся, у владельца на руках «Сохранить как», повтор
//      проходит.
//   4. «СОХРАНИТЬ КАК» — ЭТО ТОЧКА ВХОДА NP3.4, А НЕ КОПИЯ ЕЁ МЕХАНИКИ: открывается форма имени в
//      режиме `save-as`, опознавшая noname. NP7.4 (NP-D27): после копии форма имени отдаёт разговор
//      сюда, копия НЕ открывается, и noname очищается ТЕМ ЖЕ ходом, что и кнопкой «Очистить».
//   5. ОТКРЫТИЕ ИДЁТ ШТАТНОЙ ТОЧКОЙ (F-0041) — портом, а не `audio.selectExternalPath`.
//
// УСТРОЙСТВО — то же, что у замка NP3.4: сторы НАСТОЯЩИЕ (память «GnauralCore/ui boots in bun
// test»), сеть подменяется ГЛОБАЛЬНЫМ fetch, входящие запросы фильтруются ПО URL (в одном прогоне
// `bun test` модули общие, и соседние сторы шлют сюда же своё — память «Стаб fetch собирает чужой
// трафик»).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'

const OPEN_URL = '/api/projects/open'
const RESET_URL = '/api/projects/reset-default'
const COPY_URL = '/api/projects/copy'

/** `<userDataRoot>/documents/noname.gnaural` — то, что отдаёт `create-default` (NP-D1). */
const NONAME_PATH = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname.gnaural'
/** Файл владельца НЕ в каталоге документов. */
const OWNER_PATH = 'D:\\music\\Лес.gnaural'

const storage = new Map<string, string>()
const storageStub = {
  getItem: (aKey: string): string | null => storage.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storage.set(aKey, aValue),
  removeItem: (aKey: string): void => void storage.delete(aKey),
  clear: (): void => storage.clear(),
}

const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = storageStub

const originalFetch = globalThis.fetch

interface RecordedCall {
  readonly url: string
  readonly body: unknown
}

let calls: RecordedCall[] = []
let responses: Record<string, () => Response> = {}
/** Порядок ВСЕХ наблюдаемых событий — ручки и порты: по нему проверяются шаги. */
let trace: string[] = []

const ourCalls = (aUrl: string): RecordedCall[] => calls.filter((aCall) => aCall.url === aUrl)

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

const projectInfo = (aId: string, aPath: string): unknown => ({
  id: aId,
  dir: `C:\\projects\\${aId}`,
  source: { path: aPath, size: 1, mtimeMs: 1, hash: 'h' },
  sourceStatus: 'ok',
  createdAt: '2026-09-17T00:00:00.000Z',
  updatedAt: '2026-09-17T00:00:00.000Z',
  sections: [],
  undoJournalBytes: null,
  projectBytes: 0,
})

/** Проект, который отдаёт `POST /api/projects/open`: id выводится из пути, как на сервере. */
const idForPath = (aPath: string): string =>
  `${aPath.split(/[\\/]/).pop()?.replace(/\.gnaural$/i, '').toLowerCase() ?? 'x'}-deadbeef`

const stubFetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = String(aInput)
  const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null
  if (url === OPEN_URL) {
    const path = (body as { path: string }).path
    return json(projectInfo(idForPath(path), path))
  }
  if (url === RESET_URL || url === COPY_URL) {
    calls.push({ url, body })
    trace.push(url)
    return (responses[url] ?? (() => json({}, 500)))()
  }

  // Чужой трафик соседних сторов — пустой ответ, и в `calls` он не попадает.
  return json({})
}) as unknown as typeof fetch

globalThis.fetch = stubFetch

const { useStartupProjectStore } = await import('./startup-project')
// NP7.15 (NP-D45): «Недавние» — НАСТОЯЩИЙ стор аудио (его список и его правило записи).
const { useAudioStore } = await import('./audio')
const { useProjectNameStore } = await import('./project-name')
const { useProjectNewStore } = await import('./project-new')
const { openProjectForFile, closeCurrentProject } = await import('../composables/use-project')
const { DEFAULT_NEW_PROJECT_DEFAULTS, useNewProjectDefaultsStore } = await import('./new-project-defaults')
// НАСТОЯЩАЯ подпись заготовки, а не правдоподобная строка: критерий сравнивает именно её, и
// подставная «похожая» строка проверяла бы собственную выдумку (память «Call the real function»).
const { nonameTemplateSignature } = await import('../composables/noname-template')
// NP5.4: НАСТОЯЩИЙ синглтон общих графиков — его состояние и есть наблюдаемое «заготовка поставлена».
const { useOverallGraphs } = await import('../composables/use-overall-graphs')
const overallGraphs = useOverallGraphs()
// NP5.6: вторая половина того же вида — метка раскладки ДОРОЖЕК. Наблюдаема она тем же, чем её
// читает слой дорожек: снятием. Значение берётся НАСТОЯЩЕЕ, а не похожий литерал.
const { takeGtrackLanesTemplate } = await import('../composables/gtrack-lanes-template')
const { NEW_VOICE_LANE } = await import('../composables/voice-actions')
const TEMPLATE_SIGNATURE = nonameTemplateSignature({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
/** Содержимое, которого в заготовке быть не может, — «владелец поработал». */
const EDITED_SIGNATURE = `${TEMPLATE_SIGNATURE} (правка владельца)`

type ProjectNewStore = ReturnType<typeof useProjectNewStore>

interface OpenedCall {
  readonly path: string
  readonly kind: string
}

interface Harness {
  readonly store: ProjectNewStore
  readonly opened: OpenedCall[]
  readonly reloaded: string[]
  readonly forgotten: number[]
  /** Сколько шагов журнала «видит» редактор. Правится тестом до вызова. */
  journalSteps: number
  /** Подпись содержимого текущего расписания. По умолчанию — НАСТОЯЩАЯ подпись заготовки. */
  contentSignature: string | null
  readonly ports: {
    readonly journalStepCount: () => number
    readonly contentSignature: () => string | null
    readonly openPath: (aPath: string, aKind: string) => void
    readonly reloadSchedule: (aPath: string) => void
    readonly flushBeforeWrite: () => Promise<void>
    readonly forgetJournal: () => void
  }
}

/** Свежий запуск программы: новая Pinia, новые сторы, чистые следы. */
function freshRun(): Harness {
  setActivePinia(createPinia())
  const opened: OpenedCall[] = []
  const reloaded: string[] = []
  const forgotten: number[] = []

  const harness: Harness = {
    store: useProjectNewStore(),
    opened,
    reloaded,
    forgotten,
    journalSteps: 0,
    contentSignature: TEMPLATE_SIGNATURE,
    ports: {
      journalStepCount: (): number => harness.journalSteps,
      contentSignature: (): string | null => harness.contentSignature,
      openPath: (aPath: string, aKind: string): void => {
        trace.push('openPath')
        opened.push({ path: aPath, kind: aKind })
      },
      reloadSchedule: (aPath: string): void => {
        trace.push('reloadSchedule')
        reloaded.push(aPath)
      },
      flushBeforeWrite: async (): Promise<void> => {
        trace.push('flush')
      },
      forgetJournal: (): void => {
        trace.push('forgetJournal')
        forgotten.push(forgotten.length + 1)
      },
    },
  }

  return harness
}

/** Сделать `aPath` ТЕКУЩИМ проектом — тем же способом, каким это делает стор аудио на выборе. */
const openCurrent = (aPath: string): Promise<unknown> => openProjectForFile(aPath)

/** Сервер сказал, где лежит noname (стор старта NP3.2). Без этого ветки NP-D3 не включаются. */
function tellNonamePath(aPath: string | null): void {
  useStartupProjectStore().defaultProjectPath = aPath
}

beforeEach(() => {
  globals.localStorage = storageStub
  storage.clear()
  calls = []
  trace = []
  closeCurrentProject()
  // NP5.6: метка дорожек — переменная МОДУЛЯ на весь прогон `bun test`. Не снятая, она и проверку
  // «метки нет» прошла бы сама собой, и уехала бы в соседний файл набора.
  takeGtrackLanesTemplate(null)
  responses = {
    [RESET_URL]: () => json({ path: NONAME_PATH, project: projectInfo('noname-1', NONAME_PATH) }),
    [COPY_URL]: () => json({
      path: 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\Вечер.gnaural',
      project: projectInfo('вечер-1', 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\Вечер.gnaural'),
    }),
  }
})

afterAll(() => {
  globalThis.fetch = originalFetch
  takeGtrackLanesTemplate(null) // прибирать за собой обязан тот, кто наследил
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

describe('NP3.3: пункт меню без вопросов (NP-D3, п.13 владельца)', () => {
  test('не-noname → переключение на noname ШТАТНОЙ точкой, ни одной ручки', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 12 // у ЧУЖОГО файла журнал есть — и он ничего не меняет

    const outcome = await h.store.start(h.ports)

    expect(outcome).toEqual({ kind: 'switched', path: NONAME_PATH })
    // F-0041: открытие идёт портом штатной точки выбора, а не стором аудио напрямую.
    expect(h.opened).toEqual([{ path: NONAME_PATH, kind: 'gnaural' }])
    expect(h.store.request).toBeNull()
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    // Флаша на переключении НЕТ намеренно: это обычная смена файла (см. стор).
    expect(trace).toEqual(['openPath'])
  })

  test('noname и он ПУСТ → не спрашиваем и НИЧЕГО не делаем (первая половина verify)', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 0

    const outcome = await h.store.start(h.ports)

    expect(outcome).toEqual({ kind: 'already-fresh', path: NONAME_PATH })
    expect(h.store.request).toBeNull()
    // Ни ручки, ни открытия, ни забывания журнала: «уже пуст» — это ничего, а не «тихо сбросить».
    expect(trace).toEqual([])
    expect(h.opened).toEqual([])
    expect(ourCalls(RESET_URL)).toHaveLength(0)
  })

  test('сервер не сказал, где noname — исход назван, диск не тронут', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(null)
    h.journalSteps = 3

    expect(await h.store.start(h.ports)).toEqual({ kind: 'unknown-noname' })
    expect(trace).toEqual([])
    expect(h.store.request).toBeNull()
  })
})

describe('NP3.3: непустой noname — диалог и его три исхода (NP-D3)', () => {
  test('форма открывается и несёт то, чем обоснован вопрос', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4

    const promise = h.store.start(h.ports)
    let settled = false
    void promise.then(() => { settled = true })

    expect(h.store.request).toEqual({ nonamePath: NONAME_PATH, journalStepCount: 4, contentDiffers: false })
    expect(h.store.busy).toBe(false)
    // Разговор НЕ окончен: обещание ждёт кнопки.
    await Promise.resolve()
    expect(settled).toBe(false)

    h.store.cancel()
    expect(await promise).toEqual({ kind: 'cancelled' })
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(h.opened).toEqual([])
  })

  test('«ОЧИСТИТЬ»: флаш → reset-default умолчаниями Настроек → забыть журнал → перечитать файл', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4

    const promise = h.store.start(h.ports)
    const now = await h.store.clear(h.ports)
    const outcome = await promise

    expect(now).toEqual({ kind: 'cleared', path: NONAME_PATH })
    expect(outcome).toEqual({ kind: 'cleared', path: NONAME_PATH })
    // Тело — умолчания НАСТРОЕК (NP-D16): своих шести чисел у этого стора нет.
    expect(ourCalls(RESET_URL)).toEqual([{ url: RESET_URL, body: { defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS } } }])
    // ПОРЯДОК, А НЕ ПРОСТО НАБОР.
    expect(trace).toEqual(['flush', RESET_URL, 'forgetJournal', 'reloadSchedule'])
    // Перечитывается ТОТ ЖЕ путь, который вернул сервер (NP-D3: «путь и id остаются прежними»).
    expect(h.reloaded).toEqual([NONAME_PATH])
    expect(h.store.request).toBeNull()
  })

  // NP5.4 (NP-D9) — «ОЧИСТИТЬ» СТАВИТ РАСКЛАДКУ ЗАГОТОВКИ, И СТАВИТ ЕЁ ЗДЕСЬ.
  //
  // Почему не слой восстановления: путь документа при «Очистить» НЕ МЕНЯЕТСЯ, наблюдатель смены
  // файла не сработает, и заготовка не доехала бы до экрана вовсе. Почему не сервер: папка проекта
  // снесена вместе с секциями, а секции пишет клиент — сервер о раскладке интерфейса не знает.
  test('«ОЧИСТИТЬ» сворачивает общую волну и оставляет общий спектр открытым', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4
    // Состояние ДО — заведомо не заготовка: иначе проверка прошла бы сама собой.
    overallGraphs.waveFolded.value = false
    overallGraphs.spectrumFolded.value = true

    const promise = h.store.start(h.ports)
    await h.store.clear(h.ports)
    await promise

    expect(overallGraphs.waveFolded.value).toBe(true)
    expect(overallGraphs.spectrumFolded.value).toBe(false)
  })

  // NP5.6 (NP-D9) — ВТОРАЯ ПОЛОВИНА ТОГО ЖЕ ВИДА, И СТАВИТСЯ ОНА ТУТ ЖЕ. Разница одна: раскладку
  // дорожек нельзя наложить сразу (голосов нового содержимого ещё нет — файл только что переписан,
  // а дамп приедет перечитыванием), поэтому она уезжает МЕТКОЙ. Стеречь это надо отдельно от замка
  // композабла: тот зовёт точку входа сам, и пропавший отсюда вызов оставил бы его зелёным.
  test('«ОЧИСТИТЬ» ставит метку раскладки дорожек — на тот же путь и со значением NP-D9', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4

    const promise = h.store.start(h.ports)
    await h.store.clear(h.ports)
    await promise

    // Тот же объект, а не похожий: правило NP-D9 существует одним экземпляром (voice-actions.ts).
    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBe(NEW_VOICE_LANE)
  })

  test('отказ «Очистить» метку дорожек НЕ ставит: файл на диске остался прежним', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4
    responses[RESET_URL] = () => json({ error: 'Cannot write noname.gnaural' }, 409)

    h.store.start(h.ports)
    const now = await h.store.clear(h.ports)

    expect(now.kind).toBe('clear-failed')
    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBeNull()
  })

  test('отказ «Очистить» раскладку НЕ трогает: файл на диске остался прежним', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4
    responses[RESET_URL] = () => json({ error: 'Cannot write noname.gnaural' }, 409)
    overallGraphs.waveFolded.value = false
    overallGraphs.spectrumFolded.value = true

    h.store.start(h.ports)
    const now = await h.store.clear(h.ports)

    expect(now.kind).toBe('clear-failed')
    expect(overallGraphs.waveFolded.value).toBe(false)
    expect(overallGraphs.spectrumFolded.value).toBe(true)
  })

  test('«СОХРАНИТЬ КАК» — точка входа NP3.4; пока копии нет, сброса никто НЕ шлёт', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 2

    const promise = h.store.start(h.ports)
    const saveAsPromise = h.store.saveAs(h.ports)

    // Наша форма ушла, форма имени открылась — в режиме «Сохранить как» и ОПОЗНАВ noname.
    expect(h.store.request).toBeNull()
    const nameStore = useProjectNameStore()
    expect(nameStore.request?.mode).toBe('save-as')
    expect(nameStore.request?.noname).toBe(true)
    expect(nameStore.request?.plan).toEqual({ operation: 'copy', resetNoname: true })
    // NP7.4 (NP-D27): форма имени попрошена с передачей разговора обратно — копию она не откроет.
    expect(nameStore.request?.afterCopy).toBe('hand-over')
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(ourCalls(COPY_URL)).toHaveLength(0)

    // Исход разговора ФОРМЫ ИМЕНИ доезжает до вызывающего как есть — и отмена ничего не чистит.
    nameStore.cancel()
    expect(await saveAsPromise).toEqual({ kind: 'saved-as', outcome: { kind: 'cancelled' } })
    expect(await promise).toEqual({ kind: 'saved-as', outcome: { kind: 'cancelled' } })
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(trace).toEqual([])
  })
})

// ── NP7.4 (NP-D27): «Новый» → «Сохранить как» открывает ЧИСТЫЙ noname ─────────────────────────────
//
// Решение владельца дословно: «Проект → Новый → „Сохранить как“: после копии открывается чистый
// noname» — «владелец нажимал „Новый“ и ждёт новый проект». До шага кнопка шла ровно тем путём, что и
// пункт меню: копия открывалась, и владелец оказывался В КОПИИ, а не в новом проекте.
//
// Предмет: копия легла, её НЕ открыли, а дальше прошёл ТОТ ЖЕ ход, что у кнопки «Очистить», — тем же
// порядком и с тем же видом заготовки. Разные входы, один ход: иначе два хвоста разошлись бы молча.
describe('NP7.4 (NP-D27): «Сохранить как» из формы «Новый» = копия + «Очистить»', () => {
  const COPY_PATH = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\Вечер.gnaural'

  test('копия легла и НЕ открыта; noname очищен тем же ходом, что «Очистить», и перечитан', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 3
    overallGraphs.waveFolded.value = false
    overallGraphs.spectrumFolded.value = true

    const promise = h.store.start(h.ports)
    const saveAsPromise = h.store.saveAs(h.ports)
    // Форма имени подтверждается ТЕМИ ЖЕ портами страницы (`openPath` штатной точки и флаш).
    await useProjectNameStore().commit('Вечер', h.ports)

    const expected = { kind: 'copied-and-cleared', copyPath: COPY_PATH, path: NONAME_PATH } as const
    expect(await saveAsPromise).toEqual(expected)
    expect(await promise).toEqual(expected)
    // ГЛАВНОЕ: копия НЕ открыта — открыт (перечитан) noname.
    expect(h.opened).toEqual([])
    expect(h.reloaded).toEqual([NONAME_PATH])
    // Копия — ровно одна, сброс — ровно один и умолчаниями Настроек (NP-D16).
    expect(ourCalls(COPY_URL)).toHaveLength(1)
    expect(ourCalls(RESET_URL)).toEqual([{ url: RESET_URL, body: { defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS } } }])
    // ПОРЯДОК: флаш и копия (форма имени), затем ход «Очистить» целиком — флаш, ручка, забыть
    // журнал, перечитать. Тот же хвост, что в замке «Очистить» выше, буква в букву.
    expect(trace).toEqual(['flush', COPY_URL, 'flush', RESET_URL, 'forgetJournal', 'reloadSchedule'])
    // Вид заготовки поставлен тем же ходом: общие блоки сразу, дорожки — меткой (NP-D9).
    expect(overallGraphs.waveFolded.value).toBe(true)
    expect(overallGraphs.spectrumFolded.value).toBe(false)
    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBe(NEW_VOICE_LANE)
    expect(h.store.request).toBeNull()
    expect(h.store.busy).toBe(false)
  })

  test('копия легла, а сброс отказал: исход назван, копия цела, noname не тронут', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 3
    responses[RESET_URL] = () => json({ error: 'noname.gnaural is held by another process (EBUSY)' }, 409)

    void h.store.start(h.ports)
    const saveAsPromise = h.store.saveAs(h.ports)
    await useProjectNameStore().commit('Вечер', h.ports)

    expect(await saveAsPromise).toEqual({
      kind: 'copied-clear-failed',
      copyPath: COPY_PATH,
      failure: { kind: 'conflict', message: 'noname.gnaural is held by another process (EBUSY)' },
    })
    // Ни открытия копии, ни «очистки», которой не было: журнал не забыт, файл не перечитан, метки нет.
    expect(h.opened).toEqual([])
    expect(h.forgotten).toHaveLength(0)
    expect(h.reloaded).toEqual([])
    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBeNull()
    // Разговор окончен — форма «Нового» не воскресает: копия уже сделана, спрашивать заново не о чем.
    expect(h.store.request).toBeNull()
    expect(h.store.busy).toBe(false)
    // NP7.15 (NP-D45): копия на диске — значит, и в «Недавних», хоть очистка и не вышла.
    expect(useAudioStore().recentFiles[0]).toBe(COPY_PATH)
  })

  // NP7.15 (NP-D45, выбор владельца «Добавлять»): «сохранил работу и захочет к ней вернуться».
  // Порт перечитывания здесь делает то же, что настоящий: штатное открытие noname записывает его в
  // «Недавние» (`selectExternalPath` → та же запись `recordRecentFile`). Копия обязана встать ПЕРЕД
  // ним — запись идёт после перечитывания, иначе noname вытолкнул бы её на второе место.
  test('копия — в «Недавних», ПЕРВОЙ, перед открытым noname; прежние записи сохранены', async () => {
    const h = freshRun()
    const audio = useAudioStore()
    audio.recentFiles = [OWNER_PATH]
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 3
    const ports = {
      ...h.ports,
      reloadSchedule: (aPath: string): void => {
        h.ports.reloadSchedule(aPath)
        audio.rememberRecentFile(aPath)
      },
    }

    void h.store.start(ports)
    const saveAsPromise = h.store.saveAs(ports)
    await useProjectNameStore().commit('Вечер', ports)

    expect((await saveAsPromise).kind).toBe('copied-and-cleared')
    expect(audio.recentFiles).toEqual([COPY_PATH, NONAME_PATH, OWNER_PATH])
    // Копию при этом НЕ открывали — запись в «Недавние» не то же самое, что выбор файла.
    expect(h.opened).toEqual([])
  })

  test('отмена формы имени: копии нет — и в «Недавних» ничего нового', async () => {
    const h = freshRun()
    const audio = useAudioStore()
    audio.recentFiles = [OWNER_PATH]
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 3

    void h.store.start(h.ports)
    const saveAsPromise = h.store.saveAs(h.ports)
    useProjectNameStore().cancel()

    expect((await saveAsPromise).kind).toBe('saved-as')
    expect(audio.recentFiles).toEqual([OWNER_PATH])
  })

  test('отказ КОПИИ — форма имени остаётся, «Очистить» не зовётся', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 3
    responses[COPY_URL] = () => json({ error: 'Cannot save a copy: a file already exists at C:\\x\\Вечер.gnaural' }, 409)

    void h.store.start(h.ports)
    const saveAsPromise = h.store.saveAs(h.ports)
    const nameStore = useProjectNameStore()
    const now = await nameStore.commit('Вечер', h.ports)

    // Разговор формы имени не кончился (владелец правит имя) — и «Очистить» не началось.
    expect(now.kind).toBe('failed')
    expect(nameStore.request).not.toBeNull()
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(h.forgotten).toHaveLength(0)

    // Владелец передумал: копии нет — и чистить noname нечем и незачем.
    nameStore.cancel()
    expect(await saveAsPromise).toEqual({ kind: 'saved-as', outcome: { kind: 'cancelled' } })
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(h.reloaded).toEqual([])
  })
})

describe('NP3.3: содержательная половина критерия (NP-D3)', () => {
  // ЖУРНАЛА НЕТ, А РАБОТА ЕСТЬ — случай, ради которого вторая половина заведена: настройка
  // «очищать журнал при закрытии», авточистка по сроку, отказ усыновления, правка файла при
  // закрытой программе. До NP3.3 «Очистить» стёрло бы всё это молча.
  test('журнала нет, но содержимое разошлось с заготовкой — СПРАШИВАЕМ', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 0
    h.contentSignature = EDITED_SIGNATURE

    const promise = h.store.start(h.ports)

    expect(h.store.request).toEqual({ nonamePath: NONAME_PATH, journalStepCount: 0, contentDiffers: true })
    h.store.cancel()
    expect(await promise).toEqual({ kind: 'cancelled' })
  })

  // Зубы: зелёное выше не должно объясняться тем, что подписи «всегда разные». Настоящая подпись
  // заготовки, собранная из умолчаний Настроек, обязана совпасть сама с собой.
  test('содержимое РАВНО заготовке и журнала нет — не спрашиваем', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 0
    h.contentSignature = TEMPLATE_SIGNATURE

    expect(await h.store.start(h.ports)).toEqual({ kind: 'already-fresh', path: NONAME_PATH })
    expect(h.store.request).toBeNull()
  })

  // Заготовка считается по ТЕКУЩИМ умолчаниям Настроек (NP-D16), а не по вчерашним: стор берёт их
  // из своего единственного источника. Сменил владелец умолчания — сменилась и заготовка.
  test('подпись заготовки идёт из стора Настроек: другие умолчания — другой ответ', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 0
    h.contentSignature = TEMPLATE_SIGNATURE
    useNewProjectDefaultsStore().setFieldFromInput('baseFreq', 137)

    const promise = h.store.start(h.ports)

    expect(h.store.request?.contentDiffers).toBe(true)
    h.store.cancel()
    await promise
  })

  // Расписание ещё не загружено: о содержимом не известно ничего, и выдумывать ответ нельзя.
  test('модели нет (подпись null) — вторая половина молчит, работает только журнальная', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.contentSignature = null

    h.journalSteps = 0
    expect(await h.store.start(h.ports)).toEqual({ kind: 'already-fresh', path: NONAME_PATH })

    h.journalSteps = 1
    const promise = h.store.start(h.ports)
    expect(h.store.request?.journalStepCount).toBe(1)
    h.store.cancel()
    await promise
  })
})

describe('NP3.3: отказы — разговор не рвётся, причина названа', () => {
  test('reset-default отказал: форма ОСТАЁТСЯ, журнал не забыт, повтор проходит', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 4
    responses[RESET_URL] = () => json({ error: 'noname.gnaural is held by another process (EBUSY)' }, 409)

    const promise = h.store.start(h.ports)
    let settled = false
    void promise.then(() => { settled = true })

    const first = await h.store.clear(h.ports)
    expect(first).toEqual({
      kind: 'clear-failed',
      failure: { kind: 'conflict', message: 'noname.gnaural is held by another process (EBUSY)' },
    })
    // ГЛАВНОЕ: у владельца на руках второй законный выход — «Сохранить как», и форма это позволяет.
    expect(h.store.request).not.toBeNull()
    expect(h.store.failure?.kind).toBe('conflict')
    expect(h.store.busy).toBe(false)
    expect(settled).toBe(false)
    // Ничего не случилось — и притворяться нечем: журнал не забыт, файл не перечитан.
    expect(h.forgotten).toHaveLength(0)
    expect(h.reloaded).toEqual([])

    h.store.clearFailure()
    expect(h.store.failure).toBeNull()

    responses[RESET_URL] = () => json({ path: NONAME_PATH, project: projectInfo('noname-1', NONAME_PATH) })
    expect(await h.store.clear(h.ports)).toEqual({ kind: 'cleared', path: NONAME_PATH })
    expect(await promise).toEqual({ kind: 'cleared', path: NONAME_PATH })
    expect(ourCalls(RESET_URL)).toHaveLength(2)
  })

  test('старый сервер (404 «API route not found») назван своим видом, а не «проект исчез»', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 1
    responses[RESET_URL] = () => json({ error: 'API route not found' }, 404)

    void h.store.start(h.ports)
    const now = await h.store.clear(h.ports)

    expect(now.kind === 'clear-failed' && now.failure.kind).toBe('route-missing')
    expect(h.store.request).not.toBeNull()
  })
})

describe('NP3.3: адресат запроса', () => {
  test('второй вызов пункта меню поверх формы закрывает первый разговор, а не подвешивает его', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 2

    const first = h.store.start(h.ports)
    const second = h.store.start(h.ports)

    expect(await first).toEqual({ kind: 'superseded' })
    expect(h.store.request).toEqual({ nonamePath: NONAME_PATH, journalStepCount: 2, contentDiffers: false })
    h.store.cancel()
    expect(await second).toEqual({ kind: 'cancelled' })
  })

  test('кнопки без формы ничего не делают', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    expect(await h.store.clear(h.ports)).toEqual({ kind: 'unavailable' })
    expect(await h.store.saveAs(h.ports)).toEqual({ kind: 'unavailable' })
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(trace).toEqual([])
  })

  test('вторая «Очистить» поверх идущей ручку второй раз не зовёт', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    h.journalSteps = 5

    void h.store.start(h.ports)
    const firstClick = h.store.clear(h.ports)
    // Пока ручка в полёте, форма гасит кнопки — но чужой вызывающий этого не видит.
    const secondClick = await h.store.clear(h.ports)

    expect(secondClick).toEqual({ kind: 'unavailable' })
    expect(await firstClick).toEqual({ kind: 'cleared', path: NONAME_PATH })
    expect(ourCalls(RESET_URL)).toHaveLength(1)
  })
})
