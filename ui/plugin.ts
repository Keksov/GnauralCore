import type { BrowserMessage, SpectrogramClientMessage, SpectrogramServerMessage } from '@protocol'
import type { WsTransport } from '@hostkit/ws/ws'
import { watch, type InjectionKey, type Plugin, type Ref } from 'vue'

import { installProjectOpenFailureNotice, installRequestFailureNotice } from './composables/request-failure-notice'
import { installWriteRetryNotice } from './composables/write-retry-notice'
import {
  GNAURAL_ANSWERED_MESSAGE_TYPES,
  SPECTROGRAM_MESSAGE_PREFIX,
  handleAudioEvent,
  handleConnectionState,
} from './ws-routes'

export type GnauralConnectionState = 'connecting' | 'connected' | 'disconnected'

/**
 * GCY1.4 (GCY-D29). То, что лежит под `GNAURAL_WS_KEY`: ВЕСЬ ws-транспорт оболочки
 * (`HostKitCore/ui/ws/ws.ts` — те же функции и тот же `Ref` `connectionState`, не копия), увиденный
 * через аудио-протокол, плюс пара спектрограммы, которую GnauralCore строит сам поверх `send` и
 * своего префиксного канала. Весь — не ради компонентов GnauralCore (им нужна малая часть), а потому
 * что пробы и сценарии uitest (около двадцати файлов, напр. `probe-lc34-guards.ts`,
 * `probe-lc31a-ui-echo.ts`) достают ws со страницы именно по `Symbol(gnaural-ws)` и зовут на нём
 * `send`, `sendUiEcho`, `registerHandler`, `watchChannelLiveness`, `connectionState`,
 * `sendSpectrogram`. Тип, унаследованный от транспорта, держит это обещание компилятором.
 * Импорт ТИПА из HostKitCore — разрешённое направление (модуль → HostKitCore, GCY-D1).
 */
export interface GnauralWsService extends WsTransport<BrowserMessage> {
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

export function createGnauralPlugin(options: { readonly ws: WsTransport }): Plugin {
  return {
    install(app) {
      // GCY1.4: аудио-знание, которое до этого шага хост держал в своём транспорте и в
      // register-ws-handlers.ts, регистрирует сам модуль (что именно и почему — ws-routes.ts).
      const ws = options.ws
      // ПОРЯДОК. Транспорт отдаёт событие обработчикам по порядку регистрации до первого `true`, и
      // в MindWave хост ставит этот плагин ПЕРВЫМ — раньше своих обработчиков реплея и раньше
      // BodyMonitorCore (`MindWaveCore/ui/src/boot/module-plugins.ts`), чтобы `audio_*` стоял первым,
      // как стоял в прежнем register-ws-handlers.ts.
      // ИДЕМПОТЕНТНОСТЬ (прежний `ensureDefaultWsHandlersRegistered` держал её флагом): обработчик —
      // одна функция на модуль, а транспорт хранит обработчики и отвечаемые типы множествами и отдаёт
      // тот же канал на тот же префикс, — повторная установка на тот же транспорт ничего не меняет.
      ws.registerHandler(handleAudioEvent)
      ws.registerAnsweredTypes(GNAURAL_ANSWERED_MESSAGE_TYPES)
      // SLS-D2 (F-0091): «состояние движка известно» относится к ТЕКУЩЕМУ подключению. `sync` — чтобы
      // сброс случился в самый момент перехода, раньше любого сообщения нового сокета (снимок
      // открытия приходит уже после `connected`). Одна такая подписка на установку плагина.
      watch(ws.connectionState, handleConnectionState, { flush: 'sync' })
      const spectrogram = ws.registerPrefixChannel(SPECTROGRAM_MESSAGE_PREFIX)
      const gnauralWs: GnauralWsService = {
        ...ws,
        // Типов `spectrogram:*` среди отвечаемых нет — часов эта отправка не заводит, ровно как
        // прежний транспортный `sendSpectrogram` (см. ws-routes.ts).
        sendSpectrogram: (message) => ws.send(message),
        onSpectrogram: (handler) => spectrogram.subscribe(handler),
      }
      app.provide(GNAURAL_WS_KEY, gnauralWs)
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