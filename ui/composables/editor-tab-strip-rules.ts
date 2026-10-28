// editor-tabs ET3.1 (ET-D2, ET-D3) — ПРАВИЛА ПОЛОСЫ ВКЛАДОК, ВЫНЕСЕННЫЕ В ЧИСТЫЕ ФУНКЦИИ.
//
// Компонентных тестов в репозитории нет (SFC в `bun test` не монтируются), поэтому всё, что полоса
// РЕШАЕТ, а не рисует, живёт здесь и запирается юнитом (`editor-tab-strip-rules.test.ts`):
//   * какая вкладка помечена играющей и какая активна — по `isSameProjectPath` (ET-D1: один файл —
//     одна вкладка, регистр и слэши не различают файл);
//   * несёт ли вкладка значок конфликта файла (ET4.2);
//   * какую вкладку можно перетаскивать: только открытые пользователем (`userTabs`); временная вкладка
//     файла, который играет по запуску другого окна, в списке открытых не стоит и порядка не имеет;
//   * чему равен ход `moveTab(from, to)` при броске одной вкладки на другую — индексы считаются по
//     `userTabs`, а не по полосе целиком (в полосе временная вкладка стоит в конце и сбила бы счёт);
//   * какой стороной вкладки рисуется указатель места вставки.
//
// У модуля нет ни одного импорта из стора: ему нужны только пути и сравнение путей.
import { isSameProjectPath } from './project-name-rules'

/** То, что полоса знает о вкладке: путь (идентичность) — остальное она не читает. */
export interface StripTab {
  readonly path: string
}

/** Играет ли файл этой вкладки (`audio.playingFilePath`; `null` — не играет ничего). */
export function isPlayingTab(aTabPath: string, aPlayingPath: string | null): boolean {
  return aPlayingPath !== null && isSameProjectPath(aTabPath, aPlayingPath)
}

/** Активна ли вкладка (`audio.activeTab?.path`; `null` — вкладок нет). */
export function isActiveTab(aTabPath: string, aActivePath: string | null): boolean {
  return aActivePath !== null && isSameProjectPath(aTabPath, aActivePath)
}

/**
 * ET4.2 (ET-D16, ET-D17): несёт ли вкладка значок конфликта — файл изменён снаружи, а в её слое есть
 * незаписанные правки (`aConflictPaths` — `tabPathsWithConflict` над слоями реестра). Путь сверяется
 * правилом проекта (один файл — одна вкладка, ET-D1).
 */
export function hasConflictTab(aTabPath: string, aConflictPaths: readonly string[]): boolean {
  return aConflictPaths.some((aPath) => isSameProjectPath(aPath, aTabPath))
}

/** Индекс вкладки среди открытых пользователем; -1 — её там нет (временная вкладка играющего файла). */
export function userTabIndex(aTabPath: string, aUserTabs: readonly StripTab[]): number {
  return aUserTabs.findIndex((aTab) => isSameProjectPath(aTab.path, aTabPath))
}

/** Перетаскивается только вкладка, открытая пользователем. */
export function isDraggableTab(aTabPath: string, aUserTabs: readonly StripTab[]): boolean {
  return userTabIndex(aTabPath, aUserTabs) >= 0
}

export interface TabMove {
  readonly from: number
  readonly to: number
}

/**
 * Бросили вкладку `aFromPath` на вкладку `aToPath`: ход для `audio.moveTab(from, to)`. `null` — ничего
 * делать не надо: одна из вкладок не открыта пользователем (временная не участвует), либо это одна и та же.
 * Вкладка встаёт на место той, на которую бросили (вправо — после неё, влево — перед ней): ровно
 * семантика `splice` в `moveTab`.
 */
export function planTabDrop(aFromPath: string, aToPath: string, aUserTabs: readonly StripTab[]): TabMove | null {
  const from = userTabIndex(aFromPath, aUserTabs)
  const to = userTabIndex(aToPath, aUserTabs)
  if (from < 0 || to < 0 || from === to) return null
  return { from, to }
}

/**
 * С какой стороны целевой вкладки рисовать указатель вставки при перетаскивании: тащим вправо — вставка
 * ПОСЛЕ цели, влево — ПЕРЕД ней. `null` — бросать сюда нельзя (то же, что `planTabDrop === null`).
 */
export function dropIndicatorSide(
  aFromPath: string | null,
  aOverPath: string,
  aUserTabs: readonly StripTab[],
): 'before' | 'after' | null {
  if (aFromPath === null) return null
  const move = planTabDrop(aFromPath, aOverPath, aUserTabs)
  if (move === null) return null
  return move.to > move.from ? 'after' : 'before'
}

/** Имя файла из пути — подпись вкладки (последний сегмент; разделители обоих видов). */
export function tabLabel(aPath: string): string {
  return aPath.split(/[\\/]/u).pop() ?? aPath
}
