import type { AudioBrowserMessage, SpectrogramClientMessage, SpectrogramServerMessage } from './protocol'
import type { WsTransport } from '@hostkit/ws/ws'
import { watch, type InjectionKey, type Plugin, type Ref } from 'vue'

import type { MenuNode } from './components/app-menu/menu-node'
import { PERF_LOG_ENABLED } from './composables/perf-log'
import { installEditWaitNotice, installProjectOpenFailureNotice, installRequestFailureNotice } from './composables/request-failure-notice'
import { installWriteRetryNotice } from './composables/write-retry-notice'
import { installClipSummaryRouteMissingNotice } from './composables/clip-summary-notice'
import { useAudioStore } from './stores/audio'
import { holdMainPageLock } from './ui-profiles/main-page'
import { configureViewKeys, type HostKeyFunction } from './view-keys'
import {
  GNAURAL_ANSWERED_MESSAGE_TYPES,
  SPECTROGRAM_MESSAGE_PREFIX,
  announcePageClosing,
  handleAudioEvent,
  handleConnectionState,
  handleRenderStatusEvent,
} from './ws-routes'

export type GnauralConnectionState = 'connecting' | 'connected' | 'disconnected'

/** GCY4.1 (GCY-D14): тип пунктов меню хоста (`GnauralPluginOptions.menuItems`) — часть контракта плагина. */
export type { MenuNode }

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
 * GCY3.1 (GCY-D23): `send` типизирован СВОЕЙ частью протокола — модуль шлёт через него только
 * `audio_*` (транспорт плеера, подписка на расписание AudioPage); объединение `BrowserMessage` собирает
 * хост, модулю оно не известно. Спектрограмма идёт своей парой ниже.
 */
export interface GnauralWsService extends WsTransport<AudioBrowserMessage> {
  readonly connectionState: Ref<GnauralConnectionState>
  send(message: AudioBrowserMessage): boolean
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
  /** Send a spectrogram client message (additive protocol, outside AudioBrowserMessage). */
  sendSpectrogram(message: SpectrogramClientMessage): boolean
  /** Subscribe to spectrogram server messages; returns an unsubscribe fn. */
  onSpectrogram(handler: (message: SpectrogramServerMessage) => void): () => void
}

export const GNAURAL_WS_KEY: InjectionKey<GnauralWsService> = Symbol('gnaural-ws')

/**
 * gnauralcity GCY2.2 — ТОЧКА РАСШИРЕНИЯ «пункты меню AudioPage» (GCY-D18; различия продуктов — через
 * опции плагина, GCY-D7). Что лежит под ключом — пункты хоста ровно в том виде, в каком хост их
 * передал опцией `menuItems`; AudioPage берёт их `inject`-ом (по умолчанию — пусто) и ставит в «Меню»
 * после разделов редактора, перед «Настройками» и «Выходом» (`buildMenuModel`).
 *
 * Контракт (полностью его опишет README модуля, GCY4.4):
 *  - пункт — тот же `MenuNode`, что и у модуля: подпись — ключ i18n приложения (сообщения хоста или
 *    оболочки), `children` — подменю, `run` — действие листа;
 *  - `id` — в пространстве имён хоста (`host.*`): по id меню ищет листья и ведёт список недавних, и
 *    совпадение с командой модуля спутало бы их;
 *  - служебные пункты помечаются `noMru: true` у КАЖДОГО листа (список недавних читает поле листа);
 *  - модуль не знает, что это за пункты, и не ветвится по хосту. MindWave пунктов не передаёт.
 */
export const GNAURAL_HOST_MENU_ITEMS_KEY: InjectionKey<readonly MenuNode[]> = Symbol('gnaural-host-menu-items')

export interface GnauralPluginOptions {
  /** ws-транспорт оболочки (`HostKitCore/ui/ws/ws.ts`). */
  readonly ws: WsTransport
  /**
   * GCY4.3 (GCY-D22): функция имён оболочки — `hostKey` из `@hostkit/app/host-keys`. Ею модуль строит
   * имена всех своих ключей localStorage (`./view-keys.ts`): префикс у хоста один —
   * `configureHostKeys({ keyPrefix })`, тот же, что у каркаса панелей и ключа языка. MindWave —
   * `mindwave-` (сохранённый вид владельца на месте), Gnauralcity — `gnauralcity-`.
   */
  readonly hostKey: HostKeyFunction
  /** Пункты меню AudioPage от хоста — см. `GNAURAL_HOST_MENU_ITEMS_KEY`. */
  readonly menuItems?: readonly MenuNode[]
}

export function createGnauralPlugin(options: GnauralPluginOptions): Plugin {
  return {
    install(app) {
      // GCY4.3: имена ключей вида — ПЕРВЫМ делом: всё ниже (и всё, что смонтируется потом) берёт их уже
      // с префиксом хоста. Сами имена строятся только в момент обращения, не при импорте (view-keys.ts).
      configureViewKeys(options.hostKey)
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
      // score-levels-wait SLW-D15: состояние зависших рендеров (`render_status`) — свой обработчик, сразу за аудио.
      ws.registerHandler(handleRenderStatusEvent)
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
      // F-0186: последняя закрытая страница уносит звук с собой. Юниты ставят плагин без окна.
      if (typeof window !== 'undefined') announcePageClosing(window, (aMessage) => ws.send(aMessage))
      // ui-profiles UIP-D5: замена вида спрашивает, не открыта ли программа ещё в одном окне.
      holdMainPageLock()
      app.provide(GNAURAL_HOST_MENU_ITEMS_KEY, options.menuItems ?? [])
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
      // LAD2.4 (F-0151): правка ждёт записи из-за нехватки процессора — не отказ, но и не молчание.
      installEditWaitNotice(translate)
      // QF9 (замечание 2 критика): проект файла не открылся — история правок и вид не пишутся до
      // переоткрытия; одно сообщение на неудачное открытие, по той же причине и в том же месте.
      installProjectOpenFailureNotice(translate)
      // QF1 (F-0070, QF-D1): плашка «правки не записаны — повторяю…» — тоже здесь и по той же причине:
      // слой дорожек повторяет запись на любой странице.
      installWriteRetryNotice(translate)
      // pcm-viz PCV-D13: сервер старой сборки не знает сводок клипов — одна подсказка за сессию; клипы и
      // новые графики PCM-голосов не рисуются, остальной редактор работает.
      installClipSummaryRouteMissingNotice(translate)
      // score-levels-wait SLW-D15 (F-0144): единый модальный диалог зависших рендеров — тоже здесь, а не страницей:
      // зависнуть может рендер любого потребителя, на любом экране. Окно отсоединённой панели его не ставит (проверка
      // в момент показа, render-stall-state.ts). Модуль с .vue — динамическим импортом: plugin.ts импортируют юниты.
      void import('./composables/render-stall-dialog-install').then((aModule) => {
        aModule.installRenderStallDialogUi({
          send: (aCommand) => ws.send(aCommand),
          // «Перерисовать всё» — файл главного окна (SLW-D18); стор берётся в момент щелчка.
          activeFilePath: () => useAudioStore().displayFilePath,
        })
      }).catch((aError: unknown) => {
        console.error('[render-stall] диалог зависших рендеров не установлен', aError)
      })
      // GCY4.1 (решение супервизора 6): профилировочный аппарат компонента (`perf-log.ts`) включает и
      // замеры Vue по компонентам — `app.config.performance`; до GCY4.1 это ставил хост MindWave в своём
      // boot-файле, читая флаг компонента глубоким импортом. Флаг — компонента, значит, и установка —
      // его: одна правка в perf-log.ts включает или гасит весь аппарат в любом хосте. Выключен (`false`)
      // — значение то же, что у Vue по умолчанию, поведение не меняется. Цена включённого — в perf-log.ts.
      app.config.performance = PERF_LOG_ENABLED
    },
  }
}