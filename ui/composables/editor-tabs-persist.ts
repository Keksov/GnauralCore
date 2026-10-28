// editor-tabs ET3.1 (ET-D6, владелец п. 8) — ВКЛАДКИ ПЕРЕЖИВАЮТ ПЕРЕЗАПУСК: что и как сохраняется,
// как читается и что из прочитанного открывать.
//
// «Пути, порядок и активная — в view-ключе (`VIEW_KEY_NAMES`). При старте открывается активная; фоновые
// в полосе сразу, загружаются при первой активации. Исчезнувший файл не открывается — одна плашка со
// списком. Пустой список — как сегодня (noname)».
//
// ЧТО В КЛЮЧЕ. `{ v: 1, tabs: [{ path, fileKind }], active: path | null, clean: boolean }` — ТОЛЬКО вкладки, открытые
// пользователем (`audio.userTabs`); временная вкладка файла, который играет по запуску другого окна
// (ET-D3), в нём не бывает: после перезапуска её откроет снимок движка, а не память.
//
// `clean` (ET3.2, ET-D22): сеанс закрыт ШТАТНО (выход «Выход» дописал и, при «очищать журнал при
// закрытии», стёр журналы вкладок). Во время сеанса пишется `false`; прочитанное `false` значит аварийный
// выход — восстановленные вкладки с этой настройкой стирают журнал при первом открытии. Значение без
// поля (до ET3.2) считается чистым: обновление программы не стирает ничьих журналов.
//
// Разбор не доверяет хранилищу: битый JSON, чужая версия, не та форма — «пусто» (старт как сегодня);
// отдельная запись с неверной формой отбрасывается, повторы одного файла сводятся к первой.
//
// Имя ключа строится в момент вызова (`viewKey`), никогда при импорте (правило `view-keys.ts`).
// Чистая часть (сериализация, разбор, план восстановления) от хранилища не зависит и запирается юнитом
// без стора и без браузера; хранилище трогают только `loadSavedEditorTabs`/`saveEditorTabs`.
import type { AudioFileKind } from '../protocol'
import { viewKey } from '../view-keys'
import { isSameProjectPath, projectPathKey } from './project-name-rules'

/** Вкладка в сохранённом списке. Совпадает по форме со вкладкой стора (`EditorTab`), но стор здесь не нужен. */
export interface PersistedTab {
  readonly path: string
  readonly fileKind: AudioFileKind
}

export interface SavedEditorTabs {
  readonly tabs: readonly PersistedTab[]
  /** Путь активной вкладки; `null` — активной не было (или её нет в списке). */
  readonly active: string | null
  /** ET3.2: прошлый сеанс закрыт штатно (см. шапку). */
  readonly clean: boolean
}

const FILE_KINDS: readonly string[] = ['wav', 'flac', 'gnaural'] satisfies readonly AudioFileKind[]

const isRecord = (aValue: unknown): aValue is Record<string, unknown> =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/**
 * Какую вкладку считать активной при сохранении. Активная вкладка стора (`activeTab`) на время игры
 * файла другим окном — временная вкладка движка, которой в списке нет; тогда ведёт выбор пользователя
 * (`selectedPath`), а не он — она сама, если стоит в списке. Нет ни того, ни другого — `null`.
 */
export function persistedActivePath(
  aTabs: readonly PersistedTab[],
  aSelectedPath: string | null,
  aActivePath: string | null,
): string | null {
  for (const candidate of [aSelectedPath, aActivePath]) {
    if (candidate === null) continue
    const found = aTabs.find((aTab) => isSameProjectPath(aTab.path, candidate))
    if (found !== undefined) return found.path
  }
  return null
}

/** Значение ключа: вкладки пользователя по порядку и активная. */
export function serializeEditorTabs(aTabs: readonly PersistedTab[], aActivePath: string | null, aClean = false): string {
  return JSON.stringify({
    v: 1,
    tabs: aTabs.map((aTab) => ({ path: aTab.path, fileKind: aTab.fileKind })),
    active: aActivePath,
    clean: aClean,
  })
}

/** Разбор значения ключа. `null` — «пусто»: нет значения, битое, чужая версия или ни одной годной вкладки. */
export function parseSavedEditorTabs(aRaw: string | null): SavedEditorTabs | null {
  if (aRaw === null || aRaw === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(aRaw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.tabs)) return null

  const tabs: PersistedTab[] = []
  const seen = new Set<string>()
  for (const entry of parsed.tabs as unknown[]) {
    if (!isRecord(entry)) continue
    const { path, fileKind } = entry
    if (typeof path !== 'string' || path === '' || typeof fileKind !== 'string' || !FILE_KINDS.includes(fileKind)) continue
    const key = projectPathKey(path)
    if (seen.has(key)) continue
    seen.add(key)
    tabs.push({ path, fileKind: fileKind as AudioFileKind })
  }
  if (tabs.length === 0) return null

  const savedActive = typeof parsed.active === 'string' ? parsed.active : null
  const active = tabs.find((aTab) => isSameProjectPath(aTab.path, savedActive))?.path ?? null
  return { tabs, active, clean: parsed.clean !== false }
}

export interface TabRestorePlan {
  /** Вкладки, которые остаются в полосе, — по сохранённому порядку (фоновые не грузятся). */
  readonly seed: readonly PersistedTab[]
  /** Вкладка, которую открыть выбором файла: сохранённая активная, если она цела, иначе первая цела; `null` — вкладок не осталось. */
  readonly activate: PersistedTab | null
  /** Пути исчезнувших файлов — для ОДНОЙ плашки; в полосе их нет. */
  readonly missing: readonly string[]
}

/**
 * Что делать по сохранённому списку, когда известно, какие файлы существуют (`aExists`). Исчезнувший
 * не открывается и в полосу не попадает (ET-D6); активной становится сохранённая, если цела, иначе
 * первая из оставшихся.
 */
export function planTabRestore(aSaved: Pick<SavedEditorTabs, 'tabs' | 'active'>, aExists: (aPath: string) => boolean): TabRestorePlan {
  const seed: PersistedTab[] = []
  const missing: string[] = []
  for (const tab of aSaved.tabs) {
    if (aExists(tab.path)) seed.push(tab)
    else missing.push(tab.path)
  }
  const wanted = aSaved.active === null ? undefined : seed.find((aTab) => isSameProjectPath(aTab.path, aSaved.active))
  return { seed, activate: wanted ?? seed[0] ?? null, missing }
}

/**
 * Текст списка исчезнувших файлов для плашки: имена через запятую, не больше `aLimit`, остальные —
 * «(+N)». Имя — последний сегмент пути.
 */
export function describeMissingTabs(aPaths: readonly string[], aLimit = 6): string {
  const names = aPaths.map((aPath) => aPath.split(/[\\/]/u).pop() ?? aPath)
  const shown = names.slice(0, aLimit).join(', ')
  return names.length > aLimit ? `${shown} (+${names.length - aLimit})` : shown
}

/** Прочитать сохранённые вкладки. Хранилище недоступно или пусто — `null`. */
export function loadSavedEditorTabs(): SavedEditorTabs | null {
  try {
    return parseSavedEditorTabs(localStorage.getItem(viewKey('editor-tabs')))
  } catch {
    return null
  }
}

/** Записать вкладки. Отказ хранилища не ломает работу: список остаётся в памяти. */
export function saveEditorTabs(aTabs: readonly PersistedTab[], aActivePath: string | null, aClean = false): void {
  try {
    localStorage.setItem(viewKey('editor-tabs'), serializeEditorTabs(aTabs, aActivePath, aClean))
  } catch {
    // Ignore storage failures and keep the in-memory list working.
  }
}
