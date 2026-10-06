import type {
  AudioFileKind,
  AudioEditorDocumentResponse,
  AudioEditorSaveRequest,
  AudioEditorSaveResponse,
  AudioEditorValidateRequest,
  AudioEditorValidateResponse,
  AudioScheduleVoicePatchRequest,
  AudioScheduleVoicePatchResponse,
  GnauralScheduleData,
} from '@protocol'

// GT6.2 (GT-D11): mirrors the server's CacheSummary (server/audio-cache-manifest.ts).
export interface AudioCacheEntry {
  readonly cacheFile: string
  readonly kind: string
  readonly discriminator: string
  readonly bytes: number
  readonly createdAt: string | null
}
export interface AudioCacheSource {
  readonly sourcePath: string
  readonly sourceName: string
  readonly totalBytes: number
  readonly entries: AudioCacheEntry[]
}
export interface AudioCacheSummary {
  readonly totalBytes: number
  readonly sources: AudioCacheSource[]
  readonly orphanBytes: number
  readonly orphans: AudioCacheEntry[]
}
// QF11 (F-0078): mirrors the server's CacheDeleteResult (server/audio-cache-manifest.ts).
export interface AudioCacheDeleteResult {
  readonly deleted: number
  /** Files the server could not delete, with the fs error code ('' when none). Absent from older servers. */
  readonly failed?: readonly { readonly cacheFile: string; readonly code: string }[]
}

interface AudioScheduleVoiceBatchPatch {
  readonly voiceId: number
  readonly hidden?: boolean
  readonly muted?: boolean
  readonly color?: string
}

interface AudioScheduleVoiceBatchPatchResponse {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
  readonly items: readonly {
    readonly voiceId: number
    readonly voiceIndex: number
    readonly changed: boolean
  }[]
}

type LocalAudioFileKind = Exclude<AudioFileKind, 'gnaural'>

interface AudioFileRequestOptions {
  readonly format?: LocalAudioFileKind
  /** GT2.6: for a gnaural WAV render, cap to a single loop (spectrogram display, not export). */
  readonly singleLoop?: boolean
}

import { CALLER_TELLS, NO_EDIT, resilientFetch, type ResilientRequestOptions } from './resilient-request'

/**
 * QF1 (F-0070): отказ, на который сервер ОТВЕТИЛ, — с HTTP-статусом. Текст прежний (тот же
 * `message`), поэтому прежние читатели не замечают разницы; статус нужен правилу повтора записи
 * (write-retry.ts), чтобы назвать причину словами интерфейса, а не английским текстом сервера.
 */
export class AudioApiError extends Error {
  public readonly status: number

  public constructor(aStatus: number, aMessage: string) {
    super(aMessage)
    this.name = 'AudioApiError'
    this.status = aStatus
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

function parseJsonText(text: string, errorMessage: string): unknown {
  if (text === '') {
    return null
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(errorMessage)
  }
}

async function requestJson<T>(path: string, init?: RequestInit, aResilience?: ResilientRequestOptions): Promise<T> {
  // F-0026 (IW2.2): через обёртку со сроком и повтором. Голый `fetch` здесь ждал ответа вечно, и
  // правка терялась молча — см. resilient-request.ts, числа там взяты замером.
  const response = await resilientFetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  }, aResilience)

  const text = await response.text()
  const payload = parseJsonText(text, `Invalid JSON response from ${path}`)

  if (!response.ok) {
    if (isRecord(payload) && typeof payload.error === 'string') {
      throw new AudioApiError(response.status, payload.error)
    }

    throw new AudioApiError(response.status, `Request failed with status ${response.status}`)
  }

  return payload as T
}

/** QF1: запросы записи документа — об их отказе говорит плашка серии повторов, не тост IW2.4. */
export interface AudioEditorRequestOptions {
  readonly reportFailure?: boolean
}

// QF9 (F-0075): `NO_EDIT` — правки в запросе нет, тост IW2.4 скажет «запрос не выполнен», а не
// «правка не записана». Правило целиком — в project-api.ts у `requestJson`; запись документа и правка
// состояния голосов в файле (`patchScheduleVoiceState*`) несут правку и идут по умолчанию обёртки.

function buildAudioFileUrl(filePath: string, options?: AudioFileRequestOptions): string {
  const params = new URLSearchParams({ path: filePath })
  if (options?.format !== undefined) {
    params.set('format', options.format)
  }
  if (options?.singleLoop === true) {
    params.set('singleLoop', '1')
  }

  return `/api/audio/file?${params.toString()}`
}

export const audioApi = {
  fetchSchedule(filePath: string, signal?: AbortSignal): Promise<GnauralScheduleData> {
    return requestJson<GnauralScheduleData>(`/api/audio/schedule?path=${encodeURIComponent(filePath)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, NO_EDIT)
  },

  // GT6.2 (owner req. 13, GT-D11): audio output cache management.
  // QF11 (F-0077, F-0078): оба отказа вкладка Настроек называет словами интерфейса (сводку — на месте,
  // удаление — сообщением) — свидетель молчит, сообщение одно.
  fetchAudioCacheSummary(signal?: AbortSignal): Promise<AudioCacheSummary> {
    return requestJson<AudioCacheSummary>('/api/audio/cache', { method: 'GET', cache: 'no-store', signal }, CALLER_TELLS)
  },
  // QF11 (F-0078): ответ — что удаление СДЕЛАЛО на самом деле (MindWaveCore/server/audio-cache-manifest.ts,
  // `CacheDeleteResult`): файлы, которые держит другая программа, перечислены в `failed` с кодом fs.
  // Сервер прошлой сборки поля `failed` не шлёт (и отказ глотал) — отсюда необязательность.
  deleteAudioCache(query: { all?: boolean; source?: string; cacheFile?: string }, signal?: AbortSignal): Promise<AudioCacheDeleteResult> {
    const params = new URLSearchParams()
    if (query.all === true) params.set('all', '1')
    if (query.source !== undefined) params.set('source', query.source)
    if (query.cacheFile !== undefined) params.set('cacheFile', query.cacheFile)
    return requestJson<AudioCacheDeleteResult>(`/api/audio/cache?${params.toString()}`, { method: 'DELETE', signal }, CALLER_TELLS)
  },

  // QF9: само чтение документа правки не несёт. В автозаписи оно — часть записи, но там свидетель и
  // так выключен (QF1, `reportFailure: false`): об отказе говорит плашка серии повторов.
  fetchEditorDocument(filePath: string, signal?: AbortSignal, options?: AudioEditorRequestOptions): Promise<AudioEditorDocumentResponse> {
    return requestJson<AudioEditorDocumentResponse>(`/api/audio/editor?path=${encodeURIComponent(filePath)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, { ...NO_EDIT, reportFailure: options?.reportFailure })
  },

  saveEditorDocument(request: AudioEditorSaveRequest, signal?: AbortSignal, options?: AudioEditorRequestOptions): Promise<AudioEditorSaveResponse> {
    return requestJson<AudioEditorSaveResponse>('/api/audio/editor/save', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, { reportFailure: options?.reportFailure })
  },

  // track-editor TE5.1/TE5.5: ask Gnaural whether a CANDIDATE document is acceptable, without writing
  // it. `gnaural --validate-strict` answers with the issues it found; `withSchedule` additionally
  // parses it, which the editor asks for only when it is about to accept the text. Malformed XML — the
  // one thing the strict pass cannot describe as an issue — arrives as a 400 with Gnaural's own words.
  validateEditorDocument(request: AudioEditorValidateRequest, signal?: AbortSignal): Promise<AudioEditorValidateResponse> {
    return requestJson<AudioEditorValidateResponse>('/api/audio/editor/validate', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, NO_EDIT)
  },

  // project-store PR2.4: live mute for the RUNNING engine only — persistence lives in the
  // project's voiceState section, the .gnaural file is not touched (owner req 9).
  // new-project NP2.7 (NP-D24): `voiceId` rides beside the index and is what the server resolves
  // against the composition the ENGINE loaded — the index is counted in the dump of the file, and the
  // two part company once a voice is deleted mid-playback. Optional on purpose: the field is the
  // server's preference, not its requirement (`AudioVoiceMuteItem` in protocol.ts keeps the index
  // required), so a caller that has only an index still compiles and still works.
  applyLiveVoiceMute(
    filePath: string,
    items: readonly { readonly voiceIndex: number; readonly voiceId?: number; readonly muted: boolean }[],
    signal?: AbortSignal,
  ): Promise<{ readonly applied: number }> {
    // QF9: живой mute играющего движка — не правка: правка голоса уходит в секцию voiceState.
    return requestJson<{ readonly applied: number }>('/api/audio/voice-mute', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, items }),
      signal,
    }, NO_EDIT)
  },

  /** @deprecated project-store PR2.4: the UI no longer writes voice state into the .gnaural. */
  patchScheduleVoiceState(request: AudioScheduleVoicePatchRequest, signal?: AbortSignal): Promise<AudioScheduleVoicePatchResponse> {
    return requestJson<AudioScheduleVoicePatchResponse>('/api/audio/schedule/voice-state', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    })
  },

  patchScheduleVoiceStates(
    filePath: string,
    patches: readonly AudioScheduleVoiceBatchPatch[],
    signal?: AbortSignal,
  ): Promise<AudioScheduleVoiceBatchPatchResponse> {
    return requestJson<AudioScheduleVoiceBatchPatchResponse>('/api/audio/schedule/voice-state', {
      method: 'POST',
      body: JSON.stringify({
        path: filePath,
        patches,
      }),
      signal,
    })
  },

  async fetchAudioFileBlob(
    filePath: string,
    signal?: AbortSignal,
    options?: AudioFileRequestOptions,
  ): Promise<Blob> {
    const response = await fetch(buildAudioFileUrl(filePath, options), {
      method: 'GET',
      cache: 'no-store',
      signal,
    })

    if (!response.ok) {
      const text = await response.text()
      const payload = parseJsonText(text, 'Invalid JSON error response while loading the audio file')
      if (isRecord(payload) && typeof payload.error === 'string') {
        throw new Error(payload.error)
      }

      throw new Error(`Request failed with status ${response.status}`)
    }

    return response.blob()
  },

  getFileUrl(filePath: string, options?: AudioFileRequestOptions): string {
    return buildAudioFileUrl(filePath, options)
  },
} as const