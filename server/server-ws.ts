// GCY3.7 (план gnauralcity, GCY-D25): ws-ЧАСТЬ СЕРВЕРНОГО МОДУЛЯ КОМПОНЕНТА — аудио-команды и спектрограмма
// канала `/ws/ui`. До GCY3.7 это были ветки диспетчера хоста MindWave (`MindWaveCore/server/ui-ws-handler.ts`,
// редакция d44e578: спектрограмма `:65-133`, `:234-240`; закрытие `:135-150`; `audio_error` `:161-168`;
// статус на открытии `:209-211`; аудио-ветки `:286-326`, `:351-366`). Перенесены ДОСЛОВНО (GCY-D12);
// правки при переносе — только эти:
//   * тип сокета — `HostSocket` каркаса вместо `ServerWebSocket<UiSocketData>` хоста;
//   * контекст — `GnauralWsContext` (те же имена полей, что у прежнего `UiWsContext`, плюс
//     `emitTransportCommand`); глобальные карты сокетов — локальные переменные фабрики с теми же именами;
//   * `toJson` хоста → `JSON.stringify` (это он и был);
//   * ПЕРЕВОРОТ (GCY-D25): там, где ветки `audio_start`/`audio_stop` звали `releaseTempFile()` реплея
//     MindWave, модуль сообщает о команде транспорта подписчикам (`api.onTransportCommand`), — в том же
//     месте, синхронно, до действия; реплей хоста подписан на это сообщение;
//   * разбор и проверка формы — по заявке: каркас отдаёт модулю только заявленное (`isGnauralWsMessage`),
//     негодное и чужое — хосту (`invalid-json`, `invalid-message`, его типы).
// ЭЭГ-режимы со звуком — ветки хоста MindWave поверх публичного API модуля (GCY-D25).
//
// КОНТРАКТ С uitest: строка `[ui:ws] <type>` печатается ровно один раз на каждую аудио-команду, ДО действия,
// и не печатается для спектрограммы — по ней сценарии T-71…T-79, T-83 считают, что дошло до сервера.

import type { HostServerModuleWs, HostSocket } from "../../HostKitCore/server/start"
import { randomUUID } from "node:crypto"
import { isLoopbackAddress } from "../../HostKitCore/server/loopback"
import { resolveAllowedAudioFilePath } from "./audio-file-utils"
import type { RenderStatusControl } from "./audio-render"
import type { GnauralSession } from "./gnaural-session"
import { isSpectrogramClientMessage, isValidAudioBrowserMessage } from "./protocol"
import { createPageAbsenceWatch, type StartAbsenceClock } from "./page-absence"
import { projectIdentityKey } from "./project-store"
import type { RenderDemandControl, RenderPass } from "./render-pass"
import { SpectrogramAudioSource, type SpectrogramWavCacheFn } from "./spectrogram-audio-source"
import { SpectrogramSession, type AnalysisMemoryLimits, type SpectrogramSourceResolver } from "./spectrogram-session"
import { uiDiagAppend } from "./ui-diag-log"

/**
 * Команда транспорта, пришедшая от клиента по ws (GCY-D25): `audio_start` → `"start"`, `audio_stop` →
 * `"stop"`. Вызовы публичного API (`api.start`, `api.stop`) командами не считаются.
 */
export type GnauralTransportCommand = "start" | "stop"

/** Подписчики команд транспорта: одна реализация на модуль и на тесты, собирающие ws-часть отдельно. */
export interface TransportCommandHub {
  /** Сообщить подписчикам — синхронно, по порядку подписки; отказ подписчика не гасится. */
  readonly emit: (aCommand: GnauralTransportCommand) => void
  /** Подписка; возвращает отписку. */
  readonly subscribe: (aListener: (aCommand: GnauralTransportCommand) => void) => () => void
}

export const createTransportCommandHub = (): TransportCommandHub => {
  const listeners = new Set<(aCommand: GnauralTransportCommand) => void>()
  return {
    emit: (aCommand) => {
      for (const listener of listeners) {
        listener(aCommand)
      }
    },
    subscribe: (aListener) => {
      listeners.add(aListener)
      return () => {
        listeners.delete(aListener)
      }
    },
  }
}

/**
 * Заявка модуля на ws-сообщение (GCY3.7, каркас — `HostServerModuleWs.claims`): годная команда спектрограммы
 * или годная аудио-команда компонента. Проверяется ФОРМА, а не префикс: негодное `audio_*` и ЭЭГ-режимы
 * (протокол BodyMonitorCore) остаются хосту — на негодное он отвечает `invalid-message`, как и раньше.
 */
export const isGnauralWsMessage = (aValue: unknown): boolean =>
  isSpectrogramClientMessage(aValue) || isValidAudioBrowserMessage(aValue)

/** Что ws-части модуля даёт фабрика модуля (поля — прежнего `UiWsContext` хоста). */
export interface GnauralWsContext {
  readonly audioSession: GnauralSession
  // AC3.1 (audio-panel-cleanup): the allowed audio roots (fs-browser roots) replace the removed
  // presetsRoot as the file-access allow-list.
  readonly getAudioAccessRoots: () => Promise<readonly string[]>
  readonly scheduleWatcher: { watch(filePath: string): void; unwatch(filePath: string): void }
  // wave-spectrum-cache WC1.2 (WC-D4): the persistent (content-hash) disk render cache. Injected into
  // each socket's SpectrogramAudioSource so the WS spectrogram/waveform path reuses cached WAVs across
  // reloads/restarts instead of re-rendering to OS temp on every open.
  readonly spectrogramWavCache: SpectrogramWavCacheFn
  // editor-tabs ET4.3 (ET-D8): учёт спроса вкладок в едином пропуске рендера (приоритет фоновой вкладки, обрыв
  // брошенного). Нет — спрос не учитывается и каждый рендер идёт как у проигрывателя (контексты, собранные
  // вручную в тестах хоста).
  readonly renderDemand?: RenderDemandControl
  // zero-anchor-chunks ZAC-D7 (F-0133): тот же пропуск для рендера КУСКОВ графика (заплатка, прогрев). Нет — кусок
  // запускает движок напрямую, как до ZAC2.1.
  readonly chunkRenderPass?: Pick<RenderPass, "renderOnce">
  // score-levels-wait SLW-D15, D18: команды единого диалога зависших рендеров и снимок их состояния (открытие сокета).
  // Нет — команды принимаются и ничего не делают, снимка нет (контексты, собранные вручную в тестах хоста).
  readonly renderStatus?: RenderStatusControl
  // wave-spectrum-cache WC2.3 (WC-D5/WC-D6): directory for the worker's persistent coarse-tile disk
  // cache; passed to each SpectrogramSession so re-opens serve the coarse overview from disk.
  readonly spectrogramTileCacheDir: string
  // incremental-resynth IR9.4: directory for the persistent cache of synthesized edit chunks, so an
  // undo/redo or a re-entered value reuses the synthesis instead of paying for it again.
  readonly spectrogramChunkCacheDir: string
  // LGT-D5 (F-0104): this PROCESS's directory for chunks being synthesized, beside the chunk cache;
  // absent = the OS temp dir (tests that build the context by hand; the module always passes it).
  readonly spectrogramChunkTempDir?: string
  // voice-mute-graph-sync VM1.1: the project's voice mute state for a source (PR2.4 made mute project
  // data). Supplied by the host so GnauralCore stays unaware of projects.
  readonly projectVoiceMuteMap: (aFilePath: string) => Promise<ReadonlyMap<number, boolean>>
  /** project-temp-files PTF1.2: папка проекта под рабочие копии расписания; null — проекта ещё нет. */
  readonly projectTempDir: (aFilePath: string) => Promise<string | null>
  /** new-project NP2.5 (NP-D20): длительность для расписания БЕЗ собственного конца — значение
   *  `--fallback-duration`. Хранится сервером (умолчания клиентских Настроек, NP-D16); null — их
   *  ещё не присылали, и тогда движок откажет явной ошибкой вместо пустого wav. */
  readonly fallbackDurationSec: () => number | null
  /** analysis-memory AMS1.2 (AMS-D2): пределы памяти анализов из настроек компонента — сессия спрашивает их в
   *  момент вытеснения, без перезапуска. Нет — умолчания сессии (контексты, собранные вручную в тестах хоста). */
  readonly analysisMemory?: () => AnalysisMemoryLimits
  /** F-0186: часы ожидания страницы (`page-absence.ts`); нет — настоящие. Подменяют тесты. */
  readonly startPageAbsenceClock?: StartAbsenceClock
  /** GCY3.7 (GCY-D25): сообщить подписчикам о команде транспорта — на месте прежнего `releaseTempFile()`. */
  readonly emitTransportCommand: (aCommand: GnauralTransportCommand) => void
}

/** ws-часть модуля для каркаса: заявка, открытие, сообщение, закрытие. */
export interface GnauralWsHandler extends HostServerModuleWs {
  readonly claims: (aMessage: unknown) => boolean
  readonly open: (aSocket: HostSocket) => void
  readonly message: (aSocket: HostSocket, aText: string) => Promise<void>
  readonly close: (aSocket: HostSocket) => void
  /**
   * LGT-D6 (F-0104): штатный выход — закрыть сессии спектрограммы ВСЕХ открытых сокетов и дождаться их
   * уборки (временные куски заплаток); новых сессий после этого не заводится. Зовёт `dispose` модуля.
   */
  readonly disposeSpectrogramSessions: () => Promise<void>
  /**
   * ET1.1: отпустить у ВСЕХ сокетов каждый наблюдаемый путь, совпадающий с `aOldPath` по идентичности проекта
   * (`projectIdentityKey`, регистр расходится штатно). Зовёт хук переименования проекта модуля — наблюдатель
   * на файле держит хэндл, и на Windows rename падает EPERM/EBUSY. Остальные пути сокетов не трогает.
   */
  readonly releaseScheduleWatchers: (aOldPath: string) => void
}

export const createGnauralWsHandler = (aContext: GnauralWsContext): GnauralWsHandler => {
  // ET1.1 (ET-D23): сокет может наблюдать НЕСКОЛЬКО файлов (вкладки редактора). Множество, а не список:
  // повторная подписка на тот же литеральный путь не должна удваивать счёт ссылок вотчера
  // (он считает по строке буквально), иначе одно закрытие не снимет наблюдение.
  const socketWatchedPaths = new Map<HostSocket, Set<string>>()

  const unwatchSocketPath = (aSocket: HostSocket, aPath: string): void => {
    const paths = socketWatchedPaths.get(aSocket)
    if (paths === undefined || !paths.delete(aPath)) {
      return
    }
    aContext.scheduleWatcher.unwatch(aPath)
    if (paths.size === 0) {
      socketWatchedPaths.delete(aSocket)
    }
  }

  // F-0186: страницы закрыты, и ни одна не вернулась — то же, что «Стоп» с последней из них, включая сообщение подписчикам
  // (временный файл реплея MindWave). Пауза остаётся: её не слышно, и место в ней ещё пригодится.
  const pageAbsence = createPageAbsenceWatch<HostSocket>(() => {
    const { transportState } = aContext.audioSession.getStatus()
    if (transportState !== "playing" && transportState !== "loading") return
    console.log("[audio] все страницы закрыты — воспроизведение остановлено")
    try {
      aContext.emitTransportCommand("stop")
    } catch (error) {
      // Отвечать некому, а звук остановить всё равно надо.
      console.error("[audio] подписчик команды stop отказал:", error)
    }
    aContext.audioSession.stop()
  }, aContext.startPageAbsenceClock)

  const socketSpectrogram = new Map<HostSocket, SpectrogramSession>()
  let spectrogramShutDown = false

  const getSpectrogramSession = (
    aSocket: HostSocket,
    aContext: GnauralWsContext,
  ): SpectrogramSession => {
    let session = socketSpectrogram.get(aSocket)
    if (session === undefined) {
      const resolveSource: SpectrogramSourceResolver = async (aRequest) => {
        const requestedPath = aRequest.filePath
        if (requestedPath === undefined || requestedPath === "") {
          throw new Error("spectrogram:open requires a filePath")
        }
        // AC3.2 (Q2=b): the spectrogram reads whole-machine files (fs-browser roots), so gate it to
        // loopback callers like the byte-serving HTTP endpoints and the fs-browser itself (FB-D2).
        if (!isLoopbackAddress(aSocket.data.clientIp)) {
          throw new Error("spectrogram access is restricted to same-machine (loopback) callers")
        }
        const resolved = resolveAllowedAudioFilePath(requestedPath, await aContext.getAudioAccessRoots())
        if (resolved === null) {
          throw new Error("audio file is not allowed or has an unsupported type")
        }
        return { filePath: resolved.filePath, fileKind: resolved.fileKind }
      }
      // wave-spectrum-cache WC1.2/WC2.3: give this socket's audio source the persistent disk render
      // cache, and the session the worker's coarse-tile cache directory.
      // IR7.2: server-side timings land in the SAME trail as the client's, so one Save reads as one
      // ordered story instead of two logs that have to be aligned by hand.
      const diag = (aLine: string): void => {
        uiDiagAppend([`${new Date().toISOString()} server | ${aLine}`])
      }
      const audioSource = new SpectrogramAudioSource({
        wavCache: aContext.spectrogramWavCache,
        // ET4.3 (ET-D8): источник один на сокет — он и есть владелец спросов вкладки этого сокета в едином пропуске.
        ...(aContext.renderDemand === undefined ? {} : { renderDemand: { control: aContext.renderDemand, owner: randomUUID() } }),
        // ZAC-D7: и куски графика этого сокета — через единый пропуск, с тем же спросом вкладки.
        ...(aContext.chunkRenderPass === undefined ? {} : { renderPass: aContext.chunkRenderPass }),
        // voice-mute-graph-sync VM1.1: the graphs must read the SAME mute state playback reads. Voice
        // mute is project data since PR2.4, so the file's own <voice_mute> tags are stale — and the
        // spectrogram path was the one place still trusting them.
        projectMuteMap: aContext.projectVoiceMuteMap,
        // PTF2.1 (владелец 2026-08-10): рабочая копия расписания уезжает в папку проекта, ссылки в ней
        // переписываются в абсолютные — в папке владельца рядом с .gnaural больше ничего не появляется.
        projectTempDir: aContext.projectTempDir,
        // new-project NP2.5 (NP-D20): расписание без собственного конца рендерится на длительность из
        // Настроек. Инъекция по той же причине, что и две строки выше: значение знает хост.
        fallbackDurationSec: aContext.fallbackDurationSec,
        // JF8.1: the same trail, one line per acquire — the file mtime and fingerprint a picture was
        // actually drawn from. The session's own lines say WHEN it rendered; this says FROM WHAT.
        diag,
      })
      session = new SpectrogramSession({
        resolveSource,
        audioSource,
        tileCacheDir: aContext.spectrogramTileCacheDir,
        chunkCacheDir: aContext.spectrogramChunkCacheDir,
        chunkTempDir: aContext.spectrogramChunkTempDir,
        diag,
        ...(aContext.analysisMemory === undefined ? {} : { analysisMemory: aContext.analysisMemory }),
        // SA3.1 (F-0032): состояние подготовки звука едет ЭТОМУ сокету — оно пер-сессионное, как и
        // сама подготовка. Сокет мог закрыться раньше сессии; отказ отправки глотается — состояние
        // остаётся в следе, как раньше.
        onSoundPrep: (aMessage) => {
          try {
            aSocket.send(JSON.stringify(aMessage))
          } catch {
            // ignore: closed socket
          }
        },
      })
      socketSpectrogram.set(aSocket, session)
    }
    return session
  }

  const handleUiClose = (
    aSocket: HostSocket,
    aContext: GnauralWsContext,
  ): void => {
    pageAbsence.closed(aSocket)
    for (const watchedPath of [...(socketWatchedPaths.get(aSocket) ?? [])]) {
      unwatchSocketPath(aSocket, watchedPath)
    }

    const spectrogram = socketSpectrogram.get(aSocket)
    if (spectrogram !== undefined) {
      socketSpectrogram.delete(aSocket)
      void spectrogram.dispose()
    }
  }

  const sendAudioError = (aSocket: HostSocket, aMessage: string): void => {
    aSocket.send(
      JSON.stringify({
        type: "audio_error",
        message: aMessage,
      })
    )
  }

  // Статус движка на КАЖДОЕ открытие сокета: клиент ждёт его, чтобы знать состояние движка в этом
  // подключении (SLS-D2, `GnauralCore/ui/stores/audio.ts`). Порядок у MindWave — после `bodymonitor_status`
  // и до снимков реплея (порядок модулей в каркасе, GCY3.7 O2).
  const handleUiOpen = (aSocket: HostSocket, aContext: GnauralWsContext): void => {
    pageAbsence.opened(aSocket)
    aSocket.send(
      JSON.stringify(aContext.audioSession.getStatus())
    )
    // SLW-D15: снимок зависших и остановленных рендеров — после `audio_status`, до снимков реплея MindWave (GCY-D12:
    // порядок модулей в каркасе). Нет состояний — ни одного сообщения: порядок открытия прежний байт в байт.
    for (const event of aContext.renderStatus?.snapshot() ?? []) {
      aSocket.send(JSON.stringify(event))
    }
  }

  const handleUiMessage = async (
    aSocket: HostSocket,
    aMessage: string,
    aContext: GnauralWsContext,
  ): Promise<void> => {
    // Каркас отдаёт сюда только заявленное (`isGnauralWsMessage` на разобранном JSON), так что обе ранние
    // ветки ниже недостижимы; они — сужение типа и защита от прямого вызова мимо каркаса.
    let parsed: unknown
    try {
      parsed = JSON.parse(aMessage)
    } catch {
      return
    }

    pageAbsence.spoke(aSocket)

    if (isSpectrogramClientMessage(parsed)) {
      // LGT-D6: процесс выходит — сессия, заведённая сейчас, пережила бы уборку и оставила бы свои куски.
      if (spectrogramShutDown) return
      // solo-render-demand SRD-D4 (F-0130): отмена открытия — мимо очереди и без ответа; сессию ради неё не заводим
      // (без сессии нет и открытий в полёте).
      if (parsed.type === "spectrogram:cancel-open") {
        socketSpectrogram.get(aSocket)?.cancelOpen(parsed.requestId)
        return
      }
      const session = getSpectrogramSession(aSocket, aContext)
      const response = await session.handle(parsed)
      // Spectrogram messages are their own (additive) protocol, outside ServerEvent.
      aSocket.send(JSON.stringify(response))
      return
    }

    if (!isValidAudioBrowserMessage(parsed)) {
      return
    }

    console.log(`[ui:ws] ${parsed.type}`)

    if (parsed.type === "audio_page_closing") {
      pageAbsence.closing(aSocket)
      return
    }

    try {
      // ПЕРЕВОРОТ GCY3.7 (GCY-D25) поверх RTC3.1 (RTC-D2), починка F-0044. Временный файл реплея хоста
      // MindWave отпускается, когда воспроизведение прекращено ЛЮБЫМ способом: Стоп и запуск другого файла.
      // До GCY3.7 эти ветки звали `releaseTempFile()` реплея сами; теперь модуль сообщает о команде
      // транспорта (`emitTransportCommand` → подписчики `api.onTransportCommand`), а реплей хоста подписан
      // на неё (`MindWaveCore/server/replay-audio-control.ts`). Сообщение — ровно там, где стоял вызов:
      // первой строкой ветки, синхронно, до `beginStart`/`stop`. Это сообщение о КОМАНДЕ, а не подписка
      // на `audio_status`: статусы приходят асинхронно и уже после смены поколения, и событийный снос
      // пришлось бы оборонять от гонки «поздний статус старого поколения сносит файл нового реплея».
      // Почему подъём поколения реплея не убивает его СЛЕДУЮЩИЙ законный запуск (риск 2 плана RTC):
      // тот снимает свой токен внутри start(), уже после подъёма. Заперто replay-temp-cleanup.test.ts.
      if (parsed.type === "audio_start") {
        aContext.emitTransportCommand("start")
        // F-0042, ПУТЬ 5: снимок поколения — СИНХРОННО, до единственного здесь `await` за корнями
        // доступа. Он и есть окно: getAudioAccessRoots() зовёт listRoots(), а тот делает stat по
        // всем 26 буквам дисков и платит за самую медленную — одна подключённая недоступная
        // сетевая буква растягивает окно с долей миллисекунды до секунд (SMB-таймаут).
        const startToken = aContext.audioSession.beginStart()
        await aContext.audioSession.start(
          parsed.filePath,
          await aContext.getAudioAccessRoots(),
          startToken,
          // ET-D20: старт по `audio_start` клиента — пользовательский (получит вкладку редактора).
          "client",
          // ET3.4 (ET-D3): Пуск во вкладке — с её локального плейхеда.
          parsed.startSec,
        )
        return
      }

      if (parsed.type === "audio_stop") {
        aContext.emitTransportCommand("stop")
        aContext.audioSession.stop()
        return
      }

      if (parsed.type === "audio_pause") {
        aContext.audioSession.pause()
        return
      }

      if (parsed.type === "audio_resume") {
        aContext.audioSession.resume()
        return
      }

      if (parsed.type === "audio_seek") {
        aContext.audioSession.seek(parsed.positionSec)
        return
      }

      if (parsed.type === "audio_set_volume") {
        aContext.audioSession.setVolume(parsed.left, parsed.right)
        return
      }

      if (parsed.type === "audio_subscribe_schedule") {
        // ET1.1 (ET-D23): путь ДОБАВЛЯЕТСЯ к наблюдаемым сокетом, а не заменяет прежний. `null` — «снять все
        // подписки этого сокета»: форма осталась годной (её держит корпус замка гардов MindWave и зовёт
        // страница при размонтировании), её смысл теперь — полный сброс.
        if (parsed.filePath === null) {
          for (const watchedPath of [...(socketWatchedPaths.get(aSocket) ?? [])]) {
            unwatchSocketPath(aSocket, watchedPath)
          }
          return
        }
        let paths = socketWatchedPaths.get(aSocket)
        if (paths === undefined) {
          paths = new Set<string>()
          socketWatchedPaths.set(aSocket, paths)
        }
        if (!paths.has(parsed.filePath)) {
          aContext.scheduleWatcher.watch(parsed.filePath)
          paths.add(parsed.filePath)
        }
        return
      }

      if (parsed.type === "audio_unsubscribe_schedule") {
        unwatchSocketPath(aSocket, parsed.filePath)
        return
      }

      // SLW-D15: «Остановить всё» / «Запустить снова» единого диалога зависших рендеров.
      if (parsed.type === "render_stop_all") {
        aContext.renderStatus?.stopAll()
        return
      }

      if (parsed.type === "render_restart_all") {
        aContext.renderStatus?.restartAll()
        return
      }

      // SLW-D18: «Перерисовать всё» активного файла — путь проходит ту же проверку корней доступа, что и открытие.
      if (parsed.type === "render_redraw") {
        const resolved = resolveAllowedAudioFilePath(parsed.filePath, await aContext.getAudioAccessRoots())
        if (resolved === null) {
          throw new Error("audio file is not allowed or has an unsupported type")
        }
        await aContext.renderStatus?.redraw(resolved.filePath)
        return
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Audio command failed"
      sendAudioError(aSocket, message)
    }
  }

  return {
    claims: isGnauralWsMessage,
    open: (aSocket) => handleUiOpen(aSocket, aContext),
    message: (aSocket, aText) => handleUiMessage(aSocket, aText, aContext),
    close: (aSocket) => handleUiClose(aSocket, aContext),
    releaseScheduleWatchers: (aOldPath) => {
      const oldKey = projectIdentityKey(aOldPath)
      for (const [socket, paths] of [...socketWatchedPaths]) {
        for (const watchedPath of [...paths]) {
          if (projectIdentityKey(watchedPath) === oldKey) {
            unwatchSocketPath(socket, watchedPath)
          }
        }
      }
    },
    disposeSpectrogramSessions: async () => {
      spectrogramShutDown = true
      const sessions = [...socketSpectrogram.values()]
      socketSpectrogram.clear()
      await Promise.all(sessions.map((aSession) => aSession.dispose().catch(() => undefined)))
    },
  }
}
