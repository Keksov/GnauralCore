// GCY1.4 (план gnauralcity, GCY-D29): что GnauralCore регистрирует в ws-транспорте оболочки
// (`HostKitCore/ui/ws/ws.ts`, алиас `@hostkit`). Транспорт протоколов не знает; до GCY1.4 эти три
// куска аудио-знания жили в хосте: список отвечаемых команд и маршрут `spectrogram:*` — в
// `MindWaveCore/ui/services/ws.ts`, обработчик `audio_*` — первым в
// `MindWaveCore/ui/services/register-ws-handlers.ts`. Перенесены без изменения поведения;
// регистрирует их `createGnauralPlugin` (`plugin.ts`) — там же сказано, почему порядок важен.
import { applyRenderStatus, resetRenderStall } from './composables/render-stall-state'
import { getSoloLevelsStore } from './composables/solo-levels-store'
import type { AudioBrowserMessage, AudioServerEvent } from './protocol'
import { useAudioStore } from './stores/audio'

// ── FSC3.2a + LC3.2 — КОМАНДЫ, ОТПРАВКА КОТОРЫХ ЗАВОДИТ ЧАСЫ ЖИВОСТИ КАНАЛА ─────────────────────
//
// Механизм часов (зачем они, как гасятся, срок) — в транспорте, `HostKitCore/ui/ws/ws.ts`. Здесь —
// СОСТАВ: обоснование перенесено сюда из хоста дословно вместе со списком (GCY1.4).
//
// ПОЧЕМУ СПИСОК КОМАНД ИМЕННО ТАКОЙ — ИЗМЕРЕНО, А НЕ ВЫВЕДЕНО (проба
// uitest/src/probe-fsc32a-response.ts, здоровый канал, настоящий сервер, 5 прогонов):
//   audio_stop   → ответ 3 / 5 / 6 / 7 / 10 мс   (audio_status)
//   audio_pause  → ответ 2 / 3 / 13 / 78 / 88 мс (audio_error в простое, audio_status в игре)
//   audio_resume → ответ 3 / 90 мс               (audio_error в простое)
//   audio_seek   → ответ 3 / 107 мс              (audio_status / audio_progress)
// А ВОТ ЧЕГО ЗДЕСЬ НЕТ И ПОЧЕМУ: `audio_subscribe_schedule` собственного ответа НЕ ИМЕЕТ ВОВСЕ —
// измерено 3 из 3 («ответ не пришёл за 5000 мс»), и по коду сервера (ui-ws-handler.ts:296-307) он
// действительно молча правит подписку. Включить его в список значило бы завести ложные
// срабатывания на ровном месте. Сообщения реплея и телеметрии сюда тоже не входят: их отклик я не
// мерил, а список обязан состоять только из измеренного.
//
// ── LC3.2: РОЛЬ ЭТОГО СПИСКА ИЗМЕНИЛАСЬ, А СОСТАВ — НЕТ. ЧИТАТЬ ОБЯЗАТЕЛЬНО. ───────────────────
//
// Список остался ТЕМ ЖЕ, но держится он теперь на другом. РАНЬШЕ его несущим свойством было «сервер
// на это ИЗМЕРЕННО отвечает» — часы гасило любое входящее, поэтому команда без ответа означала часы,
// которые нечем погасить. ТЕПЕРЬ гасит только `ui_echo_ack`, и гасится он НЕЗАВИСИМО от того,
// ответил ли сервер на саму команду. Свойство «отвечаема» перестало быть несущим: с ним ушла и
// причина, по которой список обязан был состоять именно из отвечаемых команд.
//
// ЧЕМ ОН ДЕРЖИТСЯ ТЕПЕРЬ: это «команды, чью доставку мы хотим проверить» — те, потеря которых
// молча расходит состояние окна с состоянием движка (остановить, поставить на паузу, продолжить,
// перемотать). Ровно из-за их потери и заведён QA-I47.
//
// ПОЧЕМУ СПИСОК ВСЁ РАВНО НЕ РАСШИРЯЕТСЯ — ДВЕ ПРИЧИНЫ, И ВТОРАЯ ГЛАВНАЯ:
//   1. LC-D7 прямо запрещает расширять его без собственного замера: `replay_*` и
//      `audio_subscribe_schedule` ходят через тот же `send()`, и их отклик не мерился ни разу;
//   2. каждое взведение часов теперь стоит ОДНОГО лишнего сообщения `ui_echo` (LC-D13 п.4). Часы на
//      КАЖДУЮ отправку — это эхо на каждую отправку, то есть трафик и срабатывания на ровном месте.
//      (Запросы спектрограммы, которых окно шлёт до 30 за 8 с, сюда НЕ попадают. До GCY1.4 они
//      уходили мимо `send()` — через транспортный `sendSpectrogram`, у которого часов не было вовсе;
//      с GCY1.4 `sendSpectrogram` (plugin.ts) идёт через тот же `send()`, но типов `spectrogram:*`
//      в этом списке нет — и часов у них по-прежнему нет. Не добавлять.)
//
// СОСТАВ НЕ ТРОНУТ НАРОЧНО: менять сразу и правило гашения, и список взведения — значит потерять
// возможность сказать, что именно подействовало.
export const GNAURAL_ANSWERED_MESSAGE_TYPES: readonly string[] = [
  'audio_stop',
  'audio_pause',
  'audio_resume',
  'audio_seek',
]

// Ответы спектрограммы — всем подписчикам (у каждого SpectrogramView свой композабл, у стерео-разбивки
// их два), мимо одноадресного `dispatch`: тот отдал бы сообщение только первому обработчику, и второй
// вид (например, правый канал) не получил бы своих ответов и крутился бы вечно. Транспорт делает это
// для любого зарегистрированного префикса (`registerPrefixChannel`); префикс — наш.
export const SPECTROGRAM_MESSAGE_PREFIX = 'spectrogram:'

/**
 * F-0186: сказать серверу, что страница закрывается. Событий два, потому что одного не хватает (замер 2026-12-31):
 * Firefox при перезагрузке и переходе закрывает сокет ДО `pagehide`, а `beforeunload` не приходит, когда вкладку
 * закрывают программно. Лишнее слово безвредно: если человек остался на странице, её следующее сообщение его снимает.
 */
export function announcePageClosing(
  aPage: Pick<EventTarget, 'addEventListener'>,
  aSend: (aMessage: AudioBrowserMessage) => unknown,
): void {
  const say = (): void => { aSend({ type: 'audio_page_closing' }) }
  aPage.addEventListener('beforeunload', say)
  aPage.addEventListener('pagehide', say)
}

function isAudioEvent(event: { readonly type: string }): boolean {
  return event.type.startsWith('audio_')
}

/**
 * Обработчик `audio_*` → аудио-стор. Стор берётся ВНУТРИ обработчика, в момент события (как и до
 * GCY1.4). Функция одна на модуль — повторная регистрация того же обработчика транспортом — no-op
 * (множество), это и держит идемпотентность установки плагина (см. `plugin.ts`).
 * GCY3.1 (GCY-D23): тип события — СВОЯ часть протокола, `AudioServerEvent` (объединение `ServerEvent`
 * собирает хост). Это объявление, а не проверка: транспорт отдаёт сюда любое входящее (`ws.ts`,
 * «ТИПЫ»), поэтому проверка префикса первой строкой остаётся.
 */
export function handleAudioEvent(event: AudioServerEvent): boolean {
  if (!isAudioEvent(event)) {
    return false
  }

  const audio = useAudioStore()

  switch (event.type) {
    case 'audio_status':
      audio.handleStatus(event)
      return true
    case 'audio_progress':
      audio.handleProgress(event)
      return true
    case 'audio_error':
      audio.handleError(event)
      return true
    case 'audio_exit':
      audio.handleExit(event)
      return true
    case 'audio_schedule_loaded':
      audio.handleScheduleLoaded(event)
      return true
    case 'audio_schedule_changed':
      audio.handleScheduleChanged(event)
      return true
  }

  return false
}

/**
 * score-levels-wait SLW-D15 (F-0144): `render_status` — состояние зависших и остановленных рендеров (сервер шлёт его в
 * тему «ui» и снимком на открытии сокета). SLW1.5: `cleared` — потребители спрашивают снова; здесь — стор уровней
 * партитуры (его наборы с этими ключами и, на «Перерисовать всё», все наборы файла). SLW1.6: всё событие — в состояние
 * зависших рендеров (render-stall-state.ts): строки единого диалога, места показа потребителей и их повторное открытие на
 * `cleared`. Сначала стор уровней, потом состояние: порядок для стора безразличен, а слушатели `cleared` мест показа
 * видят строку уже снятой. Тип не начинается с `audio_` — отдельный обработчик, тоже без состояния.
 */
export function handleRenderStatusEvent(event: AudioServerEvent): boolean {
  if (event.type !== 'render_status') {
    return false
  }
  if (event.state === 'cleared') {
    getSoloLevelsStore().handleRenderCleared(event)
  }
  applyRenderStatus(event)
  return true
}

/**
 * SLS-D2 (F-0091): переход связи → аудио-стор. Всякое состояние, кроме `connected`, делает снимок
 * прошлого подключения устаревшим: и обрыв (`disconnected`), и начало нового подключения
 * (`connecting`) — сервер пришлёт новый снимок на открытии. Стор берётся в момент перехода, как и в
 * `handleAudioEvent`.
 */
export function handleConnectionState(aState: string): void {
  // SLW1.6: строки зависших рендеров прошлого сокета могли устареть (`cleared` ушёл, пока связи не было); снимок
  // открытия нового сокета (`ws.open` GnauralCore, после `audio_status`) пришлёт текущие заново. Сброс — в самый
  // момент подключения (`sync`, раньше любого сообщения нового сокета); пока связи нет, диалог показывает прежнее.
  if (aState === 'connected') {
    resetRenderStall()
    return
  }

  useAudioStore().noteConnectionLost()
}
