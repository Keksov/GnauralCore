// GCY3.6 (план gnauralcity, GCY-D25, шаг 6b): СЕРВЕРНЫЙ МОДУЛЬ АУДИО-КОМПОНЕНТА — `createGnauralServerModule`.
//
// Хост (MindWave, затем Gnauralcity — GCY3.8) монтирует его в каркас HostKitCore (`startHostServer`,
// GCY-D29) рядом со своими модулями. Модуль держит всё, что до GCY3.6 было аудио-частью
// `MindWaveCore/server/server.ts` (редакция 45b7899): настройки компонента и корень данных, стор
// проектов и журнал версий, кэш звука и его чистку, корни доступа, сессию движка и обработчик её
// событий, вотчер расписания, файловый браузер, журнальный след, HTTP-ручки (`server-routes.ts`, `routes/`),
// конвейер рендера (`audio-render.ts`) и дамп (`schedule-dump.ts`), уборку при останове. Блоки
// перенесены ДОСЛОВНО (GCY-D12); из бывших переменных модуля хоста здесь — локальные переменные
// фабрики с ТЕМИ ЖЕ именами.
//
// ЧТО ДАЁТ ХОСТ (GCY-D25, GCY-D26, GCY-D27): каталог рантайма, каталог диагностики, имя корня данных,
// заборчик записи, признак DEV, функцию публикации в ws-канал и — по GCY-D24 — хранилище настроек,
// которое MindWave уже перенёс из своей базы (без него модуль заводит своё в каталоге рантайма).
// ЧТО ВОЗВРАЩАЕТ: модуль каркаса (`name`, `fetch`, `dispose` и с GCY3.7 — `ws`: заявка на свои типы
// ws-сообщений, аудио-команды и спектрограмма, статус на открытии, уборка на закрытии — `server-ws.ts`),
// публичный API (`api`, с GCY3.7 — и подписка на команды транспорта `onTransportCommand`), адрес файлового
// браузера и фоновые задачи, которые хост запускает после старта сервера. Временный мост к ws-диспетчеру
// хоста (`bridge`, GCY3.6) удалён в GCY3.7: хосту хватает публичного API.
//
// ПОРЯДОК В ФАБРИКЕ — прежний порядок верхнего уровня `server.ts`: каталог диагностики раньше любой
// записи в лог; настройки (уже перенесённые хостом) раньше корня кэша, который считается один раз;
// сессия раньше ручек (ручки получают её значением). `sessionWatchedPath` — одна переменная на
// обработчик событий сессии и хук rename, как была одна переменная модуля хоста.
//
// Без побочных эффектов при ИМПОРТЕ: всё происходит при вызове фабрики (сервер файлового браузера на
// 127.0.0.1:0 поднимается здесь же, как поднимался при загрузке `server.ts`).

import { rm, stat } from "node:fs/promises"
import { basename, join } from "node:path"

import { errorResponse, jsonResponse } from "../../HostKitCore/server/http"
import { isLoopbackAddress } from "../../HostKitCore/server/loopback"
import type { HostServerModule } from "../../HostKitCore/server/start"
import { AudioCacheManifest, pruneDirectoryToBudget } from "./audio-cache-manifest"
import { createAudioRenderer } from "./audio-render"
import { createClipSummaryService } from "./clip-summary"
import { createSoloLevelsService } from "./solo-levels"
import { SpectrogramAudioSource } from "./spectrogram-audio-source"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import { createFsProviderRegistry } from "./fs-browser-provider"
import { createLocalFsProvider } from "./fs-browser-local"
import { startFsBrowserServer, type FsBrowserServer } from "./fs-browser-server"
import { createGnauralEditorStore } from "./gnaural-editor-store"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { createGnauralSession, type GnauralSession } from "./gnaural-session"
import { createGnauralSettingsStore, readAnalysisMemoryLimits, type GnauralSettingsStore } from "./gnaural-settings"
import type { AnalysisMemoryLimits } from "./spectrogram-session"
import { checkNewProjectDefaults } from "./noname-template"
import { configurePackagedBinDir } from "./packaged-binaries"
import { currentProcessTag, reapDeadProcessDirs } from "./process-identity"
import { createProjectStore, defaultUserDataRoot, projectIdentityKey, resolveProjectLogDir } from "./project-store"
import { parseVoiceStates, publishLoadedScheduleOnce, voiceMuteItemsByIndex, voiceMuteMapFrom, type ProjectVoiceState } from "./project-voice-state"
import { createScheduleDumper } from "./schedule-dump"
import { createScheduleWatcher } from "./schedule-watcher"
import { requestPathSegments } from "./routes/route-kit"
import { createGnauralApiHandler } from "./server-routes"
import { createGnauralWsHandler, createTransportCommandHub, type GnauralTransportCommand, type GnauralWsHandler } from "./server-ws"
import { checkSpectrogramWorkerHealth } from "./spectrogram-bridge"
import { configureUiDiag, uiDiagAppend } from "./ui-diag-log"
import { createUiProfileStore } from "./ui-profile-store"
import { createUiViewSwitch } from "./ui-view-switch"
import { armEventLoopLagProbe } from "./undo-log-perf-log"
import { createVersionLogStore } from "./version-log-store"
import type { AudioScheduleLoadedEvent, AudioServerEvent } from "./protocol"

/** Что модуль получает от хоста (GCY-D25). */
export interface GnauralServerHost {
  /** Каталог рантайма хоста (GCY-D26): там `var/gnaural-settings.json`, если хост не дал своё хранилище. */
  readonly runtimeDir: string
  /** Каталог диагностических логов (`ui-diag.log`, `fs-browser.log`, `undo-log-perf.log`; GCY-D26). */
  readonly diagnosticsDir: string
  /** GRL2.4: the detailed trail (`ui-diag.log`) is written only when the user asks for it in the menu; none — always. */
  readonly trailOnRequest?: boolean
  /** The folder of the programs of an installed package (packaged-binaries.ts); none — a workspace. */
  readonly binDir?: string
  /**
   * The port of the loopback file-browse server; none — any free one. The browser is told the address by /api/fs/info
   * and goes there itself, so a client on another machine (ssh -L, linux-macos LMX-D25) needs a port known beforehand,
   * the same on both ends.
   */
  readonly fsBrowserPort?: number
  /** Имя корня пользовательских данных (GCY-D27): MindWave — `KKSoundCore`. */
  readonly userDataRootName: string
  /** The user-data root while the settings name none, a full path; none — the system's folder by `userDataRootName`. */
  readonly defaultUserDataRoot?: string
  /** The view profile a new installation starts with, a full path (ui-profiles UIP-D9); none — this host has no such file. */
  readonly defaultUiProfilePath?: string | undefined
  /** UIP-D17: saving the default view rewrites that file; otherwise it goes to the user's data and stands over the file. */
  readonly isDefaultUiProfileSavedInPlace?: boolean
  /** Заборчик записи песочницы (`""` — нет; хосты читают его из `HK_WRITE_FENCE`, GCY-D38). */
  readonly writeFenceRoot: string
  /** Дев-режим: журнальный след сервера горит безусловно (AGENTS.md, «Журнальный след»). */
  readonly dev: boolean
  /** Публикация текста события во ws-канал оболочки (тему `"ui"`). Зовётся только после старта сервера. */
  readonly publish: (aText: string) => void
  /** GCY-D24: хранилище настроек, уже перенесённое хостом; без него модуль заводит своё в `runtimeDir`. */
  readonly settings?: GnauralSettingsStore
}

/** Публичный API звука для хоста (GCY-D25): ЭЭГ-режимы, replay и архив MindWave — поверх него. */
export interface GnauralServerApi {
  readonly beginStart: () => number
  readonly start: (aFilePath: string, aAllowedRoots?: readonly string[], aStartToken?: number) => Promise<void>
  readonly stop: () => void
  readonly pause: () => void
  readonly resume: () => void
  readonly seek: (aPositionSec: number) => void
  readonly getStatus: GnauralSession["getStatus"]
  readonly getLoadedSchedule: GnauralSession["getLoadedSchedule"]
  readonly getLoadedScheduleStartedAtMs: GnauralSession["getLoadedScheduleStartedAtMs"]
  /** Корни, разрешённые движку и ручкам к чтению: заборчик песочницы или корни файлового браузера. */
  readonly getAccessRoots: () => Promise<readonly string[]>
  /**
   * Подписка на загрузку расписания движком: слушатель получает СЫРОЕ событие движка синхронно, первым
   * делом обработки — до смены вотчера и до публикации события клиентам. Отказ слушателя не гасится.
   * Возвращает отписку.
   */
  readonly onScheduleLoaded: (aListener: (aEvent: AudioScheduleLoadedEvent) => void) => () => void
  /**
   * GCY3.7 (GCY-D25): подписка на команды транспорта, пришедшие от клиента по ws (`audio_start` →
   * `"start"`, `audio_stop` → `"stop"`; вызовы этого API — не команды). Слушатель зовётся синхронно,
   * первой строкой ветки — после строки `[ui:ws]` и ДО `beginStart`/`stop`; отказ слушателя не гасится
   * (уходит клиенту `audio_error`, команда не исполняется). У MindWave подписан реплей: временный файл
   * реплея отпускается, когда воспроизведение прекращено любым способом (F-0044). Возвращает отписку.
   */
  readonly onTransportCommand: (aListener: (aCommand: GnauralTransportCommand) => void) => () => void
}

export type { GnauralTransportCommand }

export interface GnauralServerModule extends HostServerModule {
  readonly api: GnauralServerApi
  /** GCY3.7: ws-часть модуля (`server-ws.ts`) — заявка, открытие, сообщение, закрытие. */
  readonly ws: GnauralWsHandler
  /** Адрес loopback-сервера файлового браузера (для строки в консоли хоста). */
  readonly fsBrowserUrl: string
  /** Фоновые задачи после старта сервера: чистка кэша тайлов и чанков по бюджету и проверка воркера спектра. */
  readonly startBackgroundTasks: () => void
}

export const createGnauralServerModule = (aHost: GnauralServerHost): GnauralServerModule => {
  const { runtimeDir, writeFenceRoot, publish } = aHost
  const IS_DEV = aHost.dev
  const resolveDefaultUserDataRoot = (): string => aHost.defaultUserDataRoot ?? defaultUserDataRoot(aHost.userDataRootName)

  // GCY-D26: каталог диагностических логов — параметр хоста; до любой записи в лог и до пробы лага ниже
  // (без него первая запись — отказ, GnauralCore/server/diagnostics-dir.ts).
  configureDiagnosticsDir(aHost.diagnosticsDir)

  // Before anything asks where the engine or the worker is.
  configurePackagedBinDir(aHost.binDir ?? null)

  // undo-log perf investigation (2026-07-22): catch the process's event loop being blocked by
  // something other than the undo-log code itself (see undo-log-perf-log.ts).
  armEventLoopLagProbe()

  const { gnauralCwd, gnauralExePath } = resolveGnauralExecutablePath()
  const gnauralEditorStore = createGnauralEditorStore(runtimeDir)
  // GCY-D24: хранилище настроек компонента — от хоста (MindWave переносит в него свою базу ДО этого
  // вызова), иначе своё в каталоге рантайма.
  const gnauralSettings = aHost.settings ?? createGnauralSettingsStore({ runtimeDir, checkNewProjectDefaults })

  // A broken settings file is reported by the routes that need it; the trail just stays off.
  const savedTrailChoice = (): boolean => {
    try {
      return gnauralSettings.getDetailedTrail()
    } catch {
      return false
    }
  }
  configureUiDiag(aHost.trailOnRequest === true ? { recording: savedTrailChoice() } : "always")

  // project-store PR1.4 (PR-D5/D6): per-file "Project" folders under the user-data root; the root is
  // re-resolved on every operation so a settings change needs no restart.
  const resolveEffectiveUserDataRoot = (): string => {
    const configured = gnauralSettings.getProjectSettings().userDataRoot
    return configured !== "" ? configured : resolveDefaultUserDataRoot()
  }

  // --- new-project NP2.5 (NP-D20): умолчания нового проекта на сервере -----------------------------
  //
  // Допущение NP-D20: сервер ХРАНИТ умолчания, присланные клиентом (NP-D16), — не чтобы иметь своё
  // мнение о новом проекте, а чтобы было чем подставить `--fallback-duration` в рендер расписания,
  // у которого нет собственного конца. Живое воспроизведение такого расписания идёт до остановки, а
  // `-o` без флага отказывает с явной ошибкой (NP-D19); длительность берётся из Настроек «Новый
  // проект», и другого места, где она на сервере известна, нет.
  //
  // Хранилище — поле файла настроек компонента рядом с корнем данных (GCY3.4, GCY-D24; до него — строка
  // `app_settings` базы журнала), а не поле в памяти: рендер бывает раньше первого сообщения клиента
  // (AppCore поднимает сервер, окно ещё грузится), и значение обязано переживать перезапуск процесса.
  //
  // Спрашивается на КАЖДЫЙ вызов, как и корень данных выше: это чтение крошечного файла, а отдельный
  // кэш в памяти был бы вторым источником правды, который обязан помнить про каждую ручку записи.
  // Ровно то расхождение, из-за которого NP-D16 и написано.
  const fallbackDurationSec = (): number | null => gnauralSettings.getNewProjectDefaults()?.durationSec ?? null

  // analysis-memory AMS1.2 (F-0131, AMS-D2): пределы памяти анализов спектра — тоже из файла настроек и тоже на
  // каждый вызов (сессия спрашивает в момент вытеснения): смена в Настройках действует без перезапуска. Битый
  // файл здесь бросает — сессия тогда берёт свои умолчания (memoryLimits), вытеснение не останавливается.
  const analysisMemory = (): AnalysisMemoryLimits => readAnalysisMemoryLimits(gnauralSettings)

  // GCY3.6 (6a): хвост argv `-o` (renderFallbackDurationArgs, NP-D19) — внутри конвейера рендера,
  // GnauralCore/server/audio-render.ts; длительность он берёт отсюда, зависимостью fallbackDurationSec.

  /** NP-D20: запомнить присланные клиентом умолчания. ОДНА запись на все ручки, которые их приносят
   *  (`PUT /api/new-project-defaults`, `create-default`, `reset-default`), — вторая копия этой строки
   *  и была бы тем местом, где хранимое разъедется с тем, из чего собран noname. Возвращает результат
   *  проверки формы: ручке хранения он нужен для 400, а create/reset отвечают своим отказом из стора. */
  const rememberNewProjectDefaults = (aValue: unknown): ReturnType<typeof checkNewProjectDefaults> => {
    const checked = checkNewProjectDefaults(aValue)
    if (checked.ok) {
      gnauralSettings.updateNewProjectDefaults(checked.defaults)
    }

    return checked
  }
  // undo-versioned-log VL3.1: the per-project append-only commit log (VL-D1/VL-D4). ONE instance
  // per process — project-store shares it for the export/import bundle (VL4.4), the routes below
  // use it directly; duplicating it would split the per-dir caches and write queues.
  const versionLogStore = createVersionLogStore()

  // ui-fuzz UF1.2 (UF-D4d): with HK_WRITE_FENCE set, source-file access (editor load/save,
  // voice-state patches — the write-through path) is confined to that root, so a fuzz run cannot
  // rewrite real .gnaural files; unset in normal operation. QF3 (F-0071): the same root fences the
  // other writes into the owner's file space — the project copy and rename (projectStore below) and
  // the file browser's «Создать папку» (localFsProvider) and the user-data root that PATCH
  // /api/project-settings may switch to — see write-fence.ts.
  // (значение — от хоста: aHost.writeFenceRoot)

  const projectStore = createProjectStore({ resolveUserDataRoot: resolveEffectiveUserDataRoot, versionLog: versionLogStore, writeFenceRoot })

  const uiProfiles = createUiProfileStore({
    resolveUserDataRoot: resolveEffectiveUserDataRoot,
    defaultProfilePath: aHost.defaultUiProfilePath,
    isDefaultSavedInPlace: aHost.isDefaultUiProfileSavedInPlace,
    writeFenceRoot,
  })
  const uiViewSwitch = createUiViewSwitch({ resolveUserDataRoot: resolveEffectiveUserDataRoot, projectStore })

  // JF4.2 (JF-D23): one project, one undo log. These routes used to take a `log` name and answer from
  // a second directory (`track-drafts/<name>/`) — the per-track editor's drafts, gone with phase D.
  const resolveUndoLogDir = async (aProjectId: string): Promise<string | null> => {
    const info = await projectStore.getProject(aProjectId)
    if (info === null) return null
    return resolveProjectLogDir(info.dir)
  }

  // wave-spectrum-cache WC1.5 (WC-D6, owner req 2026-07-19): all cache artifacts live under the common
  // cache root %LOCALAPPDATA%\KKSoundCore\cache (honouring a configured userDataRoot) instead of the
  // repo's server/tmp. Resolved once at startup — a root change takes effect on the next restart.
  const cacheRoot = join(resolveEffectiveUserDataRoot(), "cache")
  const audioConversionCacheDir = join(cacheRoot, "audio-conversion")
  const audioRenderCacheDir = join(cacheRoot, "audio-render")
  // wave-spectrum-cache WC2.3 (WC-D5/WC-D6): the worker's persistent coarse-tile disk cache lives here.
  const spectrogramTileCacheDir = join(cacheRoot, "spectrogram-overview")
  // incremental-resynth IR9.4: synthesized edit chunks, reusable across sessions (an undo, a redo, or
  // re-entering a value that was tried before). Identity is content, so a hit is exact.
  const spectrogramChunkCacheDir = join(cacheRoot, "spectrogram-chunks")
  // pcm-viz PCV1.1 (PCV-D3): сводки аудиофрагментов PCM-голосов (clip-summary.ts) — JSON по выходу движка.
  // В манифесте, как прочие: видны и чистятся в «Аудио-кэше».
  const clipSummaryCacheDir = join(cacheRoot, "clip-summary")
  // loopback-guard-patch-temp LGT-D5 (F-0104, QA-I81): chunks being synthesized live HERE, not in %TEMP%
  // — beside the chunk cache (same volume: publishing is a rename) and inside a directory of THIS process
  // (pid + creation time), so leftovers of a killed process are told apart from a live neighbour's on a
  // shared user-data root. Not a cache: absent from the manifest, never shown or cleared by the UI.
  const spectrogramChunkTempRoot = join(cacheRoot, "spectrogram-chunk-temp")
  const spectrogramChunkTempDir = join(spectrogramChunkTempRoot, currentProcessTag())
  // LGT-D7: смерть процесса (дев-наблюдатель убивает дерево по PID, сбой) не перехватить — то, что оставили
  // прошлые процессы, подбирает старт. Каталоги живых соседей на общем корне данных не трогаются.
  void reapDeadProcessDirs(spectrogramChunkTempRoot, currentProcessTag()).then(({ removed, failed }) => {
    if (removed.length > 0) {
      console.log(`[spectrogram-temp] removed ${removed.length} dir(s) of dead processes: ${removed.join(", ")}`)
    }
    if (failed.length > 0) {
      console.warn(`[spectrogram-temp] could not remove ${failed.length} dir(s) of dead processes: ${failed.join(", ")}`)
    }
  })
  // GT6.1 (owner req. 13, GT-D11): provenance manifest for the audio output cache (render + convert).
  // wave-spectrum-cache WC3.1: the spectrogram-overview tile cache is included so its size is reported
  // and it is removable via the Settings cache UI (its .tileblob files appear as "orphans" — no
  // per-source provenance, since the FPC worker writes them directly).
  const audioCacheManifest = new AudioCacheManifest(
    join(cacheRoot, "audio-cache-manifest.json"),
    [audioRenderCacheDir, audioConversionCacheDir, spectrogramTileCacheDir, spectrogramChunkCacheDir, clipSummaryCacheDir],
  )
  // wave-spectrum-cache WC3.1: automatic size cap on the tile cache (separate from the audio-render
  // cache so pruning never evicts a WAV the player still needs). Oldest .tileblob files are dropped
  // first; a wrong eviction only costs one recompute. Pruned at startup and on a light interval.
  // Поднят с 512 МБ до 1 ГБ по слову владельца (2026-08-18): на его дорожке каталог стоял ровно на
  // пределе — 516 МБ при бюджете 512 МБ, 1403 файла, — то есть чистка по старшинству шла непрерывно и
  // вымывала тайлы между сессиями быстрее, чем ими успевали воспользоваться. Один тайл общего вида на
  // 25-минутном файле весит ~0.5 МБ, и наборов у него несколько (масштаб, число бинов, набор соло).
  const SPECTROGRAM_TILE_CACHE_MAX_BYTES = 1024 * 1024 * 1024
  const SPECTROGRAM_TILE_CACHE_PRUNE_INTERVAL_MS = 10 * 60 * 1000
  // incremental-resynth IR9.4: synthesized edit chunks. A chunk is a WAV of the edited stretch, so
  // these are much larger than tiles (a 400 s stereo stretch is ~70 MB) but far fewer — one per
  // distinct (content, window). Kept on its own budget for the same reason the tile cache has one:
  // pruning here must never evict a WAV the player still needs.
  const SPECTROGRAM_CHUNK_CACHE_MAX_BYTES = 1024 * 1024 * 1024
  const pruneSpectrogramTileCache = async (): Promise<void> => {
    const { removed, freedBytes } = await pruneDirectoryToBudget(spectrogramTileCacheDir, SPECTROGRAM_TILE_CACHE_MAX_BYTES)
    if (removed > 0) {
      console.log(`[spectrogram-cache] pruned ${removed} tile(s), freed ${Math.round(freedBytes / 1024)} KiB`)
    }
    const chunks = await pruneDirectoryToBudget(spectrogramChunkCacheDir, SPECTROGRAM_CHUNK_CACHE_MAX_BYTES)
    if (chunks.removed > 0) {
      console.log(`[spectrogram-cache] pruned ${chunks.removed} chunk(s), freed ${Math.round(chunks.freedBytes / 1024 / 1024)} MiB`)
    }
  }

  // audio-panel-cleanup AC3.1/AC-D2: audio file access is gated on the fs-browser roots (the local
  // provider's roots = the whole machine) instead of the removed presetsRoot. The byte/analysis-serving
  // endpoints are additionally restricted to loopback (AC3.2/Q2=b), so this does NOT widen LAN exposure.
  const localFsProvider = createLocalFsProvider({ writeFenceRoot })
  // The fence (writeFenceRoot, declared next to projectStore above) as the audio access roots.
  const getAudioAccessRoots = async (): Promise<readonly string[]> =>
    writeFenceRoot !== ""
      ? [writeFenceRoot]
      : (await localFsProvider.listRoots()).map((aRoot) => aRoot.path)

  // project-temp-files PTF1.2 (владелец 2026-08-10): рабочие копии расписания живут в папке проекта.
  // Хост знает про проекты, GnauralCore — нет, поэтому резолвер инъектируется туда так же, как
  // projectVoiceMuteMap. null = проекта ещё нет: копия ляжет рядом с исходником, как раньше (PTF-D1).
  const projectTempDir = (aSourceFilePath: string): Promise<string | null> =>
    projectStore.resolveTempDir(aSourceFilePath)

  // project-store PR2.4 (owner req 9): voice colour/hidden/mute is project data. Renders must honour
  // the project's voiceState section — the file's own tags are stale after migration.
  //
  // voice-state-in-dump VSD2.1 (F-0037, QA-I44, VSD-D6): THE reader of the section on this side, and
  // the only one. Both the schedule dump the UI reads and the renders that produce the sound take
  // their voice state from here, so «дамп и рендер читают секцию одинаково» is a property of the code
  // rather than a promise two implementations make to each other. The rules themselves live in
  // project-voice-state.ts (pure, unit-tested); this function is only the IO.
  const projectVoiceStateMap = async (aSourceFilePath: string): Promise<Map<number, ProjectVoiceState>> => {
    try {
      const info = await projectStore.openProject(aSourceFilePath)
      return parseVoiceStates(await projectStore.getSection(info.id, "voiceState"))
    } catch {
      // no project / unreadable section -> no overrides
      return new Map<number, ProjectVoiceState>()
    }
  }

  /** The mute projection of the same section — what the renders key on (see voiceMuteMapFrom). */
  const projectVoiceMuteMap = async (aSourceFilePath: string): Promise<Map<number, boolean>> =>
    voiceMuteMapFrom(await projectVoiceStateMap(aSourceFilePath))

  // GCY3.6 (GCY-D25, шаг 6a): конвейер рендера WAV (ключ кэша с voiceMuteFingerprint, единый пропуск
  // F-0033, single-loop для спектра, полный экспорт и конвертация, ответ /api/audio/file) и дамп
  // расписания с проверкой кандидата переехали в компонент ДОСЛОВНО — GnauralCore/server/audio-render.ts
  // и schedule-dump.ts. Здесь только экземпляры: зависимости — те же переменные этого файла, что эти
  // функции видели раньше. Один экземпляр на процесс, как была одна карта rendersInFlight.
  const { spectrogramWavCache, createAudioFileResponse, renderDemand, chunkRenderPass, convertAudioFile, renderStatus } = createAudioRenderer({
    gnauralExePath,
    gnauralCwd,
    audioRenderCacheDir,
    audioConversionCacheDir,
    audioCacheManifest,
    projectVoiceMuteMap,
    projectTempDir,
    fallbackDurationSec,
    // score-levels-wait SLW-D15: состояние зависших рендеров — в ws-тему `"ui"` (публикация объявлена ниже, зовётся позже).
    publishRenderStatus: (aEvent) => publishAudioEvent(aEvent),
  })
  // pcm-viz PCV1.1 (PCV-D3): источник сводки клипа — декодер самого движка, тот же кэш конвертаций.
  const clipSummary = createClipSummaryService({
    cacheDir: clipSummaryCacheDir,
    manifest: audioCacheManifest,
    convert: (aSourcePath) => convertAudioFile(aSourcePath, "wav"),
  })
  // pcm-viz PCV3.3 (PCV-D21): уровни слоёв партитуры. Источник рендеров — свой экземпляр с теми же зависимостями,
  // что у источника сокета (server-ws.ts): общий дисковый кэш рендеров, глушение и временная папка проекта,
  // длительность из Настроек, — значит WAV набора голосов тот же, что у соло-волны того же набора.
  const soloLevelsSource = new SpectrogramAudioSource({
    wavCache: spectrogramWavCache,
    projectMuteMap: projectVoiceMuteMap,
    projectTempDir,
    fallbackDurationSec,
    // score-levels-wait SLW1.2 (F-0144): тот же след, что у источника сокета (server-ws.ts), с пометкой ручки —
    // строка `wav ОТРЕНДЕРЕН ЗАНОВО … ms=…` говорит, сколько шёл рендер набора, которого ждала партитура.
    diag: (aLine) => {
      uiDiagAppend([`${new Date().toISOString()} server | solo-levels | ${aLine}`])
    },
  })
  const soloLevels = createSoloLevelsService({
    // SLW-D9, D11: живой зритель (свежий опрос) и ход рендера — до единого пропуска.
    acquire: (aFilePath, aSoloVoiceIds, aOptions) => soloLevelsSource.acquire(aFilePath, "gnaural", aSoloVoiceIds, aOptions ?? {}),
    // SLW-D11: ключ работы без рендера — тот же адрес содержимого, что у `contentHash` рендера набора.
    workKey: async (aFilePath, aSoloVoiceIds) =>
      soloLevelsSource.gnauralContentHashFor(await soloLevelsSource.peekRenderInput(aFilePath, aSoloVoiceIds), aSoloVoiceIds),
    diag: (aLine) => {
      uiDiagAppend([`${new Date().toISOString()} server | ${aLine}`])
    },
  })
  const { dumpGnauralSchedule, validateGnauralCandidate } = createScheduleDumper({
    gnauralExePath,
    gnauralCwd,
    projectVoiceStateMap,
  })

  // GCY3.6: подписчики загрузки расписания (публичный API onScheduleLoaded).
  const scheduleLoadedListeners = new Set<(aEvent: AudioScheduleLoadedEvent) => void>()

  // GCY3.6 (GCY-D25): публикация — функцией хоста; текст тот же (toJson хоста = JSON.stringify).
  const publishAudioEvent = (aEvent: AudioServerEvent): void => {
    publish(JSON.stringify(aEvent))
  }

  // JF7.5 (owner 2026-08-02): the journal's SERVER-side trail, written into the same
  // var/ui-diag.log the client posts to, so an edit can be followed from the gesture to the file on
  // disk in ONE time-ordered file. Pure instrumentation; never throws into a request.
  // OFF since the owner accepted the fix chain live (2026-08-03). Flip together with its client twin
  // JOURNAL_DIAG_ENABLED (GnauralCore/ui/composables/journal-diag.ts) — one trail, two halves.
  // ON again 2026-08-04 (JF8.1): the graphs redraw twice after a point move; the server half of that
  // question is the file watcher answering our own write-through save.
  // OFF the same day — owner accepted JF8.2…JF8.4 live. The watcher line did its job: it showed that
  // the second reload is our own write coming back, and that it bumps no reload key.
  // ON again 2026-08-05 (QA finding F-0003): a voice was written to disk holding TWO concatenated
  // states of itself. The client half names the gesture; this half says which of those writes actually
  // reached the file and what the undo-log served back when the journal was rewound.
  // OFF again 2026-08-05 (JPI5.1) вместе с клиентской половиной — правило «инструментовку не оставлять
  // включённой» (AGENTS.md). Обратный флип — одна строка здесь и одна в journal-diag.ts.
  // ON again 2026-08-05 (JPI7.1): два новых симптома — после перезапуска последнее действие показано
  // отменённым, и откат к исходному состоянию восстановил не всё. Серверная половина нужна, чтобы
  // видеть, каким на самом деле пришёл ref head и что журнал отдал при переоткрытии.
  // OFF again 2026-08-05 (JPI7.2) вместе с клиентской половиной — владелец принял обе починки живьём.
  // ON again 2026-08-19 (JLR1.1, docs/journal-lag-repro): воспроизведение F-0024. В августовском следе
  // запрос, дошедший до сервера и зависший, был неотличим от не ушедшего с клиента — строка писалась
  // только ПОСЛЕ успешного append. Теперь у append есть строка на входе («append IN») и длительность на
  // выходе (JLR-D2). Клиентская половина оставлена включённой бессрочно словом владельца 2026-08-13;
  // эту половину выключит его же слово на JLR4.2.
  //
  // 2026-08-20, владелец (на вопрос, не пора ли выключить эту половину): «Серверный лог почисть, но не
  // выключай логирование, работы ещё много. Более того, в режиме DEV его нужно всегда включать
  // автоматически.» Отсюда ДВЕ части, и разделять их важно:
  //  * ручной выключатель ниже — прод (AppCore) и песочница uitest; сейчас ВКЛЮЧЁН, работа по журналу
  //    продолжается, и выключит его слово владельца, как было заведено;
  //  * в дев-режиме след включён БЕЗУСЛОВНО. Это не удобство, а страховка: за август эту пару флагов
  //    флипали восемь раз, и следующий, кто выключит ручной выключатель после своего разбора, больше
  //    не погасит след тому, кто в этот момент разрабатывает.
  // Правило зеркалится клиентской половиной (JOURNAL_DIAG_ENABLED через import.meta.env.DEV) — след
  // бесполезен половинами; оно же записано в AGENTS.md.
  const JOURNAL_SRV_DIAG_MANUAL = true
  const JOURNAL_SRV_DIAG_ENABLED = IS_DEV || JOURNAL_SRV_DIAG_MANUAL

  const journalSrvDiag = (aWhat: string, aFields: Record<string, string | number | boolean>): void => {
    if (!JOURNAL_SRV_DIAG_ENABLED) return
    const parts = Object.entries(aFields).map(([k, v]) => `${k}=${String(v)}`).join(" ")
    uiDiagAppend([`        srv [journal-srv] ${aWhat} ${parts}`])
  }

  const scheduleWatcher = createScheduleWatcher((filePath) => {
    // JF8.1: with write-through (JF-D2) this watcher fires on OUR OWN save, ~300 ms after the write,
    // and the client answers it with a SECOND schedule reload. That second wave is a prime suspect for
    // «сначала фрагмент, потом песочные часы и весь график целиком», so the trail has to say when the
    // watcher spoke and what the file looked like at that moment.
    void stat(filePath)
      .then((info) => journalSrvDiag("schedule watcher -> audio_schedule_changed", {
        file: basename(filePath),
        mtime: info.mtimeMs,
        bytes: info.size,
      }))
      .catch(() => undefined)
    publishAudioEvent({ type: "audio_schedule_changed", filePath })
  })

  let sessionWatchedPath: string | null = null

  // new-project NP2.3 (NP-D5): «это тот же файл?» для держателей старого пути. Сессия движка,
  // вотчер расписания и стор проектов получают путь из РАЗНЫХ рук (resolveAllowedAudioFilePath,
  // `loaded.file` от движка, тело запроса), и регистр у них расходится штатно. Сравнение идёт той же
  // свёрткой, какой стор считает идентичность проекта (PR-D2), — своего второго правила тут заводить
  // нельзя. Пустой/отсутствующий путь (сессия ничего не играет) — не совпадение.
  const isSameProjectPath = (aCandidate: string | undefined | null, aPath: string): boolean => {
    if (typeof aCandidate !== "string" || aCandidate.trim() === "") {
      return false
    }

    return projectIdentityKey(aCandidate) === projectIdentityKey(aPath)
  }

  let audioSessionDisposePromise: Promise<void> | null = null

  const gnauralSession = createGnauralSession(runtimeDir, {
    onEvent(aEvent) {
      if (aEvent.type === "audio_schedule_loaded") {
        // GCY3.6 (GCY-D25): подписчики загрузки расписания (у MindWave — архив сеансов, GCY-D24) — ПЕРВЫМИ,
        // синхронно и без try/catch: ровно там и так, как до GCY3.6 стояла запись в архив хоста. Их отказ
        // по-прежнему обрывает обработку события (смену вотчера и публикацию) — поведение не менялось.
        for (const listener of scheduleLoadedListeners) {
          listener(aEvent)
        }

        if (sessionWatchedPath !== null) {
          scheduleWatcher.unwatch(sessionWatchedPath)
        }
        sessionWatchedPath = aEvent.filePath
        scheduleWatcher.watch(sessionWatchedPath)

        // project-store PR2.4: the engine just loaded the file's own (possibly stale) tags. TWO things
        // follow from the project's voiceState, and VSD2.1 (F-0037, QA-I44) is that they are ONE read:
        //
        //   · the SOUND — mute is pushed into the live session by voice INDEX (dump order), only where
        //     it differs from what the file provided;
        //   · the PICTURE — this event carries a schedule, and the client caches it exactly like the
        //     REST dump (stores/audio.ts::handleScheduleLoaded). Publishing the engine's raw parse here
        //     re-opened the finding through a second door: pressing «пуск» blanked the toggle while the
        //     voice went on sounding muted. Measured by uitest/src/scenario-voice-state-play-door.ts.
        //
        // The publish therefore WAITS for the section — one file read — and goes out merged. It is the
        // only event whose publish is deferred; nothing downstream orders itself against it (the
        // «loaded» status is published by the session BEFORE this event, and the client's handler only
        // fills the schedule cache and the duration).
        // VSF1.1 (VSF-D2): порядок доставки — в publishLoadedScheduleOnce, и он там же заперт юнитами.
        // Здесь остаётся ввод-вывод: прочитать секцию (отказ чтения = пустая карта, дальше как без
        // воли проекта) и передать два действия — протолкнуть mute и опубликовать.
        //
        // VSF2.1 (VSF-D3): срока у этого чтения СОЗНАТЕЛЬНО нет, и вот чем это оплачено. Публикация
        // расписания ждёт двух вызовов ниже; измерено на секции размера корпуса (31 голос, 50 замеров,
        // probe-vsf21-section-cost): медиана 0.89 мс, p90 1.22 мс, худшее 2.99 мс. Очереди тут тоже
        // нет — getSection читает файл напрямую, queues.run стоит только у putSection, — так что за
        // чужой записью это чтение не встаёт. Срок в таких числах был бы подогнанной константой:
        // порога, который он охраняет, не существует. Если появится симптом «после пуска расписание
        // приходит с задержкой» — начинать надо с повторения этого замера, а не с добавления срока.
        const loadedSchedule = aEvent.schedule
        void projectVoiceStateMap(aEvent.filePath)
          .catch(() => new Map<number, ProjectVoiceState>())
          .then((states) => {
            publishLoadedScheduleOnce(
              loadedSchedule,
              states,
              (aStates) => {
                // new-project NP1.4 (NP-D17): само правило «id секции -> индекс ЭТОГО расписания»
                // уехало в project-voice-state (voiceMuteItemsByIndex) и заперто там юнитом на СДВИГ:
                // здесь остались ввод-вывод и проверка, что говорим о том же файле. Пока голоса не
                // добавляли и не удаляли, id и индекс совпадали; NP1.4 даёт редактору и то, и другое.
                if (gnauralSession.getStatus().filePath !== aEvent.filePath) {
                  return
                }
                for (const item of voiceMuteItemsByIndex(loadedSchedule.voices, aStates)) {
                  gnauralSession.setVoiceMute(item.voiceIndex, item.muted)
                }
              },
              (aSchedule) => publishAudioEvent({ ...aEvent, schedule: aSchedule }),
            )
          })
          // Досюда доходит только падение САМОЙ публикации: гасим, чтобы не было необработанного
          // отказа промиса, и НЕ публикуем повторно — вторая публикация и была бы находкой.
          .catch(() => undefined)
        // Публикация этого события уехала внутрь — общий хвост её продублировал бы.
        return
      }

      if (aEvent.type === "audio_status" && aEvent.transportState === "idle") {
        if (sessionWatchedPath !== null) {
          scheduleWatcher.unwatch(sessionWatchedPath)
          sessionWatchedPath = null
        }
      }

      publishAudioEvent(aEvent)
    },
  })

  // new-project NP2.3 (NP-D5): хук ручки rename (routes/projects.ts) — держатели СТАРОГО пути в этом
  // процессе отпускаются до первого `fs.rename`, иначе Windows отвечает EPERM/EBUSY.
  const beforeProjectRename = async (aOldPath: string): Promise<void> => {
    // Сессия движка держит путь в том виде, в каком его вернул resolveAllowedAudioFilePath,
    // а вотчер — в том, какой пришёл в `loaded.file` ОТ ДВИЖКА (ExpandFileName). Регистр у
    // них разойтись может, поэтому сравнение идёт той же свёрткой, какой стор считает
    // идентичность проекта (PR-D2), а не строкой.
    if (isSameProjectPath(gnauralSession.getStatus().filePath, aOldPath)) {
      gnauralSession.stop()
    }
    // Вотчер снимается ЯВНО, а не ожиданием события: stop() публикует idle асинхронно, и
    // обработчик `audio_status idle` (он тоже снимает вотчер) доедет уже после rename.
    // unwatch по той же строке, под которой вотчер заведён, — он ключуется ею буквально.
    if (sessionWatchedPath !== null && isSameProjectPath(sessionWatchedPath, aOldPath)) {
      scheduleWatcher.unwatch(sessionWatchedPath)
      sessionWatchedPath = null
    }
    // ET1.1: то же — для наблюдателей СОКЕТОВ (подписки вкладок редактора, `audio_subscribe_schedule`).
    // Раньше их не отпускал никто, а открытый наблюдатель на файле или его папке на Windows даёт
    // EPERM/EBUSY на rename. Сравнение — той же свёрткой внутри обработчика; `wsHandler` заведён ниже
    // по файлу, но хук зовётся уже после сборки модуля.
    wsHandler.releaseScheduleWatchers(aOldPath)
    // Сохранение редактора не атомарно одним вызовом: временный файл рядом, проверка
    // движком, и только потом rename поверх. Переименовать документ посреди этой тройки
    // значит потерять правку.
    await gnauralEditorStore.waitForWrites(aOldPath)
  }

  // FB1.3/FB1.4 (FB-D2): the file-browse capability runs on its OWN loopback-only (127.0.0.1) HTTP
  // server, unreachable over the LAN. The main server only advertises its URL via /api/fs/info, and
  // only to loopback callers.
  const fsProviderRegistry = createFsProviderRegistry()
  fsProviderRegistry.register(localFsProvider)
  const fsBrowserServer: FsBrowserServer = startFsBrowserServer(fsProviderRegistry, aHost.fsBrowserPort ?? 0)

  const disposeAudioSession = async (): Promise<void> => {
    if (audioSessionDisposePromise !== null) {
      return audioSessionDisposePromise
    }

    // GCY3.6: временный файл реплея MindWave (RTC-D3) отпускает dispose ХОСТА — он стоит в цепочке
    // останова каркаса ПЕРВЫМ, то есть поколение реплея поднимается до того, как гаснет движок.

    audioSessionDisposePromise = gnauralSession.dispose().catch((error) => {
      const message = error instanceof Error ? error.message : "Failed to dispose audio session"
      console.error(`[server] ${message}`)
    })

    scheduleWatcher.dispose()
    fsBrowserServer.stop() // FB-D2: tear down the loopback file-browse server on shutdown.

    // LGT-D6 (F-0104): штатный выход убирает временные куски заплаток — сессии спектрограммы всех открытых
    // сокетов закрываются (до этого их закрывал только ws close), затем уходит каталог процесса целиком.
    // Идущий рендер куска выход не ждёт (риск плана «порядок уборки и выхода»): то, что он допишет после,
    // лежит в каталоге мёртвого процесса и уходит со следующим стартом (LGT-D7).
    await wsHandler.disposeSpectrogramSessions()
    await rm(spectrogramChunkTempDir, { recursive: true, force: true }).catch(() => undefined)

    await audioSessionDisposePromise
  }

  const handleGnauralApiRequest = createGnauralApiHandler({
    gnauralSession,
    gnauralSettings,
    gnauralEditorStore,
    projectStore,
    versionLogStore,
    uiProfiles,
    uiViewSwitch,
    audioCacheManifest,
    writeFenceRoot,
    resolveDefaultUserDataRoot,
    resolveEffectiveUserDataRoot,
    rememberNewProjectDefaults,
    resolveUndoLogDir,
    getAudioAccessRoots,
    journalSrvDiag,
    createAudioFileResponse,
    clipSummary,
    soloLevels,
    dumpGnauralSchedule,
    validateGnauralCandidate,
    beforeProjectRename,
  })

  // GCY3.7 (GCY-D25): ws-часть модуля (бывшие аудио-ветки и спектрограмма диспетчера хоста) — на тех же
  // экземплярах, что видел прежний контекст ws хоста через мост: сессия, вотчер, кэши спектрограммы, секция
  // голосов проекта, папка проекта и длительность нового проекта. Команды транспорта — подписчикам API.
  const transportCommands = createTransportCommandHub()
  const wsHandler = createGnauralWsHandler({
    audioSession: gnauralSession,
    getAudioAccessRoots,
    scheduleWatcher,
    spectrogramWavCache,
    renderDemand,
    chunkRenderPass, // ZAC-D7: куски графика — через тот же пропуск
    // SLW-D15, D18: команды единого диалога и снимок состояния на открытии сокета. «Перерисовать всё» забывает и
    // уровни файла в памяти службы уровней — до гашения (новые опросы не берут старое) и после него (чтение, кончившееся
    // во время гашения, не оставит запись): `cleared` уходит внутри `redraw`, переспрос клиента приходит позже.
    renderStatus: {
      ...renderStatus,
      redraw: async (aSourcePath: string) => {
        soloLevels.forgetFile?.(aSourcePath)
        try {
          await renderStatus.redraw(aSourcePath)
        } finally {
          soloLevels.forgetFile?.(aSourcePath)
        }
      },
    },
    spectrogramTileCacheDir,
    spectrogramChunkCacheDir,
    spectrogramChunkTempDir,
    projectVoiceMuteMap,
    projectTempDir,
    fallbackDurationSec,
    analysisMemory,
    emitTransportCommand: transportCommands.emit,
  })

  const api: GnauralServerApi = {
    beginStart: () => gnauralSession.beginStart(),
    // ET-D20: API модуля — путь хоста (ЭЭГ-режимы, replay: сгенерированные файлы без вкладки).
    // Хост не может назвать старт пользовательским: четвёртого довода в сигнатуре API нет.
    start: (aFilePath, aAllowedRoots, aStartToken) => gnauralSession.start(aFilePath, aAllowedRoots, aStartToken, "host"),
    stop: () => gnauralSession.stop(),
    pause: () => gnauralSession.pause(),
    resume: () => gnauralSession.resume(),
    seek: (aPositionSec) => gnauralSession.seek(aPositionSec),
    getStatus: () => gnauralSession.getStatus(),
    getLoadedSchedule: () => gnauralSession.getLoadedSchedule(),
    getLoadedScheduleStartedAtMs: () => gnauralSession.getLoadedScheduleStartedAtMs(),
    getAccessRoots: getAudioAccessRoots,
    onScheduleLoaded: (aListener) => {
      scheduleLoadedListeners.add(aListener)
      return () => {
        scheduleLoadedListeners.delete(aListener)
      }
    },
    onTransportCommand: (aListener) => transportCommands.subscribe(aListener),
  }

  return {
    name: "gnaural",
    // HTTP (до GCY3.6 — начало fetch модуля MindWave): /api/fs/info → loopback-охранник аудио →
    // ручки компонента; всё прочее — null (ручки хоста, хвост 404 каркаса, статика).
    async fetch(aRequest, aServer) {
      // F-0099 (LGT-D2): охранники узнают ручку по тем же сегментам, что и маршрутизатор, — не сравнением
      // строки пути, которую лишний слэш уводил мимо охранника к той же ручке.
      const segments = requestPathSegments(new URL(aRequest.url))
      const isRoute = (...aRoute: string[]): boolean =>
        segments.length === aRoute.length + 1 && segments[0] === "api" && aRoute.every((aPart, aIndex) => segments[aIndex + 1] === aPart)

      // FB-D2: only same-machine (loopback) callers may discover the file-browse server. Remote
      // clients get available:false and cannot reach the 127.0.0.1 bind regardless.
      if (isRoute("fs", "info")) {
        const clientIp = aServer.requestIP(aRequest)?.address ?? null
        const available = isLoopbackAddress(clientIp)
        return jsonResponse({
          available,
          url: available ? fsBrowserServer.url : null,
          providers: available ? fsProviderRegistry.ids() : [],
          ...(available ? { platform: process.platform } : {}),
        })
      }

      // AC3.2 (audio-panel-cleanup, Q2=b): the audio byte/schedule-serving endpoints now read from the
      // fs-browser roots (the whole machine), so — like the fs-browser itself (FB-D2) — restrict them to
      // loopback callers. A LAN client keeps the UI/WS but cannot pull arbitrary machine files as bytes.
      // pcm-viz PCV1.1 (PCV-D3): сводка клипа — тоже данные файла (его форма волны), она здесь же.
      // pcm-viz PCV3.3 (PCV-D21): уровни набора голосов — огибающая звука расписания, и они здесь же.
      if (isRoute("audio", "file") || isRoute("audio", "schedule") || isRoute("audio", "clip-summary") || isRoute("audio", "solo-levels")) {
        if (!isLoopbackAddress(aServer.requestIP(aRequest)?.address ?? null)) {
          return errorResponse(403, "Audio file access is restricted to same-machine (loopback) callers")
        }
      }

      // Не /api — null: каркас отдаст статику.
      return handleGnauralApiRequest(aRequest)
    },
    ws: wsHandler,
    dispose: disposeAudioSession,
    api,
    fsBrowserUrl: fsBrowserServer.url,
    startBackgroundTasks: () => {
      // wave-spectrum-cache WC3.1: keep the spectrogram-overview tile cache within its size budget.
      void pruneSpectrogramTileCache()
      setInterval(() => {
        void pruneSpectrogramTileCache()
      }, SPECTROGRAM_TILE_CACHE_PRUNE_INTERVAL_MS).unref()

      // WP2.2: non-fatal boot health-check for the bundled spectrogram worker.
      void checkSpectrogramWorkerHealth().then((health) => {
        if (health.ok) {
          console.log(`[server] spectrogram worker OK: ${health.exePath}`)
        } else {
          console.warn(`[server] spectrogram worker unavailable (${health.stage}): ${health.message}`)
        }
      })
    },
  }
}
