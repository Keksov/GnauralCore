// ЗАМОК NP7.16 (NP-D47) — «СОЗДАТЬ ПАПКУ» В ВЫБОРЕ ПАПКИ: ИМЯ, ЗАПРОС, ОТКАЗ СЛОВАМИ ИНТЕРФЕЙСА.
//
// Слово владельца (приёмка NP7.1), дословно: «В диалоге выбора папки нужно добавить кнопку
// "Создать папку"…». Решение NP-D47: папка создаётся СРАЗУ на диске, кнопка — только в выборе папки.
//
// ЧТО ЗАПЕРТО — четыре звена, через которые проходит жест (FileOpenPanel.vue → prompt → createFolderIn):
//   1. ПРАВИЛО ИМЕНИ (`checkFolderName`) — одно с правилом сегмента пути «Сохранить как» (NP7.3);
//      серверную половину правила запирает свой замок (MindWaveCore/server/fs-browser-local.test.ts);
//   2. ЗАПРОС настоящего стора: POST без тела и без заголовков — «простой» запрос, который браузер не
//      предваряет preflight-ом (preflight — то, что виснет в WebView2, урок fs-browser-api.ts);
//   3. РАЗБОР ОТКАЗА: `reason` сервера → причина; 405 старого сервера → «обновите программу»; нет
//      ответа → «сервер не ответил»; непонятное — «непредвиденный сбой», а не чужой текст. Набор
//      причин сервера — ОБЩИЙ, `FS_CREATE_DIR_FAILURES` в protocol.ts (NP-D48), копии в клиенте нет;
//   4. ПОДПИСЬ — настоящий vue-i18n над ru.json/en.json, собранная так же, как её собирает панель:
//      `t('fsBrowser.newFolderFailed', { name, path, reason: t(createFolderFailureKey(…)) })`.
//      Сырой серверный текст в ней не появляется ни в одной ветке.
//
// Стор — на своей Pinia, активная возвращается сразу; localStorage и fetch — свои на время файла
// (память «Файл замков не должен пачкать синглтоны»).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'

import { FS_CREATE_DIR_FAILURES } from '../protocol'
import {
  checkFolderName,
  createFolderFailureKey,
  folderNameProblemKey,
  parseProjectDirectory,
} from '../composables/project-name-rules'
import {
  classifyCreateFolderFailure,
  FsApiError,
  type FsCreateFolderFailure,
} from '../fs-browser-api'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { FAST_CLOCK_TEST_MS, installFastClock } from '../../../HostKitCore/ui/app/fast-clock.testing'
import { useFsBrowserStore } from './fs-browser'

// --- 1. правило имени ---------------------------------------------------------------------------

describe('NP7.16: имя новой папки — правило Windows, одно на программу', () => {
  test('годные имена; обрамляющие пробелы срезаются молча, точка В НАЧАЛЕ папке разрешена', () => {
    expect(checkFolderName('Новая папка')).toEqual({ ok: true, name: 'Новая папка' })
    expect(checkFolderName('  Вечер  ')).toEqual({ ok: true, name: 'Вечер' })
    expect(checkFolderName('.git')).toEqual({ ok: true, name: '.git' })
    expect(checkFolderName('a.b.c')).toEqual({ ok: true, name: 'a.b.c' })
    expect(checkFolderName('x'.repeat(255)).ok).toBe(true)
  })

  test('негодные — каждое со своей причиной и подробностью', () => {
    expect(checkFolderName('   ')).toEqual({ ok: false, problem: 'empty', detail: '' })
    // Папка создаётся ОДНА и в открытой папке: разделитель — просто запрещённый символ, не путь.
    expect(checkFolderName('a\\b')).toEqual({ ok: false, problem: 'forbidden-char', detail: '\\' })
    expect(checkFolderName('a/b')).toEqual({ ok: false, problem: 'forbidden-char', detail: '/' })
    expect(checkFolderName('a?b')).toEqual({ ok: false, problem: 'forbidden-char', detail: '?' })
    expect(checkFolderName(`a${String.fromCharCode(1)}b`)).toEqual({ ok: false, problem: 'forbidden-char', detail: '0x1' })
    expect(checkFolderName('CON')).toEqual({ ok: false, problem: 'folder-name', detail: 'CON' })
    expect(checkFolderName('nul.txt')).toEqual({ ok: false, problem: 'folder-name', detail: 'nul.txt' })
    expect(checkFolderName('Итоги.')).toEqual({ ok: false, problem: 'folder-name', detail: 'Итоги.' })
    expect(checkFolderName('..')).toEqual({ ok: false, problem: 'folder-name', detail: '..' })
    expect(checkFolderName('.')).toEqual({ ok: false, problem: 'folder-name', detail: '.' })
    expect(checkFolderName('x'.repeat(256))).toEqual({ ok: false, problem: 'too-long', detail: '255' })
  })

  // Одна правда с NP7.3: имя, которое форма «Создать папку» считает годным, «Сохранить как» тоже
  // примет сегментом пути — и наоборот. Иначе владелец создал бы папку, в которую потом не сохранить.
  const CANDIDATES: readonly string[] = [
    'Новая папка', '.git', 'a.b', 'CONSOLE', 'COM10', 'x'.repeat(255),
    'CON', 'con.txt', 'LPT1', 'td.', 'a?b', 'a*b', 'a<b', 'a>b', 'a|b', 'a"b', 'a:b', `ctl${String.fromCharCode(31)}`,
  ]

  test('то же правило, что у сегмента пути «Сохранить как» (parseProjectDirectory, NP7.3)', () => {
    const disagree = CANDIDATES.filter((aName) => checkFolderName(aName).ok !== parseProjectDirectory(`C:\\${aName}`).ok)
    expect(disagree).toEqual([])
  })

  // Серверная половина правила (`localFolderNameProblem`) заперта СВОИМ замком в своём репозитории —
  // MindWaveCore/server/fs-browser-local.test.ts, на тех же именах (CON, «td.», «a?b», «..», 256 символов…).
})

// --- 2-3. запрос и разбор отказа через НАСТОЯЩИЙ стор ---------------------------------------------

const BASE = 'http://fs-np716-mkdir.test'
const PARENT = 'C:\\Users\\1\\Music'

interface SeenRequest {
  readonly method: string
  readonly url: URL
  readonly body: unknown
  readonly headers: Record<string, string>
}
const seen: SeenRequest[] = []
/** Что «петля» ответит на следующий mkdir: готовый ответ или бросок (сетевой сбой). */
let nextMkdir: (() => Response) | 'network' = () => new Response('{}', { status: 500 })

const realFetch = globalThis.fetch

async function loopbackFetch(aInput: RequestInfo | URL, aInit?: RequestInit): Promise<Response> {
  const raw = typeof aInput === 'string' ? aInput : aInput instanceof URL ? aInput.href : aInput.url
  if (!raw.startsWith(BASE)) return realFetch(aInput, aInit)
  const url = new URL(raw)
  const headers: Record<string, string> = {}
  new Headers(aInit?.headers).forEach((aValue, aKey) => {
    headers[aKey] = aValue
  })
  seen.push({ method: aInit?.method ?? 'GET', url, body: aInit?.body, headers })
  if (url.pathname !== '/fs/mkdir') return new Response('{"error":"Not found"}', { status: 404 })
  if (nextMkdir === 'network') throw new TypeError('Failed to fetch')
  return nextMkdir()
}

const refusal = (aStatus: number, aError: string, aReason?: string) => (): Response =>
  new Response(JSON.stringify(aReason === undefined ? { error: aError } : { error: aError, reason: aReason }), { status: aStatus })

type Store = ReturnType<typeof useFsBrowserStore>
const globals = globalThis as unknown as { localStorage?: unknown; fetch: typeof fetch }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
let store: Store

beforeAll(() => {
  const storage = new Map<string, string>()
  globals.localStorage = {
    getItem: (aKey: string) => storage.get(aKey) ?? null,
    setItem: (aKey: string, aValue: string) => void storage.set(aKey, String(aValue)),
    removeItem: (aKey: string) => void storage.delete(aKey),
  }
  globals.fetch = loopbackFetch as typeof fetch
  const previousPinia = getActivePinia()
  store = useFsBrowserStore(createPinia())
  setActivePinia(previousPinia)
  // Обозреватель «нашёл» петлю — то, что делает init по /api/fs/info.
  store.info = { available: true, url: BASE, providers: ['local'] }
})

afterAll(() => {
  globals.fetch = realFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

describe('NP7.16: запрос «Создать папку» — настоящий стор, подставная петля', () => {
  test('успех: POST в /fs/mkdir с папкой и именем, БЕЗ тела и БЕЗ заголовков; ответ — запись новой папки', async () => {
    const entry = { name: 'Вечер', path: `${PARENT}\\Вечер`, isDir: true, isSymlink: false, size: 0, mtimeMs: 5, ext: '', kind: 'dir' }
    nextMkdir = () => new Response(JSON.stringify(entry), { status: 201 })
    seen.length = 0

    const result = await store.createFolder(PARENT, 'Вечер')
    expect(result).toEqual({ ok: true, entry: entry as never })

    expect(seen.length).toBe(1)
    const request = seen[0]!
    expect(request.method).toBe('POST')
    expect(request.url.pathname).toBe('/fs/mkdir')
    expect(request.url.searchParams.get('provider')).toBe('local')
    expect(request.url.searchParams.get('path')).toBe(PARENT)
    expect(request.url.searchParams.get('name')).toBe('Вечер')
    // «Простой» запрос: ни тела, ни своего заголовка — иначе браузер пошлёт preflight.
    expect(request.body ?? null).toBeNull()
    expect(request.headers).toEqual({})
  })

  const FAILURES: readonly { readonly respond: (() => Response) | 'network'; readonly failure: FsCreateFolderFailure }[] = [
    { respond: refusal(409, "Cannot create folder: EEXIST: file already exists, mkdir 'C:\\x'", 'exists'), failure: 'exists' },
    { respond: refusal(403, "Cannot create folder: EPERM: operation not permitted, mkdir 'C:\\x'", 'access'), failure: 'access' },
    { respond: refusal(404, "Cannot create folder: ENOENT: no such file or directory, mkdir 'C:\\gone\\x'", 'parent-missing'), failure: 'parent-missing' },
    { respond: refusal(404, "Cannot create folder: ENOENT: no such file or directory, mkdir 'Q:\\x'", 'unavailable'), failure: 'unavailable' },
    { respond: refusal(400, 'Cannot create folder "CON": CON is a reserved device name', 'invalid-name'), failure: 'invalid-name' },
    { respond: refusal(400, 'Cannot create folder: the parent "x" is not an absolute path', 'invalid-path'), failure: 'invalid-path' },
    { respond: refusal(500, 'EUNKNOWN: unknown error', 'other'), failure: 'other' },
    // Сервер ДО NP7.16 отвечал на любой не-GET 405 «Method not allowed» — без reason.
    { respond: refusal(405, 'Method not allowed'), failure: 'route-missing' },
    // Отказ ворот записи: клиенту его не объяснить, и это не повод показывать английский текст.
    { respond: refusal(403, 'File-browse writes are allowed to loopback pages only', 'not-loopback'), failure: 'other' },
    { respond: refusal(500, 'something new', 'reason-from-the-future'), failure: 'other' },
    { respond: () => new Response('<html>proxy error</html>', { status: 502 }), failure: 'other' },
    { respond: 'network', failure: 'network' },
  ]

  test('каждый отказ назван СВОЕЙ причиной — по reason сервера, а не по его тексту', async () => {
    const got: string[] = []
    for (const { respond, failure } of FAILURES) {
      nextMkdir = respond
      const result = await store.createFolder(PARENT, 'x')
      got.push(`${failure} → ${result.ok ? 'ok' : result.failure}`)
    }
    expect(got).toEqual(FAILURES.map(({ failure }) => `${failure} → ${failure}`))
  })

  test('сеть молчит дольше срока — «сервер не ответил», а не вечные песочные часы', async () => {
    const aborted = new DOMException('The operation was aborted.', 'AbortError')
    expect(classifyCreateFolderFailure(aborted)).toBe('network')
    expect(classifyCreateFolderFailure(new TypeError('Failed to fetch'))).toBe('network')
    expect(classifyCreateFolderFailure(new FsApiError('x', 409, 'exists'))).toBe('exists')
  })

  // NP-D48: набор причин сервера — общий (protocol.ts), копии в клиенте нет. Здесь — что разбор его
  // ЗНАЕТ целиком: каждая причина общего списка узнаётся сама собой, а не проваливается в «other».
  test('каждая причина ОБЩЕГО списка (protocol.ts) узнаётся разбором как есть', () => {
    const misread = FS_CREATE_DIR_FAILURES.filter((aReason) => classifyCreateFolderFailure(new FsApiError('x', 400, aReason)) !== aReason)
    expect(misread).toEqual([])
  })
})

// --- 4. подпись, какой её видит владелец ----------------------------------------------------------

type Translate = (aKey: string, aParams?: Record<string, string>) => string

function makeTranslate(aLocale: 'ru' | 'en'): Translate {
  const i18n = createI18n({
    locale: aLocale,
    fallbackLocale: 'en',
    legacy: false,
    missingWarn: false,
    fallbackWarn: false,
    messages: { en, ru } as Record<string, any>,
  })
  const global = i18n.global as unknown as { t: Translate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

const T = { ru: makeTranslate('ru'), en: makeTranslate('en') }
const ALL_FAILURES: readonly FsCreateFolderFailure[] = [...FS_CREATE_DIR_FAILURES, 'route-missing', 'network']

describe('NP7.16: подписи «Создать папку» живут в ОБЕИХ локалях и не несут текста сервера', () => {
  test('каждая причина отказа — своя подпись, в ru и en, собранная так, как её собирает панель', () => {
    for (const locale of ['ru', 'en'] as const) {
      const t = T[locale]
      const texts = ALL_FAILURES.map((aFailure) => {
        const key = createFolderFailureKey(aFailure)
        const reason = t(key)
        expect({ locale, aFailure, resolved: reason !== key }).toEqual({ locale, aFailure, resolved: true })
        return t('fsBrowser.newFolderFailed', { name: 'Вечер', path: PARENT, reason })
      })
      // Девять причин — девять РАЗНЫХ подписей: ни одна не спрятана за общей.
      expect(new Set(texts).size).toBe(ALL_FAILURES.length)
      for (const text of texts) {
        expect(text).toContain('Вечер')
        expect(text).toContain(PARENT)
        // Ни кода ошибки, ни английской фразы сервера.
        expect(text).not.toMatch(/EEXIST|EPERM|ENOENT|EUNKNOWN|Cannot create|mkdir|loopback/)
      }
    }
  })

  test('русская подпись — по-русски (кроме имени Windows и самого пути)', () => {
    for (const failure of ALL_FAILURES) {
      const reason = T.ru(createFolderFailureKey(failure))
      expect({ failure, latin: reason.replace(/Windows/g, '').match(/[A-Za-z]+/g) }).toEqual({ failure, latin: null })
    }
  })

  test('каждая причина негодного имени резолвится в обеих локалях; «проект» и «файл» в подписи папки не звучат', () => {
    for (const problem of ['empty', 'forbidden-char', 'folder-name', 'too-long'] as const) {
      const key = folderNameProblemKey(problem)
      for (const locale of ['ru', 'en'] as const) {
        const text = T[locale](key, { detail: 'X' })
        expect({ problem, locale, resolved: text !== key }).toEqual({ problem, locale, resolved: true })
      }
      expect(T.ru(key, { detail: 'X' })).not.toMatch(/проект|Имя файла/)
    }
  })
})

// ЗАМОК load-aware-deadlines LAD2.5 (F-0151): серверу обзора не на чем работать — это не «сервер не ответил».
describe('LAD2.5: обзор папок ждёт, пока на машине нет свободного процессора', () => {
  /** Отвечает через `aMs` ускоренных часов, если раньше не оборвут. */
  const late = (aMs: number, aBody: unknown, aCalls: string[]) => (async (aInput: string, aInit?: RequestInit): Promise<Response> => {
    aCalls.push(new URL(aInput).pathname)
    return await new Promise<Response>((aResolve, aReject) => {
      const timer = setTimeout(() => aResolve(new Response(JSON.stringify(aBody), { status: 200 })), aMs)
      aInit?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        aReject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    })
  }) as unknown as typeof fetch

  test('папка, перечисленная через 30 с, открыта с первой попытки; «Создать папку» дождалась ответа', async () => {
    const clock = installFastClock()
    const previous = globals.fetch
    const calls: string[] = []
    try {
      globals.fetch = late(30_000, { provider: 'local', path: PARENT, parent: null, entries: [] }, calls)
      const opening = store.openDir(PARENT)
      await clock.starve(32_000)
      await opening
      expect({ error: store.error, path: store.currentPath, lists: calls.filter((aPath) => aPath === '/fs/list').length }).toEqual({ error: null, path: PARENT, lists: 1 })

      const entry = { name: 'x', path: `${PARENT}\\x`, isDir: true, isSymlink: false, size: 0, mtimeMs: 5, ext: '', kind: 'dir' }
      globals.fetch = late(30_000, entry, calls)
      const creating = store.createFolder(PARENT, 'x')
      await clock.starve(32_000)
      expect((await creating).ok).toBe(true)
    } finally {
      globals.fetch = previous
      clock.restore()
    }
  }, FAST_CLOCK_TEST_MS)
})
