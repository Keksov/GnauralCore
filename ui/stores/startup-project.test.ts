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
import { configureViewKeys } from '../view-keys'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick } from 'vue'

const RECENT_FILES_KEY = 'mindwave-audio-recent-files'
const CREATE_DEFAULT_URL = '/api/projects/create-default'
const OPEN_URL = '/api/projects/open'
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
// GCY4.3 (GCY-D22): имена ключей вида — хоста; здесь хост MindWave, чьи ключи побайтно прежние (литерал
// RECENT_FILES_KEY выше). Прежняя настройка возвращается в afterAll: bun делит модули между файлами.
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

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

/**
 * `POST /api/projects/open` отвечается ПРАВДОПОДОБНЫМ проектом, а не пустым объектом.
 *
 * Пустышка не безобидна: `use-project` кладёт ответ в свой кэш текущего проекта и потом читает у
 * него `source.path`. Проекта без `source` не бывает ни на сервере, ни в протоколе, и стоял такой
 * ответ здесь только потому, что до NP5.4 его никто не разворачивал. Подставной сервер, который
 * врёт про форму, рано или поздно ловит не ту беду (память «Call the real function in probes»).
 */
const projectInfoFor = (aPath: string): unknown => ({
  id: `${aPath.split(/[\\/]/).pop()?.replace(/\.gnaural$/i, '').toLowerCase() ?? 'x'}-deadbeef`,
  dir: 'C:\\projects\\stub',
  source: { path: aPath, size: 1, mtimeMs: 1, hash: 'h' },
  sourceStatus: 'ok',
  createdAt: '2026-09-18T00:00:00.000Z',
  updatedAt: '2026-09-18T00:00:00.000Z',
  sections: [],
  undoJournalBytes: null,
  projectBytes: 0,
})

const foreignResponse = (aUrl: string, aBody: unknown): Response =>
  new Response(
    JSON.stringify(aUrl === OPEN_URL ? projectInfoFor((aBody as { path?: string })?.path ?? '') : {}),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

const recordingFetch = (aRespond: (aBody: unknown) => Response) =>
  (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null
    calls.push({ url, method: aInit?.method ?? 'GET', body })
    if (url !== CREATE_DEFAULT_URL) {
      return foreignResponse(url, body)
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
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null
    calls.push({ url, method: aInit?.method ?? 'GET', body: null })
    if (url !== CREATE_DEFAULT_URL) {
      return foreignResponse(url, body)
    }
    throw new TypeError('Unable to connect')
  }) as unknown as typeof fetch

globalThis.fetch = okFetch()

const { useAudioStore } = await import('./audio')
const { DEFAULT_NEW_PROJECT_DEFAULTS } = await import('./new-project-defaults')
const { useStartupProjectStore } = await import('./startup-project')
// NP5.4: НАСТОЯЩИЙ синглтон общих графиков — его состояние и есть наблюдаемое «заготовка поставлена».
const { useOverallGraphs } = await import('../composables/use-overall-graphs')
const overallGraphs = useOverallGraphs()
// NP5.6: вторая половина того же вида — метка раскладки ДОРОЖЕК. Наблюдаема она тем же, чем её
// читает слой дорожек: снятием. Раскладку берём из НАСТОЯЩЕГО значения NP-D9, а не из похожего
// литерала (память «Call the real function in probes»).
const { takeGtrackLanesTemplate } = await import('../composables/gtrack-lanes-template')
const { NEW_VOICE_LANE } = await import('../composables/voice-actions')
// QF9 (F-0075): НАСТОЯЩИЙ свидетель отказов IW2.4 — тот, что показывает тост.
const { onRequestFailure } = await import('../resilient-request')

/** Развернуть оба общих блока — состояние, ОТЛИЧНОЕ от заготовки NP-D9 (волна свёрнута). Без явного
 *  сброса проверка «волна свёрнута» могла бы пройти сама собой: синглтон один на весь прогон. */
function unfoldOverallGraphs(): void {
  overallGraphs.waveFolded.value = false
  overallGraphs.spectrumFolded.value = false
}

type AudioStore = ReturnType<typeof useAudioStore>
type StartupStore = ReturnType<typeof useStartupProjectStore>

interface OpenedCall {
  readonly path: string
  readonly kind: string
}

/** Снимок сервера настоящим путём (`handleStatus`), как его кладёт обработчик ws. */
const IDLE_SNAPSHOT = { type: 'audio_status', transportState: 'idle', renderState: 'idle' } as const
const PLAYING_SNAPSHOT = {
  type: 'audio_status',
  transportState: 'playing',
  renderState: 'idle',
  filePath: OTHER_FILE,
  fileKind: 'gnaural',
} as const

/**
 * Свежая Pinia = НОВЫЙ ЗАПУСК ПРОГРАММЫ: новые сторы, новый признак запуска, пустой выбор (SF20).
 * SLS-D2: по умолчанию сервер уже подключён и прислал снимок «простой» — обычный старт. `connected:
 * false` — окно поднялось, а снимка текущего подключения ещё нет (F-0091).
 */
function freshRun(aOptions: { readonly connected?: boolean } = {}): {
  audio: AudioStore
  startup: StartupStore
  opened: OpenedCall[]
} {
  setActivePinia(createPinia())
  const audio = useAudioStore()
  if (aOptions.connected !== false) audio.handleStatus(IDLE_SNAPSHOT)

  return { audio, startup: useStartupProjectStore(), opened: [] }
}

/** Дать отработать микрозадачам и pre-наблюдателям Vue (ожидание стора — `watch`). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await nextTick()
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
  // NP5.6: метка дорожек — переменная МОДУЛЯ на весь прогон `bun test`. Не снятая, она и проверку
  // «метки нет» прошла бы сама собой, и уехала бы в соседний файл набора.
  takeGtrackLanesTemplate(null)
})

afterAll(() => {
  globalThis.fetch = originalFetch
  takeGtrackLanesTemplate(null) // прибирать за собой обязан тот, кто наследил
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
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

// QF9 (F-0075) — СБОЙ СТАРТА: ОДНО СООБЩЕНИЕ, И НЕ ПРО ПРАВКУ. Замерено пробой QF9: на обрыве
// create-default владелец получал тост IW2.4 «правка не записана… повторите правку» И сообщение
// старта. Здесь — живой путь стора: настоящие requestJson и обёртка, настоящий свидетель. Текст
// сообщения старта заперт в composables/startup-failure-notice.test.ts; сюда — то, чего чистая
// функция не знает: что свидетель молчит и что исход несёт, ГДЕ оборвался старт.
describe('QF9 (F-0075): сбой старта не будит тост «правка не записана»', () => {
  test('сервер не слушает: свидетель IW2.4 молчит, исход — failed на запросе', async () => {
    globalThis.fetch = deadFetch()
    const { startup, opened } = freshRun()
    const heard: string[] = []
    const off = onRequestFailure((aFailure) => {
      if (aFailure.label === CREATE_DEFAULT_URL) heard.push(`${aFailure.reason}:${aFailure.carries}`)
    })

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) }).finally(off)

    expect(outcome.kind === 'failed' ? [outcome.failure.kind, outcome.stage] : null).toEqual(['network', 'request'])
    // Ручку действительно звали: молчание свидетеля — не от того, что до сети не дошло. QF12 (F-0080):
    // ровно ОДИН раз — create-default неидемпотентен по ответу (повтор после удавшейся первой попытки
    // ответил бы `created: false`, и вид заготовки не встал бы), обёртка его не повторяет.
    expect(createDefaultCalls()).toHaveLength(1)
    expect(heard).toEqual([])
  })

  test('путь получен, но открыть его не вышло — исход failed на открытии, а не «сбой сервера»', async () => {
    created = false // заготовка не нужна: предмет — открытие, а не вид
    const { startup } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({
      openPath: () => {
        throw new Error('QF9: поломка открытия')
      },
    })

    expect(outcome.kind === 'failed' ? outcome.stage : null).toBe('open')
    expect(startup.state).toBe('failed')
  })
})

// NP5.4 (NP-D9) — КТО СТАВИТ РАСКЛАДКУ ЗАГОТОВКИ. Ответ выведен из кода, а не назначен: раскладка
// общих блоков принадлежит проекту, поставить её может только тот, кто ЗНАЕТ, что документ родился
// из заготовки, а знает это ровно тот, кто дёргал ручку. У старта признак один и он уже есть —
// `created`. Сервер сюда не годится по устройству: он о раскладке интерфейса не знает и не должен,
// а секции пишет клиент.
describe('NP5.4: раскладка общих блоков у заготовки (NP-D9)', () => {
  test('created:true — волна свёрнута, спектр открыт', async () => {
    unfoldOverallGraphs()
    created = true
    const { startup, opened } = freshRun()

    await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(overallGraphs.waveFolded.value).toBe(true)
    expect(overallGraphs.spectrumFolded.value).toBe(false)
  })

  test('created:false — вчерашнюю работу владельца в noname не трогают', async () => {
    // «Файл уже лежал, и его НЕ тронули»: раскладка заготовки этому документу не принадлежит, и
    // подменять ею то, что владелец наладил вчера, — та же беда, только внутри одного файла.
    unfoldOverallGraphs()
    created = false
    const { startup, opened } = freshRun()

    await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(overallGraphs.waveFolded.value).toBe(false)
  })

  test('старт пропущен (владелец успел открыть свой файл) — на экране ничего не меняется', async () => {
    // Вторая сверка сказала «не открываем». Менять при этом раскладку значило бы свернуть волну в
    // ЧУЖОМ документе, который сейчас на экране.
    unfoldOverallGraphs()
    created = true
    const { audio, startup, opened } = freshRun()
    audio.selectExternalPath(OTHER_FILE, 'gnaural')

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'skipped', reason: 'selection-taken' })
    expect(overallGraphs.waveFolded.value).toBe(false)
  })
})

// NP5.6 (NP-D9) — ВТОРАЯ ПОЛОВИНА ТОГО ЖЕ ВИДА: ДОРОЖКА ГОЛОСА ЗАГОТОВКИ.
//
// Ставится она ЗДЕСЬ и по той же причине, по которой здесь ставится свёрнутость общих блоков:
// «документ родился из заготовки» — это СОБЫТИЕ, известное ровно тому, кто дёргал ручку. Разница
// одна: раскладку дорожек нельзя наложить сразу (голосов нового документа ещё нет на экране), и
// потому она уезжает МЕТКОЙ, которую снимет перестройка модели.
//
// Стеречь это надо отдельно от замка композабла (`composables/np56-noname-lanes.test.ts`): тот
// зовёт точку входа сам, и пропавший отсюда вызов оставил бы его зелёным — а владелец получил бы
// новый проект с умолчанием.
describe('NP5.6: раскладка дорожек у заготовки (NP-D9)', () => {
  test('created:true — метка поставлена на путь заготовки и несёт ЗНАЧЕНИЕ NP-D9', async () => {
    created = true
    const { startup, opened } = freshRun()

    const outcome = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: true })
    // Тот же объект, а не похожий: правило NP-D9 существует одним экземпляром (voice-actions.ts).
    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBe(NEW_VOICE_LANE)
  })

  test('created:false — вчерашнюю работу владельца в noname не перекраивают', async () => {
    created = false
    const { startup, opened } = freshRun()

    await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBeNull()
  })

  test('старт пропущен — метки нет: на экране чужой документ владельца', async () => {
    created = true
    const { audio, startup, opened } = freshRun()
    audio.selectExternalPath(OTHER_FILE, 'gnaural')

    await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })

    expect(takeGtrackLanesTemplate(NONAME_PATH)).toBeNull()
  })
})

// SLS-D2/SLS-D3 (startup-live-session, F-0091) — РЕШЕНИЕ ТОЛЬКО ПО ИЗВЕСТНОМУ СОСТОЯНИЮ ДВИЖКА.
//
// Находка: F5 при медленном подключении — страница смонтирована, снимка `audio_status` ещё нет,
// `canStop` ложен из незнания, и стартовый noname открывался поверх играющей сессии: `selectExternalPath`
// → `noteUserSelection`, пришедший следом снимок «играет» → долг остановки → окно само шлёт `audio_stop`.
// Здесь — живой путь стора: снимки идут настоящим `handleStatus`, обрыв — настоящим `noteConnectionLost`
// (его зовёт транспорт, ws-routes.ts), долг остановки читается из стора аудио. Живой замок — T-73.
describe('SLS-D2 (F-0091): старт ждёт снимка движка текущего подключения', () => {
  // РЕШАЮЩИЙ ТЕСТ ШАГА — ровно сценарий находки.
  test('снимка нет, затем «играет» — ни запроса, ни открытия, ни долга остановки', async () => {
    const { audio, startup, opened } = freshRun({ connected: false })

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    await flush()
    // ПРЕДПОСЫЛКА: старт действительно ждёт — до снимка решения нет, и запрос не ушёл.
    expect(startup.state).toBe('waiting')
    expect(createDefaultCalls()).toHaveLength(0)

    audio.handleStatus(PLAYING_SNAPSHOT)
    const outcome = await pending

    expect(outcome).toEqual({ kind: 'skipped', reason: 'playback-busy' })
    expect(createDefaultCalls()).toHaveLength(0)
    expect(opened).toHaveLength(0)
    expect(audio.selectedPath).toBeNull()
    // Звук владельца не тронут: долга остановки нет — окну нечего слать.
    expect(audio.remoteStopDebt).toBeNull()
    expect(startup.state).toBe('skipped')
  })

  test('снимка нет, затем «простой» — noname открывают, как на обычном старте', async () => {
    const { audio, startup, opened } = freshRun({ connected: false })

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    await flush()
    audio.handleStatus(IDLE_SNAPSHOT)
    const outcome = await pending

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: true })
    expect(opened).toEqual([{ path: NONAME_PATH, kind: 'gnaural' }])
  })

  // SLS-D3: ожидание без таймаута, но выбор владельца в это время работает и делает noname ненужным.
  test('пока ждём снимка, владелец открыл свой файл — noname не нужен, запроса нет', async () => {
    const { audio, startup, opened } = freshRun({ connected: false })

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    await flush()
    audio.selectExternalPath(OTHER_FILE, 'gnaural')
    const outcome = await pending

    expect(outcome).toEqual({ kind: 'skipped', reason: 'selection-taken' })
    expect(createDefaultCalls()).toHaveLength(0)
    expect(opened).toHaveLength(0)
    expect(audio.selectedPath).toBe(OTHER_FILE)
  })

  test('возврат на вкладку, пока первый старт ждёт снимка, — уже не старт', async () => {
    const { audio, startup, opened } = freshRun({ connected: false })

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    const second = await startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    audio.handleStatus(IDLE_SNAPSHOT)
    const first = await pending

    expect(second).toEqual({ kind: 'skipped', reason: 'already-attempted' })
    expect(first.kind).toBe('opened')
    expect(createDefaultCalls()).toHaveLength(1)
  })

  // Действие зовут из `setup` страницы: `watch`, созданный в её области, умер бы с уходом на другую
  // вкладку, и старт повис бы навсегда. Область страницы здесь изображена `effectScope`, который
  // останавливают, пока старт ждёт.
  test('страницу размонтировали во время ожидания — старт всё равно доходит до решения', async () => {
    const { audio, startup, opened } = freshRun({ connected: false })

    const pageScope = effectScope()
    const pending = pageScope.run(() => startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) }))
    await flush()
    pageScope.stop()
    audio.handleStatus(IDLE_SNAPSHOT)
    // Повисший старт не разрешится НИКОГДА — гонка с таймером превращает зависание в явный провал.
    let hangTimer: ReturnType<typeof setTimeout> | undefined
    const hung = new Promise<'hung'>((aResolve) => {
      hangTimer = setTimeout(() => aResolve('hung'), 1000)
    })
    const outcome = await Promise.race([pending, hung]).finally(() => clearTimeout(hangTimer))

    expect(outcome).toEqual({ kind: 'opened', path: NONAME_PATH, created: true })
  })

  // Риск плана «порядок снимок → решение»: знание относится к ТЕКУЩЕМУ подключению. Связь оборвалась,
  // пока летел запрос, — снимок прошлого подключения («простой») больше не знание, и вторая сверка
  // ждёт нового.
  test('обрыв связи, пока летел запрос: вторая сверка ждёт снимка нового подключения', async () => {
    gate = new Promise<void>((aResolve) => {
      releaseGate = aResolve
    })
    const { audio, startup, opened } = freshRun()

    const pending = startup.openDefaultProjectAtStartup({ openPath: openPathSpy(opened) })
    await flush()
    expect(createDefaultCalls()).toHaveLength(1)
    audio.noteConnectionLost()
    releaseGate?.()
    await flush()
    // ПРЕДПОСЫЛКА: ответ пришёл, но применять его не по чему.
    expect(opened).toHaveLength(0)

    // Пока окно было без связи, движок запустили (другое окно).
    audio.handleStatus(PLAYING_SNAPSHOT)
    const outcome = await pending

    expect(outcome).toEqual({ kind: 'skipped', reason: 'playback-busy' })
    expect(opened).toHaveLength(0)
    expect(audio.remoteStopDebt).toBeNull()
  })
})
