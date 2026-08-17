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
