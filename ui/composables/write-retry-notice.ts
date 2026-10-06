// QF1 (F-0070, QF-D1; замечания критика 1, 5, 7) — ГЛОБАЛЬНАЯ плашка серии повторов записи.
//
// Почему не компонент страницы. Слой дорожек — синглтон на всё приложение и повторяет запись и тогда,
// когда страница редактора не смонтирована (настройки, журнал логов). Плашка, живущая в TracksPanel,
// там молчала бы — ровно по этой причине IW2.4 (request-failure-notice.ts) ушёл в Notify и ставится
// плагином при старте. Здесь то же место и тот же механизм: Notify Quasar, `timeout: 0`, без кнопки
// закрытия — плашка уходит сама, когда серия кончилась успехом (слова владельца: «после успеха
// плашка уходит»).
//
// ОДНА на серию: Notify создаётся на первом показе и дальше ОБНОВЛЯЕТСЯ на месте (`group: false` —
// функция, которую вернул Notify.create, принимает новые свойства и без них снимает уведомление).
//
// Серия кончилась БЕЗ записи (сменили файл, слой ушёл) — плашка не исчезает молча, будто записалось:
// на её месте разовое сообщение, что правки в файл не легли (замечание критика 5).
//
// QF8 (F-0073): серий две — запись документа и запись секций проекта (`series` события), и плашка у
// каждой своя. Одна общая плашка снималась бы успехом ЛЮБОЙ серии, хотя другая ещё не записана.
import { Notify, type QNotifyCreateOptions } from 'quasar'

import type { UiTranslate } from '../i18n'
import { onWriteRetryEvent, writeFailureCauseKey, type WriteFailureCause, type WriteRetryNotice, type WriteRetrySeriesKey } from './write-retry'

type NotifyUpdater = (aProps?: QNotifyCreateOptions) => void

let installed = false

const fileName = (aPath: string): string => aPath.split(/[\\/]/).pop() ?? aPath

/** Причина словами интерфейса. QF8 (замечание 6 критика): у секций «не найден» — это ПРОЕКТ (404
 *  «Project not found»), документ при этом на месте, и «файл не найден» было бы неправдой. Переводчик
 *  назван `t` нарочно — key-references.test.ts видит статические ключи. */
function causeText(aCause: WriteFailureCause, aSeries: WriteRetrySeriesKey, t: UiTranslate): string {
  return aSeries === 'sections' && aCause === 'missing' ? t('audio.writeCauseProjectMissing') : t(writeFailureCauseKey(aCause))
}

/** Текст плашки: заголовок словами владельца («занят») или с причиной; вторая строка — файл и код.
 *  QF8 (замечание 6 критика): у секций свои слова — это «настройки вида проекта», а не «правки в файл»;
 *  вторая строка называет ДОКУМЕНТ, чей это проект, а не служебный project.scp.json. */
export function writeRetryNoticeText(
  aNotice: WriteRetryNotice,
  t: UiTranslate,
  aSeries: WriteRetrySeriesKey = 'document',
): { readonly message: string; readonly caption: string } {
  const cause = causeText(aNotice.cause, aSeries, t)
  const message = aSeries === 'sections'
    ? (aNotice.kind === 'busy' ? t('audio.sectionRetryBusy') : t('audio.sectionRetryFailed', { cause }))
    : (aNotice.kind === 'busy' ? t('audio.writeRetryBusy') : t('audio.writeRetryFailed', { cause }))
  const caption = aNotice.code === null ? fileName(aNotice.path) : `${fileName(aNotice.path)} · ${aNotice.code}`
  return { message, caption }
}

/** Разовое сообщение брошенной серии. */
export function writeRetryAbandonedText(aPath: string, aCause: WriteFailureCause, aSeries: WriteRetrySeriesKey, t: UiTranslate): string {
  const params = { file: fileName(aPath), cause: causeText(aCause, aSeries, t) }
  return aSeries === 'sections' ? t('audio.sectionRetryAbandoned', params) : t('audio.writeRetryAbandoned', params)
}

/**
 * Ставится один раз при старте приложения (plugin.ts). Возвращает отписку — она нужна замку, не
 * приложению. `aT` — переводчик приложения, читается в момент показа (текущий язык).
 */
export function installWriteRetryNotice(aT: UiTranslate): () => void {
  if (installed) return () => undefined
  installed = true
  const updates = new Map<WriteRetrySeriesKey, NotifyUpdater>()
  const off = onWriteRetryEvent((aEvent) => {
    const series = aEvent.series ?? 'document'
    const update = updates.get(series) ?? null
    if (aEvent.type === 'notice') {
      if (aEvent.notice === null) {
        update?.()
        updates.delete(series)
        return
      }
      const { message, caption } = writeRetryNoticeText(aEvent.notice, aT, series)
      const props: QNotifyCreateOptions = {
        type: aEvent.notice.kind === 'busy' ? 'warning' : 'negative',
        message,
        caption,
        multiLine: true,
        position: 'top',
        timeout: 0,
        group: false,
        // Признак ищут живой замок и проба по этому классу (scenario-f0070-busy-write). QF8: у серии
        // секций класс свой — проба записи документа считает свою плашку, а не чужую.
        classes: series === 'sections' ? 'write-retry-notice-sections' : 'write-retry-notice',
      }
      if (update === null) updates.set(series, Notify.create(props) as unknown as NotifyUpdater)
      else update(props)
      return
    }
    update?.()
    updates.delete(series)
    Notify.create({
      type: 'negative',
      message: writeRetryAbandonedText(aEvent.path, aEvent.cause, series, aT),
      multiLine: true,
      position: 'top',
      timeout: 0,
      actions: [{ label: aT('audio.writeRetryAbandonedOk'), color: 'white' }],
      classes: series === 'sections' ? 'write-retry-abandoned-sections' : 'write-retry-abandoned',
    })
  })
  return () => {
    off()
    for (const update of updates.values()) update()
    updates.clear()
    installed = false
  }
}
