// project-store PR1.5 (PR-D5): UI client for the "Project" entity REST surface (/api/projects*),
// modeled on audio-api.ts. The reactive layer (debounced section writes, flush on file switch)
// lives in composables/use-project.ts — subsystems normally go through that, not this file.
import type {
  ProjectInfo,
  ProjectListResponse,
  ProjectRelinkRequest,
  ProjectSectionPutRequest,
  ProjectShadowPutRequest,
  ProjectShadowPutResponse,
  ProjectShadowResponse,
  ProjectSectionResponse,
  ProjectSettingsPatchRequest,
  ProjectSettingsResponse,
  ProjectUndoLogAppendRequest,
  ProjectUndoLogAppendResponse,
  ProjectUndoLogBranchesResponse,
  ProjectUndoLogChainResponse,
  ProjectUndoLogCommitType,
  ProjectUndoLogDeleteBranchRequest,
  ProjectUndoLogDeleteBranchResponse,
  ProjectUndoLogRefsRequest,
  ProjectUndoLogRefsResponse,
} from '@protocol'
import { perfLog, perfNow } from './composables/perf-log'
import { resilientFetch } from './resilient-request'

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

/** F-0013: an HTTP failure that still knows its status — «проект удалён» (404) must be
 *  distinguishable from a network hiccup by the caller, not by parsing a message. */
export class ProjectApiError extends Error {
  public readonly status: number

  public constructor(aMessage: string, aStatus: number) {
    super(aMessage)
    this.name = 'ProjectApiError'
    this.status = aStatus
  }
}

export const isProjectGoneError = (aError: unknown): boolean =>
  aError instanceof ProjectApiError && (aError.status === 404 || aError.status === 410)

/** Текст, которым СТАРЫЙ сервер отвечает на неизвестный маршрут: `errorResponse(404, …)` в самом
 *  конце его роутера (MindWaveCore/server/server.ts). Литерал, а не догадка по статусу: «проекта
 *  нет» — тоже 404, и по коду их не различить. */
const API_ROUTE_NOT_FOUND_MESSAGE = 'API route not found'

/**
 * NP2.4, память «Новая ручка ломает mounted»: ручки NP2.1-NP2.3 появились в сервере позже клиента,
 * и на сервере прошлой сборки они дают 404. Такой отказ обязан превращаться в СООБЩЕНИЕ, а не
 * обрывать инициализацию — голый `.json()` на новой ручке однажды уже унёс с собой весь `mounted`,
 * и владелец увидел это как «не работает мышка».
 *
 * `isProjectGoneError` на этом же отказе тоже отвечает true (статус тот же 404) — и это не
 * ослаблено намеренно: его читают очередь журнала и `use-project`, где ручки старые и до
 * несуществующего маршрута дело не доходит. Кто различает оба случая — зовёт эту проверку ПЕРВОЙ
 * либо, что проще и надёжнее, разбирает отказ через `describeProjectApiFailure`.
 */
export const isApiRouteMissingError = (aError: unknown): boolean =>
  aError instanceof ProjectApiError && aError.status === 404 && aError.message === API_ROUTE_NOT_FOUND_MESSAGE

export type ProjectApiFailureKind =
  /** Ручки нет на этом сервере (старая сборка) — «обнови программу», а не «проект сломан». */
  | 'route-missing'
  /** Проект/документ исчез (404 «Project not found», «Source file not found», 410). */
  | 'gone'
  /** Отказ по состоянию: коллизия имени, файл занят проигрыванием, переименование в себя. */
  | 'conflict'
  /** Отказ по форме запроса: негодное имя, не абсолютный путь, отсутствующее поле умолчаний. */
  | 'bad-request'
  /** Ответа не было вовсе: сервер молчит или не слушает (resilient-request уже отповторял своё). */
  | 'network'
  /** Всё остальное, включая 500: показываем текст сервера, как есть. */
  | 'other'

export interface ProjectApiFailure {
  readonly kind: ProjectApiFailureKind
  /** Сообщение сервера (или текст сбоя сети) — уже человеческое, английское, как у всего стора. */
  readonly message: string
}

/**
 * Один разбор отказа на всех вызывающих NP3.2-NP3.4. Заведён здесь, а не у каждого диалога, по той
 * же причине, по которой сроки запросов свели в одну обёртку (F-0024): три копии одного разбора
 * разъезжаются, и разъезжается та копия, которую реже правят.
 *
 * Текстов для интерфейса тут НЕТ: ключи i18n принадлежат вызывающему, который знает, о какой
 * операции идёт речь («не удалось переименовать» ≠ «не удалось создать»). Отсюда уходит ВИД отказа
 * и сообщение сервера, которое вызывающий может показать подробностью.
 */
export const describeProjectApiFailure = (aError: unknown): ProjectApiFailure => {
  if (!(aError instanceof ProjectApiError)) {
    // Сюда приходит и обрыв по сроку, и отвергнутое соединение: `resilientFetch` бросает исходную
    // ошибку после всех своих попыток, и ProjectApiError она не является по построению.
    return { kind: 'network', message: aError instanceof Error ? aError.message : String(aError) }
  }

  // Порядок важен: «маршрута нет» — тоже 404, и общая проверка «проект исчез» поймала бы его первой.
  if (isApiRouteMissingError(aError)) return { kind: 'route-missing', message: aError.message }
  if (aError.status === 404 || aError.status === 410) return { kind: 'gone', message: aError.message }
  if (aError.status === 409) return { kind: 'conflict', message: aError.message }
  if (aError.status === 400) return { kind: 'bad-request', message: aError.message }
  return { kind: 'other', message: aError.message }
}

/** Расширение документа проекта. Совпадает с `PROJECT_SOURCE_EXTENSION` сервера. */
const GNAURAL_EXTENSION = '.gnaural'

/**
 * NP-D5: дописать `.gnaural` к имени, которое набрал владелец. Работа именно КЛИЕНТА: сервер
 * расширение ТРЕБУЕТ и не дописывает — у копии (NP-D4) оно требуется тоже, и два разных правила на
 * один вопрос «как называется документ проекта» разъехались бы при первой правке
 * (project-store.ts, комментарий к requireRenameFileName).
 *
 * Регистр уже имеющегося расширения СОХРАНЯЕТСЯ: сервер сверяет его свёрнутым в нижний, а на диске
 * должно остаться ровно то, что набрал владелец. Точка внутри имени расширением не считается —
 * «my.preset» станет «my.preset.gnaural», а не подменит «.preset».
 *
 * Пустое имя возвращается как есть: дописав расширение, мы получили бы «.gnaural» — скрытый файл,
 * и сервер отказал бы по причине F-0011 вместо честного «newName is required».
 */
export const ensureGnauralExtension = (aName: string): string => {
  if (aName.trim() === '') return aName
  const lastDot = aName.lastIndexOf('.')
  const hasExtension = lastDot >= 0 && aName.slice(lastDot).toLowerCase() === GNAURAL_EXTENSION
  return hasExtension ? aName : `${aName}${GNAURAL_EXTENSION}`
}

// --- new-project NP2.4: типы четырёх новых ручек (NP-D18) ---------------------------------------
//
// Объявлены ЗДЕСЬ, а не в `SharedPasCore/ts/protocol.ts`, — решение NP-D18, и серверные половины
// (`server/noname-template.ts`, `server/project-store.ts`) объявлены у себя по той же причине:
// разделяемым тип станет тогда, когда его начнёт читать Pascal. Зеркало ручное, и сходство держит
// не компилятор, а замок project-api.test.ts: он шлёт ровно те тела, которые разбирает маршрут.

/**
 * NP-D16: «Умолчания нового проекта» из клиентских Настроек — ОДИН объект, который уезжает и в
 * `create-default`, и в `reset-default`. Сервер своих умолчаний НЕ ЗНАЕТ: отсутствующее поле — это
 * 400 «new-project defaults: … is required», а не повод подставить чужое число. Значения этих полей
 * в клиентском коде этого слоя тоже отсутствуют: их держит стор Настроек (NP3.1).
 */
export interface NewProjectDefaults {
  /** Длительность расписания, секунды (> 0). Время ВТОРОЙ точки голоса; первая всегда в нуле. */
  readonly durationSec: number
  /** Базовая частота, Гц — атрибут `basefreq` (ноль законен: шум и PCM). */
  readonly baseFreq: number
  /** Частота биений, Гц, ПОЛНАЯ — ровно то, что стоит в атрибуте `beatfreq` и что показывает
   *  редактор («Beat freq»). Модель хранит половину; деление на 2 делает сервер. */
  readonly beatFreq: number
  /** Громкость левого канала точки, 0..1 — `volume_left`. */
  readonly volL: number
  /** Громкость правого канала точки, 0..1 — `volume_right`. */
  readonly volR: number
  /** Тип голоса — НОМЕР из таблицы движка (VOICE_TYPES, composables/voice-types.ts); binaural = 0. */
  readonly voiceTypeIndex: number
}

/**
 * NP2.5 (NP-D20): ответ ручки хранения умолчаний. `defaults: null` означает «сервер умолчаний ещё
 * не видел» — именно null, а не подставленный объект: у сервера своих значений нет (NP-D16), и
 * знать об этом состоянии клиенту надо правду. PUT отвечает тем, что сервер теперь ДЕЙСТВИТЕЛЬНО
 * подставит в `--fallback-duration`, а не эхом присланного тела.
 */
export interface NewProjectDefaultsResponse {
  readonly defaults: NewProjectDefaults | null
}

export interface DefaultProjectResult {
  /** Абсолютный путь `<userDataRoot>/documents/noname.gnaural` — его открывают штатным
   *  `useAudioFileSelection.selectExternalPath` (NP-D2, делает это NP3.2). */
  readonly path: string
  readonly project: ProjectInfo
  /** true — файла не было и он создан из заготовки; false — уже лежал, и его НЕ тронули. */
  readonly created: boolean
}

export interface DefaultProjectResetResult {
  readonly path: string
  readonly project: ProjectInfo
}

export interface ProjectCopyResult {
  /** Абсолютный путь НОВОГО документа — работа продолжается в копии (NP-D4). */
  readonly path: string
  readonly project: ProjectInfo
}

export interface ProjectRenameResult {
  /** Абсолютный путь ПЕРЕИМЕНОВАННОГО документа. Переоткрытие по нему пересоздаёт
   *  SpectrogramSession, вотчеры и сессию движка штатно (NP-D5). */
  readonly path: string
  readonly project: ProjectInfo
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

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const perfStart = perfNow()
  // F-0026 (IW2.2): через обёртку со сроком и повтором — см. resilient-request.ts. Срок у дописки
  // журнала (F-0024) остаётся своим: вызывающий передаёт его сигналом, и обёртка его уважает.
  const response = await resilientFetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })

  const text = await response.text()
  perfLog(`fetch ${init?.method ?? 'GET'} ${path}`, perfStart, { status: response.status, resBytes: text.length })
  const payload = parseJsonText(text, `Invalid JSON response from ${path}`)

  if (!response.ok) {
    // F-0013: код ответа обязан доживать до вызывающего. Раньше наружу летел голый Error, и
    // «проект удалён» (404) было не отличить от сетевого сбоя — очередь журнала молча копила
    // отказы в мёртвый id. Текст сообщения сохраняем прежним, добавляем поле status.
    const message = isRecord(payload) && typeof payload.error === 'string'
      ? payload.error
      : `Request failed with status ${response.status}`
    throw new ProjectApiError(message, response.status)
  }

  return payload as T
}

export const projectApi = {
  /** Find-or-create the project for a source file; provisions the folder server-side. */
  openProject(path: string, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/open', {
      method: 'POST',
      body: JSON.stringify({ path }),
      signal,
    })
  },

  fetchProjects(signal?: AbortSignal): Promise<ProjectListResponse> {
    return requestJson<ProjectListResponse>('/api/projects', { method: 'GET', cache: 'no-store', signal })
  },

  fetchProject(id: string, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>(`/api/projects/info?id=${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  fetchSection(id: string, name: string, signal?: AbortSignal): Promise<ProjectSectionResponse> {
    const search = new URLSearchParams({ id, name })
    return requestJson<ProjectSectionResponse>(`/api/projects/section?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  /** value: null removes the section. keepalive only for the unload flush — a >64 KB keepalive body is
   *  refused by the browser (TypeError: Failed to fetch), so regular debounced writes must NOT use it. */
  putSection(request: ProjectSectionPutRequest, signal?: AbortSignal, keepalive = false): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/section', {
      method: 'POST',
      body: JSON.stringify(request),
      keepalive,
      signal,
    })
  },

  // shadow-model SM2.1: the schedule shadow (ids + the source hash they belong to).
  fetchShadow(id: string, signal?: AbortSignal): Promise<ProjectShadowResponse> {
    const search = new URLSearchParams({ id })
    return requestJson<ProjectShadowResponse>(`/api/projects/shadow?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  /** keepalive only on the unload flush, like putSection — a shadow written after the window is
   *  gone is worthless, but one lost on exit merely costs a re-mint on the next open. */
  putShadow(request: ProjectShadowPutRequest, signal?: AbortSignal, keepalive = false): Promise<ProjectShadowPutResponse> {
    return requestJson<ProjectShadowPutResponse>('/api/projects/shadow', {
      method: 'POST',
      body: JSON.stringify(request),
      keepalive,
      signal,
    })
  },

  // undo-versioned-log VL4.1 (VL-D4): the append-only commit log transport (/api/projects/undo-log*).
  fetchUndoLogChain(
    id: string,
    options: { from?: string; limit?: number; untilType?: ProjectUndoLogCommitType } = {},
    signal?: AbortSignal,
  ): Promise<ProjectUndoLogChainResponse> {
    const search = new URLSearchParams({ id })
    if (options.from !== undefined) {
      search.set('from', options.from)
    }
    if (options.limit !== undefined) {
      search.set('limit', String(options.limit))
    }
    if (options.untilType !== undefined) {
      search.set('untilType', options.untilType)
    }
    return requestJson<ProjectUndoLogChainResponse>(`/api/projects/undo-log?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  /** A 409 (batch cut at rejectedFrom, S3) carries the same body and is RETURNED, not thrown —
   *  the accepted prefix IS persisted and the caller reconciles by re-reading the chain.
   *  keepalive only for the unload flush (see putSection). */
  async appendUndoLog(
    request: ProjectUndoLogAppendRequest,
    signal?: AbortSignal,
    keepalive = false,
    // IW-D3: срок дописки больше не отдельное правило со своим сигналом, а параметр ОБЩЕЙ обёртки —
    // иначе правил снова стало бы два, и одно из них снова отстало бы от другого (так и вышло с
    // F-0024: срок получила дописка, а соседний fetchEditorDocument остался голым и повис).
    timeoutMs?: number,
  ): Promise<ProjectUndoLogAppendResponse> {
    const perfStart = perfNow()
    const body = JSON.stringify(request)
    const response = await resilientFetch(
      '/api/projects/undo-log/append',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive,
        signal,
      },
      timeoutMs === undefined
        ? { label: 'undo-log/append' }
        : {
            label: 'undo-log/append',
            firstTimeoutMs: timeoutMs,
            // Повтор не может быть длиннее первой попытки: в тестах срок нарочно мал.
            retryTimeoutMs: Math.min(3_000, timeoutMs),
          },
    )
    const text = await response.text()
    perfLog('appendUndoLog', perfStart, {
      commits: request.commits.length,
      reqBytes: body.length,
      status: response.status,
      resBytes: text.length,
    })
    const payload = parseJsonText(text, 'Invalid JSON response from /api/projects/undo-log/append')

    if (!response.ok && response.status !== 409) {
      // F-0013: этот путь ответа — свой (409 возвращается, а не бросается), и код состояния здесь
      // тоже обязан доживать до вызывающего: именно сюда приходит 404 «Project not found», когда
      // проект удалили под нами, и очередь журнала должна отличить это от сетевого сбоя.
      const message = isRecord(payload) && typeof payload.error === 'string'
        ? payload.error
        : `Request failed with status ${response.status}`
      throw new ProjectApiError(message, response.status)
    }

    return payload as ProjectUndoLogAppendResponse
  },

  /** keepalive only for the unload flush — a refs body is tiny, but the rule stays uniform. */
  putUndoLogRefs(request: ProjectUndoLogRefsRequest, signal?: AbortSignal, keepalive = false): Promise<ProjectUndoLogRefsResponse> {
    return requestJson<ProjectUndoLogRefsResponse>('/api/projects/undo-log/refs', {
      method: 'POST',
      body: JSON.stringify(request),
      keepalive,
      signal,
    })
  },

  /** JF4.2: the project has ONE undo log; the `log` selector died with the draft journals. The
   *  different directories, so clearing the main history never drops unapplied drafts. */
  async clearUndoLog(id: string, signal?: AbortSignal): Promise<void> {
    await requestJson<null>('/api/projects/undo-log/clear', {
      method: 'POST',
      body: JSON.stringify({ id }),
      signal,
    })
  },

  // undo-orphan-branches (OB-D5): abandoned lines of the log — list and targeted deletion.
  fetchUndoLogBranches(id: string, signal?: AbortSignal): Promise<ProjectUndoLogBranchesResponse> {
    const search = new URLSearchParams({ id })
    return requestJson<ProjectUndoLogBranchesResponse>(`/api/projects/undo-log/branches?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  /** 409 (not a tip / tagged branch) is THROWN with the server's message — the panel notifies. */
  deleteUndoLogBranch(request: ProjectUndoLogDeleteBranchRequest, signal?: AbortSignal): Promise<ProjectUndoLogDeleteBranchResponse> {
    return requestJson<ProjectUndoLogDeleteBranchResponse>('/api/projects/undo-log/delete-branch', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    })
  },

  relinkProject(request: ProjectRelinkRequest, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/relink', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    })
  },

  // --- new-project NP2.4/NP3.1: пять ручек NP2.1-NP2.3 и NP2.5 ---------------------------------
  //
  // Все пять — НОВЫЕ маршруты, и на сервере прошлой сборки каждая отвечает 404 «API route not
  // found». Ни одну из них нельзя звать голой в инициализации: отказ обязан дойти до владельца
  // сообщением (`describeProjectApiFailure` выше, вид `route-missing`), а не оборвать `mounted` —
  // память «Новая ручка ломает mounted».

  /**
   * NP2.5 (NP-D20): отдать серверу умолчания Настроек НА ХРАНЕНИЕ. Сервер их не придумывает и не
   * правит — он ими дополняет `--fallback-duration` в рендере расписания без собственного конца,
   * поэтому узнать их он обязан ДО первого рендера, а не только когда владелец создаст проект.
   * Зовёт её стор `stores/new-project-defaults.ts` — при старте и при каждой смене (NP3.1).
   *
   * Тело — `{defaults}`, ровно как у `create-default`/`reset-default`: маршрут читает
   * `body.defaults` и на негодную форму отвечает 400 с текстом «new-project defaults: …».
   */
  putNewProjectDefaults(defaults: NewProjectDefaults, signal?: AbortSignal): Promise<NewProjectDefaultsResponse> {
    return requestJson<NewProjectDefaultsResponse>('/api/new-project-defaults', {
      method: 'PUT',
      body: JSON.stringify({ defaults }),
      signal,
    })
  },

  /** NP-D2: проект по умолчанию — создаётся из заготовки, если файла нет; если есть, возвращается
   *  его путь и файл НЕ трогается. Умолчания приходят из Настроек (NP-D16), своих у сервера нет. */
  createDefaultProject(defaults: NewProjectDefaults, signal?: AbortSignal): Promise<DefaultProjectResult> {
    return requestJson<DefaultProjectResult>('/api/projects/create-default', {
      method: 'POST',
      body: JSON.stringify({ defaults }),
      signal,
    })
  },

  /** NP-D3 «Очистить»: папка проекта сносится вместе с журналом, файл переписывается той же
   *  заготовкой. Путь и id остаются прежними — это тот же проект без истории. Диалог — NP3.3. */
  resetDefaultProject(defaults: NewProjectDefaults, signal?: AbortSignal): Promise<DefaultProjectResetResult> {
    return requestJson<DefaultProjectResetResult>('/api/projects/reset-default', {
      method: 'POST',
      body: JSON.stringify({ defaults }),
      signal,
    })
  },

  /** NP-D4 «Сохранить как»: копия документа И папки проекта под новым путём. `targetPath` —
   *  АБСОЛЮТНЫЙ путь с расширением `.gnaural` (каталог по умолчанию предлагает клиент, NP-D1);
   *  исходный проект не меняется, а работа продолжается в копии — её открывают по `path`. */
  copyProject(id: string, targetPath: string, signal?: AbortSignal): Promise<ProjectCopyResult> {
    return requestJson<ProjectCopyResult>('/api/projects/copy', {
      method: 'POST',
      body: JSON.stringify({ id, targetPath }),
      signal,
    })
  },

  /** NP-D5 «Переименовать»: документ и папка проекта одной серверной операцией. `newName` — ИМЯ
   *  ФАЙЛА С РАСШИРЕНИЕМ (сервер его требует, а не дописывает): вызывающий пропускает набранное
   *  владельцем через `ensureGnauralExtension`. После успеха клиенту остаётся своё — перенести
   *  per-path ключи (`composables/per-path-storage`), поправить `recentFiles` и переоткрыть новый
   *  путь штатным `selectExternalPath`. */
  renameProject(id: string, newName: string, signal?: AbortSignal): Promise<ProjectRenameResult> {
    return requestJson<ProjectRenameResult>('/api/projects/rename', {
      method: 'POST',
      body: JSON.stringify({ id, newName }),
      signal,
    })
  },

  async deleteProject(id: string, signal?: AbortSignal): Promise<void> {
    await requestJson<null>(`/api/projects?id=${encodeURIComponent(id)}`, { method: 'DELETE', signal })
  },

  // PR5.1/PR5.2 (PR-D10): one-file text bundle export/import.
  exportProject(id: string, signal?: AbortSignal): Promise<unknown> {
    return requestJson<unknown>(`/api/projects/export?id=${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  },

  importProject(bundle: unknown, overwrite: boolean, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/import', {
      method: 'POST',
      body: JSON.stringify({ bundle, overwrite }),
      signal,
    })
  },

  // PR4.3: open the project folder in the OS file manager (Windows desktop host).
  async revealProject(id: string, signal?: AbortSignal): Promise<void> {
    await requestJson<null>('/api/projects/reveal', {
      method: 'POST',
      body: JSON.stringify({ id }),
      signal,
    })
  },

  // PR3.1 (PR-D6): the user-data root setting.
  fetchProjectSettings(signal?: AbortSignal): Promise<ProjectSettingsResponse> {
    return requestJson<ProjectSettingsResponse>('/api/project-settings', { method: 'GET', cache: 'no-store', signal })
  },

  updateProjectSettings(request: ProjectSettingsPatchRequest, signal?: AbortSignal): Promise<ProjectSettingsResponse> {
    return requestJson<ProjectSettingsResponse>('/api/project-settings', {
      method: 'PATCH',
      body: JSON.stringify(request),
      signal,
    })
  },
} as const
