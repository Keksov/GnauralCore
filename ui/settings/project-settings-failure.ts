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
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure, ProjectApiError } from '../project-api'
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
  const reason = projectSettingsFailureReason(aError)
  const text = t(reason.reasonKey, reason.params)

  return aOperation === 'load'
    ? t('settings.projectsRootLoadFailed', { reason: text })
    : t('settings.projectsRootSaveFailed', { reason: text })
}
