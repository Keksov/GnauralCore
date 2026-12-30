// new-project NP3.4 (NP-D4 «Сохранить как» / NP-D5 «Переименовать») — ЧИСТЫЕ ПРАВИЛА ФОРМЫ ИМЕНИ.
//
// ЧТО ЗДЕСЬ ЖИВЁТ И ПОЧЕМУ ИМЕННО ЗДЕСЬ. Всё, что в этом шаге можно проверить БЕЗ окна:
//   1. годность имени файла по правилам Windows (запрещённые символы, зарезервированные имена
//      устройств, точка в начале и в конце, длина) — то самое, что «нельзя проверить глазами»;
//   2. выбор ветки noname / не-noname (NP-D4 + NP-D5, п.13 владельца);
//   3. разбор отказа ручки в ПАРУ КЛЮЧЕЙ подписи, без самих слов;
//   4. арифметика путей: имя документа, имя без расширения, подстановка имени в путь-образец.
//
// Модуль намеренно не знает ни Vue, ни Quasar, ни панелей: тот же приём и по той же причине, что
// `startup-default-project.ts` (NP3.2) и `gtrack-storage-keys.ts` (NP2.4) — правило, запертое
// юнитом, не должно требовать ни Pinia, ни DOM, ни алиаса `@panel` (он в `bun test` не резолвится).
//
// ЕДИНСТВЕННЫЙ ИМПОРТ — `ensureGnauralExtension`, И ОН НЕ СЛУЧАЕН. Дописывание `.gnaural` уже
// написано в `project-api.ts` (NP2.4) и уже объяснено там: сервер расширение ТРЕБУЕТ и не
// дописывает, а «два разных правила на один вопрос „как называется документ проекта“ разъехались
// бы при первой правке». Своя копия здесь была бы ровно этой второй правдой, поэтому проверка
// длины и зарезервированного имени идёт по ГОТОВОМУ имени файла — по тому самому, которое уедет в
// ручку, — а не по набранному тексту.
import { ensureGnauralExtension, type ProjectApiFailure } from '../project-api'
import { pathIdentityKey, serverPlatform } from './server-platform'
// NP7.16: только ТИП причины отказа «Создать папку» — в рантайме этого импорта нет.
import type { FsCreateFolderFailure } from '../fs-browser-api'

/** Что именно не так с набранным именем. Отдельные значения, а не «негодно»: подпись обязана
 *  назвать причину — владелец правит имя, а не гадает. */
export type ProjectNameProblem =
  /** Пусто (или одни пробелы). */
  | 'empty'
  /** Разделитель пути при ПЕРЕИМЕНОВАНИИ: это увело бы документ из его каталога — переезд делает
   *  «Сохранить как». У копии разделитель не ошибка, а путь (NP7.3), и эта причина там не звучит. */
  | 'separator'
  /** NP7.3: путь в поле копии не от корня тома — ни буквы диска, ни `\\сервер\ресурс`, или в нём
   *  есть «.»/«..». Такой путь сервер разрешил бы от СВОЕГО текущего каталога, а не от того места,
   *  которое владелец имел в виду. */
  | 'relative-path'
  /** NP7.3: имя ПАПКИ в пути негодно (кончается точкой или пробелом, зарезервировано). */
  | 'folder-name'
  /** Символ, который Windows в имя файла не пускает. */
  | 'forbidden-char'
  /** Две точки подряд: сервер отвергает такое имя явной проверкой (project-store.ts). */
  | 'dot-dot'
  /** Имя с точки — служебный/скрытый файл, а не документ (F-0011). */
  | 'leading-dot'
  /** Точка в конце: Windows её молча срезает, а с дописанным расширением вышло бы «..». */
  | 'trailing-dot'
  /** Зарезервированное имя устройства (CON, NUL, COM1…): такой файл на Windows не создаётся. */
  | 'reserved'
  /** Длиннее предела имени файла NTFS. */
  | 'too-long'

export interface ProjectNameOk {
  readonly ok: true
  /** ИМЯ ФАЙЛА С РАСШИРЕНИЕМ — ровно то, что уходит в `newName` ручки rename и в последний
   *  сегмент `targetPath` ручки copy. */
  readonly fileName: string
}

export interface ProjectNameBad {
  readonly ok: false
  readonly problem: ProjectNameProblem
  /** Подробность для подписи: сам символ, само зарезервированное имя, сам предел. Пустая строка,
   *  когда причина не нуждается в уточнении. */
  readonly detail: string
}

export type ProjectNameCheck = ProjectNameOk | ProjectNameBad

/**
 * Набор символов, запрещённых в имени файла на Windows. КОПИЯ факта из сервера
 * (`MindWaveCore/server/local-name-rule.ts`, `WINDOWS_FORBIDDEN_NAME_CHARS` — с QF3 единственный
 * набор сервера) — он лежит в другом репозитории, поэтому связь держит не компилятор, а замок
 * `project-name-rules.test.ts`, который перечисляет набор целиком. Управляющие байты (< 0x20)
 * проверяются кодом символа, а не escape-диапазоном в литерале: литерал сделал бы исходник
 * двоичным для ripgrep (ловушка NUL-байта в server.ts).
 */
export const FORBIDDEN_NAME_CHARS: readonly string[] = ['<', '>', ':', '"', '/', '\\', '|', '?', '*']

/** Предел длины ОДНОГО имени файла у NTFS/Win32 — 255 символов UTF-16. Тот же, что у сервера
 *  (`LOCAL_NAME_MAX_LENGTH`, local-name-rule.ts); проверяется по имени С РАСШИРЕНИЕМ, как проверяет сервер. */
export const PROJECT_FILE_NAME_MAX_LENGTH = 255

// linux-macos LMX6.4 (LMX-D17): правила имени — той ОС, где лежат документы, то есть сервера. Linux и macOS запрещают
// только «/» и NUL, а длину Linux считает в байтах UTF-8 (`localFolderNameProblem` сервера). Два отказа общие для всех:
// «\» в имени документа (сервер отвергает его везде — такой путь разошёлся бы с Windows) и имя с точки.
const onWindows = (): boolean => serverPlatform() === 'win32'

const isTooLong = (aName: string): boolean =>
  (serverPlatform() === 'linux' ? new TextEncoder().encode(aName).length : aName.length) > PROJECT_FILE_NAME_MAX_LENGTH

const isForbiddenChar = (aChar: string): boolean =>
  onWindows() ? aChar.charCodeAt(0) < 0x20 || FORBIDDEN_SET.has(aChar) : aChar === '/' || aChar === '\u0000'

/**
 * Имена устройств MS-DOS, которые классический Win32 резервирует в ЛЮБОМ каталоге и с любым
 * расширением. ЗАМЕРЕНО NP7.2 на машине владельца (Windows 10.0.26200): «CON.gnaural» ложится на диск
 * обычным файлом, пятисотки нет, — так что отказ здесь не спасает от сбоя, а держит ОДНО правило с
 * сервером: с QF3 (F-0067) тот же список отвергает общее правило сервера (`localFolderNameProblem`,
 * MindWaveCore/server/local-name-rule.ts) у всех трёх ручек. У «Переименовать» и «Сохранить как» это
 * отказ 400, который форма имени покажет словами «сервер не принял имя или путь»; у «Создать папку» —
 * отказ с причиной `invalid-name`, который обозреватель покажет своими словами «Windows не допускает
 * такое имя папки» (`createFolderFailureKey` ниже). Цифра 0 включена намеренно: `COM0`/`LPT0`
 * резервируются не всеми версиями Windows, и запретить лишнее дешевле, чем объяснять, почему файл не
 * создался.
 */
export const RESERVED_DEVICE_NAMES: readonly string[] = [
  'CON', 'PRN', 'AUX', 'NUL',
  'COM0', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT0', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]

const RESERVED_SET = new Set(RESERVED_DEVICE_NAMES)
const FORBIDDEN_SET = new Set(FORBIDDEN_NAME_CHARS)

/**
 * ФОРМА ИМЕНИ, НАБРАННОГО ВЛАДЕЛЬЦЕМ.
 *
 * Обрамляющие пробелы срезаются молча — Windows их всё равно не сохранит, и отказывать за случайный
 * пробел в конце значило бы спорить с системой вместо владельца. Всё остальное — ОТКАЗ с названной
 * причиной: имя, которое мы «почти поняли», превратилось бы на диске в другое имя, чем набрали.
 *
 * ПОРЯДОК ПРОВЕРОК ОСМЫСЛЕН: разделитель назван раньше запрещённого символа (он тоже запрещённый,
 * но причина у него своя — «это не имя, а путь»), а длина последней: она про уже собранное имя
 * файла, и говорить о ней, пока имя негодно по существу, бессмысленно.
 */
export function checkProjectName(aTyped: string): ProjectNameCheck {
  const typed = aTyped.trim()
  if (typed === '') return { ok: false, problem: 'empty', detail: '' }

  if (typed.includes('/') || typed.includes('\\')) {
    return { ok: false, problem: 'separator', detail: '' }
  }

  for (const char of typed) {
    if (isForbiddenChar(char)) {
      // Управляющий байт показывать нечем — называем его кодом, а не самим собой.
      const detail = char.charCodeAt(0) < 0x20 ? `0x${char.charCodeAt(0).toString(16)}` : char
      return { ok: false, problem: 'forbidden-char', detail }
    }
  }

  if (typed.includes('..')) return { ok: false, problem: 'dot-dot', detail: '' }
  if (typed.startsWith('.')) return { ok: false, problem: 'leading-dot', detail: '' }
  // Проверяется НАБРАННОЕ, а не собранное: «имя.» с дописанным расширением стало бы «имя..gnaural»,
  // и владелец увидел бы отказ про две точки вместо отказа про точку, которую он поставил сам.
  if (onWindows() && typed.endsWith('.')) return { ok: false, problem: 'trailing-dot', detail: '' }

  const fileName = ensureGnauralExtension(typed)

  // Зарезервировано ИМЯ ДО ПЕРВОЙ ТОЧКИ, расширение не спасает — так судит и сервер (см. выше).
  const firstDot = fileName.indexOf('.')
  const base = firstDot < 0 ? fileName : fileName.slice(0, firstDot)
  if (onWindows() && RESERVED_SET.has(base.toUpperCase())) {
    return { ok: false, problem: 'reserved', detail: base }
  }

  if (isTooLong(fileName)) {
    return { ok: false, problem: 'too-long', detail: String(PROJECT_FILE_NAME_MAX_LENGTH) }
  }

  return { ok: true, fileName }
}

// --- Ветка noname / не-noname (NP-D4 + NP-D5, п.13 владельца) -----------------------------------

/** Что попросили: пункт меню «Сохранить как…» или пункт меню «Переименовать…». */
export type ProjectNameMode = 'save-as' | 'rename'

/** Какая РУЧКА при этом зовётся. Не то же самое, что режим: у noname «Переименовать» — это копия. */
export type ProjectNameOperation = 'copy' | 'rename'

export interface ProjectNamePlan {
  readonly operation: ProjectNameOperation
  /** После операции noname возвращается к заготовке (`POST /api/projects/reset-default`). */
  readonly resetNoname: boolean
}

/**
 * НА КАКУЮ РУЧКУ ЛОЖИТСЯ ПУНКТ МЕНЮ.
 *
 * Три из четырёх клеток названы решениями дословно:
 *  * NP-D4: «Сохранить как» = копия; «для noname дополнительно `reset-default`»;
 *  * NP-D5: «Для noname пункт „Переименовать“ ведёт себя как „Сохранить как“ + сброс (п.13
 *    владельца)» — то есть у noname ОБА пункта ведут в копию, и оба возвращают noname к заготовке.
 *
 * Почему у noname нельзя просто переименовать: по требованию п.6 владельца noname «всегда лежит на
 * диске … и открывается при старте программы». Переименование УВОДИТ документ — старого пути после
 * него не существует (шапка `renameProject` в сторе сервера), и следующий старт создал бы noname
 * заново, а вчерашняя работа владельца осталась бы под другим именем без его ведома.
 */
export function planProjectNameAction(aMode: ProjectNameMode, aIsNoname: boolean): ProjectNamePlan {
  if (aIsNoname) return { operation: 'copy', resetNoname: true }

  return aMode === 'save-as'
    ? { operation: 'copy', resetNoname: false }
    : { operation: 'rename', resetNoname: false }
}

// --- Арифметика путей ---------------------------------------------------------------------------

/**
 * Сверка путей «это один и тот же документ» — правило платформы сервера (server-platform.ts), тот же
 * смысл, что у серверного `projectIdentityKey`: пути приходят с разными разделителями и с разным
 * регистром буквы диска, и сравнивать их строкой нельзя.
 */
export const projectPathKey = pathIdentityKey

export const isSameProjectPath = (aLeft: string | null, aRight: string | null): boolean =>
  aLeft !== null && aRight !== null && projectPathKey(aLeft) === projectPathKey(aRight)

/** Последний сегмент пути — имя документа с расширением. */
export function projectFileName(aPath: string): string {
  const cut = Math.max(aPath.lastIndexOf('\\'), aPath.lastIndexOf('/'))
  return cut < 0 ? aPath : aPath.slice(cut + 1)
}

/** Имя документа БЕЗ `.gnaural` — то, что показывается в поле формы. Расширение снимается только
 *  своё: «my.preset.gnaural» → «my.preset», а «forest.wav» останется собой целиком. */
export function projectBaseName(aPath: string): string {
  const fileName = projectFileName(aPath)
  const lower = fileName.toLowerCase()
  return lower.endsWith('.gnaural') ? fileName.slice(0, fileName.length - '.gnaural'.length) : fileName
}

/**
 * Подставить имя файла в путь-образец, СОХРАНИВ его каталог и его разделитель.
 *
 * Своей реализации `join`/`dirname` здесь нет намеренно: `node:path` в браузере не живёт, а
 * самодельная склейка через выбранный разделитель ломается ровно там, где ломался серверный
 * realpath — на корне тома (память «Async realpath strips drive-root sep»: «D:\» и «D:» это разные
 * вещи). Подстановка последнего сегмента этой ямы не знает вовсе: что было слева от последнего
 * разделителя, то и остаётся, включая сам разделитель.
 */
export function replaceFileName(aTemplatePath: string, aFileName: string): string {
  const cut = Math.max(aTemplatePath.lastIndexOf('\\'), aTemplatePath.lastIndexOf('/'))
  return cut < 0 ? aFileName : `${aTemplatePath.slice(0, cut + 1)}${aFileName}`
}

/**
 * NP-D1: «„Сохранить как“ по умолчанию предлагает тот же каталог `documents/`». Путь этого каталога
 * клиент знает ровно из одного места — из ответа `create-default`, который стор старта (NP3.2)
 * положил в `defaultProjectPath`. Когда его нет (старый сервер, отказ сети на старте), образцом
 * становится САМ ТЕКУЩИЙ ДОКУМЕНТ: сохранить копию рядом с оригиналом — понятное поведение, а
 * выдумать абсолютный путь клиенту не из чего.
 */
export function resolveCopyTemplatePath(aDefaultProjectPath: string | null, aCurrentPath: string): string {
  return aDefaultProjectPath === null || aDefaultProjectPath.trim() === '' ? aCurrentPath : aDefaultProjectPath
}

// --- Папка копии и полный путь в поле (NP7.3, NP-D26) -------------------------------------------
//
// Решение владельца NP-D26 дословно: «Слева от имени текщей папки нужна кнопка для выбора папки,
// если пользователь захочет выбрать другую, то он должен это суметь сделать». С ним же — отказ,
// найденный владельцем: «Невозможно сохранить проект, указав имя файла
// C:\Users\1\AppData\Local\KKSoundCore\documents\noname1.gnaural — Имя не может содержать
// разделители пути». Значит у копии два равноправных способа сказать «куда»: кнопка (штатный
// обозреватель) и полный путь прямо в поле. Оба сходятся в ОДНУ пару «папка + имя файла», и
// правило этой пары живёт здесь, а не в форме: его же зовёт стор на подтверждении.

const lastSeparatorIndex = (aPath: string): number => Math.max(aPath.lastIndexOf('\\'), aPath.lastIndexOf('/'))

/**
 * Каталог документа: всё слева от последнего разделителя — И сам разделитель, если это корень тома.
 * «D:\x.gnaural» → «D:\», а не «D:»: «D:» на Windows значит «текущий каталог диска D», это другое
 * место (память «Async realpath strips drive-root sep»). Без разделителя — пустая строка.
 */
export function projectDirectory(aPath: string): string {
  const cut = lastSeparatorIndex(aPath)
  if (cut < 0) return ''
  const head = aPath.slice(0, cut)

  return head === '' || /^[A-Za-z]:$/.test(head) ? aPath.slice(0, cut + 1) : head
}

/** Склеить папку и имя файла. Разделитель — тот, которым записана папка; корень тома («D:\») свой
 *  разделитель уже несёт, второй к нему не добавляется. */
export function joinProjectPath(aDirectory: string, aFileName: string): string {
  if (aDirectory === '') return aFileName
  if (/[\\/]$/.test(aDirectory)) return `${aDirectory}${aFileName}`
  const separator = !onWindows() || (aDirectory.includes('/') && !aDirectory.includes('\\')) ? '/' : '\\'

  return `${aDirectory}${separator}${aFileName}`
}

export type ProjectDirectoryCheck = { readonly ok: true; readonly directory: string } | ProjectNameBad

/**
 * ПАПКА ИЗ ПУТИ, НАБРАННОГО ИЛИ ВЫБРАННОГО. Годна только абсолютная: от буквы диска («D:\…») или от
 * сетевого ресурса («\\сервер\ресурс\…»). Относительную сервер разрешил бы от СВОЕГО текущего
 * каталога (`requireCopyTargetPath` её и не пускает — «targetPath must be an absolute path»), а
 * путь от корня без буквы («\папка») — от текущего диска сервера: оба не то место, куда владелец
 * сохраняет. «.» и «..» отвергаются по той же причине: «D:\a\..\b» — это «D:\b», и итоговый путь
 * под кнопкой расходился бы с тем, что лежит на диске.
 *
 * Сегменты проверяются теми же правилами Windows, что и имя: запрещённый символ, хвостовые точка
 * или пробел (Windows их молча срезает, и папка на диске звалась бы иначе, чем в `source.path`),
 * зарезервированное имя устройства. Результат нормализован: разделитель «\», без повторов, без
 * хвостового разделителя — кроме корня тома.
 *
 * Документы сервера на Linux и macOS (LMX-D17): годна папка от «/», разделитель один — «/», правила
 * сегмента — той ОС.
 */
export function parseProjectDirectory(aDirectory: string): ProjectDirectoryCheck {
  const text = aDirectory.trim()
  if (!onWindows()) {
    if (!text.startsWith('/')) return { ok: false, problem: 'relative-path', detail: '' }
    const segments = text.split('/').filter((aSegment) => aSegment !== '')
    const bad = segmentsProblem(segments)
    return bad ?? { ok: true, directory: `/${segments.join('/')}` }
  }

  const drive = /^([A-Za-z]):[\\/]+/.exec(text)
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)[\\/]*/.exec(text)

  let root: string
  let rest: string
  if (drive !== null) {
    root = `${drive[1]}:\\`
    rest = text.slice(drive[0].length)
  } else if (unc !== null) {
    root = `\\\\${unc[1]}\\${unc[2]}`
    rest = text.slice(unc[0].length)
  } else {
    return { ok: false, problem: 'relative-path', detail: '' }
  }

  const segments = rest.split(/[\\/]+/).filter((aSegment) => aSegment !== '')
  const bad = segmentsProblem(segments)
  if (bad !== null) return bad

  if (segments.length === 0) return { ok: true, directory: root }

  return { ok: true, directory: `${root.endsWith('\\') ? root : `${root}\\`}${segments.join('\\')}` }
}

const segmentsProblem = (aSegments: readonly string[]): ProjectNameBad | null => {
  for (const segment of aSegments) {
    if (segment === '.' || segment === '..') return { ok: false, problem: 'relative-path', detail: '' }
    const bad = folderSegmentProblem(segment)
    if (bad !== null) return bad
  }
  return null
}

/**
 * ОДНО ИМЯ ПАПКИ по правилам Windows — то самое правило, которым `parseProjectDirectory` проверяет
 * каждый сегмент пути (NP7.3), вынесенное, чтобы им же судила форма «Создать папку» (NP7.16): у одного
 * вопроса «годится ли это имя папки» в программе одна правда. Запрещённый или управляющий символ —
 * своя причина с самим символом; точка или пробел в конце и имя устройства — `folder-name`.
 */
function folderSegmentProblem(aSegment: string): ProjectNameBad | null {
  for (const char of aSegment) {
    if (isForbiddenChar(char)) {
      const detail = char.charCodeAt(0) < 0x20 ? `0x${char.charCodeAt(0).toString(16)}` : char
      return { ok: false, problem: 'forbidden-char', detail }
    }
  }
  if (aSegment === '.' || aSegment === '..') return { ok: false, problem: 'folder-name', detail: aSegment }
  if (!onWindows()) return null

  const firstDot = aSegment.indexOf('.')
  const base = firstDot < 0 ? aSegment : aSegment.slice(0, firstDot)
  if (aSegment.endsWith('.') || aSegment.endsWith(' ') || RESERVED_SET.has(base.toUpperCase())) {
    return { ok: false, problem: 'folder-name', detail: aSegment }
  }

  return null
}

// --- «Создать папку» в выборе папки (NP7.16, NP-D47) --------------------------------------------

/** Предел одного имени у NTFS/Win32 — тот же, что у имени файла (и тот же, что у сервера). */
export const FOLDER_NAME_MAX_LENGTH = PROJECT_FILE_NAME_MAX_LENGTH

export type FolderNameCheck = { readonly ok: true; readonly name: string } | ProjectNameBad

/**
 * ИМЯ НОВОЙ ПАПКИ, НАБРАННОЕ ВЛАДЕЛЬЦЕМ. Обрамляющие пробелы срезаются молча — тот же довод, что у
 * `checkProjectName`: Windows их не сохранит, а спорить за случайный пробел значило бы спорить с
 * системой. Дальше — правило сегмента пути (`folderSegmentProblem`): разделитель здесь — просто
 * запрещённый символ (папка создаётся ОДНА, в открытой папке, а не по пути), «.» и «..» — имя,
 * кончающееся точкой. Точка в НАЧАЛЕ папке разрешена (у файла проекта — нет, F-0011): «.git» —
 * обычная папка Windows.
 *
 * Сервер проверяет то же самое сам (`localFolderNameProblem` в MindWaveCore/server/local-name-rule.ts):
 * замерено, что mkdir у Bun на Windows СОЗДАЁТ «CON» и «имя.» буквально. Здесь правило нужно, чтобы
 * владелец прочёл причину до нажатия, а не после.
 */
export function checkFolderName(aTyped: string): FolderNameCheck {
  const name = aTyped.trim()
  if (name === '') return { ok: false, problem: 'empty', detail: '' }

  const bad = folderSegmentProblem(name)
  if (bad !== null) return bad

  if (isTooLong(name)) {
    return { ok: false, problem: 'too-long', detail: String(FOLDER_NAME_MAX_LENGTH) }
  }

  return { ok: true, name }
}

/** Ключ подписи для негодного имени ПАПКИ. Причины те же, что у имени проекта, но подписи
 *  «Введите имя проекта» и «Имя файла длиннее…» папке не подходят — у них свои ключи; символ и
 *  хвост/устройство говорят «файла или папки» и «папки» и переиспользуются как есть. */
export function folderNameProblemKey(aProblem: ProjectNameProblem): string {
  switch (aProblem) {
    case 'empty': return 'fsBrowser.newFolderErrorEmpty'
    case 'too-long': return 'fsBrowser.newFolderErrorTooLong'
    case 'forbidden-char': return 'audio.projectNameErrorForbiddenChar'
    default: return 'audio.projectNameErrorFolderName'
  }
}

/**
 * ПРИЧИНА ОТКАЗА «Создать папку» → ключ подписи. Сырого текста сервера в подписи нет ни в одной
 * ветке (тот же довод, что у отказов ручек проекта выше, NP7.3): сервер только РАЗЛИЧАЕТ причину
 * своим `reason`, слова берутся из локали. Отдельной функцией, а не картой в компоненте: набор
 * причин задан типом, и `vue-tsc` не соберёт ветку, забытую при добавлении новой.
 */
export function createFolderFailureKey(aFailure: FsCreateFolderFailure): string {
  switch (aFailure) {
    case 'invalid-name': return 'fsBrowser.newFolderReasonInvalidName'
    case 'invalid-path': return 'fsBrowser.newFolderReasonInvalidPath'
    case 'exists': return 'fsBrowser.newFolderReasonExists'
    case 'access': return 'fsBrowser.newFolderReasonAccess'
    case 'parent-missing': return 'fsBrowser.newFolderReasonParentMissing'
    case 'unavailable': return 'fsBrowser.newFolderReasonUnavailable'
    case 'route-missing': return 'fsBrowser.newFolderReasonRouteMissing'
    case 'network': return 'fsBrowser.newFolderReasonNetwork'
    case 'other': return 'fsBrowser.newFolderReasonOther'
  }
}

/** Проводник («Копировать как путь») берёт путь в двойные кавычки; кавычка — запрещённый символ, и
 *  вставленный оттуда путь отвергался бы за символ, которого владелец не набирал. */
const unquote = (aText: string): string => {
  const text = aText.trim()
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1).trim() : text
}

/** Имя из набранного — всё после последнего разделителя. Нужна форме: когда папку выбрали кнопкой,
 *  папка из поля уступает ей, и в поле остаётся только имя. */
export function typedNamePart(aTyped: string): string {
  const typed = unquote(aTyped)
  const cut = lastSeparatorIndex(typed)

  return cut < 0 ? aTyped : typed.slice(cut + 1)
}

export interface ProjectTargetOk {
  readonly ok: true
  /** Имя файла с расширением — `newName` ручки rename. */
  readonly fileName: string
  /** Папка, куда ляжет документ: набранная в поле, иначе выбранная кнопкой / предложенная. */
  readonly directory: string
  /** Абсолютный путь — `targetPath` ручки copy. У переименования — путь после переименования. */
  readonly path: string
}

export interface ProjectTargetBad extends ProjectNameBad {
  /** Папка, которую форма показывает и при негодном имени: набранная, если её удалось разобрать. */
  readonly directory: string
}

export type ProjectTargetCheck = ProjectTargetOk | ProjectTargetBad

/**
 * НАБРАННОЕ В ПОЛЕ → ПАПКА + ИМЯ ФАЙЛА. Единственное правило формы и стора (NP7.3).
 *
 *  * Без разделителя — это имя; папка — `aFolder` (выбранная кнопкой, по умолчанию `documents/`
 *    по NP-D1).
 *  * С разделителем у КОПИИ — это путь: папка из него (как если бы её выбрали кнопкой), имя — его
 *    последний сегмент, и к имени применяются ВСЕ прежние правила `checkProjectName`.
 *  * У ПЕРЕИМЕНОВАНИЯ разделитель по-прежнему отказ: оно переименовывает на месте (NP-D5), папку
 *    сменить не может, и путь в поле значил бы обещание, которого ручка не выполнит.
 */
export function checkProjectTarget(
  aTyped: string,
  aFolder: string,
  aOperation: ProjectNameOperation,
): ProjectTargetCheck {
  const typed = unquote(aTyped)
  const cut = lastSeparatorIndex(typed)

  if (cut < 0 || aOperation === 'rename') {
    const name = checkProjectName(typed)
    return name.ok
      ? { ok: true, fileName: name.fileName, directory: aFolder, path: joinProjectPath(aFolder, name.fileName) }
      : { ...name, directory: aFolder }
  }

  const folder = parseProjectDirectory(typed.slice(0, cut + 1))
  if (!folder.ok) return { ...folder, directory: aFolder }

  const name = checkProjectName(typed.slice(cut + 1))
  return name.ok
    ? { ok: true, fileName: name.fileName, directory: folder.directory, path: joinProjectPath(folder.directory, name.fileName) }
    : { ...name, directory: folder.directory }
}

// --- Разбор отказа ручки ------------------------------------------------------------------------

/**
 * Пара ключей подписи: ЧТО не вышло (операция) и ПОЧЕМУ (вид отказа). Разделены нарочно —
 * `describeProjectApiFailure` (project-api.ts) отдаёт вид отказа, но текстов не знает и не должен:
 * «не удалось переименовать» ≠ «не удалось сохранить копию», а причина у них общая.
 */
export interface ProjectNameFailureNotice {
  /** QF12: «…NoAnswer» — исход неизвестен (неидемпотентная операция без ответа); фраза без «не удалось». */
  readonly titleKey:
    | 'audio.projectNameCopyFailed'
    | 'audio.projectNameRenameFailed'
    | 'audio.projectNameCopyNoAnswer'
    | 'audio.projectNameRenameNoAnswer'
  readonly reasonKey: string
  readonly params: Readonly<Record<string, string>>
}

/** ПОЧЕМУ ручка отказала — ключ подписи и её подстановки, БЕЗ упоминания операции. */
export interface ProjectApiFailureReason {
  readonly reasonKey: string
  readonly params: Readonly<Record<string, string>>
}

/**
 * NP7.3 — СЫРОГО ТЕКСТА СЕРВЕРА В ПОДПИСИ НЕТ НИ В ОДНОЙ ВЕТКЕ. Отказ, найденный владельцем
 * дословно: «сообщение на двух языках: Не удалось сохранить копию проекта: имя уже занято (Cannot
 * copy a project onto itself: noname.gnaural)». Сервер пишет по-английски и технически (так у всего
 * стора), а до NP7.3 его текст подставлялся в русскую фразу в четырёх ветках из семи. Теперь он
 * только РАЗЛИЧАЕТ причину — тем же приёмом, каким раньше различался один EXDEV, — а слова берутся
 * из локали. Сам текст не теряется: стор кладёт его в консоль (`[project-name] отказ ручки …`).
 *
 * Сетевой сбой тоже без текста, и это решение, а не недосмотр: там не сервер, а сам браузер
 * («Failed to fetch», «Unable to connect…») — такой же английский и ещё менее полезный владельцу,
 * чем серверный; действие у него одно — проверить, что программа запущена, и повторить.
 *
 * Различение по тексту держится на фразах `project-store.ts` (MindWaveCore/server) — они
 * перечислены в замке `project-name-rules.test.ts` дословно, чтобы правка текста на сервере
 * покраснела здесь, а не превратилась молча в общую причину.
 */
const conflictReason = (aMessage: string): ProjectApiFailureReason => {
  // `assertSameVolume`/`mapRenameError` пишут в сообщение EXDEV — это не «занято», а другой том.
  if (/EXDEV/.test(aMessage)) return { reasonKey: 'audio.projectNameReasonCrossVolume', params: {} }
  // «Cannot copy a project onto itself» / «Cannot rename a project onto itself» — тот же файл.
  if (/onto itself/i.test(aMessage)) return { reasonKey: 'audio.projectNameReasonSelf', params: {} }
  // `rethrowAsBusyConflict`: «… is held by another process (EPERM) — stop playback and retry». У
  // переименования и «Очистить» это и правда держатель: Windows отвечает EPERM/EACCES на rename и rm
  // открытого файла. У КОПИИ — не так, см. `describeProjectNameFailure`.
  if (/held by another process/i.test(aMessage)) return { reasonKey: 'audio.projectNameReasonBusy', params: {} }
  // «a project folder for this file/name already exists» и «a folder already exists at» (папка
  // проекта) — занята не цель, а место её проекта: остаток прежнего проекта с тем же именем.
  if (/folder (for this \w+ )?already exists/i.test(aMessage)) {
    return { reasonKey: 'audio.projectNameReasonProjectFolderExists', params: {} }
  }
  // «Cannot save a copy: a file already exists at …» / «Cannot rename: a file already exists at …».
  if (/already exists/i.test(aMessage)) return { reasonKey: 'audio.projectNameReasonExists', params: {} }

  return { reasonKey: 'audio.projectNameReasonConflict', params: {} }
}

/** Код ошибки файловой системы в тексте отказа: `E` и хотя бы две заглавные — коды libuv бывают
 *  короткими (EIO). Без флага `g`, поэтому `test`/`exec` не хранят `lastIndex`. Одна регулярка на
 *  оба разбора — форму имени и вкладку Настроек (QF9). */
export const FS_ERROR_CODE_RE = /\b(E[A-Z]{2,})\b/

/**
 * Ошибки ФАЙЛОВОЙ СИСТЕМЫ, которые сервер не завернул в свой отказ: голый `fs`-сбой доезжает до
 * клиента пятисоткой со своим текстом («ENOENT: no such file or directory, mkdir 'Z:\'»). Именно
 * сюда приходят «путь на несуществующий диск» и «запись туда, куда нельзя» при полном пути в поле.
 * Код ошибки — единственная часть такого текста, пригодная для различения, и единственная, которую
 * не стыдно показать: это не английская фраза, а имя, по которому ищут.
 *
 * QF9 (F-0074): экспортирован для вкладки Настроек — сбой переноса проектов в новую папку
 * (`copyProjectsTree`) приходит оттуда голым `fs`-текстом под 400, и причина у него та же.
 */
export const fileSystemReason = (aMessage: string): ProjectApiFailureReason => {
  const code = FS_ERROR_CODE_RE.exec(aMessage)?.[1]
  switch (code) {
    case undefined:
      return { reasonKey: 'audio.projectNameReasonOther', params: {} }
    case 'ENOENT':
      return { reasonKey: 'audio.projectNameReasonNotFound', params: {} }
    case 'ENOTDIR':
      return { reasonKey: 'audio.projectNameReasonNotFolder', params: {} }
    case 'EEXIST':
      return { reasonKey: 'audio.projectNameReasonExists', params: {} }
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return { reasonKey: 'audio.projectNameReasonAccess', params: {} }
    case 'EBUSY':
      return { reasonKey: 'audio.projectNameReasonBusy', params: {} }
    case 'ENOSPC':
      return { reasonKey: 'audio.projectNameReasonNoSpace', params: {} }
    case 'ENAMETOOLONG':
      return { reasonKey: 'audio.projectNameReasonPathTooLong', params: {} }
    default:
      return { reasonKey: 'audio.projectNameReasonOtherCode', params: { code } }
  }
}

/**
 * ВИД ОТКАЗА → ПРИЧИНА СЛОВАМИ. Отделено от `describeProjectNameFailure` на NP3.3: причина отказа
 * у ручек проектов ОДНА И ТА ЖЕ («старый сервер», «занято», «проекта нет», «сервер не ответил»), а
 * названий операций много — «не удалось переименовать», «не удалось сохранить копию», «не удалось
 * очистить noname». Диалог NP3.3 берёт отсюда те же подписи со СВОИМ заголовком, и второго
 * разбора `ProjectApiFailure` в программе не заводится (та же причина, по которой сам разбор свели
 * в один `describeProjectApiFailure`, F-0024).
 */
export function describeProjectApiFailureReason(aFailure: ProjectApiFailure): ProjectApiFailureReason {
  switch (aFailure.kind) {
    case 'route-missing':
      // Ручки нет на этом сервере — «обновите программу», а не «проект сломан» (NP2.4).
      return { reasonKey: 'audio.projectNameReasonRouteMissing', params: {} }
    case 'conflict':
      return conflictReason(aFailure.message)
    case 'gone':
      return { reasonKey: 'audio.projectNameReasonGone', params: {} }
    case 'bad-request':
      // Форма проверяет имя и путь раньше сервера; сюда доезжает только расхождение их правил, и
      // английская подробность сервера владельцу его не объяснит — она уходит в консоль.
      return { reasonKey: 'audio.projectNameReasonBadRequest', params: {} }
    case 'network':
      // QF12 (F-0080): неидемпотентный запрос без ответа не повторялся, и выполнил ли его сервер,
      // неизвестно — «повторите» тут было бы советом повторить, возможно, уже сделанное.
      return aFailure.outcomeUnknown === true
        ? { reasonKey: 'audio.projectNameReasonNoAnswer', params: {} }
        : { reasonKey: 'audio.projectNameReasonNetwork', params: {} }
    default:
      return fileSystemReason(aFailure.message)
  }
}

export function describeProjectNameFailure(
  aFailure: ProjectApiFailure,
  aOperation: ProjectNameOperation,
): ProjectNameFailureNotice {
  // QF12 (F-0080, замечание 1 критика): ответа нет, а копия и переименование неидемпотентны и не
  // повторялись — исход НЕИЗВЕСТЕН. Заголовок «не удалось…» утверждал бы отказ, которого могло не быть
  // (копия ложится позже срока); у такого исхода своя фраза на действие, и она не утверждает ни отказа,
  // ни успеха. Причина в ней не подставляется: что сказать, фраза знает сама.
  if (aFailure.kind === 'network' && aFailure.outcomeUnknown === true) {
    return {
      titleKey: aOperation === 'copy' ? 'audio.projectNameCopyNoAnswer' : 'audio.projectNameRenameNoAnswer',
      reasonKey: 'audio.projectNameReasonNoAnswer',
      params: {},
    }
  }

  const titleKey = aOperation === 'copy' ? 'audio.projectNameCopyFailed' : 'audio.projectNameRenameFailed'
  const reason = describeProjectApiFailureReason(aFailure)

  // «Тот же файл» у копии лечится другим именем ИЛИ другой папкой, а у переименования папки нет —
  // там это просто «имя не изменилось». Совет, который нельзя выполнить, хуже отсутствия совета.
  if (reason.reasonKey === 'audio.projectNameReasonSelf' && aOperation === 'rename') {
    return { titleKey, reasonKey: 'audio.projectNameReasonSameName', params: {} }
  }

  // КОПИЯ пишет НОВЫЙ файл в папку назначения — держать его некому, и EPERM/EACCES под тем же 409
  // «held by another process» значит «туда писать нельзя». В том числе — ЗАМЕРЕНО пробой NP7.3 на
  // Bun 1.3: `mkdir(…, { recursive: true })` на несуществующий диск отвечает не ENOENT, а
  // «EPERM: operation not permitted, mkdir '\'», и отличить «нет диска» от «нет прав» по ответу
  // сервера нельзя. Поэтому подпись называет обе причины, а не угадывает одну.
  if (aOperation === 'copy' && reason.reasonKey === 'audio.projectNameReasonBusy' && /\b(EACCES|EPERM)\b/.test(aFailure.message)) {
    return { titleKey, reasonKey: 'audio.projectNameReasonAccess', params: {} }
  }

  return { titleKey, ...reason }
}

/** QF12: где сброс noname отказал — у каждого места свой заголовок (а причина общая). */
export type NonameClearContext =
  /** «Очистить» формы «Новый» и плашка AudioPage. */
  | 'clear'
  /** «Сохранить как» из формы «Новый»: копия легла, очистка — нет (AudioPage). */
  | 'saved-as-copy'
  /** «Сохранить как» самого noname из меню: копия легла, возврат noname к заготовке — нет (AudioPage). */
  | 'copy-reset'

const NONAME_CLEAR_TITLES = {
  clear: { failed: 'audio.projectNewClearFailed', noAnswer: 'audio.projectNewClearNoAnswer' },
  'saved-as-copy': { failed: 'audio.projectNewSavedAsCopyClearFailed', noAnswer: 'audio.projectNewSavedAsCopyClearNoAnswer' },
  'copy-reset': { failed: 'audio.projectNameNonameResetFailed', noAnswer: 'audio.projectNameNonameResetNoAnswer' },
} as const

/**
 * QF12 (F-0080): отказ сброса noname (reset-default) — заголовок и причина. Сброс неидемпотентен и без ответа
 * не повторяется: тогда исход неизвестен, и «не удалось очистить noname» было бы неправдой о, возможно,
 * состоявшемся сбросе — своя фраза, как у копии (замечание 1 критика). Иначе — прежний заголовок места с
 * общей причиной (NP3.3). Рендер: `t(titleKey, { reason: t(reasonKey, params), …подстановки места })`.
 */
export function describeProjectClearFailure(aFailure: ProjectApiFailure, aContext: NonameClearContext = 'clear'): {
  readonly titleKey: (typeof NONAME_CLEAR_TITLES)[NonameClearContext]['failed' | 'noAnswer']
  readonly reasonKey: string
  readonly params: Readonly<Record<string, string>>
} {
  const titles = NONAME_CLEAR_TITLES[aContext]
  if (aFailure.kind === 'network' && aFailure.outcomeUnknown === true) {
    return { titleKey: titles.noAnswer, reasonKey: 'audio.projectNameReasonNoAnswer', params: {} }
  }
  return { titleKey: titles.failed, ...describeProjectApiFailureReason(aFailure) }
}

/** Ключ подписи для негодного имени. Отдельной функцией, а не картой в компоненте: набор причин
 *  задан типом, и `vue-tsc` откажется собирать ветку, забытую при добавлении новой причины. */
export function projectNameProblemKey(aProblem: ProjectNameProblem): string {
  switch (aProblem) {
    case 'empty': return 'audio.projectNameErrorEmpty'
    case 'separator': return 'audio.projectNameErrorSeparator'
    case 'relative-path': return 'audio.projectNameErrorRelativePath'
    case 'folder-name': return 'audio.projectNameErrorFolderName'
    case 'forbidden-char': return 'audio.projectNameErrorForbiddenChar'
    case 'dot-dot': return 'audio.projectNameErrorDotDot'
    case 'leading-dot': return 'audio.projectNameErrorLeadingDot'
    case 'trailing-dot': return 'audio.projectNameErrorTrailingDot'
    case 'reserved': return 'audio.projectNameErrorReserved'
    case 'too-long': return 'audio.projectNameErrorTooLong'
  }
}
