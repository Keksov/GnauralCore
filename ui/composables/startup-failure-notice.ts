// QF9 (F-0075) — СООБЩЕНИЕ О СБОЕ СТАРТА: ЧТО НЕ УДАЛОСЬ, СЛОВАМИ ИНТЕРФЕЙСА.
//
// ЧТО БЫЛО. Сбой `create-default` на старте давал владельцу ДВА сообщения: общий тост IW2.4 «Сервер
// не отвечает: правка не записана (/api/projects/create-default). Повторите правку…» — неправда,
// правок на старте нет, — и собственное сообщение старта «Не удалось открыть проект по умолчанию
// (noname): Failed to fetch…» с сырым английским текстом сбоя внутри русской фразы (замерено пробой
// QF9 на собранном приложении). Тост выключен у самого запроса (project-api.ts, `CALLER_TELLS`);
// здесь — то единственное сообщение, которое остаётся, и в нём нет ни слова сервера или браузера.
//
// ЧЕТЫРЕ СЛУЧАЯ, И ОНИ РАЗНЫЕ ДЛЯ ВЛАДЕЛЬЦА:
//   * старый сервер (ручки нет) — «обновите программу» (NP3.2, ключ прежний);
//   * сервер не ответил — «noname не открыт; откройте файл вручную или перезапустите программу»;
//   * сервер ответил отказом — причина общим разбором отказов ручек проектов (NP7.3), кроме формы
//     запроса: 400 у create-default — это отвергнутые УМОЛЧАНИЯ из Настроек (NP-D16), а не «имя или
//     путь», как у формы имени;
//   * ответ получен, но редактор noname не открыл (`stage: 'open'`) — это поломка на клиенте, и
//     называть её «сбоем на сервере» нельзя (шапка stores/startup-project.ts).
//
// Модуль без Vue и Pinia — запирается юнитом с настоящим vue-i18n над настоящими локалями.
import type { UiTranslate } from '../i18n'
import type { ProjectApiFailure } from '../project-api'
import { describeProjectApiFailureReason } from './project-name-rules'

/** Где оборвался старт: на запросе `create-default` или на открытии полученного пути. */
export type StartupFailureStage = 'request' | 'open'

/** Переводчик назван `t` нарочно: замок `key-references.test.ts` видит ключи этого файла как
 *  статические ссылки и сверяет их с обеими локалями. */
export function startupFailureMessage(
  aFailure: ProjectApiFailure,
  aStage: StartupFailureStage,
  t: UiTranslate,
): string {
  if (aStage === 'open') return t('audio.newProjectStartupOpenFailed')

  switch (aFailure.kind) {
    case 'route-missing':
      return t('audio.newProjectStartupRouteMissing')
    case 'network':
      return t('audio.newProjectStartupNoAnswer')
    case 'bad-request':
      return t('audio.newProjectStartupFailed', { reason: t('audio.newProjectStartupReasonDefaults') })
    default: {
      const reason = describeProjectApiFailureReason(aFailure)
      return t('audio.newProjectStartupFailed', { reason: t(reason.reasonKey, reason.params) })
    }
  }
}
