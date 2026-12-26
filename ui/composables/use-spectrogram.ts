import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import type {
  SpectrogramAnalysisInfo,
  SpectrogramAnalysisParams,
  SpectrogramAreaResult,
  SpectrogramChangedWindow,
  SpectrogramPointResult,
  SpectrogramServerMessage,
  SpectrogramTile,
} from '../protocol'

import type { AudioPeak } from './audio-model'
import { nextDiagId, resynthDiag } from './resynth-diag'
import { NO_RENDER_FAILURE, renderFailureOf, type RenderFailure } from './render-stall-state'
import { visibleStaleCount } from './spectrogram-stale'
import { useWsService } from './use-ws'
import { injectTabPanelActive } from './tab-panel-activity'
import {
  DEFAULT_TILE_CACHE_SIZE,
  DEFAULT_TILE_FRAMES,
  planVisibleTiles,
  SpectrogramTileCache,
} from './spectrogram-tiles'

// useSpectrogram (Spectrogram UI plan, U2.1): open an analysis over WS, fetch the
// tiles for the visible (time-range, zoom) with a client-side LRU cache, debounced
// refetch on view change, and cancellation (stale responses are ignored). The
// pure tiling/cache/eviction logic lives in ./spectrogram-tiles (unit-tested).

let gRequestSeq = 0
function nextRequestId(): string {
  gRequestSeq += 1
  return `spec-${Date.now().toString(36)}-${gRequestSeq}`
}

// SF24 (interleaved tile loading): the spectrogram worker is a single serial process, so if one
// track (e.g. stereo L) sends ALL its get-tile requests before the other (R), R visibly lags.
// This shared round-robin scheduler interleaves sends across every useSpectrogram instance with a
// bounded in-flight count, so stacked tracks fill in TOGETHER. Frontend-only (no backend change).
const TILE_INFLIGHT_CAP = 3
interface QueuedTile {
  readonly requestId: string
  readonly dispatch: () => void
}
const gTileQueues = new Map<number, QueuedTile[]>()
let gTileRing: number[] = []
const gTileInflight = new Set<string>()
let gInstanceSeq = 0

function tilePump(): void {
  let guard = 8192
  while (gTileInflight.size < TILE_INFLIGHT_CAP && gTileRing.length > 0 && guard-- > 0) {
    const id = gTileRing.shift() as number
    const q = gTileQueues.get(id)
    if (q === undefined || q.length === 0) {
      gTileQueues.delete(id)
      continue
    }
    const item = q.shift() as QueuedTile
    gTileInflight.add(item.requestId)
    item.dispatch()
    if (q.length > 0) gTileRing.push(id) // requeue at the back — round-robin across instances
    else gTileQueues.delete(id)
  }
}

/** Replace an instance's pending tile sends and pump the interleaved scheduler. */
function tileScheduleInstance(aInstanceId: number, aItems: QueuedTile[]): void {
  if (aItems.length === 0) {
    gTileQueues.delete(aInstanceId)
    gTileRing = gTileRing.filter((i) => i !== aInstanceId)
    return
  }
  gTileQueues.set(aInstanceId, aItems)
  if (!gTileRing.includes(aInstanceId)) gTileRing.push(aInstanceId)
  tilePump()
}

/** A tile response arrived (or errored) — free the slot and dispatch the next queued tile. */
function tileComplete(aRequestId: string): void {
  if (gTileInflight.delete(aRequestId)) tilePump()
}

function tileClearInstance(aInstanceId: number): void {
  gTileQueues.delete(aInstanceId)
  gTileRing = gTileRing.filter((i) => i !== aInstanceId)
}

export interface UseSpectrogramOptions {
  readonly tileFrames?: number
  readonly cacheSize?: number
  readonly refetchDebounceMs?: number
  /** IR6.1: what this instance is called in the diagnostic trail (e.g. 'spectrum', 'wave', 'meta'). */
  readonly diagLabel?: string
  /**
   * editor-tabs ET4.1: активна ли панель вкладки, которой принадлежит экземпляр. Без поля — признак
   * панели из поддерева (`injectTabPanelActive`), вне панели — «активна всегда». Панели, создающей
   * экземпляр у себя же (мета-анализ `TracksPanel`), свой признак из поддерева не виден — она отдаёт его здесь.
   */
  readonly active?: Readonly<Ref<boolean>>
}

export interface SpectrogramView {
  readonly timeStartSec: number
  readonly timeEndSec: number
  readonly zoom: number
  readonly viewBinCount: number
  /** SF17.4: per-tile FFT window override for high-zoom sharpening (0/undefined = none). */
  readonly windowOverride?: number
}

/**
 * IR7.1: a cached tile plus whether it is known to be OUT OF DATE — its time range was edited and
 * the recomputed pixels have been requested but have not arrived yet. Such a tile is still the best
 * picture available for that stretch, so it keeps being drawn, marked (blurred + noisy) so the user
 * can see which part of the graph is still being recomputed. It sharpens when the fresh tile lands.
 */
export interface RenderedTile extends SpectrogramTile {
  readonly stale?: boolean
}

export interface UseSpectrogram {
  readonly analysis: Ref<SpectrogramAnalysisInfo | null>
  readonly tiles: Ref<readonly RenderedTile[]>
  readonly loading: Ref<boolean>
  /** SF19.3: initial prepare (nothing rendered yet) — drives the full overlay. */
  readonly preparing: Ref<boolean>
  /** SF19.3: background refetch while a frame is already shown — drives a tiny spinner. */
  readonly fetchingTiles: Ref<boolean>
  readonly error: Ref<string | null>
  /** score-levels-wait SLW-D13 (SLW1.6): код и ключ последнего отказа (`render-stopped` — «Остановить всё»); прочий — пусто. */
  readonly errorFailure: Readonly<Ref<RenderFailure>>
  /** SF24.1: backend waveform peaks (min/max/rms) over a time range at `buckets` resolution. */
  getPeaks(aTimeStartSec: number, aTimeEndSec: number, aBuckets: number): Promise<AudioPeak[]>
  open(aParams: OpenParams): Promise<SpectrogramAnalysisInfo>
  reconfigure(aParams: SpectrogramAnalysisParams): Promise<SpectrogramAnalysisInfo>
  setView(aView: SpectrogramView): void
  pointQuery(aTimeSec: number, aFrequencyHz: number): Promise<SpectrogramPointResult | null>
  areaQuery(
    aTimeStartSec: number,
    aTimeEndSec: number,
    aFreqStartHz: number,
    aFreqEndHz: number,
  ): Promise<SpectrogramAreaResult | null>
  /**
   * IR5.2: `keepFrame` closes the analysis WITHOUT blanking what is on screen — for a re-open of
   * the same file after a Save, where the server takes seconds and the old frame is still the best
   * available picture. The frame is replaced (or dropped) by the following open(), not by this.
   */
  close(aOptions?: { readonly keepFrame?: boolean }): Promise<void>
  dispose(): void
  /**
   * IR7.1: the time windows a Save reported as changed, for consumers with no tiles of their own —
   * the waveform refetches its peaks for the WHOLE visible window in one request, so it cannot mark
   * staleness per tile and needs the range itself. Set on a localized re-open, cleared by the
   * consumer once its own refetch has landed.
   */
  readonly staleWindows: Ref<readonly SpectrogramChangedWindow[]>
  clearStaleWindows(): void
  /**
   * IR7.4: mark a stretch as being recomputed RIGHT NOW, before the server has answered. The server's
   * windows arrive only with the open response — after the whole re-render — so waiting for them made
   * the indication appear a fraction of a second before the fresh tiles did. This takes the client's
   * own optimistic estimate (see edit-hint-windows) and is superseded by the authoritative answer.
   */
  markStale(aWindows: readonly SpectrogramChangedWindow[]): void
  /** IR6.1: this instance's name in the diagnostic trail, so a component's lines line up with it. */
  readonly diagId: string
}

interface PendingTile {
  readonly key: string
  readonly seq: number
}

type OpenParams = SpectrogramAnalysisParams & { readonly filePath?: string; readonly soloVoiceIds?: readonly number[] }

/** Открытие, на которое сервер ещё не ответил. */
interface OpenInFlight {
  /** Что просили: файл, набор соло и параметры (`openContentKey`). */
  readonly content: string
  /** SRD-D5: `spectrogram:cancel-open` уже ушла — по одной на открытие. */
  cancelled: boolean
  /**
   * background-tab-render BTR-D2 (F-0158): график ушёл в фон, не дождавшись ответа. Рендер вкладки в фоне доходит до
   * кэша (ET-D8), поэтому такое открытие не отменяют ни уход, ни размонтирование фоновой панели, ни возврат на то же
   * содержимое: его спрос держит рендер живым, пока возвратное открытие ждёт в очереди сервера.
   */
  leftToBackground: boolean
  /** Возврат уже переоткрыл то же содержимое: следующее закрытие (Save, смена параметров) отменяет и это открытие. */
  reopened: boolean
}

/** Одно ли и то же просят два открытия: порядок полей и поля `undefined` не важны. */
function openContentKey(aParams: OpenParams): string {
  return JSON.stringify(
    Object.entries(aParams)
      .filter(([, aValue]) => aValue !== undefined)
      .sort(([aA], [aB]) => (aA < aB ? -1 : 1)),
  )
}

export function useSpectrogram(aOptions: UseSpectrogramOptions = {}): UseSpectrogram {
  const ws = useWsService()
  // editor-tabs ET4.1 (ET-D4, «Модель и картинка»): экземпляр в панели ФОНОВОЙ вкладки с сервером не
  // говорит — её анализы освобождены (панель шлёт `spectrogram:release-file`). Уход в фон закрывает анализ
  // здесь, ОСТАВЛЯЯ кадр (тайлы — как при переоткрытии после «Сохранить», IR5.2); открытие и пики, пришедшие
  // в фоне, ждут возврата; подкачка тайлов в фоне не идёт и повторяется по возврату. Сам возврат открывает
  // анализы заново — это делает панель ключом перезагрузки (см. TracksPanel, `activationSeq`).
  const panelActive = aOptions.active ?? injectTabPanelActive()
  const activeWaiters: Array<() => void> = []
  let refetchWhenActive = false
  const untilActive = (): Promise<void> =>
    panelActive.value ? Promise.resolve() : new Promise<void>((aResolve) => { activeWaiters.push(aResolve) })
  const instanceId = ++gInstanceSeq // SF24: identity in the shared interleaving scheduler
  const diagId = nextDiagId(aOptions.diagLabel ?? 'spec') // IR6.1: identity in the diagnostic trail

  const analysis = shallowRef<SpectrogramAnalysisInfo | null>(null)
  const tiles = shallowRef<readonly RenderedTile[]>([])
  const loading = ref(false)
  // SF19.3: split the loading signal so the UI can distinguish the initial prepare (full
  // overlay) from a view-change refetch (background swap + tiny corner spinner).
  //   preparing     = opening/reconfiguring with NOTHING rendered yet (first load);
  //   fetchingTiles = tiles pending while a frame is already on screen (zoom/pan).
  const preparing = ref(false)
  const fetchingTiles = ref(false)
  const error = ref<string | null>(null)
  // score-levels-wait SLW-D13 (SLW1.6): код и ключ отказа `spectrogram:error` — `render-stopped` («Остановить всё») и
  // ключ содержимого рендера: по ним место показа пишет «остановлено» и узнаёт свой `cleared` (render-stall-state.ts).
  // Прочий сбой — `null`, текст в `error` как прежде.
  const errorFailure = shallowRef<RenderFailure>(NO_RENDER_FAILURE)

  const staleWindows = shallowRef<readonly SpectrogramChangedWindow[]>([])
  const clearStaleWindows = (): void => {
    if (staleWindows.value.length > 0) staleWindows.value = []
  }

  const cache = new SpectrogramTileCache<RenderedTile>(aOptions.cacheSize ?? DEFAULT_TILE_CACHE_SIZE)
  const tileFrames = aOptions.tileFrames ?? DEFAULT_TILE_FRAMES
  const debounceMs = aOptions.refetchDebounceMs ?? 80

  let analysisId: string | null = null
  // spectrum-reconfigure-race SRR-D2 (F-0177): чьи тайлы лежат в кэше и рисуются. Совпадает с `analysisId`, кроме
  // смены параметров: сервер прежний анализ уже удаляет, просить у него нечего (`analysisId` = null), а его
  // картинка остаётся на экране, пока не придёт новая.
  let tilesAnalysisId: string | null = null
  // Чем открыт анализ — для SRR-D4: смена не удалась, прежнего анализа тоже нет, следующая открывает файл заново.
  let openedWith: OpenParams | null = null
  let reopenOnChange = false
  // Смена параметров, на которую сервер ещё не ответил: `openSeq` её начала (перебитая — уже не наша) и её конец.
  let changeSeq: number | null = null
  let changeSettled: Promise<void> = Promise.resolve()
  const changing = (): boolean => changeSeq !== null && changeSeq === openSeq
  const reconfigureRequests = new Set<string>()
  // IR4.2: the analysis this instance had open before the last close(). The cached tiles still
  // belong to it, so a re-open that returns the same id can keep them (see open()).
  let closedAnalysisId: string | null = null
  let currentView: SpectrogramView | null = null
  let viewSeq = 0
  // IR8.5: which open() call currently owns this instance's state (see open()).
  let openSeq = 0
  // True while the worker is opening/reconfiguring the analysis (the slow prepare
  // step) until the following refetch starts fetching tiles. Keeps the loading
  // indicator up for the whole prepare span, not just while tiles are pending.
  let opening = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  const pendingTiles = new Map<string, PendingTile>()
  const controlWaiters = new Map<string, (aMessage: SpectrogramServerMessage) => void>()
  // analysis-memory AMS-D3 (F-0131): сервер считает графики, держащие анализ (open +1, close −1), и щадит от
  // бюджета только анализ со счётом больше нуля. Каждый ответ `opened` — это +1 на сервере, поэтому ответ,
  // который экземпляр не взял себе (открытие перебито закрытием или новым открытием, экземпляр размонтирован
  // с открытием в полёте), обязан вернуть свой +1 закрытием — иначе анализ стал бы невытесняемым навсегда.
  //
  // solo-render-demand SRD-D5 (F-0130): перебитое открытие ещё и отменяется (`spectrogram:cancel-open`). Пока рендер
  // идёт, анализа нет и закрывать нечего, а спрос перебитого открытия держал бы его рендер «живым» (обычный
  // приоритет, без потолка) до закрытия вкладки — в T-05 до 19 полных рендеров. Исключение — `leftToBackground`.
  const openRequests = new Map<string, OpenInFlight>()
  let disposed = false
  let listening = true

  function updateLoading(): void {
    let active = 0
    for (const p of pendingTiles.values()) {
      if (p.seq === viewSeq) active += 1
    }
    const busy = opening || active > 0
    const hasFrame = tiles.value.length > 0
    // Nothing on screen yet + busy => initial prepare (full overlay); otherwise a
    // background refetch of a view already showing a frame (fallback) => tiny spinner.
    const nextPreparing = busy && !hasFrame
    const nextFetching = busy && hasFrame
    // IR6.1: the hourglass IS preparing — "busy with nothing on screen". Logging only the CHANGES
    // keeps the trail readable while still pinning the exact moment a track goes to the hourglass
    // instead of the quiet corner spinner, which is precisely the difference the owner is chasing.
    if (nextPreparing !== preparing.value || nextFetching !== fetchingTiles.value) {
      resynthDiag(diagId, 'loading', {
        preparing: nextPreparing,
        fetching: nextFetching,
        tiles: tiles.value.length,
        pending: active,
        opening,
      })
    }
    preparing.value = nextPreparing
    fetchingTiles.value = nextFetching
    loading.value = busy
  }

  function assembleVisibleTiles(): void {
    if (tilesAnalysisId === null || currentView === null || analysis.value === null) {
      // Nothing to plan against — but between close({keepFrame}) and the re-open's answer that is
      // exactly the state the kept raster lives in. See keepFrameWhileRecomputing().
      if (keepFrameWhileRecomputing()) return
      tiles.value = []
      return
    }
    const reqs = planVisibleTiles({
      analysisId: tilesAnalysisId,
      frameCount: analysis.value.frameCount,
      durationSec: analysis.value.durationSec,
      timeStartSec: currentView.timeStartSec,
      timeEndSec: currentView.timeEndSec,
      zoom: currentView.zoom,
      viewBinCount: currentView.viewBinCount,
      windowOverride: currentView.windowOverride ?? 0,
      tileFrames,
    })
    const analysisIdLocal = tilesAnalysisId
    const present = new Set<SpectrogramTile>()
    for (const r of reqs) {
      // Exact match first; otherwise reuse any cached tile for the same
      // (zoom, tileIndex) at a different viewBinCount so already-fetched tiles keep
      // rendering across a binCount change instead of only the newest one showing.
      let tile = cache.get(r.key) ?? cache.getByTileIndex(analysisIdLocal, r.zoom, r.tileIndex)
      if (tile === undefined) {
        // B1/SF11.9 responsiveness: no exact-zoom tile yet -> fall back to a cached tile
        // from ANOTHER zoom that fully covers this range (e.g. the whole-clip overview),
        // rendered stretched, so zoom/pan shows instant coarse content instead of blank.
        // Prefer the FINEST covering tile (smallest span).
        tile = cache.findBest((t) =>
          t.analysisId === analysisIdLocal &&
          t.frameStart <= r.frameStart &&
          t.frameStart + t.frameCount >= r.frameStart + r.frameCount
            ? -t.frameCount
            : null,
        )
      }
      if (tile !== undefined) present.add(tile)
    }
    // Coarse (larger span) under exact (smaller span): draw order = span DESC so the
    // sharp exact tiles paint over any coarse fallback.
    const assembled = [...present].sort((a, b) => b.frameCount - a.frameCount)
    if (assembled.length === 0 && keepFrameWhileRecomputing()) return
    tiles.value = assembled
  }

  /**
   * F-0016 round 2 — the owner's rule, in his words: «У нас же есть его отображаемый растр, просто
   * сохраняй его на экране до опустошения очереди на пересчёт фреймов».
   *
   * A re-open after a Save takes SECONDS on a real schedule (measured 9.6 s on ForestMeditation),
   * and for that whole span the raster already drawn is the best picture there is — that is the
   * entire point of close({keepFrame}). But the frame was reachable from several directions that all
   * ended in the same place: an assemble that plans nothing (no analysisId / no view / a cache just
   * cleared by a non-localized re-analysis) wrote an EMPTY array over it. Zero tiles plus a pending
   * open is, by definition, `preparing` — the full-screen hourglass. Hence one rule at the single
   * place where the drawn array is replaced: never swap a non-empty raster for an empty one while a
   * recompute is still in flight. Arriving tiles replace it the moment they exist; a genuine close
   * (a file switch) still blanks explicitly on its own, so no stale file's picture can survive.
   */
  function keepFrameWhileRecomputing(): boolean {
    if (tiles.value.length === 0) return false
    return opening || closedAnalysisId !== null || pendingTiles.size > 0
  }

  /**
   * SRD-D5 (F-0130): открытия в полёте перебиты (новое открытие, закрытие, размонтирование) — сказать серверу,
   * что их ответ не нужен: он отзовёт их спрос на рендер. Ответ, который всё же придёт (`opened` — гонка с
   * регистрацией, `spectrogram:error` «отменено»), обрабатывается как прежде: `opened` закрывается (AMS-D3).
   * Старый сервер отмену не знает (MindWave ответит `invalid-message`, Gnauralcity отбросит) — молча (SRD-D6).
   * `aSpare` — какие открытия оставить (BTR-D2: оставленные фону).
   */
  function cancelOpensInFlight(aWhy: string, aSpare: (aOpen: OpenInFlight) => boolean): void {
    for (const [requestId, inFlight] of openRequests) {
      if (inFlight.cancelled || aSpare(inFlight)) continue
      inFlight.cancelled = true
      resynthDiag(diagId, 'open superseded -> cancel-open', { why: aWhy })
      ws.sendSpectrogram({ type: 'spectrogram:cancel-open', requestId })
    }
  }

  /** BTR-D2 (F-0158): панель уходит в фон — её открытия в полёте остаются дорисовываться. */
  function leaveOpensToBackground(): void {
    for (const inFlight of openRequests.values()) {
      if (inFlight.cancelled) continue
      inFlight.leftToBackground = true
      inFlight.reopened = false
      resynthDiag(diagId, 'open left to background (not cancelled)')
    }
  }

  /** Открытие отвечено (или отказано) — учёт в полёте снят. */
  function forgetOpen(aRequestId: string): void {
    openRequests.delete(aRequestId)
  }

  /** AMS-D3: вернуть серверу +1 ответа `opened`, который этому экземпляру больше не нужен. */
  function releaseOrphanOpen(aAnalysisId: string): void {
    resynthDiag(diagId, 'orphan open -> close', { analysisId: aAnalysisId })
    // Без ожидания ответа: `closed` никто не ждёт, а у размонтированного экземпляра ждать некому.
    ws.sendSpectrogram({ type: 'spectrogram:close', requestId: nextRequestId(), analysisId: aAnalysisId })
  }

  function stopListening(): void {
    if (!listening) return
    listening = false
    unsubscribe()
  }

  function handleServerMessage(aMessage: SpectrogramServerMessage): void {
    if (disposed) {
      // AMS-D3: размонтирован с открытием в полёте — дослушать только эти ответы и закрыть то, что они открыли.
      // SRR-D5: и смены параметров — их ответ тоже держит анализ (новый) за этим графиком.
      const wasOpen = openRequests.has(aMessage.requestId)
      forgetOpen(aMessage.requestId)
      const wasChange = reconfigureRequests.delete(aMessage.requestId)
      if (
        (wasOpen && aMessage.type === 'spectrogram:opened') ||
        (wasChange && aMessage.type === 'spectrogram:reconfigured')
      ) {
        releaseOrphanOpen(aMessage.analysis.analysisId)
      }
      if (openRequests.size === 0 && reconfigureRequests.size === 0) stopListening()
      return
    }
    const waiter = controlWaiters.get(aMessage.requestId)
    if (waiter !== undefined) {
      controlWaiters.delete(aMessage.requestId)
      waiter(aMessage)
      return
    }
    if (aMessage.type === 'spectrogram:tile') {
      tileComplete(aMessage.requestId) // SF24: free the scheduler slot, dispatch the next queued
      const pending = pendingTiles.get(aMessage.requestId)
      if (pending === undefined) return
      pendingTiles.delete(aMessage.requestId)
      cache.set(pending.key, aMessage.tile) // no `stale` -> replaces the marked one
      // Always re-assemble: a tile fetched under an earlier view/seq (e.g. before a
      // canvas resize bumped viewBinCount) still belongs in the current plan via the
      // binCount fallback, so it must persist rather than only the newest tile showing.
      assembleVisibleTiles()
      // IR8.6: the blur is driven by staleWindows now (per-window, not per-tile), so it has to be
      // lifted when the last recomputed tile lands. Only for instances that actually hold tiles —
      // the waveform has none and clears its own windows when its peaks arrive.
      // JF8.3: ask the tiles ON SCREEN, not the whole cache — a stale tile outside the view is never
      // re-requested (refetch plans the visible ones only), so it held the grain up for good. Hence
      // the re-assemble moved ABOVE this check: the answer is about the picture just assembled.
      if (staleWindows.value.length > 0 && cache.size > 0) {
        const stillStale = visibleStaleCount(tiles.value)
        if (stillStale === 0) {
          clearStaleWindows()
          resynthDiag(diagId, 'blur lifted (visible tiles fresh)', { cached: cache.size })
        } else if (pendingTiles.size === 0) {
          // Nothing left in flight and the grain is still up — the state the owner reported.
          resynthDiag(diagId, 'blur HELD with nothing in flight', { visibleStale: stillStale, cached: cache.size })
        }
      }
      updateLoading()
      return
    }
    if (aMessage.type === 'spectrogram:error') {
      tileComplete(aMessage.requestId) // SF24: free the slot if this was an in-flight tile
      // Only surface an error this instance owns. Control-request errors are delivered to the
      // owning instance's waiter above (and handled by the caller); a broadcast error for
      // another instance's request (the WS is shared across composables) must NOT clobber this
      // instance's error state — that used to show the waveform's error over the spectrogram.
      if (pendingTiles.has(aMessage.requestId)) {
        pendingTiles.delete(aMessage.requestId)
        error.value = aMessage.error
        errorFailure.value = renderFailureOf(aMessage)
        updateLoading()
      }
    }
  }

  const unsubscribe = ws.onSpectrogram(handleServerMessage)

  function sendControl(
    aMessage: Parameters<typeof ws.sendSpectrogram>[0],
    aRequestId: string,
  ): Promise<SpectrogramServerMessage> {
    return new Promise<SpectrogramServerMessage>((resolvePromise, rejectPromise) => {
      controlWaiters.set(aRequestId, resolvePromise)
      if (!ws.sendSpectrogram(aMessage)) {
        controlWaiters.delete(aRequestId)
        rejectPromise(new Error('spectrogram: not connected'))
      }
    })
  }

  /**
   * IR4.2 (IR-D9): drop the cached tiles that overlap the edited windows, keep the rest.
   *
   * The windows arrive in SOURCE time and describe where the audio changed. An STFT frame is built
   * from a whole analysis window, so a frame whose window merely TOUCHES an edited sample is already
   * stale — hence widening by half a window plus a hop before converting to frames. Without that,
   * the seam shows up as a stripe of stale columns.
   */
  function dropTilesOverlapping(
    aWindows: readonly SpectrogramChangedWindow[],
    aInfo: SpectrogramAnalysisInfo,
  ): void {
    if (aWindows.length === 0) return // nothing the synth reads changed
    const secPerFrame = aInfo.durationSec / Math.max(1, aInfo.frameCount)
    const smearSec = (aInfo.windowSize / 2 + aInfo.hopSize) / Math.max(1, aInfo.sampleRate)
    const ranges = aWindows.map((w) => ({
      from: (w.startSec - smearSec) / secPerFrame,
      to: (w.endSec + smearSec) / secPerFrame,
    }))
    // IR7.1: MARK, don't delete. Deleting left a hole where the edit was, with no hint that anything
    // was happening; the stale pixels are still the best picture of that stretch until the new ones
    // arrive, and drawing them blurred + noisy says "this part is being recomputed" without moving
    // the graph. refetch() re-requests exactly these.
    //
    // IR7.4: this runs AFTER an optimistic markStale() has already blurred the client's own estimate,
    // so it must set the flag EXACTLY — anything the estimate over-marked has to sharpen back up now
    // that the authoritative answer is in, or a too-wide guess would stay blurred until those tiles
    // were refetched for nothing.
    const overlaps = (tile: RenderedTile): boolean =>
      ranges.some((r) => tile.frameStart < r.to && tile.frameStart + tile.frameCount > r.from)
    let marked = 0
    cache.mapWhere(
      (tile) => overlaps(tile) !== (tile.stale === true),
      (tile) => {
        const stale = overlaps(tile)
        if (stale) marked += 1
        return stale ? { ...tile, stale: true } : { ...tile, stale: false }
      },
    )
    resynthDiag(diagId, 'tiles marked stale (authoritative)', { marked, cached: cache.size })
  }

  /** IR7.4: the optimistic pre-answer marking. Same geometry as above, but the client's own windows. */
  function markStale(aWindows: readonly SpectrogramChangedWindow[]): void {
    const info = analysis.value
    if (info === null || aWindows.length === 0) return
    staleWindows.value = aWindows
    dropTilesOverlapping(aWindows, info)
    // F-0016 (owner, 2026-08-10: «после изменения параметров у второй точки подряд… появляются
    // песочные часы и график спектра пропадает»). This was the FIRST way in: between
    // close({keepFrame}) and the re-open's answer analysisId/currentView are null by design, and the
    // re-assemble below wrote an empty array over the kept raster. The guard now lives inside
    // assembleVisibleTiles (keepFrameWhileRecomputing) so EVERY caller is covered, not just this one.
    // The flags live on cached objects; re-assemble so the drawn array carries them immediately.
    assembleVisibleTiles()
  }

  /** Drop whatever is on screen. Used when an open fails, so a frame kept for a reload isn't left up. */
  function blankFrame(): void {
    resynthDiag(diagId, 'blank frame (open failed)', { tiles: tiles.value.length })
    analysis.value = null
    tiles.value = []
  }

  async function open(aParams: OpenParams): Promise<SpectrogramAnalysisInfo> {
    await untilActive() // ET4.1: фоновая панель не открывает анализы (см. panelActive)
    error.value = null
    errorFailure.value = NO_RENDER_FAILURE
    opening = true
    // IR8.5: rapid consecutive Saves put two opens in flight. The FIRST one's response must then not
    // touch any state: it would set analysisId and, on its way out, clear closedAnalysisId — after
    // which the SECOND response can no longer recognise its own id as the one it closed, falls into
    // the "fresh analysis" branch and wipes the whole tile cache. The graph blanked on every Save
    // after the first, which is exactly the behaviour phases 5-7 removed for single edits.
    openSeq += 1
    const mySeq = openSeq
    const openStartMs = Date.now()
    resynthDiag(diagId, 'open ->', {
      solo: (aParams.soloVoiceIds ?? []).join(',') || 'mix',
      tiles: tiles.value.length,
      cached: cache.size,
    })
    updateLoading()
    const requestId = nextRequestId()
    let resp: SpectrogramServerMessage
    // SRD-D5: это открытие перебивает все прежние, ещё не отвеченные (смена набора соло у графика полосы).
    // BTR-D2/D3: оставленное фону остаётся, пока график просит то же самое; другой файл, набор или параметры — отмена.
    const content = openContentKey(aParams)
    cancelOpensInFlight('new open', (aOpen) => aOpen.leftToBackground && aOpen.content === content)
    for (const kept of openRequests.values()) if (!kept.cancelled) kept.reopened = true
    openRequests.set(requestId, { content, cancelled: false, leftToBackground: false, reopened: false }) // AMS-D3: до ответа — на случай размонтирования (см. handleServerMessage)
    try {
      resp = await sendControl({ type: 'spectrogram:open', requestId, ...aParams }, requestId)
      forgetOpen(requestId)
    } catch (aError) {
      forgetOpen(requestId)
      opening = false
      // Only the newest open owns the frame; a superseded one must not blank what its successor is
      // still working on.
      if (mySeq === openSeq) blankFrame() // IR5.2: the kept frame belongs to a closed analysis
      updateLoading()
      throw aError
    }
    if (mySeq !== openSeq) {
      // Superseded while in flight. Return the info to the caller (it is a truthful answer for the
      // request that was made) but leave every piece of shared state to the newer open.
      resynthDiag(diagId, 'opened SUPERSEDED (ignored)', { ms: Date.now() - openStartMs })
      // AMS-D3: этот ответ никто не закроет — закрытие, перебившее его, ушло раньше, чем пришёл id (или не ушло
      // вовсе: analysisId был null). Вернуть его +1 сейчас; если новое открытие вернуло тот же id, у него свой +1.
      if (resp.type === 'spectrogram:opened') releaseOrphanOpen(resp.analysis.analysisId)
      return resp.type === 'spectrogram:opened' ? resp.analysis : Promise.reject(new Error('spectrogram: open superseded'))
    }
    if (resp.type === 'spectrogram:opened') {
      const previousAnalysis = analysis.value // F-0016 round 2: for the same-geometry check below
      // AMS-D3: every caller closes before it opens, so nothing is held here. Should one ever open over a held
      // analysis, that hold would be overwritten unclosed — return it (the new reply carries its own +1).
      if (analysisId !== null) releaseOrphanOpen(analysisId)
      analysis.value = resp.analysis
      analysisId = resp.analysis.analysisId
      tilesAnalysisId = analysisId
      openedWith = aParams
      reopenOnChange = false
      // IR4.2: a Save re-opens the SAME analysis id when the backend could prove the edit was
      // confined to `patchedWindows` — then only the tiles overlapping those windows are stale and
      // the rest of the graph keeps its content. Any other outcome (a different id, no windows) is
      // a fresh analysis and everything goes.
      // editor-tabs ET4.4: тот же analysisId БЕЗ окон — тёплое попадание в живой анализ неизменного
      // содержимого (сервер переиспользовал его, findByKey): изменённых окон нет, и кэш тайлов верен целиком.
      // Полный пересчёт сервер отдаёт под НОВЫМ id (randomUUID), заплатку — с окнами; так что «тот же id» без
      // окон значит «ничего не изменилось». Раньше такой ответ чистил кэш, и до первых тайлов кадр пустел —
      // возврат на вкладку «Держит всё» показывал песочные часы (проба ET4.4).
      const patched = resp.patchedWindows
      const localized = analysisId === closedAnalysisId
      resynthDiag(diagId, localized ? 'opened LOCALIZED (tiles kept)' : 'opened FULL (cache cleared)', {
        ms: Date.now() - openStartMs,
        sameId: analysisId === closedAnalysisId,
        windows: patched === undefined ? 'none' : patched.length,
        span:
          patched === undefined || patched.length === 0
            ? '-'
            : patched.map((w) => `${w.startSec.toFixed(1)}..${w.endSec.toFixed(1)}`).join(';'),
        cached: cache.size,
      })
      if (localized) {
        staleWindows.value = patched ?? []
        dropTilesOverlapping(patched ?? [], resp.analysis)
        // IR5.2: keep the frame that close({keepFrame}) left up. The surviving tiles belong to this
        // same analysisId, so the next assemble re-uses them and only the dropped window refetches
        // — that hole is the ONLY part of the graph that visibly redraws.
      } else {
        cache.clear()
        clearStaleWindows()
        // F-0016 round 2 (owner's rule): a NON-localized re-analysis of the SAME file also takes
        // seconds, and blanking here left the graph empty for all of it. Keep the raster while the
        // time geometry is byte-identical (same duration, same frame count) — then the old pixels sit
        // exactly where the new ones will, and the arriving tiles replace them. Anything else (a
        // different file, a schedule whose length changed) must blank: those pixels would lie.
        const sameGeometry =
          previousAnalysis !== null &&
          Math.abs(previousAnalysis.durationSec - resp.analysis.durationSec) < 1e-6 &&
          previousAnalysis.frameCount === resp.analysis.frameCount
        if (!sameGeometry) tiles.value = []
      }
      closedAnalysisId = null
      pendingTiles.clear()
      if (currentView !== null) scheduleRefetch()
      return resp.analysis
    }
    opening = false
    blankFrame()
    updateLoading()
    const message = resp.type === 'spectrogram:error' ? resp.error : 'spectrogram: open failed'
    error.value = message
    errorFailure.value = resp.type === 'spectrogram:error' ? renderFailureOf(resp) : NO_RENDER_FAILURE
    throw new Error(message)
  }

  async function reconfigure(aParams: SpectrogramAnalysisParams): Promise<SpectrogramAnalysisInfo> {
    // ET4.1: в фоне анализа нет (закрыт уходом); возврат переоткроет его с текущими параметрами.
    if (!panelActive.value) throw new Error('spectrogram: panel inactive')
    if (analysisId === null) {
      if (reopenOnChange && openedWith !== null) return await reopenAfterFailedChange({ ...openedWith, ...aParams })
      throw new Error('spectrogram: no open analysis to reconfigure')
    }
    error.value = null
    errorFailure.value = NO_RENDER_FAILURE
    opening = true
    updateLoading()
    // SRR-D2 (F-0177, QA-I84): смена даёт анализу новый номер, прежний сервер удаляет, а сообщения он разбирает по
    // очереди. Значит, с этой строки прежний номер мёртв: неотправленные тайлы этого графика снимаются (чужие в общей
    // очереди остаются), а подкачка, пики и запросы под курсором ждут ответа (`changing`). Уже ушедшие тайлы сервер
    // отдаст до смены.
    const leavingId = analysisId
    analysisId = null
    tileClearInstance(instanceId)
    const mySeq = openSeq
    changeSeq = mySeq
    const requestId = nextRequestId()
    reconfigureRequests.add(requestId)
    let settle = (): void => undefined
    changeSettled = new Promise<void>((aResolve) => { settle = aResolve })
    try {
      const resp = await sendControl(
        { type: 'spectrogram:reconfigure', requestId, analysisId: leavingId, ...aParams },
        requestId,
      )
      if (mySeq !== openSeq) {
        // Перебита закрытием или новым открытием: состояние уже чужое. Закрытие прежнего номера не ушло (его и нет),
        // поэтому новый анализ, который сервер записал за этим графиком, возвращается здесь (AMS-D3).
        if (resp.type === 'spectrogram:reconfigured') releaseOrphanOpen(resp.analysis.analysisId)
        throw new Error('spectrogram: reconfigure superseded')
      }
      if (resp.type !== 'spectrogram:reconfigured') {
        const message = resp.type === 'spectrogram:error' ? resp.error : 'spectrogram: reconfigure failed'
        error.value = message
        errorFailure.value = resp.type === 'spectrogram:error' ? renderFailureOf(resp) : NO_RENDER_FAILURE
        throw new Error(message)
      }
      analysis.value = resp.analysis
      analysisId = resp.analysis.analysisId
      tilesAnalysisId = analysisId
      openedWith = { ...openedWith, ...aParams }
      // re-analysis invalidates every cached tile
      resynthDiag(diagId, 'reconfigured (cache cleared)', { cached: cache.size })
      cache.clear()
      pendingTiles.clear()
      tiles.value = []
      if (currentView !== null) scheduleRefetch()
      return resp.analysis
    } catch (aError) {
      if (mySeq === openSeq) {
        // SRR-D4: сервер при отказе закрывает и прежний анализ — номер не возвращается, на графике остаются прежняя
        // картинка и причина отказа, а следующая смена параметров откроет файл заново.
        reopenOnChange = true
        opening = false
        updateLoading()
      }
      throw aError
    } finally {
      reconfigureRequests.delete(requestId)
      if (changeSeq === mySeq) changeSeq = null
      settle()
    }
  }

  /** SRR-D4: прежняя смена не удалась, анализа на сервере нет — эта открывает файл заново, уже с новыми параметрами. */
  async function reopenAfterFailedChange(aParams: OpenParams): Promise<SpectrogramAnalysisInfo> {
    const shown = analysis.value
    try {
      return await open(aParams)
    } catch (aError) {
      // И это открытие отказано: `analysis` остаётся, иначе вид не пришёл бы сюда со следующей сменой. Закрытие и
      // удачное открытие признак снимают — тогда состояние уже не наше.
      if (reopenOnChange) analysis.value = shown
      throw aError
    }
  }

  /** Дождаться ответа на смену параметров: до него просить не у кого. */
  async function afterChange(): Promise<void> {
    while (changing()) await changeSettled
  }

  function refetch(): void {
    // ET4.1: фоновая панель тайлов не просит — по возврату подкачка повторяется.
    if (!panelActive.value) {
      refetchWhenActive = true
      return
    }
    // SRR-D2: идёт смена параметров — просить не у кого; подкачку с текущим видом начнёт её ответ.
    if (changing()) return
    // The prepare (open/reconfigure) step is over once we start fetching tiles;
    // from here loading reflects pending tiles.
    opening = false
    if (analysisId === null || currentView === null || analysis.value === null) {
      updateLoading()
      return
    }
    const seq = viewSeq
    const view = currentView
    const reqs = planVisibleTiles({
      analysisId,
      frameCount: analysis.value.frameCount,
      durationSec: analysis.value.durationSec,
      timeStartSec: view.timeStartSec,
      timeEndSec: view.timeEndSec,
      zoom: view.zoom,
      viewBinCount: view.viewBinCount,
      windowOverride: view.windowOverride ?? 0,
      tileFrames,
    })
    const secPerFrame = analysis.value.durationSec / analysis.value.frameCount
    const windowOverride = view.windowOverride ?? 0
    const analysisIdLocal = analysisId
    // SF24: hand the sends to the shared round-robin scheduler (interleaves L/R). pendingTiles
    // (loading state) is set at DISPATCH time so a queue replaced by a newer view leaks nothing.
    const items: QueuedTile[] = []
    let stale = 0
    for (const r of reqs) {
      // IR7.1: a stale tile is still IN the cache (so it keeps being drawn) but must be re-requested.
      const cached = cache.get(r.key)
      if (cached !== undefined && cached.stale !== true) continue
      if (cached !== undefined) stale += 1
      const requestId = nextRequestId()
      items.push({
        requestId,
        dispatch: () => {
          pendingTiles.set(requestId, { key: r.key, seq })
          ws.sendSpectrogram({
            type: 'spectrogram:get-tile',
            requestId,
            analysisId: analysisIdLocal,
            timeStartSec: r.frameStart * secPerFrame,
            timeEndSec: (r.frameStart + r.frameCount) * secPerFrame,
            zoom: r.zoom,
            viewBinCount: r.viewBinCount,
            ...(windowOverride > 0 ? { windowOverride } : {}),
          })
          updateLoading()
        },
      })
    }
    // JF8.1: count the requests BEFORE handing them over — tilePump() shifts them off THIS array as
    // it dispatches, so reading items.length afterwards reported only what was still queued. It
    // printed «fetch=0 stale=1», which reads as «a stale tile was never re-requested» and is the
    // exact opposite of what happened. An instrument that can lie about the thing it was built to
    // measure is worse than none.
    const requested = items.length
    tileScheduleInstance(instanceId, items)
    assembleVisibleTiles()
    // IR6.1: `fetch` vs `have` is the whole story of a partial redraw — a Save that only refetches a
    // few tiles out of many is the good path; fetch == plan means nothing was kept.
    resynthDiag(diagId, 'refetch', {
      plan: reqs.length,
      fetch: requested,
      stale, // of `fetch`, how many are being REPLACED (drawn blurred meanwhile) vs never seen
      have: tiles.value.length,
      cached: cache.size,
    })
    updateLoading()
  }

  function scheduleRefetch(): void {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      refetch()
    }, debounceMs)
  }

  function sameView(aA: SpectrogramView, aB: SpectrogramView): boolean {
    return (
      Math.abs(aA.timeStartSec - aB.timeStartSec) < 1e-6 &&
      Math.abs(aA.timeEndSec - aB.timeEndSec) < 1e-6 &&
      aA.zoom === aB.zoom &&
      aA.viewBinCount === aB.viewBinCount &&
      (aA.windowOverride ?? 0) === (aB.windowOverride ?? 0)
    )
  }

  function setView(aView: SpectrogramView): void {
    // No-op on an unchanged view: redundant applyView() calls (e.g. the direct call
    // plus the view watcher, or idempotent ResizeObserver ticks) would otherwise bump
    // viewSeq and re-refetch, churning tiles during the initial load.
    if (currentView !== null && sameView(currentView, aView)) {
      return
    }
    currentView = aView
    viewSeq += 1
    // show whatever is already cached for the new view immediately, then fetch gaps
    assembleVisibleTiles()
    updateLoading()
    scheduleRefetch()
  }

  async function pointQuery(
    aTimeSec: number,
    aFrequencyHz: number,
  ): Promise<SpectrogramPointResult | null> {
    if (changing()) await afterChange() // SRR-D2
    if (analysisId === null) return null
    const requestId = nextRequestId()
    const resp = await sendControl(
      { type: 'spectrogram:point-query', requestId, analysisId, timeSec: aTimeSec, frequencyHz: aFrequencyHz },
      requestId,
    ).catch(() => null)
    return resp !== null && resp.type === 'spectrogram:point' ? resp.point : null
  }

  async function areaQuery(
    aTimeStartSec: number,
    aTimeEndSec: number,
    aFreqStartHz: number,
    aFreqEndHz: number,
  ): Promise<SpectrogramAreaResult | null> {
    if (changing()) await afterChange() // SRR-D2
    if (analysisId === null) return null
    const requestId = nextRequestId()
    const resp = await sendControl(
      {
        type: 'spectrogram:area-query',
        requestId,
        analysisId,
        timeStartSec: aTimeStartSec,
        timeEndSec: aTimeEndSec,
        freqStartHz: aFreqStartHz,
        freqEndHz: aFreqEndHz,
      },
      requestId,
    ).catch(() => null)
    return resp !== null && resp.type === 'spectrogram:area' ? resp.area : null
  }

  // SF24.1: backend waveform peaks (min/max/rms per bucket) over a time range.
  async function getPeaks(
    aTimeStartSec: number,
    aTimeEndSec: number,
    aBuckets: number,
  ): Promise<AudioPeak[]> {
    await untilActive() // ET4.1: пики фоновой панели — по возврату
    if (changing()) await afterChange() // SRR-D2
    if (analysisId === null || aBuckets <= 0) return []
    const requestId = nextRequestId()
    const resp = await sendControl(
      { type: 'spectrogram:get-peaks', requestId, analysisId, timeStartSec: aTimeStartSec, timeEndSec: aTimeEndSec, buckets: aBuckets },
      requestId,
    ).catch(() => null)
    if (resp === null || resp.type !== 'spectrogram:peaks' || resp.peaksB64 === '') return []
    const binary = atob(resp.peaksB64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const floats = new Float32Array(bytes.buffer, 0, Math.floor(binary.length / 4))
    const out: AudioPeak[] = []
    for (let b = 0; b < resp.buckets; b++) {
      out.push({ min: floats[b * 3] ?? 0, max: floats[b * 3 + 1] ?? 0, rms: floats[b * 3 + 2] ?? 0 })
    }
    return out
  }

  async function close(aOptions?: { readonly keepFrame?: boolean }): Promise<void> {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    opening = false
    pendingTiles.clear()
    tileClearInstance(instanceId) // SF24: drop any queued (unsent) tiles for this instance
    // Drop the stale view so the next open's setView is never skipped by the no-op guard.
    currentView = null
    // IR8.5: a close supersedes any open still in flight — its response must not resurrect state on
    // an instance the caller has just torn down (or is about to re-open from scratch).
    if (changing()) closedAnalysisId = tilesAnalysisId // SRR-D2: кадр держится и здесь (keepFrameWhileRecomputing)
    openSeq += 1
    tilesAnalysisId = null
    reopenOnChange = false
    // SRD-D5: и серверу — рендер перебитого открытия больше никто здесь не ждёт. Оставленное фону пережидает и сам
    // уход, и закрытие, с которого начинается возврат: то же ли просит график, видно только по новому открытию.
    cancelOpensInFlight('close', (aOpen) => aOpen.leftToBackground && !aOpen.reopened)
    // IR8.5: blank BEFORE the "nothing open" early return. With an open in flight analysisId is
    // already null, and a real close (a file switch, an unmount) still has to clear the frame — the
    // early return used to skip that and leave the previous file's picture up.
    if (aOptions?.keepFrame !== true) {
      analysis.value = null
      tiles.value = []
      clearStaleWindows()
    }
    updateLoading()
    // Nothing open: keep whatever closedAnalysisId a previous close recorded. Overwriting it with
    // null here is what let a second rapid Save lose the localized path.
    if (analysisId === null) return
    const requestId = nextRequestId()
    const id = analysisId
    analysisId = null
    // IR5.2: on a reload the previous frame stays up while the server re-renders. Nothing
    // re-assembles it in the meantime (analysisId is null, so no tile can arrive for it), and the
    // following open() either patches it or replaces it wholesale. (The blanking itself happened
    // above, before the "nothing open" early return — see IR8.5.)
    resynthDiag(diagId, aOptions?.keepFrame === true ? 'close KEEPING frame' : 'close BLANKING frame', {
      tiles: tiles.value.length,
      cached: cache.size,
    })
    // IR4.2: the tile cache is deliberately NOT cleared here. A Save closes and re-opens this
    // analysis, and when the backend answers with the SAME analysisId (a localized edit) the tiles
    // outside the edited windows are still exactly right — open() below decides what to keep. Tiles
    // are keyed by analysisId, so anything left over from a different analysis can never be served;
    // open() clears them wholesale as soon as the id turns out to be a new one.
    closedAnalysisId = id
    try {
      await sendControl({ type: 'spectrogram:close', requestId, analysisId: id }, requestId)
    } catch {
      // closing a dead connection is fine
    }
  }

  function dispose(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    disposed = true
    // SRD-D5: размонтирован с открытием в полёте — его рендер больше не нужен этому графику. BTR-D2: в фоновой панели
    // («Выгружать» размонтирует её вслед за уходом) рендер вкладки дорисовывается, отмен нет.
    if (panelActive.value) cancelOpensInFlight('unmount', () => false)
    else leaveOpensToBackground()
    // AMS-D3: открытие в полёте — подписка живёт до его ответа (handleServerMessage закроет открытое).
    if (openRequests.size === 0 && reconfigureRequests.size === 0) stopListening()
    controlWaiters.clear()
    pendingTiles.clear()
    tileClearInstance(instanceId)
  }

  // ET4.1: уход в фон — анализ закрыт с кадром; возврат — отпущены ждавшие и повторена отложенная подкачка.
  watch(panelActive, (aActive) => {
    if (!aActive) {
      resynthDiag(diagId, 'panel -> background (close KEEPING frame)', { tiles: tiles.value.length })
      leaveOpensToBackground() // BTR-D2: до закрытия — оно отменяет всё, что не оставлено
      void close({ keepFrame: true })
      return
    }
    for (const resolve of activeWaiters.splice(0)) resolve()
    if (refetchWhenActive) {
      refetchWhenActive = false
      scheduleRefetch()
    }
  })

  onScopeDispose(dispose)

  return { analysis, tiles, loading, preparing, fetchingTiles, error, errorFailure, open, reconfigure, setView, pointQuery, areaQuery, getPeaks, close, dispose, staleWindows, clearStaleWindows, markStale, diagId }
}
