import { randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { computeChangedRange, frameToSec, type ChangedInterval } from "./gnaural-changed-range"
import {
  SpectrogramAudioSource,
  type SpectrogramWavHandle,
} from "./spectrogram-audio-source"
import type { WavSpliceChunk } from "./wav-splice"
import { projectIdentityKey } from "./project-store"
import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import type {
  AudioFileKind,
  SpectrogramAnalysisInfo,
  SpectrogramAnalysisParams,
  SpectrogramAreaResult,
  SpectrogramChangedWindow,
  SpectrogramChannelMode,
  SpectrogramClientMessage,
  SpectrogramDataMode,
  SpectrogramFScale,
  SpectrogramOpenRequest,
  SpectrogramPointResult,
  SpectrogramReconfigureRequest,
  SpectrogramReleaseFileRequest,
  SpectrogramScale,
  SpectrogramServerMessage,
  SpectrogramSoundPrepMessage,
  SpectrogramTile,
} from "./protocol"
import { SPECTROGRAM_OPEN_CANCELLED, SPECTROGRAM_OPEN_RELEASED } from "./protocol"
import { RenderStoppedError, RenderWithdrawnError } from "./render-pass"

/**
 * Per-connection spectrogram session (Spectrogram UI plan, U1.3).
 *
 * Routes UI WS messages (SpectrogramClientMessage) to the SpectrumCore worker via
 * SpectrogramWorkerManager and maps worker responses back to SpectrogramServerMessage.
 * One analysis per session: `open` resolves+acquires the source WAV and opens the
 * analysis; `reconfigure` re-analyses on the same source with new params (the worker
 * sets analysis params at open, so a reconfigure is a close+reopen); get-tile /
 * point-query / area-query are forwarded; `close` closes the analysis and releases
 * the source. Calls are serialized per session so state transitions stay ordered — except the WAV
 * render an open waits for, which runs outside the queue (SWR1.2, see `onOpen`).
 *
 * The transport supplies `resolveSource` (trackId -> authorized {filePath, fileKind}),
 * keeping audio-settings/authorization in the WS layer.
 */

export interface SpectrogramResolvedSource {
  readonly filePath: string
  readonly fileKind: AudioFileKind
}

export type SpectrogramSourceResolver = (
  aRequest: SpectrogramOpenRequest,
) => Promise<SpectrogramResolvedSource>

export interface SpectrogramSessionOptions {
  readonly resolveSource: SpectrogramSourceResolver
  readonly workerManager?: SpectrogramWorkerManager
  readonly audioSource?: SpectrogramAudioSource
  /** True when this session owns (and should dispose) the manager/source. */
  readonly ownsDependencies?: boolean
  /**
   * wave-spectrum-cache WC2.3 (WC-D6): directory for the worker's persistent coarse-tile disk cache
   * (e.g. <cacheRoot>/spectrogram-overview). Passed to the worker on open-analysis; empty (default)
   * disables the cache. Injected by the host (MindWaveCore) so the location honours user settings.
   */
  readonly tileCacheDir?: string
  /**
   * IR9.4: directory for the persistent cache of synthesized edit chunks. Empty (the default) keeps
   * them in memory only, for the session's lifetime. Injected by the host so this repo keeps no
   * opinion about where caches live.
   */
  readonly chunkCacheDir?: string
  /**
   * LGT-D5 (F-0104, QA-I81): where a chunk is synthesized before it is published to `chunkCacheDir` —
   * the host's own per-PROCESS directory beside that cache (same volume: publishing is a rename), so a
   * process that dies leaves its leftovers where the next start can find and remove them. Not `%TEMP%`:
   * it is shared by both hosts and every uitest sandbox, and nothing there can be safely collected.
   * Absent or empty (tests) — the OS temp dir.
   */
  readonly chunkTempDir?: string
  /**
   * IR7.2: one line per open, for the diagnostic trail the client already writes to. Where the time
   * of a Save actually goes is a question about the SERVER (render vs decode vs queue wait), and the
   * client can only see the total. Injected by the host so this repo keeps no opinion about where
   * logs live; absent = no logging at all.
   */
  readonly diag?: (aLine: string) => void
  /**
   * SA3.1 (SA-D5): доставка состояния подготовки звука клиенту. Сервер вычислял это состояние и
   * раньше (строки «background render … ГОТОВ|УСТАРЕЛ» в следе) — колбэк доносит его до экрана.
   * Инъекция хостом, потому что транспорт (WS-сокет) — его; absent = состояние никому не нужно
   * (тесты, безголовые вызыватели).
   */
  readonly onSoundPrep?: (aMessage: SpectrogramSoundPrepMessage) => void
  /**
   * analysis-memory AMS1.1 (F-0131, AMS-D2): пределы памяти анализов — настройка программы. Читается в МОМЕНТ
   * вытеснения (смена настройки действует без перезапуска). `keepClosedShown` — не освобождать закрытые анализы
   * показанного файла (прежнее поведение F-0107/F-0118); `budgetBytes` — бюджет байт расшифрованных копий звука.
   * Нет инъекции (или она бросила, или вернула негодное) — умолчания: выключено, 3 ГБ.
   */
  readonly analysisMemory?: () => AnalysisMemoryLimits
}

/** AMS-D2: что сессия спрашивает у настроек при каждом вытеснении. */
export interface AnalysisMemoryLimits {
  readonly keepClosedShown: boolean
  readonly budgetBytes: number
}

const numberOf = (aValue: unknown): number => (typeof aValue === "number" ? aValue : Number.NaN)
const stringOf = (aValue: unknown): string => (typeof aValue === "string" ? aValue : "")
const numberArrayOf = (aValue: unknown): number[] =>
  Array.isArray(aValue) ? (aValue as unknown[]).map((entry) => numberOf(entry)) : []

const paramKeys: readonly (keyof SpectrogramAnalysisParams)[] = [
  "window",
  "zeroPaddingFactor",
  "hop",
  "overlap",
  "channel",
  "winFunc",
  "data",
  "fscale",
  "scale",
  "start",
  "stop",
  "gain",
  "frequencyGain",
  "drange",
  "limit",
  "saturation",
  "mode",
]

const pickParams = (aMessage: SpectrogramAnalysisParams): SpectrogramAnalysisParams => {
  const out: Record<string, unknown> = {}
  for (const key of paramKeys) {
    const value = (aMessage as Record<string, unknown>)[key]
    if (value !== undefined) {
      out[key] = value
    }
  }
  return out as SpectrogramAnalysisParams
}

/** What an edit made stale on the graph, in source time: the one answer of both paths (SST-D11, F-0168). */
const changedWindows = (aIntervals: readonly ChangedInterval[]): readonly SpectrogramChangedWindow[] =>
  aIntervals.map((aInterval) => ({
    startSec: frameToSec(aInterval.startFrame),
    endSec: frameToSec(aInterval.endFrame),
  }))

const toWorkerParams = (aParams: SpectrogramAnalysisParams): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  if (aParams.window !== undefined) out.window = aParams.window
  if (aParams.zeroPaddingFactor !== undefined) out.zeroPaddingFactor = aParams.zeroPaddingFactor
  if (aParams.hop !== undefined) out.hop = aParams.hop
  if (aParams.overlap !== undefined) out.overlap = aParams.overlap
  if (aParams.channel !== undefined) out.channel = aParams.channel
  if (aParams.winFunc !== undefined) out.win_func = aParams.winFunc
  if (aParams.data !== undefined) out.data = aParams.data
  if (aParams.fscale !== undefined) out.fscale = aParams.fscale
  if (aParams.scale !== undefined) out.scale = aParams.scale
  if (aParams.start !== undefined) out.start = aParams.start
  if (aParams.stop !== undefined) out.stop = aParams.stop
  if (aParams.gain !== undefined) out.gain = aParams.gain
  if (aParams.frequencyGain !== undefined) out.frequencyGain = aParams.frequencyGain
  if (aParams.drange !== undefined) out.drange = aParams.drange
  if (aParams.limit !== undefined) out.limit = aParams.limit
  if (aParams.saturation !== undefined) out.saturation = aParams.saturation
  if (aParams.mode !== undefined) out.mode = aParams.mode
  return out
}

const toAnalysisInfo = (aAnalysisId: string, aResponse: WorkerResponse): SpectrogramAnalysisInfo => ({
  analysisId: aAnalysisId,
  sampleRate: numberOf(aResponse.sampleRate),
  windowSize: numberOf(aResponse.windowSize),
  hopSize: numberOf(aResponse.hopSize),
  fftLength: numberOf(aResponse.fftLength),
  zeroPaddingFactor: numberOf(aResponse.zeroPaddingFactor),
  binCount: numberOf(aResponse.binCount),
  frameCount: numberOf(aResponse.frameCount),
  durationSec: numberOf(aResponse.durationS),
  channelCount: numberOf(aResponse.channelCount),
  data: stringOf(aResponse.data) as SpectrogramDataMode,
  fscale: stringOf(aResponse.fscale) as SpectrogramFScale,
  scale: stringOf(aResponse.scale) as SpectrogramScale,
  startHz: numberOf(aResponse.startHz),
  stopHz: numberOf(aResponse.stopHz),
  mode: stringOf(aResponse.mode) as SpectrogramChannelMode,
})

const toTile = (aAnalysisId: string, aResponse: WorkerResponse): SpectrogramTile => {
  // CT-D9: live tiles carry no `frames` at all (the worker stopped emitting the empty array).
  // Kept for a stale worker binary: an absent field stays absent in the tile, it is not
  // fabricated as [] — an empty array is what made a dead reader look alive (F-0053).
  const frames = Array.isArray(aResponse.frames) ? (aResponse.frames as Record<string, unknown>[]) : null
  return {
    analysisId: aAnalysisId,
    frameStart: numberOf(aResponse.frameStart),
    frameCount: numberOf(aResponse.frameCount),
    emittedFrameCount: numberOf(aResponse.emittedFrameCount),
    zoom: numberOf(aResponse.zoom),
    binStart: numberOf(aResponse.binStart),
    binCount: numberOf(aResponse.binCount),
    data: stringOf(aResponse.data) as SpectrogramDataMode,
    fscale: stringOf(aResponse.fscale) as SpectrogramFScale,
    viewStartHz: numberOf(aResponse.viewStartHz),
    viewStopHz: numberOf(aResponse.viewStopHz),
    binFrequenciesHz: numberArrayOf(aResponse.binFrequenciesHz),
    // SF11.6: the worker sends the bin matrix as a base64 float32 blob; pass it straight
    // through (no per-value parse/stringify). This is the only bin payload.
    binsB64: stringOf(aResponse.binsB64),
    ...(frames === null
      ? {}
      : {
          frames: frames.map((frame) => ({
            frameIndex: numberOf(frame.frameIndex),
            timeSec: numberOf(frame.timeSec),
            bins: numberArrayOf(frame.bins),
          })),
        }),
  }
}

const toPoint = (aAnalysisId: string, aResponse: WorkerResponse): SpectrogramPointResult => ({
  analysisId: aAnalysisId,
  frameIndex: numberOf(aResponse.frameIndex),
  binIndex: numberOf(aResponse.binIndex),
  frameTimeSec: numberOf(aResponse.frameTimeSec),
  binHz: numberOf(aResponse.binHz),
  value: numberOf(aResponse.value),
  magnitude: numberOf(aResponse.magnitude),
  db: numberOf(aResponse.db),
  displayDb: numberOf(aResponse.displayDb),
  normalized: numberOf(aResponse.normalized),
  scaled: numberOf(aResponse.scaled),
  phase: numberOf(aResponse.phase),
  unwrappedPhase: numberOf(aResponse.unwrappedPhase),
})

const toArea = (aAnalysisId: string, aResponse: WorkerResponse): SpectrogramAreaResult => ({
  analysisId: aAnalysisId,
  frameStart: numberOf(aResponse.frameStart),
  frameEnd: numberOf(aResponse.frameEnd),
  binStart: numberOf(aResponse.binStart),
  binEnd: numberOf(aResponse.binEnd),
  cellCount: numberOf(aResponse.cellCount),
  meanValue: numberOf(aResponse.meanValue),
  peakValue: numberOf(aResponse.peakValue),
  peakFrameIndex: numberOf(aResponse.peakFrameIndex),
  peakBinIndex: numberOf(aResponse.peakBinIndex),
  peakTimeSec: numberOf(aResponse.peakTimeSec),
  peakFreqHz: numberOf(aResponse.peakFreqHz),
})

// Heavy worker ops on long files far exceed the manager's default 15s request
// timeout (which poisons + restarts the worker on expiry): a full-file STFT
// (open-analysis) and wide overview tiles (get-tile) can take tens of seconds.
// Give them generous budgets so a large file doesn't time out and loop-restart.
const OPEN_ANALYSIS_TIMEOUT_MS = 120_000
// IR8.8: how long the session must be idle before a background full render is allowed to start.
const BACKGROUND_RENDER_QUIET_MS = 1500
// F-0029 (TW2.1): после заплатки диску не хватает ровно тех окон, которые сессия унаследовала в
// памяти. Достраиваются они фоном и позже фонового рендера WAV: тот нужен для игры и экспорта
// (владелец может нажать «играть» сразу), а этот — только для СЛЕДУЮЩЕГО открытия файла.
const TILE_WARM_QUIET_MS = 2500
// IR8.9: how many synthesized chunks to keep. One Save touches a handful of graphs; this covers a
// couple of Saves without letting ~72 MB temp WAVs pile up.
const CHUNK_RENDER_MAX = 8
const GET_TILE_TIMEOUT_MS = 60_000

/** IR8.8 + zero-anchor-chunks ZAC-D8: один синтезируемый кусок сессии и интерес к нему открытий. */
interface ChunkRender {
  readonly result: Promise<{
    readonly path: string
    readonly window: { readonly firstFrame: number; readonly frameCount: number } | null
  }>
  /** Ждущий куска в едином пропуске; отзывается, когда интереса не осталось (`interest === 0`, не `pinned`). */
  readonly producer: AbortController
  /** Сколько открытий (со своим сигналом отмены) ждут кусок сейчас. */
  interest: number
  /** Кусок ждёт вызывающий без сигнала отмены — производитель не отзывается никогда. */
  pinned: boolean
}

// SF7.3: keep recently-used analyses warm (LRU) so switching back to a file reuses
// its open worker analysis (skips the ~seconds full-file decode). Since Opt C made
// analyses lazy (samples-only, no giant matrix), a few kept warm are affordable.
// Bounded by count AND kept-sample bytes (whichever hits first) to avoid OOM.
// SF24.1: raised to comfortably hold stereo spectrogram + waveform (which reuse one analysis
// per channel via findByKey, but leave headroom for the minimap + a transient open race).
// editor-tabs ET4.4 (ET-D24, ET-D13): предел ЧИСЛА — на ФАЙЛ, а не на сессию. «6 на сокет» был рассчитан на
// один файл (мета, волна и спектр по каналам, минимап, дорожки соло) и в «Держит всё» держал бы примерно один
// файл. Общим сторожем памяти остаётся предел байт по различным копиям звука (SWR-D14).
const ANALYSIS_CACHE_MAX = 6
// analysis-memory AMS-D2: умолчание бюджета; действующее значение — из настройки (`analysisMemory`).
export const ANALYSIS_CACHE_BUDGET_BYTES = 3_000_000_000
const DEFAULT_ANALYSIS_MEMORY: AnalysisMemoryLimits = { keepClosedShown: false, budgetBytes: ANALYSIS_CACHE_BUDGET_BYTES }

// SF11.2: cache computed tiles per warm analysis so re-fetching an already-seen view
// (returning to a file, or re-panning) skips the worker's on-demand STFT recompute
// (Opt C is lazy -> every get-tile recomputes otherwise). Bounded per analysis.
const TILE_CACHE_MAX_PER_ANALYSIS = 64

/** WMM2.1: a worker byte count for the trace, in MB with one decimal; absent (older worker) — 0. */
function toMb(aBytes: unknown): string {
  const bytes = Number(aBytes)
  return Number.isFinite(bytes) && bytes > 0 ? (bytes / (1024 * 1024)).toFixed(1) : "0"
}

interface CachedAnalysis {
  analysisId: string
  key: string
  filePath: string
  fileKind: AudioFileKind
  wavHandle: SpectrogramWavHandle
  params: SpectrogramAnalysisParams
  /** GT4.3: normalized solo voice-id set this analysis was rendered for (part of the cache key). */
  soloVoiceIds: readonly number[]
  info: SpectrogramAnalysisInfo
  /**
   * WMM2.1 (WMM-D7): the worker's PRIVATE memory for this analysis's samples — a decoded copy's size,
   * or, on a mapped WAV (`mapped: true`), only its patch stretches. A mapping is backed by the file,
   * the OS drops its pages under pressure, so the 3 GB budget does not count it.
   */
  sampleBytes: number
  /**
   * F-0107 (SWR-D12): the worker's decoded copy this analysis reads — one per content and channel,
   * shared by every analysis of it. The budget counts each copy once. A worker that does not report
   * it (older build): the analysisId, i.e. a copy of its own, as before.
   */
  samplesKey: string
  /**
   * F-0108 (SRE-D2): the content address of what this analysis holds NOW — the handle's at open, the
   * new revision's after a patch (wavHandle stays the full open's: it is the assembly recipe's base).
   * A reopen with new params takes its cache key and its tile disk address from here.
   */
  contentHash: string
  lastUse: number
  /**
   * analysis-memory AMS-D3 (F-0131): сколько графиков клиента держат этот анализ открытым. `spectrogram:open`
   * (новый, тёплое попадание, заплатка — всё, что вернуло этот id) +1, `spectrogram:close` −1, не ниже нуля.
   * У показанного файла анализ со счётом больше нуля не вытесняется ни одним пределом; со счётом ноль — «закрыт
   * клиентом» и уходит по бюджету, давнейший первым (если не включено «не освобождать»).
   */
  openCount: number
  /**
   * spectrum-reconfigure-race SRR-D5 (F-0177): смена параметров у одного графика ушла с этого анализа, а держит его
   * другой. Когда закроет и он, анализ закрывается по затишью файла, а не остаётся тёплым: до SRR-D5 смена удаляла его
   * сразу, и вытеснением он не ушёл бы — копия звука у него общая с новым. Новое открытие признак снимает.
   */
  leftByReconfigure?: boolean
  /** SF11.2: per-analysis computed-tile cache (insertion-order LRU). */
  tiles: Map<string, SpectrogramTile>
  /**
   * IR5.1: the windows this open reported as changed, replayed to every LATER client that shares
   * this analysis. Sibling views (a lane's inline graph and its sub-lane, the mix spectrogram and
   * its waveform) all open the same key; only the first one misses the warm cache, and without
   * this the others were told nothing and dropped their whole tile cache.
   */
  patchedWindows?: readonly SpectrogramChangedWindow[]
  /**
   * SA2.2 (F-0032): куски заплаток, накопленные С ПОЛНОГО ОТКРЫТИЯ этого анализа, в хронологии.
   * Вместе с wavHandle.wavPath (WAV ревизии открытия) они — рецепт сборки полного WAV ТЕКУЩЕЙ
   * ревизии: базовые байты + каждый кусок поверх, поздние затирают ранние в перекрытии. Цепочка
   * обязана быть непрерывной — куски добавляет только успешная заплатка, и ровно те окна, что она
   * вклеила в анализ.
   */
  assemblyChunks: WavSpliceChunk[]
}

/**
 * IR5.1: what a later open needs to know about the PREVIOUS revision of a source — its id, the text
 * it was rendered from, and its geometry. Deliberately separate from `analyses`: the worker analysis
 * is heavy and gets evicted, this is a few KB and must outlive it. Keeping them together meant a
 * Save on a file with more lanes than ANALYSIS_CACHE_MAX evicted the entry the next lane was about
 * to compare against, and the miss cascaded through every remaining lane.
 */
interface SupersededRevision {
  readonly analysisId: string
  readonly renderInputXml: string
  readonly info: SpectrogramAnalysisInfo
  lastUse: number
}

/** SWR1.2: what an open is for, decided in its first queued part. */
interface OpenTarget {
  readonly source: SpectrogramResolvedSource
  readonly params: SpectrogramAnalysisParams
  readonly solo: readonly number[]
  readonly revKey: string
}

/** SWR1.2: the first part's verdict — a reply that needed no render, or none (then: acquire). */
interface OpenDecision {
  readonly reply?: SpectrogramServerMessage
}

// One entry per (file, params, solo set) — i.e. per graph on screen — so this only has to outlast a
// single Save. Bounded anyway: the payload is a schedule's XML, not its samples.
const REVISION_INDEX_MAX = 64

/**
 * F-0029 (TW2.1): обратно из ключа кэша сессии в запрос тайла. Формат задан в `tileCacheKey` — здесь
 * он ЧИТАЕТСЯ, а не выдумывается заново: разойдись эти две стороны, достройка молча грела бы не те
 * тайлы.
 */
const parseTileCacheKey = (aKey: string): {
  readonly timeStartSec: number
  readonly timeEndSec: number
  readonly zoom: number
  readonly viewBinCount: number
  readonly windowOverride?: number
} | null => {
  const parts = aKey.split("|")
  if (parts.length !== 5) return null
  const [zoom, startSec, endSec, bins, override] = parts.map((aPart) => Number(aPart))
  if ([zoom, startSec, endSec, bins, override].some((aValue) => !Number.isFinite(aValue))) return null
  return {
    timeStartSec: startSec!,
    timeEndSec: endSec!,
    zoom: zoom!,
    viewBinCount: bins!,
    ...(override! > 0 ? { windowOverride: override! } : {}),
  }
}

/** AMS-D3: ещё один график держит анализ. Снова нужен — значит, больше не «оставлен сменой параметров» (SRR-D5). */
const holdAnalysis = (aEntry: CachedAnalysis): void => {
  aEntry.openCount += 1
  aEntry.leftByReconfigure = false
}

/**
 * SRR-D5: один хэндл звука на два анализа — прежний (его держит сосед) и новый. Каждый отпускает свою половину один
 * раз, а сам звук отпускается со второй: раньше общий хэндл просто переходил к новому анализу.
 */
const shareWavHandle = (aHandle: SpectrogramWavHandle): readonly [SpectrogramWavHandle, SpectrogramWavHandle] => {
  let holders = 2
  const half = (): SpectrogramWavHandle => {
    let released = false
    return {
      ...aHandle,
      release: async () => {
        if (released) return
        released = true
        holders -= 1
        if (holders === 0) await aHandle.release()
      },
    }
  }
  return [half(), half()]
}

export class SpectrogramSession {
  private readonly resolveSource: SpectrogramSourceResolver
  private readonly manager: SpectrogramWorkerManager
  private readonly audioSource: SpectrogramAudioSource
  private readonly ownsDependencies: boolean
  private readonly tileCacheDir: string
  private readonly chunkCacheDir: string
  private readonly chunkTempDir: string
  private readonly diag: (aLine: string) => void
  private readonly onSoundPrep: (aMessage: SpectrogramSoundPrepMessage) => void
  private readonly analysisMemory: () => AnalysisMemoryLimits
  // Multiple concurrent analyses per session (e.g. stereo L/R = one analysis per
  // channel), keyed by the worker analysisId, kept warm as an LRU cache (SF7.3):
  // spectrogram:close keeps the entry alive; eviction happens on open past the caps.
  private readonly analyses = new Map<string, CachedAnalysis>()
  // IR5.1: previous-revision index, keyed WITHOUT mtime (see revisionKey) so the entry a Save is
  // about to supersede is found by the open that replaces it. Survives analysis eviction.
  private readonly revisions = new Map<string, SupersededRevision>()
  // IR8.7: graphs with a background full render in flight -> whether a newer edit wants another one.
  private readonly backgroundRenders = new Map<string, boolean>()
  // SA3.1: текущая волна подготовки звука, revKey -> {набор, дошёл ли до ГОТОВ}. Счёт для человека
  // идёт по НАБОРАМ «соло» (несколько графиков одного набора — одна работа с его точки зрения).
  // ET1.2 (ET-D13): и файл набора — сообщение называет, чьи наборы в волне (сама волна по файлам не делится).
  private readonly soundPrep = new Map<string, { readonly solo: string; readonly filePath: string; done: boolean }>()
  // ET1.2 (ET-D24): счётчик освобождений по файлу (ключ — projectIdentityKey). Открытие запоминает его в
  // первой части и сверяет перед регистрацией: изменился — файл освободили, пока шёл рендер, и анализ
  // регистрировать некому (иначе освобождённое вернулось бы третьим путём F-0107 — поздним открытием).
  private readonly releaseEpochs = new Map<string, number>()
  // background-tab-render BTR-D6 (F-0161): файлы, чья проверка предела памяти после заплатки ещё ждёт тишины.
  private readonly budgetChecks = new Set<string>()
  // F-0029 (TW2.1): анализы с идущей фоновой достройкой тайлового кэша -> просит ли новая правка ещё круг.
  private readonly tileWarms = new Map<string, boolean>()
  // IR8.8: edited stretches already synthesized for the CURRENT revision, shared across analyses.
  // zero-anchor-chunks ZAC-D8 (F-0133): у куска — свой «производитель» (ждущий в едином пропуске) и счёт интереса
  // открытий. Каждое открытие (заплатка и прогрев) ждёт кусок со СВОИМ сигналом отмены; отзыв снимает только его
  // интерес. Когда интереса не осталось ни у кого — отзывается и производитель: кусок без ждущих становится
  // брошенным в пропуске (idle, потолок SWR-D5). Ждущий без сигнала (старые вызовы) держит кусок всегда.
  private readonly chunkRenders = new Map<string, ChunkRender>()
  private readonly chunkDirs = new Set<string>()
  // IR8.8: when the session last handled a message — the background render waits for quiet.
  private lastActivity = Date.now()
  // editor-tabs ET4.4 (ET-D24): часы простоя ПО ФАЙЛУ (ключ — projectIdentityKey): фоновый рендер и достройка
  // тайлов файла ждут тишины ЕГО файла — работа над другой вкладкой их не держит.
  private readonly fileActivity = new Map<string, number>()
  // editor-tabs ET4.4 (ET-D4, ET-D24): файлы, которые вкладки этого сокета ПОКАЗЫВАЮТ сейчас (ключ —
  // projectIdentityKey, значение — путь). Показ выводится из открытий: открытие файла делает его показанным,
  // а прочие показанные — фоновыми (вкладка одна активная; так и для клиента без вкладок, например
  // мониторинга). Освобождение файла (`release-file`) снимает его отсюда. Анализ показанного файла с открытым
  // графиком бюджетом не вытесняется никогда (F-0107); закрытый клиентом — вытесняется, как фоновый (AMS-D1, F-0131),
  // если в настройке не включено «не освобождать».
  private readonly shownFiles = new Map<string, string>()
  /** F-0118 (ACS-D2): показанные файлы, о превышении предела числа у которых след уже сказал. */
  private readonly shownOverCount = new Set<string>()
  private useSeq = 0
  private queue: Promise<unknown> = Promise.resolve()
  // SWR1.2: per revision key, the end of the last open of that key still in flight — the next open of
  // the same key starts only after it (see onOpen).
  private readonly openTails = new Map<string, Promise<void>>()
  // solo-render-demand SRD-D4 (F-0130): открытия в полёте (от прихода до ответа), requestId -> отзыв их спроса.
  // `spectrogram:cancel-open` срабатывает сразу, мимо очереди: рендер, который ждёт отменённое открытие, должен
  // стать брошенным тогда, когда клиент перестал его ждать, а не после всех сообщений перед ним.
  private readonly openCancels = new Map<string, AbortController>()
  private disposed = false

  constructor(aOptions: SpectrogramSessionOptions) {
    this.resolveSource = aOptions.resolveSource
    this.manager = aOptions.workerManager ?? new SpectrogramWorkerManager()
    this.audioSource = aOptions.audioSource ?? new SpectrogramAudioSource()
    this.ownsDependencies = aOptions.ownsDependencies ?? aOptions.workerManager === undefined
    this.tileCacheDir = aOptions.tileCacheDir ?? ""
    this.chunkCacheDir = aOptions.chunkCacheDir ?? ""
    this.chunkTempDir = aOptions.chunkTempDir || tmpdir()
    this.diag = aOptions.diag ?? ((): void => undefined)
    this.onSoundPrep = aOptions.onSoundPrep ?? ((): void => undefined)
    this.analysisMemory = aOptions.analysisMemory ?? ((): AnalysisMemoryLimits => DEFAULT_ANALYSIS_MEMORY)
  }

  /** AMS-D2: пределы в момент вытеснения; сбой или негодное значение настройки — умолчания, вытеснение идёт. */
  private memoryLimits(): AnalysisMemoryLimits {
    try {
      const limits = this.analysisMemory()
      const budgetBytes =
        Number.isFinite(limits.budgetBytes) && limits.budgetBytes > 0 ? limits.budgetBytes : DEFAULT_ANALYSIS_MEMORY.budgetBytes
      return { keepClosedShown: limits.keepClosedShown === true, budgetBytes }
    } catch {
      return DEFAULT_ANALYSIS_MEMORY
    }
  }

  /**
   * SA3.1: рассказать клиенту, где подготовка звука сейчас. Наборы считаются по «соло»: у одного
   * набора бывает несколько графиков (mix L и R, спектр и волна) — для человека это одна работа,
   * готовая, когда готовы все её части. Публикация не имеет права уронить рендер — колбэк хоста
   * шлёт в сокет, который мог уже закрыться.
   */
  private publishSoundPrep(): void {
    // ET4.4 (ET-D24): набор — это файл И соло: «mix» двух вкладок — две работы, а не одна.
    const bySolo = new Map<string, boolean>()
    for (const entry of this.soundPrep.values()) {
      const group = `${projectIdentityKey(entry.filePath)}|${entry.solo}`
      bySolo.set(group, (bySolo.get(group) ?? true) && entry.done)
    }
    const total = bySolo.size
    const ready = [...bySolo.values()].filter((aDone) => aDone).length
    const filePaths = [...new Set([...this.soundPrep.values()].map((aEntry) => aEntry.filePath))]
    try {
      this.onSoundPrep({ type: "spectrogram:sound-prep", requestId: "", ready, total, filePaths })
    } catch {
      // Транспорт умер — состояние осталось в следе, как и раньше.
    }
  }

  /**
   * SA3.1 раунд 2 (владелец на приёмке 2026-08-19: «надпись появляется не сразу, а только после
   * переделки тайлов спектра»). Замечание верное, и вот чем оно измерено
   * (probe-sound-prep-timing): индикатор загорался на +3.6 с — ровно в конце заплатки, потому что
   * зажигал его запуск ФОНОВОГО рендера. Но звук готовится с первой секунды: синтез куска (2.5 с)
   * — это первая половина той же работы, и выход в эти секунды теряет её ровно так же. Молчащий
   * индикатор читается как «выходить можно» — то есть врёт (IW-D5).
   *
   * Поэтому подготовка объявляется, КАК ТОЛЬКО решено, что правка локальна и звук будет
   * готовиться, а не когда до него дошла очередь.
   */
  private beginSoundPrep(aRevKey: string, aSoloLabel: string, aFilePath: string): void {
    // Прошлая волна закончилась целиком — новая правка начинает новую, и счёт «N из M» стартует
    // заново. Пока хоть один набор не ГОТОВ, волна общая: поздний участник увеличивает M.
    // ET4.4 (ET-D24): волна — по файлу: новая работа сбрасывает ЗАКОНЧИВШИЕСЯ волны (любого файла — им в счёте
    // делать нечего), а идущую волну другого файла не трогает.
    const byFile = new Map<string, [string, { readonly done: boolean }][]>()
    for (const item of this.soundPrep) {
      const key = projectIdentityKey(item[1].filePath)
      byFile.set(key, [...(byFile.get(key) ?? []), item])
    }
    for (const items of byFile.values()) {
      if (items.every(([, aEntry]) => aEntry.done)) for (const [key] of items) this.soundPrep.delete(key)
    }
    const existing = this.soundPrep.get(aRevKey)
    if (existing !== undefined && !existing.done) return // уже объявлен — не мигать
    this.soundPrep.set(aRevKey, { solo: aSoloLabel, filePath: aFilePath, done: false })
    this.publishSoundPrep()
  }

  /** Заплатка не состоялась — снять объявленную подготовку, иначе индикатор зависнет навсегда. */
  private cancelSoundPrep(aRevKey: string): void {
    if (!this.soundPrep.delete(aRevKey)) return
    this.publishSoundPrep()
  }

  /** Route one client message; never rejects — failures become an error message. */
  handle(aMessage: SpectrogramClientMessage): Promise<SpectrogramServerMessage> {
    // IR8.3: start this open's chunk synthesis NOW, outside the queue, so the renders for different
    // solo sets overlap instead of waiting for each other. MEASURED: a Save on ForestMeditation ran
    // the mix chunk (~2.0 s) and the lane chunk (~1.0 s) back to back purely because the queue
    // serializes the opens that ask for them.
    //
    // Deliberately NOT a relaxation of the queue: message ORDER is untouched, and this only warms the
    // chunk cache. Everything it computes, the queued dispatch recomputes for itself — so a prewarm
    // racing a concurrent patch can waste a render, never produce a wrong answer.
    if (aMessage.type === "spectrogram:open") {
      // SRD-D4 + zero-anchor-chunks ZAC-D8: отзыв спроса ЭТОГО открытия заводится до прогрева и до очереди — его
      // слышат и прогрев (до очереди), и заплатка, и полный рендер. Отмена, пришедшая раньше, чем прогрев дошёл до
      // куска, видна прогреву тем же сигналом: кусок не заводится вовсе.
      const cancel = new AbortController()
      this.openCancels.set(aMessage.requestId, cancel)
      void this.prewarmChunks(aMessage, cancel.signal).catch(() => undefined)
      // SWR1.2: an open queues its parts itself — its render must not hold the queue.
      return this.onOpen(aMessage, cancel).catch((aError: unknown) => this.errorReply(aMessage, aError))
    }
    return this.enqueue(() => this.dispatch(aMessage))
  }

  /** Run `aStep` after everything queued before it; the queue goes on whether it fails or not. */
  private enqueue<T>(aStep: () => Promise<T>): Promise<T> {
    const run = this.queue.then(aStep, aStep)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private errorReply(aMessage: SpectrogramClientMessage, aError: unknown): SpectrogramServerMessage {
    return {
      type: "spectrogram:error",
      requestId: aMessage.requestId,
      analysisId: (aMessage as { analysisId?: string }).analysisId,
      error: aError instanceof Error ? aError.message : String(aError),
      // score-levels-wait SLW-D13: «остановлено» доезжает до клиента кодом и ключом содержимого (SLW-D14).
      ...(aError instanceof RenderStoppedError ? { code: aError.code, key: aError.key } : {}),
    }
  }

  /** Every queued step starts here: it counts as activity, and a disposed session answers nothing. */
  private enterQueuedStep(): void {
    this.lastActivity = Date.now()
    if (this.disposed) {
      throw new Error("session is disposed")
    }
  }

  private async dispatch(aMessage: SpectrogramClientMessage): Promise<SpectrogramServerMessage> {
    try {
      this.enterQueuedStep()
      // ET4.4: часы простоя файла, к которому обращено сообщение (по анализу или пути).
      const addressedId = (aMessage as { analysisId?: string }).analysisId
      this.noteFileActivity(
        addressedId !== undefined ? this.analyses.get(addressedId)?.filePath : (aMessage as { filePath?: string }).filePath,
      )
      switch (aMessage.type) {
        case "spectrogram:open":
          throw new Error("spectrogram:open is not dispatched through the queue (SWR1.2)")
        case "spectrogram:cancel-open":
          // SRD-D4: отмена идёт мимо очереди и без ответа — ws-слой зовёт cancelOpen() сам.
          this.cancelOpen(aMessage.requestId)
          throw new Error("spectrogram:cancel-open has no reply (SRD-D4: the ws layer calls cancelOpen)")
        case "spectrogram:reconfigure":
          return await this.onReconfigure(aMessage)
        case "spectrogram:get-tile":
          return await this.onGetTile(aMessage)
        case "spectrogram:get-peaks":
          return await this.onGetPeaks(aMessage)
        case "spectrogram:point-query":
          return await this.onPointQuery(aMessage)
        case "spectrogram:area-query":
          return await this.onAreaQuery(aMessage)
        case "spectrogram:close":
          return await this.onClose(aMessage)
        case "spectrogram:release-file":
          return await this.onReleaseFile(aMessage)
        default: {
          const unknownMessage = aMessage as { type?: string; requestId?: string }
          throw new Error(`unknown spectrogram message type: ${String(unknownMessage.type)}`)
        }
      }
    } catch (error) {
      return this.errorReply(aMessage, error)
    }
  }

  private requireOk(aResponse: WorkerResponse, aWhat: string): WorkerResponse {
    if (aResponse.ok !== true) {
      throw new Error(`${aWhat} failed: ${aResponse.error ?? "unknown worker error"}`)
    }
    return aResponse
  }

  private async closeAnalysis(aAnalysisId: string): Promise<void> {
    const existing = this.analyses.get(aAnalysisId)
    if (existing === undefined) {
      return
    }
    this.analyses.delete(aAnalysisId)
    await this.manager.send({ cmd: "close-analysis", analysisId: aAnalysisId }).catch(() => undefined)
    await existing.wavHandle.release().catch(() => undefined)
  }

  // GT4.3: a normalized (deduped, sorted) copy so equivalent solo sets share one warm analysis.
  private normalizeSolo(aValue: readonly number[] | undefined): number[] {
    return aValue === undefined ? [] : [...new Set(aValue)].sort((a, b) => a - b)
  }

  private cacheKey(
    aFilePath: string,
    aFileKind: string,
    aParams: SpectrogramAnalysisParams,
    aSoloVoiceIds: readonly number[],
    aRevision: string,
  ): string {
    // GT7.4-R2 (owner 2026-07-13): the source REVISION is part of the key so an edited-then-saved
    // file (same
    // path + params) MISSES the warm cache and re-renders. Without it, close+open after a save
    // returned the stale warm analysis and the spectrogram never refreshed.
    //
    // VM1.2: for a .gnaural the revision is the CONTENT of the effective render input, not the mtime.
    // Voice mute lives in the project since PR2.4, so muting a voice changes what has to be rendered
    // while leaving the file — and its mtime — untouched; keyed on mtime, the graph would answer from
    // the warm analysis and never show the change.
    return `${aFilePath} ${aFileKind} solo=${aSoloVoiceIds.join(",")} rev=${aRevision} ${JSON.stringify(aParams)}`
  }

  /**
   * VM1.2: what identifies "this exact audio" for the warm-analysis cache.
   *
   * A .gnaural is identified by the content of its EFFECTIVE render input (file + project mutes +
   * solo); anything else by mtime, which is the only edit signal a raw wav/flac has.
   *
   * new-project NP2.6 (NP-D20): «содержимое» спрашивается у ИСТОЧНИКА, а не считается здесь. У
   * расписания БЕЗ собственного конца звук определяет ещё и длительность из Настроек (NP2.5, она же
   * уже стоит в адресе дискового WAV и тайлов), а её значение живёт только в источнике. Сессия,
   * считавшая ключ сама, после смены Настроек отдавала прежний тёплый анализ.
   */
  private async sourceRevision(
    aSource: SpectrogramResolvedSource,
    aSolo: readonly number[],
  ): Promise<string> {
    if (aSource.fileKind !== "gnaural") {
      const { mtimeMs } = await stat(aSource.filePath)
      return `mtime:${mtimeMs}`
    }
    return this.audioSource.gnauralContentHashFor(
      await this.audioSource.peekRenderInput(aSource.filePath, aSolo),
      aSolo,
    )
  }

  /** IR5.1: cacheKey minus the mtime — the identity of a GRAPH, stable across revisions of its file. */
  private revisionKey(
    aFilePath: string,
    aFileKind: string,
    aParams: SpectrogramAnalysisParams,
    aSoloVoiceIds: readonly number[],
  ): string {
    return `${aFilePath} ${aFileKind} solo=${aSoloVoiceIds.join(",")} ${JSON.stringify(aParams)}`
  }

  private rememberRevision(aKey: string, aRevision: SupersededRevision): void {
    this.revisions.set(aKey, aRevision)
    while (this.revisions.size > REVISION_INDEX_MAX) {
      let oldestKey: string | undefined
      let oldestUse = Number.POSITIVE_INFINITY
      for (const [key, entry] of this.revisions) {
        if (entry.lastUse < oldestUse) {
          oldestUse = entry.lastUse
          oldestKey = key
        }
      }
      if (oldestKey === undefined) break
      this.revisions.delete(oldestKey)
    }
  }

  private findByKey(aKey: string): CachedAnalysis | undefined {
    for (const entry of this.analyses.values()) {
      if (entry.key === aKey) {
        return entry
      }
    }
    return undefined
  }

  private estimateSampleBytes(aInfo: SpectrogramAnalysisInfo): number {
    return Math.max(0, Math.round(aInfo.durationSec * aInfo.sampleRate) * 4)
  }

  /** WMM2.1 (WMM-D7): a freshly opened analysis — a mapped WAV holds no private copy. */
  private openSampleBytes(aInfo: SpectrogramAnalysisInfo, aResponse: WorkerResponse): number {
    return aResponse.mapped === true ? 0 : this.estimateSampleBytes(aInfo)
  }

  /**
   * WMM2.1 (WMM-D3): after a patch. On a mapping the worker lays the chunk over it (a clone of the old
   * stretches plus the new one when the version is shared), so the private part grows by the chunk —
   * at most, since stretches that overlap merge; never past a whole copy. A copy stays a copy.
   */
  private patchedSampleBytes(aEntry: CachedAnalysis, aResponse: WorkerResponse): number {
    const full = this.estimateSampleBytes(aEntry.info)
    if (aResponse.mapped !== true) return full
    const written = Math.max(0, Number(aResponse.sampleCount) || 0)
    return Math.min(full, aEntry.sampleBytes + written * 4)
  }

  /** WMM2.1 (WMM-D4): only a WAV the server rendered itself is mapped — never the user's own file. */
  private mapInputOf(aHandle: SpectrogramWavHandle): { mapInput?: true } {
    return aHandle.ownedWav === true ? { mapInput: true } : {}
  }

  /**
   * Evict least-recently-used analyses past the count / byte caps (never aKeepId; null — no analysis is being
   * registered, the check after a patch: scheduleBudgetCheck).
   *
   * F-0107 (SWR-D14): the bytes are the worker's decoded copies, and analyses of one content share
   * one copy (`samplesKey`) — counted per analysis, a 73-minute file's four graphs (778 MB each) did
   * not fit 3 GB and the fourth open evicted one of the file's own graphs, still on screen.
   *
   * analysis-memory AMS1.1 (F-0131): the shown file is spared only for the analyses a graph holds open
   * (`openCount`); the ones its client closed — the previous solo set, the previous window — go by the budget,
   * oldest first. Measured before: 40 solo swaps on a 25-minute track kept 41 analyses, ≈10 GB.
   */
  private async evictLru(aKeepId: string | null): Promise<void> {
    const decodedBytes = (): number => {
      const copies = new Map<string, number>()
      for (const entry of this.analyses.values()) {
        copies.set(entry.samplesKey, entry.sampleBytes)
      }
      let total = 0
      for (const bytes of copies.values()) total += bytes
      return total
    }
    // ET4.4 (ET-D24): предел числа — по файлу: лишний анализ ФАЙЛА уступает давнейший анализ ТОГО ЖЕ файла.
    // F-0118 (analysis-count-shown ACS-D1): только у ФОНОВОГО файла. Показанный держит столько анализов, сколько у него
    // графиков на экране (общий спектр по каналам + соло-спектры полос — у ForestMeditation владельца их семь, и седьмой
    // вытеснял общий спектр L); его память сторожит предел байт, который показанный файл не трогает (F-0107).
    const overCountFile = (): string | null => {
      const counts = new Map<string, number>()
      for (const entry of this.analyses.values()) {
        const key = projectIdentityKey(entry.filePath)
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      for (const [key, count] of counts) {
        const over = count > ANALYSIS_CACHE_MAX
        if (!this.shownFiles.has(key)) {
          if (over) return key
          continue
        }
        // ACS-D2: показанный файл сверх предела — строка следа один раз на превышение.
        if (over && !this.shownOverCount.has(key)) {
          this.shownOverCount.add(key)
          this.diag(`analysis count over cap, shown file kept file=${(this.shownFiles.get(key) ?? key).split(/[\\/]/).pop()} analyses=${count}`)
        } else if (!over) {
          this.shownOverCount.delete(key)
        }
      }
      return null
    }
    // analysis-memory AMS-D1/AMS-D2 (F-0131): пределы — в момент вытеснения, из настройки.
    const { keepClosedShown, budgetBytes } = this.memoryLimits()
    // AMS-D1, AMS-D3: у показанного файла бюджет щадит анализы с открытым графиком; закрытые клиентом (счёт ноль)
    // уходят, давнейший первым, — если не включено «не освобождать» (тогда показанный не вытесняется никогда, как
    // после F-0107). Фоновые файлы — как сегодня (ET-D24): их анализы уходят по возрасту, открыт график или нет.
    const sparedByBudget = (aEntry: CachedAnalysis): boolean =>
      aEntry.analysisId === aKeepId ||
      (this.shownFiles.has(projectIdentityKey(aEntry.filePath)) && (keepClosedShown || aEntry.openCount > 0))
    for (;;) {
      const countFile = overCountFile()
      const reason = countFile !== null ? "count" : decodedBytes() > budgetBytes ? "budget" : null
      if (reason === null || this.analyses.size <= 1) break
      // budget: вытеснение анализа, чью копию звука держит пощажённый, ни байта не освобождает — такой не трогаем.
      const sparedCopies = new Set<string>()
      if (reason === "budget") {
        for (const entry of this.analyses.values()) if (sparedByBudget(entry)) sparedCopies.add(entry.samplesKey)
      }
      let victim: CachedAnalysis | undefined
      for (const entry of this.analyses.values()) {
        if (entry.analysisId === aKeepId) {
          continue
        }
        // count: только анализы перебравшего (фонового) файла; budget: все, кого не щадит sparedByBudget, —
        // давнейший первым (возраст — приход открытия, SWR-D14; у закрытого — его close).
        if (countFile !== null) {
          if (projectIdentityKey(entry.filePath) !== countFile) continue
        } else if (sparedByBudget(entry) || sparedCopies.has(entry.samplesKey)) {
          continue
        }
        if (victim === undefined || entry.lastUse < victim.lastUse) {
          victim = entry
        }
      }
      if (victim === undefined) {
        if (reason === "budget") {
          let open = 0
          for (const entry of this.analyses.values()) if (entry.openCount > 0) open += 1
          this.diag(
            `analysis budget exceeded, only shown files left — nothing evicted ` +
              `analyses=${this.analyses.size} open=${open} decodedMB=${Math.round(decodedBytes() / 1e6)} ` +
              `budgetMB=${Math.round(budgetBytes / 1e6)} keepClosedShown=${keepClosedShown ? 1 : 0}`,
          )
        }
        break
      }
      // Silent, an eviction showed up only as a graph's «no active analysis» much later.
      this.diag(
        `analysis evicted reason=${reason} file=${victim.filePath.split(/[\\/]/).pop()} ` +
          `solo=${victim.soloVoiceIds.join(",") || "mix"} window=${victim.info.windowSize} ` +
          `open=${victim.openCount} shown=${this.shownFiles.has(projectIdentityKey(victim.filePath)) ? 1 : 0} ` +
          `analyses=${this.analyses.size} decodedMB=${Math.round(decodedBytes() / 1e6)} ` +
          `budgetMB=${Math.round(budgetBytes / 1e6)} samplesKey=${victim.samplesKey}`,
      )
      await this.closeAnalysis(victim.analysisId)
    }
  }

  /**
   * IR8.2 (IR-D26): bring a LIVE analysis up to date by synthesizing only the edited stretch and
   * splicing it into the worker's decoded samples, instead of re-rendering the whole schedule.
   *
   * Returns null — meaning "use the normal path" — for every case this cannot prove safe: a
   * non-gnaural source, no previous revision on record, an analysis that is no longer open, an edit
   * this cannot localize, a schedule the ranged renderer refuses (IR-D11), or any failure at all.
   * Falling back costs a full render; getting it wrong would leave the graph showing audio that was
   * never rendered, so every uncertain branch takes the fallback.
   *
   * The patch covers all of `audioIntervals`, not just the edited segments: a ranged render is
   * byte-identical to the same slice of a full render (IR2.1), so splicing the audio range leaves no
   * phase discontinuity anywhere. A narrower splice would put old-phase samples on both sides of the new
   * ones, and the STFT frames straddling those two joins would be computed from a mixture — wrong
   * values that then settle into the tile caches (IR-D26).
   */
  private async tryPatchInPlace(
    aSource: SpectrogramResolvedSource,
    aParams: SpectrogramAnalysisParams,
    aSolo: readonly number[],
    aRequestId: string,
    aArrivalUse: number,
    // zero-anchor-chunks ZAC-D8: отмена этого открытия доходит до ожидания его кусков.
    aSignal?: AbortSignal,
  ): Promise<SpectrogramServerMessage | null> {
    if (aSource.fileKind !== "gnaural") return null
    const revKey = this.revisionKey(aSource.filePath, aSource.fileKind, aParams, aSolo)
    const superseded = this.revisions.get(revKey)
    if (superseded === undefined) return null
    const live = this.analyses.get(superseded.analysisId)
    if (live === undefined) return null // nothing to patch — the analysis was evicted or closed

    const started = Date.now()
    const solote = aSolo.length === 0 ? "mix" : aSolo.join(",")
    // SA3.1 раунд 2: подготовка звука объявляется ЗДЕСЬ, до синтеза куска, а не в конце заплатки
    // (см. beginSoundPrep). `patchAnnounced` снимает объявление на всех путях отказа: индикатор,
    // который некому погасить, хуже отсутствующего.
    let patchAnnounced = false
    let patchSucceeded = false
    try {
      const currentXml = await this.audioSource.peekRenderInput(aSource.filePath, aSolo)
      if (currentXml === superseded.renderInputXml) {
        // Says so out loud: a reload whose FILE is byte-identical (a mute toggle, which lives in the
        // project rather than the .gnaural since PR2.4) produces no render at all. Silent, this is
        // indistinguishable in the trail from the patch path never having been reached.
        this.diag(`patch solo=${solote} skipped: file unchanged`)
        return null
      }
      const changed = computeChangedRange(superseded.renderInputXml, currentXml)
      if (changed.kind !== "range" || changed.audioIntervals.length === 0) {
        this.diag(
          `patch solo=${solote} declined: ${changed.kind === "full" ? changed.reason : changed.kind}`,
        )
        return null
      }

      // Решено: правка локальна, звук этого набора будет готовиться — и работа начинается прямо
      // сейчас, с синтеза куска. Именно с этой секунды выход из программы теряет подготовку.
      this.beginSoundPrep(revKey, solote, aSource.filePath)
      patchAnnounced = true

      // NP2.6 (NP-D20): адрес содержимого — у источника (см. sourceRevision). Этим же хешем
      // адресуются куски заплатки и рецепт сборки полного WAV, поэтому он обязан быть ТЕМ ЖЕ, что у
      // хэндла: иначе фоновый рендер промахнулся бы мимо собственного рецепта.
      const contentHash = this.audioSource.gnauralContentHashFor(currentXml, aSolo)
      const patchedRanges: string[] = []
      const patchedChunks: WavSpliceChunk[] = []
      let patchMapped = false // WMM3.1: the splice went over a mapping (WMM1.2) — for the trace
      for (const [index, interval] of changed.audioIntervals.entries()) {
        // IR8.8: the SAME chunk is wanted by every analysis of this audio — a lane's inline graph and
        // its sub-lane, the mix's L and R. They differ only in analysis PARAMS, which do not change a
        // single sample, yet each used to synthesize the stretch again: the owner's trace showed one
        // 412 s range rendered twice for `solo=mix` alone, ~6 s of pure duplication per Save.
        const { path: chunkPath, window } = await this.renderChunkOnce(
          aSource.filePath,
          aSolo,
          contentHash,
          interval,
          index,
          aSignal,
        )
        if (window === null) {
          this.diag(`patch solo=${solote} declined: schedule does not support ranged rendering`)
          return null // IR-D11: unsupported schedule -> today's full path
        }
        // Splice by the window the renderer ACTUALLY used, never by the one we asked for.
        const patchedReply = this.requireOk(
          await this.manager.send({
            cmd: "patch-analysis",
            analysisId: live.analysisId,
            input: chunkPath,
            startSample: window.firstFrame,
            tileContentHash: contentHash,
          }, OPEN_ANALYSIS_TIMEOUT_MS),
          "patch-analysis",
        )
        // F-0107 (SWR-D13): the patch moved this analysis to the new version's copy.
        live.samplesKey = stringOf(patchedReply.samplesKey) || live.samplesKey
        live.sampleBytes = this.patchedSampleBytes(live, patchedReply) // WMM2.1
        patchMapped = patchedReply.mapped === true
        live.contentHash = contentHash // F-0108 (SRE-D2): as soon as the samples are the new version's
        patchedRanges.push(`${window.firstFrame}+${window.frameCount}`)
        patchedChunks.push({ path: chunkPath, firstFrame: window.firstFrame, frameCount: window.frameCount })
      }

      // SA2.2 (SA-D1): всё для сборки нового полного WAV уже в руках — прошлый WAV этого набора
      // (wavHandle анализа: он держит РЕВИЗИЮ ПОЛНОГО ОТКРЫТИЯ, поэтому цепочка кусков копится с
      // открытия, а не с последней заплатки) и куски, только что вклеенные в анализ. Фоновый рендер
      // после затишья промахнётся кэшем по этому же contentHash и соберёт файл копированием вместо
      // второго синтеза той же правки. Протухание стережёт сам ключ: новая правка даст другой хеш,
      // а рецепт под старым просто вытеснится (LRU реестра).
      live.assemblyChunks.push(...patchedChunks)
      this.audioSource.registerWavAssembly(contentHash, {
        previousWavPath: live.wavHandle.wavPath,
        chunks: [...live.assemblyChunks],
      })

      // The analysis now holds the NEW revision, so it must answer to the new cache key — otherwise
      // the next open of this file would miss the warm cache and re-render after all.
      // NP2.6: тот же текст и тот же набор соло, что и выше, — значит тот же адрес. Второй вызов
      // формулы был бы просто ещё одним местом, где она может разойтись.
      live.key = this.cacheKey(
        aSource.filePath,
        aSource.fileKind,
        aParams,
        aSolo,
        contentHash,
      )
      live.lastUse = Math.max(live.lastUse, aArrivalUse) // SWR-D14: as old as the open
      holdAnalysis(live) // AMS-D3: this open hands the same id to its graph again
      const windows = changedWindows(changed.audioIntervals)
      live.patchedWindows = windows
      // JF8.4 (owner 2026-08-04: «спектр перерисовывается, но никаких изменений на нём вообще нет.
      // Только переоткрытие файла отображает новый спектр»). A patch reuses the analysisId, and
      // onGetTile answers from THIS analysis' own tile cache before the worker is ever asked. Those
      // tiles were computed from the pre-edit samples, so the client's re-request for exactly the
      // recomputed stretch was served the old pixels — the picture could not change until a full
      // re-open minted a new id with an empty cache. Drop what the patch invalidated, and only that:
      // the tiles outside the windows are still correct, and keeping them is the point of this path.
      const secPerFrame = live.info.frameCount > 0 ? live.info.durationSec / live.info.frameCount : 0
      let dropped = 0
      for (const [tileKey, tile] of [...live.tiles]) {
        const startSec = tile.frameStart * secPerFrame
        const endSec = (tile.frameStart + tile.frameCount) * secPerFrame
        if (windows.some((each) => startSec < each.endSec && endSec > each.startSec)) {
          live.tiles.delete(tileKey)
          dropped += 1
        }
      }
      this.rememberRevision(revKey, {
        analysisId: live.analysisId,
        renderInputXml: currentXml,
        info: live.info,
        lastUse: this.useSeq,
      })

      this.scheduleBackgroundRender(revKey, aSource, aSolo)
      patchSucceeded = true // подготовку доведёт фоновый рендер: гасить объявление здесь нечем
      // F-0029 (TW2.1): и достроить диск тем, что заплатка оставила жить только в памяти.
      this.scheduleTileDiskWarm(live.analysisId, solote)
      this.scheduleBudgetCheck(aSource.filePath) // F-0161: куски заплатки — это память, а новой регистрации не будет

      this.diag(
        `patch solo=${solote} ms=${Date.now() - started} ranges=${patchedRanges.join(",")} ` +
        `windows=${windows.length} tilesDropped=${dropped}/${dropped + live.tiles.size}` +
        // WMM3.1: whose samples the patch wrote — analyses of one channel share one copy (SWR-D12), one splice.
        ` copy=${live.samplesKey} mapped=${patchMapped ? 1 : 0}`,
      )
      return {
        type: "spectrogram:opened",
        requestId: aRequestId,
        analysis: live.info,
        patchedWindows: windows,
      }
    } catch (error) {
      // ZAC-D8: открытие отменили, пока оно ждало кусок, — это не отказ заплатки, а отказ открытия: полный путь
      // (рендер, которого никто не ждёт) не начинается, ответ — «отменено клиентом», как у полного рендера (SRD-D4).
      if (error instanceof RenderWithdrawnError) {
        this.diag(`patch solo=${solote} withdrawn: open cancelled while its chunk was rendering`)
        throw new Error(SPECTROGRAM_OPEN_CANCELLED)
      }
      // score-levels-wait SLW-D16: кусок остановлен пользователем («Остановить всё») — отказ открытия с кодом и ключом,
      // без отката на полный рендер: владелец остановил. Застой куска сюда не доходит — его повторяет пропуск.
      if (error instanceof RenderStoppedError) {
        this.diag(`patch solo=${solote} stopped by the user: ${error.message}`)
        throw error
      }
      // Any failure at all falls back to the full path; the graph must never be left half-patched.
      this.diag(`patch solo=${solote} FAILED: ${error instanceof Error ? error.message : String(error)}`)
      return null
    } finally {
      // Отказ на любом шаге (расписание без диапазонного рендера, ошибка воркера) — снять
      // объявление: полный путь дальше пойдёт своим ходом, а висящий индикатор врал бы вечно.
      if (patchAnnounced && !patchSucceeded) this.cancelSoundPrep(revKey)
    }
  }

  /**
   * IR8.8: synthesize one edited stretch, or hand back the one already synthesized for it.
   *
   * Chunks are keyed by the CONTENT being rendered (audible fingerprint + solo) and the frame window,
   * never by the requesting analysis — several analyses of the same audio differ only in STFT params,
   * which change no samples at all. Concurrent callers share one render rather than starting two: the
   * promise goes into the map before the first await.
   *
   * Chunks of older revisions are dropped as soon as a new one appears, so at most one Save's worth
   * of temp WAVs is on disk (a 412 s stereo chunk is ~72 MB — worth reusing, not worth hoarding).
   */
  private async renderChunkOnce(
    aFilePath: string,
    aSolo: readonly number[],
    aContentHash: string,
    aInterval: { readonly startFrame: number; readonly endFrame: number },
    aIndex: number,
    // zero-anchor-chunks ZAC-D8: отмена открытия, которое ждёт этот кусок (заплатка или прогрев). Нет — ждущий держит
    // кусок всегда (прежнее поведение).
    aSignal?: AbortSignal,
  ): Promise<{
    readonly path: string
    readonly window: { readonly firstFrame: number; readonly frameCount: number } | null
  }> {
    const span = `${aInterval.startFrame}-${aInterval.endFrame}`
    // ZAC-D8: отменённое до прихода открытие не заводит кусок и не присоединяется к идущему.
    if (aSignal?.aborted === true) throw new RenderWithdrawnError(`кусок ${span}`)
    const key = `${aContentHash}|${span}`
    const existing = this.chunkRenders.get(key)
    // Кусок, интерес к которому уже кончился (производитель отозван), не переиспользуется: новое открытие заводит свой.
    if (existing !== undefined && !existing.producer.signal.aborted) {
      this.diag(`chunk reuse ${span}`)
      return await this.awaitChunk(existing, aSignal, span)
    }
    const chunkStart = Date.now()
    const producer = new AbortController()
    const pending = (async () => {
      // IR9.4: the same chunk may already be on disk from an earlier session — an undo, a redo, or
      // simply re-entering a value that was tried before. Chunk identity is content, not history, so
      // a hit is exact.
      const cached = await this.findCachedChunk(aContentHash, aInterval)
      if (cached !== null) {
        this.diag(`chunk disk-hit ${aInterval.startFrame}-${aInterval.endFrame}`)
        return cached
      }
      await mkdir(this.chunkTempDir, { recursive: true })
      const dir = await mkdtemp(join(this.chunkTempDir, "ir82-patch-"))
      this.chunkDirs.add(dir)
      // A dispose that ran while mkdtemp was in flight has already swept chunkDirs — this one is ours.
      if (this.disposed) {
        await this.dropChunkDir(dir)
        throw new Error("session is disposed")
      }
      const path = join(dir, `chunk-${aIndex}.wav`)
      // LGT-D4 (F-0104): nothing that is not the result outlives the call. A refusal or a failed render
      // drops its directory now (a refusal is cheap to re-derive and never stored), and so does a chunk
      // published to the disk cache — the cache copy IS the result from then on. Only a chunk with no
      // cache to go to keeps its temp file, until eviction or dispose.
      let window: { readonly firstFrame: number; readonly frameCount: number } | null
      try {
        // ZAC-D7/D8: через единый пропуск; производитель — ждущий куска, отзывается, когда интерес открытий кончился.
        window = await this.audioSource.renderRangeToWav(
          aFilePath,
          aSolo,
          frameToSec(aInterval.startFrame),
          frameToSec(aInterval.endFrame),
          path,
          // SLW-D14: адрес содержимого куска — часть ключа отметки «остановлено» (путь куска — свежая папка).
          { signal: producer.signal, contentHash: aContentHash },
        )
      } catch (error) {
        // ZAC-D8: ждущих отозвали, а брошенный кусок в пропуске ещё пишет в этот файл — папку удаляем, когда движок
        // его отпустит (конец рендера: успех, отказ или обрыв старейшего брошенного).
        if (error instanceof RenderWithdrawnError) await this.audioSource.rangeRenderSettled(path)
        await this.dropChunkDir(dir)
        throw error
      }
      if (window === null || this.disposed) {
        await this.dropChunkDir(dir)
        if (window === null) return { path, window }
        throw new Error("session is disposed")
      }
      const published = await this.storeCachedChunk(aContentHash, aInterval, path, window)
      if (published !== path) await this.dropChunkDir(dir)
      return { path: published, window }
    })()
    const entry: ChunkRender = { result: pending, producer, interest: 0, pinned: false }
    this.chunkRenders.set(key, entry)
    // A failed (or withdrawn) render must not be handed to the next caller — removed when IT fails, not when one
    // of its waiters is withdrawn (the others still want it).
    pending.catch(() => {
      if (this.chunkRenders.get(key) === entry) this.chunkRenders.delete(key)
    })
    const result = await this.awaitChunk(entry, aSignal, span)
    this.diag(`chunk render ${span} ms=${Date.now() - chunkStart}`)
    await this.evictChunkRenders()
    return result
  }

  /**
   * ZAC-D8: ожидание куска ОДНИМ открытием. С сигналом — интерес открытия считается, пока оно ждёт; отмена отвергает
   * только его ожидание (RenderWithdrawnError) и снимает его интерес; последний снятый интерес отзывает производителя
   * в пропуске — кусок без ждущих становится брошенным. Без сигнала — кусок держится до конца (прежнее поведение).
   */
  private awaitChunk(
    aEntry: ChunkRender,
    aSignal: AbortSignal | undefined,
    aSpan: string,
  ): Promise<{ readonly path: string; readonly window: { readonly firstFrame: number; readonly frameCount: number } | null }> {
    if (aSignal === undefined) {
      aEntry.pinned = true
      return aEntry.result
    }
    aEntry.interest += 1
    return new Promise((aResolve, aReject) => {
      let done = false
      const release = (): void => {
        if (done) return
        done = true
        aSignal.removeEventListener("abort", onAbort)
        aEntry.interest -= 1
      }
      const onAbort = (): void => {
        if (done) return
        release()
        if (aEntry.interest === 0 && !aEntry.pinned && !aEntry.producer.signal.aborted) {
          this.diag(`chunk wait withdrawn ${aSpan}: no open wants it — producer withdrawn`)
          aEntry.producer.abort()
        }
        aReject(new RenderWithdrawnError(`кусок ${aSpan}`))
      }
      aSignal.addEventListener("abort", onAbort, { once: true })
      aEntry.result.then(
        (aValue) => {
          release()
          aResolve(aValue)
        },
        (aError: unknown) => {
          release()
          aReject(aError)
        },
      )
    })
  }

  /**
   * IR9.4: the disk cache's file name IS its metadata.
   *
   * A cached chunk is useless without the window the renderer actually used — it snaps outward to the
   * control-tick grid and may extend to the tail, and the splice must go by that, not by what was
   * asked for. Re-deriving the snapping in TypeScript would duplicate FPC logic and invite exactly
   * the drift this codebase keeps getting bitten by, and a sidecar file can go missing independently
   * of the WAV. Encoding it in the name keeps the two inseparable.
   */
  private chunkCachePrefix(
    aContentHash: string,
    aInterval: { readonly startFrame: number; readonly endFrame: number },
  ): string {
    return `${aContentHash}_${aInterval.startFrame}-${aInterval.endFrame}__`
  }

  private async findCachedChunk(
    aContentHash: string,
    aInterval: { readonly startFrame: number; readonly endFrame: number },
  ): Promise<{
    readonly path: string
    readonly window: { readonly firstFrame: number; readonly frameCount: number }
  } | null> {
    if (this.chunkCacheDir === "") return null
    const prefix = this.chunkCachePrefix(aContentHash, aInterval)
    try {
      for (const name of await readdir(this.chunkCacheDir)) {
        if (!name.startsWith(prefix) || !name.endsWith(".wav")) continue
        const match = /__(\d+)-(\d+)\.wav$/.exec(name)
        if (match === null) continue
        const path = join(this.chunkCacheDir, name)
        // Touch it so the host's oldest-first pruning treats a reused chunk as recent.
        await utimes(path, new Date(), new Date()).catch(() => undefined)
        return { path, window: { firstFrame: Number(match[1]), frameCount: Number(match[2]) } }
      }
    } catch {
      // No cache directory yet, or it is unreadable — fall through to rendering.
    }
    return null
  }

  private async storeCachedChunk(
    aContentHash: string,
    aInterval: { readonly startFrame: number; readonly endFrame: number },
    aRenderedPath: string,
    aWindow: { readonly firstFrame: number; readonly frameCount: number },
  ): Promise<string> {
    if (this.chunkCacheDir === "") return aRenderedPath
    try {
      await mkdir(this.chunkCacheDir, { recursive: true })
      const finalPath = join(
        this.chunkCacheDir,
        `${this.chunkCachePrefix(aContentHash, aInterval)}${aWindow.firstFrame}-${aWindow.frameCount}.wav`,
      )
      // Another session may have won the race — its file is identical, and replacing it could trip
      // over a worker that is reading it right now.
      if (existsSync(finalPath)) return finalPath
      // LGT-D5: the temp dir sits beside the cache, on the same volume, so the finished file is simply
      // renamed into place — atomic, and no ~100 MB copy on a Save's critical path.
      const moved = await rename(aRenderedPath, finalPath).then(() => true, () => false)
      if (moved) return finalPath
      // A cache directory on another volume (a junction, a configured root) cannot take a rename:
      // publish through a copy and a rename, so a crash mid-copy cannot leave a truncated file
      // wearing a name that says it is complete.
      const stagePath = `${finalPath}.${randomUUID()}.part`
      await copyFile(aRenderedPath, stagePath)
      await rename(stagePath, finalPath).catch(async () => {
        await rm(stagePath, { force: true }).catch(() => undefined)
      })
      if (existsSync(finalPath)) return finalPath
    } catch {
      // Caching is an optimization; a failure here must not fail the patch.
    }
    return aRenderedPath
  }

  /**
   * Keep the most recent CHUNK_RENDER_MAX chunks, oldest first out (Map insertion order).
   *
   * The first version of this dropped everything whenever the content hash changed, on the theory
   * that a new revision supersedes the old chunks. MEASURED wrong on the owner's trace: the hash
   * includes the solo set, so a mix patch followed by a lane patch followed by another mix patch
   * wiped the cache twice and re-synthesized the same 412 s stretch three times — zero reuse. A plain
   * bounded LRU cannot be defeated by interleaving; stale chunks just age out.
   */
  private async evictChunkRenders(): Promise<void> {
    while (this.chunkRenders.size > CHUNK_RENDER_MAX) {
      const oldest = this.chunkRenders.keys().next().value
      if (oldest === undefined) break
      const entry = this.chunkRenders.get(oldest)
      this.chunkRenders.delete(oldest)
      const dir = await entry
        ?.result.then((value) => dirname(value.path))
        .catch(() => undefined)
      // Only a chunk that stayed in its temp dir (no cache to publish to) still owns one.
      if (dir !== undefined && this.chunkDirs.has(dir)) await this.dropChunkDir(dir)
    }
  }

  /**
   * Delete one chunk's temp directory. Unconditional on purpose: a dispose that ran mid-render has
   * already taken the directory off `chunkDirs` and failed to remove it (the renderer held the file
   * open) — the render's own exit is then the last chance to.
   */
  private async dropChunkDir(aDir: string): Promise<void> {
    this.chunkDirs.delete(aDir)
    await rm(aDir, { recursive: true, force: true }).catch(() => undefined)
  }

  /** Delete every cached chunk and its temp WAV. */
  private async dropChunkRenders(): Promise<void> {
    this.chunkRenders.clear()
    const dirs = [...this.chunkDirs]
    this.chunkDirs.clear()
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
  }

  /**
   * IR8.7: the player and the exporter still need a COMPLETE WAV, and the next cold open wants the
   * render cache warm — but neither is on a Save's critical path, so the full render runs unawaited.
   *
   * At most one per graph at a time, and always for the file as it is when it starts. Without that,
   * a handful of quick edits each kicked off their own 16-thread full render; all but the last were
   * about to be thrown away, and together they saturated the machine — slowing down exactly the
   * ranged render this whole path exists to make fast. A newer edit arriving mid-render just sets a
   * flag, and one more render runs afterwards, reading the file as it is by then.
   */
  /**
   * IR8.8: resolve once the session has been idle for aQuietMs — no message handled in that span.
   * Every open/tile bumps `lastActivity`, so a burst of Saves keeps pushing this back and the heavy
   * background render only starts when the user has stopped editing.
   */
  private async waitQuiet(aQuietMs: number, aFilePath?: string): Promise<void> {
    // ET4.4 (ET-D24): с файлом — тишина ЕГО файла (работа над другой вкладкой фон этого файла не держит);
    // без файла — тишина всей сессии, как было.
    const fileKey = aFilePath === undefined ? null : projectIdentityKey(aFilePath)
    for (;;) {
      const last = fileKey === null ? this.lastActivity : (this.fileActivity.get(fileKey) ?? 0)
      const idleFor = Date.now() - last
      if (idleFor >= aQuietMs || this.disposed) return
      await new Promise((resolve) => setTimeout(resolve, aQuietMs - idleFor))
    }
  }

  /** SRR-D5: анализы файла, с которых ушла смена параметров, а потом и последний державший их график. */
  private async closeLeftAnalyses(aFileKey: string): Promise<void> {
    const left = [...this.analyses.values()].filter(
      (aEntry) =>
        aEntry.leftByReconfigure === true && aEntry.openCount === 0 && projectIdentityKey(aEntry.filePath) === aFileKey,
    )
    for (const entry of left) await this.closeAnalysis(entry.analysisId)
    if (left.length > 0) this.diag(`analyses left by reconfigure closed: ${left.length} analyses=${this.analyses.size}`)
  }

  /**
   * background-tab-render BTR-D5/D6 (F-0161): предел памяти анализов держится и после правки. Заплатка увеличивает
   * память живого анализа, а `evictLru` звали только регистрация открытия и `reconfigure`: предел 3 ГБ превышался
   * (измерено 3,6 ГБ) до следующего открытия файла.
   *
   * Проверка — когда файл затих, а не сразу: «Сохранить» закрывает и заново открывает все графики файла, и пока
   * залатан левый канал, правый ещё закрыт (`openCount` 0) — бюджет забрал бы его, и вместо заплатки шёл бы полный
   * рендер. Очередь сессии держит тот же порядок: файл, занятый к её шагу, ждут дальше. Одна на файл: заплатка,
   * пришедшая, пока проверка ждёт, отодвигает её своей активностью, второй не заводит.
   */
  private scheduleBudgetCheck(aFilePath: string): void {
    const fileKey = projectIdentityKey(aFilePath)
    if (this.budgetChecks.has(fileKey)) return
    this.budgetChecks.add(fileKey)
    const run = async (): Promise<void> => {
      for (;;) {
        await this.waitQuiet(BACKGROUND_RENDER_QUIET_MS, aFilePath)
        const settled = await this.enqueue(async () => {
          if (this.disposed) return true
          if (Date.now() - (this.fileActivity.get(fileKey) ?? 0) < BACKGROUND_RENDER_QUIET_MS) return false
          this.budgetChecks.delete(fileKey)
          await this.closeLeftAnalyses(fileKey)
          await this.evictLru(null)
          return true
        })
        if (settled) return
      }
    }
    // Заплатка уже отвечена: сбой проверки остаётся в следе, предел догонит следующая проверка или открытие.
    void run().catch((aError: unknown) => {
      this.diag(`budget check after patch FAILED: ${aError instanceof Error ? aError.message : String(aError)}`)
    })
  }

  /**
   * F-0029 (TW2.1, TW-D1..TW-D4): дописать на диск тайлы, которые заплатка оставила жить в памяти.
   *
   * Почему их там не хватает. Заплатка сохраняет тайлы вне изменённых окон — в этом весь смысл
   * быстрого пути, и на экране спектр после правки полный. Но воркер на `patch-analysis` сбрасывает
   * свой тайловый кэш и переходит на НОВЫЙ `tileContentHash`, а `onGetTile` отвечает из кэша сессии
   * раньше, чем воркер будет спрошен, — значит под новым содержимым эти окна на диск не попадают
   * никогда. В памяти спектр полный, на диске дырявый, и дыры вскрываются при следующем открытии
   * файла: владелец видит пересчёт «целиком» (измерено пробником probe-spectrum-restart-cache).
   *
   * Почему честным пересчётом, а не переклейкой готовых блобов со старого хеша на новый: чтобы
   * решить, какие окна не задеты, пришлось бы разбирать геометрию из строки ключа и сопоставлять её
   * с диапазоном сэмплов заплатки, а ошибка в этом сопоставлении покажет пиксели звука, которого
   * больше нет. Медленно — плохо, неверно — хуже (TW-D1).
   *
   * Идёт фоном после затишья и схлопывает повторные просьбы — как фоновый рендер: правок подряд
   * бывает много, и все, кроме последней, мусор.
   */
  private scheduleTileDiskWarm(aAnalysisId: string, aSoloLabel: string): void {
    if (this.tileWarms.has(aAnalysisId)) {
      this.tileWarms.set(aAnalysisId, true) // уже идёт -> попросить ещё круг после него
      return
    }
    this.tileWarms.set(aAnalysisId, false)
    const run = async (): Promise<void> => {
      for (;;) {
        if (this.disposed) return
        await this.waitQuiet(TILE_WARM_QUIET_MS, this.analyses.get(aAnalysisId)?.filePath)
        if (this.disposed) return
        const live = this.analyses.get(aAnalysisId)
        if (live === undefined) break // анализ вытеснен или закрыт — достраивать нечего
        const started = Date.now()
        let warmed = 0
        let bitDiffs = 0
        const bitDiffKeys: string[] = []
        let failed = ""
        for (const tileKey of [...live.tiles.keys()]) {
          if (this.disposed) return
          const still = this.analyses.get(aAnalysisId)
          if (still === undefined || still !== live) break // пришла новая ревизия — этот круг устарел
          const kept = live.tiles.get(tileKey)
          const request = parseTileCacheKey(tileKey)
          if (kept === undefined || request === null) continue
          try {
            const response = this.requireOk(
              await this.manager.send({ cmd: "get-tile", analysisId: aAnalysisId, ...request }, GET_TILE_TIMEOUT_MS),
              "get-tile (warm)",
            )
            const tile = toTile(aAnalysisId, response)
            // TW-D4: сверка тайла, пережившего заплатку, с честным пересчётом.
            //
            // НЕСОВПАДЕНИЕ ЗДЕСЬ — НОРМА, и это измерено (2026-08-18), а не предположено. Правка
            // частоты сдвигает фазу, а фаза у бинаурального голоса — аккумулятор, поэтому сэмплы
            // после правки отличаются до конца файла (99.8% кадров). Но модуль спектра от
            // постоянного сдвига фазы не меняется — ровно на этом и стоит быстрый путь
            // (gnaural-changed-range.ts): энергия по участкам совпала до 0.01%, а на экране
            // расхождение цвета оказалось не больше 3 уровней из 255 при нуле заметных глазу
            // столбцов (probe-spectrum-stale-pixels.ts).
            //
            // Поэтому здесь считается РАЗЛИЧИЕ В РАЗРЯДАХ, а не ошибка: плавающая точка после
            // пересчёта не обязана совпасть бит в бит. Тревожно другое — если различие вдруг станет
            // ВИДНЫМ; это стережёт T-45, меряя пиксели, а не биты.
            if (kept.binsB64 !== undefined && tile.binsB64 !== undefined && kept.binsB64 !== tile.binsB64) {
              bitDiffs += 1
              bitDiffKeys.push(tileKey)
            }
            live.tiles.set(tileKey, tile)
            warmed += 1
          } catch (error) {
            // Достройка — работа впрок; её неудача не имеет права ничего сломать наверху.
            failed = error instanceof Error ? error.message : String(error)
            break
          }
        }
        this.diag(
          `tile warm solo=${aSoloLabel} tiles=${warmed}/${live.tiles.size} ` +
          `bitdiff=${bitDiffs}${bitDiffKeys.length === 0 ? "" : ` [${bitDiffKeys.join(" ")}]`} ` +
          `ms=${Date.now() - started}${failed === "" ? "" : ` FAILED: ${failed}`}`,
        )
        if (this.tileWarms.get(aAnalysisId) !== true) break
        this.tileWarms.set(aAnalysisId, false) // просьбу приняли, идём ещё круг
      }
      this.tileWarms.delete(aAnalysisId)
    }
    void run()
  }

  private scheduleBackgroundRender(
    aRevKey: string,
    aSource: SpectrogramResolvedSource,
    aSolo: readonly number[],
  ): void {
    if (this.backgroundRenders.has(aRevKey)) {
      this.backgroundRenders.set(aRevKey, true) // already running -> ask for one more round after it
      return
    }
    // SA3.1: прошлая волна подготовки закончилась целиком — новая правка начинает новую, и счёт
    // «N из M» стартует заново. Пока хоть один набор не ГОТОВ, волна общая: поздний участник
    // просто увеличивает M.
    this.beginSoundPrep(aRevKey, aSolo.join(",") || "mix", aSource.filePath)
    this.backgroundRenders.set(aRevKey, false)
    const run = async (): Promise<void> => {
      for (;;) {
        if (this.disposed) return
        // IR8.8: let the edit settle first. MEASURED on the owner's trace: three of these, 16 threads
        // each, were running while the ranged renders they are supposed to be subordinate to were
        // still going — one `acquire` waited 5.6 s behind them. Nothing needs this WAV until the user
        // plays or exports, and both of those render on demand anyway, so waiting costs nothing and
        // keeps the machine for the work the user is watching.
        await this.waitQuiet(BACKGROUND_RENDER_QUIET_MS, aSource.filePath)
        if (this.disposed) return
        const started = Date.now()
        try {
          const handle = await this.audioSource.acquire(aSource.filePath, aSource.fileKind, aSolo)
          await handle.release()
          // TW5.1: состояние сказано прямо, а не выводится из времени. ГОТОВ — звук для того
          // состояния файла, что было на момент рендера, лежит в кэше и переживёт выход из
          // программы. УСТАРЕЛ — пока рендерили, пришла новая правка, и этот WAV уже не про
          // текущий файл: будет ещё круг. Владельцу нужно видеть ГОТОВ по каждому набору соло —
          // только тогда следующее открытие не станет синтезировать звук заново.
          const superseded = this.backgroundRenders.get(aRevKey) === true
          this.diag(
            `background render solo=${aSolo.join(",") || "mix"} ms=${Date.now() - started} ` +
            `состояние=${superseded ? "УСТАРЕЛ (правка пришла во время рендера) — будет ещё круг" : "ГОТОВ (звук текущего состояния в кэше)"}`,
          )
        } catch (error) {
          // The graph is already up to date; a failed background render must stay silent to the UI.
          this.diag(
            `background render solo=${aSolo.join(",") || "mix"} FAILED: ` +
            `${error instanceof Error ? error.message : String(error)}`,
          )
        }
        if (this.backgroundRenders.get(aRevKey) !== true) break
        this.backgroundRenders.set(aRevKey, false) // consume the request and go round once more
      }
      this.backgroundRenders.delete(aRevKey)
      // SA3.1: круг(и) этого набора кончились — ГОТОВ или отказ; в обоих случаях готовить больше
      // нечего, и индикатор не имеет права висеть (отказ и так виден в следе, IR8.7).
      const entry = this.soundPrep.get(aRevKey)
      if (entry !== undefined && !entry.done) {
        entry.done = true
        this.publishSoundPrep()
      }
    }
    void run()
  }

  /**
   * IR8.3: kick off the synthesis this open is going to need, before it reaches the queue.
   *
   * Pure speculation — it registers promises in the chunk cache and returns. The queued
   * `tryPatchInPlace` asks for the same chunks by the same keys and gets these, already running. If
   * the guess turns out wrong (the revision moved on, the edit is not local, the schedule refuses
   * ranged rendering), the worst case is a wasted render, and the entry is evicted by the LRU.
   */
  private async prewarmChunks(aMessage: SpectrogramOpenRequest, aSignal?: AbortSignal): Promise<void> {
    if (this.disposed) return
    const source = await this.resolveSource(aMessage)
    if (source.fileKind !== "gnaural") return
    const params = pickParams(aMessage)
    const solo = this.normalizeSolo(aMessage.soloVoiceIds)
    const superseded = this.prewarmRevision(source, params, solo)
    if (superseded === undefined) return

    const currentXml = await this.audioSource.peekRenderInput(source.filePath, solo)
    if (currentXml === superseded.renderInputXml) return
    const changed = computeChangedRange(superseded.renderInputXml, currentXml)
    if (changed.kind !== "range") return
    // NP2.6 (NP-D20): ключ кусков — тот же адрес содержимого, что и у заплатки, которая их потом
    // спросит (см. sourceRevision). Разойдись он на одну длительность — прогрев готовил бы куски,
    // которых заплатка не найдёт, и синтез шёл бы дважды.
    const contentHash = this.audioSource.gnauralContentHashFor(currentXml, solo)
    for (const [index, interval] of changed.audioIntervals.entries()) {
      // ZAC-D8: прогрев ждёт кусок сигналом своего открытия — отменённое открытие свой кусок не держит.
      void this.renderChunkOnce(source.filePath, solo, contentHash, interval, index, aSignal).catch(
        () => undefined,
      )
    }
  }

  /**
   * F-0184: the live revision a prewarm compares the edited file against. An edit that also moves the
   * analysis range makes the client send `reconfigure` and, without waiting for the reply, `open` with
   * the new params; the prewarm runs before the queued reconfigure, so the record still sits under the
   * OLD params. A chunk depends on the sound and the solo set only — any live analysis of both will do.
   */
  private prewarmRevision(
    aSource: SpectrogramResolvedSource,
    aParams: SpectrogramAnalysisParams,
    aSolo: readonly number[],
  ): SupersededRevision | undefined {
    const own = this.revisions.get(this.revisionKey(aSource.filePath, aSource.fileKind, aParams, aSolo))
    if (own !== undefined && this.analyses.has(own.analysisId)) return own
    const solo = aSolo.join(",")
    let latest: SupersededRevision | undefined
    for (const revision of this.revisions.values()) {
      const analysis = this.analyses.get(revision.analysisId)
      if (analysis === undefined || analysis.filePath !== aSource.filePath || analysis.fileKind !== aSource.fileKind) continue
      if (analysis.soloVoiceIds.join(",") !== solo) continue
      if (latest === undefined || revision.lastUse > latest.lastUse) latest = revision
    }
    return latest
  }

  /**
   * IR8.9: the warm analysis for this exact source revision, found WITHOUT acquiring anything.
   *
   * Returns undefined whenever the answer is not certain — including when the file cannot be
   * stat'ed, which is the case in tests that inject a fake path. The caller then takes the original
   * acquire-first path, so this can only ever save work, never change an answer.
   */
  private async findWarmByRevision(
    aSource: SpectrogramResolvedSource,
    aParams: SpectrogramAnalysisParams,
    aSolo: readonly number[],
  ): Promise<CachedAnalysis | undefined> {
    try {
      const revision = await this.sourceRevision(aSource, aSolo)
      return this.findByKey(this.cacheKey(aSource.filePath, aSource.fileKind, aParams, aSolo, revision))
    } catch {
      return undefined
    }
  }

  /**
   * file-switch-render SWR1.2 (SWR-D3, F-0106): an open in three parts.
   *
   * MEASURED on the owner's trace (Gnauralcity, 2026-10-22): a dozen files opened within seconds, and
   * the graphs of the one on screen came four minutes later — the queue rendered every abandoned file
   * first, because the whole open, render included, was one queued step.
   *
   * 1. queued, in arrival order: resolve the source, then everything that decides by session state —
   *    the in-place patch (IR8.2) and the warm analysis (IR8.9);
   * 2. outside the queue: `acquire`, i.e. the render (or the wait for the one shared render pass);
   * 3. queued again: the worker's open-analysis, registering the analysis and the revision, the reply.
   *
   * Opens of ONE revision key run whole and in order: the next starts part 1 only after the previous
   * finished part 3. The incremental machinery (revisions, localizedEditWindows — IR4.1/IR8.2) compares
   * a Save against the previous revision; two opens of one graph interleaved would compare against the
   * wrong one and leave stale tiles up — a wrong picture no error reports. Opens of different keys do
   * not wait for each other.
   */
  private async onOpen(aMessage: SpectrogramOpenRequest, aCancel?: AbortController): Promise<SpectrogramServerMessage> {
    // F-0107 (SWR-D14): the analysis this open registers is as old as the open. Since the render runs
    // outside the queue, an abandoned file's render can end AFTER the shown file is drawn; aged by its
    // registration, it pushed the shown file's graphs out past the count cap.
    const arrivalUse = ++this.useSeq
    // Released in `finally` on every path, or the key would block every later open of its graph.
    let leaveChain = (): void => undefined
    // SRD-D4: отзыв спроса этого открытия; снимается в `finally` (своё — не чужое с тем же requestId).
    // ZAC-D8: заведён в handle() — тот же, что слышит прогрев; без него (прямой вызов) — свой.
    const cancel = aCancel ?? new AbortController()
    this.openCancels.set(aMessage.requestId, cancel)
    try {
      const entered = await this.enqueue(async () => {
        this.enterQueuedStep()
        const target = await this.openTarget(aMessage)
        // ET1.2: the release count of this file as the open found it — in arrival order, since a
        // release is queued like this step. Checked again before anything is registered.
        const epoch = this.releaseEpochOf(target.source.filePath)
        // ET4.4 (ET-D24): открытие — это показ файла и работа над ним (часы простоя файла).
        this.noteFileActivity(target.source.filePath)
        this.markFileShown(target.source.filePath)
        // Joined synchronously after the last await: the chain order IS the queue order.
        const previous = this.openTails.get(target.revKey)
        let finish = (): void => undefined
        const tail = new Promise<void>((aResolve) => {
          finish = aResolve
        })
        this.openTails.set(target.revKey, tail)
        leaveChain = () => {
          finish()
          if (this.openTails.get(target.revKey) === tail) this.openTails.delete(target.revKey)
        }
        // The usual case — nothing of this graph in flight — decides in the same queued step, so the
        // order against the messages around it stays exactly what it was.
        if (previous === undefined) return { target, epoch, decision: await this.openDecide(aMessage, target, arrivalUse, cancel.signal) }
        return { target, epoch, previous }
      })
      const { target, epoch } = entered
      let decision: OpenDecision
      if (entered.previous === undefined) {
        decision = entered.decision!
      } else {
        await entered.previous
        decision = await this.enqueue(async () => {
          this.enterQueuedStep()
          // ET1.2: waited behind an earlier open of its graph while the file was released — the open
          // was asked before the release, and nobody wants its answer now.
          this.assertNotReleased(target, epoch)
          // SRD-D4: отменено, пока ждало в цепочке своего графика, — ни решения, ни рендера.
          this.assertNotCancelled(cancel.signal)
          return await this.openDecide(aMessage, target, arrivalUse, cancel.signal)
        })
      }
      if (decision.reply !== undefined) return decision.reply

      // GT7.4-R2: acquire the source FIRST (render is mtime-keyed + refcounted; cheap when the file is
      // unchanged) so the warm-cache key can include the mtime. A file edited+saved in place (same path
      // + params) then MISSES the warm cache and re-renders instead of returning the stale analysis.
      // SWR1.2: outside the queue — another file's open, a tile, a close do not wait for this render.
      const acquireStart = Date.now()
      //
      // ET4.3 (ET-D8): это открытие файла, который вкладка показывает — его спрос на рендер «живой» (обычный
      // приоритет), если файл не освободили после того, как открытие пришло: иначе устаревшее открытие
      // оживило бы спрос закрытой вкладки (регистрацию оно всё равно не пройдёт — assertNotReleased ниже).
      //
      // SRD-D4 (F-0130): `signal` — отзыв спроса этого открытия (`spectrogram:cancel-open`): рендер, который больше
      // никто не ждёт, становится брошенным (idle, потолок SWR-D5), а это открытие отвечает «отменено клиентом».
      this.assertNotCancelled(cancel.signal)
      let wavHandle: SpectrogramWavHandle
      try {
        wavHandle = await this.audioSource.acquire(target.source.filePath, target.source.fileKind, target.solo, {
          activate: this.releaseEpochOf(target.source.filePath) === epoch,
          signal: cancel.signal,
        })
      } catch (error) {
        if (error instanceof RenderWithdrawnError) throw new Error(SPECTROGRAM_OPEN_CANCELLED)
        throw error
      }
      const acquireMs = Date.now() - acquireStart
      return await this.enqueue(async () => {
        try {
          this.enterQueuedStep()
          // ET1.2 (ET-D24): the file was released while its render ran outside the queue. Registering
          // now would bring back exactly what the release closed — the third path of F-0107, a late
          // open, aimed at a file nobody shows.
          this.assertNotReleased(target, epoch)
          // SRD-D4: отменено после рендера, но до регистрации — анализ не заводим (его закрыл бы клиент сразу же).
          this.assertNotCancelled(cancel.signal)
        } catch (error) {
          // The socket went away (or the file was released, or the open was cancelled) while the render ran:
          // nobody will release this handle but us.
          await wavHandle.release().catch(() => undefined)
          throw error
        }
        return await this.openRegister(aMessage, target, wavHandle, acquireMs, arrivalUse)
      })
    } finally {
      leaveChain()
      if (this.openCancels.get(aMessage.requestId) === cancel) this.openCancels.delete(aMessage.requestId)
    }
  }

  /**
   * solo-render-demand SRD-D4 (F-0130): `spectrogram:cancel-open` — клиенту больше не нужно открытие `aRequestId`
   * (перебито новым набором соло, график размонтирован). Мимо очереди и без ответа: отзыв спроса открытия в
   * полёте; само открытие ответит `spectrogram:error` «отменено клиентом» (SPECTROGRAM_OPEN_CANCELLED). Ответ уже ушёл (анализ
   * зарегистрирован) или id неизвестен — ничего: анализ закроет клиент (AMS-D3).
   */
  cancelOpen(aRequestId: string): void {
    const cancel = this.openCancels.get(aRequestId)
    if (cancel === undefined || cancel.signal.aborted) return
    this.diag(`open cancelled requestId=${aRequestId} (client: superseded or unmounted)`)
    cancel.abort()
  }

  /** SRD-D4: отменённое клиентом открытие дальше не идёт. */
  private assertNotCancelled(aSignal: AbortSignal): void {
    if (aSignal.aborted) throw new Error(SPECTROGRAM_OPEN_CANCELLED)
  }

  /** ET1.2: how many times this file has been released on this session (0 — never). */
  /** ET4.4: файл получил сообщение — его часы простоя сброшены. */
  private noteFileActivity(aFilePath: string | undefined): void {
    if (aFilePath === undefined || aFilePath === "") return
    this.fileActivity.set(projectIdentityKey(aFilePath), Date.now())
  }

  /**
   * ET4.4 (ET-D4, ET-D24): открытие файла — его показывает вкладка этого сокета. Прочие показанные до сих пор
   * файлы уходят в фон: их анализы теперь первые кандидаты в жертвы бюджета, а их рендер — фоновый спрос
   * (idle, ET4.3; запись спроса меняется только у файлов, которые были показаны: закрытый файл не воскресает).
   */
  private markFileShown(aFilePath: string): void {
    const key = projectIdentityKey(aFilePath)
    for (const [otherKey, otherPath] of [...this.shownFiles]) {
      if (otherKey === key) continue
      this.shownFiles.delete(otherKey)
      this.audioSource.setFileDemand?.(otherPath, "background")
      this.diag(`file background (shown: ${aFilePath.split(/[\\/]/).pop()}) file=${otherPath.split(/[\\/]/).pop()}`)
    }
    this.shownFiles.set(key, aFilePath)
    // ET5.1 (найдено замком scenario-et-f0106-tabs): показ — это и живой спрос на рендер файла, СРАЗУ, в
    // порядке очереди. Открытие возврата на вкладку ждёт в цепочке своего ключа ревизии (SWR1.2), пока не
    // кончится рендер, начатый прежним открытием, — и спрос, поставленный только в `acquire`, приходил после
    // конца рендера: рендер активной вкладки так и шёл в idle (ET-D8: «активация возвращает обычный»).
    this.audioSource.setFileDemand?.(aFilePath, "active")
  }

  private releaseEpochOf(aFilePath: string): number {
    return this.releaseEpochs.get(projectIdentityKey(aFilePath)) ?? 0
  }

  /** ET1.2: refuse an open whose file was released after the open arrived. */
  private assertNotReleased(aTarget: OpenTarget, aEpoch: number): void {
    if (this.releaseEpochOf(aTarget.source.filePath) === aEpoch) return
    this.diag(
      `open dropped: file released file=${aTarget.source.filePath.split(/[\\/]/).pop()} ` +
        `solo=${aTarget.solo.join(",") || "mix"}`,
    )
    throw new Error(SPECTROGRAM_OPEN_RELEASED)
  }

  /** SWR1.2 part 1: what the open is for — the resolved source and the graph's revision key. */
  private async openTarget(aMessage: SpectrogramOpenRequest): Promise<OpenTarget> {
    const source = await this.resolveSource(aMessage)
    const params = pickParams(aMessage)
    // GT4.3: a solo voice set (gnaural only) selects a muted-others render; it's part of the cache
    // key so a solo analysis is distinct from the full mix and from other solo sets.
    const solo = this.normalizeSolo(aMessage.soloVoiceIds)
    return { source, params, solo, revKey: this.revisionKey(source.filePath, source.fileKind, params, solo) }
  }

  /** SWR1.2 part 1: the answers that need no render — a patch in place or a warm analysis. */
  private async openDecide(
    aMessage: SpectrogramOpenRequest,
    aTarget: OpenTarget,
    aArrivalUse: number,
    aSignal?: AbortSignal, // ZAC-D8: до кусков заплатки
  ): Promise<OpenDecision> {
    const { source, params, solo } = aTarget

    // IR8.2: before paying for a render, ask whether this open is a Save of a file whose analysis is
    // STILL OPEN and whose edit is local. If so the graph can be brought up to date by synthesizing
    // only the edited stretch and splicing it into the live analysis — seconds instead of a full
    // re-render — and the full WAV is produced in the background for the player and the exporter.
    const patched = await this.tryPatchInPlace(source, params, solo, aMessage.requestId, aArrivalUse, aSignal)
    if (patched !== null) return { reply: patched }

    // IR8.9: a warm analysis needs no render at all — but the acquire below would still wait for one
    // if a background full render happens to be in flight for the same key. MEASURED on the owner's
    // trace: a warm open sat for 8.7 s behind exactly that. The only thing acquire was needed for
    // here is the mtime in the key, and a plain stat answers that for free.
    const warm = await this.findWarmByRevision(source, params, solo)
    if (warm !== undefined) {
      // SWR-D14: no younger than the open. A second open of an abandoned graph waits in its key's chain
      // and lands here only after the render; refreshed to "now", the abandoned analysis outlived the
      // shown file's (measured: scenario-analysis-eviction, 2026-10-27).
      warm.lastUse = Math.max(warm.lastUse, aArrivalUse)
      holdAnalysis(warm) // AMS-D3: one more graph holds this analysis
      this.diag(`open solo=${solo.join(",") || "mix"} analysis=warm total=0 (no acquire)`)
      return {
        reply: {
          type: "spectrogram:opened",
          requestId: aMessage.requestId,
          analysis: warm.info,
          ...(warm.patchedWindows === undefined ? {} : { patchedWindows: warm.patchedWindows }),
        },
      }
    }
    return {}
  }

  /** SWR1.2 part 3: the WAV is there — open it in the worker, register analysis and revision, reply. */
  private async openRegister(
    aMessage: SpectrogramOpenRequest,
    aTarget: OpenTarget,
    wavHandle: SpectrogramWavHandle,
    acquireMs: number,
    aArrivalUse: number,
  ): Promise<SpectrogramServerMessage> {
    const { source, params, solo, revKey } = aTarget
    // NP2.6 (NP-D20): у расписания берётся АДРЕС САМОГО ХЭНДЛА — та же строка, под которой лежат его
    // WAV и тайлы (NP2.5 уже учёл в ней длительность из Настроек). Пересчёт по renderInputXml давал
    // бы то же значение только пока обе формулы совпадают, а разойтись им ничто не мешало: значения
    // длительности сессия не знает.
    // Ветка `mtime:` остаётся ДОСЛОВНО: у wav/flac contentHash хэндла — это sha1(kind|path|mtime),
    // другая строка, и sourceRevision (единственный, кто ищет по этому ключу без acquire) отвечает
    // для них именно `mtime:<мс>`.
    const key = this.cacheKey(
      source.filePath,
      source.fileKind,
      params,
      solo,
      wavHandle.renderInputXml === undefined ? `mtime:${wavHandle.mtimeMs}` : wavHandle.contentHash,
    )

    // SF7.3: reuse a warm analysis for the same file+params(+mtime) -> skip the worker re-open. Release
    // the extra acquisition we just took; the warm analysis already holds its own source ref.
    const solote = solo.length === 0 ? "mix" : solo.join(",")
    const cached = this.findByKey(key)
    if (cached !== undefined) {
      // SWR-D14: no younger than the open — an abandoned one must not refresh a warm entry.
      cached.lastUse = Math.max(cached.lastUse, aArrivalUse)
      holdAnalysis(cached) // AMS-D3: one more graph holds this analysis
      this.diag(`open solo=${solote} acquireMs=${acquireMs} analysis=warm total=${acquireMs}`)
      await wavHandle.release().catch(() => undefined)
      return {
        type: "spectrogram:opened",
        requestId: aMessage.requestId,
        analysis: cached.info,
        // IR5.1: replay the windows the FIRST opener of this analysis was told about. A client only
        // acts on them when the id matches the one it just closed, so a view that never held these
        // tiles ignores them; a sibling view that did keeps everything outside the edit.
        ...(cached.patchedWindows === undefined ? {} : { patchedWindows: cached.patchedWindows }),
      }
    }

    // incremental-resynth IR4.1: is this the SAME source re-rendered after a localized edit? If so,
    // re-open under the PREVIOUS analysisId and tell the client which windows moved, so it can keep
    // every cached tile outside them instead of starting from an empty cache. Everything else about
    // the open is unchanged — this decides an id and a hint, not how the analysis is built.
    const superseded = this.revisions.get(revKey)
    const patchedWindows = this.localizedEditWindows(superseded, wavHandle)

    // Concurrent analyses allowed (e.g. stereo L/R). Each open holds its own source
    // handle so per-analysis close/release is independent.
    const analysisId = patchedWindows === null ? randomUUID() : superseded!.analysisId
    // AMS-D3: the id is reused — so are the graphs that hold it (their close will come to this id).
    const carriedOpenCount = patchedWindows === null ? 0 : (this.analyses.get(analysisId)?.openCount ?? 0)
    if (patchedWindows !== null) {
      // Free the worker's old analysis (and its render) before reusing the id for the new one.
      await this.closeAnalysis(analysisId)
    }
    const openStart = Date.now()
    try {
      const response = this.requireOk(
        await this.manager.send({
          cmd: "open-analysis",
          analysisId,
          input: wavHandle.wavPath,
          tileCacheDir: this.tileCacheDir,
          tileContentHash: wavHandle.contentHash,
          ...toWorkerParams(params),
          ...this.mapInputOf(wavHandle),
        }, OPEN_ANALYSIS_TIMEOUT_MS),
        "open-analysis",
      )
      const analysisMs = Date.now() - openStart
      // IR7.2: acquire = render the WAV (Gnaural.exe, or a cache hit); analysis = decode + set up
      // the lazy STFT. Splitting them is the whole point — the client only ever sees the sum, and
      // the two call for completely different fixes.
      // acquireMs near zero = the render cache answered; seconds = Gnaural.exe actually ran.
      this.diag(
        `open solo=${solote} acquireMs=${acquireMs} analysisMs=${analysisMs} ` +
        `localized=${patchedWindows === null ? 0 : 1} total=${acquireMs + analysisMs}` +
        // WMM2.1: the worker's memory after this open — private (decoded) and mapped (file-backed).
        ` mapped=${response.mapped === true ? 1 : 0} decodedMB=${toMb(response.decodedBytes)} mappedMB=${toMb(response.mappedBytes)}`,
      )
      const info = toAnalysisInfo(analysisId, response)
      // The id is only worth reusing if the geometry survived: a client keeps tiles addressed by
      // frame index, so a different frameCount/duration would make them point at the wrong time.
      const geometryHeld =
        patchedWindows !== null &&
        superseded !== undefined &&
        info.frameCount === superseded.info.frameCount &&
        info.durationSec === superseded.info.durationSec &&
        info.binCount === superseded.info.binCount
      const reported = geometryHeld ? patchedWindows! : undefined
      this.analyses.set(analysisId, {
        analysisId,
        key,
        filePath: source.filePath,
        fileKind: source.fileKind,
        wavHandle,
        params,
        soloVoiceIds: solo,
        info,
        sampleBytes: this.openSampleBytes(info, response),
        samplesKey: stringOf(response.samplesKey) || analysisId,
        contentHash: wavHandle.contentHash,
        // SWR-D14: as old as the open that asked for it, not as the moment its render ended.
        lastUse: aArrivalUse,
        openCount: carriedOpenCount + 1, // AMS-D3: this open's graph
        tiles: new Map(),
        assemblyChunks: [],
        ...(reported === undefined ? {} : { patchedWindows: reported }),
      })
      // IR5.1: record THIS revision for the next Save before evicting anything — the index is what
      // the next open compares against, and it must not depend on the analysis surviving the LRU.
      if (wavHandle.renderInputXml !== undefined) {
        this.rememberRevision(revKey, {
          analysisId,
          renderInputXml: wavHandle.renderInputXml,
          info,
          lastUse: this.useSeq,
        })
      }
      await this.evictLru(analysisId)
      return {
        type: "spectrogram:opened",
        requestId: aMessage.requestId,
        analysis: info,
        ...(reported === undefined ? {} : { patchedWindows: reported }),
      }
    } catch (error) {
      await wavHandle.release().catch(() => undefined)
      throw error
    }
  }

  /**
   * The windows a client must drop, or null when it must drop everything. Null covers every case
   * this cannot prove local: a non-gnaural source, a first open, an edit that changed the schedule's
   * shape (IR-D11), or one whose effect is not confined to part of the timeline.
   *
   * The windows are all the changed audio (SST-D11): a frequency edit shifts the phase of every later
   * sample of its voice, and that shows in the tiles past the edit — see gnaural-changed-range.ts.
   */
  private localizedEditWindows(
    aSuperseded: SupersededRevision | undefined,
    aHandle: SpectrogramWavHandle,
  ): readonly SpectrogramChangedWindow[] | null {
    const currentXml = aHandle.renderInputXml
    if (aSuperseded === undefined || currentXml === undefined) {
      return null
    }
    const previousXml = aSuperseded.renderInputXml
    const changed = computeChangedRange(previousXml, currentXml)
    if (changed.kind === "none") return []
    if (changed.kind !== "range") return null
    return changedWindows(changed.audioIntervals)
  }

  /**
   * SRR-D5 (F-0177): сменивший параметры уходит с анализа. Держит его кто-то ещё (мини-карта делит анализ с первым
   * каналом «Общего спектра») — анализ живёт до закрытия соседом: удалённый под ним, он отвечал соседу «no active
   * analysis» до переоткрытия. `aLost` — воркер перезапущен и анализа не держит: беречь нечего. true — остался у соседа.
   */
  private async leaveAnalysis(aEntry: CachedAnalysis, aLost: boolean): Promise<boolean> {
    if (!aLost && aEntry.openCount > 1 && this.analyses.get(aEntry.analysisId) === aEntry) {
      aEntry.openCount -= 1
      return true
    }
    await this.closeAnalysis(aEntry.analysisId)
    return false
  }

  private async onReconfigure(aMessage: SpectrogramReconfigureRequest): Promise<SpectrogramServerMessage> {
    const existing = this.analyses.get(aMessage.analysisId)
    if (existing === undefined) {
      throw new Error("no open analysis to reconfigure")
    }
    // The worker sets analysis params at open -> reconfigure is a reopen on the same audio, producing
    // a new analysisId.
    //
    // F-0108 (SRE-D3): the reopen reads the samples the old analysis holds NOW. After a patch (IR8.2)
    // they are the edited audio, while wavHandle.wavPath is still the WAV of the full open — reopened
    // from that file, the graph showed the audio from before the edit. So the new analysis joins the
    // old one's copy by `samplesKey`, and it is opened BEFORE the old one is closed: closing first
    // would release the only reference to the patched copy.
    const params = { ...existing.params, ...pickParams(aMessage) }
    const solote = existing.soloVoiceIds.length === 0 ? "mix" : existing.soloVoiceIds.join(",")
    const started = Date.now()
    const analysisId = randomUUID()
    const workerParams = {
      cmd: "open-analysis",
      analysisId,
      tileCacheDir: this.tileCacheDir,
      ...toWorkerParams(params),
    }
    let wavHandle = existing.wavHandle
    let contentHash = existing.contentHash
    // Цепочка кусков описывает wavHandle; хэндл тот же — переносится, чтобы не разорваться.
    let assemblyChunks = [...existing.assemblyChunks]
    let source: "shared" | "reacquired" = "shared"
    let lost = false // the worker holds no copy (restarted) — nor the old analysis
    let response: WorkerResponse
    try {
      response = await this.manager.send({
        ...workerParams,
        input: existing.wavHandle.wavPath,
        // SRE-D2: the tile disk cache is addressed by what the samples ARE, not by the open's revision.
        tileContentHash: contentHash,
        samplesKey: existing.samplesKey,
      }, OPEN_ANALYSIS_TIMEOUT_MS)
    } catch (error) {
      await this.leaveAnalysis(existing, lost)
      throw error
    }
    const joined = response.ok === true && stringOf(response.samplesKey) === existing.samplesKey
    if (!joined) {
      const unknownCopy = response.ok !== true && String(response.error ?? "").includes("unknown samplesKey")
      lost = unknownCopy
      if (response.ok === true) {
        // A worker older than SRE1.1 ignores `samplesKey` and decodes `input` — the pre-edit file.
        await this.manager.send({ cmd: "close-analysis", analysisId }).catch(() => undefined)
      } else if (!unknownCopy) {
        await this.leaveAnalysis(existing, lost)
        throw new Error(`reconfigure (reopen) failed: ${response.error ?? "unknown worker error"}`)
      }
      // SRE-D4: the copy is gone (a restarted worker keeps none) — reopen from the source's CURRENT
      // state: the cache after a background render, the SA2.2 assembly, or a render.
      source = "reacquired"
      try {
        // SLW-D9: переоткрытие анализа ждёт пользователь (смена параметров) — живой зритель, пока сессия жива (её
        // закрытие снимает и спрос вкладки, `dropDemands`). Отзыва у переоткрытия нет — предикат вместо `signal`.
        wavHandle = await this.audioSource.acquire(existing.filePath, existing.fileKind, existing.soloVoiceIds, {
          viewer: () => !this.disposed,
        })
      } catch (error) {
        await this.leaveAnalysis(existing, lost)
        throw error
      }
      contentHash = wavHandle.contentHash
      assemblyChunks = [] // the chain described the old handle
      try {
        response = this.requireOk(
          await this.manager.send({
            ...workerParams,
            input: wavHandle.wavPath,
            tileContentHash: contentHash,
            ...this.mapInputOf(wavHandle),
          }, OPEN_ANALYSIS_TIMEOUT_MS),
          "reconfigure (reopen)",
        )
      } catch (error) {
        await wavHandle.release().catch(() => undefined)
        await this.leaveAnalysis(existing, lost)
        throw error
      }
    }

    // The old analysis goes now: out of the map BEFORE evictLru, so it is never counted as alive. Unless another
    // graph holds it (SRR-D5) — then it stays, and a shared handle is held by both analyses. A handle that passes to
    // the new analysis is split first, so closing the old one never lets the sound go.
    if (wavHandle === existing.wavHandle) [existing.wavHandle, wavHandle] = shareWavHandle(wavHandle)
    const kept = await this.leaveAnalysis(existing, lost)
    if (kept) existing.leftByReconfigure = true

    const info = toAnalysisInfo(analysisId, response)
    this.analyses.set(analysisId, {
      analysisId,
      // NP2.6: ревизия — та же, что у открытия, включая дословную ветку `mtime:` (см. openRegister);
      // SRE-D2: но для расписания — адрес того, что анализ держит сейчас, а не его первого открытия.
      key: this.cacheKey(
        existing.filePath,
        existing.fileKind,
        params,
        existing.soloVoiceIds,
        wavHandle.renderInputXml === undefined ? `mtime:${wavHandle.mtimeMs}` : contentHash,
      ),
      filePath: existing.filePath,
      fileKind: existing.fileKind,
      wavHandle,
      params,
      soloVoiceIds: existing.soloVoiceIds,
      info,
      // WMM2.1: a joined copy is the old analysis's — its private part (a mapping's stretches) carries over.
      sampleBytes: joined ? existing.sampleBytes : this.openSampleBytes(info, response),
      samplesKey: stringOf(response.samplesKey) || analysisId,
      contentHash,
      lastUse: ++this.useSeq,
      // AMS-D3: the reconfiguring graph moves its hold to the new id. Other graphs on the old id (a warm sibling)
      // keep the old analysis (SRR-D5) — their close names it, so they carry nothing over.
      openCount: 1,
      tiles: new Map(),
      assemblyChunks,
    })

    // SRE-D5: the revision record moves with the graph. Left under the old params' key, it pointed at
    // the closed analysis, and the next edit after the change took a full render instead of a patch.
    const oldRevKey = this.revisionKey(existing.filePath, existing.fileKind, existing.params, existing.soloVoiceIds)
    const record = this.revisions.get(oldRevKey)
    if (record !== undefined && record.analysisId === existing.analysisId) {
      // Shared: the record's text IS the content of the copy the new analysis joined. Reacquired: the
      // new handle's text — the content it was rendered or assembled for.
      const renderInputXml = source === "shared" ? record.renderInputXml : wavHandle.renderInputXml
      if (renderInputXml !== undefined) {
        this.rememberRevision(
          this.revisionKey(existing.filePath, existing.fileKind, params, existing.soloVoiceIds),
          { analysisId, renderInputXml, info, lastUse: this.useSeq },
        )
      }
    }
    this.diag(`reconfigure solo=${solote} source=${source} ms=${Date.now() - started}${kept ? " oldKept=1" : ""}`)

    await this.evictLru(analysisId)
    return {
      type: "spectrogram:reconfigured",
      requestId: aMessage.requestId,
      analysis: info,
    }
  }

  private tileCacheKey(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:get-tile" }>,
  ): string {
    const round = (aValue: number): number => Math.round(aValue * 1e6) / 1e6
    // SF17.4: windowOverride is part of the key so override/base tiles never collide.
    return `${aMessage.zoom ?? 0}|${round(aMessage.timeStartSec)}|${round(aMessage.timeEndSec)}|${aMessage.viewBinCount}|${aMessage.windowOverride ?? 0}`
  }

  private async onGetTile(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:get-tile" }>,
  ): Promise<SpectrogramServerMessage> {
    const analysisId = this.requireAnalysis(aMessage.analysisId)
    const entry = this.analyses.get(analysisId)
    const tileKey = this.tileCacheKey(aMessage)

    // SF11.2: serve an already-computed tile from the per-analysis cache (skips the
    // worker's on-demand STFT recompute) -> returning to a file / re-panning is instant.
    const cachedTile = entry?.tiles.get(tileKey)
    if (cachedTile !== undefined) {
      // Refresh LRU recency (Map keeps insertion order).
      entry!.tiles.delete(tileKey)
      entry!.tiles.set(tileKey, cachedTile)
      return { type: "spectrogram:tile", requestId: aMessage.requestId, tile: cachedTile }
    }

    const response = this.requireOk(
      await this.manager.send({
        cmd: "get-tile",
        analysisId,
        timeStartSec: aMessage.timeStartSec,
        timeEndSec: aMessage.timeEndSec,
        zoom: aMessage.zoom ?? 0,
        viewBinCount: aMessage.viewBinCount,
        // SF17.4: forward the optional per-tile window override to the worker.
        ...(aMessage.windowOverride !== undefined && aMessage.windowOverride > 0
          ? { windowOverride: aMessage.windowOverride }
          : {}),
      }, GET_TILE_TIMEOUT_MS),
      "get-tile",
    )
    const tile = toTile(analysisId, response)
    if (entry !== undefined) {
      entry.tiles.set(tileKey, tile)
      // Bound the cache: drop the oldest entries past the cap.
      while (entry.tiles.size > TILE_CACHE_MAX_PER_ANALYSIS) {
        const oldest = entry.tiles.keys().next().value
        if (oldest === undefined) break
        entry.tiles.delete(oldest)
      }
    }
    return { type: "spectrogram:tile", requestId: aMessage.requestId, tile }
  }

  // SF24.1: waveform peaks — forward to the worker's get-peaks, pass the base64 blob through.
  private async onGetPeaks(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:get-peaks" }>,
  ): Promise<SpectrogramServerMessage> {
    const analysisId = this.requireAnalysis(aMessage.analysisId)
    const response = this.requireOk(
      await this.manager.send({
        cmd: "get-peaks",
        analysisId,
        timeStartSec: aMessage.timeStartSec,
        timeEndSec: aMessage.timeEndSec,
        buckets: aMessage.buckets,
      }),
      "get-peaks",
    )
    return {
      type: "spectrogram:peaks",
      requestId: aMessage.requestId,
      buckets: numberOf(response.buckets),
      sampleRate: numberOf(response.sampleRate),
      durationSec: numberOf(response.durationSec),
      peaksB64: typeof response.peaksB64 === "string" ? response.peaksB64 : "",
    }
  }

  private async onPointQuery(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:point-query" }>,
  ): Promise<SpectrogramServerMessage> {
    const analysisId = this.requireAnalysis(aMessage.analysisId)
    const response = this.requireOk(
      await this.manager.send({
        cmd: "point-query",
        analysisId,
        timeSec: aMessage.timeSec,
        frequencyHz: aMessage.frequencyHz,
      }),
      "point-query",
    )
    return { type: "spectrogram:point", requestId: aMessage.requestId, point: toPoint(analysisId, response) }
  }

  private async onAreaQuery(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:area-query" }>,
  ): Promise<SpectrogramServerMessage> {
    const analysisId = this.requireAnalysis(aMessage.analysisId)
    const response = this.requireOk(
      await this.manager.send({
        cmd: "area-query",
        analysisId,
        timeStartSec: aMessage.timeStartSec,
        timeEndSec: aMessage.timeEndSec,
        freqStartHz: aMessage.freqStartHz,
        freqEndHz: aMessage.freqEndHz,
      }),
      "area-query",
    )
    return { type: "spectrogram:area", requestId: aMessage.requestId, area: toArea(analysisId, response) }
  }

  private async onClose(
    aMessage: Extract<SpectrogramClientMessage, { type: "spectrogram:close" }>,
  ): Promise<SpectrogramServerMessage> {
    // SF7.3: keep the analysis WARM (LRU) instead of freeing, so returning to this
    // file reuses it. Eviction happens on later opens past the caps; dispose frees all.
    // AMS-D3 (F-0131): one graph fewer holds it; at zero it is «closed by the client» and the budget may take it
    // (on the next registration, or once the file is quiet after a patch — scheduleBudgetCheck; not here: a Save closes
    // and re-opens, and the patch path needs it alive).
    // Its age is the close, so of the closed ones it goes last.
    const entry = this.analyses.get(aMessage.analysisId)
    if (entry !== undefined) {
      entry.lastUse = ++this.useSeq
      entry.openCount = Math.max(0, entry.openCount - 1)
      // SRR-D5: оставленный сменой параметров — закрыть по затишью (Save закрывает и сразу открывает снова).
      if (entry.openCount === 0 && entry.leftByReconfigure === true) this.scheduleBudgetCheck(entry.filePath)
    }
    return { type: "spectrogram:closed", requestId: aMessage.requestId, analysisId: aMessage.analysisId }
  }

  /**
   * editor-tabs ET1.2 (ET-D24): close EVERY analysis of one file for good — a background or closed
   * editor tab. Unlike onClose this frees now: each analysis is closed in the worker, and the worker
   * drops the file's shared decoded copy with the last of them (F-0107, SWR-D12). The revision index
   * is kept, as on eviction — a few KB that let a return to the file reuse its ids (IR5.1).
   *
   * Queued like everything but the render: an open that arrived earlier has already noted the release
   * count (part 1), so if its render is still running outside the queue it finds the count moved and
   * registers nothing (`assertNotReleased`). An open that arrives later is a new request and opens.
   */
  private async onReleaseFile(aMessage: SpectrogramReleaseFileRequest): Promise<SpectrogramServerMessage> {
    const key = projectIdentityKey(aMessage.filePath)
    this.releaseEpochs.set(key, (this.releaseEpochs.get(key) ?? 0) + 1)
    this.shownFiles.delete(key) // ET4.4: освобождённый файл не показан (вкладка в фоне или закрыта)
    // ET4.3 (ET-D8, SWR-D4): рендер этого файла, если он ещё идёт, теряет «живой» спрос этой вкладки: вкладка
    // в фоне — рендер доходит до кэша с приоритетом idle; вкладка закрыта — рендер брошен (потолок в два,
    // SWR-D5). Нет причины — «фон» (старый клиент). `?.` — подставные источники тестов этих методов не знают.
    const reason = aMessage.reason === "closed" ? "closed" : "background"
    this.audioSource.setFileDemand?.(aMessage.filePath, reason)
    const victims = [...this.analyses.values()].filter((aEntry) => projectIdentityKey(aEntry.filePath) === key)
    for (const victim of victims) {
      await this.closeAnalysis(victim.analysisId)
    }
    this.diag(
      `file released file=${aMessage.filePath.split(/[\\/]/).pop()} analyses=${victims.length} ` +
        `left=${this.analyses.size} reason=${reason}`,
    )
    return {
      type: "spectrogram:file-released",
      requestId: aMessage.requestId,
      filePath: aMessage.filePath,
      released: victims.length,
    }
  }

  private requireAnalysis(aAnalysisId: string): string {
    const entry = this.analyses.get(aAnalysisId)
    if (entry === undefined) {
      // F-0107: what the graph then shows as an error — said where the evictions are said.
      this.diag(`request for unknown analysis id=${aAnalysisId} (evicted or closed)`)
      throw new Error("no active analysis; send spectrogram:open first")
    }
    entry.lastUse = ++this.useSeq
    return aAnalysisId
  }

  /** Tear down on connection close: close the analysis, release the source, stop deps if owned. */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.shownFiles.clear()
    // ET4.3: сокет закрылся — его спросы на рендеры сняты (брошенное обрывается по потолку, SWR-D5).
    this.audioSource.dropDemands?.()
    for (const analysisId of [...this.analyses.keys()]) {
      await this.closeAnalysis(analysisId)
    }
    this.revisions.clear()
    await this.dropChunkRenders()
    if (this.ownsDependencies) {
      await this.manager.shutdown().catch(() => undefined)
      await this.audioSource.dispose().catch(() => undefined)
    }
  }
}
