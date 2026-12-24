// Spectrogram WS protocol — additive message types for the live SpectrumCore
// worker bridge (Spectrogram UI plan, DU1). The bun server spawns/manages a
// long-lived SpectrumCoreFftwWorkerProbe and proxies JSON; the UI requests tiles
// on demand by (timeStartSec, timeEndSec, zoom) over the overview pyramid.
//
// These types mirror the worker contract
// (SpectrumCore/spec/fftw-worker-probe-contract.md) but use the camelCase,
// discriminated-union shape the WS layer/UI consume. The server bridge maps
// between these and the worker's on-the-wire fields (some snake_case, e.g.
// win_func). Everything here is additive; no existing protocol type changes.

export type SpectrogramDataMode = "magnitude" | "phase" | "uphase" | "reassign" | "pitch"
export type SpectrogramFScale = "lin" | "log" | "mel" | "bark" | "erb" | "period"
export type SpectrogramScale = "lin" | "sqrt" | "cbrt" | "log" | "4thrt" | "5thrt"
export type SpectrogramChannelMode = "combined" | "separate"

/**
 * Analysis-affecting parameters. Per the render split (DU5), a change to any of
 * these requires a worker reconfigure (re-analysis); intensity/palette params
 * (scale/gain/drange/limit/saturation/palette) are applied client-side and live
 * here only so a single open call can seed them.
 */
export interface SpectrogramAnalysisParams {
  readonly window?: number
  readonly zeroPaddingFactor?: number
  readonly hop?: number
  readonly overlap?: number
  readonly channel?: number
  readonly winFunc?: string
  readonly data?: SpectrogramDataMode
  readonly fscale?: SpectrogramFScale
  readonly scale?: SpectrogramScale
  readonly start?: number
  readonly stop?: number
  readonly gain?: number
  readonly frequencyGain?: number
  readonly drange?: number
  readonly limit?: number
  readonly saturation?: number
  readonly mode?: SpectrogramChannelMode
}

// ── client -> server ───────────────────────────────────────────────────────

export interface SpectrogramOpenRequest extends SpectrogramAnalysisParams {
  readonly type: "spectrogram:open"
  readonly requestId: string
  /** Selected audio source path; the server authorizes + resolves it to a WAV (U1.2). */
  readonly filePath?: string
  /** Alternative addressing by selected track id (reserved; server resolves the path). */
  readonly trackId?: string
  /**
   * GT4.3 (GT-D17): for a `.gnaural` source, analyze a SOLO render with only these voice ids
   * audible (all others muted) — the audio of exactly a lane's voice set. Omitted/empty = full mix.
   */
  readonly soloVoiceIds?: readonly number[]
}

export interface SpectrogramReconfigureRequest extends SpectrogramAnalysisParams {
  readonly type: "spectrogram:reconfigure"
  readonly requestId: string
  readonly analysisId: string
}

export interface SpectrogramGetTileRequest {
  readonly type: "spectrogram:get-tile"
  readonly requestId: string
  readonly analysisId: string
  readonly timeStartSec: number
  readonly timeEndSec: number
  /** Overview-pyramid tier; 0 = full resolution (default). */
  readonly zoom?: number
  readonly viewBinCount: number
  /**
   * SF17.4: optional per-tile FFT window override (variant C). When set (and it differs
   * from the analysis window), the worker serves this tile from a lazy sibling analysis
   * with this window — sharper time detail at high zoom, computed for the visible tile
   * only (no whole-track reconfigure). Omitted/0 = use the analysis's configured window.
   */
  readonly windowOverride?: number
}

export interface SpectrogramPointQueryRequest {
  readonly type: "spectrogram:point-query"
  readonly requestId: string
  readonly analysisId: string
  readonly timeSec: number
  readonly frequencyHz: number
}

export interface SpectrogramAreaQueryRequest {
  readonly type: "spectrogram:area-query"
  readonly requestId: string
  readonly analysisId: string
  readonly timeStartSec: number
  readonly timeEndSec: number
  readonly freqStartHz: number
  readonly freqEndHz: number
}

export interface SpectrogramCloseRequest {
  readonly type: "spectrogram:close"
  readonly requestId: string
  readonly analysisId: string
}

/**
 * solo-render-demand SRD-D4 (F-0130): открытие с этим `requestId` клиенту больше не нужно — его перебило новое
 * открытие того же графика (другой набор соло) или график размонтирован. Пока рендер идёт, анализа ещё нет и
 * закрывать нечего (`spectrogram:close` требует analysisId), а спрос этого открытия держал бы рендер «живым»
 * (обычный приоритет, без потолка) до закрытия вкладки. Сервер отзывает спрос открытия в полёте; само открытие
 * отвечает `spectrogram:error` «отменено клиентом». Пришло после регистрации анализа или id неизвестен —
 * ничего (анализ закроет клиент, AMS-D3). Ответа на само сообщение НЕТ.
 */
export interface SpectrogramCancelOpenRequest {
  readonly type: "spectrogram:cancel-open"
  /** requestId отменяемого `spectrogram:open`. */
  readonly requestId: string
}

/** SRD-D4: текст ошибки, которым отвечает отменённое открытие (клиент перебитые открытия и так игнорирует). */
export const SPECTROGRAM_OPEN_CANCELLED = "open cancelled by client"

/** Текст ошибки, которым отвечает открытие, чей файл клиент сам отпустил (`spectrogram:release-file`), пока оно шло. */
export const SPECTROGRAM_OPEN_RELEASED = "file released while the open was in flight"

/**
 * editor-tabs ET1.2 (ET-D24): освободить НАСОВСЕМ все анализы одного файла на этом сокете — фоновая или
 * закрытая вкладка редактора. В отличие от `spectrogram:close`, который держит анализ тёплым (SF7.3) до
 * вытеснения, этот закрывает их в воркере сразу, и воркер отпускает общую копию звука файла с последним
 * из них (F-0107). Открытие этого файла, пришедшее РАНЬШЕ и ещё ждущее рендер вне очереди (SWR1.2),
 * анализ уже не регистрирует — отвечает ошибкой. Пути сравниваются правилом идентичности проекта.
 *
 * ET4.3 (ET-D8, SWR-D4): `reason` говорит серверу, чей это спрос на рендер файла, который ещё идёт:
 * «background» — вкладка ушла в фон (рендер её файла доходит до кэша с приоритетом idle), «closed» —
 * вкладка закрыта (рендер брошен: idle и под потолком в два, SWR-D5). Нет поля — «background»
 * (обратная совместимость: старый клиент освобождал только уходящую в фон вкладку).
 */
export type SpectrogramReleaseReason = "background" | "closed"

export interface SpectrogramReleaseFileRequest {
  readonly type: "spectrogram:release-file"
  readonly requestId: string
  readonly filePath: string
  readonly reason?: SpectrogramReleaseReason
}

// SF24.1: waveform peaks (min/max envelope + RMS per bucket) over a time range at a
// requested resolution — the backend-computed waveform (variant A).
export interface SpectrogramGetPeaksRequest {
  readonly type: "spectrogram:get-peaks"
  readonly requestId: string
  readonly analysisId: string
  readonly timeStartSec: number
  readonly timeEndSec: number
  /** Number of buckets (columns) to summarise the range into. */
  readonly buckets: number
}

export type SpectrogramClientMessage =
  | SpectrogramOpenRequest
  | SpectrogramReconfigureRequest
  | SpectrogramGetTileRequest
  | SpectrogramGetPeaksRequest
  | SpectrogramPointQueryRequest
  | SpectrogramAreaQueryRequest
  | SpectrogramCloseRequest
  | SpectrogramReleaseFileRequest
  | SpectrogramCancelOpenRequest

// ── server -> client ───────────────────────────────────────────────────────

export interface SpectrogramAnalysisInfo {
  readonly analysisId: string
  readonly sampleRate: number
  readonly windowSize: number
  readonly hopSize: number
  readonly fftLength: number
  readonly zeroPaddingFactor: number
  readonly binCount: number
  readonly frameCount: number
  readonly durationSec: number
  /** GT7.1: source file channel count (1 = mono, 2 = stereo) — lets the client size the stack
      without decoding the WAV. */
  readonly channelCount: number
  readonly data: SpectrogramDataMode
  readonly fscale: SpectrogramFScale
  readonly scale: SpectrogramScale
  readonly startHz: number
  readonly stopHz: number
  readonly mode: SpectrogramChannelMode
}

export interface SpectrogramTileFrame {
  readonly frameIndex: number
  readonly timeSec: number
  /** Linear-magnitude values (DU5), one per display bin. */
  readonly bins?: readonly number[]
}

export interface SpectrogramTile {
  readonly analysisId: string
  readonly frameStart: number
  /** Requested full-resolution frame span. */
  readonly frameCount: number
  /** Number of frames actually emitted (== the number of rows in `binsB64`). */
  readonly emittedFrameCount: number
  /** Clamped overview-pyramid tier the tile was served from. */
  readonly zoom: number
  readonly binStart: number
  readonly binCount: number
  readonly data: SpectrogramDataMode
  readonly fscale: SpectrogramFScale
  readonly viewStartHz: number
  readonly viewStopHz: number
  /** Display-bin -> frequency map (honours fscale); length == binCount. */
  readonly binFrequenciesHz: readonly number[]
  /**
   * SF11.6: linear-magnitude values as a base64-encoded little-endian Float32Array,
   * row-major [frame][bin], length `emittedFrameCount * binCount`. Replaces per-bin JSON
   * (kills FloatToStrF in the worker + number parse/stringify at every hop). This is THE
   * bin payload: every worker tile carries it. An empty string means "no bin data" and is
   * only ever produced by tests exercising the legacy path below.
   */
  readonly binsB64: string
  /**
   * Legacy per-frame arrays. The worker stopped sending this field (CT-D9): it used to be
   * emitted as a permanently empty array "for older readers", and that lie is exactly what
   * kept a dead reader alive for two releases (F-0053). Optional here because it is absent
   * from every live response; the renderer keeps a fallback for it, fed by its own units.
   */
  readonly frames?: readonly SpectrogramTileFrame[]
}

export interface SpectrogramPointResult {
  readonly analysisId: string
  readonly frameIndex: number
  readonly binIndex: number
  readonly frameTimeSec: number
  readonly binHz: number
  readonly value: number
  readonly magnitude: number
  readonly db: number
  readonly displayDb: number
  readonly normalized: number
  readonly scaled: number
  readonly phase: number
  readonly unwrappedPhase: number
}

export interface SpectrogramAreaResult {
  readonly analysisId: string
  readonly frameStart: number
  readonly frameEnd: number
  readonly binStart: number
  readonly binEnd: number
  readonly cellCount: number
  readonly meanValue: number
  readonly peakValue: number
  readonly peakFrameIndex: number
  readonly peakBinIndex: number
  readonly peakTimeSec: number
  readonly peakFreqHz: number
}

/** incremental-resynth IR4.1: a time window whose spectrum/envelope an edit changed. */
export interface SpectrogramChangedWindow {
  readonly startSec: number
  readonly endSec: number
}

export interface SpectrogramOpenedMessage {
  readonly type: "spectrogram:opened"
  readonly requestId: string
  readonly analysis: SpectrogramAnalysisInfo
  /**
   * incremental-resynth IR4.1: present when this open re-analyzed an EDITED version of a file the
   * session already had open, and the edit was localized. The analysisId is deliberately the same as
   * before, and only these windows changed — so a client may keep every cached tile outside them
   * instead of starting from an empty cache.
   *
   * Absent = treat the analysis as new and drop everything (a fresh file, a reconfigure, an edit
   * too broad to localize). The windows are in SOURCE time and do NOT yet include the STFT window
   * smear: a client must widen them by its own window/hop before deciding what to drop.
   */
  readonly patchedWindows?: readonly SpectrogramChangedWindow[]
}

export interface SpectrogramReconfiguredMessage {
  readonly type: "spectrogram:reconfigured"
  readonly requestId: string
  readonly analysis: SpectrogramAnalysisInfo
}

export interface SpectrogramTileMessage {
  readonly type: "spectrogram:tile"
  readonly requestId: string
  readonly tile: SpectrogramTile
}

export interface SpectrogramPointMessage {
  readonly type: "spectrogram:point"
  readonly requestId: string
  readonly point: SpectrogramPointResult
}

export interface SpectrogramAreaMessage {
  readonly type: "spectrogram:area"
  readonly requestId: string
  readonly area: SpectrogramAreaResult
}

export interface SpectrogramClosedMessage {
  readonly type: "spectrogram:closed"
  readonly requestId: string
  readonly analysisId: string
}

/** ET1.2: ответ на `spectrogram:release-file` — сколько анализов файла закрыто (0 — их не было). */
export interface SpectrogramFileReleasedMessage {
  readonly type: "spectrogram:file-released"
  readonly requestId: string
  readonly filePath: string
  readonly released: number
}

export interface SpectrogramErrorMessage {
  readonly type: "spectrogram:error"
  readonly requestId: string
  readonly analysisId?: string
  readonly error: string
  /** score-levels-wait SLW-D13: код отказа (`render-stopped` — рендер остановлен пользователем); нет — прочий сбой. */
  readonly code?: string
  /** SLW-D13/D14: ключ содержимого остановленного рендера — по нему клиент узнаёт свой `render_status` `cleared`. */
  readonly key?: string
}

// SF24.1: waveform peaks response. `peaksB64` is a base64 little-endian float32 blob,
// interleaved [min, max, rms] per bucket (3 * buckets floats).
export interface SpectrogramPeaksMessage {
  readonly type: "spectrogram:peaks"
  readonly requestId: string
  readonly buckets: number
  readonly sampleRate: number
  readonly durationSec: number
  readonly peaksB64: string
}

/**
 * wav-splice-assembly SA3.1 (F-0032, SA-D5): состояние фоновой подготовки звука после правки.
 * Каждая правка обесценивает готовый WAV каждого набора «соло», и пока подготовка не дошла до
 * ГОТОВ по всем наборам, выход из программы теряет её. Это состояние сервер до сих пор писал
 * только в след — владелец не имел способа узнать, что выходить рано.
 *
 * Сообщение НЕ является ответом на запрос: сервер шлёт его сам при каждой смене состояния.
 * `requestId` всегда пустой и существует, чтобы union оставался единообразным для маршрутизации.
 * ready == total (в т.ч. 0 == 0) означает «готовить нечего» — индикатор гаснет.
 */
export interface SpectrogramSoundPrepMessage {
  readonly type: "spectrogram:sound-prep"
  readonly requestId: ""
  /** Сколько наборов «соло» уже дошло до ГОТОВ в текущей волне подготовки. */
  readonly ready: number
  /** Сколько наборов «соло» готовится в текущей волне. */
  readonly total: number
  /**
   * editor-tabs ET1.2 (ET-D13): файлы, чей звук готовится в текущей волне, — пути в том виде, в каком
   * их разрешил сервер. Волна по файлам НЕ делится (это ET4.4): `ready`/`total` по-прежнему общие на
   * сокет, а список говорит, чьи это наборы. Пустой — когда волны нет.
   */
  readonly filePaths: readonly string[]
}

export type SpectrogramServerMessage =
  | SpectrogramOpenedMessage
  | SpectrogramReconfiguredMessage
  | SpectrogramTileMessage
  | SpectrogramPeaksMessage
  | SpectrogramPointMessage
  | SpectrogramAreaMessage
  | SpectrogramClosedMessage
  | SpectrogramFileReleasedMessage
  | SpectrogramErrorMessage
  | SpectrogramSoundPrepMessage

const SPECTROGRAM_CLIENT_TYPES: ReadonlySet<string> = new Set([
  "spectrogram:open",
  "spectrogram:reconfigure",
  "spectrogram:get-tile",
  "spectrogram:get-peaks",
  "spectrogram:point-query",
  "spectrogram:area-query",
  "spectrogram:close",
  "spectrogram:release-file",
  "spectrogram:cancel-open",
])

/** Narrow an arbitrary parsed WS payload to a spectrogram client message. */
export const isSpectrogramClientMessage = (aValue: unknown): aValue is SpectrogramClientMessage => {
  if (typeof aValue !== "object" || aValue === null) {
    return false
  }
  const candidate = aValue as { type?: unknown; requestId?: unknown; filePath?: unknown; reason?: unknown }
  if (
    typeof candidate.type !== "string" ||
    !SPECTROGRAM_CLIENT_TYPES.has(candidate.type) ||
    typeof candidate.requestId !== "string"
  ) {
    return false
  }
  // ET1.2: освобождение без пути не значит ничего — «все файлы» так не говорят (для этого закрытие сокета).
  if (candidate.type === "spectrogram:release-file") {
    // ET4.3: причина — одно из двух слов; чужое слово не «фон по умолчанию», а негодное сообщение.
    if (candidate.reason !== undefined && candidate.reason !== "background" && candidate.reason !== "closed") {
      return false
    }
    return typeof candidate.filePath === "string" && candidate.filePath.trim() !== ""
  }
  return true
}
