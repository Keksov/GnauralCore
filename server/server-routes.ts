// GCY3.6 (план gnauralcity, GCY-D25, шаг 6b): HTTP-РУЧКИ АУДИО-КОМПОНЕНТА — из
// `MindWaveCore/server/server.ts` (было `:290-296`, `:349-463`, `:781-1502`, `:1507-1771` редакции
// 45b7899) ДОСЛОВНО (GCY-D12): `/api/audio/*`, `/api/project-settings`, `/api/new-project-defaults`,
// `/api/projects*`, `/api/ui-diag`. Ветки стоят в прежнем порядке. Отличий от прежнего текста три:
//   * шапка зависимостей — значения, которые ручки видели переменными модуля `server.ts`, приходят
//     аргументом фабрики и разворачиваются в локальные с ТЕМИ ЖЕ именами (тексты ручек читают тесты:
//     `GnauralCore/ui/settings/project-settings-failure.test.ts`, `new-project-sync-banner.test.ts`);
//   * хук `beforeRename` ручки rename — функция модуля `beforeProjectRename` (тело прежнее, перенесено в
//     `server-module.ts`: сессия, вотчер и `sessionWatchedPath` живут в одной области с обработчиком
//     событий сессии);
//   * «не моя ручка» — `null` вместо прежнего хвоста `404 «API route not found»`: хвост теперь у каркаса
//     (`HostKitCore/server/start.ts`, после ВСЕХ модулей), иначе он съел бы ручки хоста, стоящие рядом.
// `/api/fs/info` и loopback-охранник `/api/audio/file`/`/api/audio/schedule` — в `fetch` модуля
// (`server-module.ts`), как и прежде стояли перед разбором `/api/*`. Без побочных эффектов при импорте.

import { stat } from "node:fs/promises"

import { isRecord } from "../../SharedPasCore/ts/json-line"
import { errorResponse, jsonResponse, parseBooleanQuery, parseJsonBody } from "../../HostKitCore/server/http"
import { resolveAllowedAudioFilePath, type ResolvedAudioFile } from "./audio-file-utils"
import { ensureFile, parseRequestedAudioFormat, type AudioRenderer, type LocalAudioFileKind } from "./audio-render"
import type { AudioCacheManifest } from "./audio-cache-manifest"
import type { ClipSummaryService } from "./clip-summary"
import type { SoloLevelsService } from "./solo-levels"
import { isGnauralEditorStoreError, type GnauralEditorStore } from "./gnaural-editor-store"
import type { GnauralSession } from "./gnaural-session"
import { isGnauralSettingsError, type GnauralSettingsStore } from "./gnaural-settings"
import { checkAnalysisMemory, type AnalysisMemorySettings } from "../ui/settings/analysis-memory"
import type { checkNewProjectDefaults, NewProjectDefaults } from "./noname-template"
import { copyProjectsTree, defaultUserDataRoot, isProjectStoreError, type ProjectStore, type ProjectsMigrationSummary } from "./project-store"
import { resolveVoiceMuteTargets } from "./project-voice-state"
import { RenderStoppedError } from "./render-pass"
import type { ScheduleDumper } from "./schedule-dump"
import { clearScheduleShadow, readScheduleShadow, writeScheduleShadow } from "./schedule-shadow"
import { sweepStaleRenderTemps } from "./stale-render-temps"
import { uiDiagAppend, uiDiagReset } from "./ui-diag-log"
import { perfLog, perfNow } from "./undo-log-perf-log"
import { isVersionLogError, type VersionLogCommitInput, type VersionLogGcPolicy, type VersionLogRefsPatch, type VersionLogStore } from "./version-log-store"
import { userDataRootFenceProblem } from "./write-fence"
import type { AudioVoiceMuteItem, AudioVoiceMuteResponse, RenderStoppedRefusal, ProjectListResponse, ProjectSectionResponse, ProjectSettingsResponse, ProjectShadowPutResponse, ProjectShadowResponse, ProjectUndoLogAppendResponse, ProjectUndoLogBranchesResponse, ProjectUndoLogChainResponse, ProjectUndoLogDeleteBranchResponse, ProjectUndoLogRefsResponse } from "./protocol"
import { SOLO_LEVELS_POLL_MS } from "./protocol"

/** SLW-D6: запас срока ответа опроса уровней сверх P — здоровый полный путь (удержание P) укладывается в него. */
export const SOLO_LEVELS_DEADLINE_SLACK_MS = 250

/** SLW-D6: строка следа опроса уровней — след не имеет права уронить ответ (каталог диагностики не задан и т. п.). */
const traceSoloLevels = (aLine: string): void => {
  try {
    uiDiagAppend([`${new Date().toISOString()} server | ${aLine}`])
  } catch {
    // без следа
  }
}

/**
 * score-levels-wait SLW-D13: отказ «рендер остановлен пользователем» — не 2xx (409) с кодом и ключом содержимого:
 * клиент кладёт запись в отказ (а не в «готово») и узнаёт по ключу свой `render_status` `cleared`.
 */
const renderStoppedResponse = (aError: RenderStoppedError): Response => {
  const body: RenderStoppedRefusal = { error: aError.message, code: aError.code, key: aError.key }
  return jsonResponse(body, 409)
}

const ensureDirectory = async (aPath: string): Promise<boolean> => {
  try {
    return (await stat(aPath)).isDirectory()
  } catch {
    return false
  }
}

const mapGnauralEditorError = (aError: unknown): Response => {
  if (isGnauralEditorStoreError(aError)) {
    return errorResponse(aError.status, aError.message)
  }

  if (aError instanceof Error && aError.message === "Invalid JSON body") {
    return errorResponse(400, aError.message)
  }

  const message = aError instanceof Error ? aError.message : "Audio editor request failed"
  return errorResponse(500, message)
}

/** GCY3.4 (GCY-D24): a refusal of the component's settings store (a broken or foreign settings file, a
 *  failed write) keeps its status and its text with the file's path — never a 400 that would blame the
 *  request. null — not such a refusal. */
const gnauralSettingsFailure = (aError: unknown): Response | null => {
  return isGnauralSettingsError(aError) ? errorResponse(aError.status, aError.message) : null
}

const mapProjectStoreError = (aError: unknown): Response => {
  if (isProjectStoreError(aError)) {
    return errorResponse(aError.status, aError.message)
  }

  if (isVersionLogError(aError)) {
    return errorResponse(aError.status, aError.message)
  }

  // GCY3.4: the user-data root is read from the component's settings file on every project operation;
  // a broken file answers with its own status and a message that names the file.
  const settingsFailure = gnauralSettingsFailure(aError)
  if (settingsFailure !== null) {
    return settingsFailure
  }

  if (aError instanceof Error && aError.message === "Invalid JSON body") {
    return errorResponse(400, aError.message)
  }

  const message = aError instanceof Error ? aError.message : "Project request failed"
  return errorResponse(500, message)
}

interface AudioScheduleVoicePatchInput {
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

const parseAudioScheduleVoicePatch = (value: unknown): AudioScheduleVoicePatchInput | null => {
  if (!isRecord(value) || typeof value.voiceId !== "number" || !Number.isInteger(value.voiceId)) {
    return null
  }

  if (value.hidden !== undefined && typeof value.hidden !== "boolean") {
    return null
  }

  if (value.muted !== undefined && typeof value.muted !== "boolean") {
    return null
  }

  if (value.color !== undefined && typeof value.color !== "string") {
    return null
  }

  if (value.hidden === undefined && value.muted === undefined && value.color === undefined) {
    return null
  }

  return {
    voiceId: value.voiceId,
    hidden: value.hidden,
    muted: value.muted,
    color: value.color,
  }
}

/** Что ручки получают от модуля (до GCY3.6 — переменные модуля `server.ts` с теми же именами). */
export interface GnauralApiHandlerDeps {
  readonly gnauralSession: GnauralSession
  readonly gnauralSettings: GnauralSettingsStore
  readonly gnauralEditorStore: GnauralEditorStore
  readonly projectStore: ProjectStore
  readonly versionLogStore: VersionLogStore
  readonly audioCacheManifest: AudioCacheManifest
  readonly writeFenceRoot: string
  readonly userDataRootName: string
  readonly resolveEffectiveUserDataRoot: () => string
  readonly rememberNewProjectDefaults: (aValue: unknown) => ReturnType<typeof checkNewProjectDefaults>
  readonly resolveUndoLogDir: (aProjectId: string) => Promise<string | null>
  readonly getAudioAccessRoots: () => Promise<readonly string[]>
  readonly journalSrvDiag: (aWhat: string, aFields: Record<string, string | number | boolean>) => void
  readonly createAudioFileResponse: AudioRenderer["createAudioFileResponse"]
  /** pcm-viz PCV1.1 (PCV-D3): сводка аудиофрагмента по выходу движка (`GET /api/audio/clip-summary`). */
  readonly clipSummary: ClipSummaryService
  /** pcm-viz PCV3.3 (PCV-D21): уровни набора голосов по рендеру движка (`GET /api/audio/solo-levels`). */
  readonly soloLevels: SoloLevelsService
  readonly dumpGnauralSchedule: ScheduleDumper["dumpGnauralSchedule"]
  readonly validateGnauralCandidate: ScheduleDumper["validateGnauralCandidate"]
  /** Хук ручки rename: отпустить держателей старого пути в этом процессе (до первого `fs.rename`). */
  readonly beforeProjectRename: (aOldPath: string) => Promise<void>
}

/**
 * Путь запроса в сегменты — ЕДИНСТВЕННЫЙ разбор, по которому модуль узнаёт ручку: его зовут и маршрутизатор
 * ниже, и loopback-охранники модуля (`server-module.ts`). Пустые сегменты отброшены, поэтому лишний слэш
 * (`/api/audio/file/`, `//api/audio/file`) ведёт к той же ручке — и обязан вести к тому же охраннику
 * (F-0099, QA-I80, LGT-D2: охранник, сравнивавший строку, пропускал такие написания к байтам файла).
 */
export const requestPathSegments = (aUrl: URL): string[] => aUrl.pathname.split("/").filter(Boolean)

/** Разбор `/api/*` компонента: ответ — или `null`, «не моя ручка» (дальше — другие модули, хвост каркаса). */
export const createGnauralApiHandler = (aDeps: GnauralApiHandlerDeps): ((aRequest: Request) => Promise<Response | null>) => {
  // score-levels-wait SLW-D6: запрошенный путь расписания → проверенный (доступ, тип, существование) — для ответа опроса
  // уровней из памяти по сроку P (ветка solo-levels ниже). Пополняется только успешной проверкой.
  const soloLevelsCheckedPaths = new Map<string, string>()
  const soloLevelsResolvedPaths = new Map<string, ResolvedAudioFile>()
  const {
    gnauralSession,
    gnauralSettings,
    gnauralEditorStore,
    projectStore,
    versionLogStore,
    audioCacheManifest,
    writeFenceRoot,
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
  } = aDeps
  const USER_DATA_ROOT_NAME = aDeps.userDataRootName

  const applyLiveVoiceMuteUpdates = (
    aFilePath: string,
    aPatches: readonly AudioScheduleVoicePatchInput[],
    aItems: readonly { readonly voiceIndex: number }[],
  ): void => {
    const audioStatus = gnauralSession.getStatus()
    if (audioStatus.transportState === "idle" || audioStatus.filePath !== aFilePath) {
      return
    }

    for (const [index, patch] of aPatches.entries()) {
      if (patch.muted === undefined) {
        continue
      }

      const item = aItems[index]
      if (item === undefined) {
        continue
      }

      gnauralSession.setVoiceMute(item.voiceIndex, patch.muted)
    }
  }

  const handleGnauralApiRequest = async (aRequest: Request): Promise<Response | null> => {
    const url = new URL(aRequest.url)
    const segments = requestPathSegments(url)

    if (segments[0] !== "api") {
      return null
    }

    // project-store PR2.4 (owner req 9): live in-memory mute for the running engine. Persistence
    // lives in the project's voiceState section; this endpoint only touches the active session.
    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "voice-mute") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.path !== "string" || !Array.isArray(body.items)) {
          return errorResponse(400, "path and items must be provided")
        }

        const items: AudioVoiceMuteItem[] = []
        for (const raw of body.items) {
          if (
            !isRecord(raw) ||
            typeof raw.voiceIndex !== "number" ||
            !Number.isInteger(raw.voiceIndex) ||
            raw.voiceIndex < 0 ||
            typeof raw.muted !== "boolean"
          ) {
            return errorResponse(400, "items must be {voiceIndex: int >= 0, muted: boolean}")
          }

          // new-project NP2.7 (NP-D24): `voiceId` НЕОБЯЗАТЕЛЕН — старый клиент шлёт только индекс, — но
          // если пришёл, то обязан быть настоящим адресом: мусор здесь молча увёл бы mute на чужой
          // голос, то есть ровно в ту находку, ради которой поле и заведено.
          if (raw.voiceId === undefined) {
            items.push({ voiceIndex: raw.voiceIndex, muted: raw.muted })
            continue
          }
          if (typeof raw.voiceId !== "number" || !Number.isInteger(raw.voiceId) || raw.voiceId < 0) {
            return errorResponse(400, "voiceId must be an int >= 0 when present")
          }

          items.push({ voiceIndex: raw.voiceIndex, voiceId: raw.voiceId, muted: raw.muted })
        }

        const audioStatus = gnauralSession.getStatus()
        let applied = 0
        if (audioStatus.transportState !== "idle" && audioStatus.filePath === body.path) {
          // new-project NP2.7 (NP-D24): адрес считается по составу голосов, который ЗАГРУЗИЛ движок, а
          // не по дампу файла, с которого считал клиент, — правило и его четыре случая живут в
          // project-voice-state (resolveVoiceMuteTargets) и заперты там юнитами; здесь остаётся
          // ввод-вывод. `applied` считает ФАКТИЧЕСКИ применённое: элемент про голос, которого в
          // играющем составе нет, отброшен и в счёт не идёт.
          const loadedVoices = gnauralSession.getLoadedSchedule()?.voices ?? null
          for (const target of resolveVoiceMuteTargets(items, loadedVoices)) {
            gnauralSession.setVoiceMute(target.voiceIndex, target.muted)
            applied += 1
          }
        }

        const payload: AudioVoiceMuteResponse = { applied }
        return jsonResponse(payload)
      } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid voice-mute payload"
        return errorResponse(400, message)
      }
    }

    // project-store PR3.1 (PR-D6): the user-data root setting behind the editor settings UI.
    if (segments.length === 2 && segments[1] === "project-settings") {
      if (aRequest.method === "GET") {
        try {
          const payload: ProjectSettingsResponse = {
            ...gnauralSettings.getProjectSettings(),
            effectiveUserDataRoot: resolveEffectiveUserDataRoot(),
          }
          return jsonResponse(payload)
        } catch (error) {
          return gnauralSettingsFailure(error) ?? errorResponse(500, error instanceof Error ? error.message : "Project settings are unavailable")
        }
      }

      if (aRequest.method !== "PATCH") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.userDataRoot !== "string") {
          return errorResponse(400, "userDataRoot must be provided as a string")
        }

        const userDataRoot = body.userDataRoot.trim()
        if (userDataRoot !== "" && !(await ensureDirectory(userDataRoot))) {
          return errorResponse(400, "userDataRoot must point to an existing directory")
        }

        // QF3 (F-0071, замечание 2 критика): в песочнице корень данных не уводится за забор — иначе
        // перенос дерева проектов ниже, noname, папки проектов и журнал пишут в любую папку машины.
        const fenceProblem = userDataRootFenceProblem(writeFenceRoot, userDataRoot)
        if (fenceProblem !== null) {
          return errorResponse(403, fenceProblem)
        }

        // PR3.2: optionally copy the projects tree from the previous root before switching. The old
        // root is never deleted (manual fallback stays available).
        let migrated: ProjectsMigrationSummary | undefined
        if (body.migrate === true) {
          const previousRoot = resolveEffectiveUserDataRoot()
          const nextRoot = userDataRoot !== "" ? userDataRoot : defaultUserDataRoot(USER_DATA_ROOT_NAME)
          migrated = await copyProjectsTree(previousRoot, nextRoot)
        }

        gnauralSettings.updateUserDataRoot(userDataRoot)
        const payload: ProjectSettingsResponse = {
          ...gnauralSettings.getProjectSettings(),
          effectiveUserDataRoot: resolveEffectiveUserDataRoot(),
          ...(migrated !== undefined ? { migrated } : {}),
        }
        return jsonResponse(payload)
      } catch (error) {
        const settingsFailure = gnauralSettingsFailure(error)
        if (settingsFailure !== null) {
          return settingsFailure
        }
        const message = error instanceof Error ? error.message : "Invalid project settings payload"
        return errorResponse(400, message)
      }
    }

    // new-project NP2.5 (NP-D20, допущение к решению): ручка ПРИЁМА умолчаний нового проекта.
    //
    // Умолчания принадлежат клиентским Настройкам (NP-D16) — сервер их не придумывает и не правит, он
    // их ЗАПОМИНАЕТ, чтобы было чем подставить `--fallback-duration` в рендер расписания без
    // собственного конца. Клиент шлёт их при старте и при каждой смене Настроек; ту же форму и ту же
    // запись используют `create-default`/`reset-default`, так что «сервер видел умолчания» наступает
    // уже на старте программы, а не только после захода в Настройки.
    //
    // GET отвечает `{defaults: null}`, когда их ещё не присылали. Именно null, а не подставленный
    // объект: «сервер умолчаний не знает» — это состояние, о котором клиенту надо знать правду.
    if (segments.length === 2 && segments[1] === "new-project-defaults") {
      if (aRequest.method === "GET") {
        try {
          const payload: { defaults: NewProjectDefaults | null } = { defaults: gnauralSettings.getNewProjectDefaults() }
          return jsonResponse(payload)
        } catch (error) {
          return gnauralSettingsFailure(error) ?? errorResponse(500, error instanceof Error ? error.message : "New-project defaults are unavailable")
        }
      }

      if (aRequest.method !== "PUT") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        const checked = rememberNewProjectDefaults(isRecord(body) ? body.defaults : undefined)
        if (!checked.ok) {
          return errorResponse(400, checked.message)
        }

        // Ответ читается из ХРАНИЛИЩА, а не из тела запроса: так ручка отвечает тем, что сервер
        // теперь действительно подставит в рендер, а не тем, что у него попросили записать.
        const payload: { defaults: NewProjectDefaults | null } = { defaults: gnauralSettings.getNewProjectDefaults() }
        return jsonResponse(payload)
      } catch (error) {
        const settingsFailure = gnauralSettingsFailure(error)
        if (settingsFailure !== null) {
          return settingsFailure
        }
        const message = error instanceof Error ? error.message : "Invalid new-project defaults payload"
        return errorResponse(400, message)
      }
    }

    // analysis-memory AMS1.2 (F-0131, AMS-D2): настройка памяти анализов спектра — «не освобождать закрытые
    // анализы показанного трека» и порог в ГБ. GET — действующее значение (нет в файле — умолчания); PUT
    // `{analysisMemory}` — строгая проверка формы (AMS-D4: целое 1..64, иначе 400 со словами), запись, ответ из
    // ХРАНИЛИЩА. Сессии спектрограммы читают стор в момент вытеснения — перезапуск не нужен.
    if (segments.length === 2 && segments[1] === "analysis-memory") {
      try {
        if (aRequest.method === "GET") {
          const payload: { analysisMemory: AnalysisMemorySettings } = { analysisMemory: gnauralSettings.getAnalysisMemory() }
          return jsonResponse(payload)
        }
        if (aRequest.method !== "PUT") {
          return errorResponse(405, "Method not allowed")
        }
        const body = await parseJsonBody(aRequest)
        const checked = checkAnalysisMemory(isRecord(body) ? body.analysisMemory : undefined)
        if (!checked.ok) {
          return errorResponse(400, checked.message)
        }
        const payload: { analysisMemory: AnalysisMemorySettings } = {
          analysisMemory: gnauralSettings.updateAnalysisMemory(checked.settings),
        }
        return jsonResponse(payload)
      } catch (error) {
        const settingsFailure = gnauralSettingsFailure(error)
        if (settingsFailure !== null) {
          return settingsFailure
        }
        return errorResponse(400, error instanceof Error ? error.message : "Invalid analysis-memory payload")
      }
    }

    // project-store PR1.4 (PR-D5): the "Project" entity REST surface over projectStore.
    if (segments.length === 2 && segments[1] === "projects") {
      if (aRequest.method === "GET") {
        try {
          const payload: ProjectListResponse = { projects: await projectStore.listProjects() }
          return jsonResponse(payload)
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      if (aRequest.method === "DELETE") {
        try {
          await projectStore.deleteProject(url.searchParams.get("id") ?? "")
          return new Response(null, { status: 204 })
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      return errorResponse(405, "Method not allowed")
    }

    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "open") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.path !== "string") {
          return errorResponse(400, "path must be provided as a string")
        }

        const opened = await projectStore.openProject(body.path)
        // F-0011: opening a schedule is also the moment to collect the render pipeline's own
        // leftovers next to it. Its working copies must live in the source directory (Gnaural
        // resolves generators and PCM relative to the schedule), and the `finally` that deletes them
        // does not run when the app is killed mid-render — the owner's folder had ~14 of them.
        // Fire-and-forget and deliberately narrow (see sweepStaleRenderTemps): only our own
        // `<prefix>-<pid>-<uuid>.gnaural` shape, only older than the grace period, never the editor's
        // atomic-save temp.
        // PTF2.2: с переездом копий подметается и <папка проекта>/tmp — а папка исходника продолжает
        // подметаться всегда: там лежит наследие прошлых версий и запасной путь PTF-D1.
        // Путь берётся в константу: проверка `typeof body.path` выше не доходит до замыкания ниже
        // (свойство Record<string, unknown> TS в колбэке заново считает unknown).
        const sourcePath = body.path
        void projectStore.resolveTempDir(sourcePath)
          .catch(() => null)
          .then((aProjectTempDir) => sweepStaleRenderTemps(sourcePath, Date.now(), undefined, aProjectTempDir))
          .then((aSwept) => {
            if (aSwept.removed > 0) {
              console.log(`[render-temps] collected ${aSwept.removed} stale working cop(ies), freed ${Math.round(aSwept.freedBytes / 1024)} KiB`)
            }
          })
          .catch(() => undefined)
        return jsonResponse(opened)
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // new-project NP2.1 (NP-D2, NP-D3): проект по умолчанию. `create-default` — старт программы:
    // создаёт noname из заготовки, если файла нет, и в любом случае отдаёт путь, который клиент
    // открывает через selectExternalPath. `reset-default` — «Очистить» из Проект→Новый: сносит папку
    // проекта вместе с журналом и переписывает файл той же заготовкой.
    //
    // Умолчания нового проекта живут в клиентских Настройках (NP-D16) и приходят В ТЕЛЕ запроса
    // ОДНИМ объектом `defaults` — сервер своих не знает и ничего не подставляет; форму проверяет
    // projectStore (400 на любое отсутствующее или негодное поле). Ту же форму NP2.5 переиспользует
    // для хранимых умолчаний под `--fallback-duration`, поэтому поле одно и называется так же.
    if (segments.length === 3 && segments[1] === "projects" && (segments[2] === "create-default" || segments[2] === "reset-default")) {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        const defaults = isRecord(body) ? body.defaults : undefined
        // NP2.5 (NP-D20): «та же ручка, что кормит create-default». Умолчания запоминаются ЗДЕСЬ, до
        // обращения к стору: клиент присылает их на старте программы, и это самый ранний момент, в
        // который у сервера вообще появляется чем подставить `--fallback-duration`. Негодная форма
        // не пишется (rememberNewProjectDefaults молчит) и отказом станет ниже — своим, из стора, с
        // его сообщением: двух разных 400 на одну и ту же проверку быть не должно.
        rememberNewProjectDefaults(defaults)
        return jsonResponse(
          segments[2] === "create-default"
            ? await projectStore.createDefaultProject(defaults)
            : await projectStore.resetDefaultProject(defaults)
        )
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "info") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const info = await projectStore.getProject(url.searchParams.get("id") ?? "")
        return info === null ? errorResponse(404, "Project not found") : jsonResponse(info)
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "section") {
      if (aRequest.method === "GET") {
        try {
          const id = url.searchParams.get("id") ?? ""
          const name = url.searchParams.get("name") ?? ""
          const payload: ProjectSectionResponse = { id, name, value: await projectStore.getSection(id, name) }
          return jsonResponse(payload)
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      if (aRequest.method === "POST") {
        try {
          const body = await parseJsonBody(aRequest)
          if (!isRecord(body) || typeof body.id !== "string" || typeof body.name !== "string") {
            return errorResponse(400, "id and name must be provided as strings")
          }

          return jsonResponse(await projectStore.putSection(body.id, body.name, body.value ?? null))
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      return errorResponse(405, "Method not allowed")
    }

    // shadow-model SM2.1 (SM-D1/SM-D6): the schedule shadow. Thin mapping onto schedule-shadow.ts —
    // the route resolves the project and hands over its dir and source path, nothing else. The hash
    // is computed server-side on both read and write, so «is this the same file» has exactly one
    // definition (SM-D3).
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "shadow") {
      const resolveShadowTarget = async (aId: string): Promise<{ dir: string; source: string } | null> => {
        const info = await projectStore.getProject(aId)
        return info === null ? null : { dir: info.dir, source: info.source.path }
      }

      if (aRequest.method === "GET") {
        try {
          const id = url.searchParams.get("id") ?? ""
          const target = await resolveShadowTarget(id)
          if (target === null) return errorResponse(404, "Unknown project")
          const state = await readScheduleShadow(target.dir, target.source)
          const payload: ProjectShadowResponse = {
            id,
            shadow: state.shadow === null
              ? null
              : { sourceHash: state.shadow.sourceHash, savedAtMs: state.shadow.savedAtMs, schedule: state.shadow.schedule },
            currentHash: state.currentHash,
            currentBytes: state.currentBytes,
            matchesSource: state.matchesSource,
          }
          return jsonResponse(payload)
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      if (aRequest.method === "POST") {
        try {
          const body = await parseJsonBody(aRequest)
          if (!isRecord(body) || typeof body.id !== "string") {
            return errorResponse(400, "id must be provided as a string")
          }
          const target = await resolveShadowTarget(body.id)
          if (target === null) return errorResponse(404, "Unknown project")
          if (body.schedule === null || body.schedule === undefined) {
            await clearScheduleShadow(target.dir)
            const cleared: ProjectShadowPutResponse = { id: body.id, sourceHash: null }
            return jsonResponse(cleared)
          }
          const written = await writeScheduleShadow(target.dir, target.source, body.schedule)
          const payload: ProjectShadowPutResponse = { id: body.id, sourceHash: written.sourceHash }
          return jsonResponse(payload)
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      return errorResponse(405, "Method not allowed")
    }

    // undo-versioned-log VL3.1 (VL-D4): the append-only commit log. Thin 1:1 mapping onto
    // version-log-store — the routes validate transport shapes only, all semantics live (and are
    // spec-tested) in the store.
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "undo-log") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const perfStart = perfNow()
        const id = url.searchParams.get("id") ?? ""

        if ((await projectStore.getProject(id)) === null) {
          return errorResponse(404, "Project not found")
        }
        const logDir = await resolveUndoLogDir(id)
        if (logDir === null) {
          return errorResponse(400, "Invalid log name")
        }

        const from = url.searchParams.get("from") ?? "main"
        const limitRaw = url.searchParams.get("limit")
        const limit = limitRaw === null ? undefined : Number(limitRaw)
        if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
          return errorResponse(400, "limit must be a non-negative number")
        }

        const untilTypeRaw = url.searchParams.get("untilType")
        if (untilTypeRaw !== null && untilTypeRaw !== "snapshot" && untilTypeRaw !== "delta" && untilTypeRaw !== "meta") {
          return errorResponse(400, "untilType must be snapshot, delta or meta")
        }

        const chain = await versionLogStore.readChain(logDir, {
          from,
          ...(limit === undefined ? {} : { limit }),
          ...(untilTypeRaw === null ? {} : { untilType: untilTypeRaw }),
        })
        const payload: ProjectUndoLogChainResponse = { id, commits: chain.commits, refs: chain.refs, hasMore: chain.hasMore }
        perfLog("GET undo-log (handler)", perfStart, { commits: chain.commits.length })
        journalSrvDiag("chain read", { commits: chain.commits.length, hasMore: chain.hasMore, main: String(chain.refs.main), head: String(chain.refs.head) })
        return jsonResponse(payload)
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    if (segments.length === 4 && segments[1] === "projects" && segments[2] === "undo-log") {
      // undo-orphan-branches (OB-D5): the abandoned-branches listing is the one GET sub-verb.
      if (segments[3] === "branches") {
        if (aRequest.method !== "GET") {
          return errorResponse(405, "Method not allowed")
        }

        try {
          const perfStart = perfNow()
          const id = url.searchParams.get("id") ?? ""
    
          if ((await projectStore.getProject(id)) === null) {
            return errorResponse(404, "Project not found")
          }
          const logDir = await resolveUndoLogDir(id)
          if (logDir === null) {
            return errorResponse(400, "Invalid log name")
          }

          const branches = await versionLogStore.listBranches(logDir)
          const payload: ProjectUndoLogBranchesResponse = { id, branches }
          perfLog("GET undo-log/branches (handler)", perfStart, { branches: branches.length })
          return jsonResponse(payload)
        } catch (error) {
          return mapProjectStoreError(error)
        }
      }

      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const perfStart = perfNow()
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.id !== "string") {
          return errorResponse(400, "id must be provided as a string")
        }

        if ((await projectStore.getProject(body.id)) === null) {
          return errorResponse(404, "Project not found")
        }
        const logDir = await resolveUndoLogDir(body.id)
        if (logDir === null) {
          return errorResponse(400, "Invalid log name")
        }

        if (segments[3] === "append") {
          if (!Array.isArray(body.commits)) {
            return errorResponse(400, "commits must be an array")
          }

          // JLR1.1 (JLR-D2): the IN line. Without it a request that reached the handler and hung is
          // indistinguishable from one that never left the client — exactly the gap that kept the
          // F-0024 root cause a guess. Paired with the OUT line below by cid of the first commit.
          journalSrvDiag("append IN", {
            sent: (body.commits as unknown[]).length,
            first: String((body.commits as { cid?: string }[])[0]?.cid),
            advanceMain: body.advanceMain === true,
          })

          const gcRaw = body.gc
          const gcPolicy: VersionLogGcPolicy | undefined = isRecord(gcRaw)
            ? {
                ...(typeof gcRaw.maxCommits === "number" ? { maxCommits: gcRaw.maxCommits } : {}),
                ...(typeof gcRaw.maxAgeMs === "number" ? { maxAgeMs: gcRaw.maxAgeMs } : {}),
                ...(typeof gcRaw.maxBytes === "number" ? { maxBytes: gcRaw.maxBytes } : {}),
              }
            : undefined

          const result = await versionLogStore.append(logDir, body.commits as VersionLogCommitInput[], {
            advanceMain: body.advanceMain === true,
            ...(gcPolicy === undefined ? {} : { gc: gcPolicy }),
          })
          const payload: ProjectUndoLogAppendResponse = {
            id: body.id,
            appended: result.appended,
            skipped: result.skipped,
            rejectedFrom: result.rejectedFrom,
            refs: result.refs,
          }
          perfLog("POST undo-log/append (handler)", perfStart, {
            commits: (body.commits as unknown[]).length,
            appended: result.appended,
          })
          // JF7.5 (owner: «протоколировать… события в бекэнде»): the journal's server half, in the
          // same trail as the client's — so one file answers «did the edit reach the log».
          journalSrvDiag("append", {
            sent: (body.commits as unknown[]).length,
            appended: result.appended,
            skipped: result.skipped,
            rejectedFrom: String(result.rejectedFrom),
            advanceMain: body.advanceMain === true,
            first: String((body.commits as { cid?: string }[])[0]?.cid),
            refsMain: String(result.refs.main),
            refsHead: String(result.refs.head),
            ms: Math.round(perfNow() - perfStart),
          })
          // S3: the accepted prefix IS persisted — a cut batch answers 409 with the same body.
          return jsonResponse(payload, result.rejectedFrom === null ? 200 : 409)
        }

        if (segments[3] === "refs") {
          const mainPresent = "main" in body
          const headPresent = "head" in body
          if (mainPresent && body.main !== null && typeof body.main !== "string") {
            return errorResponse(400, "main must be a cid string or null")
          }
          if (headPresent && body.head !== null && typeof body.head !== "string") {
            return errorResponse(400, "head must be a cid string or null")
          }

          let tags: Record<string, string | null> | undefined
          if (body.tags !== undefined) {
            if (!isRecord(body.tags)) {
              return errorResponse(400, "tags must be an object of name -> cid|null")
            }
            tags = {}
            for (const [name, cid] of Object.entries(body.tags)) {
              if (cid !== null && typeof cid !== "string") {
                return errorResponse(400, "tags must be an object of name -> cid|null")
              }
              tags[name] = cid
            }
          }

          const patch: VersionLogRefsPatch = {
            ...(mainPresent ? { main: body.main as string | null } : {}),
            ...(headPresent ? { head: body.head as string | null } : {}),
            ...(tags === undefined ? {} : { tags }),
          }
          const refs = await versionLogStore.putRefs(logDir, patch)
          const payload: ProjectUndoLogRefsResponse = { id: body.id, refs }
          perfLog("POST undo-log/refs (handler)", perfStart)
          journalSrvDiag("refs", { main: String(refs.main), head: String(refs.head), tags: Object.keys(refs.tags ?? {}).length })
          return jsonResponse(payload)
        }

        if (segments[3] === "clear") {
          await versionLogStore.clear(logDir)
          perfLog("POST undo-log/clear (handler)", perfStart)
          journalSrvDiag("CLEAR (whole log deleted)", {})
          return new Response(null, { status: 204 })
        }

        if (segments[3] === "delete-branch") {
          if (typeof body.tip !== "string") {
            return errorResponse(400, "tip must be provided as a string")
          }

          // OB-D3: 409 when the tip is not a branch tip or a tag protects its exclusive suffix.
          const deleted = await versionLogStore.deleteBranch(logDir, body.tip)
          const payload: ProjectUndoLogDeleteBranchResponse = { id: body.id, deleted }
          journalSrvDiag("delete-branch", { tip: body.tip, deleted })
          perfLog("POST undo-log/delete-branch (handler)", perfStart, { deleted })
          return jsonResponse(payload)
        }

        return errorResponse(404, "Unknown undo-log operation")
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "relink") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.id !== "string" || typeof body.path !== "string") {
          return errorResponse(400, "id and path must be provided as strings")
        }

        return jsonResponse(await projectStore.relinkProject(body.id, body.path))
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // new-project NP2.2 (NP-D4): «Сохранить как» — копия документа И папки проекта под новым путём.
    // Форма тела та же, что у relink (`id` в теле), только вместо нового имени ИСТОЧНИКА приходит
    // путь копии. Каталог по умолчанию (`documents/`) предлагает КЛИЕНТ (NP-D1) — сервер принимает
    // любой абсолютный путь и своего не подставляет; всё остальное (расширение, скрытое имя,
    // коллизии файла и папки проекта) проверяет projectStore, маршрут только раскладывает статусы.
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "copy") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.id !== "string" || typeof body.targetPath !== "string") {
          return errorResponse(400, "id and targetPath must be provided as strings")
        }

        return jsonResponse(await projectStore.copyProject(body.id, body.targetPath))
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // new-project NP2.3 (NP-D5): «Переименовать» — документ И папка проекта под новым именем одной
    // серверной операцией. Форму имени, коллизии и порядок шагов проверяет projectStore; маршрут
    // отвечает ровно за то, чего стор знать не может, — за держателей СТАРОГО пути в этом процессе.
    // Они отпускаются в хуке, до первого `fs.rename`, иначе Windows отвечает EPERM/EBUSY.
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "rename") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.id !== "string" || typeof body.newName !== "string") {
          return errorResponse(400, "id and newName must be provided as strings")
        }

        return jsonResponse(
          await projectStore.renameProject(body.id, body.newName, {
            // GCY3.6 (GCY-D25): держатели СТАРОГО пути — сессия движка, вотчер расписания и запись
            // редактора — живут в модуле (server-module.ts, beforeProjectRename), в одной области с
            // обработчиком событий сессии, который делит с ними `sessionWatchedPath`. Тело хука — прежнее.
            beforeRename: beforeProjectRename,
          }),
        )
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // project-store PR5.1 (PR-D10): the whole project as one portable text bundle.
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "export") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const id = url.searchParams.get("id") ?? ""
        const bundle = await projectStore.exportProject(id)
        return new Response(`${JSON.stringify(bundle, null, 2)}\n`, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "content-disposition": `attachment; filename="${encodeURIComponent(id)}.scpexport.json"`,
          },
        })
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // project-store PR5.2 (PR-D10): import a bundle; conflict -> 409 unless overwrite.
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "import") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || body.bundle === undefined) {
          return errorResponse(400, "bundle must be provided")
        }

        return jsonResponse(await projectStore.importProject(body.bundle, body.overwrite === true))
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    // project-store PR4.3: reveal the project folder in the OS file manager (local desktop host).
    if (segments.length === 3 && segments[1] === "projects" && segments[2] === "reveal") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.id !== "string") {
          return errorResponse(400, "id must be provided as a string")
        }

        const info = await projectStore.getProject(body.id)
        if (info === null) {
          return errorResponse(404, "Project not found")
        }

        if (process.platform !== "win32") {
          return errorResponse(501, "Reveal is only supported on Windows")
        }

        // explorer.exe exits non-zero even on success — fire and forget.
        Bun.spawn(["explorer.exe", info.dir], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
        return new Response(null, { status: 204 })
      } catch (error) {
        return mapProjectStoreError(error)
      }
    }

    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "file") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      let requestedFormat: LocalAudioFileKind | null
      try {
        requestedFormat = parseRequestedAudioFormat(url.searchParams.get("format"))
      } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid format query"
        return errorResponse(400, message)
      }

      const requestedPath = url.searchParams.get("path")
      if (requestedPath === null || requestedPath.trim() === "") {
        return errorResponse(400, "path query parameter is required")
      }

      const resolvedFile = resolveAllowedAudioFilePath(
        requestedPath,
        await getAudioAccessRoots(),
      )
      if (resolvedFile === null) {
        return errorResponse(403, "Requested audio file is outside the allowed roots or has an unsupported type")
      }

      if (!(await ensureFile(resolvedFile.filePath))) {
        return errorResponse(404, "Audio file not found")
      }

      const singleLoop = parseBooleanQuery(url.searchParams.get("singleLoop"))
      try {
        // SLW-D9, D12: обрыв запроса — предикат зрителя рендера (застой без зрителя гасится без повтора).
        return await createAudioFileResponse(resolvedFile.filePath, resolvedFile.fileKind, requestedFormat, singleLoop, aRequest.signal)
      } catch (error) {
        if (error instanceof RenderStoppedError) return renderStoppedResponse(error)
        const message = error instanceof Error ? error.message : "Failed to load audio file"
        return errorResponse(500, message)
      }
    }

    // pcm-viz PCV1.1 (PCV-D3): сводка аудиофрагмента PCM-голоса по выходу движка. Доступ — как у
    // `audio/file`: корни доступа (403), существование (404), loopback-охранник модуля. Расписание
    // клипом не бывает — 400. Отказ движка загрузить файл — 200 `{ok:false, reason}`: это данные
    // (линт «движок не загрузит файл», PCV-D7), а не сбой ручки; 500 — только сбой самого сервера.
    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "clip-summary") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      const requestedPath = url.searchParams.get("path")
      if (requestedPath === null || requestedPath.trim() === "") {
        return errorResponse(400, "path query parameter is required")
      }

      const resolvedFile = resolveAllowedAudioFilePath(
        requestedPath,
        await getAudioAccessRoots(),
      )
      if (resolvedFile === null) {
        return errorResponse(403, "Requested audio file is outside the allowed roots or has an unsupported type")
      }
      if (resolvedFile.fileKind === "gnaural") {
        return errorResponse(400, "clip summary is for audio clips (.wav, .flac), not schedules")
      }

      if (!(await ensureFile(resolvedFile.filePath))) {
        return errorResponse(404, "Audio file not found")
      }

      try {
        return jsonResponse(await clipSummary.get(resolvedFile.filePath))
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to summarize the audio clip"
        return errorResponse(500, message)
      }
    }

    // pcm-viz PCV3.3 (PCV-D21, владелец п. 18): уровни набора голосов расписания по рендеру движка — для кривых
    // слоёв партитуры, без анализа спектрограммы. Доступ — как у сводки клипа (корни доступа 403, существование
    // 404, loopback-охранник модуля). Только расписание (400), набор — непустой список id (400): пустой набор у
    // рендера означает ВЕСЬ микс, и пустой слой молча стал бы «всем». score-levels-wait SLW-D2/D6 (F-0144): уровни
    // не готовы за `SOLO_LEVELS_POLL_MS` — 200 `{ ok: true, pending: true, progress }`, работа идёт дальше
    // (solo-levels.ts); рендер остановлен пользователем — 409 `{ error, code: "render-stopped", key }` (SLW-D13).
    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "solo-levels") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }
      const requestedPath = url.searchParams.get("path")
      if (requestedPath === null || requestedPath.trim() === "") {
        return errorResponse(400, "path query parameter is required")
      }
      const soloRaw = (url.searchParams.get("solo") ?? "").split(",").map((aPart) => aPart.trim()).filter((aPart) => aPart !== "")
      const solo = soloRaw.map((aPart) => Number(aPart))
      if (solo.length === 0 || solo.some((aId) => !Number.isInteger(aId) || aId < 0)) {
        return errorResponse(400, "solo query parameter must be a non-empty list of voice ids")
      }
      // score-levels-wait SLW-D6: ответ обещан не позже P (+ доставка); ответ дольше P + 500 мс — строка следа с
      // разбивкой по фазам (корни доступа, путь, файл, работа службы): что держало опрос, когда диск занят рендерами.
      // Пробник A2 (SLW1.5) мерил до 13 с: чтение расписания для ключа работы и проверки файла ждали диск, занятый
      // тремя рендерами по 2,5 ГБ. Поэтому опрос пары, чей файл уже проверен (`soloLevelsCheckedPaths`), ограничен
      // сроком P (+ `SOLO_LEVELS_DEADLINE_SLACK_MS`: на здоровом диске полный путь сам отвечает в P и этот срок не
      // срабатывает): не уложился — ответ «ещё считается» из памяти службы (`pendingNow`), полный путь доходит в
      // фоне. Первый запрос пары (идущей работы нет) ждёт полный путь, как прежде.
      const checkedPath = soloLevelsCheckedPaths.get(requestedPath)
      const full = handleSoloLevels(requestedPath, solo)
      if (checkedPath === undefined || soloLevels.pendingNow === undefined) return await full
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<null>((aResolve) => {
        deadlineTimer = setTimeout(() => aResolve(null), SOLO_LEVELS_POLL_MS + SOLO_LEVELS_DEADLINE_SLACK_MS)
      })
      const first = await Promise.race([full, deadline])
      clearTimeout(deadlineTimer)
      if (first !== null) return first
      const now = soloLevels.pendingNow(checkedPath, solo)
      if (now === null) return await full
      // Полный путь доходит в фоне; его отказ уже некому отдавать — не дать ему стать необработанным.
      full.catch(() => undefined)
      traceSoloLevels(`solo-levels ответ из памяти по сроку P solo=${solo.join(",")}`)
      return jsonResponse(now)
    }

    async function handleSoloLevels(requestedPath: string, solo: readonly number[]): Promise<Response> {
      const startedAt = Date.now()
      const phases: string[] = []
      const mark = (aName: string, aSince: number): number => {
        const at = Date.now()
        phases.push(`${aName}=${at - aSince}`)
        return at
      }
      try {
        const roots = await getAudioAccessRoots()
        let at = mark("корни", startedAt)
        // Проверка пути с ограниченными корнями зовёт realpathSync (audio-file-utils.ts) — СИНХРОННО: при диске, занятом
        // рендерами, она стояла до секунды и держала весь цикл событий сервера. Опрос раз в P проверенного пути при тех
        // же корнях берёт результат прошлой проверки; другие корни (Настройки) — проверка заново.
        const checkKey = `${JSON.stringify(roots)}\u0000${requestedPath}`
        const checked = soloLevelsResolvedPaths.get(checkKey)
        const resolvedFile = checked ?? resolveAllowedAudioFilePath(requestedPath, roots)
        at = mark("путь", at)
        if (resolvedFile === null) {
          return errorResponse(403, "Requested audio file is outside the allowed roots or has an unsupported type")
        }
        if (resolvedFile.fileKind !== "gnaural") {
          return errorResponse(400, "solo levels are for schedules (.gnaural)")
        }
        const exists = await ensureFile(resolvedFile.filePath)
        at = mark("файл", at)
        if (!exists) {
          return errorResponse(404, "Audio file not found")
        }
        soloLevelsCheckedPaths.set(requestedPath, resolvedFile.filePath)
        soloLevelsResolvedPaths.set(checkKey, resolvedFile)
        try {
          const answer = await soloLevels.get(resolvedFile.filePath, solo)
          mark("работа", at)
          return jsonResponse(answer)
        } catch (error) {
          mark("работа", at)
          if (error instanceof RenderStoppedError) return renderStoppedResponse(error)
          const message = error instanceof Error ? error.message : "Failed to measure the voice levels"
          return errorResponse(500, message)
        }
      } finally {
        const total = Date.now() - startedAt
        if (total > SOLO_LEVELS_POLL_MS + 500) {
          traceSoloLevels(`solo-levels медленный ответ ms=${total} ${phases.join(" ")} solo=${solo.join(",")}`)
        }
      }
    }

    // GT6.1 (owner req. 13, GT-D11): audio cache management. GET = summary (total + per-source +
    // orphans); DELETE = remove by entry (cacheFile), by source, or all. Deletions are guarded to the
    // cache dirs, so no arbitrary path can be removed.
    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "cache") {
      if (aRequest.method === "GET") {
        return jsonResponse(await audioCacheManifest.summary())
      }
      if (aRequest.method === "DELETE") {
        const all = url.searchParams.get("all")
        const source = url.searchParams.get("source")
        const cacheFile = url.searchParams.get("cacheFile")
        // QF11 (F-0078): the answer is what the delete actually did — `{deleted, failed: [{cacheFile, code}]}`.
        // A file another program holds is NOT reported as deleted any more; the client names the reason.
        if (all === "1" || all === "true") {
          return jsonResponse(await audioCacheManifest.clearAll())
        }
        if (source !== null && source.trim() !== "") {
          return jsonResponse(await audioCacheManifest.deleteBySource(source))
        }
        if (cacheFile !== null && cacheFile.trim() !== "") {
          const result = await audioCacheManifest.deleteEntry(cacheFile)
          return result !== null ? jsonResponse(result) : errorResponse(400, "cacheFile is not inside the cache directory")
        }
        return errorResponse(400, "DELETE requires one of: all=1, source, or cacheFile")
      }
      return errorResponse(405, "Method not allowed")
    }

    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "schedule") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      const requestedPath = url.searchParams.get("path")
      if (requestedPath === null || requestedPath.trim() === "") {
        return errorResponse(400, "path query parameter is required")
      }

      const resolvedFile = resolveAllowedAudioFilePath(
        requestedPath,
        await getAudioAccessRoots(),
      )
      if (resolvedFile === null) {
        return errorResponse(403, "Requested audio file is outside the allowed roots or has an unsupported type")
      }

      if (resolvedFile.fileKind !== "gnaural") {
        return errorResponse(400, "Only .gnaural files support schedule export")
      }

      if (!(await ensureFile(resolvedFile.filePath))) {
        return errorResponse(404, "Audio file not found")
      }

      return dumpGnauralSchedule(resolvedFile.filePath)
    }

    if (
      segments.length === 4 &&
      segments[1] === "audio" &&
      segments[2] === "schedule" &&
      segments[3] === "voice-state"
    ) {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (isRecord(body) && typeof body.path === "string" && Array.isArray(body.patches)) {
          const filePath = body.path
          const patches = body.patches
            .map(parseAudioScheduleVoicePatch)
            .filter((patch): patch is AudioScheduleVoicePatchInput => patch !== null)

          if (patches.length !== body.patches.length || patches.length === 0) {
            return errorResponse(400, "patches must be a non-empty array of valid voice-state patches")
          }

          const result = await gnauralEditorStore.patchVoiceStates(
            patches.map((patch) => ({
              path: filePath,
              voiceId: patch.voiceId,
              hidden: patch.hidden,
              muted: patch.muted,
              color: patch.color,
            })),
            await getAudioAccessRoots(),
          ) as AudioScheduleVoiceBatchPatchResponse

          applyLiveVoiceMuteUpdates(result.filePath, patches, result.items)
          return jsonResponse(result)
        }

        if (
          !isRecord(body) ||
          typeof body.path !== "string" ||
          typeof body.voiceId !== "number" ||
          !Number.isInteger(body.voiceId)
        ) {
          return errorResponse(400, "path and integer voiceId are required")
        }

        if (body.hidden !== undefined && typeof body.hidden !== "boolean") {
          return errorResponse(400, "hidden must be a boolean")
        }

        if (body.muted !== undefined && typeof body.muted !== "boolean") {
          return errorResponse(400, "muted must be a boolean")
        }

        if (body.color !== undefined && typeof body.color !== "string") {
          return errorResponse(400, "color must be a string")
        }

        if (body.hidden === undefined && body.muted === undefined && body.color === undefined) {
          return errorResponse(400, "At least one of hidden, muted, or color is required")
        }

        const result = await gnauralEditorStore.patchVoiceState({
          path: body.path,
          voiceId: body.voiceId,
          hidden: body.hidden,
          muted: body.muted,
          color: body.color,
        }, await getAudioAccessRoots())
        applyLiveVoiceMuteUpdates(result.filePath, [{ voiceId: body.voiceId, muted: body.muted }], [result])

        return jsonResponse(result)
      } catch (error) {
        return mapGnauralEditorError(error)
      }
    }

    if (segments.length === 3 && segments[1] === "audio" && segments[2] === "editor") {
      if (aRequest.method !== "GET") {
        return errorResponse(405, "Method not allowed")
      }

      const requestedPath = url.searchParams.get("path")
      if (requestedPath === null || requestedPath.trim() === "") {
        return errorResponse(400, "path query parameter is required")
      }

      try {
        return jsonResponse(await gnauralEditorStore.loadDocument(requestedPath, await getAudioAccessRoots()))
      } catch (error) {
        return mapGnauralEditorError(error)
      }
    }

    if (segments.length === 4 && segments[1] === "audio" && segments[2] === "editor" && segments[3] === "save") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (
          !isRecord(body) ||
          typeof body.path !== "string" ||
          typeof body.content !== "string" ||
          typeof body.expectedModifiedAtMs !== "number" ||
          !Number.isFinite(body.expectedModifiedAtMs)
        ) {
          return errorResponse(400, "path, content, and expectedModifiedAtMs are required")
        }

        return jsonResponse(await gnauralEditorStore.saveDocument({
          path: body.path,
          content: body.content,
          expectedModifiedAtMs: body.expectedModifiedAtMs,
        }, await getAudioAccessRoots()))
      } catch (error) {
        return mapGnauralEditorError(error)
      }
    }

    // track-editor TE5.1 (TE-D12): validate the per-voice XML escape hatch WITHOUT writing the file.
    // The client splices the user's <voice> block into the current document and sends the whole
    // candidate; Gnaural.exe is the judge, and its parsed schedule is what comes back on success.
    if (segments.length === 4 && segments[1] === "audio" && segments[2] === "editor" && segments[3] === "validate") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }

      try {
        const body = await parseJsonBody(aRequest)
        if (!isRecord(body) || typeof body.path !== "string" || typeof body.content !== "string") {
          return errorResponse(400, "path and content are required")
        }

        // The same roots gate as every other file route: a candidate is validated only for a file the
        // caller is allowed to touch, and only where a .gnaural may live.
        const resolvedFile = resolveAllowedAudioFilePath(body.path, await getAudioAccessRoots())
        if (resolvedFile === null || resolvedFile.fileKind !== "gnaural") {
          return errorResponse(403, "Requested audio file is outside the allowed roots or is not a .gnaural")
        }

        return await validateGnauralCandidate(resolvedFile.filePath, body.content, body.withSchedule === true)
      } catch (error) {
        return mapGnauralEditorError(error)
      }
    }

    // IR6.1: client diagnostics sink -> server/var/ui-diag.log. Instrumentation only; see ui-diag-log.ts.
    if (segments.length === 2 && segments[1] === "ui-diag") {
      if (aRequest.method !== "POST") {
        return errorResponse(405, "Method not allowed")
      }
      const body = await parseJsonBody(aRequest)
      if (!isRecord(body)) {
        return errorResponse(400, "body must be an object")
      }
      if (body.reset === true) {
        uiDiagReset()
      }
      const lines = Array.isArray(body.lines)
        ? body.lines.filter((line): line is string => typeof line === "string")
        : []
      return jsonResponse({ written: uiDiagAppend(lines) })
    }

    // track-editor TE1.2 (TE-D1): /api/audio/editor/{autosave,history,history/content,history/restore}
    // are gone with the `.history` subsystem. /api/audio/editor and /api/audio/editor/save stay —
    // the VISUAL editor's Save uses them (fetch → patchGnauralXml → save → loadGnauralSchedule).

    // GCY3.6: не ручка компонента — null. Хвост «404 API route not found» стоит у каркаса
    // (HostKitCore/server/start.ts) после ВСЕХ модулей: у хоста рядом свои /api-ручки.
    return null
  }

  return handleGnauralApiRequest
}
