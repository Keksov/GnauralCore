// gnauralcity GCY3.1 (GCY-D23): аудио — ws-команды браузера и события сервера `audio_*` и гарды
// входящих команд. Часть протокола GnauralCore (точка входа — `./index.ts`); перенесено из прежнего
// общего `SharedPasCore/ts/protocol.ts` без изменения кода. Правки при переносе: импорты, тип
// параметра `isAudioBrowserMessage` и обёртка аудио-ветвей прежнего `isBrowserMessage` в свой гард
// `isValidAudioBrowserMessage` (объединения `BrowserMessage`/`ServerEvent` и их гард собирает хост).

import { isNonNegativeNumber, isNumber, isRecord } from '../../../SharedPasCore/ts/json-line'
import type { GnauralScheduleData } from './schedule'

export type AudioFileKind = "wav" | "flac" | "gnaural"

export type AudioTransportState = "idle" | "loading" | "playing" | "paused" | "stopping"

export type AudioRenderState = "idle" | "rendering" | "ready" | "failed"

export interface AudioStartRequest {
  readonly type: "audio_start"
  readonly filePath: string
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

export interface AudioAlphaRelaxationStartRequest {
  readonly type: "audio_alpha_relaxation_start"
  readonly durationMin: number
}

export interface AudioAlphaRelaxationStopRequest {
  readonly type: "audio_alpha_relaxation_stop"
}

export interface AudioSleepDrowseStartRequest {
  readonly type: "audio_sleep_drowse_start"
  readonly durationMin: number
}

export interface AudioSleepDrowseStopRequest {
  readonly type: "audio_sleep_drowse_stop"
}

export interface AudioSubscribeScheduleRequest {
  readonly type: "audio_subscribe_schedule"
  readonly filePath: string | null
}

export type AudioBrowserMessage =
  | AudioStartRequest
  | AudioStopRequest
  | AudioPauseRequest
  | AudioResumeRequest
  | AudioSeekRequest
  | AudioSetVolumeRequest
  | AudioAlphaRelaxationStartRequest
  | AudioAlphaRelaxationStopRequest
  | AudioSleepDrowseStartRequest
  | AudioSleepDrowseStopRequest
  | AudioSubscribeScheduleRequest

export interface AudioStatusEvent {
  readonly type: "audio_status"
  readonly transportState: AudioTransportState
  readonly renderState: AudioRenderState
  readonly filePath?: string
  readonly fileKind?: AudioFileKind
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

export type AudioServerEvent =
  | AudioStatusEvent
  | AudioProgressEvent
  | AudioErrorEvent
  | AudioExitEvent
  | AudioRenderProgressEvent
  | AudioRenderDoneEvent
  | AudioScheduleLoadedEvent
  | AudioScheduleChangedEvent

const isUnitInterval = (value: unknown): value is number => {
  return isNumber(value) && value >= 0 && value <= 1
}

// Сужение УЖЕ ПРИНЯТОГО сообщения по признаку `type.startsWith("audio_")` — так подсемьи различал и
// прежний общий протокол. Параметр — любое сообщение с `type`, а не `BrowserMessage`: объединение
// собирает хост, модуль его не знает. Форму входящего проверяет `isValidAudioBrowserMessage` ниже.
export const isAudioBrowserMessage = (value: { readonly type: string }): value is AudioBrowserMessage => {
  return value.type.startsWith("audio_")
}

/**
 * Аудио-часть прежнего общего `isBrowserMessage`: его ветки `audio_*` без изменения, `false` на всё
 * прочее. Хост собирает свой `isBrowserMessage` из гардов владельцев (MindWave —
 * `MindWaveCore/server/protocol.ts`); что вердикты не изменились, запирает
 * `MindWaveCore/server/browser-message-guards.test.ts`.
 */
export const isValidAudioBrowserMessage = (value: unknown): value is AudioBrowserMessage => {
  if (!isRecord(value)) {
    return false
  }

  if (value.type === "audio_start") {
    return typeof value.filePath === "string" && value.filePath.trim() !== ""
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

  if (value.type === "audio_alpha_relaxation_start") {
    return typeof value.durationMin === "number" && Number.isInteger(value.durationMin) && value.durationMin > 0
  }

  if (value.type === "audio_alpha_relaxation_stop") {
    return true
  }

  if (value.type === "audio_sleep_drowse_start") {
    return typeof value.durationMin === "number" && Number.isInteger(value.durationMin) && value.durationMin > 0
  }

  if (value.type === "audio_sleep_drowse_stop") {
    return true
  }

  if (value.type === "audio_subscribe_schedule") {
    return value.filePath === null || (typeof value.filePath === "string" && value.filePath.trim() !== "")
  }

  return false
}
