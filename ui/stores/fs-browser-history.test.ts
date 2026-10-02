// ЗАМОК NP7.16 (NP-D46) — «BACK» ШТАТНОГО ОБОЗРЕВАТЕЛЯ: ВОЗВРАТ ПО ИСТОРИИ ПЕРЕХОДОВ.
//
// Слово владельца (приёмка NP7.1, «Сохранить как…»), дословно: «В диалоге выбора папки нужно добавить
// кнопку "Создать папку" и кнопку "Back" (стрелочку слева от стрелочки Up) для возврата к предыдущей
// папке». Решение NP-D46: «Back» во всех режимах обозревателя, по ИСТОРИИ переходов — не то же, что «Up».
//
// ЧТО ЗАПЕРТО — поведение НАСТОЯЩЕГО стора `fs-browser` (того самого, чей `goBack` зовёт кнопка в
// FsEntryList.vue), а не пересказ его правила:
//   * переход — успешный показ ДРУГОЙ папки; «Обновить» и та же папка в другом регистре — не шаг;
//   * старт диалога (init, стартовая папка выбора) начинает историю заново — Back серый;
//   * Back идёт назад по шагам, два быстрых нажатия — два шага;
//   * папка из истории исчезла снаружи — её запись выбрасывается, Back идёт к предыдущей живой;
//     живых нет — обозреватель остаётся где был, с тем же списком и без плашки ошибки.
//
// СЕТЬ ПОДСТАВНАЯ, СТОР НАСТОЯЩИЙ. `fetch` подменён «петлёй» с вымышленной файловой системой; чужие
// запросы (bun test делит модули между файлами — память «Стаб fetch собирает чужой трафик») уходят в
// настоящий fetch нетронутыми.
//
// СИНГЛТОНЫ НЕ ПАЧКАЮТСЯ (память «Файл замков не должен пачкать синглтоны»): у стора СВОЯ Pinia,
// переданная явно, и активная Pinia возвращается к найденной сразу после постройки стора; localStorage
// — своя подставка на время файла, и найденная возвращается в afterAll.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'

import { sameFsPath, useFsBrowserStore } from './fs-browser'

const BASE = 'http://fs-np716-history.test'

// --- вымышленная файловая система за «петлёй» -----------------------------------------------------

/** Папки, которые «есть на диске». Путь → его подпапки (только имена). */
const disk = new Map<string, string[]>()
/** Сколько ждать ответа на листинг пути (мс) — для гонки двух нажатий. */
const delays = new Map<string, number>()
const listCalls: string[] = []

const parentOf = (aPath: string): string | null => {
  const trimmed = aPath.replace(/\\+$/, '')
  const cut = trimmed.lastIndexOf('\\')
  if (cut < 0) return null
  const head = trimmed.slice(0, cut)
  return /^[A-Za-z]:$/.test(head) ? `${head}\\` : head
}

const findDir = (aPath: string): string | undefined => [...disk.keys()].find((aKey) => sameFsPath(aKey, aPath))

function seedDisk(aPaths: readonly string[]): void {
  disk.clear()
  delays.clear()
  for (const path of aPaths) disk.set(path, [])
  for (const path of aPaths) {
    const parent = parentOf(path)
    const parentKey = parent === null ? undefined : findDir(parent)
    if (parentKey !== undefined) disk.get(parentKey)?.push(path.slice(path.lastIndexOf('\\') + 1))
  }
}

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

const realFetch = globalThis.fetch

async function loopbackFetch(aInput: RequestInfo | URL, aInit?: RequestInit): Promise<Response> {
  const raw = typeof aInput === 'string' ? aInput : aInput instanceof URL ? aInput.href : aInput.url
  if (raw === '/api/fs/info') return json({ available: true, url: BASE, providers: ['local'] })
  if (!raw.startsWith(BASE)) return realFetch(aInput, aInit)

  const url = new URL(raw)
  if (url.pathname === '/fs/roots') return json({ provider: 'local', roots: [{ id: 'C:', label: 'C:\\', path: 'C:\\', kind: 'drive' }] })
  if (url.pathname === '/fs/list') {
    const asked = url.searchParams.get('path') ?? ''
    listCalls.push(asked)
    const delay = delays.get(asked) ?? 0
    if (delay > 0) await new Promise((aResolve) => setTimeout(aResolve, delay))
    const key = findDir(asked)
    // Так отвечает настоящий сервер на исчезнувшую папку: голый сбой readdir пятисоткой.
    if (key === undefined) return json({ error: `ENOENT: no such file or directory, scandir '${asked}'` }, 500)
    const entries = (disk.get(key) ?? []).map((aName) => ({
      name: aName, path: `${key.replace(/\\+$/, '')}\\${aName}`, isDir: true, isSymlink: false, size: 0, mtimeMs: 1, ext: '', kind: 'dir',
    }))
    return json({ path: key, parent: parentOf(key), entries })
  }

  return json({ error: 'Not found' }, 404)
}

// --- стор на своей Pinia ------------------------------------------------------------------------

type Store = ReturnType<typeof useFsBrowserStore>

const globals = globalThis as unknown as { localStorage?: unknown; fetch: typeof fetch }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
const storage = new Map<string, string>()

let store: Store

beforeAll(() => {
  globals.localStorage = {
    getItem: (aKey: string) => storage.get(aKey) ?? null,
    setItem: (aKey: string, aValue: string) => void storage.set(aKey, String(aValue)),
    removeItem: (aKey: string) => void storage.delete(aKey),
  }
  globals.fetch = loopbackFetch as typeof fetch

  const previousPinia = getActivePinia()
  store = useFsBrowserStore(createPinia())
  setActivePinia(previousPinia)
})

afterAll(() => {
  globals.fetch = realFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

const A = 'C:\\Music'
const B = 'C:\\Music\\Evening'
const C = 'C:\\Music\\Evening\\Takes'
const D = 'C:\\Docs'

beforeEach(async () => {
  seedDisk(['C:\\', A, B, C, D])
  listCalls.length = 0
  storage.clear()
  // Свежий показ диалога — тем же путём, что FileOpenPanel при монтировании: init со стартовой папкой.
  await store.init(A)
})

const history = (): string[] => [...store.backStack]

describe('NP-D46: «Back» — по истории переходов', () => {
  test('свежий диалог: Back серый, папка на экране — стартовая', () => {
    expect(store.currentPath).toBe(A)
    expect(store.canGoBack).toBe(false)
    expect(history()).toEqual([])
  })

  test('каждый переход в ДРУГУЮ папку — шаг; Back возвращает по шагам, и это не «Вверх»', async () => {
    await store.openDir(D)
    await store.openDir(C)
    expect(history()).toEqual([A, D])
    expect(store.canGoBack).toBe(true)

    // «Вверх» из C привёл бы в B; Back ведёт туда, откуда пришли, — в D.
    expect((await store.goBack()).landed).toBe(D)
    expect(store.currentPath).toBe(D)
    expect((await store.goBack()).landed).toBe(A)
    expect(store.currentPath).toBe(A)
    expect(store.canGoBack).toBe(false)

    // Пустая история: Back ничего не делает и ничего не ломает.
    expect(await store.goBack()).toEqual({ landed: null, dropped: [] })
    expect(store.currentPath).toBe(A)
  })

  test('«Вверх» — тоже переход: Back после него возвращает в папку, из которой поднялись', async () => {
    await store.openDir(C)
    await store.goUp()
    expect(store.currentPath).toBe(B)
    expect((await store.goBack()).landed).toBe(C)
  })

  test('«Обновить», «скрытые» и та же папка в другом регистре — НЕ шаги', async () => {
    await store.openDir(B)
    await store.refresh()
    await store.openDir(B.toUpperCase())
    await store.openDir(`${B}\\`)
    expect(history()).toEqual([A])
  })

  test('неудавшийся переход шагом не считается', async () => {
    await store.openDir(B)
    await store.openDir('C:\\Nowhere')
    expect(store.currentPath).toBe(B)
    expect(history()).toEqual([A])
  })

  test('стартовая папка диалога начинает историю заново (выбор папки начинает с папки копии)', async () => {
    await store.openDir(B)
    await store.openDir(C)
    // Так FileOpenPanel ведёт выбор папки к папке копии (goToStartFolder): это не шаг владельца.
    await store.openDir(D, { history: 'start' })
    expect(store.currentPath).toBe(D)
    expect(store.canGoBack).toBe(false)
  })

  test('новый показ диалога (init) не наследует историю прошлого', async () => {
    await store.openDir(B)
    await store.openDir(C)
    expect(store.canGoBack).toBe(true)
    await store.init(A)
    expect(store.canGoBack).toBe(false)
  })

  test('два быстрых нажатия — два шага назад, а не один шаг дважды', async () => {
    await store.openDir(B)
    await store.openDir(C)
    await store.openDir(D)
    expect(history()).toEqual([A, B, C])
    // Первый шаг ещё в пути, когда нажат второй: первый обгоняется, побеждает второй.
    delays.set(C, 30)
    const first = store.goBack()
    const second = store.goBack()
    const [one, two] = await Promise.all([first, second])
    expect(one.landed).toBeNull()
    expect(two.landed).toBe(B)
    expect(store.currentPath).toBe(B)
    expect(history()).toEqual([A])
  })
})

describe('NP-D46: папка из истории исчезла снаружи — внятно, без зависания', () => {
  test('исчезнувшая папка пропускается: Back идёт к предыдущей ЖИВОЙ и называет пропущенную', async () => {
    await store.openDir(B)
    await store.openDir(C)
    await store.openDir(D)
    disk.delete(C) // удалена в Проводнике, пока обозреватель смотрел в D
    const outcome = await store.goBack()
    expect(outcome).toEqual({ landed: B, dropped: [C] })
    expect(store.currentPath).toBe(B)
    expect(store.error).toBeNull()
    expect(history()).toEqual([A])
  })

  test('живых не осталось: обозреватель остаётся где был — тот же список, без плашки ошибки, Back серый', async () => {
    await store.openDir(B)
    await store.openDir(D)
    const entriesOnScreen = store.entries.map((aEntry) => aEntry.path)
    disk.delete(A)
    disk.delete(B)

    const outcome = await store.goBack()
    expect(outcome).toEqual({ landed: null, dropped: [B, A] })
    expect(store.currentPath).toBe(D)
    expect(store.entries.map((aEntry) => aEntry.path)).toEqual(entriesOnScreen)
    expect(store.error).toBeNull()
    expect(store.loading).toBe(false)
    expect(store.canGoBack).toBe(false)
  })

  test('зубы: обычный переход в исчезнувшую папку, как и прежде, показывает ошибку — тихо только Back', async () => {
    await store.openDir(B)
    disk.delete(D)
    await store.openDir(D)
    expect(store.error).not.toBeNull()
    expect(store.entries).toEqual([])
  })
})

describe('sameFsPath — один и тот же ли это путь', () => {
  test('Windows: без регистра и без хвостового разделителя; POSIX — с регистром', () => {
    expect(sameFsPath('C:\\Music', 'c:\\music\\')).toBe(true)
    expect(sameFsPath('\\\\nas\\share\\A', '\\\\NAS\\Share\\a')).toBe(true)
    expect(sameFsPath('C:\\', 'c:')).toBe(true)
    expect(sameFsPath('C:\\Music', 'C:\\Musica')).toBe(false)
    expect(sameFsPath('/home/a', '/home/a/')).toBe(true)
    expect(sameFsPath('/home/a', '/home/A')).toBe(false)
  })
})
