// gnauralcity GCY3.1 (GCY-D23): аудио — ws-команды браузера и события сервера `audio_*` и гарды
// входящих команд. Часть протокола GnauralCore (точка входа — `./index.ts`); перенесено из прежнего
// общего `SharedPasCore/ts/protocol.ts` без изменения кода. Правки при переносе: импорты, тип
// параметра `isAudioBrowserMessage` и обёртка аудио-ветвей прежнего `isBrowserMessage` в свой гард
// `isValidAudioBrowserMessage` (объединения `BrowserMessage`/`ServerEvent` и их гард собирает хост).
//
// GCY3.7 (GCY-D23, GCY-D25, GCY-D35): команды ЭЭГ-режимов со звуком (`audio_alpha_relaxation_start/stop`,
// `audio_sleep_drowse_start/stop`) ушли к владельцу, который их шлёт, — в `BodyMonitorCore/ui/protocol.ts`
// (игровые панели BodyMonitor; обслуживает их хост MindWave). Провод прежний: те же строки `type`, та же
// проверка формы. Здесь остались только команды, которые обслуживает сам компонент, — их заявляет его
// серверный модуль. Сужение по префиксу `isAudioBrowserMessage` удалено: после переноса префикс `audio_`
// больше не означает «аудио-команда компонента», и предикат лгал бы на ЭЭГ-типах.

import { isNonNegativeNumber, isNumber, isRecord } from '../../../SharedPasCore/ts/json-line'
import type { GnauralScheduleData } from './schedule'

export type AudioFileKind = "wav" | "flac" | "gnaural"

export type AudioTransportState = "idle" | "loading" | "playing" | "paused" | "stopping"

export type AudioRenderState = "idle" | "rendering" | "ready" | "failed"

export interface AudioStartRequest {
  readonly type: "audio_start"
  readonly filePath: string
  /**
   * editor-tabs ET3.4 (ET-D3, п. 14 владельца): откуда стартовать — локальный плейхед вкладки, в которой
   * нажали Пуск. Без поля — как раньше: с курсора сессии (последняя перемотка в простое), иначе с 0.
   */
  readonly startSec?: number
}

export interface AudioStopRequest {
  readonly type: "audio_stop"
}

export interface AudioPauseRequest {
  readonly type: "audio_pause"
}

export interface AudioResumeRequest {
  readonly type: "audio_resume"
}

export interface AudioSeekRequest {
  readonly type: "audio_seek"
  readonly positionSec: number
}

export interface AudioSetVolumeRequest {
  readonly type: "audio_set_volume"
  readonly left: number
  readonly right: number
}

/**
 * ET1.1 (ET-D23): подписка сокета на внешние правки .gnaural. Путь ДОБАВЛЯЕТСЯ к уже наблюдаемым этим
 * сокетом (повтор того же пути — no-op); снять один путь — `AudioUnsubscribeScheduleRequest`.
 * `filePath: null` — «снять ВСЕ подписки этого сокета». Решение ET1.1: форма `null` оставлена годной —
 * замок `MindWaveCore/server/browser-message-guards.test.ts` держит вердикты гардов на фиксированном
 * корпусе, где `{filePath: null}` годен, и страница зовёт её при размонтировании.
 */
export interface AudioSubscribeScheduleRequest {
  readonly type: "audio_subscribe_schedule"
  readonly filePath: string | null
}

/** ET1.1 (ET-D23): снять наблюдение ОДНОГО пути у этого сокета; неизвестный путь — no-op. */
export interface AudioUnsubscribeScheduleRequest {
  readonly type: "audio_unsubscribe_schedule"
  readonly filePath: string
}

/**
 * score-levels-wait SLW-D15 (F-0144): «Остановить всё» единого диалога зависших рендеров — гасит все рендеры в состоянии
 * `retrying`, ставит на их ключи содержимого отметку «остановлено» (SLW-D14) и публикует `render_status` `stopped`.
 */
export interface RenderStopAllRequest {
  readonly type: "render_stop_all"
}

/** SLW-D15: «Запустить снова» — снимает все отметки «остановлено» и публикует `render_status` `cleared`. */
export interface RenderRestartAllRequest {
  readonly type: "render_restart_all"
}

/**
 * SLW-D18: «Перерисовать всё» — для файла `filePath`: гасит его идущие рендеры (зависшие и здоровые), снимает его
 * отметки, удаляет его кэш рендеров и публикует `render_status` `cleared` с `redraw: true`.
 */
export interface RenderRedrawRequest {
  readonly type: "render_redraw"
  readonly filePath: string
}

/**
 * F-0186: страница закрывается (вкладку закрыли, перезагрузили или увели на другой адрес). Когда так ушла последняя, сервер
 * ждёт возвращения (`server/page-absence.ts`) и останавливает звук. Ответа нет. Шлёт `announcePageClosing` (`ws-routes.ts`).
 */
export interface AudioPageClosingNotice {
  readonly type: "audio_page_closing"
}

export type AudioBrowserMessage =
  | AudioStartRequest
  | AudioStopRequest
  | AudioPauseRequest
  | AudioResumeRequest
  | AudioSeekRequest
  | AudioSetVolumeRequest
  | AudioSubscribeScheduleRequest
  | AudioUnsubscribeScheduleRequest
  | RenderStopAllRequest
  | RenderRestartAllRequest
  | RenderRedrawRequest
  | AudioPageClosingNotice

/**
 * ET-D20. Кто запустил движок: `client` — пользователь (`audio_start` клиента по вебсокету),
 * `host` — хост через API модуля (ЭЭГ-режимы, replay MindWave: сгенерированные временные файлы).
 */
export type AudioStartedBy = "client" | "host"

export interface AudioStatusEvent {
  readonly type: "audio_status"
  readonly transportState: AudioTransportState
  readonly renderState: AudioRenderState
  readonly filePath?: string
  readonly fileKind?: AudioFileKind
  /**
   * ET-D20. Кто запустил движок для текущего `filePath`: пользовательский старт получает вкладку
   * редактора, сгенерированный хостом — нет. Отсутствует, пока в этом процессе ничего не запускали.
   */
  readonly startedBy?: AudioStartedBy
  readonly runId?: string
  readonly renderRunId?: string
  readonly positionSec?: number
  readonly durationSec?: number
}

export interface AudioProgressEvent {
  readonly type: "audio_progress"
  readonly positionSec: number
  /** 1-based loop index during multi-loop playback (TP2.2). Absent for single-loop or an older cli. */
  readonly loop?: number
}

export interface AudioErrorEvent {
  readonly type: "audio_error"
  readonly message: string
  readonly filePath?: string
}

export interface AudioExitEvent {
  readonly type: "audio_exit"
  readonly role: "playback" | "render"
  readonly exitCode: number
  readonly runId?: string
  readonly filePath?: string
}

export interface AudioRenderProgressEvent {
  readonly type: "audio_render_progress"
  readonly filePath: string
}

export interface AudioRenderDoneEvent {
  readonly type: "audio_render_done"
  readonly filePath: string
  readonly tempWavPath: string
}

export interface AudioScheduleLoadedEvent {
  readonly type: "audio_schedule_loaded"
  readonly filePath: string
  readonly schedule: GnauralScheduleData
  readonly loadedAtMs?: number
}

export interface AudioScheduleChangedEvent {
  readonly type: "audio_schedule_changed"
  readonly filePath: string
}

/**
 * pcm-viz PCV1.1 (PCV-D3): ответ `GET /api/audio/clip-summary?path=` — сводка аудиофрагмента PCM-голоса,
 * посчитанная по ВЫХОДУ ДВИЖКА (`--convert-audio`: 44100 Гц, стерео, 16 бит — ровно то, что он играет).
 * Длительность, моно→стерео, ресемплинг и отказы совпадают с воспроизведением по построению.
 *
 * `revision` — отпечаток содержимого исходного файла (sha1): та же строка — та же сводка; клиент
 * держит сводки на сессию по паре «путь + ревизия» (PCV-D14).
 */
export interface AudioClipSummary {
  readonly ok: true
  /** Разрешённый путь исходника — как его видит сервер. */
  readonly filePath: string
  readonly revision: string
  readonly sampleRate: number
  readonly frameCount: number
  readonly durationSec: number
  /** Кадров в ведре; последнее ведро может быть короче (его значения — по тем кадрам, что в нём есть). */
  readonly bucketFrames: number
  readonly bucketCount: number
  /** base64 little-endian float32: на ведро `[minL, maxL, rmsL, minR, maxR, rmsR]` (6 · bucketCount
   *  чисел), отсчёты в долях полной шкалы −1…1 — как у `spectrogram:peaks`, по каналу. min/max — сырые
   *  (сдвиг нуля виден), rms — СЛЫШИМЫЙ: без среднего ведра (ведро — период 20 Гц). */
  readonly peaksB64: string
  /** Слышимый RMS всего клипа (мощности вёдер без их средних): по каналам и общий `sqrt((rmsL² + rmsR²) / 2)`. */
  readonly rmsL: number
  readonly rmsR: number
  readonly rms: number
  /** Спектральный центроид, взвешенный энергией, по моно-сумме (L+R)/2 без её среднего, по спектру от
   *  20 Гц; `null` — слышимого звука нет. */
  readonly centroidHz: number | null
}

/** Движок не загрузит файл (PCV-D3): текст отказа — его собственный. Не HTTP-ошибка. */
export interface AudioClipSummaryRefusal {
  readonly ok: false
  readonly filePath: string
  readonly revision: string
  readonly reason: string
}

export type AudioClipSummaryResponse = AudioClipSummary | AudioClipSummaryRefusal

/**
 * pcm-viz PCV3.3 (PCV-D21): ответ `GET /api/audio/solo-levels?path=<.gnaural>&solo=<id,id,…>` — уровень НАБОРА
 * голосов по рендеру движка (тот же, что у соло-волн: кэш рендеров, глушение по проекту, одна петля), без
 * анализа спектрограммы. Мера — как у сводки клипа: ведро 50 мс, RMS слышимый (без среднего ведра), каналы —
 * `sqrt((rmsL² + rmsR²) / 2)`. `revision` — отпечаток содержимого рендера: та же строка — те же уровни.
 */
export interface AudioSoloLevels {
  readonly ok: true
  readonly filePath: string
  /** Набор голосов — отсортирован, без повторов (как его понял сервер). */
  readonly solo: readonly number[]
  readonly revision: string
  readonly sampleRate: number
  readonly frameCount: number
  readonly durationSec: number
  readonly bucketFrames: number
  readonly bucketCount: number
  /** base64 little-endian float32, одно число на ведро (декодер — `decodeClipSummaryPeaks`). */
  readonly rmsB64: string
  /** Не присылается: поле есть, чтобы `pending === true` отличало ответ «ещё считается» (SLW-D2). */
  readonly pending?: false
}

/**
 * score-levels-wait SLW-D2 (F-0144): ответ «ещё считается». Рендер набора идёт на всю длину расписания (у 4-часового
 * — около минуты); сервер ждёт его не дольше `SOLO_LEVELS_POLL_MS` (SLW-D6) и, не дождавшись, отвечает этим, а
 * рендер продолжается. Клиент спрашивает тот же набор снова — повтор присоединяется к идущему рендеру или берёт готовый.
 * Сервер старой сборки этого ответа не шлёт (SLW-D4).
 */
export interface AudioSoloLevelsPending {
  readonly ok: true
  readonly pending: true
  readonly filePath: string
  /** Набор голосов — как его понял сервер (отсортирован, без повторов). */
  readonly solo: readonly number[]
  /** SLW-D5: ход работы; нет — сервер SLW1.1/SLW1.2 (надпись без процента и без застоя, SLW-D4). */
  readonly progress?: WorkProgress
}

export type AudioSoloLevelsResponse = AudioSoloLevels | AudioSoloLevelsPending

/** SLW-D9: где стоял движок, когда пропуск счёл рендер зависшим (стадия и предмет — из строки пульса движка). */
export interface WorkStall {
  /** Номер попытки, которая зависла (следующая — `attempt` хода). */
  readonly attempt: number
  readonly stage: string
  readonly what: string
}

/**
 * score-levels-wait SLW-D5 (F-0144): ход долгой работы — сигнал жизни в ответе «ещё считается».
 *   * `rendering` — движок рендерит набор: `done`/`total` — кадры (из строки пульса движка, SLW-D7), `serial` —
 *     счётчик жизни движка; до первой строки пульса (и у движка старой сборки) — `null`;
 *   * `reading` — сервер читает готовый WAV в уровни: `done`/`total` — вёдра, `serial` — прочитанные вёдра.
 * `serial` монотонен в пределах попытки; `attempt` — номер попытки рендера (после застоя — следующий, SLW-D9);
 * `stall` — последний застой этой работы (повтор идёт сам), `null` — застоя не было.
 */
export interface WorkProgress {
  readonly phase: "rendering" | "reading"
  readonly done: number | null
  readonly total: number | null
  readonly serial: number | null
  readonly attempt: number
  readonly stall: WorkStall | null
  /** load-aware-deadlines LAD-D10: рендер стоит, потому что ему не дают процессор; поля нет — идёт (или сервер старой сборки). */
  readonly waitsForCpu?: boolean
}

/** SLW-D6 (владелец, треб. 3: P = 1 с): сервер держит запрос уровней до готовности, но не дольше этого. */
export const SOLO_LEVELS_POLL_MS = 1_000

/** SLW-D13: код отказа «рендер остановлен пользователем» (HTTP — тело `RenderStoppedRefusal`, ws — поле `code`). */
export const RENDER_STOPPED_CODE = "render-stopped"

/** SLW-D13: тело HTTP-отказа «остановлено» (`/api/audio/file`, `/api/audio/solo-levels`) — не 2xx. */
export interface RenderStoppedRefusal {
  readonly error: string
  readonly code: typeof RENDER_STOPPED_CODE
  /** Ключ содержимого (SLW-D14): по нему клиент узнаёт свой `cleared`. */
  readonly key: string
}

/** SLW-D15: вид рендера в диалоге («волны» или «спектр» пропуск не различает — задание у них общее). */
export type RenderStatusKind = "full" | "chunk" | "export"

/** SLW-D15: диагностика зависшего или остановленного рендера — строка единого диалога (все четыре группы). */
export interface RenderStallDiagnostics {
  /** Ключ содержимого (SLW-D14). */
  readonly key: string
  readonly filePath: string
  /** Набор: `mix` — микс, иначе `solo:<id,id,…>`. */
  readonly set: string
  readonly kind: RenderStatusKind
  /** Запрошенный интервал куска, секунды; у полного рендера и экспорта — `null`. */
  readonly rangeSec: readonly [number, number] | null
  /** Где застрял движок — стадия и предмет из последней строки пульса. */
  readonly stage: string | null
  readonly what: string | null
  /** Номер зависшей попытки. */
  readonly attempt: number
  readonly stalledSec: number
  readonly elapsedSec: number
  readonly pid: number | null
  readonly serial: number | null
  readonly done: number | null
  readonly total: number | null
  /** Время события на сервере (мс эпохи). */
  readonly atMs: number
}

/**
 * SLW-D15: состояние рендеров с застоем в ws-теме `"ui"`. `retrying` — завис, повтор идёт сам; `stopped` — погашен
 * «Остановить всё», отметка стоит (SLW-D14). `cleared` — строки с ключами `keys` больше нет (рендер дошёл или
 * отказал, отметку сняли «Запустить снова» или правка файла); `redraw: true` — «Перерисовать всё» файла `filePath`:
 * его потребители спрашивают всё, что показано, заново.
 */
export type RenderStatusEvent =
  | ({ readonly type: "render_status"; readonly state: "retrying" | "stopped" } & RenderStallDiagnostics)
  | {
    readonly type: "render_status"
    readonly state: "cleared"
    readonly filePath: string
    readonly keys: readonly string[]
    readonly redraw: boolean
  }

/** Чисел на ведро в `AudioClipSummary.peaksB64`: `[minL, maxL, rmsL, minR, maxR, rmsR]`. */
export const CLIP_SUMMARY_PEAK_STRIDE = 6

/** `peaksB64` → float32 (6 · bucketCount чисел). Один декодер на браузер и сервер. */
export const decodeClipSummaryPeaks = (aPeaksB64: string): Float32Array => {
  const binary = atob(aPeaksB64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Float32Array(bytes.buffer, 0, Math.floor(binary.length / 4))
}

export type AudioServerEvent =
  | AudioStatusEvent
  | AudioProgressEvent
  | AudioErrorEvent
  | AudioExitEvent
  | AudioRenderProgressEvent
  | AudioRenderDoneEvent
  | AudioScheduleLoadedEvent
  | AudioScheduleChangedEvent
  | RenderStatusEvent

const isUnitInterval = (value: unknown): value is number => {
  return isNumber(value) && value >= 0 && value <= 1
}

/**
 * Аудио-часть прежнего общего `isBrowserMessage`: его ветки `audio_*` без изменения (кроме ЭЭГ-режимов,
 * с GCY3.7 — `isValidBodyMonitorAudioModeMessage` в BodyMonitorCore), `false` на всё прочее. Хост собирает свой `isBrowserMessage` из гардов владельцев (MindWave —
 * `MindWaveCore/server/protocol.ts`); что вердикты не изменились, запирает
 * `MindWaveCore/server/browser-message-guards.test.ts`.
 */
export const isValidAudioBrowserMessage = (value: unknown): value is AudioBrowserMessage => {
  if (!isRecord(value)) {
    return false
  }

  if (value.type === "audio_start") {
    return typeof value.filePath === "string" && value.filePath.trim() !== "" &&
      (value.startSec === undefined || isNonNegativeNumber(value.startSec))
  }

  if (value.type === "audio_stop") {
    return true
  }

  if (value.type === "audio_pause") {
    return true
  }

  if (value.type === "audio_resume") {
    return true
  }

  if (value.type === "audio_seek") {
    return isNonNegativeNumber(value.positionSec)
  }

  if (value.type === "audio_set_volume") {
    return isUnitInterval(value.left) && isUnitInterval(value.right)
  }

  if (value.type === "audio_subscribe_schedule") {
    return value.filePath === null || (typeof value.filePath === "string" && value.filePath.trim() !== "")
  }

  if (value.type === "audio_unsubscribe_schedule") {
    return typeof value.filePath === "string" && value.filePath.trim() !== ""
  }

  // SLW-D15, SLW-D18: команды единого диалога зависших рендеров.
  if (value.type === "render_stop_all" || value.type === "render_restart_all") {
    return true
  }

  if (value.type === "render_redraw") {
    return typeof value.filePath === "string" && value.filePath.trim() !== ""
  }

  if (value.type === "audio_page_closing") {
    return true
  }

  return false
}
