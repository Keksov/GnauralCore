// IW2.4 (IW-D5, F-0026) — отказ записи обязан быть ВИДИМЫМ.
//
// Суть находки была не в том, что запрос завис, а в том, что программа при этом вела себя как ни в
// чём не бывало: на экране правильное значение, в журнале запись, а на диске — прежний файл. Узнать
// о потере можно было только при следующем открытии. Поэтому у обёртки пути правки (resilient-request)
// есть свидетель отказа, и здесь он превращается в сообщение на экране.
//
// Сообщение НЕ ИСЧЕЗАЕТ само (timeout: 0): исчезающий тост на секунду — это почти то же молчание,
// а речь о потерянной работе. Закрыть его должен человек, прочитав.
//
// Схлопывание по имени запроса (с QF9 — по паре «что несёт | путь», см. `cooldownKey`): путь правки
// бьётся об одну и ту же беду сразу несколькими запросами (документ, сохранение, журнал, секции), и
// восемь одинаковых тостов подряд сказали бы ровно то же, что один.
//
// QF9 (F-0075): свидетель говорит ПРАВДУ О ТОМ, ЧТО ЗНАЕТ. Через обёртку ходят не только записи
// правки, но и чтения, и операции (старт, Настройки, обозреватель проектов), — а до QF9 тост про
// любой из них говорил «правка не записана… повторите правку», в том числе на старте программы, где
// правок нет вовсе. Теперь текст выбирает объявление запроса (`carries`, resilient-request.ts):
// у записи правки — «правка не записана», у остального — «запрос не выполнен». И слова — из локалей
// (обе), а не русские строки в коде: тост видит и владелец английского интерфейса.
import { Notify } from 'quasar'

import type { UiTranslate } from '../i18n'
import { onEditWaits, onRequestFailure, type RequestFailure } from '../resilient-request'
import { onProjectOpenFailure, onProjectOpenNoticeWithdrawn, type ProjectOpenFailure } from './project-open-failure'
import { describeProjectApiFailureReason, projectFileName } from './project-name-rules'

const NOTICE_COOLDOWN_MS = 5_000

// Переводчик в функциях ниже назван `t` нарочно: так замок `key-references.test.ts` видит ключи
// этого файла как статические ссылки и сверяет их с обеими локалями.

let installed = false
const lastShownAt = new Map<string, number>()

/**
 * Ключ схлопывания — ПАРА «что несёт запрос | путь», а не один путь (QF9, замечание 1 критика).
 * У чтения и записи одной секции путь общий (`/api/projects/section`, у тени — `/api/projects/shadow`),
 * и на живом пути mute/hide/цвета голоса (`writeVoiceStatePatches`: GET секции, затем POST) тост
 * «запрос не выполнен» от чтения глушил бы следующий за ним «правка не записана» от записи: правка
 * потеряна, а владелец узнал бы только, что «запрос не выполнен». Схлопываются одинаковые тосты, а
 * не разные: тост про правку не гасит никто, кроме тоста про правку на том же пути.
 */
const cooldownKey = (aFailure: RequestFailure): string => `${aFailure.carries}|${aFailure.label}`

/** Текст тоста: что не удалось (по `carries`) и как (сервер не слушает / молчал), вторая строка — совет. */
export function requestFailureNoticeText(
  aFailure: RequestFailure,
  t: UiTranslate,
): { readonly message: string; readonly caption: string } {
  const params = {
    label: aFailure.label,
    seconds: String(Math.round(aFailure.elapsedMs / 100) / 10),
    attempts: String(aFailure.attempts),
  }
  if (aFailure.carries === 'edit') {
    return {
      message: aFailure.reason === 'network'
        ? t('audio.requestFailureEditNoAnswer', params)
        : t('audio.requestFailureEditSilent', params),
      caption: t('audio.requestFailureEditHint'),
    }
  }

  return {
    message: aFailure.reason === 'network'
      ? t('audio.requestFailureNoAnswer', params)
      : t('audio.requestFailureSilent', params),
    caption: t('audio.requestFailureHint'),
  }
}

/**
 * Ставится один раз при старте приложения. Возвращает отписку — она нужна тестам, а не приложению:
 * в приложении признак живёт столько же, сколько окно. `t` — переводчик приложения, читается в
 * момент показа (язык мог смениться), как у плашки повторов записи (write-retry-notice.ts).
 */
export function installRequestFailureNotice(t: UiTranslate): () => void {
  if (installed) {
    return () => undefined
  }
  installed = true
  const off = onRequestFailure((aFailure) => {
    const now = Date.now()
    const key = cooldownKey(aFailure)
    const previous = lastShownAt.get(key) ?? 0
    if (now - previous < NOTICE_COOLDOWN_MS) {
      return
    }
    lastShownAt.set(key, now)
    const { message, caption } = requestFailureNoticeText(aFailure, t)
    Notify.create({
      type: 'negative',
      message,
      caption,
      timeout: 0,
      multiLine: true,
      position: 'top',
      actions: [{ label: t('audio.requestFailureOk'), color: 'white' }],
      // Признак ищется пробой по этому классу: приёмка IW2.4 обязана видеть его в DOM, а не верить
      // на слово, что «где-то показалось».
      classes: 'request-failure-notice',
    })
  })
  return () => {
    off()
    installed = false
    lastShownAt.clear()
  }
}

// --- LAD2.4 (load-aware-deadlines, F-0151): правка ждёт записи, потому что компьютер занят ----------
//
// Пока процессора не хватает, срок записи не истекает и отказа нет — но и молчать нельзя: это было бы то же
// «программа ведёт себя, будто всё сохранено» (IW-D5). Одна плашка на все ждущие правки; уходит сама, когда
// все они дождались ответа. Не дождались — вместо неё обычный отказ, выше.

let editWaitInstalled = false

/** Ставится один раз при старте приложения (plugin.ts), рядом со свидетелем отказа. */
export function installEditWaitNotice(t: UiTranslate): () => void {
  if (editWaitInstalled) {
    return () => undefined
  }
  editWaitInstalled = true
  let close: (() => void) | null = null
  const off = onEditWaits((aWaiting) => {
    if (aWaiting === 0) {
      close?.()
      close = null
    } else if (close === null) {
      close = Notify.create({
        type: 'warning',
        message: t('audio.editWaitsForCpu'),
        caption: t('audio.editWaitsForCpuHint'),
        timeout: 0,
        multiLine: true,
        position: 'top',
        group: false,
        classes: 'edit-waits-notice',
      }) as unknown as () => void
    }
  })
  return () => {
    off()
    close?.()
    close = null
    editWaitInstalled = false
  }
}

// --- QF9 (замечание 2 критика): проект файла не открылся --------------------------------------
//
// Тот же признак, что и выше, — и по той же причине: отказ, который молча стоит владельцу работы.
// Не открылся проект — история правок и вид файла не пишутся до его переоткрытия (канал и разбор —
// project-open-failure.ts). Сообщение ОДНО на неудачное открытие; тост обёртки у этого запроса
// выключен (`openProjectForFile` идёт с `CALLER_TELLS`), чтобы сообщений не было два.

let openNoticeInstalled = false

/** Фраза сервера (project-store.ts, `ProjectStoreError(404, …)` при `stat` исходника) — ДОСЛОВНО,
 *  сверяет замок. На открытии 404 значит «файла нет на диске», а не «проекта больше нет». */
export const SOURCE_FILE_NOT_FOUND = 'Source file not found'

/** QF13: фраза сервера (project-store.ts, readJsonFileTolerant) при запрете чтения файла проекта —
 *  ДОСЛОВНО, сверяет замок по исходнику сервера. */
export const PROJECT_FILE_NO_ACCESS = 'cannot be read — no access'

/** Текст сообщения: какой файл, почему (общий разбор отказов ручек проектов, NP7.3) и что это значит.
 *  Одно исключение из общего разбора (второй проход критика): пропавший ИСХОДНЫЙ ФАЙЛ — своя причина.
 *  QF13 (F-0085): отказ «занят», который повторяется сам, — свой текст: совет общего разбора («остановите
 *  воспроизведение и повторите») тут неправда — повторяет программа, а держит файл проекта не она. */
export function projectOpenFailureText(aOpen: ProjectOpenFailure, t: UiTranslate): string {
  if (aOpen.retrying === true) {
    return t('audio.projectOpenRetrying', { file: projectFileName(aOpen.path) })
  }
  // QF13 (замечание 2 критика QF13): запрет ЧТЕНИЯ файла проекта (ACL) — 403 «no access»; общий разбор
  // назвал бы его «нет доступа на ЗАПИСЬ… или занята другой программой», а дело в правах на чтение.
  const reason = aOpen.failure.kind === 'gone' && aOpen.failure.message === SOURCE_FILE_NOT_FOUND
    ? { reasonKey: 'audio.projectOpenReasonFileMissing', params: {} }
    : aOpen.failure.message.includes(PROJECT_FILE_NO_ACCESS)
      ? { reasonKey: 'audio.projectOpenReasonNoAccess', params: {} }
      : describeProjectApiFailureReason(aOpen.failure)
  return t('audio.projectOpenFailed', {
    file: projectFileName(aOpen.path),
    reason: t(reason.reasonKey, reason.params),
  })
}

/** Ставится один раз при старте приложения (plugin.ts), рядом со свидетелем IW2.4.
 *
 *  QF13 (F-0085): сообщение про файл ОДНО и снимается, когда оно перестало быть правдой: проект этого
 *  файла открылся (повтор «занят» дождался держателя, файл открыли заново) — `onProjectOpenNoticeWithdrawn`.
 *  Новое сообщение про тот же файл заменяет прежнее, а не встаёт рядом. */
export function installProjectOpenFailureNotice(t: UiTranslate): () => void {
  if (openNoticeInstalled) {
    return () => undefined
  }
  openNoticeInstalled = true
  /** Показанные сообщения: путь (без регистра и направления разделителя) → снять. */
  const shown = new Map<string, () => void>()
  const keyOf = (aPath: string): string => aPath.replace(/\//g, '\\').toLowerCase()
  const dismiss = (aPath: string): void => {
    const key = keyOf(aPath)
    const close = shown.get(key)
    if (close === undefined) return
    shown.delete(key)
    close()
  }
  const off = onProjectOpenFailure((aOpen) => {
    dismiss(aOpen.path)
    const close = Notify.create({
      type: 'negative',
      message: projectOpenFailureText(aOpen, t),
      timeout: 0,
      multiLine: true,
      position: 'top',
      // Не группировать: снимается ровно это сообщение, а не все с тем же текстом (их Quasar сводит в одно).
      group: false,
      actions: [{ label: t('audio.requestFailureOk'), color: 'white' }],
      classes: 'project-open-failure-notice',
    }) as unknown
    if (typeof close === 'function') shown.set(keyOf(aOpen.path), () => (close as () => void)())
  })
  const offWithdrawn = onProjectOpenNoticeWithdrawn((aWithdrawal) => {
    dismiss(aWithdrawal.path)
  })
  return () => {
    off()
    offWithdrawn()
    shown.clear()
    openNoticeInstalled = false
  }
}
