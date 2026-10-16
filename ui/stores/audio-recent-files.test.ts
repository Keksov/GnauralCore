// Замок NP2.4 (NP-D5): список «недавних» обязан поехать за переименованным документом.
//
// Переименование уводит документ на новый путь, и запись в `recentFiles` про старый становится
// ссылкой в никуда: владелец выбирает её в меню и получает отказ открытия. Проверяются ровно те
// свойства, на которых такой перенос обычно и ломают:
//   * ПОЗИЦИЯ — путь меняется НА МЕСТЕ, а не всплывает наверх: список упорядочен тем, когда файл
//     выбирали, а переименование выбором не является (наверх его через мгновение поднимет само
//     переоткрытие нового пути);
//   * ДЕДУП — новый путь в списке уже мог быть, и после переноса дубликата остаться не должно;
//   * ПЕРСИСТ — состояние живёт до следующего запуска только если доехало до localStorage.
//
// Стор берётся НАСТОЯЩИЙ (память «GnauralCore/ui boots in bun test»): предмет — поведение стора, а
// не переписанная в тесте копия его арифметики. localStorage в bun нет — подставляется свой, и
// строго ДО создания стора: `loadRecentFiles` читает хранилище прямо в setup.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { configureViewKeys } from '../view-keys'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

const STORAGE_KEY = 'mindwave-audio-recent-files'

const store = new Map<string, string>()
const storageStub = {
  getItem: (aKey: string): string | null => store.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void store.set(aKey, aValue),
  removeItem: (aKey: string): void => void store.delete(aKey),
  clear: (): void => store.clear(),
}

const globals = globalThis as unknown as { localStorage?: unknown; fetch?: unknown }
let hadLocalStorage = false
let previousLocalStorage: unknown
const originalFetch = globalThis.fetch

hadLocalStorage = 'localStorage' in globals
previousLocalStorage = globals.localStorage
globals.localStorage = storageStub
// GCY4.3 (GCY-D22): имена ключей вида — хоста; здесь хост MindWave, чьи ключи побайтно прежние (литерал
// STORAGE_KEY выше). Прежняя настройка возвращается в afterAll: bun делит модули между файлами.
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)
// Стартовое содержимое: `loadRecentFiles` прочитает его при создании стора.
store.set(STORAGE_KEY, JSON.stringify(['C:/docs/a.gnaural', 'C:/docs/old.gnaural', 'C:/docs/c.gnaural']))

// Импорт стора — ПОСЛЕ подстановки хранилища (загрузка модуля сама по себе его не читает, но
// порядок здесь важен по смыслу и переживёт будущую правку стора).
const { useAudioStore } = await import('./audio')

type AudioStore = ReturnType<typeof useAudioStore>
let audio: AudioStore

beforeAll(() => {
  setActivePinia(createPinia())
  // Сеть в этом замке не участвует, но стор её трогать может — отвечаем пустотой, а не в интернет.
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  audio = useAudioStore()
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('audio.renameRecentFile (NP2.4 / NP-D5)', () => {
  test('сохранённый список прочитан из хранилища при создании стора', () => {
    expect(audio.recentFiles).toEqual(['C:/docs/a.gnaural', 'C:/docs/old.gnaural', 'C:/docs/c.gnaural'])
  })

  test('путь заменяется НА СВОЁМ МЕСТЕ и доезжает до хранилища', async () => {
    audio.renameRecentFile('C:/docs/old.gnaural', 'C:/docs/new.gnaural')

    expect(audio.recentFiles).toEqual(['C:/docs/a.gnaural', 'C:/docs/new.gnaural', 'C:/docs/c.gnaural'])
    await nextTick()
    expect(JSON.parse(store.get(STORAGE_KEY) ?? '[]')).toEqual([
      'C:/docs/a.gnaural',
      'C:/docs/new.gnaural',
      'C:/docs/c.gnaural',
    ])
  })

  test('новый путь уже в списке — дубликата не остаётся, выживает первое вхождение', () => {
    audio.recentFiles = ['C:/docs/new.gnaural', 'C:/docs/a.gnaural', 'C:/docs/old.gnaural']

    audio.renameRecentFile('C:/docs/old.gnaural', 'C:/docs/new.gnaural')

    expect(audio.recentFiles).toEqual(['C:/docs/new.gnaural', 'C:/docs/a.gnaural'])
  })

  // Оба случая ниже проверяются ТОЖДЕСТВОМ массива, а не его содержимым: содержимое совпало бы и
  // без обеих защит (память «Проверка, которая проходит сама по себе»). Предмет здесь — что список
  // НЕ ПЕРЕПРИСВАИВАЕТСЯ: иначе на ровном месте просыпается deep-watch и уходит запись в хранилище.
  test('старого пути в списке нет — список не трогается ВООБЩЕ (список помнит выбранное)', () => {
    audio.recentFiles = ['C:/docs/a.gnaural']
    const before = audio.recentFiles

    audio.renameRecentFile('C:/docs/never-opened.gnaural', 'C:/docs/new.gnaural')

    expect(audio.recentFiles).toBe(before)
  })

  test('равные пути — список не трогается ВООБЩЕ', () => {
    audio.recentFiles = ['C:/docs/a.gnaural', 'C:/docs/old.gnaural']
    const before = audio.recentFiles

    audio.renameRecentFile('C:/docs/old.gnaural', 'C:/docs/old.gnaural')

    expect(audio.recentFiles).toBe(before)
  })

  test('предел длины списка держится (SF20: пять)', () => {
    audio.recentFiles = ['1', '2', '3', '4', '5', '6']

    audio.renameRecentFile('3', 'three')

    expect(audio.recentFiles).toEqual(['1', '2', 'three', '4', '5'])
  })
})
