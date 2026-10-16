// new-project NP2.4 (NP-D5): перенос per-path состояния localStorage со старого пути документа на
// новый — та часть переименования, которую сервер сделать не может и делает клиент.
//
// Зачем это вообще нужно, если источник истины — не localStorage. Per-file состояние живёт в
// секциях проекта (PR2.1), и их сервер переносит вместе с папкой. Но localStorage остался СИДОМ
// одноразовой миграции и страховкой первой отрисовки: `restoreOrDefault` в use-gtrack-lanes читает
// `loadAllStored()[filePath]` СИНХРОННО, до того как приедет секция, а документ, у которого секции
// ещё нет, садится на этот сид насовсем. Не перенести ключи — значит после переименования показать
// владельцу пустую раскладку там, где секунду назад была его, и засеять эту пустоту в проект.
//
// Вызывается ПОСЛЕ успешного `POST /api/projects/rename`: на диске переименование уже случилось, и
// отменить его этот модуль не может. Поэтому он НЕ БРОСАЕТ ни на чём: битый JSON в одном ключе не
// имеет права утащить за собой перенос остальных, а отсутствующее хранилище (юниты, приватный
// режим) — превратить состоявшееся переименование в отказ.
//
// Модуль чистый: ни Vue, ни сети, хранилище — параметр. Копии (NP-D4) он не касается: там исходный
// документ продолжает жить, и его состояние обязано остаться на своём пути.

import { GTRACK_PER_PATH_KEY_NAMES } from './gtrack-storage-keys'
import { viewKey } from '../view-keys'

/** Ровно то подмножество Storage, которым пользуется перенос. Интерфейс, а не `Storage`, —
 *  чтобы юнит подставлял карту в памяти, а не поднимал DOM. */
export interface PerPathStorageLike {
  getItem(aKey: string): string | null
  setItem(aKey: string, aValue: string): void
}

/**
 * SB2.2 (SB-D5): формат показа позиции/длительности — `Record<путь, TimeFormat>`, ключуется тем же
 * `audio.displayFilePath`, что и ключи gtrack (проверено по TracksPanel.vue:2869-2900). Это
 * единственный per-path ключ семейства `<префикс>tracks-*`: остальные шесть — общие настройки
 * редактора (высоты дорожек, вид волны, порядок/скрытия, миникарта), и переносить у них нечего.
 *
 * GCY4.3 (GCY-D22): здесь — ИМЯ без префикса, то же, которое `TracksPanel.vue` отдаёт в `viewKey`:
 * оба места берут его из одного списка `VIEW_KEY_NAMES` (`../view-keys.ts`), и опечатка в любом из них
 * не соберётся. До GCY4.3 литерал полного ключа был здесь повторён (константа внутри `<script setup>`
 * компонента не экспортируется) — теперь общий у них только список имён.
 */
export const STORAGE_TRACKS_TIME_FORMAT_KEY_NAME = 'tracks-timeformat' as const

/**
 * Полный список ключей-карт, которые переезжают вместе с документом, — полными именами под
 * префиксом хоста (у MindWave `mindwave-gtrack-lanes`, …, `mindwave-tracks-timeformat`). Строится
 * при вызове: имя — хоста и до установки плагина неизвестно (`../view-keys.ts`).
 */
export function perPathStorageKeys(): string[] {
  return [...GTRACK_PER_PATH_KEY_NAMES, STORAGE_TRACKS_TIME_FORMAT_KEY_NAME].map((aName) => viewKey(aName))
}

/** Что именно случилось — для следа вызывающего (NP3.4) и как оракул юнита. */
export interface RenameStoredFileKeysReport {
  /** Ключи, в которых запись переехала на новый путь. */
  readonly moved: readonly string[]
  /** Ключи, где на новом пути УЖЕ лежала своя запись: её оставили, старую убрали. */
  readonly keptTarget: readonly string[]
  /** Ключи, которые пропущены (нет записи по старому пути, битый JSON, не карта). */
  readonly skipped: readonly string[]
}

const isPlainMap = (aValue: unknown): aValue is Record<string, unknown> =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Хранилища может не быть вовсе (юниты, приватный режим): обращение к необъявленному глобальному
 *  имени — ReferenceError, поэтому оно читается в try, а не проверкой `typeof` в одном месте. */
const ambientLocalStorage = (): PerPathStorageLike | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/**
 * NP-D5: перенести записи всех per-path ключей с `aOldPath` на `aNewPath`.
 *
 * Правило занятого нового ключа: существующую запись НЕ ЗАТИРАЕМ — оставляем её, а старую удаляем.
 * Причина в цене ошибки, а не в симметрии. Запись на новом пути означает, что документ с таким
 * именем здесь уже открывали, и она — единственный сид для его проекта, если секции у того ещё нет:
 * затерев её, мы уничтожили бы состояние, которого больше нигде нет. Проигрываем мы при этом
 * немного: перенесённая запись всё равно только сид, а настоящее состояние переименованного проекта
 * сервер уже перевёз в секциях, и они перекроют показанное первым же ответом (PR2.1). Старую запись
 * убираем в обоих случаях: документа по старому пути после переименования не существует, и держать
 * её значит копить в хранилище мёртвые пути.
 */
export function renameStoredFileKeys(
  aOldPath: string,
  aNewPath: string,
  aStorage: PerPathStorageLike | null = ambientLocalStorage(),
): RenameStoredFileKeysReport {
  const moved: string[] = []
  const keptTarget: string[] = []
  const skipped: string[] = []

  // Переименование «в себя» сервер отвергает (409 Cannot rename a project onto itself), но защита
  // стоит здесь своя: при равных путях шаги «записать под новым» и «удалить старый» адресуют ОДНУ
  // запись, и перенос стёр бы её вместо того, чтобы сохранить.
  // GCY4.3: имена ключей — хоста; до установки плагина (юнит, забывший их настроить) их нет, и это
  // тоже не повод бросать: переносить нечего и некуда.
  let keys: string[]
  try {
    keys = perPathStorageKeys()
  } catch {
    return { moved, keptTarget, skipped }
  }

  if (aStorage === null || aOldPath === aNewPath) {
    return { moved, keptTarget, skipped: keys }
  }

  for (const key of keys) {
    let raw: string | null = null
    try {
      raw = aStorage.getItem(key)
    } catch {
      skipped.push(key)
      continue
    }
    if (raw === null) {
      skipped.push(key)
      continue
    }

    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      // Битый ключ — чужая беда: композабл его и так читает через try/catch и получает {}.
      skipped.push(key)
      continue
    }
    if (!isPlainMap(parsed)) {
      skipped.push(key)
      continue
    }

    // Карту НЕ ПЕРЕПИСЫВАЕМ, если переносить нечего: иначе безобидный вызов переформатировал бы
    // чужой JSON (порядок ключей, пробелы) на ровном месте.
    if (!Object.prototype.hasOwnProperty.call(parsed, aOldPath)) {
      skipped.push(key)
      continue
    }

    const targetTaken = Object.prototype.hasOwnProperty.call(parsed, aNewPath)
    if (!targetTaken) {
      parsed[aNewPath] = parsed[aOldPath]
    }
    delete parsed[aOldPath]

    try {
      aStorage.setItem(key, JSON.stringify(parsed))
    } catch {
      // Квота/приватный режим: в памяти у композабла состояние уже верное, сид просто не прилипнет.
      skipped.push(key)
      continue
    }

    if (targetTaken) keptTarget.push(key)
    else moved.push(key)
  }

  return { moved, keptTarget, skipped }
}
