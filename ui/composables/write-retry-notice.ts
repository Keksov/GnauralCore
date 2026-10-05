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
import { Notify, type QNotifyCreateOptions } from 'quasar'

import { onWriteRetryEvent, writeFailureCauseKey, type WriteRetryNotice } from './write-retry'

export type WriteRetryTranslate = (aKey: string, aParams?: Record<string, string>) => string

type NotifyUpdater = (aProps?: QNotifyCreateOptions) => void

let installed = false

const fileName = (aPath: string): string => aPath.split(/[\\/]/).pop() ?? aPath

/** Текст плашки: заголовок словами владельца («занят») или с причиной; вторая строка — файл и код. */
export function writeRetryNoticeText(aNotice: WriteRetryNotice, aT: WriteRetryTranslate): { readonly message: string; readonly caption: string } {
  const message = aNotice.kind === 'busy'
    ? aT('audio.writeRetryBusy')
    : aT('audio.writeRetryFailed', { cause: aT(writeFailureCauseKey(aNotice.cause)) })
  const caption = aNotice.code === null ? fileName(aNotice.path) : `${fileName(aNotice.path)} · ${aNotice.code}`
  return { message, caption }
}

/**
 * Ставится один раз при старте приложения (plugin.ts). Возвращает отписку — она нужна замку, не
 * приложению. `aT` — переводчик приложения, читается в момент показа (текущий язык).
 */
export function installWriteRetryNotice(aT: WriteRetryTranslate): () => void {
  if (installed) return () => undefined
  installed = true
  let update: NotifyUpdater | null = null
  const off = onWriteRetryEvent((aEvent) => {
    if (aEvent.type === 'notice') {
      if (aEvent.notice === null) {
        update?.()
        update = null
        return
      }
      const { message, caption } = writeRetryNoticeText(aEvent.notice, aT)
      const props: QNotifyCreateOptions = {
        type: aEvent.notice.kind === 'busy' ? 'warning' : 'negative',
        message,
        caption,
        multiLine: true,
        position: 'top',
        timeout: 0,
        group: false,
        // Признак ищут живой замок и проба по этому классу (scenario-f0070-busy-write).
        classes: 'write-retry-notice',
      }
      if (update === null) update = Notify.create(props) as unknown as NotifyUpdater
      else update(props)
      return
    }
    update?.()
    update = null
    Notify.create({
      type: 'negative',
      message: aT('audio.writeRetryAbandoned', { file: fileName(aEvent.path), cause: aT(writeFailureCauseKey(aEvent.cause)) }),
      multiLine: true,
      position: 'top',
      timeout: 0,
      actions: [{ label: aT('audio.writeRetryAbandonedOk'), color: 'white' }],
      classes: 'write-retry-abandoned',
    })
  })
  return () => {
    off()
    update?.()
    update = null
    installed = false
  }
}
