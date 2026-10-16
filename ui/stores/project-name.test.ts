// ЗАМОК NP3.4 — ЖИВАЯ ПОЛОВИНА «СОХРАНИТЬ КАК…» / «ПЕРЕИМЕНОВАТЬ…».
//
// ЧТО ЗДЕСЬ ПРЕДМЕТ, А ЧТО ЖИВЁТ В СОСЕДНЕМ ЗАМКЕ. Чистые правила (форма имени, ветка noname,
// разбор отказа, арифметика путей) заперты в `composables/project-name-rules.test.ts` без единой
// зависимости. Здесь проверяется то, чего чистая функция не знает:
//
//   1. КАКАЯ РУЧКА И С КАКИМ ТЕЛОМ уходит на сервер — `copy {id, targetPath}` против
//      `rename {id, newName}`, и что каталог копии берётся из `documents/` (NP-D1), а имя
//      уезжает С РАСШИРЕНИЕМ (сервер его требует и не дописывает).
//   2. КЛИЕНТСКАЯ ПОЛОВИНА ПЕРЕИМЕНОВАНИЯ ЦЕЛИКОМ (NP-D5): per-path ключи localStorage переехали,
//      «недавние» переехали, новый путь открыт ШТАТНОЙ точкой — и всё это ТОЛЬКО у переименования:
//      копия исходный документ не трогает.
//   3. ПОРЯДОК ШАГОВ. Флаш записей ДО ручки (иначе копия уедет без последней правки), а сброс
//      noname — ПОСЛЕ открытия копии (иначе подмена файла прилетела бы в открытый редактор).
//   4. ОТКАЗ НЕ ЛОМАЕТ РАЗГОВОР: 409 «имя занято» оставляет форму открытой, и повтор с другим
//      именем проходит; старый сервер (404 «API route not found») называется своим видом.
//   5. ТОЧКА ВХОДА ДЛЯ NP3.3: `requestSaveAs()` возвращает ОБЕЩАНИЕ исхода — чужой диалог
//      «Проект→Новый» узнаёт, чем кончилось, не заглядывая внутрь формы.
//
// УСТРОЙСТВО. Сторы берутся НАСТОЯЩИЕ (память «GnauralCore/ui boots in bun test»), сеть
// подменяется ГЛОБАЛЬНЫМ fetch — так через замок работают настоящие resilient-request, requestJson
// и разбор отказа. Входящие запросы фильтруются ПО URL: в одном прогоне `bun test` модули общие, и
// соседние сторы шлют сюда же свои запросы (память «Стаб fetch собирает чужой трафик»).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { configureViewKeys } from '../view-keys'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'

const OPEN_URL = '/api/projects/open'
const SECTION_URL = '/api/projects/section'
const COPY_URL = '/api/projects/copy'
const RENAME_URL = '/api/projects/rename'
const RESET_URL = '/api/projects/reset-default'

/** `<userDataRoot>/documents/noname.gnaural` — то, что отдаёт `create-default` (NP-D1). */
const NONAME_PATH = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname.gnaural'
const DOCUMENTS_DIR = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\'
/** Файл владельца НЕ в каталоге документов: на нём видно, что каталог копии берётся из NP-D1. */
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
// GCY4.3 (GCY-D22): имена ключей вида — хоста; здесь хост MindWave, чьи ключи побайтно прежние.
// Прежняя настройка возвращается в afterAll: bun делит модули между файлами.
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

const originalFetch = globalThis.fetch

interface RecordedCall {
  readonly url: string
  readonly body: unknown
}

let calls: RecordedCall[] = []

interface SectionPut {
  readonly id: string
  readonly name: string
  readonly value: unknown
}
/** NP7.15: все записи секций, какие доехали до сети, — читать ТОЛЬКО через `sectionsOf(id)`. */
let sectionPuts: SectionPut[] = []
/** Ответ, которым отвечает КАЖДАЯ из трёх ручек шага. Меняется по тесту. */
let responses: Record<string, () => Response> = {}
/** Порядок всех наблюдаемых событий — ручки, флаш, открытие: по нему проверяются шаги. */
let trace: string[] = []
/** QF8: сколько следующих записей секций своего проекта отвергнуть «занят» (EPERM rename). */
let sectionBusyRefusals = 0
/** QF13 (F-0084): отказ записи секций проекта `id`, который сам не пройдёт (403 «только для чтения»,
 *  500) — пока не null. Записи прочих id (копии, переименованного) проходят. */
let sectionStuckRefusal: { readonly id: string; readonly status: number; readonly error: string } | null = null
/** Id проектов, которые отдают ручки copy/rename по умолчанию (beforeEach). */
const COPY_ID = 'вечер-1'
const RENAMED_ID = 'вечер-2'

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
  if (url === COPY_URL || url === RENAME_URL || url === RESET_URL) {
    calls.push({ url, body })
    trace.push(url)
    return (responses[url] ?? (() => json({}, 500)))()
  }
  // NP7.15: записи секций — СОБИРАЮТСЯ, но проверяются только по id проекта (память «Стаб fetch
  // собирает чужой трафик»: очередь секций общая на весь прогон `bun test`).
  if (url === SECTION_URL && body !== null) {
    sectionPuts.push(body as SectionPut)
    const id = (body as SectionPut).id
    if (sectionBusyRefusals > 0 && id === idForPath(OWNER_PATH)) {
      sectionBusyRefusals -= 1
      return json({ error: "EPERM: operation not permitted, rename '…\.project.scp.json.tmp-1' -> '…\project.scp.json'" }, 500)
    }
    if (sectionStuckRefusal !== null && id === sectionStuckRefusal.id) {
      return json({ error: sectionStuckRefusal.error }, sectionStuckRefusal.status)
    }
    // QF13: запись в копию (или в переименованный) — в общий порядок шагов: она обязана лечь ДО открытия.
    if (id === COPY_ID || id === RENAMED_ID) trace.push(`section:${id}`)
    return json({})
  }

  // Чужой трафик соседних сторов — пустой ответ, и в `calls` он не попадает.
  return json({})
}) as unknown as typeof fetch

globalThis.fetch = stubFetch

const { useAudioStore } = await import('./audio')
const { useStartupProjectStore } = await import('./startup-project')
const { projectNameViewCarriedText, useProjectNameStore } = await import('./project-name')
const {
  openProjectForFile, closeCurrentProject, flushPendingProjectWritesAwaited, pendingSectionRetryCount, unwrittenProjectSectionsFailure,
  writeProjectSectionNowFor,
} = await import('../composables/use-project')
// NP7.15 (NP-D44): вид заготовки noname — НАСТОЯЩИЕ значения и настоящие синглтоны, а не литералы.
const { OVERALL_GRAPHS_TEMPLATE } = await import('../composables/overall-graphs-state')
const { useOverallGraphs } = await import('../composables/use-overall-graphs')
const { isGtrackLanesTemplatePending } = await import('../composables/gtrack-lanes-template')
const { perPathStorageKeys } = await import('../composables/per-path-storage')
const PER_PATH_STORAGE_KEYS = perPathStorageKeys()
const { UnwrittenEditsError } = await import('../composables/write-retry')
const { DEFAULT_NEW_PROJECT_DEFAULTS } = await import('./new-project-defaults')
// QF2 (QF-D7): секция дорожек несёт пометку позиции журнала — разбор тем же чтением, что у продакшена.
const { readLanesSection } = await import('../composables/lifecycle-section-stamp')

type ProjectNameStore = ReturnType<typeof useProjectNameStore>
type AudioStore = ReturnType<typeof useAudioStore>

interface OpenedCall {
  readonly path: string
  readonly kind: string
}

interface Harness {
  readonly store: ProjectNameStore
  readonly audio: AudioStore
  readonly opened: OpenedCall[]
  readonly ports: {
    readonly openPath: (aPath: string, aKind: string) => void
    readonly flushBeforeWrite: () => Promise<void>
  }
}

/** Свежий запуск программы: новая Pinia, новые сторы, чистые следы. */
function freshRun(): Harness {
  setActivePinia(createPinia())
  const opened: OpenedCall[] = []

  return {
    store: useProjectNameStore(),
    audio: useAudioStore(),
    opened,
    ports: {
      openPath: (aPath: string, aKind: string): void => {
        trace.push('openPath')
        opened.push({ path: aPath, kind: aKind })
      },
      flushBeforeWrite: async (): Promise<void> => {
        trace.push('flush')
      },
    },
  }
}

/** Сделать `aPath` ТЕКУЩИМ проектом — тем же способом, каким это делает стор аудио на выборе. */
async function openCurrent(aPath: string): Promise<void> {
  await openProjectForFile(aPath)
}

/** Сервер сказал, где лежит noname (стор старта NP3.2). Без этого «это noname» не определить. */
function tellNonamePath(aPath: string | null): void {
  useStartupProjectStore().defaultProjectPath = aPath
}

beforeEach(() => {
  globals.localStorage = storageStub
  storage.clear()
  calls = []
  sectionPuts = []
  sectionBusyRefusals = 0
  sectionStuckRefusal = null
  trace = []
  closeCurrentProject()
  responses = {
    [COPY_URL]: () => json({ path: `${DOCUMENTS_DIR}Вечер.gnaural`, project: projectInfo(COPY_ID, `${DOCUMENTS_DIR}Вечер.gnaural`) }),
    [RENAME_URL]: () => json({ path: 'D:\\music\\Вечер.gnaural', project: projectInfo(RENAMED_ID, 'D:\\music\\Вечер.gnaural') }),
    [RESET_URL]: () => json({ path: NONAME_PATH, project: projectInfo('noname-1', NONAME_PATH) }),
  }
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('NP3.4: «Сохранить как…» обычного проекта — копия (NP-D4)', () => {
  test('уходит copy с абсолютным путём в documents/ и именем С РАСШИРЕНИЕМ', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestSaveAs()
    expect(h.store.request?.mode).toBe('save-as')
    // Поле открывается ИМЕНЕМ ТЕКУЩЕГО ДОКУМЕНТА без расширения — владельцу есть что править.
    expect(h.store.request?.initialName).toBe('Лес')
    expect(h.store.request?.noname).toBe(false)
    expect(h.store.request?.plan).toEqual({ operation: 'copy', resetNoname: false })

    const now = await h.store.commit('Вечер', h.ports)
    const outcome = await promise

    expect(now.kind).toBe('done')
    expect(outcome).toEqual({
      kind: 'done',
      operation: 'copy',
      path: `${DOCUMENTS_DIR}Вечер.gnaural`,
      nonameReset: false,
      resetFailure: null,
    })
    // NP-D1: каталог копии — `documents/`, даже когда сам документ лежит на другом диске.
    expect(ourCalls(COPY_URL)).toEqual([
      { url: COPY_URL, body: { id: idForPath(OWNER_PATH), targetPath: `${DOCUMENTS_DIR}Вечер.gnaural` } },
    ])
    // Работа продолжается В КОПИИ, и открывается она ШТАТНОЙ точкой (F-0041).
    expect(h.opened).toEqual([{ path: `${DOCUMENTS_DIR}Вечер.gnaural`, kind: 'gnaural' }])
    // Обычный проект не noname: заготовку никто не трогает.
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(h.store.request).toBeNull()
  })

  test('копия НЕ трогает per-path ключи и «недавние» исходника', async () => {
    const h = freshRun()
    const key = PER_PATH_STORAGE_KEYS[0]!
    storage.set(key, JSON.stringify({ [OWNER_PATH]: ['раскладка владельца'] }))
    h.audio.recentFiles = [OWNER_PATH]
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    await h.store.commit('Вечер', h.ports)

    // Исходный документ продолжает жить, и его состояние обязано остаться на своём пути
    // (шапка composables/per-path-storage.ts говорит это прямым текстом про копии).
    expect(JSON.parse(storage.get(key) ?? 'null')).toEqual({ [OWNER_PATH]: ['раскладка владельца'] })
    expect(h.audio.recentFiles).toEqual([OWNER_PATH])
  })

  test('запись доводится до диска ДО ручки — иначе копия уедет без последней правки', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    await h.store.commit('Вечер', h.ports)

    expect(trace).toEqual(['flush', COPY_URL, 'openPath'])
  })

  // QF1 (F-0070, замечание критика 5): незаписанная правка (файл занят другой программой) — копия
  // читала бы ДИСК без неё, а редактор открыл бы копию. Отказ флаша поэтому НЕ глотается: ручки нет,
  // форма остаётся, причина — словами интерфейса. Прочие отказы флаша, как и прежде, не отказ операции.
  test('правка не записалась (файл занят) — копия НЕ делается, форма остаётся, причина названа', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    const ports = {
      ...h.ports,
      flushBeforeWrite: async (): Promise<void> => {
        trace.push('flush')
        throw new UnwrittenEditsError('busy', "EPERM: operation not permitted, rename '…'")
      },
    }

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', ports)

    expect(now).toEqual({
      kind: 'failed',
      notice: { titleKey: 'audio.projectNameCopyFailed', reasonKey: 'audio.projectNameReasonUnwrittenBusy', params: {} },
    })
    expect(trace).toEqual(['flush'])
    expect(ourCalls(COPY_URL)).toHaveLength(0)
    expect(h.opened).toEqual([])
    expect(h.store.request).not.toBeNull()
    expect(h.store.busy).toBe(false)
  })

  test('прочий отказ флаша (не «правка не записана») — по-прежнему не отказ операции', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    const ports = {
      ...h.ports,
      flushBeforeWrite: async (): Promise<void> => {
        trace.push('flush')
        throw new Error('journal flush hiccup')
      },
    }

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', ports)

    expect(now.kind).toBe('done')
    expect(trace).toEqual(['flush', COPY_URL, 'openPath'])
  })
})

// QF8 (замечание 7 критика): та же гарантия для СЕКЦИЙ проекта. Копия берёт секции исходника с диска —
// недописанная (файл проекта занят) в неё не попала бы, а её повтор лёг бы потом в исходник. Настоящий
// стор формы, настоящая очередь секций use-project; занятость — ответ сервера на запись секции.
describe('QF8: недописанные секции проекта — «Сохранить как» отказывает, как при недописанной правке', () => {
  test('секция вида не записана (файл проекта занят) — копия НЕ делается, форма остаётся, причина названа', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    sectionBusyRefusals = 1
    await writeProjectSectionNowFor(OWNER_PATH, 'voiceState', { 1: { muted: true } })
    expect(pendingSectionRetryCount()).toBeGreaterThan(0)

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now).toEqual({
      kind: 'failed',
      notice: { titleKey: 'audio.projectNameCopyFailed', reasonKey: 'audio.projectNameReasonUnsavedView', params: {} },
    })
    expect(ourCalls(COPY_URL)).toHaveLength(0)
    expect(h.store.request).not.toBeNull()
    // Серия дописывает сама (держатель ушёл) — и тогда операция проходит.
    await flushPendingProjectWritesAwaited(2000)
    const again = await h.store.commit('Вечер', h.ports)
    expect(again.kind).toBe('done')
    expect(ourCalls(COPY_URL)).toHaveLength(1)
  })
})

// QF13 (F-0084, решение координатора по QF-D9). Серия записи секций с причиной, которая сама не пройдёт
// (403 «только для чтения», 500), блокировала «Сохранить как»/«Переименовать» НАВСЕГДА с советом
// «дождитесь» — замер qf13/repro-client.test.ts: отказ дважды, копий 0. А «Сохранить как» в другое место
// и есть выход из проекта, файл которого только для чтения. Теперь при таком отказе операция идёт, а
// недописанное ложится туда, где продолжается работа, — до открытия; «занят» отказывает, как прежде
// (замок QF8 выше). Настоящий стор формы, настоящая серия секций use-project, отказ — ответ сервера.
describe('QF13 (F-0084): серия, которая сама не кончится, не блокирует «Сохранить как»/«Переименовать»', () => {
  const READ_ONLY = { status: 403, error: 'project.scp.json is read-only — clear the read-only attribute to save (EPERM)' }
  const COPY_PATH = `${DOCUMENTS_DIR}Вечер.gnaural`
  const VIEW = { 1: { muted: true } }
  const sectionsOf = (aId: string): { name: string; value: unknown }[] =>
    sectionPuts.filter((aPut) => aPut.id === aId).map((aPut) => ({ name: aPut.name, value: aPut.value }))

  function translator(aLocale: 'ru' | 'en'): UiTranslate {
    const i18n = createI18n({ locale: aLocale, fallbackLocale: 'en', legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
    const global = i18n.global as unknown as { t: UiTranslate }
    return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
  }

  test('403 «только для чтения»: копия делается, вид записан В КОПИЮ до её открытия, серия исходника погасла, сообщение правдиво', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    const ownerId = idForPath(OWNER_PATH)
    sectionStuckRefusal = { id: ownerId, ...READ_ONLY }
    await writeProjectSectionNowFor(OWNER_PATH, 'voiceState', VIEW)
    // Предпосылка: серия жива, и причина — не «занят» (иначе это замок QF8 выше).
    expect(unwrittenProjectSectionsFailure(ownerId)).toMatchObject({ kind: 'failed', cause: 'readonly' })

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now).toEqual({
      kind: 'done',
      operation: 'copy',
      path: COPY_PATH,
      nonameReset: false,
      resetFailure: null,
      viewCarried: { cause: 'readonly', copyCause: null },
    })
    // Недописанное — в КОПИИ, и легло ДО её открытия (читающие копию увидят его сразу).
    expect(sectionsOf(COPY_ID)).toEqual([{ name: 'voiceState', value: VIEW }])
    expect(trace).toEqual(['flush', COPY_URL, `section:${COPY_ID}`, 'openPath'])
    // Серия исходника погасла: повторять в него больше нечего, и плашка не висит.
    // (Счёт — по своим id: серии модуля общие на весь прогон `bun test`.)
    expect({ source: unwrittenProjectSectionsFailure(ownerId), copy: unwrittenProjectSectionsFailure(COPY_ID) })
      .toEqual({ source: null, copy: null })
    // Сообщение после операции: исходник остался без этих настроек — и почему (ru и en).
    const carried = now.kind === 'done' ? now.viewCarried : undefined
    expect(carried).toBeDefined()
    expect(projectNameViewCarriedText(carried!, translator('ru')))
      .toBe('Настройки вида, которые не удалось сохранить в исходном проекте (файл только для чтения или нет прав на запись), сохранены в копии — в исходном проекте их нет.')
    expect(projectNameViewCarriedText(carried!, translator('en'))).toContain('the source project does not have them')
    expect(projectNameViewCarriedText({ cause: 'readonly', copyCause: 'offline' }, translator('ru'))).toContain('и там пока не сохранены (сервер не отвечает)')
  })

  test('отказ не «занят» у «Переименовать»: переименование идёт, вид пишется сразу под новым id — без сообщения про исходник', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    const ownerId = idForPath(OWNER_PATH)
    // Сбой сервера, у которого нет признака занятости: повтор «failed» (1 с → 30 с), операцию не держит.
    sectionStuckRefusal = { id: ownerId, status: 500, error: 'Unexpected failure while writing the project' }
    await writeProjectSectionNowFor(OWNER_PATH, 'gtrackLanes', { lanes: ['x'] })
    expect(unwrittenProjectSectionsFailure(ownerId)).toMatchObject({ kind: 'failed', cause: 'server' })

    void h.store.requestRename()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now.kind).toBe('done')
    // Проект тот же — его вид при нём: сказать «исходник без них» было бы неправдой.
    expect(now.kind === 'done' && 'viewCarried' in now).toBe(false)
    expect(sectionsOf(RENAMED_ID)).toEqual([{ name: 'gtrackLanes', value: { lanes: ['x'] } }])
    expect(trace).toEqual(['flush', RENAME_URL, `section:${RENAMED_ID}`, 'openPath'])
    expect({ source: unwrittenProjectSectionsFailure(ownerId), renamed: unwrittenProjectSectionsFailure(RENAMED_ID) })
      .toEqual({ source: null, renamed: null })
  })

  test('noname, «Сохранить как» из формы «Новый» (hand-over): вид уезжает в копию до передачи разговора', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    sectionStuckRefusal = { id: idForPath(NONAME_PATH), ...READ_ONLY }
    await writeProjectSectionNowFor(NONAME_PATH, 'voiceState', VIEW)

    void h.store.requestSaveAs('hand-over')
    const now = await h.store.commit('Вечер', h.ports)

    // noname сейчас очистит вызывающий: «исходник без них» тут не новость — сообщения нет.
    expect(now).toEqual({ kind: 'copied', path: COPY_PATH })
    expect(sectionsOf(COPY_ID)).toEqual([{ name: 'voiceState', value: VIEW }])
    expect(trace).toEqual(['flush', COPY_URL, `section:${COPY_ID}`])
    expect({ source: unwrittenProjectSectionsFailure(idForPath(NONAME_PATH)), copy: unwrittenProjectSectionsFailure(COPY_ID) })
      .toEqual({ source: null, copy: null })
  })
})

describe('NP3.4: «Переименовать…» обычного проекта — серверная ручка + клиентская половина (NP-D5)', () => {
  test('уходит rename с именем файла, и клиентская половина делается ЦЕЛИКОМ', async () => {
    const h = freshRun()
    const key = PER_PATH_STORAGE_KEYS[0]!
    const otherKey = PER_PATH_STORAGE_KEYS[1]!
    storage.set(key, JSON.stringify({ [OWNER_PATH]: ['раскладка владельца'], 'D:\\чужой.gnaural': [] }))
    storage.set(otherKey, JSON.stringify({ [OWNER_PATH]: { window: 'hann' } }))
    h.audio.recentFiles = ['D:\\music\\другой.gnaural', OWNER_PATH]
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestRename()
    expect(h.store.request?.plan).toEqual({ operation: 'rename', resetNoname: false })

    await h.store.commit('Вечер', h.ports)
    const outcome = await promise

    expect(outcome.kind).toBe('done')
    // Расширение дописывает КЛИЕНТ: сервер его требует и не дописывает (project-api.ts).
    expect(ourCalls(RENAME_URL)).toEqual([
      { url: RENAME_URL, body: { id: idForPath(OWNER_PATH), newName: 'Вечер.gnaural' } },
    ])
    // (1) per-path ключи переехали — оба, и чужие записи в них целы.
    expect(JSON.parse(storage.get(key) ?? 'null'))
      .toEqual({ 'D:\\чужой.gnaural': [], 'D:\\music\\Вечер.gnaural': ['раскладка владельца'] })
    expect(JSON.parse(storage.get(otherKey) ?? 'null'))
      .toEqual({ 'D:\\music\\Вечер.gnaural': { window: 'hann' } })
    // (2) «недавние» поехали за документом, ЗАНЯВ ТУ ЖЕ позицию (переименование — не выбор).
    expect(h.audio.recentFiles).toEqual(['D:\\music\\другой.gnaural', 'D:\\music\\Вечер.gnaural'])
    // (3) новый путь открыт штатной точкой.
    expect(h.opened).toEqual([{ path: 'D:\\music\\Вечер.gnaural', kind: 'gnaural' }])
    expect(ourCalls(RESET_URL)).toHaveLength(0)
  })

  test('ключи переносятся ДО открытия — на открытии их читают синхронно', async () => {
    const h = freshRun()
    const key = PER_PATH_STORAGE_KEYS[0]!
    storage.set(key, JSON.stringify({ [OWNER_PATH]: ['раскладка владельца'] }))
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const seenAtOpen: unknown[] = []
    const ports = {
      ...h.ports,
      openPath: (aPath: string, aKind: string): void => {
        // Момент истины: `restoreOrDefault` в use-gtrack-lanes читает карту СИНХРОННО именно здесь.
        seenAtOpen.push(JSON.parse(storage.get(key) ?? 'null'))
        h.ports.openPath(aPath, aKind)
      },
    }

    void h.store.requestRename()
    await h.store.commit('Вечер', ports)

    expect(seenAtOpen).toEqual([{ 'D:\\music\\Вечер.gnaural': ['раскладка владельца'] }])
  })
})

describe('NP3.4: noname — оба пункта ведут в копию со сбросом (NP-D4 + NP-D5, п.13 владельца)', () => {
  test('«Переименовать» у noname — это copy + reset-default, а не rename', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestRename()
    expect(h.store.request?.noname).toBe(true)
    expect(h.store.request?.plan).toEqual({ operation: 'copy', resetNoname: true })

    await h.store.commit('Вечер', h.ports)
    const outcome = await promise

    expect(outcome).toEqual({
      kind: 'done',
      operation: 'copy',
      path: `${DOCUMENTS_DIR}Вечер.gnaural`,
      nonameReset: true,
      resetFailure: null,
    })
    expect(ourCalls(RENAME_URL)).toHaveLength(0)
    expect(ourCalls(COPY_URL)).toHaveLength(1)
    // Сброс идёт умолчаниями НАСТРОЕК (NP-D16): своих чисел у этого стора нет.
    expect(ourCalls(RESET_URL)).toEqual([{ url: RESET_URL, body: { defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS } } }])
  })

  test('«Сохранить как» у noname — та же копия со сбросом', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now.kind === 'done' && now.nonameReset).toBe(true)
    expect(ourCalls(COPY_URL)).toHaveLength(1)
    expect(ourCalls(RESET_URL)).toHaveLength(1)
  })

  // ПОРЯДОК, А НЕ ПРОСТО НАБОР: пока редактор смотрит на noname, подмена его файла заготовкой
  // прилетела бы в него правкой ИЗВНЕ, а папку журнала сброс в этот момент как раз сносит.
  test('сброс noname идёт ПОСЛЕ открытия копии', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    await h.store.commit('Вечер', h.ports)

    expect(trace).toEqual(['flush', COPY_URL, 'openPath', RESET_URL])
  })

  test('сброс не удался — копия всё равно СОСТОЯЛАСЬ, и об этом говорят отдельно', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[RESET_URL] = () => json({ error: 'noname.gnaural is held by another process (EBUSY)' }, 409)

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now).toEqual({
      kind: 'done',
      operation: 'copy',
      path: `${DOCUMENTS_DIR}Вечер.gnaural`,
      nonameReset: false,
      resetFailure: { kind: 'conflict', message: 'noname.gnaural is held by another process (EBUSY)' },
    })
    expect(h.opened).toHaveLength(1)
  })

  // NP7.4 (NP-D27): ПУНКТ МЕНЮ НЕ МЕНЯЕТСЯ — «работа продолжается в копии» (NP-D4). Это половина
  // решения, и стеречь её надо отдельно от второй: пункт меню зовёт без хода, и умолчание обязано
  // остаться прежним.
  test('пункт меню: ход после копии — «открыть копию», и она открывается', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestSaveAs()
    expect(h.store.request?.afterCopy).toBe('open-copy')
    await h.store.commit('Вечер', h.ports)

    expect((await promise).kind).toBe('done')
    expect(h.opened).toEqual([{ path: `${DOCUMENTS_DIR}Вечер.gnaural`, kind: 'gnaural' }])
  })

  test('сервер не сказал, где noname — текущий проект за него не принимается', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    // Стор старта отказал (старый сервер, сеть): пути noname клиент не знает.
    tellNonamePath(null)

    void h.store.requestRename()

    // Без знания пути «это noname» недоказуемо, и выдумывать его нельзя: переименование обычного
    // проекта — обратимая правка, а ошибочный сброс noname уничтожил бы журнал.
    expect(h.store.request?.noname).toBe(false)
    expect(h.store.request?.plan).toEqual({ operation: 'rename', resetNoname: false })
  })
})

// ── NP7.4 (NP-D27): ход после копии — параметр запроса, объявленный тем, кто форму попросил ─────────
//
// Решение владельца дословно: «Проект → Новый → „Сохранить как“: после копии открывается чистый
// noname». Форма «Новый» просит копию с ходом `'hand-over'`: стор делает КОПИЮ и отдаёт разговор, не
// открывая её и не сбрасывая noname (это делает стор «Нового» тем же ходом, что и «Очистить»).
describe('NP7.4 (NP-D27): «hand-over» — копия без открытия и без сброса', () => {
  test('noname: копия легла, исход «copied», ни открытия, ни сброса', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestSaveAs('hand-over')
    expect(h.store.request?.afterCopy).toBe('hand-over')
    // План тот же, что у пункта меню: копия, и noname ПОТОМ вернуть к заготовке. Меняется только то,
    // КТО это «потом» делает.
    expect(h.store.request?.plan).toEqual({ operation: 'copy', resetNoname: true })

    const now = await h.store.commit('Вечер', h.ports)

    expect(now).toEqual({ kind: 'copied', path: `${DOCUMENTS_DIR}Вечер.gnaural` })
    expect(await promise).toEqual(now)
    expect(trace).toEqual(['flush', COPY_URL])
    expect(h.opened).toEqual([])
    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(h.store.request).toBeNull()
    expect(h.store.busy).toBe(false)
  })

  // Передавать можно только копию noname: у обычного документа сбрасывать нечего, и «Сохранить как»
  // над ним — просто «Сохранить как». Иначе вызывающий сбросил бы noname, которого владелец не видит.
  test('обычный документ: ход вырождается в «открыть копию» — и копия открывается', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestSaveAs('hand-over')
    expect(h.store.request?.afterCopy).toBe('open-copy')
    await h.store.commit('Вечер', h.ports)

    expect((await promise).kind).toBe('done')
    expect(h.opened).toEqual([{ path: `${DOCUMENTS_DIR}Вечер.gnaural`, kind: 'gnaural' }])
    expect(ourCalls(RESET_URL)).toHaveLength(0)
  })

  test('«Переименовать» хода не передаёт: у noname это копия, и она открывается (NP-D5)', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestRename()
    expect(h.store.request?.afterCopy).toBe('open-copy')
    await h.store.commit('Вечер', h.ports)

    expect(trace).toEqual(['flush', COPY_URL, 'openPath', RESET_URL])
  })

  test('отказ копии при «hand-over» — форма остаётся, как у пункта меню', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = () => json({ error: 'Cannot copy a project onto itself: noname.gnaural' }, 409)

    void h.store.requestSaveAs('hand-over')
    const now = await h.store.commit('noname', h.ports)

    expect(now.kind).toBe('failed')
    expect(h.store.request?.afterCopy).toBe('hand-over')
    expect(h.opened).toEqual([])
    expect(ourCalls(RESET_URL)).toHaveLength(0)
  })
})

// ── NP7.15 (NP-D44): пункт меню из noname сбрасывает noname ЦЕЛИКОМ — и файл, и раскладку ──────────
//
// Выбор владельца «Сбрасывать и раскладку»: как «Очистить» (NP-D30). Сброс идёт, когда редактор уже
// в КОПИИ, поэтому вид заготовки уходит в ХРАНИЛИЩА noname — per-path запись дорожек и две секции, —
// а экран (копия), её хранилища и метки не трогаются. Живое «после переоткрытия/перезапуска noname
// раскладка = заготовка» — np56-noname-lanes.test.ts и scenario-np34 (фаза 2б).
describe('NP7.15 (NP-D44): «Сохранить как…»/«Переименовать…» у noname — вид заготовки в его хранилища', () => {
  const LANES_KEY = 'mindwave-gtrack-lanes'
  const COPY_PATH = `${DOCUMENTS_DIR}Вечер.gnaural`
  /** Вчерашняя раскладка noname: режим, которого у заготовки не бывает. */
  const STALE = [{ id: 9, voiceIds: [0], mode: 'volume', modes: ['volume'], hidden: false, soloMode: 'spectrum' }]
  const overall = useOverallGraphs()

  const lanesModes = (aPath: string): unknown => {
    const all = JSON.parse(storage.get(LANES_KEY) ?? '{}') as Record<string, { modes?: unknown }[]>
    return all[aPath]?.map((aLane) => aLane.modes) ?? null
  }
  /** Последняя запись секции `aName` проекта `aId` — только свой проект, чужой трафик мимо. */
  const lastSection = (aId: string, aName: string): unknown =>
    sectionPuts.filter((aPut) => aPut.id === aId && aPut.name === aName).at(-1)?.value ?? null

  /** noname открыт, у него вчерашняя раскладка, на экране — НЕ заготовка общих блоков. */
  async function nonameWithStaleView(): Promise<Harness> {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    // Экран общих блоков ставится ДО сбора записей: синглтон пишет правку в секцию того пути, к
    // которому его привязал КТО-ТО (в полном прогоне — соседний файл замков, и путь там может
    // совпасть с noname). Эта запись — оснастка, а не предмет; её место — в хвостах ниже.
    overall.waveFolded.value = false
    overall.spectrumFolded.value = true
    // Хвосты прошлых замков и своей оснастки (очередь секций общая) — до сбора, а не в него. Запись
    // встаёт в очередь не сразу, а после ответа «какой это проект» (`writeProjectSectionFor`), поэтому
    // сначала дать ей встать (такт таймера), потом довести.
    await new Promise((aResolve) => setTimeout(aResolve, 0))
    await flushPendingProjectWritesAwaited(500)
    sectionPuts = []
    storage.set(LANES_KEY, JSON.stringify({ [NONAME_PATH]: STALE }))
    return h
  }

  /** Экран общих блоков — синглтон на весь прогон: вернуть, как было до замка. */
  function restoreOverall(aWave: boolean, aSpectrum: boolean): void {
    overall.waveFolded.value = aWave
    overall.spectrumFolded.value = aSpectrum
  }

  for (const mode of ['save-as', 'rename'] as const) {
    test(`${mode}: хранилища noname — заготовка; копия, экран и метки не тронуты`, async () => {
      const wasWave = overall.waveFolded.value
      const wasSpectrum = overall.spectrumFolded.value
      try {
        const h = await nonameWithStaleView()

        void (mode === 'save-as' ? h.store.requestSaveAs() : h.store.requestRename())
        const now = await h.store.commit('Вечер', h.ports)
        await flushPendingProjectWritesAwaited(500)

        expect(now.kind === 'done' && now.nonameReset).toBe(true)
        // Редактор ушёл в копию — как и прежде (NP-D4).
        expect(h.opened).toEqual([{ path: COPY_PATH, kind: 'gnaural' }])
        // ГЛАВНОЕ: вид noname — заготовка, в обоих адресах дорожек и в секции общих блоков.
        expect(lanesModes(NONAME_PATH)).toEqual([['base', 'beat']])
        const nonameId = idForPath(NONAME_PATH)
        expect((readLanesSection(lastSection(nonameId, 'gtrackLanes')).lanes as { modes: unknown }[] | null)?.map((aLane) => aLane.modes))
          .toEqual([['base', 'beat']])
        expect(lastSection(nonameId, 'overallGraphs')).toEqual(OVERALL_GRAPHS_TEMPLATE)
        // Копия не задета ни в одном хранилище, экран (копии) — тоже, и меток нет.
        expect(lanesModes(COPY_PATH)).toBeNull()
        expect(sectionPuts.filter((aPut) => aPut.id === idForPath(COPY_PATH))).toEqual([])
        expect(overall.waveFolded.value).toBe(false)
        expect(overall.spectrumFolded.value).toBe(true)
        expect(isGtrackLanesTemplatePending(NONAME_PATH)).toBe(false)
        expect(isGtrackLanesTemplatePending(COPY_PATH)).toBe(false)
      } finally {
        restoreOverall(wasWave, wasSpectrum)
      }
    })
  }

  test('сброс отказал — файл прежний, и вид noname НЕ переписан', async () => {
    const wasWave = overall.waveFolded.value
    const wasSpectrum = overall.spectrumFolded.value
    try {
      const h = await nonameWithStaleView()
      responses[RESET_URL] = () => json({ error: 'noname.gnaural is held by another process (EBUSY)' }, 409)

      void h.store.requestSaveAs()
      const now = await h.store.commit('Вечер', h.ports)
      await flushPendingProjectWritesAwaited(500)

      expect(now.kind === 'done' && now.resetFailure?.kind).toBe('conflict')
      expect(lanesModes(NONAME_PATH)).toEqual([['volume']])
      expect(sectionPuts.filter((aPut) => aPut.id === idForPath(NONAME_PATH))).toEqual([])
    } finally {
      restoreOverall(wasWave, wasSpectrum)
    }
  })

  test('обычный документ: сброса нет — и ничьих хранилищ вида никто не пишет', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    await flushPendingProjectWritesAwaited(500)
    sectionPuts = []
    storage.set(LANES_KEY, JSON.stringify({ [NONAME_PATH]: STALE }))

    void h.store.requestSaveAs()
    await h.store.commit('Вечер', h.ports)
    await flushPendingProjectWritesAwaited(500)

    expect(ourCalls(RESET_URL)).toHaveLength(0)
    expect(lanesModes(NONAME_PATH)).toEqual([['volume']])
    expect(sectionPuts.filter((aPut) => aPut.id === idForPath(NONAME_PATH))).toEqual([])
  })

  // NP-D27: у «Нового» noname чистит И ОТКРЫВАЕТ стор «Нового» — вид «на экран». Форма имени в этом
  // ходе ничего не сбрасывает, значит и вида в хранилища не пишет.
  test('hand-over (форма «Новый»): форма имени вид noname не пишет — это ход «Очистить»', async () => {
    const h = await nonameWithStaleView()

    void h.store.requestSaveAs('hand-over')
    await h.store.commit('Вечер', h.ports)
    await flushPendingProjectWritesAwaited(500)

    expect(lanesModes(NONAME_PATH)).toEqual([['volume']])
    expect(sectionPuts.filter((aPut) => aPut.id === idForPath(NONAME_PATH))).toEqual([])
  })
})

describe('NP3.4: отказы — разговор не рвётся, причина названа', () => {
  test('409 «имя занято»: форма ОСТАЁТСЯ открытой, повтор с другим именем проходит', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[RENAME_URL] = () => json({ error: 'Cannot rename: a file already exists at D:\\music\\Вечер.gnaural' }, 409)

    const promise = h.store.requestRename()
    let settled = false
    void promise.then(() => { settled = true })

    const first = await h.store.commit('Вечер', h.ports)
    // NP7.3: причина — «файл с таким именем уже есть», и текста сервера в подстановках нет.
    expect(first).toEqual({
      kind: 'failed',
      notice: {
        titleKey: 'audio.projectNameRenameFailed',
        reasonKey: 'audio.projectNameReasonExists',
        params: {},
      },
    })
    // ГЛАВНОЕ: разговор НЕ окончен — владелец правит имя, а не начинает сначала.
    expect(h.store.request).not.toBeNull()
    expect(h.store.failure?.reasonKey).toBe('audio.projectNameReasonExists')
    expect(h.store.busy).toBe(false)
    expect(settled).toBe(false)

    // Смена значения гасит отказ (память «Отказ принадлежит значению, а не полю»).
    h.store.clearFailure()
    expect(h.store.failure).toBeNull()

    responses[RENAME_URL] = () => json({ path: 'D:\\music\\Ночь.gnaural', project: projectInfo('ночь-1', 'D:\\music\\Ночь.gnaural') })
    await h.store.commit('Ночь', h.ports)
    const outcome = await promise

    expect(outcome.kind).toBe('done')
    expect(ourCalls(RENAME_URL).map((aCall) => (aCall.body as { newName: string }).newName))
      .toEqual(['Вечер.gnaural', 'Ночь.gnaural'])
  })

  test('кросс-томный перенос (EXDEV) назван своей причиной, а не «имя занято»', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[RENAME_URL] = () =>
      json({ error: 'Cannot rename across volumes (EXDEV): d:\\ -> c:\\ — a different volume needs a copy, not a rename' }, 409)

    void h.store.requestRename()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now.kind === 'failed' && now.notice.reasonKey).toBe('audio.projectNameReasonCrossVolume')
  })

  test('старый сервер (404 «API route not found») — «обновите программу», а не «проект сломан»', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = () => json({ error: 'API route not found' }, 404)

    void h.store.requestSaveAs()
    const now = await h.store.commit('Вечер', h.ports)

    expect(now.kind === 'failed' && now.notice).toEqual({
      titleKey: 'audio.projectNameCopyFailed',
      reasonKey: 'audio.projectNameReasonRouteMissing',
      params: {},
    })
    // Ни открытия, ни сброса: ничего не случилось, и притворяться нечем.
    expect(h.opened).toHaveLength(0)
    expect(h.store.request).not.toBeNull()
  })
})

describe('NP3.4: адресат запроса', () => {
  test('проекта нет — форма не открывается вовсе', async () => {
    const h = freshRun()
    tellNonamePath(NONAME_PATH)

    const outcome = await h.store.requestSaveAs()

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'no-project' })
    expect(h.store.request).toBeNull()
    expect(ourCalls(COPY_URL)).toHaveLength(0)
  })

  // ПАНЕЛЬ НЕ МОДАЛЬНА: пока владелец набирал имя, он мог открыть другой файл. Позвать ручку со
  // старым id значило бы переименовать не тот проект и увести редактор с того, что он смотрит.
  test('за время набора открылся другой проект — ручка НЕ зовётся', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestRename()
    await openCurrent('D:\\music\\Другой.gnaural')

    const now = await h.store.commit('Вечер', h.ports)
    const outcome = await promise

    expect(now).toEqual({ kind: 'unavailable', reason: 'project-changed' })
    expect(outcome).toEqual({ kind: 'unavailable', reason: 'project-changed' })
    expect(ourCalls(RENAME_URL)).toHaveLength(0)
    expect(h.store.request).toBeNull()
  })

  test('отмена разрешает обещание отменой', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const promise = h.store.requestSaveAs()
    h.store.cancel()

    expect(await promise).toEqual({ kind: 'cancelled' })
    expect(h.store.request).toBeNull()
    expect(ourCalls(COPY_URL)).toHaveLength(0)
  })

  test('второй запрос поверх первого закрывает первый, а не подвешивает его', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    const first = h.store.requestSaveAs()
    const second = h.store.requestRename()

    expect(await first).toEqual({ kind: 'unavailable', reason: 'superseded' })
    expect(h.store.request?.mode).toBe('rename')
    h.store.cancel()
    expect(await second).toEqual({ kind: 'cancelled' })
  })

  // ТОЧКА ВХОДА ДЛЯ NP3.3, названная явно: чужой диалог зовёт то же самое имя и получает исход.
  test('чужой вызывающий с негодным именем получает причину, а не молчание', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    const now = await h.store.commit('CON', h.ports)

    expect(now).toEqual({ kind: 'invalid-name', problem: 'reserved', detail: 'CON' })
    expect(ourCalls(COPY_URL)).toHaveLength(0)
    // Форма на месте: негодное имя — повод исправить его, а не закрыть разговор.
    expect(h.store.request).not.toBeNull()
  })
})

// ── NP7.3 (NP-D26): папка копии — кнопкой или полным путём в поле ────────────────────────────────
//
// Решение владельца дословно: «Слева от имени текщей папки нужна кнопка для выбора папки, если
// пользователь захочет выбрать другую, то он должен это суметь сделать». И отказ, им найденный:
// «Невозможно сохранить проект, указав имя файла C:\Users\1\AppData\Local\KKSoundCore\documents\
// noname1.gnaural — Имя не может содержать разделители пути». Замок — на то, что РУЧКА получает:
// какой `targetPath` уходит на сервер, а не что нарисовано в форме (форму проверяет проба).

/** Сервер отвечает тем путём, который у него попросили, — как настоящий `copyProject`. */
const echoCopy = (): Response => {
  const body = ourCalls(COPY_URL).at(-1)?.body as { targetPath: string }
  return json({ path: body.targetPath, project: projectInfo('копия-1', body.targetPath) })
}

/** Каталог noname — то, что форма предлагает по NP-D1. Без хвостового разделителя: это папка. */
const DOCUMENTS_FOLDER = DOCUMENTS_DIR.slice(0, -1)

describe('NP7.3: папка копии (NP-D26)', () => {
  test('форма открывается с папкой documents/ (NP-D1 — умолчание, а не единственный вариант)', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()

    expect(h.store.folder).toBe(DOCUMENTS_FOLDER)
    expect(h.store.request?.initialFolder).toBe(DOCUMENTS_FOLDER)
  })

  test('папка, выбранная кнопкой, — ровно та, куда уходит копия', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy

    const promise = h.store.requestSaveAs()
    expect(h.store.chooseFolder('E:\\Проекты\\вечерние')).toBe(true)
    await h.store.commit('Вечер', h.ports)

    expect(ourCalls(COPY_URL).map((aCall) => (aCall.body as { targetPath: string }).targetPath))
      .toEqual(['E:\\Проекты\\вечерние\\Вечер.gnaural'])
    expect(await promise).toEqual({
      kind: 'done',
      operation: 'copy',
      path: 'E:\\Проекты\\вечерние\\Вечер.gnaural',
      nonameReset: false,
      resetFailure: null,
    })
    expect(h.opened).toEqual([{ path: 'E:\\Проекты\\вечерние\\Вечер.gnaural', kind: 'gnaural' }])
  })

  test('корень тома — папка как папка: «D:\\» + имя, без второго разделителя', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy

    void h.store.requestSaveAs()
    h.store.chooseFolder('D:\\')
    await h.store.commit('Вечер', h.ports)

    expect((ourCalls(COPY_URL)[0]?.body as { targetPath: string }).targetPath).toBe('D:\\Вечер.gnaural')
  })

  test('выбор папки гасит прошлый отказ и считается даже для ТОЙ ЖЕ папки', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = () => json({ error: 'Cannot save a copy: a file already exists at C:\\x\\Вечер.gnaural' }, 409)

    void h.store.requestSaveAs()
    await h.store.commit('Вечер', h.ports)
    expect(h.store.failure?.reasonKey).toBe('audio.projectNameReasonExists')

    const picksBefore = h.store.folderPicks
    h.store.chooseFolder(DOCUMENTS_FOLDER)
    // Отказ принадлежал прежнему значению «куда лечь копии» (память «Отказ принадлежит значению»).
    expect(h.store.failure).toBeNull()
    // Та же папка не меняет `folder`, но форма обязана узнать о выборе — по счётчику.
    expect(h.store.folderPicks).toBe(picksBefore + 1)
  })

  test('негодная папка не принимается, и прежний выбор остаётся', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    expect(h.store.chooseFolder('Музыка\\Вечер')).toBe(false)
    expect(h.store.chooseFolder('D:\\a\\..\\b')).toBe(false)
    expect(h.store.folder).toBe(DOCUMENTS_FOLDER)
  })

  test('следующий разговор снова начинается с documents/, а не с прошлого выбора', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    h.store.chooseFolder('E:\\другая')
    h.store.cancel()
    expect(h.store.folder).toBe('')

    void h.store.requestSaveAs()
    expect(h.store.folder).toBe(DOCUMENTS_FOLDER)
  })

  // NP-D5: переименование — на месте. Папку ему сменить нечем, и кнопки в форме нет; стор страхует
  // чужого вызывающего.
  test('у переименования папка не выбирается, и путь в поле — отказ, ручка не зовётся', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestRename()
    expect(h.store.folder).toBe('D:\\music')
    expect(h.store.chooseFolder('E:\\другая')).toBe(false)
    expect(h.store.folder).toBe('D:\\music')

    const now = await h.store.commit('E:\\другая\\Вечер', h.ports)
    expect(now).toEqual({ kind: 'invalid-name', problem: 'separator', detail: '' })
    expect(ourCalls(RENAME_URL)).toHaveLength(0)
  })

  // NP-D5: у noname «Переименовать» — это копия, значит и папка у неё выбирается.
  test('у noname «Переименовать» — копия, и папка выбирается', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy

    void h.store.requestRename()
    expect(h.store.chooseFolder('E:\\другая')).toBe(true)
    await h.store.commit('Вечер', h.ports)

    expect((ourCalls(COPY_URL)[0]?.body as { targetPath: string }).targetPath).toBe('E:\\другая\\Вечер.gnaural')
  })
})

describe('NP7.3: полный путь в поле имени (NP-D26)', () => {
  // ОТКАЗ ВЛАДЕЛЬЦА ДОСЛОВНО: этот путь форма отвергала «разделителями пути».
  test('путь владельца уходит в ручку как есть — и копия ложится туда', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy
    const ownerPath = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname1.gnaural'

    void h.store.requestSaveAs()
    const now = await h.store.commit(ownerPath, h.ports)

    expect(now.kind).toBe('done')
    expect(ourCalls(COPY_URL).map((aCall) => (aCall.body as { targetPath: string }).targetPath)).toEqual([ownerPath])
    expect(h.opened).toEqual([{ path: ownerPath, kind: 'gnaural' }])
  })

  test('папка из поля главнее выбранной кнопкой раньше; расширение дописывается', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy

    void h.store.requestSaveAs()
    h.store.chooseFolder('E:\\другая')
    await h.store.commit('D:/music/Вечер', h.ports)

    expect((ourCalls(COPY_URL)[0]?.body as { targetPath: string }).targetPath).toBe('D:\\music\\Вечер.gnaural')
  })

  test('относительный путь — внятный отказ ДО ручки, форма остаётся', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    const now = await h.store.commit('Музыка\\Вечер', h.ports)

    expect(now).toEqual({ kind: 'invalid-name', problem: 'relative-path', detail: '' })
    expect(ourCalls(COPY_URL)).toHaveLength(0)
    expect(h.store.request).not.toBeNull()
  })

  // ОТКАЗ ВЛАДЕЛЬЦА ДОСЛОВНО: «Не удалось сохранить копию проекта: имя уже занято (Cannot copy a
  // project onto itself: noname.gnaural)». Живым путём стора: настоящий requestJson + разбор отказа.
  test('копия в самого себя — своя причина, и текста сервера в подстановках нет', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = () => json({ error: 'Cannot copy a project onto itself: noname.gnaural' }, 409)

    void h.store.requestSaveAs()
    const now = await h.store.commit('noname', h.ports)

    expect(now).toEqual({
      kind: 'failed',
      notice: { titleKey: 'audio.projectNameCopyFailed', reasonKey: 'audio.projectNameReasonSelf', params: {} },
    })
    expect(h.store.request).not.toBeNull()
  })
})

// NP7.16-fix (приёмка владельца 2026-10-02, дословно: «Выбор папки не работает, при выборе/создании
// папки путь к текущему gnaural файлу никак не меняется. Если оставить имя файла noname и нажать
// Сохранить, то появляется сообщение об ошибке "…это тот же самый файл…"»). Пока обозреватель выбирает
// папку форме, путь формы СЛЕДУЕТ за ним (страница зовёт chooseFolder на каждый шаг); «Выбрать эту
// папку» заканчивает выбор, отмена возвращает прежнюю папку. Здесь — половина стора.
describe('NP7.16-fix: форма следует за обозревателем, отмена возвращает папку', () => {
  test('живые шаги обозревателя меняют папку копии — «Сохранить» без «Выбрать эту папку» кладёт туда', async () => {
    const h = freshRun()
    await openCurrent(NONAME_PATH)
    tellNonamePath(NONAME_PATH)
    responses[COPY_URL] = echoCopy

    void h.store.requestSaveAs()
    h.store.beginFolderPick()
    // Тот самый путь владельца: перешёл выше, создал «1111» — и нажал «Сохранить» формы.
    h.store.chooseFolder('C:\\Users\\1\\AppData\\Local\\KKSoundCore')
    h.store.chooseFolder('C:\\Users\\1\\AppData\\Local\\KKSoundCore\\1111')
    const now = await h.store.commit('noname', h.ports)

    expect(now.kind).toBe('done')
    expect((ourCalls(COPY_URL)[0]?.body as { targetPath: string }).targetPath)
      .toBe('C:\\Users\\1\\AppData\\Local\\KKSoundCore\\1111\\noname.gnaural')
  })

  test('отмена выбора возвращает папку, с которой выбор начался, — со всеми живыми шагами', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    h.store.beginFolderPick()
    h.store.chooseFolder('E:\\a')
    h.store.chooseFolder('E:\\a\\b')
    h.store.endFolderPick(false)

    expect(h.store.folder).toBe(DOCUMENTS_FOLDER)
  })

  test('«Выбрать эту папку» оставляет выбранное; следующая отмена уже ничего не возвращает', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    h.store.beginFolderPick()
    h.store.chooseFolder('E:\\выбрано')
    h.store.endFolderPick(true)
    h.store.endFolderPick(false)

    expect(h.store.folder).toBe('E:\\выбрано')
  })

  test('повторная кнопка папки посреди выбора не переписывает исходную папку', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    h.store.beginFolderPick()
    h.store.chooseFolder('E:\\a')
    h.store.beginFolderPick()
    h.store.chooseFolder('E:\\b')
    h.store.endFolderPick(false)

    expect(h.store.folder).toBe(DOCUMENTS_FOLDER)
  })

  test('новый разговор («Сохранить как…» снова) не наследует исходную папку прошлого выбора', async () => {
    const h = freshRun()
    await openCurrent(OWNER_PATH)
    tellNonamePath(NONAME_PATH)

    void h.store.requestSaveAs()
    h.store.beginFolderPick()
    h.store.chooseFolder('E:\\a')
    h.store.cancel()

    void h.store.requestSaveAs()
    h.store.chooseFolder('E:\\b')
    h.store.endFolderPick(false)

    expect(h.store.folder).toBe('E:\\b')
  })
})
