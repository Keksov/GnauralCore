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

/** Что именно не так с набранным именем. Отдельные значения, а не «негодно»: подпись обязана
 *  назвать причину — владелец правит имя, а не гадает. */
export type ProjectNameProblem =
  /** Пусто (или одни пробелы). */
  | 'empty'
  /** Разделитель пути: это увело бы документ из его каталога — переезд делает «Сохранить как». */
  | 'separator'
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
 * (`MindWaveCore/server/project-store.ts:57`, `SLUG_FORBIDDEN_CHARS`) — там константа не
 * экспортирована, да и лежит в другом репозитории, поэтому связь держит не компилятор, а замок
 * `project-name-rules.test.ts`, который перечисляет набор целиком. Управляющие байты (< 0x20)
 * проверяются кодом символа, а не escape-диапазоном в литерале: литерал сделал бы исходник
 * двоичным для ripgrep (ловушка NUL-байта в server.ts).
 */
export const FORBIDDEN_NAME_CHARS: readonly string[] = ['<', '>', ':', '"', '/', '\\', '|', '?', '*']

/** Предел длины ОДНОГО имени файла у NTFS/Win32 — 255 символов UTF-16. Тот же, что у сервера
 *  (`NTFS_FILE_NAME_MAX_LENGTH`); проверяется по имени С РАСШИРЕНИЕМ, как проверяет сервер. */
export const PROJECT_FILE_NAME_MAX_LENGTH = 255

/**
 * Имена устройств MS-DOS, которые Windows резервирует в ЛЮБОМ каталоге и с любым расширением:
 * «CON.gnaural» — это по-прежнему консоль, а не файл. Сервер их НЕ проверяет (в
 * `requireRenameFileName` такой ветки нет — проверено по коду), поэтому без этой проверки владелец
 * получил бы вместо внятного отказа пятисотку из середины `fs.rename`. Цифра 0 включена намеренно:
 * `COM0`/`LPT0` резервируются не всеми версиями Windows, и запретить лишнее здесь дешевле, чем
 * объяснять, почему файл не создался.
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
    if (char.charCodeAt(0) < 0x20 || FORBIDDEN_SET.has(char)) {
      // Управляющий байт показывать нечем — называем его кодом, а не самим собой.
      const detail = char.charCodeAt(0) < 0x20 ? `0x${char.charCodeAt(0).toString(16)}` : char
      return { ok: false, problem: 'forbidden-char', detail }
    }
  }

  if (typed.includes('..')) return { ok: false, problem: 'dot-dot', detail: '' }
  if (typed.startsWith('.')) return { ok: false, problem: 'leading-dot', detail: '' }
  // Проверяется НАБРАННОЕ, а не собранное: «имя.» с дописанным расширением стало бы «имя..gnaural»,
  // и владелец увидел бы отказ про две точки вместо отказа про точку, которую он поставил сам.
  if (typed.endsWith('.')) return { ok: false, problem: 'trailing-dot', detail: '' }

  const fileName = ensureGnauralExtension(typed)

  // Зарезервировано ИМЯ ДО ПЕРВОЙ ТОЧКИ: Windows смотрит именно на него, расширение ей безразлично.
  const firstDot = fileName.indexOf('.')
  const base = firstDot < 0 ? fileName : fileName.slice(0, firstDot)
  if (RESERVED_SET.has(base.toUpperCase())) {
    return { ok: false, problem: 'reserved', detail: base }
  }

  if (fileName.length > PROJECT_FILE_NAME_MAX_LENGTH) {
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
 * Сверка путей «это один и тот же документ». Та же нормализация, что у `pathKey` в
 * `composables/use-project.ts:49` (там она не экспортирована) и тот же смысл, что у серверного
 * `projectIdentityKey` (свёртка регистра): пути приходят с разными разделителями и с разным
 * регистром буквы диска, и сравнивать их строкой нельзя.
 */
export const projectPathKey = (aPath: string): string => aPath.replace(/\//g, '\\').toLowerCase()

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

// --- Разбор отказа ручки ------------------------------------------------------------------------

/**
 * Пара ключей подписи: ЧТО не вышло (операция) и ПОЧЕМУ (вид отказа). Разделены нарочно —
 * `describeProjectApiFailure` (project-api.ts) отдаёт вид отказа, но текстов не знает и не должен:
 * «не удалось переименовать» ≠ «не удалось сохранить копию», а причина у них общая.
 */
export interface ProjectNameFailureNotice {
  readonly titleKey: 'audio.projectNameCopyFailed' | 'audio.projectNameRenameFailed'
  readonly reasonKey: string
  readonly params: Readonly<Record<string, string>>
}

/** Сервер отвечает 409 и на занятое имя, и на попытку переехать на другой том. Различает их только
 *  текст: `assertSameVolume`/`mapRenameError` пишут в сообщение EXDEV (project-store.ts:342/:358). */
const isCrossVolumeMessage = (aMessage: string): boolean => /EXDEV/i.test(aMessage)

/** ПОЧЕМУ ручка отказала — ключ подписи и её подстановки, БЕЗ упоминания операции. */
export interface ProjectApiFailureReason {
  readonly reasonKey: string
  readonly params: Readonly<Record<string, string>>
}

/**
 * ВИД ОТКАЗА → ПРИЧИНА СЛОВАМИ. Отделено от `describeProjectNameFailure` на NP3.3: причина отказа
 * у ручек проектов ОДНА И ТА ЖЕ («старый сервер», «занято», «проекта нет», «сервер не ответил»), а
 * названий операций много — «не удалось переименовать», «не удалось сохранить копию», «не удалось
 * очистить noname». Диалог NP3.3 берёт отсюда те же семь подписей со СВОИМ заголовком, и второго
 * разбора `ProjectApiFailure` в программе не заводится (та же причина, по которой сам разбор свели
 * в один `describeProjectApiFailure`, F-0024).
 */
export function describeProjectApiFailureReason(aFailure: ProjectApiFailure): ProjectApiFailureReason {
  const params = { message: aFailure.message }

  switch (aFailure.kind) {
    case 'route-missing':
      // Ручки нет на этом сервере — «обновите программу», а не «проект сломан» (NP2.4).
      return { reasonKey: 'audio.projectNameReasonRouteMissing', params: {} }
    case 'conflict':
      return isCrossVolumeMessage(aFailure.message)
        ? { reasonKey: 'audio.projectNameReasonCrossVolume', params: {} }
        : { reasonKey: 'audio.projectNameReasonConflict', params }
    case 'gone':
      return { reasonKey: 'audio.projectNameReasonGone', params: {} }
    case 'bad-request':
      return { reasonKey: 'audio.projectNameReasonBadRequest', params }
    case 'network':
      return { reasonKey: 'audio.projectNameReasonNetwork', params }
    default:
      return { reasonKey: 'audio.projectNameReasonOther', params }
  }
}

export function describeProjectNameFailure(
  aFailure: ProjectApiFailure,
  aOperation: ProjectNameOperation,
): ProjectNameFailureNotice {
  const titleKey = aOperation === 'copy' ? 'audio.projectNameCopyFailed' : 'audio.projectNameRenameFailed'

  return { titleKey, ...describeProjectApiFailureReason(aFailure) }
}

/** Ключ подписи для негодного имени. Отдельной функцией, а не картой в компоненте: набор причин
 *  задан типом, и `vue-tsc` откажется собирать ветку, забытую при добавлении новой причины. */
export function projectNameProblemKey(aProblem: ProjectNameProblem): string {
  switch (aProblem) {
    case 'empty': return 'audio.projectNameErrorEmpty'
    case 'separator': return 'audio.projectNameErrorSeparator'
    case 'forbidden-char': return 'audio.projectNameErrorForbiddenChar'
    case 'dot-dot': return 'audio.projectNameErrorDotDot'
    case 'leading-dot': return 'audio.projectNameErrorLeadingDot'
    case 'trailing-dot': return 'audio.projectNameErrorTrailingDot'
    case 'reserved': return 'audio.projectNameErrorReserved'
    case 'too-long': return 'audio.projectNameErrorTooLong'
  }
}
