// editor-tabs ET3.2 (ET-D22): «Очищать журнал при закрытии» — при закрытии ВКЛАДКИ или выходе.
//
// Журнал вкладки с этой настройкой пишется на сервер весь сеанс (как без неё): переключение вкладок и
// восстановление после перезапуска историю не трогают. Стирают его закрытие вкладки и штатный выход
// (use-audio-file-selection.closeTab, AudioPage.exitApp). Выход АВАРИЙНЫЙ стереть не успел — тогда
// восстановленная вкладка стирает свой журнал при ПЕРВОМ открытии (решение Claude, исход тот же): её
// путь помечает здесь восстановление вкладок, а слой дорожек на открытии забирает пометку.
import { projectPathKey } from './project-name-rules'

const pending = new Set<string>()

/** Пометить файлы, чей журнал надо стереть при первом открытии (аварийный выход прошлого сеанса). */
export function markJournalWipeOnOpen(aPaths: readonly string[]): void {
  for (const path of aPaths) pending.add(projectPathKey(path))
}

/** Забрать пометку файла: true — журнал стирается сейчас, на этом открытии (один раз). */
export function takeJournalWipeOnOpen(aPath: string): boolean {
  return pending.delete(projectPathKey(aPath))
}
