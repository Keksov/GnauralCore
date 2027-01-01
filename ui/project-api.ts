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
} from './protocol'
import { perfLog, perfNow } from './composables/perf-log'
// NP3.3: шесть умолчаний нового проекта объявлены там, где живёт правило заготовки, — см. ниже.
import type { NewProjectDefaults } from './composables/noname-template'
import {
  CALLER_TELLS,
  idempotent,
  longWork,
  NO_EDIT,
  notIdempotent,
  OutcomeUnknownError,
  resilientFetch,
  type ResilientRequestOptions,
} from './resilient-request'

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
 *  нет» — тоже 404, и по коду их не различить. Литерал на клиенте ОДИН: его берёт и двойник для
 *  `AudioApiError` (audio-api.ts, `isAudioApiRouteMissingError`, pcm-viz PCV-D13). */
export const API_ROUTE_NOT_FOUND_MESSAGE = 'API route not found'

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

/** Начало отказа журнала «такого коммита нет» — ДОСЛОВНО из version-log-store.ts (`Unknown commit: ${…}`,
 *  сверяет замок с исходником сервера). */
export const SERVER_UNKNOWN_COMMIT_PREFIX = 'Unknown commit: '

/**
 * QF12 (замечание 3 критика): отказ удаления ветки значит «ветки с этой верхушкой уже нет» — удалили
 * (в том числе первой попыткой, ответ на которую не дошёл), съела сборка мусора, список устарел. Для
 * удаления это достигнутая цель, а не отказ. Только 404 и только про ЭТУ верхушку: «Project not found»
 * (тоже 404) — другое.
 */
export const isUndoBranchGoneError = (aError: unknown, aTip: string): boolean =>
  aError instanceof ProjectApiError && aError.status === 404 && aError.message === `${SERVER_UNKNOWN_COMMIT_PREFIX}${aTip}`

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
  /**
   * QF12 (F-0080): только у `network` — запрос НЕИДЕМПОТЕНТЕН и ответа не было, поэтому неизвестно,
   * выполнил ли его сервер (копия могла лечь, файл — переименоваться). Повтора не было. Владельцу
   * говорится «действие могло выполниться — проверьте», а не «повторите»
   * (project-name-rules.ts, `describeProjectApiFailureReason`).
   */
  readonly outcomeUnknown?: true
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
  // QF12: неидемпотентный запрос без ответа — тоже «сеть» (для всех, кто различает молчание сервера:
  // не перечитывать после него и т. п.), но с пометкой «исход неизвестен».
  if (aError instanceof OutcomeUnknownError) {
    return { kind: 'network', message: aError.message, outcomeUnknown: true }
  }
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

// --- new-project NP2.4: типы новых ручек (NP-D18) ------------------------------------------------
//
// Объявлены ЗДЕСЬ, а не в `SharedPasCore/ts/protocol.ts`, — решение NP-D18, и серверные половины
// (`server/project-store.ts`) объявлены у себя по той же причине: разделяемым тип станет тогда,
// когда его начнёт читать Pascal. Зеркало ручное, и сходство держит не компилятор, а замок
// project-api.test.ts: он шлёт ровно те тела, которые разбирает маршрут.
//
// ИСКЛЮЧЕНИЕ ОДНО, И ОНО ОБЪЯСНЕНО НИЖЕ: `NewProjectDefaults` уехал туда, где живёт правило
// заготовки, потому что по нему строят заготовку ОБЕ стороны (NP3.3).

/**
 * NP-D16: «Умолчания нового проекта» из клиентских Настроек — ОДИН объект, который уезжает и в
 * `create-default`, и в `reset-default`. Сервер своих умолчаний НЕ ЗНАЕТ: отсутствующее поле — это
 * 400 «new-project defaults: … is required», а не повод подставить чужое число.
 *
 * NP3.3: ОБЪЯВЛЕН НЕ ЗДЕСЬ, а там, где живёт единственное правило заготовки
 * (`composables/noname-template.ts`), — и ре-экспортирован сюда, чтобы ни один импортёр не узнал о
 * переезде. Причина: заготовку строят по этим шести числам ОБЕ стороны (сервер — файл, клиент —
 * модель для критерия NP-D3), и тип, отдельно объявленный у каждого читателя, разъезжается с
 * правилом при первой же правке. Оговорка NP-D18 «зеркало ручное» осталась в силе для четырёх
 * типов ОТВЕТОВ ниже: их Pascal не читает, и разделять их не с кем.
 */
export type { NewProjectDefaults }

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

/**
 * QF8 (замечание 2 критика): события ЖИЗНИ проекта, которые меняют, чему принадлежат недописанные
 * секции (use-project.ts). «Очистить» стирает проект под тем же id — недописанное стёртого проекта не
 * имеет права лечь в чистый; удаление — тоже; переименование переносит проект под новый id. Объявлены
 * ЗДЕСЬ, у самих ручек, а не у их вызывающих: вызывающих несколько (форма «Новый», «Сохранить как» из
 * noname, Настройки), и следующий забыл бы сказать.
 */
export type ProjectLifecycleEvent =
  | { readonly type: 'reset-start' }
  /** `project` — сброшенный проект; null — сброс не состоялся ИЛИ (QF12) его исход неизвестен:
   *  `outcomeUnknown` — сервер не ответил, а сброс неидемпотентен и не повторялся, так что noname мог
   *  быть стёрт; `path` — путь noname, как его знает вызывающий (по нему выбрасываются недописанные
   *  секции стёртого, может быть, проекта — id без ответа сервера не узнать). */
  | {
      readonly type: 'reset-end'
      readonly project: ProjectInfo | null
      readonly outcomeUnknown?: true
      readonly path?: string | null
    }
  | { readonly type: 'deleted'; readonly projectId: string }
  | { readonly type: 'renamed'; readonly fromId: string; readonly project: ProjectInfo; readonly path: string }

const lifecycleListeners = new Set<(aEvent: ProjectLifecycleEvent) => void>()

export function onProjectLifecycle(aListener: (aEvent: ProjectLifecycleEvent) => void): () => void {
  lifecycleListeners.add(aListener)
  return () => lifecycleListeners.delete(aListener)
}

function emitProjectLifecycle(aEvent: ProjectLifecycleEvent): void {
  for (const listener of lifecycleListeners) {
    try {
      listener(aEvent)
    } catch (error) {
      console.warn('[project-api] слушатель жизни проекта упал:', error)
    }
  }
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

// QF9 (F-0075) — ЧТО ЗНАЧИТ ОТКАЗ ЗАПРОСА, НА КОТОРЫЙ СЕРВЕР ТАК И НЕ ОТВЕТИЛ. Одно правило на все
// ручки, объявленное у каждого метода ниже (resilient-request.ts, `carries` и `reportFailure`):
//   * запрос несёт правку (секции, тень, журнал и его ссылки) — умолчание обёртки: свидетель IW2.4
//     говорит «правка не записана»;
//   * правки в запросе нет (чтение, служебный запрос, действие, о котором вызывающий говорит сырым
//     текстом или молчит) — `NO_EDIT`: свидетель говорит «сервер не ответил, запрос не выполнен»;
//   * вызывающий САМ говорит владельцу об отказе словами интерфейса — `CALLER_TELLS`: свидетель
//     молчит, сообщение одно, а не два (так QF1 выключил его у записи документа).
// До QF9 тост на ЛЮБОЙ из них говорил «правка не записана… повторите правку» — и на старте, где
// правок нет вовсе, стоял рядом с собственным сообщением старта (F-0075).
//
// QF12 (F-0080) — ВТОРОЕ ОБЪЯВЛЕНИЕ У КАЖДОГО МЕТОДА: БЕЗОПАСЕН ЛИ ПОВТОР. `idempotent(…)` — второй
// приход того же запроса сервер обрабатывает без вреда и вызывающий понимает ответ правильно;
// `notIdempotent(…)` — нет, и обёртка не повторяет его ни по сроку, ни по обрыву (resilient-request.ts).
// Причина у каждого метода — одной строкой рядом, сверено с сервером (MindWaveCore/server: server.ts,
// project-store.ts, version-log-store.ts); опись с настоящими вызовами — request-idempotency.test.ts.

/** Exported for the component's other API objects (`ui-profiles/ui-profiles-api.ts`): one reading of an answer and of a refusal. */
export async function requestJson<T>(path: string, init?: RequestInit, aResilience?: ResilientRequestOptions): Promise<T> {
  const perfStart = perfNow()
  // F-0026 (IW2.2): через обёртку со сроком и повтором — см. resilient-request.ts. Срок у дописки
  // журнала (F-0024) остаётся своим: вызывающий передаёт его сигналом, и обёртка его уважает.
  const response = await resilientFetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  }, aResilience)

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
  /** Find-or-create the project for a source file; provisions the folder server-side.
   *  QF9 (замечание 2 критика): что значит отказ, решает ВЫЗЫВАЮЩИЙ — у открытия файла своё сообщение
   *  (`CALLER_TELLS`), на пути записи журнала и секций отказ выбрасывает правку («правка не записана»),
   *  у чтений — `NO_EDIT` (use-project.ts, getProjectForPath / openProjectForFile). */
  openProject(path: string, signal?: AbortSignal, aResilience: ResilientRequestOptions = NO_EDIT): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/open', {
      method: 'POST',
      body: JSON.stringify({ path }),
      signal,
    }, idempotent(aResilience)) // QF12: find-or-create в очереди проекта — повтор находит заведённое
  },

  // QF11 (F-0077): отказ списка вкладка Настроек называет словами интерфейса на месте списка
  // (settings/project-settings-failure.ts) — свидетелю тут говорить нечего.
  fetchProjects(signal?: AbortSignal): Promise<ProjectListResponse> {
    return requestJson<ProjectListResponse>('/api/projects', { method: 'GET', cache: 'no-store', signal }, idempotent(CALLER_TELLS))
  },

  fetchProject(id: string, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>(`/api/projects/info?id=${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent(NO_EDIT))
  },

  /** QF12 (п. 8, замечание критика QF13): `aResilience` — у чтения, которое ведёт серия записи секции
   *  (база изменений, QF13 F-0086), об отказе говорит плашка серии, и свидетель там выключен; умолчание —
   *  обычное чтение (`NO_EDIT`), как прежде. */
  fetchSection(id: string, name: string, signal?: AbortSignal, aResilience: ResilientRequestOptions = NO_EDIT): Promise<ProjectSectionResponse> {
    const search = new URLSearchParams({ id, name })
    return requestJson<ProjectSectionResponse>(`/api/projects/section?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent(aResilience))
  },

  /** value: null removes the section. keepalive only for the unload flush — a >64 KB keepalive body is
   *  refused by the browser (TypeError: Failed to fetch), so regular debounced writes must NOT use it.
   *  QF8 (F-0073): `aResilience` — у серии повторов секций (use-project.ts) об отказе говорит её
   *  плашка, и свидетель там выключен; умолчание — запрос с правкой, как прежде. */
  putSection(
    request: ProjectSectionPutRequest,
    signal?: AbortSignal,
    keepalive = false,
    aResilience?: ResilientRequestOptions,
  ): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/section', {
      method: 'POST',
      body: JSON.stringify(request),
      keepalive,
      signal,
    }, idempotent(aResilience)) // QF12: секция пишется целиком (или снимается) — повтор кладёт то же
  },

  // shadow-model SM2.1: the schedule shadow (ids + the source hash they belong to).
  fetchShadow(id: string, signal?: AbortSignal): Promise<ProjectShadowResponse> {
    const search = new URLSearchParams({ id })
    return requestJson<ProjectShadowResponse>(`/api/projects/shadow?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent(NO_EDIT))
  },

  /** keepalive only on the unload flush, like putSection — a shadow written after the window is
   *  gone is worthless, but one lost on exit merely costs a re-mint on the next open. */
  putShadow(request: ProjectShadowPutRequest, signal?: AbortSignal, keepalive = false): Promise<ProjectShadowPutResponse> {
    return requestJson<ProjectShadowPutResponse>('/api/projects/shadow', {
      method: 'POST',
      body: JSON.stringify(request),
      keepalive,
      signal,
    }, idempotent()) // QF12: тень пишется целиком (или снимается) — повтор кладёт то же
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
    }, idempotent(NO_EDIT))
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
      // QF12: дубликат отсеивается сервером по cid (version-log-store, append: `skipped`), а ответ на
      // повтор — тот же успех с теми же refs.
      idempotent(timeoutMs === undefined
        ? { label: 'undo-log/append' }
        : {
            label: 'undo-log/append',
            firstTimeoutMs: timeoutMs,
            // Повтор не может быть длиннее первой попытки: в тестах срок нарочно мал.
            retryTimeoutMs: Math.min(3_000, timeoutMs),
          }),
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
    }, idempotent()) // QF12: ссылки ставятся значениями (putRefs), а не сдвигаются — повтор ставит те же
  },

  /** JF4.2: the project has ONE undo log; the `log` selector died with the draft journals. The
   *  different directories, so clearing the main history never drops unapplied drafts. */
  // QF9: очистка журнала — не правка (её зовут настройка «очищать при закрытии» и сброс истории).
  async clearUndoLog(id: string, signal?: AbortSignal): Promise<void> {
    await requestJson<null>('/api/projects/undo-log/clear', {
      method: 'POST',
      body: JSON.stringify({ id }),
      signal,
    }, idempotent(NO_EDIT)) // QF12: очистка пустого журнала — тот же 204 и то же пустое место
  },

  // undo-orphan-branches (OB-D5): abandoned lines of the log — list and targeted deletion.
  fetchUndoLogBranches(id: string, signal?: AbortSignal): Promise<ProjectUndoLogBranchesResponse> {
    const search = new URLSearchParams({ id })
    return requestJson<ProjectUndoLogBranchesResponse>(`/api/projects/undo-log/branches?${search.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, idempotent(NO_EDIT))
  },

  /** 409 (not a tip / tagged branch) is THROWN with the server's message — the panel notifies.
   *  QF9: панель журнала говорит об отказе своими словами (`audio.undoBranchDeleteFailed`).
   *  QF12: идемпотентно ПО ИСХОДУ (замечание 3 критика QF12), как удаление проекта: удаление идёт в
   *  очереди каталога журнала, повтор встаёт за первой попыткой и после её удачи за миллисекунды получает
   *  404 «Unknown commit: <tip>» — ветки нет, цель достигнута. Это узнаёт вызывающий
   *  (`isUndoBranchGoneError`, use-project.ts → панель перечитывает ветки); 409 на повторе — тот же 409. */
  deleteUndoLogBranch(request: ProjectUndoLogDeleteBranchRequest, signal?: AbortSignal): Promise<ProjectUndoLogDeleteBranchResponse> {
    return requestJson<ProjectUndoLogDeleteBranchResponse>('/api/projects/undo-log/delete-branch', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, idempotent(CALLER_TELLS))
  },

  // QF11: отказ привязки — сообщение вкладки Настроек словами интерфейса.
  // QF12: идемпотентно — проекту ставится отпечаток того же файла; повтор ставит тот же и отвечает тем же.
  relinkProject(request: ProjectRelinkRequest, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/relink', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }, idempotent(CALLER_TELLS))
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
   *
   * QF11 (решение, проверено критиком QF11): свидетель здесь ОСТАЁТСЯ (`NO_EDIT`), хотя у вкладки
   * «Новый проект» есть свой баннер с причиной (F-0079). Стор шлёт умолчания при старте и при каждой
   * правке, а баннер живёт только во вкладке, которую владелец может не открыть никогда: с
   * `CALLER_TELLS` отказ на старте остался бы только в консоли. Тост и баннер во вкладке — не два
   * сообщения об одном: тост — о событии («запрос не выполнен»), баннер — о состоянии («сервер не
   * подтвердил умолчания: причина»). «Одно сообщение — одно место» эту пару чинить не должно.
   */
  putNewProjectDefaults(defaults: NewProjectDefaults, signal?: AbortSignal): Promise<NewProjectDefaultsResponse> {
    return requestJson<NewProjectDefaultsResponse>('/api/new-project-defaults', {
      method: 'PUT',
      body: JSON.stringify({ defaults }),
      signal,
    }, idempotent(NO_EDIT)) // QF12: умолчания запоминаются значением — повтор запоминает те же
  },

  /** NP-D2: проект по умолчанию — создаётся из заготовки, если файла нет; если есть, возвращается
   *  его путь и файл НЕ трогается. Умолчания приходят из Настроек (NP-D16), своих у сервера нет.
   *  QF9 (F-0075): об отказе говорит сообщение старта (AudioPage, `startupFailureMessage`) — тост
   *  «правка не записана» рядом с ним был и вторым сообщением, и неправдой: правок на старте нет.
   *  QF12: НЕ идемпотентно ПО ОТВЕТУ — файл на диске повтор не тронет, но ответит `created: false`
   *  («файл уже лежал»), хотя его написала первая попытка: старт не поставил бы вид заготовки noname
   *  (stores/startup-project.ts, `result.created`). */
  createDefaultProject(defaults: NewProjectDefaults, signal?: AbortSignal): Promise<DefaultProjectResult> {
    return requestJson<DefaultProjectResult>('/api/projects/create-default', {
      method: 'POST',
      body: JSON.stringify({ defaults }),
      signal,
    }, notIdempotent(CALLER_TELLS))
  },

  /** NP-D3 «Очистить»: папка проекта сносится вместе с журналом, файл переписывается той же
   *  заготовкой. Путь и id остаются прежними — это тот же проект без истории. Диалог — NP3.3.
   *  QF9: отказ показывают диалог «Новый» и форма имени — словами интерфейса (NP7.3). */
  //
  // QF12 (замечание 2 критика): `aNonamePath` — путь noname у вызывающего. Нужен ровно на случай, когда
  // ответа нет: тогда `reset-end` несёт «исход неизвестен» и этот путь, а use-project выбрасывает
  // недописанное noname, как при удачном сбросе, — не пускает вид стёртого noname в, может быть, чистый.
  async resetDefaultProject(defaults: NewProjectDefaults, signal?: AbortSignal, aNonamePath?: string): Promise<DefaultProjectResetResult> {
    // QF8: на время запроса недописанные секции ждут; после — секции сброшенного проекта выброшены.
    emitProjectLifecycle({ type: 'reset-start' })
    let result: DefaultProjectResetResult | null = null
    let outcomeUnknown = false
    try {
      // QF12: НЕ идемпотентно, хотя повторный сброс и даёт ту же заготовку. Сброс долог (сносит журнал),
      // а повтор идёт со сроком 3 с и встаёт в очередь noname ЗА первой попыткой: ни один повтор не
      // успевает ответить, и владелец получал «не удалось очистить» при состоявшемся сбросе, а сервер
      // потом выполнял сброс ещё до семи раз — уже после отказа, когда владелец снова работает в noname,
      // и правки, легшие в журнал и файл мимо очереди проекта, стирались бы поздним повтором.
      result = await requestJson<DefaultProjectResetResult>('/api/projects/reset-default', {
        method: 'POST',
        body: JSON.stringify({ defaults }),
        signal,
      }, notIdempotent(CALLER_TELLS))
      return result
    } catch (error) {
      outcomeUnknown = error instanceof OutcomeUnknownError
      throw error
    } finally {
      emitProjectLifecycle(outcomeUnknown
        ? { type: 'reset-end', project: null, outcomeUnknown: true, path: aNonamePath ?? null }
        : { type: 'reset-end', project: result?.project ?? null })
    }
  },

  /** NP-D4 «Сохранить как»: копия документа И папки проекта под новым путём. `targetPath` —
   *  АБСОЛЮТНЫЙ путь с расширением `.gnaural` (каталог по умолчанию предлагает клиент, NP-D1);
   *  исходный проект не меняется, а работа продолжается в копии — её открывают по `path`.
   *  QF12 (F-0080): НЕ идемпотентно — повтор после легшей копии получает 409 «a file already exists»
   *  (project-store.ts, copyProject), и форма сказала бы «имя занято» о собственной копии. */
  copyProject(id: string, targetPath: string, signal?: AbortSignal): Promise<ProjectCopyResult> {
    return requestJson<ProjectCopyResult>('/api/projects/copy', {
      method: 'POST',
      body: JSON.stringify({ id, targetPath }),
      signal,
    }, notIdempotent(CALLER_TELLS)) // QF9: отказ — в форме имени, словами интерфейса (NP7.3)
  },

  /** NP-D5 «Переименовать»: документ и папка проекта одной серверной операцией. `newName` — ИМЯ
   *  ФАЙЛА С РАСШИРЕНИЕМ (сервер его требует, а не дописывает): вызывающий пропускает набранное
   *  владельцем через `ensureGnauralExtension`. После успеха клиенту остаётся своё — перенести
   *  per-path ключи (`composables/per-path-storage`), поправить `recentFiles` и переоткрыть новый
   *  путь штатным `selectExternalPath`.
   *  QF12 (F-0080): НЕ идемпотентно — после удавшегося переименования старого id нет, и повтор получает
   *  404 «Project not found»: форма сказала бы «проекта больше нет» о переименованном проекте. */
  async renameProject(id: string, newName: string, signal?: AbortSignal): Promise<ProjectRenameResult> {
    const result = await requestJson<ProjectRenameResult>('/api/projects/rename', {
      method: 'POST',
      body: JSON.stringify({ id, newName }),
      signal,
    }, notIdempotent(CALLER_TELLS)) // QF9: отказ — в форме имени, словами интерфейса (NP7.3)
    // QF8: недописанное старого id едет за проектом под новый.
    emitProjectLifecycle({ type: 'renamed', fromId: id, project: result.project, path: result.path })
    return result
  },

  // QF11 (F-0077, F-0078): удаление (и сборку сирот), экспорт, импорт и «Открыть папку» вкладка
  // Настроек сопровождает своим сообщением словами интерфейса — свидетель молчит, сообщение одно.
  // До QF11 он оставался, потому что вкладка показывала сырой текст сбоя или молчала (QF9).
  //
  // QF12: удаление ИДЕМПОТЕНТНО ПО ИСХОДУ — повтор после удавшегося удаления получает 404 «Project not
  // found» (project-store.ts, deleteProject: только когда папки нет, F-0083), и это узнаётся как удаление:
  // здесь — событием 'deleted' ниже, у вкладки Настроек — `isProjectAlreadyGone` (QF11).
  async deleteProject(id: string, signal?: AbortSignal): Promise<void> {
    try {
      await requestJson<null>(`/api/projects?id=${encodeURIComponent(id)}`, { method: 'DELETE', signal }, idempotent(CALLER_TELLS))
    } catch (error) {
      // QF8: 404 — папки проекта уже нет (с QF8 сервер отвечает им ТОЛЬКО так, F-0083): для недописанных
      // секций это то же удаление.
      if (isProjectGoneError(error) && !isApiRouteMissingError(error)) emitProjectLifecycle({ type: 'deleted', projectId: id })
      throw error
    }
    // QF8: недописанное удалённого проекта не имеет права его воскресить.
    emitProjectLifecycle({ type: 'deleted', projectId: id })
  },

  // PR5.1/PR5.2 (PR-D10): one-file text bundle export/import.
  exportProject(id: string, signal?: AbortSignal): Promise<unknown> {
    // QF12 (F-0088): чтение, но долгое — сервер на каждом приходе собирает и сериализует бандл со всем
    // журналом (server.ts, export); повтор не успел бы, а работу проделал бы заново. Одна попытка.
    return requestJson<unknown>(`/api/projects/export?id=${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    }, longWork(CALLER_TELLS))
  },

  /** QF12: НЕ идемпотентно. Без `overwrite` повтор после удавшегося импорта получает 409 «A project for
   *  this source file already exists», и вкладка спросила бы «заменить?» о только что импортированном
   *  проекте. С `overwrite` повтор даёт тот же исход, но импорт долог (переписывает журнал), и повторы
   *  встают в очередь проекта за первой попыткой — как у сброса noname: ни один не отвечает вовремя,
   *  владелец получает отказ при состоявшемся импорте, а сервер потом переписывает проект ещё раз,
   *  уже поверх того, что владелец в нём успел сделать. */
  importProject(bundle: unknown, overwrite: boolean, signal?: AbortSignal): Promise<ProjectInfo> {
    return requestJson<ProjectInfo>('/api/projects/import', {
      method: 'POST',
      body: JSON.stringify({ bundle, overwrite }),
      signal,
    }, notIdempotent(CALLER_TELLS))
  },

  // PR4.3: open the project folder in the OS file manager (Windows desktop host).
  // QF12: НЕ идемпотентно — каждый приход открывает окно Проводника (server.ts, reveal): повтор — второе.
  async revealProject(id: string, signal?: AbortSignal): Promise<void> {
    await requestJson<null>('/api/projects/reveal', {
      method: 'POST',
      body: JSON.stringify({ id }),
      signal,
    }, notIdempotent(CALLER_TELLS))
  },

  // PR3.1 (PR-D6): the user-data root setting. QF9 (F-0074): оба отказа вкладка Настроек называет
  // словами интерфейса (settings/project-settings-failure.ts) — свидетелю тут говорить нечего.
  fetchProjectSettings(signal?: AbortSignal): Promise<ProjectSettingsResponse> {
    return requestJson<ProjectSettingsResponse>('/api/project-settings', { method: 'GET', cache: 'no-store', signal }, idempotent(CALLER_TELLS))
  },

  /** QF12: идемпотентность ЗАВИСИТ ОТ `migrate`. Без переноса ставится значение настройки — повтор ставит
   *  то же. С переносом у PATCH нет очереди (server.ts, project-settings), и повтор неправдив при любом
   *  исходе первой попытки: если она ЗАКОНЧИЛАСЬ, текущий корень уже новый, и повтор отвечает
   *  `migrated: {copied: 0, skipped: 0}` («перенесено 0» о перенесённых проектах); если она ЕЩЁ ИДЁТ,
   *  повтор копирует то же дерево параллельно в тот же новый корень — другие числа или fs-отказ
   *  («Папка не сохранена: EBUSY…»), хотя настройку сохранит первая попытка. */
  updateProjectSettings(request: ProjectSettingsPatchRequest, signal?: AbortSignal): Promise<ProjectSettingsResponse> {
    return requestJson<ProjectSettingsResponse>('/api/project-settings', {
      method: 'PATCH',
      body: JSON.stringify(request),
      signal,
    }, request.migrate === true ? notIdempotent(CALLER_TELLS) : idempotent(CALLER_TELLS))
  },
} as const
