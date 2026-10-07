// QF9 (F-0074) — ОТКАЗ РУЧКИ `/api/project-settings` СЛОВАМИ ИНТЕРФЕЙСА.
//
// ЧТО БЫЛО. Вкладка Настроек клала в подпись поля «Папка пользовательских данных» текст сервера как
// есть: «userDataRoot must point to an existing directory», а в песочнице — «userDataRoot is outside
// the sandbox write fence (MW_WRITE_FENCE): C:\…». Английский, технический, с именем поля протокола —
// та же беда, что NP7.3 сняла у формы имени проекта.
//
// ОТКАЗЫ РУЧКИ (MindWaveCore/server/server.ts, маршрут project-settings; проверено по коду):
//   * 400 «userDataRoot must point to an existing directory» — по пути нет папки (`stat` не нашёл или
//     нашёл файл);
//   * 403 — путь вне забора песочницы `MW_WRITE_FENCE` (write-fence.ts, userDataRootFenceProblem). Код
//     403 у этого маршрута один, поэтому причина берётся по КОДУ, а не по фразе;
//   * 400 с голым текстом `fs` — сбой переноса проектов в новую папку (`copyProjectsTree` при
//     «Скопировать»): «EACCES: …», «ENOSPC: …». Код ошибки — единственная пригодная часть такого
//     текста (тот же разбор, что у формы имени, `fileSystemReason`);
//   * 400 прочие («must be provided as a string», «Invalid JSON body») — форма запроса; наш клиент
//     их не шлёт, и причина у них общая — «сервер не принял путь»;
//   * ответа нет вовсе — сеть (resilient-request уже отповторял своё).
// 400 у «нет папки» и у «сбой переноса» ОДИН — по коду их не различить, поэтому «нет папки» узнаётся
// по фразе сервера. Фраза заперта замком дословно И сверена с исходником сервера: правка текста на
// сервере покраснеет в project-settings-failure.test.ts, а не уйдёт молча в общую причину.
//
// Сырой текст сервера не теряется: вкладка кладёт его в консоль (`console.info`, не warn — ворота
// консоли uitest падают на любом предупреждении, а отказ здесь бывает нарочным).
//
// Модуль без Vue и Quasar — запирается юнитом с настоящим vue-i18n над настоящими локалями.
//
// QF11 (F-0077, F-0078, F-0079) — ПРОЧИЕ ОТКАЗЫ ВКЛАДОК НАСТРОЕК, ТЕМ ЖЕ ПРИЁМОМ. Список проектов,
// «Привязать к файлу», удаление, экспорт, «Открыть папку», импорт и аудио-кэш показывали владельцу
// текст сбоя как есть («Failed to fetch», «Source file not found», «EBUSY: resource busy…»), а при
// отказе соединением — ещё и тост свидетеля рядом (два сообщения). Удаление кэша и сборка сирот
// отказ глотали вовсе. Баннер вкладки «Новый проект» выводил `syncFailure.message`. Ниже — подписи
// для всех этих мест: ЧТО не вышло (своим ключом у каждого действия) и ПОЧЕМУ (общий разбор).
// Свидетель у этих запросов выключен (`CALLER_TELLS`, опись — request-failure-voice.test.ts).
import { AudioApiError } from '../audio-api'
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure, ProjectApiError, type ProjectApiFailure } from '../project-api'
import {
  describeProjectApiFailureReason,
  FS_ERROR_CODE_RE,
  fileSystemReason,
  type ProjectApiFailureReason,
} from '../composables/project-name-rules'

/** Фраза сервера про несуществующую папку — ДОСЛОВНО из server.ts (сверяет замок). */
export const SERVER_MISSING_FOLDER_PHRASE = 'userDataRoot must point to an existing directory'

/** ПОЧЕМУ ручка отказала — ключ причины и подстановки, без упоминания операции. */
export function projectSettingsFailureReason(aError: unknown): ProjectApiFailureReason {
  const failure = describeProjectApiFailure(aError)
  if (failure.kind === 'network') return describeProjectApiFailureReason(failure)
  if (aError instanceof ProjectApiError && aError.status === 403) {
    return { reasonKey: 'settings.projectsRootReasonFence', params: {} }
  }
  if (failure.message.includes(SERVER_MISSING_FOLDER_PHRASE)) {
    return { reasonKey: 'settings.projectsRootReasonMissing', params: {} }
  }
  if (FS_ERROR_CODE_RE.test(failure.message)) return fileSystemReason(failure.message)

  return describeProjectApiFailureReason(failure)
}

/** Строка для подписи поля: ЧТО не вышло (загрузить или сохранить) и ПОЧЕМУ. Переводчик назван `t`
 *  нарочно: замок `key-references.test.ts` видит ключи этого файла как статические ссылки. */
export function projectSettingsFailureMessage(
  aError: unknown,
  aOperation: 'load' | 'save',
  t: UiTranslate,
): string {
  // QF12 (F-0080): сохранение С ПЕРЕНОСОМ неидемпотентно и без ответа не повторялось — исход неизвестен,
  // и «Папка не сохранена» могло бы быть неправдой (настройку сохраняет и переносит первая попытка).
  if (aOperation === 'save' && settingsFailure(aError).outcomeUnknown === true) return t('settings.projectsRootSaveNoAnswer')
  const reason = projectSettingsFailureReason(aError)
  const text = t(reason.reasonKey, reason.params)

  return aOperation === 'load'
    ? t('settings.projectsRootLoadFailed', { reason: text })
    : t('settings.projectsRootSaveFailed', { reason: text })
}

// --- QF11: действия списка проектов и аудио-кэша -------------------------------------------------
//
// ОТКАЗЫ РУЧЕК (MindWaveCore/server: маршруты в server.ts, тексты — project-store.ts; проверено по
// коду, фразы сверяет замок с исходником):
//   * 404 «Project not found» — проекта уже нет (удалили из другого окна, сборка сирот прошла
//     раньше): удаление, экспорт, «Открыть папку», привязка;
//   * 404 «Source file not found» — у ПРИВЯЗКИ: по введённому пути нет файла (`fingerprintSource`
//     отвечает так на любой сбой `stat`). Тот же 404, что «проекта нет», — поэтому по фразе;
//   * 400 «Source path is not a file» — привязка к папке; 400 «path is required» — путь пуст;
//   * 400 «Not a SoundCoreProject export bundle» — импорт файла, который JSON, но не экспорт;
//   * 409 «A project for this source file already exists» — импорт поверх существующего: это не
//     отказ, а вопрос «заменить?» (PR-D10), его задаёт вкладка;
//   * 500 с текстом `fs` — сбой на диске (удаление папки, которую держит другая программа, — EBUSY);
//   * ответа нет вовсе — сеть.
// Отказ аудио-кэша приходит `AudioApiError` (audio-api.ts) — с тем же статусом и текстом, поэтому
// разбирается тем же разбором, а не вторым.

/** Фразы сервера, по которым различаются отказы с одним кодом, — ДОСЛОВНО из project-store.ts. */
export const SERVER_PROJECT_GONE_PHRASE = 'Project not found'
export const SERVER_SOURCE_MISSING_PHRASE = 'Source file not found'
export const SERVER_SOURCE_NOT_FILE_PHRASE = 'Source path is not a file'
export const SERVER_SOURCE_EMPTY_PHRASE = 'path is required'
export const SERVER_NOT_A_BUNDLE_PHRASE = 'Not a SoundCoreProject export bundle'
export const SERVER_IMPORT_EXISTS_PHRASE = 'A project for this source file already exists'
/** Начало отказа ручки умолчаний по ФОРМЕ значений — `checkNewProjectDefaults` (noname-template.ts). */
export const SERVER_DEFAULTS_REJECTED_PREFIX = 'new-project defaults: '

/** Вид отказа — и для ответа projectApi, и для ответа audioApi (тот же статус → тот же вид). */
export function settingsFailure(aError: unknown): ProjectApiFailure {
  return describeProjectApiFailure(
    aError instanceof AudioApiError ? new ProjectApiError(aError.message, aError.status) : aError,
  )
}

/** Сырой текст отказа — для консоли, не для владельца. */
export const settingsFailureDetail = (aError: unknown): string => settingsFailure(aError).message

/** ПОЧЕМУ не вышло действие вкладки — ключ причины и подстановки, без упоминания действия. */
export function settingsActionFailureReason(aError: unknown): ProjectApiFailureReason {
  const failure = settingsFailure(aError)
  if (failure.kind === 'gone' && failure.message === SERVER_SOURCE_MISSING_PHRASE) {
    return { reasonKey: 'settings.projectsReasonSourceMissing', params: {} }
  }
  if (failure.kind === 'gone' && failure.message === SERVER_PROJECT_GONE_PHRASE) {
    return { reasonKey: 'settings.projectsReasonGone', params: {} }
  }
  if (failure.kind === 'bad-request' && failure.message === SERVER_SOURCE_NOT_FILE_PHRASE) {
    return { reasonKey: 'settings.projectsReasonSourceNotFile', params: {} }
  }
  if (failure.kind === 'bad-request' && failure.message === SERVER_SOURCE_EMPTY_PHRASE) {
    return { reasonKey: 'settings.projectsReasonSourceEmpty', params: {} }
  }

  return describeProjectApiFailureReason(failure)
}

/**
 * Проекта на сервере уже нет («Project not found», 404). У УДАЛЕНИЯ это не отказ, а достигнутая цель
 * (замечание 2 критика QF11): удалили из другого окна, или первая попытка DELETE дольше срока обёртки
 * доделалась на сервере, а повтор пришёл уже к пустому месту. Журнал открытого файла забывается так же,
 * как после удачного удаления. У привязки, экспорта и «Открыть папку» — отказ: список перечитывается.
 */
export const isProjectAlreadyGone = (aError: unknown): boolean => {
  const failure = settingsFailure(aError)
  return failure.kind === 'gone' && failure.message === SERVER_PROJECT_GONE_PHRASE
}

/** Импорт отказал потому, что проект для этого файла уже есть: вкладка спрашивает «заменить?». */
export const isProjectImportConflict = (aError: unknown): boolean =>
  aError instanceof ProjectApiError && aError.status === 409 && aError.message === SERVER_IMPORT_EXISTS_PHRASE

/** Действия над одним проектом списка — у каждого своя подпись «что не вышло». */
export type ProjectRowAction = 'relink' | 'delete' | 'export' | 'reveal'

// Переводчик ниже везде назван `t` нарочно — key-references.test.ts видит ключи как статические.

export function projectRowFailureMessage(aError: unknown, aAction: ProjectRowAction, aName: string, t: UiTranslate): string {
  // QF12 (F-0080): исход неизвестен бывает только у неидемпотентного «Открыть папку» (привязка, удаление и
  // экспорт идемпотентны и отказывают обычным «сеть»). «Не открыта» тут было бы неправдой: окно могло открыться.
  if (aAction === 'reveal' && settingsFailure(aError).outcomeUnknown === true) {
    return t('settings.projectsRevealNoAnswer', { name: aName })
  }
  const reason = settingsActionFailureReason(aError)
  const params = { name: aName, reason: t(reason.reasonKey, reason.params) }
  switch (aAction) {
    case 'relink':
      return t('settings.projectsRelinkFailed', params)
    case 'delete':
      return t('settings.projectsDeleteFailed', params)
    case 'export':
      return t('settings.projectsExportFailed', params)
    case 'reveal':
      return t('settings.projectsRevealFailed', params)
  }
}

export function projectsListFailureMessage(aError: unknown, t: UiTranslate): string {
  const reason = settingsActionFailureReason(aError)
  return t('settings.projectsListFailed', { reason: t(reason.reasonKey, reason.params) })
}

/** Импорт: файл, который не экспорт проекта, называется так же, как при разборе на клиенте. */
export function projectImportFailureMessage(aError: unknown, t: UiTranslate): string {
  const failure = settingsFailure(aError)
  // QF12 (F-0080): импорт неидемпотентен и без ответа не повторялся — проект мог импортироваться.
  if (failure.outcomeUnknown === true) return t('settings.projectsImportNoAnswer')
  if (failure.kind === 'bad-request' && failure.message === SERVER_NOT_A_BUNDLE_PHRASE) {
    return t('settings.projectsImportInvalid')
  }
  const reason = settingsActionFailureReason(aError)
  return t('settings.projectsImportFailed', { reason: t(reason.reasonKey, reason.params) })
}

/**
 * Сборка сирот — ОДНО сообщение на всю пачку: сколько удалено из скольких и причина первого отказа
 * (у пачки она обычно одна — сервер не отвечает или папки держит одна и та же программа).
 */
export function orphanGcFailureMessage(aDeleted: number, aTotal: number, aFirstError: unknown, t: UiTranslate): string {
  const reason = settingsActionFailureReason(aFirstError)
  const text = t(reason.reasonKey, reason.params)
  // «Удалены не все (0 из 2)» при нуле читается странно — тогда так и сказано: не удалены.
  if (aDeleted === 0) return t('settings.projectsGcNoneDeleted', { reason: text })
  return t('settings.projectsGcFailed', { deleted: String(aDeleted), total: String(aTotal), reason: text })
}

/**
 * Сервер ответил, но часть файлов кэша осталась (QF11, F-0078: их держит другая программа — сервер
 * больше не выдаёт такие файлы за удалённые, `failed` в ответе). Причина — по коду fs первого из них.
 * null — всё удалено (или сервер прошлой сборки, который поля `failed` не знает).
 */
export function audioCacheUndeletedMessage(
  aResult: { readonly deleted: number; readonly failed?: readonly { readonly code: string }[] },
  t: UiTranslate,
): string | null {
  const failed = aResult.failed ?? []
  if (failed.length === 0) return null
  const reason = fileSystemReason(failed[0]!.code)
  return t('settings.cacheNotAllDeleted', {
    failed: String(failed.length),
    total: String(failed.length + aResult.deleted),
    reason: t(reason.reasonKey, reason.params),
  })
}

/** Ответ экспорта получен, а файл в браузере не собрался (Blob/JSON огромного бандла) — не «сервер». */
export function projectExportBuildFailureMessage(aName: string, t: UiTranslate): string {
  return t('settings.projectsExportBuildFailed', { name: aName })
}

export function audioCacheFailureMessage(aError: unknown, aOperation: 'load' | 'delete', t: UiTranslate): string {
  const reason = settingsActionFailureReason(aError)
  const text = t(reason.reasonKey, reason.params)
  return aOperation === 'load'
    ? t('settings.cacheLoadFailed', { reason: text })
    : t('settings.cacheDeleteFailed', { reason: text })
}

/**
 * F-0079: почему сервер не подтвердил умолчания нового проекта (баннер вкладки «Новый проект»).
 * Ручка `PUT /api/new-project-defaults` отказывает так: 404 «API route not found» (старый сервер),
 * 400 «new-project defaults: …» (значения не прошли проверку сервера), 400 с иным текстом (тело не
 * JSON, сбой хранилища — это не «значения не те»), сеть. Вкладка шлёт умолчания при каждой правке
 * (стор, NP3.1), поэтому совет при молчании сервера — не «повторите», а что они уйдут снова.
 */
export function newProjectDefaultsSyncFailureMessage(aFailure: ProjectApiFailure, t: UiTranslate): string {
  return t('settings.newProjectSyncFailed', { reason: newProjectDefaultsSyncReasonText(aFailure, t) })
}

function newProjectDefaultsSyncReasonText(aFailure: ProjectApiFailure, t: UiTranslate): string {
  switch (aFailure.kind) {
    case 'network':
      return t('settings.newProjectSyncReasonNetwork')
    case 'bad-request': {
      if (aFailure.message.startsWith(SERVER_DEFAULTS_REJECTED_PREFIX)) return t('settings.newProjectSyncReasonRejected')
      const reason = fileSystemReason(aFailure.message)
      return t(reason.reasonKey, reason.params)
    }
    default: {
      const reason = describeProjectApiFailureReason(aFailure)
      return t(reason.reasonKey, reason.params)
    }
  }
}
