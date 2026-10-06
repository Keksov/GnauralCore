// project-store PR1.5 (PR-D5/D7): reactive access to the CURRENT file's project.
//
// The audio store calls openProjectForFile() whenever a file is selected; subsystems then read
// their section once (readProjectSection) and write through writeProjectSection, which debounces
// ~500ms per section and flushes every pending write when the file switches or the page unloads
// (keepalive fetch). Concurrency model is last-write-wins per section (PR-D7): sections are small
// and each is owned by exactly one subsystem.
import { computed, ref } from 'vue'
import type {
  ProjectInfo,
  ProjectShadowResponse,
  ProjectUndoLogAppendResponse,
  ProjectUndoLogBranch,
  ProjectUndoLogChainResponse,
  ProjectUndoLogCommitInput,
  ProjectUndoLogCommitType,
  ProjectUndoLogGcPolicy,
} from '@protocol'
import { describeProjectApiFailure, isProjectGoneError, projectApi } from '../project-api'
import { CALLER_TELLS, NO_EDIT, type ResilientRequestOptions } from '../resilient-request'
import { reportProjectOpenFailure } from './project-open-failure'
import {
  dropAcknowledgedUndoLogCommits,
  mergeUndoLogRefsPatch,
  planKeepaliveUndoLogBatch,
  type UndoLogRefsPatch,
} from './undo-log-sync'

/** QF9 (замечание 2 критика): открытие проекта на пути ЗАПИСИ журнала или секций. Не открылся —
 *  правка выброшена, и тост обёртки говорит «правка не записана» (getProjectForPath). */
const WRITE_PATH: ResilientRequestOptions = { carries: 'edit' }

const SECTION_PUT_DEBOUNCE_MS = 500
// PR2.2 (PR-D8): the undo journal used to be heavier than a section (v1 snapshots) — hence a long
// pause. UG3.2c (undo-global-journal): the v3 journal is a KB-scale action log, and every debounced
// millisecond is a window in which an AppCore exit loses the tail (the native window close does not
// reliably fire beforeunload) -> write it almost immediately.
// JF1.1: exported — the write-through file save (use-gtrack-lanes) runs on the same tick, so the
// file and the journal advance in step instead of on two unrelated rhythms.
export const UNDO_PUT_DEBOUNCE_MS = 250

const currentProject = ref<ProjectInfo | null>(null)

/** F-0013: забыть кэш проекта, если он исчез на сервере — следующий resolve создаст его заново
 *  (openProject идемпотентен). Держим отдельной функцией: чистить надо ровно тот проект, чей
 *  запрос упал, а не «текущий» вообще. */
function forgetProjectCache(aProjectId: string): void {
  if (currentProject.value?.id === aProjectId) currentProject.value = null
}
const openError = ref<string | null>(null)
let currentOpen: { readonly path: string; readonly promise: Promise<ProjectInfo | null> } | null = null
/** QF9: номер последнего открытия (или закрытия) — ответ более раннего открытия устарел. */
let openSeq = 0

// Same-file check across path spellings (case, slash direction). POSIX dev paths contain no
// backslashes, so the transform is a no-op there and plain lowercase comparison remains correct.
const pathKey = (path: string): string => path.replace(/\//g, '\\').toLowerCase()

interface PendingSectionWrite {
  readonly projectId: string
  readonly name: string
  readonly value: unknown
  readonly timer: ReturnType<typeof setTimeout>
}

// key = `${projectId}|${name}` — safe because "|" can never appear in a project id (slug strips it).
const pendingWrites = new Map<string, PendingSectionWrite>()

function sendSection(projectId: string, name: string, value: unknown, keepalive = false): void {
  void projectApi.putSection({ id: projectId, name, value }, undefined, keepalive).catch((error: unknown) => {
    console.warn('[use-project] putSection failed:', error instanceof Error ? error.message : error)
  })
}

// undo-versioned-log VL4.4 (VL-D8) + undo-legacy-removal: the whole-journal v3 transport is
// gone entirely — the undo history flows through the undo-log queue below.

// --- undo-log queue (undo-versioned-log VL4.1, VL-D4) ----------------------------------------
// Commits are batched per project with the same short debounce as the v3 journal had; a batch is
// sent WHOLE and the server acknowledges an (appended + skipped) prefix — re-sending is safe
// because appends are idempotent by cid (S2). Snapshot commits are written eagerly (flush: true)
// so the unload flush normally carries deltas only.

interface PendingUndoLogState {
  commits: ProjectUndoLogCommitInput[]
  gc: ProjectUndoLogGcPolicy | undefined
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  inFlightPromise: Promise<void> | null
  /** JPI7.1: the cursor ref that belongs WITH this batch — see queueProjectUndoLogCommitsFor. */
  head: string | null
  /** F-0024: consecutive failed sends — feeds the retry backoff and resets on the first success. */
  failures: number
}

// F-0024 (ночной прогон 2026-08-12): `main` замер на первом же коммите, а файл продолжал писаться
// весь сеанс — журнал молча перестал принимать записи, и на следующем открытии программа честно
// записала расхождение как «Правку вне программы». Механизм в этом файле: `inFlight` снимается в
// `finally`, поэтому запрос, который НЕ ЗАВЕРШАЕТСЯ (сервер занят длинным рендером, сокет повис),
// оставляет очередь заблокированной навсегда — каждая следующая правка уходит в `return` первой же
// строкой sendUndoLogBatch. Отсюда две страховки: у запроса есть срок, а у неудачи — повтор.
//
// Срок щедрый: батч мал, но сервер бывает занят рендером на несколько секунд, и обрывать живой
// запрос дороже, чем подождать. Повтор с ростом паузы не сдаётся молча — журнал важнее трафика.
let undoLogAppendTimeoutMs = 20_000
const UNDO_LOG_RETRY_BASE_MS = 500
const UNDO_LOG_RETRY_MAX_MS = 8_000

/** Только для тестов: сроку нужен маленький размер, иначе замок ждал бы двадцать секунд. */
export function setUndoLogAppendTimeoutMs(aMs: number): void {
  undoLogAppendTimeoutMs = aMs
}

const pendingUndoLog = new Map<string, PendingUndoLogState>() // key = projectId
const pendingUndoLogRefs = new Map<string, { patch: UndoLogRefsPatch; timer: ReturnType<typeof setTimeout> }>()

let undoLogAppendResultHandler: ((projectId: string, result: ProjectUndoLogAppendResponse) => void) | null = null
/** F-0013: проект исчез под нами (404) — слой журнала должен переукорениться СРАЗУ, а не через
 *  ещё одну правку. */
let projectGoneHandler: ((projectId: string) => void) | null = null

/** The lanes layer registers here to track the synced tip and react to a 409 resync (VL4.2). */
export function setProjectGoneHandler(handler: ((projectId: string) => void) | null): void {
  projectGoneHandler = handler
}

export function setUndoLogAppendResultHandler(
  handler: ((projectId: string, result: ProjectUndoLogAppendResponse) => void) | null,
): void {
  undoLogAppendResultHandler = handler
}

function getPendingUndoLog(projectId: string): PendingUndoLogState {
  let state = pendingUndoLog.get(projectId)
  if (state === undefined) {
    state = { commits: [], gc: undefined, timer: null, inFlight: false, inFlightPromise: null, head: null, failures: 0 }
    pendingUndoLog.set(projectId, state)
  }
  return state
}

async function sendUndoLogBatch(projectId: string): Promise<void> {
  const state = pendingUndoLog.get(projectId)
  if (state === undefined || state.inFlight || state.commits.length === 0) {
    return
  }

  const flight = (async (): Promise<void> => {
    const request = {
      id: projectId,
      commits: state.commits.slice(),
      advanceMain: true,
      ...(state.gc === undefined ? {} : { gc: state.gc }),
    }
    state.inFlight = true
    let result: ProjectUndoLogAppendResponse | null = null
    try {
      // F-0024: со сроком. Без него зависший POST не даёт снять inFlight, и очередь журнала стоит до
      // конца сеанса — молча, потому что бросить некому.
      // F-0026 (IW2.2): срок теперь исполняет ОБЩАЯ обёртка пути правки (resilient-request), а не
      // отдельный сигнал здесь: она же добавляет повторы, которыми только и лечится отравленный пул
      // соединений — обрыв убивает один мёртвый сокет, следующая попытка берёт следующий (замер
      // --burn: пятый обрыв, шестая попытка успешна).
      result = await projectApi.appendUndoLog(request, undefined, false, undoLogAppendTimeoutMs)
      state.failures = 0
      state.commits = dropAcknowledgedUndoLogCommits(state.commits, result)
      undoLogAppendResultHandler?.(projectId, result)
    } catch (error) {
      // Network failure: keep the batch pending — the next queue call re-schedules, duplicates
      // are skipped server-side.
      console.warn('[use-project] appendUndoLog failed:', error instanceof Error ? error.message : error)
      // F-0013 (владелец, 2026-08-10): проект могли УДАЛИТЬ под нами (пункт «Удалить проект» в
      // настройках, чистка папки снаружи). Тогда каждый следующий append уходит в мёртвый id и
      // получает 404 — журнал сессии молча перестаёт писаться, а при следующем открытии панель
      // пуста. Забываем кэш проекта: следующий resolve создаст его заново (openProject
      // идемпотентен), и переукоренение в syncUndoLog вернёт журнал целиком.
      if (isProjectGoneError(error)) {
        console.warn('[use-project] проект исчез под нами — забываю кэш, журнал будет переукоренён')
        forgetProjectCache(projectId)
        state.commits = []
        projectGoneHandler?.(projectId)
      } else {
        state.failures += 1
      }
    } finally {
      state.inFlight = false
      state.inFlightPromise = null
    }

    // JPI7.1: the cursor ref rides WITH its batch, in this same chain, right after the commits it
    // names are known to be stored. Measured 2026-08-05: as a separate 250 ms debounce it was simply
    // lost — the client computed head=<new tip>, the append landed, and no refs PUT ever reached the
    // server, so after a restart the cursor came back one step short and the last action showed as
    // undone. Ordering is free here (the append already returned), and there is no timer left to
    // outlive the window.
    if (result !== null && result.rejectedFrom === null && state.head !== null) {
      const head = state.head
      state.head = null
      try {
        await projectApi.putUndoLogRefs({ id: projectId, head })
      } catch (error) {
        console.warn('[use-project] putUndoLogRefs (with batch) failed:', error instanceof Error ? error.message : error)
      }
    }

    // F-0024: неудача больше не ждёт следующей правки. Прежде повтор случался ТОЛЬКО потому, что
    // пользователь правил дальше: сеанс, где последняя правка совпала со сбоем, оставлял журнал
    // позади файла до самого закрытия. Пауза растёт, но повторы не кончаются — единственный, кто
    // может исправить расхождение, это мы.
    if (result === null && state.commits.length > 0) {
      const delayMs = Math.min(UNDO_LOG_RETRY_BASE_MS * 2 ** (state.failures - 1), UNDO_LOG_RETRY_MAX_MS)
      console.warn(`[use-project] запись журнала не прошла (попытка ${state.failures}) — повтор через ${delayMs} мс`)
      scheduleUndoLogSend(projectId, delayMs)
    }

    // A cut batch (409) is NOT retried blindly: the handler above owns the resync (VL4.2).
    if (result !== null && result.rejectedFrom === null && state.commits.length > 0) {
      scheduleUndoLogSend(projectId)
    }
  })()
  state.inFlightPromise = flight
  await flight
}

/** Awaitable drain of the pending commits batch, by id — shared by flushProjectUndoLogFor (the
 *  mid-history save path, VL5.2 round 2) and the refs queue below (undo-log-perf investigation
 *  2026-07-22 round 3: the refs PUT must not race the commits POST it points at). */
async function flushPendingUndoLogCommits(projectId: string): Promise<void> {
  const state = pendingUndoLog.get(projectId)
  if (state === undefined) {
    return
  }
  if (state.timer !== null) {
    clearTimeout(state.timer)
    state.timer = null
  }
  if (state.inFlightPromise !== null) {
    await state.inFlightPromise.catch(() => undefined)
  }
  await sendUndoLogBatch(projectId)
}

/** Awaitable drain of the pending batch — the mid-history save snapshot must not race the
 *  deltas it chains onto (VL5.2 round 2). */
export async function flushProjectUndoLogFor(path: string): Promise<void> {
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return
  }
  await flushPendingUndoLogCommits(project.id)
}

function scheduleUndoLogSend(projectId: string, delayMs = UNDO_PUT_DEBOUNCE_MS): void {
  const state = getPendingUndoLog(projectId)
  if (state.timer !== null) {
    clearTimeout(state.timer)
  }
  state.timer = setTimeout(() => {
    state.timer = null
    void sendUndoLogBatch(projectId)
  }, delayMs)
}

/** Queue commits for the file's project. flush: true sends immediately (snapshots — they must
 *  not sit in a debounce the unload flush would refuse to carry). gc is sticky per project. */
export function queueProjectUndoLogCommitsFor(
  path: string,
  commits: readonly ProjectUndoLogCommitInput[],
  options: { gc?: ProjectUndoLogGcPolicy; flush?: boolean; head?: string } = {},
): void {
  void getProjectForPath(path, WRITE_PATH).then((project) => {
    if (project === null) {
      return
    }
    const state = getPendingUndoLog(project.id)
    state.commits.push(...commits)
    if (options.gc !== undefined) {
      state.gc = options.gc
    }
    // JPI7.1: the cursor after this batch. Sent by sendUndoLogBatch once the append succeeds — one
    // chain instead of two independent debounces racing each other over the window before exit.
    if (options.head !== undefined) {
      state.head = options.head
    }
    if (options.flush === true) {
      if (state.timer !== null) {
        clearTimeout(state.timer)
        state.timer = null
      }
      void sendUndoLogBatch(project.id)
    } else {
      scheduleUndoLogSend(project.id)
    }
  })
}

/** Immediate append with the confirmed result — a mid-history save snapshot passes
 *  advanceMain:false so main stays on the line tip and the redo tail keeps living there
 *  (VL5.2 round 2). */
export async function appendProjectUndoLogNowFor(
  path: string,
  commits: readonly ProjectUndoLogCommitInput[],
  options: { advanceMain?: boolean } = {},
): Promise<ProjectUndoLogAppendResponse | null> {
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return null
  }
  try {
    return await projectApi.appendUndoLog({ id: project.id, commits: [...commits], advanceMain: options.advanceMain !== false })
  } catch (error) {
    console.warn('[use-project] appendUndoLog failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** Debounced last-write-wins refs update (head on undo/redo, tags from the panel). */
export function queueProjectUndoLogRefsFor(path: string, patch: UndoLogRefsPatch): void {
  void getProjectForPath(path, WRITE_PATH).then((project) => {
    if (project === null) {
      return
    }
    const existing = pendingUndoLogRefs.get(project.id)
    const merged = mergeUndoLogRefsPatch(existing?.patch ?? {}, patch)
    if (existing !== undefined) {
      clearTimeout(existing.timer)
    }
    pendingUndoLogRefs.set(project.id, {
      patch: merged,
      timer: setTimeout(() => {
        pendingUndoLogRefs.delete(project.id)
        void (async () => {
          // undo-log-perf investigation (2026-07-22 round 3, owner report — rapid edits during the
          // slowdown repro): this timer and the commits batch's own timer are separate debounces
          // reset by the same edit stream, so they fire within the same tick of each other — head
          // could name a cid the commits POST hadn't landed yet, and the server correctly 404'd it
          // ("Unknown commit"), confirmed live. Draining the commits queue first guarantees the cid
          // this patch points at is already persisted before the PUT goes out.
          await flushPendingUndoLogCommits(project.id)
          try {
            await projectApi.putUndoLogRefs({ id: project.id, ...merged })
          } catch (error) {
            console.warn('[use-project] putUndoLogRefs failed:', error instanceof Error ? error.message : error)
          }
        })()
      }, UNDO_PUT_DEBOUNCE_MS),
    })
  })
}

// shadow-model SM2.1 --------------------------------------------------------------------------
// Тень пишется СРАЗУ ПОСЛЕ записи `.gnaural` и без дебаунса: хеш снимается с файла в момент записи,
// поэтому любая отсрочка означала бы штамп от другого содержимого. Она мала по сравнению с самим
// сохранением (одна запись файла на жест, который и так писал файл), а урок JPI7.1 стоил дня:
// отдельная отложенная очередь для сопутствующей записи теряется в окне перед закрытием окна.

/** Записать тень для текущего состояния файла. Молча пропускает, если проекта нет. */
export async function writeProjectShadowFor(path: string, schedule: unknown): Promise<string | null> {
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return null
  }
  try {
    return (await projectApi.putShadow({ id: project.id, schedule })).sourceHash
  } catch (error) {
    console.warn('[use-project] putShadow failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** Прочитать тень вместе с ответом на вопрос «описывает ли она нынешнее содержимое файла». */
export async function readProjectShadowFor(path: string): Promise<ProjectShadowResponse | null> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return null
  }
  try {
    return await projectApi.fetchShadow(project.id)
  } catch (error) {
    console.warn('[use-project] fetchShadow failed:', error instanceof Error ? error.message : error)
    return null
  }
}

export async function readProjectUndoLogChainFor(
  path: string,
  options: { from?: string; limit?: number; untilType?: ProjectUndoLogCommitType } = {},
): Promise<ProjectUndoLogChainResponse | null> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return null
  }
  try {
    const chain = await projectApi.fetchUndoLogChain(project.id, options)
    // QF2 (замечание 3 критика): ответ БЕЗ формы цепочки — это «цепочки нет», а не цепочка. Потребитель
    // (restoreFromProject) разыменовывает `refs` и `commits` сразу, и ответ `{}` (сервер другой версии,
    // чужой стаб в общем прогоне) ронял всё восстановление TypeError'ом — класс «новая ручка ломает
    // mounted». Здесь он становится тем же, чем и сбой запроса: null.
    if (typeof chain !== 'object' || chain === null || !Array.isArray(chain.commits)
      || typeof chain.refs !== 'object' || chain.refs === null) {
      console.warn('[use-project] fetchUndoLogChain: ответ без формы цепочки — считаю, что цепочки нет')
      return null
    }
    return chain
  } catch (error) {
    console.warn('[use-project] fetchUndoLogChain failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** undo-orphan-branches (OB-D5): flat newest-first summaries of the abandoned branches. */
export async function readProjectUndoLogBranchesFor(path: string): Promise<readonly ProjectUndoLogBranch[] | null> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return null
  }
  try {
    return (await projectApi.fetchUndoLogBranches(project.id)).branches
  } catch (error) {
    console.warn('[use-project] fetchUndoLogBranches failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** undo-orphan-branches (OB-D3): delete a branch tip's exclusive suffix. The server's 409 text
 *  (not a tip / tagged branch) comes back in `error` for the panel notify; null = no project. */
export async function deleteProjectUndoLogBranchFor(
  path: string,
  tip: string,
): Promise<{ deleted: number } | { error: string } | null> {
  const project = await getProjectForPath(path, CALLER_TELLS)
  if (project === null) {
    return null
  }
  try {
    const response = await projectApi.deleteUndoLogBranch({ id: project.id, tip })
    return { deleted: response.deleted }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[use-project] deleteUndoLogBranch failed:', message)
    return { error: message }
  }
}

/** Drop everything queued for the file's project (the 409-resync path re-reads the chain). */
export function discardPendingUndoLogFor(path: string): void {
  void getProjectForPath(path).then((project) => {
    if (project === null) {
      return
    }
    const state = pendingUndoLog.get(project.id)
    if (state !== undefined) {
      if (state.timer !== null) {
        clearTimeout(state.timer)
      }
      pendingUndoLog.delete(project.id)
    }
  })
}

export async function clearProjectUndoLogFor(path: string): Promise<boolean> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return false
  }
  const state = pendingUndoLog.get(project.id)
  if (state !== undefined) {
    if (state.timer !== null) {
      clearTimeout(state.timer)
    }
    pendingUndoLog.delete(project.id)
  }
  try {
    await projectApi.clearUndoLog(project.id)
    return true
  } catch (error) {
    console.warn('[use-project] clearUndoLog failed:', error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * F-0014 (владелец, 2026-08-10): «если в момент закрытия программы не закончилась запись журнала на
 * диск, то надо дождаться окончания записи и только потом выйти из программы».
 *
 * Дожидаемая версия флаша: те же запросы, но собранные в промис. `pagehide` по-прежнему зовёт
 * синхронный `flushPendingProjectWrites()` (ждать там нечего и некогда — страница уже уходит), а
 * пункт «Выход» ждёт ЭТО и только потом гасит окно.
 */
export async function flushPendingProjectWritesAwaited(aTimeoutMs = 5000): Promise<void> {
  const inFlight: Promise<unknown>[] = []

  for (const pending of pendingWrites.values()) {
    clearTimeout(pending.timer)
    inFlight.push(projectApi.putSection({ id: pending.projectId, name: pending.name, value: pending.value }).catch(() => undefined))
  }
  pendingWrites.clear()

  for (const [projectId, state] of pendingUndoLog) {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    if (state.inFlightPromise !== null) inFlight.push(state.inFlightPromise.catch(() => undefined))
    if (state.commits.length > 0) inFlight.push(sendUndoLogBatch(projectId).catch(() => undefined))
  }

  for (const [projectId, pending] of pendingUndoLogRefs) {
    clearTimeout(pending.timer)
    pendingUndoLogRefs.delete(projectId)
    inFlight.push(projectApi.putUndoLogRefs({ id: projectId, ...pending.patch }).catch(() => undefined))
  }

  if (inFlight.length === 0) return
  // Ограничение по времени: выход не должен зависнуть навсегда из-за недоступного сервера.
  await Promise.race([
    Promise.all(inFlight),
    new Promise((aResolve) => setTimeout(aResolve, aTimeoutMs)),
  ])
}

export function flushPendingProjectWrites(): void {
  for (const pending of pendingWrites.values()) {
    clearTimeout(pending.timer)
    sendSection(pending.projectId, pending.name, pending.value, true) // UC-D4: keepalive only on the unload flush
  }
  pendingWrites.clear()

  // undo-log (VL4.1): fire the keepalive-sized PREFIX of each pending batch and keep the queue
  // as-is — if the page survives (file switch), the normal debounce re-sends everything and the
  // server skips the duplicates (S2); if the page dies, the prefix is what survives.
  for (const [projectId, state] of pendingUndoLog) {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    if (state.commits.length === 0) {
      continue
    }
    const batch = planKeepaliveUndoLogBatch(state.commits)
    if (batch.length === 0) {
      continue
    }
    void projectApi.appendUndoLog({ id: projectId, commits: batch, advanceMain: true }, undefined, true).catch(() => undefined)
  }

  for (const [projectId, pending] of pendingUndoLogRefs) {
    clearTimeout(pending.timer)
    pendingUndoLogRefs.delete(projectId)
    void projectApi.putUndoLogRefs({ id: projectId, ...pending.patch }, undefined, true).catch(() => undefined)
  }
}

/** Called from the audio store on file selection: flushes writes belonging to the previous file,
 *  then find-or-creates the project server-side. Never throws — a project failure must not break
 *  file opening; the error is kept in openError for the UI. */
export function openProjectForFile(path: string): Promise<ProjectInfo | null> {
  flushPendingProjectWrites()

  // QF9 (QF-D9, гонка открытий): ответ открытия, которое уже сменили другим (или тем же — заново)
  // файлом либо закрыли, НИЧЕГО не перезаписывает — ни поздним успехом (текущим стал бы проект ЧУЖОГО
  // файла, и записи истории и вида открытого файла ушли бы туда), ни поздним отказом (текущий проект
  // обнулился бы, и записи выбрасывались бы молча). Свежесть — по номеру открытия, а не по пути:
  // повторное открытие того же файла тоже делает прежнее устаревшим.
  const seq = ++openSeq
  const isLatest = (): boolean => seq === openSeq

  const promise = (async (): Promise<ProjectInfo | null> => {
    try {
      // QF9 (замечание 2 критика): об отказе говорит не тост обёртки, а своё сообщение ниже.
      const info = await projectApi.openProject(path, undefined, CALLER_TELLS)
      if (isLatest()) {
        currentProject.value = info
        openError.value = null
      }
      return info
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to open the project'
      console.warn('[use-project] openProject failed:', message)
      if (!isLatest()) return null
      currentProject.value = null
      openError.value = message
      // QF9: до переоткрытия файла все записи истории и вида выбрасываются без запроса (getProjectForPath
      // отдаёт этот же кэшированный null) — значит, сказать об этом надо сейчас и ОДИН раз, а не на
      // каждой выброшенной записи. Устаревшее открытие молчит: его записи больше никому не нужны, а
      // сообщение назвало бы файл, которого на экране нет.
      reportProjectOpenFailure({ path, failure: describeProjectApiFailure(error) })
      return null
    }
  })()

  currentOpen = { path, promise }
  return promise
}

/** Project info for a SPECIFIC file path (PR2.1): reuses the current project or the in-flight open
 *  when the path matches, otherwise find-or-creates directly (openProject is idempotent). Lets
 *  per-file subsystems (lanes, undo, view) resolve their project without racing the store's open.
 *
 *  QF9 (замечание 2 критика): `aResilience` — что значит отказ СОБСТВЕННОГО открытия здесь. У записи
 *  журнала и секций это `WRITE_PATH` — не открылся проект, значит правка выброшена, и тост обязан
 *  сказать «правка не записана», а не «запрос не выполнен». У чтений — умолчание (`NO_EDIT`). */
export async function getProjectForPath(path: string, aResilience: ResilientRequestOptions = NO_EDIT): Promise<ProjectInfo | null> {
  const key = pathKey(path)
  const current = currentProject.value
  if (current !== null && pathKey(current.source.path) === key) {
    return current
  }

  if (currentOpen !== null && pathKey(currentOpen.path) === key) {
    return currentOpen.promise
  }

  try {
    return await projectApi.openProject(path, undefined, aResilience)
  } catch (error) {
    console.warn('[use-project] openProject failed:', error instanceof Error ? error.message : error)
    return null
  }
}

export function closeCurrentProject(): void {
  flushPendingProjectWrites()
  // QF9: открытие, ещё летящее в момент закрытия, устарело — его поздний ответ проект не воскресит.
  openSeq += 1
  currentProject.value = null
  openError.value = null
}

/** Read a subsystem's section of the current project (null when absent / no project). A pending
 *  debounced write is the freshest value and short-circuits the server round-trip. */
export async function readProjectSection<T>(name: string): Promise<T | null> {
  const project = currentProject.value
  if (project === null) {
    return null
  }

  const pending = pendingWrites.get(`${project.id}|${name}`)
  if (pending !== undefined) {
    return (pending.value ?? null) as T | null
  }

  try {
    const response = await projectApi.fetchSection(project.id, name)
    return (response.value ?? null) as T | null
  } catch (error) {
    console.warn('[use-project] fetchSection failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function queueSectionWrite(projectId: string, name: string, value: unknown): void {
  const key = `${projectId}|${name}`
  const existing = pendingWrites.get(key)
  if (existing !== undefined) {
    clearTimeout(existing.timer)
  }

  pendingWrites.set(key, {
    projectId,
    name,
    value,
    timer: setTimeout(() => {
      pendingWrites.delete(key)
      sendSection(projectId, name, value)
    }, SECTION_PUT_DEBOUNCE_MS),
  })
}

/** Debounced write of a subsystem's section (null removes it). No-op without an open project. */
export function writeProjectSection(name: string, value: unknown): void {
  const project = currentProject.value
  if (project === null) {
    return
  }

  queueSectionWrite(project.id, name, value)
}

/** Path-addressed variants (PR2.1) for subsystems keyed by filePath rather than "the current file". */
export async function readProjectSectionFor<T>(path: string, name: string): Promise<T | null> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return null
  }

  const pending = pendingWrites.get(`${project.id}|${name}`)
  if (pending !== undefined) {
    return (pending.value ?? null) as T | null
  }

  try {
    const response = await projectApi.fetchSection(project.id, name)
    return (response.value ?? null) as T | null
  } catch (error) {
    console.warn('[use-project] fetchSection failed:', error instanceof Error ? error.message : error)
    return null
  }
}

export function writeProjectSectionFor(path: string, name: string, value: unknown): void {
  void getProjectForPath(path, WRITE_PATH).then((project) => {
    if (project !== null) {
      queueSectionWrite(project.id, name, value)
    }
  })
}

/**
 * voice-mute-graph-sync (owner 2026-07-29): write a section and RESOLVE ONLY WHEN IT IS PERSISTED.
 *
 * The debounced variant above is right for a stream of view-state changes, and wrong for anything a
 * SERVER-side render then reads back: voice mute lives in this project, the graph re-render is
 * triggered in the same tick, and the backend re-read the file ~500 ms before the write reached it —
 * so every mute rendered the PREVIOUS mute state (the trail shows the same toggle landing as either
 * "skipped: file unchanged" or "declined ...", depending on which side won the race).
 *
 * Any pending debounced write of the same section is cancelled: callers merge onto the pending value
 * (readProjectSectionFor is pending-aware), so letting the old timer fire would clobber this write
 * with the value it was built from.
 */
export async function writeProjectSectionNowFor(path: string, name: string, value: unknown): Promise<void> {
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return
  }

  const key = `${project.id}|${name}`
  const pending = pendingWrites.get(key)
  if (pending !== undefined) {
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
  }

  try {
    await projectApi.putSection({ id: project.id, name, value })
  } catch (error) {
    console.warn('[use-project] putSection failed:', error instanceof Error ? error.message : error)
  }
}

// Pending writes must survive a tab close: keepalive fetches issued here still complete.
// UG3.2c: pagehide covers unload paths where beforeunload does not fire (WebView2/AppCore close,
// bfcache navigations) — the flush is idempotent, so both firing is harmless.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPendingProjectWrites)
  window.addEventListener('pagehide', flushPendingProjectWrites)
}

export function useProject() {
  return {
    currentProject: computed(() => currentProject.value),
    projectOpenError: computed(() => openError.value),
    openProjectForFile,
    closeCurrentProject,
    readProjectSection,
    writeProjectSection,
    flushPendingProjectWrites,
  }
}
