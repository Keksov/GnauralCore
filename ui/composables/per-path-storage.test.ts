// Замок NP2.4 (NP-D5): перенос per-path состояния localStorage при переименовании документа.
//
// Почему это вообще замок, а не «очевидный цикл по ключам». Ошибиться тут можно молча и дорого:
//   * забыть ключ — и после переименования владелец видит пустую раскладку вместо своей, а пустота
//     уезжает сидом в проект без секции (use-gtrack-lanes.restoreOrDefault читает localStorage
//     СИНХРОННО, до прихода секции);
//   * бросить на битом JSON — и состоявшееся на диске переименование отчитается отказом;
//   * затереть занятый новый ключ — и уничтожить состояние ЧУЖОГО документа, у которого этот сид
//     мог быть единственным;
//   * не заметить равные пути — и «перенос» удалит запись вместо того, чтобы сохранить (шаги
//     «записать под новым» и «удалить старый» адресуют тогда одну и ту же запись).
//
// Хранилище подставляется параметром: модуль чистый, DOM для него не нужен.
import { afterAll, describe, expect, test } from 'bun:test'

import {
  perPathStorageKeys,
  renameStoredFileKeys,
  STORAGE_TRACKS_TIME_FORMAT_KEY_NAME,
  type PerPathStorageLike,
} from './per-path-storage'
import { GTRACK_PER_PATH_KEY_NAMES } from './gtrack-storage-keys'
import { configureViewKeys } from '../view-keys'

// GCY4.3 (GCY-D22): имена ключей — хоста; здесь хост MindWave, и литералы ниже — его ключи, побайтно
// прежние. Прежняя настройка возвращается в afterAll: bun делит модули между файлами.
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)
afterAll(() => {
  configureViewKeys(previousViewKeys)
})
const PER_PATH_STORAGE_KEYS = perPathStorageKeys()

const OLD = 'C:/docs/old.gnaural'
const NEW = 'C:/docs/new.gnaural'

class MemoryStorage implements PerPathStorageLike {
  public readonly map = new Map<string, string>()
  public constructor(aInitial: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(aInitial)) {
      this.map.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  public getItem(aKey: string): string | null {
    return this.map.get(aKey) ?? null
  }
  public setItem(aKey: string, aValue: string): void {
    this.map.set(aKey, aValue)
  }
  public read(aKey: string): Record<string, unknown> {
    return JSON.parse(this.map.get(aKey) ?? '{}') as Record<string, unknown>
  }
}

/** Все ключи разом, у каждого — своя запись по старому пути и чужая запись по соседнему. */
const fullStorage = (): MemoryStorage => {
  const initial: Record<string, unknown> = {}
  for (const [index, key] of PER_PATH_STORAGE_KEYS.entries()) {
    initial[key] = { [OLD]: { marker: index }, 'C:/docs/other.gnaural': { marker: 'other' } }
  }
  return new MemoryStorage(initial)
}

describe('renameStoredFileKeys — состав списка (NP-D5)', () => {
  test('переносятся ПЯТЬ карт редактора дорожек плюс формат времени — и ни одной общей настройки', () => {
    // Полнота списка — это и есть предмет: он один на весь перенос.
    expect([...PER_PATH_STORAGE_KEYS]).toEqual([
      'mindwave-gtrack-lanes',
      'mindwave-gtrack-lane-spectrum',
      'mindwave-gtrack-lane-spectrum-range',
      'mindwave-gtrack-lane-spectrum-window',
      'mindwave-gtrack-mix-excluded',
      'mindwave-tracks-timeformat',
    ])
    expect([...GTRACK_PER_PATH_KEY_NAMES]).toHaveLength(5)
    expect(STORAGE_TRACKS_TIME_FORMAT_KEY_NAME).toBe('tracks-timeformat')
    // Высота дорожки — ОДНО число на редактор, а не карта по путям: в списке ей не место.
    expect(PER_PATH_STORAGE_KEYS).not.toContain('mindwave-gtrack-lane-height')
    expect(PER_PATH_STORAGE_KEYS).not.toContain('mindwave-gtrack-point-drag-mode')
    expect(PER_PATH_STORAGE_KEYS).not.toContain('mindwave-gtrack-base-scale')
  })
})

describe('renameStoredFileKeys — перенос (NP-D5)', () => {
  test('запись по старому пути переезжает на новый во ВСЕХ ключах, соседи не тронуты', () => {
    const storage = fullStorage()

    const report = renameStoredFileKeys(OLD, NEW, storage)

    expect(report.moved).toEqual([...PER_PATH_STORAGE_KEYS])
    expect(report.keptTarget).toEqual([])
    for (const [index, key] of PER_PATH_STORAGE_KEYS.entries()) {
      const map = storage.read(key)
      expect(map[NEW]).toEqual({ marker: index })
      expect(map).not.toHaveProperty(OLD)
      expect(map['C:/docs/other.gnaural']).toEqual({ marker: 'other' })
    }
  })

  test('нет записи по старому пути — карта не переписывается ВООБЩЕ (байт в байт)', () => {
    const raw = '{\n  "C:/docs/other.gnaural": {"marker":"other"}\n}'
    const storage = new MemoryStorage()
    storage.map.set('mindwave-gtrack-lanes', raw)

    const report = renameStoredFileKeys(OLD, NEW, storage)

    expect(report.moved).toEqual([])
    // Ни форматирования, ни порядка ключей: безобидный вызов не имеет права трогать чужой JSON.
    expect(storage.getItem('mindwave-gtrack-lanes')).toBe(raw)
    expect(report.skipped).toContain('mindwave-gtrack-lanes')
  })

  test('на новом пути уже есть запись — её ОСТАВЛЯЕМ, старую убираем', () => {
    const storage = new MemoryStorage({
      'mindwave-gtrack-lanes': { [OLD]: { marker: 'old' }, [NEW]: { marker: 'theirs' } },
    })

    const report = renameStoredFileKeys(OLD, NEW, storage)

    expect(report.keptTarget).toEqual(['mindwave-gtrack-lanes'])
    expect(report.moved).toEqual([])
    const map = storage.read('mindwave-gtrack-lanes')
    expect(map[NEW]).toEqual({ marker: 'theirs' })
    expect(map).not.toHaveProperty(OLD)
  })

  test('битый JSON в одном ключе — пропуск, а не отказ: остальные ключи переезжают', () => {
    const storage = fullStorage()
    storage.map.set('mindwave-gtrack-lane-spectrum', '{не json')

    const report = renameStoredFileKeys(OLD, NEW, storage)

    expect(report.skipped).toEqual(['mindwave-gtrack-lane-spectrum'])
    expect(report.moved).toHaveLength(PER_PATH_STORAGE_KEYS.length - 1)
    expect(storage.read('mindwave-gtrack-lanes')[NEW]).toEqual({ marker: 0 })
    // Битый ключ остался как был — чинить чужой мусор перенос не нанимался.
    expect(storage.getItem('mindwave-gtrack-lane-spectrum')).toBe('{не json')
  })

  test('под ключом не карта (массив, строка, число) — пропуск', () => {
    const storage = new MemoryStorage({
      'mindwave-gtrack-lanes': '["не карта"]',
      'mindwave-gtrack-lane-spectrum': '"строка"',
      'mindwave-gtrack-mix-excluded': '42',
    })

    const report = renameStoredFileKeys(OLD, NEW, storage)

    expect(report.moved).toEqual([])
    expect(storage.getItem('mindwave-gtrack-lanes')).toBe('["не карта"]')
  })

  test('равные пути — не трогаем НИЧЕГО (иначе перенос стёр бы запись)', () => {
    const storage = fullStorage()
    const before = new Map(storage.map)

    const report = renameStoredFileKeys(OLD, OLD, storage)

    expect(report.moved).toEqual([])
    expect(report.keptTarget).toEqual([])
    for (const [key, value] of before) expect(storage.getItem(key)).toBe(value)
  })

  test('хранилища нет вовсе (юниты, приватный режим) — молча ничего, без броска', () => {
    const report = renameStoredFileKeys(OLD, NEW, null)
    expect(report.moved).toEqual([])
    expect(report.skipped).toEqual([...PER_PATH_STORAGE_KEYS])
  })

  test('хранилище бросает на записи (квота) — ключ уходит в пропущенные, перенос продолжается', () => {
    const storage = fullStorage()
    const guarded: PerPathStorageLike = {
      getItem: (aKey) => storage.getItem(aKey),
      setItem: (aKey, aValue) => {
        if (aKey === 'mindwave-gtrack-lanes') throw new Error('QuotaExceededError')
        storage.setItem(aKey, aValue)
      },
    }

    const report = renameStoredFileKeys(OLD, NEW, guarded)

    expect(report.skipped).toEqual(['mindwave-gtrack-lanes'])
    expect(report.moved).toHaveLength(PER_PATH_STORAGE_KEYS.length - 1)
  })
})
