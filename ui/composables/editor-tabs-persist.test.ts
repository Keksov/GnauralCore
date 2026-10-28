// ЗАМОК ET3.1 (план editor-tabs, ET-D6, владелец п. 8): СОХРАНЕНИЕ И ПЛАН ВОССТАНОВЛЕНИЯ ВКЛАДОК.
//
// Что запирается:
//   * в ключ идёт `{ v: 1, tabs: [{ path, fileKind }], active }` — путь, вид файла, порядок и активная;
//   * активная при сохранении — выбор пользователя, а не временная вкладка движка (её нет в списке);
//   * разбор не доверяет хранилищу: битое, чужая версия, не та форма — «пусто» (старт как сегодня);
//     запись с неверной формой отбрасывается, повторы одного файла (другое написание пути) — к первой;
//   * план: исчезнувший файл не открывается и в полосу не попадает; активная — сохранённая, если цела,
//     иначе первая из оставшихся; не осталось ничего — активировать нечего;
//   * плашка об исчезнувших — одна строка с именами, длинный список обрезается;
//   * чтение/запись ключа идут под именем хоста (`viewKey('editor-tabs')`) и не бросают при отказе хранилища.
//
// Чистая часть — без стора и браузера. Хранилище — заглушка этого файла; прежняя возвращается в afterAll
// вместе с настройкой имён ключей (bun test делит модули между файлами).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'

import { configureViewKeys } from '../view-keys'
import {
  describeMissingTabs,
  loadSavedEditorTabs,
  parseSavedEditorTabs,
  persistedActivePath,
  planTabRestore,
  saveEditorTabs,
  serializeEditorTabs,
  type PersistedTab,
} from './editor-tabs-persist'

const storageMap = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = {
  getItem: (aKey: string): string | null => storageMap.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storageMap.set(aKey, aValue),
  removeItem: (aKey: string): void => void storageMap.delete(aKey),
}
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

afterAll(() => {
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

beforeEach(() => {
  storageMap.clear()
})

const A: PersistedTab = { path: 'C:/tabs/a.gnaural', fileKind: 'gnaural' }
const B: PersistedTab = { path: 'C:/tabs/b.gnaural', fileKind: 'gnaural' }
const C: PersistedTab = { path: 'C:/tabs/c.wav', fileKind: 'wav' }

describe('ET3.1: что идёт в ключ', () => {
  test('форма значения: версия, вкладки по порядку (путь и вид), активная', () => {
    expect(JSON.parse(serializeEditorTabs([A, C], A.path))).toEqual({
      v: 1,
      tabs: [{ path: A.path, fileKind: 'gnaural' }, { path: C.path, fileKind: 'wav' }],
      active: A.path,
      clean: false,
    })
    expect(JSON.parse(serializeEditorTabs([], null))).toEqual({ v: 1, tabs: [], active: null, clean: false })
  })

  test('активная при сохранении: выбор пользователя; нет в списке — активная вкладка стора; иначе null', () => {
    const tabs = [A, B]
    expect(persistedActivePath(tabs, B.path, A.path)).toBe(B.path)
    // Выбор — под другим написанием: в ключ идёт путь вкладки из списка.
    expect(persistedActivePath(tabs, 'c:\\TABS\\B.gnaural', null)).toBe(B.path)
    // Играет чужой файл (временная вкладка движка): активная стора — не из списка, ведёт выбор пользователя.
    expect(persistedActivePath(tabs, A.path, 'C:/runtime/other-window.gnaural')).toBe(A.path)
    // Выбора нет, активная стора — вкладка списка.
    expect(persistedActivePath(tabs, null, B.path)).toBe(B.path)
    // Ни того ни другого в списке нет.
    expect(persistedActivePath(tabs, null, 'C:/runtime/other-window.gnaural')).toBeNull()
    expect(persistedActivePath([], A.path, A.path)).toBeNull()
  })
})

describe('ET3.2 (ET-D22): признак штатного выхода', () => {
  test('сеанс пишет clean:false, штатный выход — clean:true; значение без поля (до ET3.2) — чистое', () => {
    expect(parseSavedEditorTabs(serializeEditorTabs([A], A.path))?.clean).toBe(false)
    expect(parseSavedEditorTabs(serializeEditorTabs([A], A.path, true))?.clean).toBe(true)
    expect(parseSavedEditorTabs(JSON.stringify({ v: 1, tabs: [A], active: A.path }))?.clean).toBe(true)
  })
})

describe('ET3.1: разбор не доверяет хранилищу', () => {
  test('круг: что записали, то и прочли', () => {
    const raw = serializeEditorTabs([A, B, C], B.path)
    expect(parseSavedEditorTabs(raw)).toEqual({ tabs: [A, B, C], active: B.path, clean: false })
  })

  test('нет значения, пустая строка, не JSON, не объект, чужая версия, нет списка — «пусто»', () => {
    for (const raw of [null, '', '{broken', '[]', '"x"', 'null', '{"v":2,"tabs":[{"path":"C:/a.gnaural","fileKind":"gnaural"}],"active":null}', '{"v":1}', '{"v":1,"tabs":"x"}']) {
      expect(parseSavedEditorTabs(raw)).toBeNull()
    }
  })

  test('запись неверной формы отбрасывается; ни одной годной — «пусто»', () => {
    const raw = JSON.stringify({
      v: 1,
      tabs: [
        { path: A.path, fileKind: 'gnaural' },
        { path: '', fileKind: 'gnaural' },
        { path: 'C:/x.gnaural', fileKind: 'mp3' },
        { path: 5, fileKind: 'gnaural' },
        'C:/y.gnaural',
        null,
        { path: C.path, fileKind: 'wav' },
      ],
      active: C.path,
    })
    expect(parseSavedEditorTabs(raw)).toEqual({ tabs: [A, C], active: C.path, clean: true })
    expect(parseSavedEditorTabs(JSON.stringify({ v: 1, tabs: [{ path: '', fileKind: 'wav' }], active: null }))).toBeNull()
    expect(parseSavedEditorTabs(JSON.stringify({ v: 1, tabs: [], active: null }))).toBeNull()
  })

  test('повтор файла под другим написанием пути сводится к первой вкладке; активная — путь той вкладки', () => {
    const raw = JSON.stringify({
      v: 1,
      tabs: [{ path: A.path, fileKind: 'gnaural' }, { path: 'c:\\TABS\\A.gnaural', fileKind: 'gnaural' }, { path: B.path, fileKind: 'gnaural' }],
      active: 'c:\\TABS\\A.gnaural',
    })
    expect(parseSavedEditorTabs(raw)).toEqual({ tabs: [A, B], active: A.path, clean: true })
  })

  test('активная, которой нет среди вкладок (или не строка), — null; список цел', () => {
    expect(parseSavedEditorTabs(JSON.stringify({ v: 1, tabs: [A], active: 'C:/gone.gnaural' }))).toEqual({ tabs: [A], active: null, clean: true })
    expect(parseSavedEditorTabs(JSON.stringify({ v: 1, tabs: [A], active: 7 }))).toEqual({ tabs: [A], active: null, clean: true })
  })
})

describe('ET3.1: план восстановления', () => {
  const saved = { tabs: [A, B, C], active: B.path }

  test('все целы: сеются все по порядку, активная — сохранённая, пропавших нет', () => {
    expect(planTabRestore(saved, () => true)).toEqual({ seed: [A, B, C], activate: B, missing: [] })
  })

  test('исчезнувший не открывается и в полосу не попадает; о нём — в missing', () => {
    const plan = planTabRestore(saved, (aPath) => aPath !== C.path)
    expect(plan.seed).toEqual([A, B])
    expect(plan.missing).toEqual([C.path])
    expect(plan.activate).toEqual(B)
  })

  test('исчезла сохранённая активная — активной становится первая из оставшихся', () => {
    const plan = planTabRestore(saved, (aPath) => aPath !== B.path)
    expect(plan.seed).toEqual([A, C])
    expect(plan.activate).toEqual(A)
    expect(plan.missing).toEqual([B.path])
  })

  test('активной в ключе не было — открывается первая из оставшихся', () => {
    const plan = planTabRestore({ tabs: [A, B], active: null }, (aPath) => aPath !== A.path)
    expect(plan.activate).toEqual(B)
  })

  test('исчезло всё: сеять и открывать нечего, все пути в missing (редактор свободен — старт как сегодня)', () => {
    expect(planTabRestore(saved, () => false)).toEqual({
      seed: [],
      activate: null,
      missing: [A.path, B.path, C.path],
    })
  })
})

describe('ET3.1: плашка об исчезнувших', () => {
  test('имена файлов через запятую, без путей', () => {
    expect(describeMissingTabs(['C:/tabs/a.gnaural', 'C:\\tabs\\b.wav'])).toBe('a.gnaural, b.wav')
  })

  test('длинный список обрезается с хвостом «(+N)»', () => {
    const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((aName) => `C:/t/${aName}.gnaural`)
    expect(describeMissingTabs(paths, 3)).toBe('a.gnaural, b.gnaural, c.gnaural (+5)')
    expect(describeMissingTabs(paths.slice(0, 3), 3)).toBe('a.gnaural, b.gnaural, c.gnaural')
  })
})

describe('ET3.1: ключ в хранилище', () => {
  test('запись идёт под именем хоста; чтение возвращает записанное', () => {
    saveEditorTabs([A, C], C.path)
    expect([...storageMap.keys()]).toEqual(['mindwave-editor-tabs'])
    expect(loadSavedEditorTabs()).toEqual({ tabs: [A, C], active: C.path, clean: false })
  })

  test('под префиксом другого хоста — своё имя ключа', () => {
    const previous = configureViewKeys((aRest) => `gnauralcity-${aRest}`)
    try {
      saveEditorTabs([A], A.path)
      expect([...storageMap.keys()]).toEqual(['gnauralcity-editor-tabs'])
    } finally {
      configureViewKeys(previous)
    }
  })

  test('нет ключа или значение битое — «пусто»; отказ хранилища не бросает', () => {
    expect(loadSavedEditorTabs()).toBeNull()
    storageMap.set('mindwave-editor-tabs', '{broken')
    expect(loadSavedEditorTabs()).toBeNull()

    const working = globals.localStorage
    globals.localStorage = {
      getItem: () => {
        throw new Error('storage blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
    }
    try {
      expect(loadSavedEditorTabs()).toBeNull()
      expect(() => saveEditorTabs([A], A.path)).not.toThrow()
    } finally {
      globals.localStorage = working
    }
  })
})
