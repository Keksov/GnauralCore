// QF1 (F-0070, решение QF-D1) — ПРАВИЛО повтора записи документа, отдельно от слоя дорожек.
//
// Что случилось. Автозапись noname упала `EPERM` на rename временного файла поверх документа и не
// повторялась 18 с: таймера повтора у записи не было вовсе, отказ ждал СЛЕДУЮЩЕЙ правки, а её не
// было — правка дошла до диска только при выходе. Сервер пишет атомарно (временный файл рядом →
// проверка движком → rename поверх), и на Windows rename поверх документа отказывает, пока документ
// открыт КЕМ УГОДНО — замерено (QF1, bun 1.3.13): держатель цели с любым FileShare, даже с Delete, и
// даже `open('r')` в том же процессе дают EPERM; держатель временного файла без FILE_SHARE_DELETE —
// EBUSY. Атрибут «только чтение» у документа даёт тот же EPERM, что и держатель: по коду ошибки
// клиент «занят» и «нельзя навсегда» НЕ различает (различить может только сервер — по stat).
//
// Решение владельца дословно (QF-D1, «Повторы + плашка (Recommended)»): «молча повторять с растущей
// паузой (доли секунды → несколько секунд); если файл занят дольше нескольких секунд — плашка «Файл
// занят другой программой — правки пока не записаны, повторяю…», повторы продолжаются; после успеха
// плашка уходит.»
//
// Числа и почему они такие:
//   * занят: 250 мс → удвоение → потолок 5 с. Первая пауза равна дебаунсу автозаписи
//     (UNDO_PUT_DEBOUNCE_MS): короче её повтор не нужен — он не короче следующей правки. Потолок 5 с —
//     «несколько секунд» владельца; попытка стоит одного чтения документа и одного запуска движка на
//     проверку, так что повтор раз в 5 с можно держать сколько угодно долго.
//   * плашка «занят» — когда отказ случился спустя 3 с и больше от ПЕРВОГО отказа серии. Мгновенные
//     держатели (чтение файла другим процессом, проверка антивирусом) отпускают за доли секунды: за
//     первые три повтора (0,25 + 0,5 + 1 с) их серия кончается молча, как и просил владелец. Держатель,
//     переживший 3 с, — это уже программа, которая держит файл открытым, и о нём надо сказать.
//     Плашка встаёт на ОТКАЗЕ, а не по таймеру: так она не мигает, если запись лишь вот-вот пройдёт.
//   * прочие отказы (сервер не отвечает, документ пропал, движок отверг содержимое): плашка СРАЗУ, с
//     причиной словами интерфейса, — это не мгновенная занятость, и молчать о ней не за что; повторы
//     продолжаются, но реже — 1 с → удвоение → потолок 30 с: сервер или диск могут вернуться, а 409
//     «изменён снаружи» на повторе превращается в штатный диалог конфликта. Новая правка во время
//     такой паузы пробует сразу (обычным дебаунсом): отказ мог зависеть от содержимого.
//   * выход и операции над файлом («Сохранить как», «Переименовать») дописывают сами, сейчас, и
//     повторяют «занят» ровно в пределах первых трёх пауз (EXIT_BUSY_RETRY_BUDGET_MS = 250 + 500 +
//     1000 мс) — той части серии, что и так прошла бы молча. Это укладывается в предохранитель AppCore
//     на выход (EXIT_WAIT_MS = 7000, AppMain.pas) вместе с ожиданием идущей записи (до 2 с) и флашем
//     журнала (быстрый, когда сервер жив).

/** Занят (держатель/rename) или любой другой отказ. */
export type WriteRetryKind = 'busy' | 'failed'

/** Причина отказа словами интерфейса — по ней выбирается подпись плашки. */
export type WriteFailureCause = 'busy' | 'readonly' | 'offline' | 'missing' | 'rejected' | 'conflict' | 'server' | 'internal'

/** Порог плашки «занят»: от первого отказа серии до отказа, который её поднимает. */
export const WRITE_BUSY_NOTICE_AFTER_MS = 3_000

const BUSY_FIRST_DELAY_MS = 250
const BUSY_MAX_DELAY_MS = 5_000
const FAILED_FIRST_DELAY_MS = 1_000
const FAILED_MAX_DELAY_MS = 30_000

/** Выход и операции: повтор «занят» — только первые три паузы правила (250 + 500 + 1000). */
export const EXIT_BUSY_RETRY_BUDGET_MS = BUSY_FIRST_DELAY_MS * (1 + 2 + 4)

/** Коды Node, которые показываются владельцу как есть (второй строкой). Прочие слова — не «код». */
const KNOWN_CODES = ['EPERM', 'EBUSY', 'EACCES', 'ENOENT', 'ENOSPC', 'EROFS', 'EIO', 'EEXIST'] as const
const KNOWN_CODE_PATTERN = new RegExp(`\\b(${KNOWN_CODES.join('|')})\\b`)

/**
 * Коды Windows, которыми отвечает занятый документ: EPERM — rename поверх открытого документа,
 * EBUSY — открытый без общего доступа временный файл или чтение документа, открытого без FileShare.Read,
 * EACCES — тот же отказ доступа в другой обёртке. Сервер отдаёт сообщение Node как есть (500), а
 * ручки проекта — фразой «held by another process».
 */
const BUSY_PATTERN = /\b(EPERM|EBUSY|EACCES)\b|resource busy or locked|operation not permitted|held by another process/i

/** Отказ записи, разобранный на то, что нужно правилу и плашке. */
export interface WriteFailure {
  readonly kind: WriteRetryKind
  readonly cause: WriteFailureCause
  /** Код Node из известного списка, если он в тексте есть, — иначе null. */
  readonly code: string | null
  /** Сообщение как есть — для следа, не для плашки. */
  readonly message: string
}

const httpStatusOf = (aError: unknown): number | null => {
  const status = (aError as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

/** Сеть не ответила вовсе: срок вышел или соединение отвергнуто (resilient-request отдаёт как есть). */
const isNoAnswer = (aError: unknown): boolean =>
  (aError instanceof DOMException && (aError.name === 'TimeoutError' || aError.name === 'AbortError'))
  || (aError instanceof TypeError && /fetch|connect|network|socket/i.test(aError.message))

/**
 * Разбор отказа. Ответ сервера несёт HTTP-статус (audio-api `AudioApiError`); его нет — значит
 * ответа не было вовсе (сеть), либо исключение родилось в самом редакторе.
 */
export function describeWriteFailure(aError: unknown): WriteFailure {
  const message = aError instanceof Error ? aError.message : String(aError)
  const code = KNOWN_CODE_PATTERN.exec(message)?.[1] ?? null
  const status = httpStatusOf(aError)
  const pick = (aCause: WriteFailureCause): WriteFailure =>
    ({ kind: aCause === 'busy' ? 'busy' : 'failed', cause: aCause, code, message })
  if (BUSY_PATTERN.test(message) && (status === null || status >= 500 || status === 409)) return pick('busy')
  if (status === null) return pick(isNoAnswer(aError) ? 'offline' : 'internal')
  // 403 — сервер отказал в ПРАВАХ: документ только для чтения или нет прав на запись (QF1 п. 4),
  // либо путь вне разрешённых корней. Повтором это не лечится — повторы реже, причина словами.
  if (status === 403) return pick('readonly')
  if (status === 404) return pick('missing')
  if (status === 400) return pick('rejected')
  if (status === 409) return pick('conflict')
  return pick('server')
}

/** Только вид отказа — для правила пауз. */
export function classifyWriteFailure(aError: unknown): WriteRetryKind {
  return describeWriteFailure(aError).kind
}

/** Пауза перед повтором номер `aAttempt` (1 — первый повтор после первого отказа серии). */
export function writeRetryDelayMs(aKind: WriteRetryKind, aAttempt: number): number {
  const first = aKind === 'busy' ? BUSY_FIRST_DELAY_MS : FAILED_FIRST_DELAY_MS
  const max = aKind === 'busy' ? BUSY_MAX_DELAY_MS : FAILED_MAX_DELAY_MS
  const step = Math.max(0, Math.floor(aAttempt) - 1)
  return Math.min(max, first * 2 ** Math.min(step, 16))
}

/** Пора ли показать плашку после отказа, случившегося через `aSinceFirstFailureMs` от первого. */
export function writeRetryNoticeDue(aKind: WriteRetryKind, aSinceFirstFailureMs: number): boolean {
  return aKind === 'failed' || aSinceFirstFailureMs >= WRITE_BUSY_NOTICE_AFTER_MS
}

/** Что показывает плашка. Одна на всю серию: повторы обновляют её, а не плодят новые. */
export interface WriteRetryNotice {
  readonly kind: WriteRetryKind
  readonly cause: WriteFailureCause
  readonly path: string
  readonly code: string | null
}

/** Ключ i18n подписи причины. */
export function writeFailureCauseKey(aCause: WriteFailureCause): string {
  switch (aCause) {
    case 'busy': return 'audio.writeCauseBusy'
    case 'readonly': return 'audio.writeCauseReadonly'
    case 'offline': return 'audio.writeCauseOffline'
    case 'missing': return 'audio.writeCauseMissing'
    case 'rejected': return 'audio.writeCauseRejected'
    case 'conflict': return 'audio.writeCauseConflict'
    case 'server': return 'audio.writeCauseServer'
    case 'internal': return 'audio.writeCauseInternal'
  }
}

/**
 * Часы повтора. Слой дорожек берёт их параметром: продакшен — настоящие, замок — свои, и тогда порядок
 * отказов и паузы между попытками задаются тестом явно, без ожидания настоящих секунд.
 */
export interface WriteRetryClock {
  now(): number
  setTimeout(aCallback: () => void, aDelayMs: number): unknown
  clearTimeout(aHandle: unknown): void
}

export const realWriteRetryClock: WriteRetryClock = {
  now: () => Date.now(),
  setTimeout: (aCallback, aDelayMs) => setTimeout(aCallback, aDelayMs),
  clearTimeout: (aHandle) => clearTimeout(aHandle as ReturnType<typeof setTimeout>),
}

// ── Канал к ГЛОБАЛЬНОЙ плашке ────────────────────────────────────────────────────────────────────
// Слой дорожек — синглтон на всё приложение, и повторяет он и тогда, когда страница редактора не
// смонтирована. Поэтому плашку рисует не компонент страницы, а показчик, поставленный плагином при
// старте (write-retry-notice.ts, рядом с IW2.4). Публикует только общий синглтон (useSharedGtrackLanes):
// экземпляры замков в канал не пишут и соседям по прогону ничего не показывают.

/**
 * QF8 (F-0073): чья это серия. У записи документа (слой дорожек) и у записи секций проекта
 * (use-project.ts) серии свои и идут независимо, а плашка у каждой своя: успех одной не имеет права
 * снять плашку другой, ещё не записанной. Без поля — документ (так публиковал QF1).
 */
export type WriteRetrySeriesKey = 'document' | 'sections'

export type WriteRetryEvent =
  // ET2.4 (ET-D2): у документов открыто несколько вкладок, и серия у каждой своя — плашка серии 'document'
  // ведётся ПО ФАЙЛУ. `path` — файл серии, чью плашку событие ставит или снимает; снятие (`notice: null`)
  // собственного пути не несёт, поэтому слой передаёт его здесь. Без поля (прежние издатели, серия
  // 'sections') плашка одна на серию, как была.
  | { readonly type: 'notice'; readonly notice: WriteRetryNotice | null; readonly series?: WriteRetrySeriesKey; readonly path?: string }
  /** Серия кончилась БЕЗ записи, а правки в файл так и не легли (файл сменили, слой ушёл). */
  | { readonly type: 'abandoned'; readonly path: string; readonly cause: WriteFailureCause; readonly series?: WriteRetrySeriesKey }

type WriteRetryListener = (aEvent: WriteRetryEvent) => void
const writeRetryListeners = new Set<WriteRetryListener>()

export function onWriteRetryEvent(aListener: WriteRetryListener): () => void {
  writeRetryListeners.add(aListener)
  return () => writeRetryListeners.delete(aListener)
}

export function emitWriteRetryEvent(aEvent: WriteRetryEvent): void {
  for (const listener of writeRetryListeners) {
    try {
      listener(aEvent)
    } catch (error) {
      console.error('[write-retry] показчик плашки упал:', error)
    }
  }
}

/**
 * Операция над файлом («Сохранить как», «Переименовать») просила дописать незаписанное, а запись не
 * легла. Копия читает ДИСК — без правок она была бы молчаливой потерей, поэтому операция отказывает
 * с этой причиной вместо того, чтобы её проглотить.
 */
export class UnwrittenEditsError extends Error {
  public readonly writeCause: WriteFailureCause
  public constructor(aCause: WriteFailureCause, aMessage: string) {
    super(aMessage)
    this.name = 'UnwrittenEditsError'
    this.writeCause = aCause
  }
}

export const isUnwrittenEditsError = (aValue: unknown): aValue is UnwrittenEditsError =>
  aValue instanceof UnwrittenEditsError
