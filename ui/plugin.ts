import type { BrowserMessage, SpectrogramClientMessage, SpectrogramServerMessage } from '@protocol'
import type { InjectionKey, Plugin, Ref } from 'vue'

import { installProjectOpenFailureNotice, installRequestFailureNotice } from './composables/request-failure-notice'
import { installWriteRetryNotice } from './composables/write-retry-notice'

export type GnauralConnectionState = 'connecting' | 'connected' | 'disconnected'

export interface GnauralWsService {
  readonly connectionState: Ref<GnauralConnectionState>
  send(message: BrowserMessage): boolean
  /**
   * LC3.3 (план liveness-clock, починка F-0050): «проверь, жив ли канал».
   *
   * Заводит часы живости и ОДНИМ ЖЕ действием шлёт парное служебное эхо (`ui_echo`), ответ на
   * которое эти часы и погасит. ДВИЖКУ НЕ ШЛЁТ НИЧЕГО — ни остановки, ни паузы: чужую живую
   * сессию зонд не трогает, в этом и был смысл формы, выбранной владельцем (LC-D13).
   *
   * Зачем это нужно ЗДЕСЬ: выбор файла при подтверждённом простое не отдаёт серверу ни одной
   * команды (останавливать нечего), поэтому неотвеченной команды не возникает и смерть канала
   * распознать нечем — окно остаётся слепым навсегда (F-0050). Единственный вызывающий —
   * `use-audio-file-selection.ts`, точка выбора файла.
   *
   * Повторный вызов безвреден: пока часы идут, второго эха не уходит.
   */
  watchChannelLiveness(): void
  /** Send a spectrogram client message (additive protocol, outside BrowserMessage). */
  sendSpectrogram(message: SpectrogramClientMessage): boolean
  /** Subscribe to spectrogram server messages; returns an unsubscribe fn. */
  onSpectrogram(handler: (message: SpectrogramServerMessage) => void): () => void
}

export const GNAURAL_WS_KEY: InjectionKey<GnauralWsService> = Symbol('gnaural-ws')

export function createGnauralPlugin(options: { readonly ws: GnauralWsService }): Plugin {
  return {
    install(app) {
      app.provide(GNAURAL_WS_KEY, options.ws)
      // Переводчик приложения (vue-i18n ставится загрузкой `i18n` раньше этого плагина) берётся в
      // момент показа — язык мог смениться. Общий у обоих признаков ниже.
      const translate = (aKey: string, aParams?: Record<string, string>): string => {
        const t = (app.config.globalProperties as { $t?: (aKey: string, aParams?: Record<string, string>) => string }).$t
        return typeof t === 'function' ? t(aKey, aParams ?? {}) : aKey
      }
      // IW2.4 (F-0026): отказ записи обязан становиться видимым. Ставится здесь, а не в компоненте:
      // потерять правку можно и на экране, где ни одного нашего компонента не смонтировано.
      // QF9 (F-0075): слова тоста — из локалей, и что не удалось, он говорит по объявлению запроса.
      installRequestFailureNotice(translate)
      // QF9 (замечание 2 критика): проект файла не открылся — история правок и вид не пишутся до
      // переоткрытия; одно сообщение на неудачное открытие, по той же причине и в том же месте.
      installProjectOpenFailureNotice(translate)
      // QF1 (F-0070, QF-D1): плашка «правки не записаны — повторяю…» — тоже здесь и по той же причине:
      // слой дорожек повторяет запись на любой странице.
      installWriteRetryNotice(translate)
    },
  }
}