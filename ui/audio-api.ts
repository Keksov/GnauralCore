import type {
  AudioFileKind,
  AudioEditorDocumentResponse,
  AudioEditorSaveRequest,
  AudioEditorSaveResponse,
  AudioEditorValidateRequest,
  AudioEditorValidateResponse,
  AudioClipSummaryResponse,
  AudioSoloLevelsResponse,
  AudioScheduleVoicePatchRequest,
  AudioScheduleVoicePatchResponse,
  GnauralScheduleData,
} from './protocol'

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

import { API_ROUTE_NOT_FOUND_MESSAGE } from './project-api'
import type { DetailedTrailState } from './protocol'
import type { AnalysisMemorySettings } from './settings/analysis-memory'
import { CALLER_TELLS, idempotent, longWork, NO_EDIT, resilientFetch, type ResilientRequestOptions } from './resilient-request'

/**
 * QF1 (F-0070): отказ, на который сервер ОТВЕТИЛ, — с HTTP-статусом. Текст прежний (тот же
 * `message`), поэтому прежние читатели не замечают разницы; статус нужен правилу повтора записи
 * (write-retry.ts), чтобы назвать причину словами интерфейса, а не английским текстом сервера.
 */
export class AudioApiError extends Error {
  public readonly status: number
  /** score-levels-wait SLW-D13: код отказа из тела ответа (`{ error, code, key }`), например `render-stopped`. */
  public readonly code: string | null
  /** SLW-D13/D14: ключ содержимого рендера, на котором стоит отметка «остановлено». */
  public readonly key: string | null

  public constructor(aStatus: number, aMessage: string, aDetails: { readonly code?: string; readonly key?: string } = {}) {
    super(aMessage)
    this.name = 'AudioApiError'
    this.status = aStatus
    this.code = aDetails.code ?? null
    this.key = aDetails.key ?? null
  }
}

/**
 * pcm-viz PCV-D13: двойник `isApiRouteMissingError` (project-api.ts) для отказов АУДИО-ручек. Сервер
 * прошлой сборки не знает `/api/audio/clip-summary` и отвечает тем же хвостом роутера — 404 «API route
 * not found» (литерал один на клиенте, берётся оттуда). 404 с другим текстом («Audio file not found») —
 * отказ самой ручки, а не её отсутствие. Проверка по классу, а не по статусу: `ProjectApiError` с тем же
 * текстом — отказ другого API и сюда не относится.
 */
export const isAudioApiRouteMissingError = (aError: unknown): boolean =>
  aError instanceof AudioApiError && aError.status === 404 && aError.message === API_ROUTE_NOT_FOUND_MESSAGE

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
      throw new AudioApiError(response.status, payload.error, {
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        ...(typeof payload.key === 'string' ? { key: payload.key } : {}),
      })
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
//
// QF12 (F-0080): повтор безопасен у КАЖДОЙ ручки этого объекта, и каждая это объявляет (`idempotent`,
// правило — в project-api.ts у `requestJson`, опись — request-idempotency.test.ts): чтения ничего не
// меняют, состояние голосов и mute ставятся значениями, удаление кэша — `rm` с force (повтор по уже
// удалённому — тот же успех, а вкладка числа не показывает и перечитывает сводку), запись документа
// идёт с ожидаемым mtime, и 409 на её повторе клиент узнаёт как свою запись (NP7.13). Разбор и проверка
// расписания долги (процесс Gnaural.exe на каждый приход) — им `longWork`: одна попытка со сроком серии.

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
    // QF12 (F-0088): чтение, но долгое — каждый приход запускает Gnaural.exe `--dump-schedule`
    // (server.ts, dumpGnauralSchedule); повтор со сроком 3 с не успел бы. Одна попытка со сроком серии.
    return requestJson<GnauralScheduleData>(`/api/audio/schedule?path=${encodeURIComponent(filePath)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, longWork(NO_EDIT))
  },

  // pcm-viz PCV1.2 (PCV-D3, PCV-D14): сводка аудиофрагмента PCM-голоса по выходу движка. Чтение, но
  // долгое — холодный приход запускает `--convert-audio` (как fetchSchedule, F-0088): одна попытка со
  // сроком серии. «Движок не загрузит файл» приходит 200 с `ok: false` — это данные, не отказ. О сбое
  // (сеть, 500, старый сервер) говорит вызывающий — clip-summary-store.ts; общий тост выключен.
  fetchClipSummary(filePath: string, signal?: AbortSignal): Promise<AudioClipSummaryResponse> {
    return requestJson<AudioClipSummaryResponse>(`/api/audio/clip-summary?path=${encodeURIComponent(filePath)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, longWork(CALLER_TELLS))
  },
  // pcm-viz PCV3.3 (PCV-D21): уровни набора голосов расписания по рендеру движка — слои партитуры; об отказе
  // говорит solo-levels-store.ts. score-levels-wait SLW-D3 (F-0144): НЕ долгая работа — сервер не держит запрос
  // дольше `SOLO_LEVELS_POLL_MS` (1 с, SLW-D6) и отвечает «ещё считается» (`pending`) с ходом работы, стор
  // переспрашивает. SLW-D10: удержание ≪ срока первой попытки (10 000 мс), поэтому сроки обычные — первая попытка
  // 10 000, повтор 3 000: молчание сверх срока — мёртвое соединение, и повтор находит его втрое быстрее.
  fetchSoloLevels(filePath: string, solo: readonly number[], signal?: AbortSignal): Promise<AudioSoloLevelsResponse> {
    const query = `path=${encodeURIComponent(filePath)}&solo=${encodeURIComponent(solo.join(','))}`
    return requestJson<AudioSoloLevelsResponse>(`/api/audio/solo-levels?${query}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent(CALLER_TELLS))
  },

  // GT6.2 (owner req. 13, GT-D11): audio output cache management.
  // QF11 (F-0077, F-0078): оба отказа вкладка Настроек называет словами интерфейса (сводку — на месте,
  // удаление — сообщением) — свидетель молчит, сообщение одно.
  fetchAudioCacheSummary(signal?: AbortSignal): Promise<AudioCacheSummary> {
    return requestJson<AudioCacheSummary>('/api/audio/cache', { method: 'GET', cache: 'no-store', signal }, idempotent(CALLER_TELLS))
  },
  // analysis-memory AMS1.3 (F-0131, AMS-D2): настройка памяти анализов спектра (ручка AMS1.2). Об отказе говорит
  // форма раздела «Аудио-кэш» на месте (CALLER_TELLS); повтор безопасен — значение ставится, а не прибавляется.
  fetchAnalysisMemory(signal?: AbortSignal): Promise<{ readonly analysisMemory: AnalysisMemorySettings }> {
    return requestJson<{ readonly analysisMemory: AnalysisMemorySettings }>('/api/analysis-memory', { method: 'GET', cache: 'no-store', signal }, idempotent(CALLER_TELLS))
  },
  putAnalysisMemory(analysisMemory: AnalysisMemorySettings, signal?: AbortSignal): Promise<{ readonly analysisMemory: AnalysisMemorySettings }> {
    return requestJson<{ readonly analysisMemory: AnalysisMemorySettings }>('/api/analysis-memory', {
      method: 'PUT',
      body: JSON.stringify({ analysisMemory }),
      signal,
    }, idempotent(CALLER_TELLS))
  },
  // GRL2.4: the detailed trail of an installed program (use-detailed-trail.ts tells about a refusal).
  fetchDetailedTrail(): Promise<DetailedTrailState> {
    return requestJson<DetailedTrailState>('/api/ui-diag', { method: 'GET', cache: 'no-store' }, idempotent(CALLER_TELLS))
  },
  putDetailedTrail(recording: boolean): Promise<DetailedTrailState> {
    return requestJson<DetailedTrailState>('/api/ui-diag', { method: 'PUT', body: JSON.stringify({ recording }) }, idempotent(CALLER_TELLS))
  },
  // QF11 (F-0078): ответ — что удаление СДЕЛАЛО на самом деле (MindWaveCore/server/audio-cache-manifest.ts,
  // `CacheDeleteResult`): файлы, которые держит другая программа, перечислены в `failed` с кодом fs.
  // Сервер прошлой сборки поля `failed` не шлёт (и отказ глотал) — отсюда необязательность.
  deleteAudioCache(query: { all?: boolean; source?: string; cacheFile?: string }, signal?: AbortSignal): Promise<AudioCacheDeleteResult> {
    const params = new URLSearchParams()
    if (query.all === true) params.set('all', '1')
    if (query.source !== undefined) params.set('source', query.source)
    if (query.cacheFile !== undefined) params.set('cacheFile', query.cacheFile)
    return requestJson<AudioCacheDeleteResult>(`/api/audio/cache?${params.toString()}`, { method: 'DELETE', signal }, idempotent(CALLER_TELLS))
  },

  // QF9: само чтение документа правки не несёт. В автозаписи оно — часть записи, но там свидетель и
  // так выключен (QF1, `reportFailure: false`): об отказе говорит плашка серии повторов.
  fetchEditorDocument(filePath: string, signal?: AbortSignal, options?: AudioEditorRequestOptions): Promise<AudioEditorDocumentResponse> {
    return requestJson<AudioEditorDocumentResponse>(`/api/audio/editor?path=${encodeURIComponent(filePath)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent({ ...NO_EDIT, reportFailure: options?.reportFailure }))
  },

  saveEditorDocument(request: AudioEditorSaveRequest, signal?: AbortSignal, options?: AudioEditorRequestOptions): Promise<AudioEditorSaveResponse> {
    // QF12: повтор после записи, дошедшей до диска, получает 409 (ожидаемый mtime уже не тот), и клиент
    // узнаёт в нём свою запись — сверкой с диском (use-gtrack-lanes, замок np713-own-write-race.test.ts).
    return requestJson<AudioEditorSaveResponse>('/api/audio/editor/save', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, idempotent({ reportFailure: options?.reportFailure }))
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
    }, longWork(NO_EDIT)) // QF12: ничего не пишет, но каждый приход — процесс Gnaural.exe (F-0088): одна попытка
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
    // QF12: mute ставится значением (setVoiceMute), а не переключается — повтор ставит то же.
    return requestJson<{ readonly applied: number }>('/api/audio/voice-mute', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, items }),
      signal,
    }, idempotent(NO_EDIT))
  },

  /** @deprecated project-store PR2.4: the UI no longer writes voice state into the .gnaural. */
  patchScheduleVoiceState(request: AudioScheduleVoicePatchRequest, signal?: AbortSignal): Promise<AudioScheduleVoicePatchResponse> {
    return requestJson<AudioScheduleVoicePatchResponse>('/api/audio/schedule/voice-state', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, idempotent()) // QF12: hidden/muted/color ставятся значениями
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
    }, idempotent()) // QF12: hidden/muted/color ставятся значениями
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
        // score-levels-wait SLW-D13 (SLW1.6): код и ключ отказа — «остановлено» (`render-stopped`) место показа экспорта
        // пишет словами интерфейса и открывает единый диалог; прежде здесь оставался только текст.
        throw new AudioApiError(response.status, payload.error, {
          ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
          ...(typeof payload.key === 'string' ? { key: payload.key } : {}),
        })
      }

      throw new AudioApiError(response.status, `Request failed with status ${response.status}`)
    }

    return response.blob()
  },

  getFileUrl(filePath: string, options?: AudioFileRequestOptions): string {
    return buildAudioFileUrl(filePath, options)
  },
} as const