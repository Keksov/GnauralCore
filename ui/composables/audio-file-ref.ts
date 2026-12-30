// PVF4.1/PVF4.2 (pcm-voice-file-ref, F-0036 / QA-I43): НАПИСАНИЕ ссылки на аудиофайл.
//
// Здесь нет и не может быть разрешения путей: разрешает их парсер (`GnauralSchedule.pas:790-802`),
// и вторая реализация того правила запрещена решением PVF-D3 — находка родилась ровно из неё.
// Этот модуль отвечает на два вопроса помельче, и оба — про СТРОКИ:
//   * каким текстом записать выбранный файл (относительным именем, если он лежит под каталогом
//     расписания, иначе абсолютным путём) — это ПРЕДЛОЖЕНИЕ, годность которого потом решает парсер;
//   * согласуются ли ссылка и путь, который парсер из неё сделал, — сравнение двух уже полученных
//     строк, а не повторное разрешение.
//
// Чистый модуль без Vue: им пользуются и поверхность, и патчер, и он проверяется юнитами.

import { pathIdentityKey } from './server-platform'

/** Каталог документа С завершающим разделителем ('' — если пути нет). */
function directoryPrefixOf(path: string | null): string {
  if (path === null || path === '') return ''
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut < 0 ? '' : path.slice(0, cut + 1)
}

/** Каталог документа БЕЗ завершающего разделителя — им открывается обозреватель файлов. */
export function documentDirectory(path: string | null): string {
  return directoryPrefixOf(path).slice(0, -1)
}

/**
 * Каким текстом записать `pickedPath` в ссылку голоса: относительным именем, если файл лежит под
 * каталогом документа (так живут все 30 PCM-голосов ForestMeditation, и расписание остаётся
 * переносимым), иначе — абсолютным путём.
 */
export function proposeAudioFileRef(documentPath: string | null, pickedPath: string): string {
  const dir = directoryPrefixOf(documentPath)
  if (dir === '') return pickedPath
  return pathIdentityKey(pickedPath).startsWith(pathIdentityKey(dir)) ? pickedPath.slice(dir.length) : pickedPath
}

/**
 * Согласуются ли ССЫЛКА и РАЗРЕШЁННЫЙ ПУТЬ, который парсер из неё сделал: абсолютная ссылка равна
 * ему, относительная — его хвост. Это не разрешение пути (его уже сделал парсер, и его ответ у нас
 * в руках), а проверка, что две строки принадлежат друг другу.
 *
 * Зачем: патчер пишет `<description>` PCM-голоса, только когда модель может ПОКАЗАТЬ, где эта
 * ссылка разрешилась. Набранная подпись, оставшаяся рядом со старым разрешённым путём, такой пары
 * не образует — и до файла не доедет, даже если однажды появится пятый путь записи, не знающий
 * правила (PVF-D8). Разделители и регистр приводятся к одному виду: Windows одинаково принимает
 * оба слэша, а `ExpandFileName` возвращает путь в своём написании. Под Linux и macOS движок читает «\» в ссылке как «/».
 */
export function audioRefMatchesResolved(reference: string, resolvedPath: string): boolean {
  const ref = reference.trim()
  if (ref === '' || resolvedPath === '') return false
  const normalize = (value: string): string => pathIdentityKey(value.replace(/\\/g, '/'))
  return normalize(resolvedPath).endsWith(normalize(ref))
}
