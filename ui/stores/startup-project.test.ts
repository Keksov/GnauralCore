// Замок NP3.2 (NP-D2) — СТАРТ ПРОГРАММЫ ОТКРЫВАЕТ noname, А ВОЗВРАТ НА ВКЛАДКУ — НЕТ.
//
// Что здесь предмет, а что живёт в соседнем замке. Чистое правило («по каким признакам решают»)
// заперто в composables/startup-default-project.test.ts без единого импорта. ЗДЕСЬ проверяется то,
// чего чистая функция не знает:
//
//   1) ПРИЗНАК ЗАПУСКА ЖИВЁТ РОВНО ОДИН ЭКЗЕМПЛЯР Pinia. Страница Аудио монтируется столько раз,
//      сколько раз владелец на неё зашёл (вкладки хоста без `<keep-alive>`), поэтому действие
//      зовут на КАЖДОМ монтировании — и ровно один из этих вызовов обязан дойти до сервера.
//      «Перезапуск программы» в этом замке изображается свежей Pinia: у новой программы новый
//      экземпляр приложения, новые сторы и, значит, новый признак запуска.
//   2) SF20 НЕ ОБОЙДЁН. После открытия другого файла и перезапуска открывается СНОВА noname —
//      вторая половина verify шага. В замке это видно буквально: «недавние» переживают перезапуск
//      (они в localStorage), а ВЫБОР — нет, и стартовая автоматика открывает не последний файл, а
//      тот единственный путь, который назвал сервер.
//   3) ОТКРЫТИЕ ИДЁТ ШТАТНОЙ ТОЧКОЙ. Стор не зовёт `audio.selectExternalPath` сам — он отдаёт путь
//      коллбэком (правило F-0041). Замок проверяет, ЧТО именно уходит в коллбэк и когда его НЕ
//      зовут вовсе.
//   4) ОТКАЗ РУЧКИ НЕ БРОСАЕТСЯ. Память «Новая ручка ломает mounted»: 404 «API route not found» у
//      сервера прошлой сборки обязан стать исходом, а не оборвать `setup` страницы.
//
// Сторы берутся НАСТОЯЩИЕ (память «GnauralCore/ui boots in bun test»), сеть подменяется ГЛОБАЛЬНЫМ
// fetch — так через замок работают настоящие resilient-request и requestJson. Входящие запросы
// фильтруются ПО URL: в одном прогоне `bun test` модули общие, и стор умолчаний NP3.1 шлёт сюда же
// свой PUT (память «Стаб fetch собирает чужой трафик»).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

const RECENT_FILES_KEY = 'mindwave-audio-recent-files'
const CREATE_DEFAULT_URL = '/api/projects/create-default'
/** Путь, который сервер отдаёт по NP-D1: `<userDataRoot>/documents/noname.gnaural`. */
const NONAME_PATH = 'C:/Users/1/AppData/Local/KKSoundCore/documents/noname.gnaural'
/** «Другой файл» — тот, который владелец открыл в ПРОШЛОМ запуске программы. */
const OTHER_FILE = 'C:/docs/forest.gnaural'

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
  readonly method: string
  readonly body: unknown
}

let calls: RecordedCall[] = []
/** Ответ ручки create-default. Меняется по тесту: «создали» / «уже лежал» / отказ. */
let created = true
/** Когда не null — ответ create-default ждёт этого обещания (гонка с выбором владельца). */
let gate: Promise<void> | null = null
let releaseGate: (() => void) | null = null

/** Только наши запросы попадают в `calls`; чужие (PUT умолчаний NP3.1) отвечаются пустотой. */
const createDefaultCalls = (): RecordedCall[] => calls.filter((aCall) => aCall.url === CREATE_DEFAULT_URL)

const recordingFetch = (aRespond: (aBody: unknown) => Response) =>
  (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null
    calls.push({ url, method: aInit?.method ?? 'GET', body })
    if (url !== CREATE_DEFAULT_URL) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (gate !== null) await gate

    return aRespond(body)
  }) as unknown as typeof fetch

const okFetch = () =>
  recordingFetch(
    () =>
      new Response(
        JSON.stringify({
          path: NONAME_PATH,
          project: { id: 'noname-deadbeef', name: 'noname' },
          created,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  )

/** Сервер прошлой сборки: маршрута нет. ТЕКСТ здесь несущий — по статусу 404 «маршрута нет» от
 *  «проекта нет» не отличается (см. isApiRouteMissingError). */
const routeMissingFetch = () =>
  recordingFetch(
    () =>
      new Response(JSON.stringify({ error: 'API route not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
  )

/** Сервер не слушает вовсе: fetch бросает, resilient-request отповторит своё и бросит наружу. */
const deadFetch = () =>
  (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    calls.push({ url, method: aInit?.method ?? 'GET', body: null })
    if (url !== CREATE_DEFAULT_URL) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new TypeError('Unable to connect')
  }) as unknown as typeof fetch

globalThis.fetch = okFetch()

const { useAudioStore } = await import('./audio')
const { DEFAULT_NEW_PROJECT_DEFAULTS } = await import('./new-project-defaults')
const { useStartupProjectStore } = await import('./startup-project')

type AudioStore = ReturnType<typeof useAudioStore>
type StartupStore = ReturnType<typeof useStartupProjectStore>

interface OpenedCall {
  readonly path: string
  readonly kind: string
}

/** Свежая Pinia = НОВЫЙ ЗАПУСК ПРОГРАММЫ: новые сторы, новый признак запуска, пустой выбор (SF20). */
function freshRun(): { audio: AudioStore; startup: StartupStore; opened: OpenedCall[] } {
  setActivePinia(createPinia())

  return { audio: useAudioStore(), startup: useStartupProjectStore(), opened: [] }
}

/** Коллбэк вместо `useAudioFileSelection().selectExternalPath` — замок смотрит, что в него ушло. */
const openPathSpy = (aSink: OpenedCall[]) => (aPath: string, aFileKind: string): void => {
  aSink.push({ path: aPath, kind: aFileKind })
}

beforeEach(() => {
  globals.localStorage = storageStub
  storage.clear()
  calls = []
  created = true
  gate = null
  releaseGate = null
  globalThis.fetch = okFetch()
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

describe('NP3.2: запуск программы', () => {
  test('старт зовёт create-default умолчаниями NP3.1 и открывает путь штатной точкой', async () => {
    const { startup, opened } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: true })
    const ours = createDefaultCalls()
    expect(ours).toHaveLength(1)
    expect(ours[0]?.method).toBe('POST')
    // ЕДИНСТВЕННЫЙ источник умолчаний — стор NP3.1; своих чисел у старта нет.
    expect(ours[0]?.body).toEqual({ defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS } })
    // Вид файла не угадывается по расширению: документ проекта — всегда .gnaural (NP-D1).
    expect(opened).toEqual([{ path: NONAME_PATH, kind: 'gnaural' }])
    expect(startup.state).toBe('opened')
    expect(startup.defaultProjectPath).toBe(NONAME_PATH)
    expect(startup.failure).toBeNull()
  })

  // РЕШАЮЩИЙ ТЕСТ ШАГА. Второй вызов изображает ВОЗВРАТ НА ВКЛАДКУ: страница смонтировалась заново
  // и снова позвала действие. Ни запроса, ни открытия быть не должно — иначе владелец, ушедший на
  // «Настройки» и вернувшийся, получил бы noname поверх своей работы.
  test('возврат на вкладку в ТОМ ЖЕ запуске: ни запроса, ни открытия', async () => {
    const { startup, opened } = freshRun()

    const first = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    const second = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(first.kind).toBe('opened')
    expect(second).toEqual({ kind: 'skipped', reason: 'already-attempted' })
    expect(createDefaultCalls()).toHaveLength(1)
    expect(opened).toHaveLength(1)
    // Итог ПРОШЛОЙ попытки возвратом не стирается: по стору видно, чем кончился запуск.
    expect(startup.state).toBe('opened')
  })

  // Вторая половина verify шага, дословно: «после открытия другого файла и перезапуска — снова
  // noname». «Недавние» переживают перезапуск (они в localStorage) — а ВЫБОР не переживает (SF20),
  // и стартовая автоматика открывает не последний файл, а noname.
  test('перезапуск после открытия другого файла — снова noname (SF20 цел)', async () => {
    const first = freshRun()
    first.audio.selectExternalPath(OTHER_FILE, 'gnaural')
    expect(first.audio.selectedPath).toBe(OTHER_FILE)
    // Персист «недавних» идёт watch-ем, то есть в следующем такте, — иначе замок проверял бы
    // хранилище раньше, чем стор в него написал.
    await nextTick()
    expect(storage.get(RECENT_FILES_KEY) ?? '').toContain(OTHER_FILE)
    calls = []

    // ПЕРЕЗАПУСК ПРОГРАММЫ.
    const second = freshRun()

    // Предпосылка SF20, проверенная явно: выбор НЕ восстановлен, хотя «недавние» на месте.
    expect(second.audio.selectedPath).toBeNull()
    expect(second.audio.recentFiles).toContain(OTHER_FILE)

    const outcome = await second.startup.openDefaultProjectAtStartup({ openPath: openPathSpy(second.opened) })

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: true })
    expect(second.opened).toEqual([{ path: NONAME_PATH, kind: 'gnaural' }])
  })

  // «true — файла не было и он создан из заготовки; false — уже лежал, и его НЕ тронули»
  // (project-api.ts). Вчерашняя работа владельца в noname — не отказ: её открывают как есть.
  test('noname уже лежал на диске (created:false) — всё равно открывают', async () => {
    created = false
    const { startup, opened } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: false })
    expect(opened).toEqual([{ path: NONAME_PATH, kind: 'gnaural' }])
  })
})

describe('NP3.2: редактор занят — noname не навязывают', () => {
  test('файл уже выбран до старта — запроса нет вовсе', async () => {
    const { audio, startup, opened } = freshRun()
    audio.selectedPath = OTHER_FILE

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'skipped', reason: 'selection-taken' })
    expect(createDefaultCalls()).toHaveLength(0)
    expect(opened).toHaveLength(0)
  })

  // FSC-D6 назвал «запуск приложения при живой сессии» законным восстановлением. Состояние приходит
  // настоящим путём — снимком сервера через `handleStatus`, а не присвоением поля.
  test('окно поднялось поверх играющего движка — запроса нет вовсе', async () => {
    const { audio, startup, opened } = freshRun()
    audio.handleStatus({ type: 'audio_status', transportState: 'playing', renderState: 'idle' })
    expect(audio.canStop).toBe(true)

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'skipped', reason: 'playback-busy' })
    expect(createDefaultCalls()).toHaveLength(0)
    expect(opened).toHaveLength(0)
  })

  // ГОНКА, ради которой сверка делается ДВАЖДЫ: запрос уже улетел, и пока он летит, владелец
  // открывает свой файл диалогом. Ответ приходит — и применять его уже нельзя.
  test('владелец открыл свой файл, ПОКА летел запрос — ответ не применяют', async () => {
    gate = new Promise<void>((aResolve) => {
      releaseGate = aResolve
    })
    const { audio, startup, opened } = freshRun()

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    // Дать запросу уйти, затем изобразить выбор владельца и отпустить ответ сервера.
    await Promise.resolve()
    audio.selectedPath = OTHER_FILE
    releaseGate?.()
    const outcome = await pending

    expect(createDefaultCalls()).toHaveLength(1)
    expect(outcome).toEqual({ kind: 'skipped', reason: 'selection-taken' })
    expect(opened).toHaveLength(0)
    expect(audio.selectedPath).toBe(OTHER_FILE)
  })
})

describe('NP3.2: отказ ручки не рвёт инициализацию', () => {
  test('404 «API route not found» — исход failed/route-missing, без броска', async () => {
    globalThis.fetch = routeMissingFetch()
    const { startup, opened } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome.kind).toBe('failed')
    expect(outcome.kind === 'failed' ? outcome.failure : null).toEqual({
      kind: 'route-missing',
      message: 'API route not found',
    })
    expect(startup.state).toBe('failed')
    expect(startup.failure?.kind).toBe('route-missing')
    expect(opened).toHaveLength(0)
  })

  test('сервер не отвечает вовсе — исход failed/network, без броска', async () => {
    globalThis.fetch = deadFetch()
    const { startup, opened } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome.kind).toBe('failed')
    expect(outcome.kind === 'failed' ? outcome.failure.kind : null).toBe('network')
    expect(startup.state).toBe('failed')
    expect(opened).toHaveLength(0)
  })

  // Попытка была и провалилась — второй заход на вкладку не повторяет её молча. Повтор — дело
  // владельца (открыть файл руками), а не автоматики, которая в этом запуске уже сказала своё.
  test('после отказа возврат на вкладку не зовёт ручку заново', async () => {
    globalThis.fetch = routeMissingFetch()
    const { startup, opened } = freshRun()

    await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    const second = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(second).toEqual({ kind: 'skipped', reason: 'already-attempted' })
    expect(createDefaultCalls()).toHaveLength(1)
    expect(startup.state).toBe('failed')
  })
})
