// project-store PR1.5 (PR-D5/D7): reactive access to the CURRENT file's project.
//
// The audio store calls openProjectForFile() whenever a file is selected; subsystems then read
// their section once (readProjectSection) and write through writeProjectSection, which debounces
// ~500ms per section and flushes every pending write when the current file is closed or the page
// unloads (keepalive fetch); opening another file (ET2.3) leaves the pending writes to their own
// timers. Concurrency model is last-write-wins per section (PR-D7): sections are small and each is
// owned by exactly one subsystem.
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
} from '../protocol'
import {
  describeProjectApiFailure,
  isApiRouteMissingError,
  isProjectGoneError,
  isUndoBranchGoneError,
  onProjectLifecycle,
  projectApi,
} from '../project-api'
import { settledWithin } from '../../../HostKitCore/ui/app/patient-timer'
import { CALLER_TELLS, NO_EDIT, type ResilientRequestOptions } from '../resilient-request'
import { reportProjectOpenFailure, reportProjectOpenNoticeWithdrawn } from './project-open-failure'
import { pathIdentityKey } from './server-platform'
import {
  dropAcknowledgedUndoLogCommits,
  mergeUndoLogRefsPatch,
  planKeepaliveUndoLogBatch,
  type UndoLogRefsPatch,
} from './undo-log-sync'
import {
  EXIT_BUSY_RETRY_BUDGET_MS,
  describeWriteFailure,
  emitWriteRetryEvent,
  realWriteRetryClock,
  writeRetryDelayMs,
  writeRetryNoticeDue,
  type WriteFailure,
  type WriteRetryClock,
  type WriteRetryNotice,
  type WriteFailureCause,
} from './write-retry'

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

// --- ui-profiles UIP3.8 (UIP-D15): свой вид проекта приходит вместе с ответом открытия ---------------------------
//
// Вид файла нужен странице раньше любой его секции, поэтому его хранилище (file-view.ts) слушает здесь каждый ответ о
// проекте. Ответ мог быть снят раньше последней записи вида с этой страницы — тогда правда у страницы: значение,
// которое ждёт дебаунса или повтора, ещё в пути или записано уже после того, как открытие было послано.

const OWN_VIEW_SECTION = 'ownView'
/** `info` null — проект файла не открылся, и сейчас этого не повторяют: вид остаётся неизвестным. */
export type ProjectSeenListener = (aPath: string, aInfo: ProjectInfo | null) => void
const projectSeenListeners = new Set<ProjectSeenListener>()
export function onProjectSeen(aListener: ProjectSeenListener): () => void {
  projectSeenListeners.add(aListener)
  return () => projectSeenListeners.delete(aListener)
}

let ownViewClock = 0
/** По id проекта — последняя отправка вида: когда кончилась (null — в пути) и что несла. */
const ownViewSent = new Map<string, { endedAt: number | null; readonly value: unknown }>()

/** Рассказать об ответе сервера. `aAskedAt` — показание ownViewClock, когда запрос ушёл. */
function announceProject(aPath: string, aInfo: ProjectInfo | null, aAskedAt: number): void {
  let info = aInfo
  if (info !== null) {
    const waiting = unwrittenSectionValue(sectionKey(info.id, OWN_VIEW_SECTION))
    const sent = ownViewSent.get(info.id)
    const newer = waiting !== undefined && 'value' in waiting
      ? waiting
      : sent !== undefined && (sent.endedAt === null || sent.endedAt > aAskedAt) ? sent : null
    if (newer !== null) {
      const { ownView: _answered, ...rest } = info
      info = newer.value === null ? rest : { ...rest, ownView: newer.value as NonNullable<ProjectInfo['ownView']> }
    }
  }
  for (const listener of projectSeenListeners) {
    try {
      listener(aPath, info)
    } catch (error) {
      console.error('[use-project] слушатель ответа о проекте отказал:', error)
    }
  }
}

const openError = ref<string | null>(null)

/** Открытие проекта ТЕКУЩЕГО файла (openProjectForFile или переоткрытие после «проект исчез»). */
interface CurrentOpen {
  readonly path: string
  readonly promise: Promise<ProjectInfo | null>
  /** QF9: номер этого открытия — ответ устаревшего ничего не перезаписывает. */
  readonly seq: number
  /** QF8 (F-0081): id, которым открытие разрешилось (null — ещё летит или не открылось). */
  resolvedId: string | null
  /** QF13 (замечание 2 критика): обещание уже разрешилось (проектом или null). */
  settled: boolean
  /**
   * QF13 (замечание 2 критика): изменения секций, пришедшие, пока открытие не разрешилось (летит или
   * повторяет «занят»), — по имени секции, по порядку. Их автор (mute на странице) не ждёт открытия: на
   * открытии они встают в серии секций уже нового проекта (queueSectionUpdates) и пишутся поверх
   * прочитанной базы; не открылся — выбрасываются со словами (abandoned) или под сообщением открытия.
   */
  readonly waiting: Map<string, SectionUpdate[]>
  /** QF13: записи ждавших изменений после открытия — их дожидается флаш выхода. */
  drained: Promise<void>
}
let currentOpen: CurrentOpen | null = null
/** QF9: номер последнего открытия (или закрытия) — ответ более раннего открытия устарел. */
let openSeq = 0
/** QF13 (F-0085): часы паузы повтора открытия «занят». Замок ставит свои (setProjectOpenRetryClockForTests). */
let openRetryClock: WriteRetryClock = realWriteRetryClock
/** QF13 (F-0085): разбудить открытие, ждущее паузы повтора, — его сменили или закрыли, ждать нечего. */
let wakeOpenRetry: (() => void) | null = null

/** Только для тестов: свои часы паузы повтора открытия. Возвращает возврат прежних. */
export function setProjectOpenRetryClockForTests(aClock: WriteRetryClock): () => void {
  const parked = openRetryClock
  openRetryClock = aClock
  return () => {
    openRetryClock = parked
  }
}

/**
 * QF8 (F-0081): проект ТЕКУЩЕГО файла исчез на сервере, а файл по-прежнему на экране. Следующий
 * resolve этого пути открывает его заново КАК ТЕКУЩИЙ (getProjectForPath). Действителен, пока его
 * номер — последний: смена файла или закрытие делают его устаревшим, как и любое открытие (QF9).
 */
let reopenAfterGone: { readonly path: string; readonly seq: number } | null = null

// --- editor-tabs ET2.3 (ET-D15): проекты по ПУТИ ---------------------------------------------------
//
// «Текущий» — не отдельный проект, а путь, открытый в редакторе последним (openProjectForFile): его
// ведут `currentProject`/`currentOpen` с правилами свежести QF8/QF9/QF13 без изменений. Все ПРОЧИЕ пути
// (прежний файл, файл другой вкладки, документ, чьи записи ещё в пути) — в карте по ключу пути:
// разрешённый проект и летящее открытие. Прежде getProjectForPath для такого пути звал
// projectApi.openProject на КАЖДЫЙ вызов, без кэша.
//
// Запись карты не переживает серверный проект, который называет: «проект исчез» (404), удаление и
// переименование снимают записи с этим id. Отказ открытия не кэшируется: следующий вызов пробует снова.
const knownProjects = new Map<string, ProjectInfo>()
/** Одно летящее открытие на путь; `edit` — открытие шло с путём записи (отказ скажет «правка не записана»). */
const openingProjects = new Map<string, { readonly promise: Promise<ProjectInfo | null>; readonly edit: boolean }>()
/**
 * Счётчик «проект мог умереть»: растёт на каждое забывание, удаление и переименование. Открытие, начатое
 * до него, ложится в карту только если счёт не сменился, — иначе в карту попал бы id, уже снятый событием.
 */
let projectDeathEpoch = 0

/** Только для тестов: забыть карту проектов по пути. Подставной сервер меняет ответы между тестами без
 *  событий жизни проекта (удаление, переименование), которые в приложении снимают её записи. */
export function forgetKnownProjectsForTests(): void {
  knownProjects.clear()
  openingProjects.clear()
  projectDeathEpoch += 1
}

/** Ключ карты для проекта — по пути его документа; `null` — ответ без пути (так отвечают подставные серверы
 *  тестов). Такой проект в карту не ложится, а смена текущего на нём не падает: исключение здесь, в
 *  `closeCurrentProject`, оставило бы модуль с прежним текущим — на весь прогон `bun test`. */
function projectKeyOf(aProject: ProjectInfo): string | null {
  const path = aProject.source?.path
  return typeof path === 'string' ? pathKey(path) : null
}

/** Ключ пути текущего файла: открытие в работе или разрешившийся текущий проект. */
function isCurrentPathKey(aKey: string): boolean {
  if (currentOpen !== null && pathKey(currentOpen.path) === aKey) return true
  const current = currentProject.value
  return current !== null && projectKeyOf(current) === aKey
}

/** Проект файла на экране умер на сервере (удалён, переименован) — в карту при смене файла он не пойдёт. */
function noteCurrentDied(aProjectId: string): void {
  if (isCurrentProjectId(aProjectId)) deadCurrentIds.add(aProjectId)
}

function dropKnownProjectsWithId(aProjectId: string): void {
  projectDeathEpoch += 1
  for (const [key, project] of [...knownProjects]) if (project.id === aProjectId) knownProjects.delete(key)
}

/** Сменить текущий проект: прежний, если это другой файл, остаётся в карте под своим путём. `aForPath` —
 *  путь открытия, которому принадлежит присвоение (прежний проект ТОГО ЖЕ файла в карту не уходит: это
 *  его же переоткрытие, и отказавший не должен оставить в карте старого). */
function setCurrentProject(aNext: ProjectInfo | null, aForPath: string | null): void {
  const previous = currentProject.value
  if (previous !== null) {
    const previousKey = projectKeyOf(previous)
    const sameFile = (aNext !== null && projectKeyOf(aNext) === previousKey)
      || (aForPath !== null && pathKey(aForPath) === previousKey)
    // Текущего, которого удалили или переименовали под нами (его слой ждёт 404), в карту не прячем.
    if (previousKey !== null && !sameFile && !deadCurrentIds.has(previous.id)) knownProjects.set(previousKey, previous)
  }
  currentProject.value = aNext
  if (aNext !== null) {
    const nextKey = projectKeyOf(aNext)
    if (nextKey !== null) knownProjects.delete(nextKey)
    deadCurrentIds.delete(aNext.id)
  }
}

/** Id, удалённые или переименованные, пока были проектом файла на экране (T-22: текущий не снимается —
 *  его подхватит 404). Такой проект не уходит в карту при смене файла. */
const deadCurrentIds = new Set<string>()

/**
 * F-0013: забыть кэш проекта, если он исчез на сервере — следующий resolve создаст его заново
 * (openProject идемпотентен). Держим отдельной функцией: чистить надо ровно тот проект, чей
 * запрос упал, а не «текущий» вообще.
 *
 * QF8 (F-0081): до этой правки забывался только `currentProject`, а `currentOpen` — открытие того же
 * пути, уже разрешившееся ЭТИМ id, — оставался, и getProjectForPath отдавал из него мёртвый id снова
 * (замер критика QF9 на настоящем коде: открытий 1, id p1) — следующая запись журнала и секций шла
 * в несуществующий проект. Теперь забывается и открытие, а если это был проект файла на экране,
 * следующий resolve его пути открывает проект заново как текущий.
 */
/** QF8: это проект файла на экране (текущий или открытие, разрешившееся им)? */
function isCurrentProjectId(aProjectId: string): boolean {
  return currentProject.value?.id === aProjectId || currentOpen?.resolvedId === aProjectId
}

function forgetProjectCache(aProjectId: string): void {
  // ET2.3: записи карты с этим id (прочие пути) уходят все; для текущего пути — всё как раньше.
  dropKnownProjectsWithId(aProjectId)
  const open = currentOpen
  if (currentProject.value?.id === aProjectId) currentProject.value = null
  if (open === null || open.resolvedId !== aProjectId) return
  currentOpen = null
  if (open.seq === openSeq) reopenAfterGone = { path: open.path, seq: openSeq }
}

// Same-file check across path spellings, by the rule of the server's OS (LMX-D14).
const pathKey = pathIdentityKey

/** Куда пишется секция. `path` — документ проекта: по нему проект находится заново, если исчез, и его
 *  имя называет плашка (QF8, замечание 6 критика: служебный project.scp.json владельцу не говорит
 *  ничего — он правит документ, а не его проект). */
interface SectionTarget {
  readonly projectId: string
  readonly name: string
  readonly path: string
}

interface PendingSectionWrite {
  readonly target: SectionTarget
  readonly value: unknown
  readonly timer: ReturnType<typeof setTimeout>
}

// key = `${projectId}|${name}` — safe because "|" can never appear in a project id (slug strips it).
const sectionKey = (aProjectId: string, aName: string): string => `${aProjectId}|${aName}`
const pendingWrites = new Map<string, PendingSectionWrite>()

const sectionTargetOf = (aProject: ProjectInfo, aName: string, aPath: string): SectionTarget =>
  ({ projectId: aProject.id, name: aName, path: aPath })

// --- QF8 (F-0073): отказавшая запись секции повторяется -----------------------------------------
//
// Что было. Запись секции отвечала 500 «EPERM rename …project.scp.json.tmp-…» (3 из 22 прогонов np34,
// QF4), а клиент только писал console.warn: раскладка дорожек, вид графиков, исключение из микса
// терялись молча, повтора не было. Сервер теперь сам повторяет rename поверх занятого файла
// (project-store.ts, renameOverBusyTarget), но его бюджет ограничен — держатель дольше 635 мс, сервер
// не ответил, проект исчез — это снова дело клиента.
//
// Правило — ТО ЖЕ, что у записи документа (QF1, решение владельца QF-D1, write-retry.ts), второго
// механизма нет: «занят» — 250 мс → удвоение → 5 с, плашка не раньше 3 с от первого отказа; прочее —
// 1 с → 30 с, плашка сразу; плашка одна на серию и уходит после записи. Серия у секций своя
// (`series: 'sections'`) и своими словами («настройки вида проекта…»): запись документа, кончившись
// успехом, не снимает плашку незаписанных секций. Гарантии QF1 перенесены и сюда (замечание 7
// критика): выход дописывает «занят» в пределах EXIT_BUSY_RETRY_BUDGET_MS, а «Сохранить как» и
// «Переименовать» с недописанными секциями отказывают (unwrittenProjectSectionsFailure) — с QF13
// (F-0084, решение координатора по QF-D9) только при «занят»: прочие отказы сами не кончаются (403
// «только для чтения», 400), и операция идёт, а недописанное уезжает за ней (writeUnwrittenSectionsTo).
//
// QF13 (F-0086): «прочитать — изменить — записать» (updateProjectSectionNowFor, состояние голосов) НЕ
// строится на неудачном чтении. Прежде отказ чтения значил «секции нет», и запись собиралась из
// затравки — записи удалённых голосов (NP5.5: их ждёт отмена удаления) пропадали. Теперь изменение
// ждёт своей базы в той же серии: повтор сначала читает секцию и накладывает на неё ВСЕ ждущие
// изменения по порядку, потом пишет.
//
// Пишется ТЕКУЩЕЕ значение. Значение секции цельное (PR-D7, last-write-wins), поэтому повтор шлёт
// последнее значение, которое подсистема просила записать, — и только если новее него ничего не
// ушло и не ждёт дебаунса: решает исход ПОСЛЕДНЕЙ отправки ключа. У gtrackLanes и mixExcluded в
// значении едет пометка шага журнала (QF2, `journalAt`) — повтор шлёт её вместе с тем значением, к
// которому она снята, то есть актуальную: новее пометки без нового значения не бывает.
//
// Пока значение не записано, оно и есть самое свежее: чтение секции (readProjectSection*) отдаёт его,
// а не устаревшее серверное, — иначе чтение-слияние-запись (состояние голосов) построило бы новое
// значение на старом и затёрло бы недописанное.
//
// Значение принадлежит ПРОЕКТУ, а не ключу (замечание 2 критика): «Очистить» (reset-default) стирает
// проект под тем же id, и недописанное значение стёртого проекта, долетев после сброса, легло бы в
// чистый noname (исключение из микса, приглушение). Поэтому сброс приостанавливает серии на время
// запроса и выбрасывает серии сброшенного проекта; удаление проекта — тоже; переименование переносит
// их на новый id (onProjectLifecycle, project-api.ts).

/** QF13 (F-0086): «изменение ничего не меняет — писать нечего» (ответ SectionUpdate). */
export const SECTION_UNCHANGED: unique symbol = Symbol('section-unchanged')

/**
 * QF13 (F-0086): изменение секции поверх ЗАПИСАННОГО её значения. `aStored` — значение секции (null —
 * секции нет); ответ — новое значение целиком или SECTION_UNCHANGED. Зовётся только с прочитанной
 * базой: неудачное чтение — не «секции нет».
 */
export type SectionUpdate = (aStored: unknown) => unknown

/** Наложить ждущие изменения по порядку. SECTION_UNCHANGED — ни одно ничего не изменило. */
function applySectionUpdates(aBase: unknown, aUpdates: readonly SectionUpdate[]): unknown {
  let current = aBase
  let changed = false
  for (const update of aUpdates) {
    const next = update(current)
    if (next === SECTION_UNCHANGED) continue
    current = next
    changed = true
  }
  return changed ? current : SECTION_UNCHANGED
}

/** GAF1.1: получить значение секции, когда оно станет известно (null — секции нет). */
type SectionReader = (aValue: unknown) => void

interface SectionRetry {
  target: SectionTarget
  /** Последнее значение, которое ещё не легло. */
  value: unknown
  /**
   * QF13 (F-0086): не null — значение НЕИЗВЕСТНО: чтение базы не удалось, и эти изменения ждут её по
   * порядку (`value` тогда не значит ничего). Повтор сначала читает секцию.
   */
  updates: SectionUpdate[] | null
  /** GAF1.1 (F-0167): кто ждёт значения секции, которая не прочиталась (followProjectSection). */
  readers: Set<SectionReader>
  /** Номер отправки, чей отказ завёл этот повтор; ушла новее — повтор вытеснен. */
  sentSeq: number
  readonly since: number
  failures: number
  failure: WriteFailure
  timer: unknown
  /** «Проекта нет» у файла на экране: повтор сначала открывает проект заново. */
  reresolve: boolean
  /** Цель найдена заново после «проекта нет»: второй такой отказ подряд — серия брошена. */
  reresolved: boolean
  /** Повтор пришёлся на сброс проекта — ждёт его исхода. */
  deferred: boolean
}

/**
 * Состояние серий секций. Одно на приложение. Замок подменяет его СВОИМ (isolateSectionWritesForTests):
 * в общем прогоне `bun test` модуль один на все файлы, и серия, оставленная соседом, иначе поднимала бы
 * общую плашку и счёт в чужом замке (замечание 3 критика: 6 красных от одной чужой серии). Подмена
 * чужие серии не трогает: их таймеры и ответы живут в своём состоянии и в своё же возвращаются.
 */
interface SectionRegistry {
  readonly retries: Map<string, SectionRetry>
  readonly sendSeq: Map<string, number>
  notice: WriteRetryNotice | null
  readonly clock: WriteRetryClock
}

const newSectionRegistry = (aClock: WriteRetryClock = realWriteRetryClock): SectionRegistry =>
  ({ retries: new Map(), sendSeq: new Map(), notice: null, clock: aClock })

let sections = newSectionRegistry()
/** Идёт сброс проекта (reset-default): повторы и дебаунс секций ждут его исхода. */
let sectionWritesSuspended = 0

/** Только для тестов: своё состояние серий секций со своими часами. Возвращает возврат прежнего. */
export function isolateSectionWritesForTests(aClock: WriteRetryClock): () => void {
  const parked = sections
  sections = newSectionRegistry(aClock)
  return () => {
    sections = parked
  }
}

/** Только для тестов: сколько секций ждут повтора (в текущем состоянии серий). */
export function pendingSectionRetryCount(): number {
  return sections.retries.size
}

/** Отказ записи секции свидетелю IW2.4 не сообщается: о нём говорит плашка серии, сообщение одно
 *  (так QF1 выключил тост у записи документа). Правка в запросе есть — `carries: 'edit'`. */
const SECTION_SERIES: ResilientRequestOptions = { carries: 'edit', reportFailure: false }
/** QF12 (п. 8, замечание критика QF13): чтение БАЗЫ, на которой серия строит запись (QF13, F-0086), —
 *  шаг той же серии: его отказ продолжает её, и говорит о нём та же плашка. Тост свидетеля рядом с ней
 *  («запрос не выполнен») был бы вторым сообщением о той же беде. */
const SECTION_SERIES_READ: ResilientRequestOptions = { carries: 'request', reportFailure: false }

const retryKeyOf = (aRetry: SectionRetry): string => sectionKey(aRetry.target.projectId, aRetry.target.name)

/**
 * GAF1.1 (F-0167): серия только ЧИТАЕТ — секция не прочиталась, а записывать в неё нечего. Паузы и
 * повтор у неё общие со всеми, но о НЕЗАПИСАННОМ она не говорит: ни плашки «настройки не записаны», ни
 * отказа «Сохранить как», ни ожидания на выходе.
 */
const onlyReads = (aRetry: SectionRetry): boolean => aRetry.updates !== null && aRetry.updates.length === 0

/** Есть ли серии, которым есть что записать. */
const anythingUnwritten = (aReg: SectionRegistry): boolean => [...aReg.retries.values()].some((aRetry) => !onlyReads(aRetry))

/** Значение секции стало известно — отдать его тем, кто его ждал (каждому один раз). */
function handToReaders(aRetry: SectionRetry, aValue: unknown): void {
  const readers = [...aRetry.readers]
  aRetry.readers.clear()
  for (const reader of readers) {
    try {
      reader(aValue ?? null)
    } catch (error) {
      console.error(`[use-project] секция ${aRetry.target.name}: ждавший её чтения отказал:`, error)
    }
  }
}

function setSectionNotice(aReg: SectionRegistry, aNotice: WriteRetryNotice | null): void {
  const shown = aReg.notice
  if (aNotice === null ? shown === null : shown !== null && shown.kind === aNotice.kind && shown.cause === aNotice.cause
    && shown.path === aNotice.path && shown.code === aNotice.code) return
  aReg.notice = aNotice
  emitWriteRetryEvent({ type: 'notice', notice: aNotice, series: 'sections' })
}

function clearSectionRetryTimer(aReg: SectionRegistry, aRetry: SectionRetry): void {
  if (aRetry.timer !== null) aReg.clock.clearTimeout(aRetry.timer)
  aRetry.timer = null
}

function armSectionRetry(aReg: SectionRegistry, aRetry: SectionRetry, aDelayMs: number): void {
  clearSectionRetryTimer(aReg, aRetry)
  aRetry.timer = aReg.clock.setTimeout(() => {
    aRetry.timer = null
    void fireSectionRetry(aReg, aRetry)
  }, aDelayMs)
}

/** Ключ записан (или писать больше нечего): серия ключа кончилась; плашка уходит с последней. */
function endSectionRetry(aReg: SectionRegistry, aKey: string): void {
  const retry = aReg.retries.get(aKey)
  if (retry === undefined) return
  clearSectionRetryTimer(aReg, retry)
  aReg.retries.delete(aKey)
  if (!anythingUnwritten(aReg)) {
    setSectionNotice(aReg, null)
    return
  }
  // Плашка называла этот документ — пусть назовёт тот, что ещё не записан.
  if (aReg.notice !== null && aReg.notice.path === retry.target.path) {
    const rest = [...aReg.retries.values()].find((aRest) => !onlyReads(aRest) && aRest.target.path !== retry.target.path)
    if (rest !== undefined) {
      setSectionNotice(aReg, { kind: rest.failure.kind, cause: rest.failure.cause, path: rest.target.path, code: rest.failure.code })
    }
  }
}

/** Серия брошена без записи: плашка не исчезает молча, будто записалось, — разовое сообщение. */
function abandonSectionRetry(aReg: SectionRegistry, aKey: string, aWhy: string): void {
  const retry = aReg.retries.get(aKey)
  if (retry === undefined) return
  if (onlyReads(retry)) {
    // GAF1.1: терялось бы только чтение — владельцу говорить не о чем.
    console.warn(`[use-project] чтение секции ${retry.target.name} брошено (${aWhy}): ${retry.failure.message}`)
    endSectionRetry(aReg, aKey)
    return
  }
  console.warn(`[use-project] запись секции ${retry.target.name} брошена (${aWhy}): ${retry.failure.message}`)
  endSectionRetry(aReg, aKey)
  emitWriteRetryEvent({ type: 'abandoned', path: retry.target.path, cause: retry.failure.cause, series: 'sections' })
}

function noteSectionWritten(aReg: SectionRegistry, aKey: string, aSeq: number): void {
  // Отказ, случившийся раньше этой отправки, ею и вылечен; более поздний — нет.
  // QF13 (F-0086): изменения, ждущие базы, этой отправкой не записаны — они пришли ПОСЛЕ неё (любая
  // отправка новее снимает их сама, sendSection); повтор прочтёт базу, где она уже лежит.
  const retry = aReg.retries.get(aKey)
  if (retry !== undefined && retry.updates === null && retry.sentSeq <= aSeq) endSectionRetry(aReg, aKey)
}

/** Отказ отправки: завести (или продолжить) серию. Возвращает отказ, если он ещё что-то решает. */
function noteSectionFailure(aReg: SectionRegistry, aTarget: SectionTarget, aValue: unknown, aSeq: number, aError: unknown): WriteFailure | null {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const failure = describeWriteFailure(aError)
  console.warn('[use-project] putSection failed:', failure.message)
  // Исход решает ПОСЛЕДНЯЯ отправка ключа: ушла новее — её ответ и скажет, записано ли.
  if (aReg.sendSeq.get(key) !== aSeq) return null
  return continueSectionSeries(aReg, aTarget, aError, failure, (aRetry) => {
    // QF13 (F-0086): изменения, ждавшие базы, пока летела эта отправка, ложатся поверх её значения —
    // оно самое свежее, и теперь серия снова знает, что писать.
    const waiting = aRetry.updates
    const merged = waiting === null ? SECTION_UNCHANGED : applySectionUpdates(aValue, waiting)
    aRetry.updates = null
    aRetry.value = merged === SECTION_UNCHANGED ? aValue : merged
    aRetry.sentSeq = aSeq
    handToReaders(aRetry, aRetry.value)
  })
}

/**
 * Отказ записи (или, с QF13, чтения базы ждущих изменений): завести либо продолжить серию ключа —
 * правило QF1, «проекта нет», плашка, пауза. `aRecord` вносит в серию то, что знает именно этот
 * отказ (значение и номер отправки у записи; у чтения — ничего).
 */
function continueSectionSeries(
  aReg: SectionRegistry,
  aTarget: SectionTarget,
  aError: unknown,
  aFailure: WriteFailure,
  aRecord: (aRetry: SectionRetry) => void,
): WriteFailure {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const failure = aFailure
  // «Проекта нет» (404 «Project not found»; с QF8 сервер отвечает им, ТОЛЬКО когда файла проекта нет —
  // нечитаемый файл это 503 «занят», F-0082). Отсутствующий маршрут — не исчезнувший проект.
  const gone = isProjectGoneError(aError) && !isApiRouteMissingError(aError)
  let current = false
  if (gone) {
    current = isCurrentProjectId(aTarget.projectId)
    forgetProjectCache(aTarget.projectId)
    // F-0013 «переукоренить СРАЗУ» (замечание 5 критика): журнал файла на экране указывает в проект,
    // которого нет, — без этого первая правка после переоткрытия получила бы 409 и выпала из журнала.
    if (current) emitProjectGone(aTarget.projectId, aTarget.path)
  }
  const now = aReg.clock.now()
  const previous = aReg.retries.get(key)
  const retry: SectionRetry = previous ?? {
    target: aTarget, value: undefined, updates: null, readers: new Set(), sentSeq: 0, since: now, failures: 0, failure, timer: null,
    reresolve: false, reresolved: false, deferred: false,
  }
  retry.target = aTarget
  aRecord(retry)
  retry.failures += 1
  retry.failure = failure
  aReg.retries.set(key, retry)
  clearSectionRetryTimer(aReg, retry)
  if (gone && !current) {
    // Замечание 8 критика: проект документа, которого нет на экране, исчез — скорее всего, его удалил
    // владелец. Заводить его заново ради одной секции нельзя: это воскресило бы удалённое. Сказать.
    abandonSectionRetry(aReg, key, 'проект документа не на экране исчез')
    return failure
  }
  if (gone && retry.reresolved) {
    // Проект только что открыт заново — и снова «нет»: писать некуда, повтором это не лечится.
    abandonSectionRetry(aReg, key, 'проект исчез сразу после переоткрытия')
    return failure
  }
  retry.reresolve = gone
  if (!gone) retry.reresolved = false
  // «Проекта нет» у файла на экране плашку не поднимает: следующий шаг — переоткрытие, и обычно оно и
  // лечит (проект заводится заново под тем же id). Не вылечило — серия брошена разовым сообщением.
  if (!gone && !onlyReads(retry) && (aReg.notice !== null || writeRetryNoticeDue(failure.kind, now - retry.since))) {
    setSectionNotice(aReg, { kind: failure.kind, cause: failure.cause, path: aTarget.path, code: failure.code })
  }
  const delayMs = writeRetryDelayMs(failure.kind, retry.failures)
  console.warn(`[use-project] ${onlyReads(retry) ? 'чтение секции' : 'запись секции'} ${aTarget.name}: отказ (попытка ${retry.failures}, ${failure.cause}) — повтор через ${delayMs} мс`)
  armSectionRetry(aReg, retry, delayMs)
  return failure
}

/** Повтор записи секции: текущее значение, в ту же или заново открытую цель. QF13: значения нет
 *  (изменения ждут базы) — сначала прочитать базу. */
async function fireSectionRetry(aReg: SectionRegistry, aRetry: SectionRetry): Promise<void> {
  const key = retryKeyOf(aRetry)
  if (aReg.retries.get(key) !== aRetry) return
  // Новое значение ждёт дебаунса — оно и уйдёт; его исход решит судьбу серии.
  if (pendingWrites.has(key)) return
  // Идёт сброс проекта: его исход решит, писать ли вообще (onProjectLifecycle).
  if (sectionWritesSuspended > 0) {
    aRetry.deferred = true
    return
  }
  if (aRetry.reresolve && !(await reresolveSectionTarget(aReg, aRetry, key))) return
  if (aRetry.updates !== null && !(await settleSectionUpdates(aReg, aRetry))) return
  await sendSection(aRetry.target, aRetry.value, false, aReg)
}

/** Повтор «проекта нет» у файла на экране: найти цель заново (проект открывается как текущий, F-0081).
 *  false — писать некуда или незачем (серия кончилась или ушла к новее). */
async function reresolveSectionTarget(aReg: SectionRegistry, aRetry: SectionRetry, aKey: string): Promise<boolean> {
  const key = aKey
  const project = await getProjectForPath(aRetry.target.path, onlyReads(aRetry) ? NO_EDIT : WRITE_PATH)
  if (aReg.retries.get(key) !== aRetry || pendingWrites.has(key)) return false
  if (project === null) {
    // Проект файла на экране не открылся заново (файла нет на диске, сервер отказал): об этом уже
    // сказало сообщение «проект файла не открыт» (QF9) — оно и есть правда о потере, второго не надо.
    const open = currentOpen
    const toldByOpen = open !== null && open.resolvedId === null && openError.value !== null
      && pathKey(open.path) === pathKey(aRetry.target.path)
    if (toldByOpen) {
      console.warn(`[use-project] запись секции ${aRetry.target.name} брошена: проект файла не открылся заново (сообщено)`)
      endSectionRetry(aReg, key)
    } else {
      abandonSectionRetry(aReg, key, 'проект не открылся заново')
    }
    return false
  }
  const target = sectionTargetOf(project, aRetry.target.name, aRetry.target.path)
  const nextKey = sectionKey(target.projectId, target.name)
  aRetry.reresolve = false
  aRetry.reresolved = true
  if (nextKey !== key) {
    aReg.retries.delete(key)
    // У новой цели своё значение уже в пути — оно новее нашего.
    if (pendingWrites.has(nextKey) || aReg.retries.has(nextKey)) {
      if (!anythingUnwritten(aReg)) setSectionNotice(aReg, null)
      return false
    }
    // QF13 (замечание 4 критика): номер отправки — свой у каждого ключа (как в retargetSectionWrites):
    // со старым номером успех первой записи под новым id серию не кончал — зомби без таймера, с плашкой
    // и с ложным «не приняли» для «Сохранить как» (проба критика C3).
    aRetry.sentSeq = aReg.sendSeq.get(nextKey) ?? 0
    aReg.retries.set(nextKey, aRetry)
  }
  aRetry.target = target
  return true
}

/**
 * QF13 (F-0086): изменения серии ждут базы — прочитать секцию и наложить их по порядку. true — значение
 * серии теперь известно, его пора отправить. Чтение снова не удалось — та же серия, следующая пауза
 * (правило QF1, плашка). Изменения ничего не меняют — писать нечего, серия кончилась.
 */
async function settleSectionUpdates(aReg: SectionRegistry, aRetry: SectionRetry): Promise<boolean> {
  const read = aRetry.target
  let base: unknown
  try {
    base = (await projectApi.fetchSection(read.projectId, read.name, undefined, SECTION_SERIES_READ)).value ?? null
  } catch (error) {
    if (aReg.retries.get(retryKeyOf(aRetry)) !== aRetry || aRetry.updates === null) return false
    const failure = describeWriteFailure(error)
    console.warn(`[use-project] чтение секции ${read.name} не удалось — изменения ждут её (${failure.cause}):`, failure.message)
    continueSectionSeries(aReg, aRetry.target, error, failure, () => undefined)
    return false
  }
  const key = retryKeyOf(aRetry)
  // За время чтения серию сменило целое значение (оно новее — PR-D7), кончили или ждёт дебаунс новое.
  if (aReg.retries.get(key) !== aRetry || aRetry.updates === null || pendingWrites.has(key)) return false
  const next = applySectionUpdates(base, aRetry.updates)
  if (next === SECTION_UNCHANGED) {
    if (!onlyReads(aRetry)) console.warn(`[use-project] секция ${read.name}: ждавшие изменения ничего не меняют — писать нечего`)
    aRetry.updates = null
    endSectionRetry(aReg, key)
    handToReaders(aRetry, base)
    return false
  }
  aRetry.updates = null
  aRetry.value = next
  handToReaders(aRetry, next)
  return true
}

/** Отправить значение секции. Отказ заводит повтор по правилу QF1 (см. выше); keepalive — только у
 *  флаша на уходе страницы (UC-D4). null — записано (или исход решит более поздняя отправка). */
function sendSection(aTarget: SectionTarget, aValue: unknown, aKeepalive = false, aReg: SectionRegistry = sections): Promise<WriteFailure | null> {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const hold = ownViewHold
  if (hold !== null && hold.covers(aTarget)) {
    hold.parked.set(key, { target: aTarget, value: aValue })
    const waiting = aReg.retries.get(key)
    if (waiting !== undefined) handToReaders(waiting, aValue)
    endSectionRetry(aReg, key)
    return Promise.resolve(null)
  }
  const seq = (aReg.sendSeq.get(key) ?? 0) + 1
  aReg.sendSeq.set(key, seq)
  const retry = aReg.retries.get(key)
  if (retry !== undefined) {
    // Эта отправка несёт самое свежее значение: ждущий повтор ей больше не нужен. QF13: и изменения,
    // ждавшие базы, — целое значение новее их (PR-D7, последняя запись решает).
    clearSectionRetryTimer(aReg, retry)
    retry.deferred = false
    retry.value = aValue
    retry.updates = null
    retry.target = aTarget
    handToReaders(retry, aValue)
  }
  const viewSent = aTarget.name === OWN_VIEW_SECTION ? { endedAt: null as number | null, value: aValue } : null
  if (viewSent !== null) ownViewSent.set(aTarget.projectId, viewSent)
  const flight = projectApi.putSection({ id: aTarget.projectId, name: aTarget.name, value: aValue }, undefined, aKeepalive, SECTION_SERIES).then(
    () => {
      noteSectionWritten(aReg, key, seq)
      return null
    },
    (error: unknown) => noteSectionFailure(aReg, aTarget, aValue, seq, error),
  ).finally(() => {
    sectionsInFlight.delete(flight)
    if (viewSent !== null) viewSent.endedAt = ownViewClock += 1
  })
  sectionsInFlight.set(flight, aTarget)
  return flight
}

// --- ui-profiles UIP3.3 (UIP-D5): записи своего вида проекта на время применения профиля -----------
//
// Применение убирает у проекта секции его вида на сервере, а страница в это время ещё жива и перед
// перезагрузкой шлёт всё недописанное (flushPendingProjectWrites на pagehide). Запись вида, ушедшая раньше, но
// принятая позже, или посланная при уходе, вернула бы убранное — проект остался бы со старым видом. Все записи
// секций уходят через sendSection, там они и задерживаются; прочих секций это не касается.

interface ActiveOwnViewHold {
  readonly covers: (aTarget: SectionTarget) => boolean
  /** Последнее значение каждой задержанной записи. */
  readonly parked: Map<string, { readonly target: SectionTarget; readonly value: unknown }>
}

let ownViewHold: ActiveOwnViewHold | null = null
const sectionsInFlight = new Map<Promise<WriteFailure | null>, SectionTarget>()

export interface OwnViewHold {
  /** Записи этих секций, ушедшие до задержки, получили ответ. */
  readonly settled: () => Promise<void>
  /** Применение не состоялось: задержанное уходит, дальше — как обычно. */
  readonly release: () => void
  /** Вид убран: задержанное выброшено; без release() эти секции не пишутся до конца жизни страницы. */
  readonly drop: () => void
}

/** Задержать записи секций `aNames` у проекта `aProjectId`; null — у всех проектов. */
export function holdOwnView(aNames: readonly string[], aProjectId: string | null): OwnViewHold {
  const hold: ActiveOwnViewHold = {
    covers: (aTarget) => aNames.includes(aTarget.name) && (aProjectId === null || aTarget.projectId === aProjectId),
    parked: new Map(),
  }
  ownViewHold = hold
  return {
    settled: async () => {
      await Promise.all([...sectionsInFlight].filter(([, aTarget]) => hold.covers(aTarget)).map(([aFlight]) => aFlight))
    },
    release: () => {
      if (ownViewHold !== hold) return
      ownViewHold = null
      for (const { target, value } of hold.parked.values()) void sendSection(target, value)
    },
    drop: () => { hold.parked.clear() },
  }
}

/**
 * Что пропало бы с перезагрузкой, хотя ещё может записаться: журнал, который сервер не принял, и секция файла,
 * который сейчас занят. Зовётся после флаша. Секция с отказом, который сам не проходит (файл только для чтения), и
 * записи задержанного вида сюда не входят: ждать их бесполезно. null — всё на диске.
 */
export function unwrittenBeforeReload(): { readonly path: string | null; readonly cause: WriteFailureCause } | null {
  for (const state of pendingUndoLog.values()) {
    if (state.commits.length > 0) return { path: state.path, cause: 'offline' }
  }
  for (const retry of sections.retries.values()) {
    if (onlyReads(retry) || retry.failure.kind !== 'busy' || ownViewHold?.covers(retry.target) === true) continue
    return { path: retry.target.path, cause: retry.failure.cause }
  }
  return null
}

/**
 * QF8 (замечание 7 критика) — гарантия QF1 для выхода и операций: «занят» дописывается СЕЙЧАС, в
 * пределах первых трёх пауз правила (EXIT_BUSY_RETRY_BUDGET_MS = 250 + 500 + 1000 мс) — той части
 * серии, что и так прошла бы молча. После выхода повтора уже не будет: одна попытка с серверными
 * 635 мс теряла бы секцию без слова. Не вышло — серия остаётся заведённой последним отказом.
 */
async function sendSectionWithinBusyBudget(aTarget: SectionTarget, aValue: unknown): Promise<WriteFailure | null> {
  const reg = sections
  const startedAt = reg.clock.now()
  let target = aTarget
  let value = aValue
  for (let attempt = 1; ; attempt += 1) {
    const failure = await sendSection(target, value, false, reg)
    if (failure === null) return null
    const key = sectionKey(target.projectId, target.name)
    const retry = reg.retries.get(key)
    const pause = writeRetryDelayMs('busy', attempt)
    if (failure.kind !== 'busy' || retry === undefined || reg.clock.now() - startedAt + pause > EXIT_BUSY_RETRY_BUDGET_MS) return failure
    clearSectionRetryTimer(reg, retry)
    await new Promise<void>((aResolve) => {
      reg.clock.setTimeout(aResolve, pause)
    })
    // За паузу значение могло лечь другой отправкой или смениться — пишется текущее.
    if (reg.retries.get(key) !== retry) return null
    target = retry.target
    value = retry.value
  }
}

/** Флаш: повторы, которые ждут своей паузы и ничем не вытеснены, — их значения уходят сейчас.
 *  Повтор «проекта нет» сюда не идёт: ему сначала нужна новая цель, и найдёт её только он сам.
 *  `aWaitingBase` — QF13: повторы, чьи изменения ждут базы (значения нет — сначала чтение), или прочие. */
function retryingSectionsNow(aWaitingBase = false): SectionRetry[] {
  return [...sections.retries.entries()]
    .filter(([key, retry]) => (retry.timer !== null || retry.deferred) && !retry.reresolve && !onlyReads(retry) && !pendingWrites.has(key)
      && (retry.updates !== null) === aWaitingBase)
    .map(([, retry]) => retry)
}

/** Самое свежее значение секции, ещё не записанное на сервер (дебаунс или повтор), — или undefined.
 *  QF13 (F-0086): `updates` — значение неизвестно, а эти изменения ждут базы с сервера. */
function unwrittenSectionValue(aKey: string): { readonly value: unknown } | { readonly updates: readonly SectionUpdate[] } | undefined {
  const pending = pendingWrites.get(aKey)
  if (pending !== undefined) return { value: pending.value }
  const retry = sections.retries.get(aKey)
  if (retry === undefined) return undefined
  return retry.updates !== null ? { updates: retry.updates } : { value: retry.value }
}

/**
 * QF8 (замечание 7 критика): у проекта остались незаписанные секции — отказ, который «Сохранить как» и
 * «Переименовать» обязаны назвать, а не проглотить (как UnwrittenEditsError у документа). Копия
 * читает секции С ДИСКА: без этой проверки она молча взяла бы старые, а повтор лёг бы потом в
 * исходник — или, после переименования, в никуда. null — всё записано. Зовётся после флаша.
 *
 * QF13 (F-0084): «занят» — первым, если он есть хоть у одной секции: только он и отказывает операцию
 * (запись, вероятно, вот-вот ляжет); прочее операция переносит за собой (writeUnwrittenSectionsTo).
 */
export function unwrittenProjectSectionsFailure(aProjectId: string): WriteFailure | null {
  let first: WriteFailure | null = null
  for (const retry of sections.retries.values()) {
    if (retry.target.projectId !== aProjectId || onlyReads(retry)) continue
    if (retry.failure.kind === 'busy') return retry.failure
    first ??= retry.failure
  }
  if (first !== null) return first
  for (const pending of pendingWrites.values()) {
    if (pending.target.projectId === aProjectId) {
      return { kind: 'failed', cause: 'internal', code: null, message: `section ${pending.target.name} is still pending` }
    }
  }
  return null
}

/** QF13: повтор, чьи изменения ждут базы, — прочитать её и записать сейчас (в бюджете «занят»). Отказ —
 *  серия продолжается своим порядком; null — записано или писать нечего. */
async function settleAndSendWithinBusyBudget(aRetry: SectionRetry): Promise<WriteFailure | null> {
  clearSectionRetryTimer(sections, aRetry)
  aRetry.deferred = false
  if (!(await settleSectionUpdates(sections, aRetry))) {
    return sections.retries.get(retryKeyOf(aRetry)) === aRetry ? aRetry.failure : null
  }
  return sendSectionWithinBusyBudget(aRetry.target, aRetry.value)
}

/**
 * QF13 (F-0084, решение координатора по QF-D9): недописанное проекта `aFromId` — в проект `aProject`, СЕЙЧАС.
 *
 * Что было. «Сохранить как» и «Переименовать» отказывали, пока у проекта жила серия записи секций, —
 * а серию с причиной, которая сама не проходит (403 «только для чтения», 400), ничто не кончало: операция
 * была заблокирована навсегда с советом «дождитесь», хотя «Сохранить как» в другое место и есть выход из
 * проекта, файл которого только для чтения. Теперь при таком отказе операция идёт, а недописанные
 * значения ложатся туда, где работа продолжается:
 *   * копия — новый проект: серии и отложенные записи переезжают на его id и путь, серия исходника
 *     гаснет (исходник этих значений не получит — об этом говорит сообщение после операции);
 *   * переименование — тот же проект под новым id: серии уже переехали ('renamed', project-api), здесь
 *     они только пишутся сейчас, а не через паузу до 30 с.
 * Изменения, ждавшие базы (QF13, F-0086), читают её уже у цели: у копии там лежат секции исходника.
 */
export async function writeUnwrittenSectionsTo(aFromId: string, aProject: ProjectInfo, aPath: string): Promise<UnwrittenSectionsMove> {
  // Чем исходник отказал — до переезда, пока серии ещё его (у переименования они уже переехали).
  let refused: WriteFailure | null = null
  for (const retry of sections.retries.values()) {
    if (!onlyReads(retry) && (retry.target.projectId === aFromId || retry.target.projectId === aProject.id)) {
      refused = retry.failure
      break
    }
  }
  if (aFromId !== aProject.id) retargetSectionWrites(aFromId, aProject, aPath)
  const work: Promise<WriteFailure | null>[] = []
  for (const [key, pending] of [...pendingWrites]) {
    if (pending.target.projectId !== aProject.id) continue
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
    work.push(sendSectionWithinBusyBudget(pending.target, pending.value))
  }
  for (const retry of [...sections.retries.values()]) {
    if (retry.target.projectId !== aProject.id || retry.reresolve || onlyReads(retry)) continue
    if (retry.updates !== null) {
      work.push(settleAndSendWithinBusyBudget(retry))
      continue
    }
    clearSectionRetryTimer(sections, retry)
    retry.deferred = false
    work.push(sendSectionWithinBusyBudget(retry.target, retry.value))
  }
  const failures = (await Promise.all(work)).filter((aFailure): aFailure is WriteFailure => aFailure !== null)
  return { refused, failure: failures[0] ?? null }
}

/** Итог writeUnwrittenSectionsTo — для правдивого сообщения после операции. */
export interface UnwrittenSectionsMove {
  /** Чем исходный проект отказал этим значениям (его серия) — или null: отказа не было, ждал лишь
   *  дебаунс, и исходнику сказать про них нечего. */
  readonly refused: WriteFailure | null
  /** Отказ записи у цели (серия продолжается там, со своей плашкой) — или null: всё легло. */
  readonly failure: WriteFailure | null
}

/** Выбросить недописанное проекта: его больше нет таким, каким его видели эти значения. */
function discardSectionWritesFor(aProjectId: string, aWhy: string): void {
  ownViewSent.delete(aProjectId)
  for (const [key, pending] of [...pendingWrites]) {
    if (pending.target.projectId !== aProjectId) continue
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
    console.warn(`[use-project] отложенная запись секции ${pending.target.name} выброшена: ${aWhy}`)
  }
  for (const [key, retry] of [...sections.retries]) {
    if (retry.target.projectId !== aProjectId) continue
    console.warn(`[use-project] серия записи секции ${retry.target.name} закрыта: ${aWhy}`)
    endSectionRetry(sections, key)
  }
}

/** QF12: то же по ПУТИ документа — когда id проекта неизвестен (сброс без ответа сервера). */
function discardSectionWritesForPath(aPath: string, aWhy: string): void {
  const ids = new Set<string>()
  for (const pending of pendingWrites.values()) if (pathKey(pending.target.path) === pathKey(aPath)) ids.add(pending.target.projectId)
  for (const retry of sections.retries.values()) if (pathKey(retry.target.path) === pathKey(aPath)) ids.add(retry.target.projectId)
  for (const id of ids) discardSectionWritesFor(id, aWhy)
}

/** Переименование: тот же проект под новым id и путём — недописанное едет за ним. QF13 (F-0084): и копия,
 *  в которой продолжается работа, — когда исходник принять недописанное не может (writeUnwrittenSectionsTo). */
function retargetSectionWrites(aFromId: string, aProject: ProjectInfo, aPath: string): void {
  for (const [key, pending] of [...pendingWrites]) {
    if (pending.target.projectId !== aFromId) continue
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
    queueSectionWrite(sectionTargetOf(aProject, pending.target.name, aPath), pending.value)
  }
  for (const [key, retry] of [...sections.retries]) {
    if (retry.target.projectId !== aFromId) continue
    const target = sectionTargetOf(aProject, retry.target.name, aPath)
    const nextKey = sectionKey(target.projectId, target.name)
    sections.retries.delete(key)
    if (sections.retries.has(nextKey) || pendingWrites.has(nextKey)) {
      clearSectionRetryTimer(sections, retry)
      continue
    }
    retry.target = target
    retry.reresolve = false
    // QF13: номер отправки — СВОЙ у каждого ключа. Номер отказа со старого ключа под новым ничего не
    // значит: больше номера первой отправки нового ключа, он не дал бы её успеху кончить серию — серия
    // висела бы без таймера, с плашкой и с отказом для «Сохранить как» (замок QF13 в project-name.test.ts
    // краснел так в полном прогоне файла). Под новым ключом отказ «случился до» любой его отправки.
    retry.sentSeq = sections.sendSeq.get(nextKey) ?? 0
    sections.retries.set(nextKey, retry)
  }
  if (!anythingUnwritten(sections)) setSectionNotice(sections, null)
}

onProjectLifecycle((aEvent) => {
  switch (aEvent.type) {
    case 'reset-start':
      sectionWritesSuspended += 1
      return
    case 'reset-end': {
      sectionWritesSuspended = Math.max(0, sectionWritesSuspended - 1)
      if (aEvent.project !== null) discardSectionWritesFor(aEvent.project.id, 'проект сброшен («Очистить»)')
      // ET2.3: сброс оставляет id и путь прежними (тот же проект без истории) — мёртвого id нет; запись карты
      // noname, если она есть, получает свежие сведения сброса. Исход неизвестен — запись по пути уходит.
      if (aEvent.project !== null) {
        const resetKey = projectKeyOf(aEvent.project)
        if (resetKey !== null && knownProjects.has(resetKey)) knownProjects.set(resetKey, aEvent.project)
        if (resetKey !== null) announceProject(aEvent.project.source.path, aEvent.project, ownViewClock)
      } else if (aEvent.outcomeUnknown === true && typeof aEvent.path === 'string') {
        knownProjects.delete(pathKey(aEvent.path))
        projectDeathEpoch += 1
      }
      // QF12 (замечание 2 критика): сервер не ответил на сброс — исход неизвестен, noname мог быть стёрт (сброс
      // доделывается и после обрыва). Пустить отложенное noname дальше значило бы, может быть, положить вид
      // стёртого проекта в чистый — ровно то, что QF8 запретил. Выбрасываем, как при удачном сбросе: владелец
      // велел очистить, и если сброс всё же не прошёл, потерян только вид, который он и так стирал. Ждать
      // подтверждения не выбрано: его нечем получить — повтор неидемпотентного сброса запрещён (F-0080), а
      // чтение папки noname исхода не доказывает (сброс мог ещё идти). Проект — по пути: id без ответа не узнать.
      if (aEvent.outcomeUnknown === true) {
        if (typeof aEvent.path === 'string') {
          discardSectionWritesForPath(aEvent.path, 'сервер не ответил на «Очистить» — noname мог быть стёрт')
        } else {
          console.warn('[use-project] сброс без ответа, а путь noname не передан — недописанное noname не опознать')
        }
      }
      if (sectionWritesSuspended > 0) return
      // Сброс кончился (или не состоялся): отложенные им повторы идут своим чередом.
      for (const retry of [...sections.retries.values()]) {
        if (!retry.deferred) continue
        retry.deferred = false
        void fireSectionRetry(sections, retry)
      }
      return
    }
    case 'deleted':
      discardSectionWritesFor(aEvent.projectId, 'проект удалён')
      // ET2.3: записи карты не-текущих путей с этим id уходят. Проект файла на экране не снимается (T-22: его
      // подхватит 404 → «проект исчез»), но в карту при смене файла он уже не попадёт (deadCurrentIds).
      noteCurrentDied(aEvent.projectId)
      dropKnownProjectsWithId(aEvent.projectId)
      return
    case 'renamed':
      retargetSectionWrites(aEvent.fromId, aEvent.project, aEvent.path)
      // ET2.3: запись старого пути уходит, новый путь получает проект из события (без запроса) — если он
      // не путь файла на экране: тот открывает openProjectForFile.
      noteCurrentDied(aEvent.fromId)
      dropKnownProjectsWithId(aEvent.fromId)
      if (!isCurrentPathKey(pathKey(aEvent.path))) knownProjects.set(pathKey(aEvent.path), aEvent.project)
      announceProject(aEvent.path, aEvent.project, ownViewClock)
  }
})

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
  /** editor-tabs ET2.2: документ, чьи коммиты в очереди, — по нему слой своей вкладки узнаёт свои события. */
  path: string | null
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

// editor-tabs ET2.2 (ET-D9): слушатели — ПОДПИСКИ, а не одна ячейка. Прежде слой дорожек ставил себя в
// ячейку при постройке; со слоем на вкладку её забирал построенный последним, а остановленный слой
// оставался в ней (закрыли последнюю вкладку — обработчики у мёртвого слоя). Теперь каждый слой
// подписывается сам, отписывается со своей областью и по ПУТИ события узнаёт, его ли это файл.
type ProjectGoneListener = (aProjectId: string, aPath: string | null) => void
type UndoLogAppendResultListener = (aProjectId: string, aPath: string | null, aResult: ProjectUndoLogAppendResponse) => void
const undoLogAppendResultListeners = new Set<UndoLogAppendResultListener>()
/** F-0013: проект исчез под нами (404) — слой журнала должен переукорениться СРАЗУ, а не через
 *  ещё одну правку. */
const projectGoneListeners = new Set<ProjectGoneListener>()

/** F-0013, QF8: проект файла на экране исчез. Возвращает отписку. */
export function onProjectGone(aListener: ProjectGoneListener): () => void {
  projectGoneListeners.add(aListener)
  return () => {
    projectGoneListeners.delete(aListener)
  }
}

/** VL4.2: результат записи пачки журнала — слой следит за вершиной и отвечает на 409. Возвращает отписку. */
export function onUndoLogAppendResult(aListener: UndoLogAppendResultListener): () => void {
  undoLogAppendResultListeners.add(aListener)
  return () => {
    undoLogAppendResultListeners.delete(aListener)
  }
}

function emitProjectGone(aProjectId: string, aPath: string | null): void {
  for (const listener of [...projectGoneListeners]) listener(aProjectId, aPath)
}

function getPendingUndoLog(projectId: string): PendingUndoLogState {
  let state = pendingUndoLog.get(projectId)
  if (state === undefined) {
    state = { commits: [], gc: undefined, timer: null, inFlight: false, inFlightPromise: null, head: null, failures: 0, path: null }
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
      for (const listener of [...undoLogAppendResultListeners]) listener(projectId, state.path, result)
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
        // QF8 (замечание 4 критика): обработчик — слой дорожек, и переукореняет он журнал СВОЕГО файла,
        // то есть файла на экране. Поздний 404 по проекту прежнего файла его журнал не касается.
        const current = isCurrentProjectId(projectId)
        forgetProjectCache(projectId)
        state.commits = []
        if (current) emitProjectGone(projectId, state.path)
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
    state.path = path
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
    // QF12 (замечание 3 критика): 404 «Unknown commit: <tip>» — ветки уже нет (удалила первая попытка, ответ
    // на которую не дошёл, или список панели устарел). Это не отказ: панель перечитает ветки, как после удаления.
    if (isUndoBranchGoneError(error, tip)) {
      console.info(`[use-project] deleteUndoLogBranch: ветки ${tip} уже нет — считаю удалённой`)
      return { deleted: 0 }
    }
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
  }
  const pendingNow = [...pendingWrites.values()]
  pendingWrites.clear()
  // QF8: недописанное после отказа — тоже сейчас, не дожидаясь паузы повтора; «занят» — в бюджете
  // выхода (sendSectionWithinBusyBudget, гарантия QF1).
  for (const { target, value } of [...pendingNow, ...retryingSectionsNow()]) {
    inFlight.push(sendSectionWithinBusyBudget(target, value))
  }
  // QF13 (F-0086): изменения, ждущие базы, — одно чтение сейчас; прочиталась — запись в том же бюджете.
  for (const retry of retryingSectionsNow(true)) {
    inFlight.push(settleAndSendWithinBusyBudget(retry))
  }
  // QF13 (замечание 2 критика): изменения, ждущие открытия проекта, — дождаться его (в общем сроке выхода)
  // и их записи: без проекта писать некуда, но держатель мог уже уйти.
  const opening = currentOpen
  if (opening !== null && !opening.settled && opening.waiting.size > 0) {
    inFlight.push(opening.promise.then(() => opening.drained))
  }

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
  // Ограничение по времени: выход не должен зависнуть навсегда из-за недоступного сервера. Время, когда записи не хватало
  // процессора, в него не идёт (LAD2.5): недописанное пропало бы вместе с программой.
  await settledWithin(Promise.all(inFlight), aTimeoutMs)
}

/** LMX6.9: есть правка секции или журнала, которой ещё нет на диске, — браузер спросит, прежде чем закрыть вкладку. */
export function hasUnwrittenProjectChanges(): boolean {
  if (pendingWrites.size > 0 || pendingUndoLogRefs.size > 0) return true
  if ([...sections.retries.values()].some((aRetry) => !onlyReads(aRetry))) return true
  return [...pendingUndoLog.values()].some((aState) => aState.commits.length > 0 || aState.inFlightPromise !== null)
}

export function flushPendingProjectWrites(): void {
  for (const pending of pendingWrites.values()) {
    clearTimeout(pending.timer)
  }
  const pendingNow = [...pendingWrites.values()]
  pendingWrites.clear()
  for (const pending of pendingNow) {
    void sendSection(pending.target, pending.value, true) // UC-D4: keepalive only on the unload flush
  }
  // QF8: недописанное после отказа уходит тем же флашем. Страница живёт дальше (смена файла) — отказ
  // заведёт повтор уже обычным запросом; это лечит и keepalive больше 64 КБ, который браузер
  // отвергает (TypeError), — прежде такая секция на смене файла терялась молча.
  // QF13: изменения, ждущие базы, здесь не отправить (сначала нужно чтение) — их серия идёт дальше своим
  // таймером; при уходе страницы их дописывает только дожидаемый флаш выхода.
  for (const retry of retryingSectionsNow()) {
    void sendSection(retry.target, retry.value, true)
  }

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

/** Called from the audio store on file selection: find-or-creates the project server-side. Never
 *  throws — a project failure must not break file opening; the error is kept in openError for the UI.
 *
 *  editor-tabs ET2.3: смена файла НЕ сбрасывает отложенные записи разом (прежде здесь первой строкой
 *  стоял flushPendingProjectWrites). Запись секции адресована проекту (SectionTarget.projectId), очередь
 *  журнала — по projectId, поэтому записи прежнего файла идут своими таймерами дебаунса, а не по смене
 *  вкладки: вкладок станет несколько, и открытие одной не вправе слать записи остальных. Закрытие вкладки
 *  (closeCurrentProject) и уход страницы по-прежнему сбрасывают всё. */
export function openProjectForFile(path: string): Promise<ProjectInfo | null> {
  return startCurrentOpen(path)
}

/** ET2.3: устаревшее открытие (файл сменили, пока оно летело) разрешилось проектом СВОЕГО пути — он
 *  законно ложится в карту, если путь не стал текущим, а проект не умер за время открытия. */
function rememberStaleOpen(aProject: ProjectInfo, aEpoch: number): void {
  if (aEpoch !== projectDeathEpoch) return
  const key = projectKeyOf(aProject)
  if (key === null || isCurrentPathKey(key)) return
  knownProjects.set(key, aProject)
}

/** Открыть проект ТЕКУЩЕГО файла: выбор файла (openProjectForFile) и переоткрытие после «проект
 *  исчез» (QF8, F-0081, getProjectForPath) — одно открытие, одни правила свежести и одно сообщение. */
function startCurrentOpen(path: string): Promise<ProjectInfo | null> {
  // QF9 (QF-D9, гонка открытий): ответ открытия, которое уже сменили другим (или тем же — заново)
  // файлом либо закрыли, НИЧЕГО не перезаписывает — ни поздним успехом (текущим стал бы проект ЧУЖОГО
  // файла, и записи истории и вида открытого файла ушли бы туда), ни поздним отказом (текущий проект
  // обнулился бы, и записи выбрасывались бы молча). Свежесть — по номеру открытия, а не по пути:
  // повторное открытие того же файла тоже делает прежнее устаревшим.
  const seq = ++openSeq
  const isLatest = (): boolean => seq === openSeq
  reopenAfterGone = null
  // ET2.3: путь стал текущим — им ведают currentProject/currentOpen, а не карта.
  knownProjects.delete(pathKey(path))
  // QF13 (F-0085): прежнее открытие, ждущее паузы повтора, устарело — пусть кончится сейчас, а не через
  // паузу: его ждут записи прежнего файла, и ждать им больше нечего.
  wakeOpenRetry?.()

  const entry: CurrentOpen & { promise: Promise<ProjectInfo | null> } = {
    path,
    promise: Promise.resolve(null),
    seq,
    resolvedId: null,
    settled: false,
    waiting: new Map(),
    drained: Promise.resolve(),
  }
  entry.promise = (async (): Promise<ProjectInfo | null> => {
    // QF13 (F-0085) — «занят» на открытии повторяется по правилу QF1 (решение владельца QF-D1,
    // write-retry.ts): пауза 250 мс → удвоение → 5 с, сообщение не раньше 3 с от первого отказа, и после
    // открытия оно снимается. Прежде 503 «held by another process» (держатель project.scp.json без общего
    // чтения дольше 635 мс серверного повтора, F-0082; с QF13 — и занятый кандидат обхода, F-0087)
    // кэшировался как «не открыт» до смены файла, хотя по смыслу это «повторите».
    //
    // ПОКА ПОВТОРЯЕТСЯ, ОТКРЫТИЕ НЕ РАЗРЕШАЕТСЯ: всё, что ждёт проект этого файла (getProjectForPath —
    // восстановление журнала и вида, записи секций, mute), ждёт его открытия, а не получает «проекта нет»
    // и не выбрасывается. Держатель отпустил — открытие разрешается проектом, и ждавшие идут своим
    // чередом, как после медленного ответа сервера. Сменили файл или закрыли — разрешается null сразу
    // (wakeOpenRetry): устаревшее открытие ничего не перезаписывает (QF9).
    const clock = openRetryClock
    let busySince: number | null = null
    let busyAttempts = 0
    let toldRetrying = false
    /** Последний отказ «занят» — им ждавшие изменения встанут в серию (Save-as тогда откажет «занят»). */
    let lastBusy: WriteFailure | null = null
    /** Последний отказ открытия любого вида — им названа причина брошенных изменений (R2-3 критика). */
    let lastFailure: WriteFailure | null = null
    /** Открытие кончилось ничем: ждавшие изменения писать некуда. */
    const dropWaiting = (aWhy: string, aTell: boolean): void => {
      if (entry.waiting.size === 0) return
      console.warn(`[use-project] изменения секций ${[...entry.waiting.keys()].join(', ')} выброшены: ${aWhy}`)
      entry.waiting.clear()
      // QF13: у устаревшего открытия (файл сменили) владельцу о них не сказал никто — сказать, как о
      // брошенной серии секций (тем же сообщением и словами). Отказ открытия сказал о них сам (QF9).
      if (aTell) emitWriteRetryEvent({ type: 'abandoned', path, cause: lastFailure?.cause ?? 'busy', series: 'sections' })
    }
    const giveUpStale = (): null => {
      if (toldRetrying) reportProjectOpenNoticeWithdrawn({ path })
      dropWaiting('открытие сменили другим файлом или закрыли', true)
      return null
    }
    try {
      for (;;) {
        try {
          // QF9 (замечание 2 критика): об отказе говорит не тост обёртки, а своё сообщение ниже.
          const epoch = projectDeathEpoch
          const askedAt = ownViewClock
          const info = await projectApi.openProject(path, undefined, CALLER_TELLS)
          // QF8 (F-0081): каким id разрешилось — по нему «проект исчез» узнаёт, чьё это открытие.
          entry.resolvedId = info.id
          if (isLatest() || epoch === projectDeathEpoch) announceProject(path, info, askedAt)
          if (isLatest()) {
            setCurrentProject(info, path)
            openError.value = null
            // QF13 (F-0085): проект файла открыт — сообщение «не открыт» про этот файл больше не правда.
            reportProjectOpenNoticeWithdrawn({ path })
          } else {
            // ET2.3 (QF9): устаревший ответ текущим не становится, но проект ЭТОГО пути законен — в карту.
            rememberStaleOpen(info, epoch)
            if (toldRetrying) {
              // QF13 (замечание 3 критика): файл сменили, пока последняя попытка летела, — а она удалась.
              // Повторять больше некому: плашка «повторяю…» не имеет права остаться висеть.
              reportProjectOpenNoticeWithdrawn({ path })
            }
          }
          // QF13 (замечание 2 критика): ждавшие изменения — в серии секций проекта, ДО того как
          // разрешение открытия пустит тех, кто ждёт его (они увидят эти изменения недописанными).
          // И у устаревшего открытия: проект есть, его изменения законны (как у серии чужого файла).
          entry.drained = queueWaitingSectionUpdates(entry.waiting, info, path, lastBusy)
          entry.waiting.clear()
          return info
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Failed to open the project'
          console.warn('[use-project] openProject failed:', message)
          const failure = describeWriteFailure(error)
          lastFailure = failure
          if (!isLatest()) return giveUpStale()
          setCurrentProject(null, path)
          openError.value = message
          if (failure.kind !== 'busy') {
            // QF9: до переоткрытия файла все записи истории и вида выбрасываются без запроса (getProjectForPath
            // отдаёт этот же кэшированный null) — значит, сказать об этом надо сейчас и ОДИН раз, а не на
            // каждой выброшенной записи. Устаревшее открытие молчит: его записи больше никому не нужны, а
            // сообщение назвало бы файл, которого на экране нет.
            reportProjectOpenFailure({ path, failure: describeProjectApiFailure(error) })
            announceProject(path, null, ownViewClock)
            dropWaiting('проект файла не открылся (сообщено)', false)
            return null
          }
          lastBusy = failure
          const now = clock.now()
          busySince ??= now
          busyAttempts += 1
          if (!toldRetrying && writeRetryNoticeDue('busy', now - busySince)) {
            toldRetrying = true
            reportProjectOpenFailure({ path, failure: describeProjectApiFailure(error), retrying: true })
          }
          const delayMs = writeRetryDelayMs('busy', busyAttempts)
          console.warn(`[use-project] проект файла занят — повтор открытия через ${delayMs} мс (попытка ${busyAttempts})`)
          let wake: (() => void) | null = null
          await new Promise<void>((aResolve) => {
            const handle = clock.setTimeout(aResolve, delayMs)
            wake = (): void => {
              clock.clearTimeout(handle)
              aResolve()
            }
            wakeOpenRetry = wake
          })
          if (wakeOpenRetry === wake) wakeOpenRetry = null
          if (!isLatest()) return giveUpStale()
        }
      }
    } finally {
      entry.settled = true
    }
  })()

  currentOpen = entry
  return entry.promise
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

  // QF8 (F-0081): проект файла на экране исчез (forgetProjectCache) — открыть его заново КАК ТЕКУЩИЙ.
  // Прямое открытие ниже вернуло бы проект, но не текущим: каждая следующая запись открывала бы его
  // снова, а «Сохранить как»/«Переименовать» видели бы «проекта нет» до смены файла. Отказ
  // переоткрытия говорит тем же сообщением «проект файла не открыт», что и первое открытие (QF9).
  if (reopenAfterGone !== null && reopenAfterGone.seq === openSeq && pathKey(reopenAfterGone.path) === key) {
    return startCurrentOpen(reopenAfterGone.path)
  }

  // ET2.3 (ET-D15): путь не текущий — проект берётся из карты; первый вызов открывает его, параллельные
  // делят одно летящее обещание. Отказ в карту не попадает: следующий вызов пробует снова.
  const known = knownProjects.get(key)
  if (known !== undefined) return known
  const wantsEdit = aResilience.carries === 'edit'
  const flying = openingProjects.get(key)
  // Присоединиться можно только к открытию того же рода. Правка к чтению — нет: она получила бы молчаливый
  // null (тост «правка не записана» говорит обёртка ТОГО запроса, что открывает). Чтение к правке — тоже
  // нет: тогда чтения восстановления и запись рождения noname разрешались бы одним обещанием строго в
  // порядке вызова, и замок NP5.6 («устаревшая секция после заготовки») не мог бы задать худший порядок —
  // мутант ветки заготовки оставался зелёным (замерено). Цена — до двух запросов на первом открытии пути.
  if (flying !== undefined && flying.edit === wantsEdit) return flying.promise

  const epoch = projectDeathEpoch
  const askedAt = ownViewClock
  const promise = (async (): Promise<ProjectInfo | null> => {
    try {
      const info = await projectApi.openProject(path, undefined, aResilience)
      // Проект умер за время открытия (404, удаление, переименование) или путь стал текущим — в карту не кладём.
      if (epoch === projectDeathEpoch && !isCurrentPathKey(key)) {
        knownProjects.set(key, info)
        announceProject(path, info, askedAt)
      }
      return info
    } catch (error) {
      console.warn('[use-project] openProject failed:', error instanceof Error ? error.message : error)
      return null
    }
  })()
  openingProjects.set(key, { promise, edit: wantsEdit })
  // Обещание не отклоняется (отказ → null); летящее открытие снимается, как только оно разрешилось.
  void promise.then(() => {
    if (openingProjects.get(key)?.promise === promise) openingProjects.delete(key)
  })
  return promise
}

export function closeCurrentProject(): void {
  flushPendingProjectWrites()
  // QF9: открытие, ещё летящее в момент закрытия, устарело — его поздний ответ проект не воскресит.
  // QF8: и отложенное переоткрытие после «проект исчез» — тоже (его номер больше не последний).
  openSeq += 1
  reopenAfterGone = null
  // QF13 (F-0085): открытие, ждущее паузы повтора «занят», кончается сейчас (null, сообщение снято).
  wakeOpenRetry?.()
  setCurrentProject(null, null)
  openError.value = null
}

/** Read a subsystem's section of the current project (null when absent / no project). A pending
 *  debounced write is the freshest value and short-circuits the server round-trip — and so is a
 *  value whose write failed and waits for its retry (QF8). */
export async function readProjectSection<T>(name: string): Promise<T | null> {
  const project = currentProject.value
  if (project === null) {
    return null
  }

  return (await readSectionOf(project.id, name)) as T | null
}

/**
 * Значение секции проекта или null — секции нет ЛИБО чтение не удалось: здесь эти два исхода
 * неразличимы. Кто по «секции нет» что-то пишет (засев, умолчание) или показывает, берёт
 * followProjectSection (GAF1.1, F-0167); кто строит запись на прочитанном — updateProjectSectionNowFor (QF13).
 */
async function readSectionOf(aProjectId: string, aName: string): Promise<unknown> {
  try {
    return await fetchSectionValue(aProjectId, aName)
  } catch {
    return null
  }
}

/**
 * Значение секции: недописанное (дебаунс, повтор) — оно самое свежее; иначе — с сервера. null — секции
 * нет; чтение не удалось — исключение.
 * QF13 (F-0086): у секции ждут базы изменения — сервер отдаёт базу, а изменения ложатся поверх.
 */
async function fetchSectionValue(aProjectId: string, aName: string): Promise<unknown> {
  const key = sectionKey(aProjectId, aName)
  const unwritten = unwrittenSectionValue(key)
  if (unwritten !== undefined && 'value' in unwritten) {
    return unwritten.value ?? null
  }

  let base: unknown
  try {
    base = (await projectApi.fetchSection(aProjectId, aName)).value ?? null
  } catch (error) {
    console.warn('[use-project] fetchSection failed:', error instanceof Error ? error.message : error)
    throw error
  }
  if (unwritten === undefined) return base
  // Поверх базы — изменения, какие ждут её СЕЙЧАС (за время чтения их могло стать больше, а серия —
  // узнать значение сама).
  const now = unwrittenSectionValue(key)
  if (now === undefined) return base
  if ('value' in now) return now.value ?? null
  const merged = applySectionUpdates(base, now.updates)
  return merged === SECTION_UNCHANGED ? base : merged
}

function queueSectionWrite(target: SectionTarget, value: unknown): void {
  const key = sectionKey(target.projectId, target.name)
  const existing = pendingWrites.get(key)
  if (existing !== undefined) {
    clearTimeout(existing.timer)
  }

  pendingWrites.set(key, {
    target,
    value,
    timer: setTimeout(() => {
      pendingWrites.delete(key)
      // QF8, правило QF1: пока ждём повтора «занят», новое значение своей отправки не заводит и паузу
      // не сокращает — держатель лечится только временем. Его заберёт ждущий повтор: он пишет
      // ТЕКУЩЕЕ значение. Прочий отказ от значения зависеть может — там оно уходит сразу.
      // QF8 (замечание 2 критика): идёт сброс проекта — значение ждёт его исхода (сброс этого проекта
      // его выбросит, иначе оно уйдёт следующим дебаунсом).
      if (sectionWritesSuspended > 0) {
        queueSectionWrite(target, value)
        return
      }
      const retry = sections.retries.get(key)
      if (retry !== undefined && retry.timer !== null && !retry.reresolve && retry.failure.kind === 'busy') {
        retry.value = value
        retry.updates = null // QF13: целое значение новее изменений, ждавших базы (PR-D7)
        retry.target = target
        handToReaders(retry, value)
        return
      }
      void sendSection(target, value)
    }, SECTION_PUT_DEBOUNCE_MS),
  })
}

/** Debounced write of a subsystem's section (null removes it). No-op without an open project. */
export function writeProjectSection(name: string, value: unknown): void {
  const project = currentProject.value
  if (project === null) {
    return
  }

  queueSectionWrite(sectionTargetOf(project, name, project.source.path), value)
}

/** Path-addressed variants (PR2.1) for subsystems keyed by filePath rather than "the current file".
 *  null — no section OR the read failed; whoever acts on «no section» uses followProjectSection. */
export async function readProjectSectionFor<T>(path: string, name: string): Promise<T | null> {
  const project = await getProjectForPath(path)
  if (project === null) {
    return null
  }

  return (await readSectionOf(project.id, name)) as T | null
}

/** GAF-D2: чем кончилось чтение секции. «Секции нет» и «не прочиталось» — разные исходы. */
export type SectionRead =
  | { readonly state: 'value'; readonly value: unknown }
  | { readonly state: 'absent' }
  | { readonly state: 'failed' }

/** Секция файла, за которой следит подсистема (followProjectSection). */
export interface SectionFollow {
  /** Первое чтение кончилось — удачей, отказом или тем, что проект файла не открылся. */
  readonly ready: Promise<void>
  /** true — значение секции подсистеме ещё не отдано: писать её целиком значит писать вслепую. */
  readonly unread: () => boolean
  /** Отдать прочитанное, если слежение заведено придержанным (`aHeld`). */
  readonly release: () => void
  /**
   * GAF-D4: правка владельца, пока секция не прочитана. Ложится поверх ЗАПИСАННОГО значения, а не
   * вместо него; `aKey` — что тронуто (дорожка, поле): новая правка того же заменяет прежнюю.
   */
  readonly edit: (aKey: string, aUpdate: SectionUpdate) => void
  /** Больше не нужно: файл сменили, слой ушёл или владелец записал значение целиком. */
  readonly stop: () => void
}

/**
 * GAF1.1 (F-0167, QA-I75): прочитать секцию файла и дождаться её, если чтение не удалось.
 *
 * Что было. Чтение на любой отказ отвечало null — тем же, что «секции нет», и открытие файла при
 * занятом project.scp.json засевало его секции из localStorage этого окна: раскладка, сделанная в другом
 * окне, пропадала (замер: 503 на чтение — пять записанных секций).
 *
 * Теперь исходов три. `onRead` зовётся с первым; «не прочиталось» — на экране остаётся то, что есть у
 * подсистемы без проекта, ничего не пишется, а секция читается снова — той же серией повторов, что у
 * записи и у ждущих базы изменений (правило QF1; второго механизма нет), — пока за ней следят.
 * Прочиталась — `onRead` зовётся ещё раз, последний.
 *
 * Правки, сделанные до чтения (`edit`), уходят через updateProjectSectionNowFor: переживают смену файла и
 * выход и ложатся поверх прочитанного; в `onRead` значение приходит уже с ними.
 *
 * Проект файла не открылся вовсе — «не прочиталось» без повтора: о нём сказало сообщение об открытии
 * (QF9), «занят» повторяет само открытие (QF13), а читать без проекта нечего.
 */
export function followProjectSection(path: string, name: string, onRead: (aRead: SectionRead) => void, aHeld = false): SectionFollow {
  const reg = sections
  const edits = new Map<string, SectionUpdate>()
  let held = aHeld
  let heldRead: SectionRead | null = null
  let landed = false
  let stopped = false
  let sending = false
  let sendAgain = false

  // Все правки разом, какими они есть в миг наложения: порядок и повтор отправок ничего не меняют.
  // Прочитано — правки уже отданы вместе со значением, запоздавшая отправка писать их не должна.
  const applyEdits: SectionUpdate = (aStored) => (landed ? SECTION_UNCHANGED : applySectionUpdates(aStored, [...edits.values()]))

  const hand = (aRead: SectionRead): void => {
    if (stopped || landed) return
    if (held) {
      heldRead = aRead
      return
    }
    if (aRead.state === 'failed') {
      onRead(aRead)
      return
    }
    const own = applyEdits(aRead.state === 'value' ? aRead.value : null)
    landed = true
    edits.clear()
    if (own === SECTION_UNCHANGED) {
      onRead(aRead)
      return
    }
    // С этой секунды отправка правок ничего не пишет (applyEdits), а успела ли она раньше — отсюда не
    // узнать: чтение и она летят рядом. Поэтому итог пишется здесь; повтор той же записи безвреден.
    writeProjectSectionFor(path, name, own)
    onRead({ state: 'value', value: own })
  }
  const reader: SectionReader = (aValue) => hand(aValue === null ? { state: 'absent' } : { state: 'value', value: aValue })

  const sendEdits = async (): Promise<void> => {
    sending = true
    try {
      do {
        sendAgain = false
        await updateProjectSectionNowFor(path, name, applyEdits)
      } while (sendAgain && !landed)
    } finally {
      sending = false
    }
  }

  const ready = (async (): Promise<void> => {
    const project = await getProjectForPath(path)
    if (project === null) {
      hand({ state: 'failed' })
      return
    }
    let value: unknown
    try {
      value = await fetchSectionValue(project.id, name)
    } catch (error) {
      hand({ state: 'failed' })
      if (!stopped) waitForSectionRead(reg, sectionTargetOf(project, name, path), reader, error)
      return
    }
    reader(value)
  })()

  return {
    ready,
    unread: () => !landed && !stopped,
    release: () => {
      held = false
      const read = heldRead
      heldRead = null
      if (read !== null) hand(read)
    },
    edit: (aKey, aUpdate) => {
      edits.delete(aKey) // порядок правок — порядок последних касаний
      edits.set(aKey, aUpdate)
      if (sending) sendAgain = true
      else void sendEdits().catch((error: unknown) => console.error(`[use-project] правка секции ${name} не отправлена:`, error))
    },
    stop: () => {
      stopped = true
      heldRead = null
      leaveSectionRead(reg, reader)
    },
  }
}

/** GAF1.1: чтение не удалось — встать читателем в серию ключа (или завести серию, которая только читает). */
function waitForSectionRead(aReg: SectionRegistry, aTarget: SectionTarget, aReader: SectionReader, aError: unknown): void {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const unwritten = unwrittenSectionValue(key)
  if (unwritten !== undefined && 'value' in unwritten) {
    // Пока чтение летело, секцию записали целиком — это и есть её значение.
    aReader(unwritten.value ?? null)
    return
  }
  const existing = aReg.retries.get(key)
  if (existing !== undefined) {
    existing.readers.add(aReader)
    return
  }
  continueSectionSeries(aReg, aTarget, aError, describeWriteFailure(aError), (aRetry) => {
    aRetry.updates = []
    aRetry.readers.add(aReader)
    aRetry.sentSeq = aReg.sendSeq.get(key) ?? 0
  })
}

/** GAF1.1: читатель ушёл. Серия, которая только читала и только для него, кончается; прочие идут дальше. */
function leaveSectionRead(aReg: SectionRegistry, aReader: SectionReader): void {
  for (const [key, retry] of [...aReg.retries]) {
    if (retry.readers.delete(aReader) && retry.readers.size === 0 && onlyReads(retry)) endSectionRetry(aReg, key)
  }
}

export function writeProjectSectionFor(path: string, name: string, value: unknown): void {
  void getProjectForPath(path, WRITE_PATH).then((project) => {
    if (project !== null) {
      queueSectionWrite(sectionTargetOf(project, name, path), value)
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
 *
 * QF8: resolves after the FIRST attempt, as before (the render that follows must not wait seconds for
 * a busy file); a refused write is not dropped — it joins the retry series of its section.
 */
export async function writeProjectSectionNowFor(path: string, name: string, value: unknown): Promise<void> {
  // QF13 (замечание 2 критика): так же, как updateProjectSectionNowFor, — целое значение тоже не ждёт
  // открытия, а встаёт в его очередь (последняя запись решает: изменение, игнорирующее базу).
  if (unsettledOpenFor(path) !== null) {
    await updateProjectSectionNowFor(path, name, () => value)
    return
  }
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return
  }

  const key = sectionKey(project.id, name)
  const pending = pendingWrites.get(key)
  if (pending !== undefined) {
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
  }

  await sendSection(sectionTargetOf(project, name, path), value)
}

/** QF13 (замечание 2 критика): открытие проекта ЭТОГО файла как текущего ещё не разрешилось — летит или
 *  повторяет «занят». null — проект есть (или открытия нет вовсе): ждать нечего. */
function unsettledOpenFor(aPath: string): CurrentOpen | null {
  const open = currentOpen
  if (open === null || open.settled || pathKey(open.path) !== pathKey(aPath)) return null
  const current = currentProject.value
  if (current !== null && pathKey(current.source.path) === pathKey(aPath)) return null
  return open
}

/** Отказ, которым ждавшие открытия изменения встают в серию, если самого отказа «занят» не было (открытие
 *  просто ещё летело): «занят» — запись вот-вот ляжет, «Сохранить как» пусть подождёт её. */
const OPENING_FAILURE: WriteFailure = { kind: 'busy', cause: 'busy', code: null, message: 'the project of the file was still opening' }

/** QF13 (замечание 2 критика): изменения, ждавшие открытия, — в серии секций открывшегося проекта, по
 *  порядку, поверх прочитанной базы. Ответ — когда их записи кончатся (флаш выхода ждёт его). */
function queueWaitingSectionUpdates(
  aWaiting: ReadonlyMap<string, readonly SectionUpdate[]>,
  aProject: ProjectInfo,
  aPath: string,
  aFailure: WriteFailure | null,
): Promise<void> {
  const fired: Promise<void>[] = []
  for (const [name, updates] of aWaiting) {
    if (updates.length > 0) fired.push(queueSectionUpdates(sections, sectionTargetOf(aProject, name, aPath), updates, aFailure ?? OPENING_FAILURE))
  }
  return Promise.all(fired).then(() => undefined)
}

/** Встать изменениями в серию ключа и выстрелить её сейчас: к недописанному — поверх него; иначе новой
 *  серией, которая сперва читает базу (settleSectionUpdates). */
function queueSectionUpdates(aReg: SectionRegistry, aTarget: SectionTarget, aUpdates: readonly SectionUpdate[], aFailure: WriteFailure): Promise<void> {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const pending = pendingWrites.get(key)
  if (pending !== undefined) {
    const next = applySectionUpdates(pending.value ?? null, aUpdates)
    if (next !== SECTION_UNCHANGED) queueSectionWrite(pending.target, next)
    return Promise.resolve()
  }
  const existing = aReg.retries.get(key)
  if (existing !== undefined) {
    if (existing.updates !== null) {
      existing.updates.push(...aUpdates)
    } else {
      const next = applySectionUpdates(existing.value ?? null, aUpdates)
      if (next !== SECTION_UNCHANGED) existing.value = next
    }
    clearSectionRetryTimer(aReg, existing)
    return fireSectionRetry(aReg, existing)
  }
  const retry: SectionRetry = {
    target: aTarget, value: undefined, updates: [...aUpdates], readers: new Set(), sentSeq: aReg.sendSeq.get(key) ?? 0, since: aReg.clock.now(),
    failures: 0, failure: aFailure, timer: null, reresolve: false, reresolved: false, deferred: false,
  }
  aReg.retries.set(key, retry)
  return fireSectionRetry(aReg, retry)
}

/**
 * QF13 (F-0086): «прочитать — изменить — записать» секции, где неудачное чтение — НЕ «секции нет».
 *
 * Что было. Состояние голосов (use-voice-state.ts) читало секцию через readProjectSectionFor, а та на
 * любой отказ чтения отвечала null — тем же, что «секции нет». Запись тогда собиралась из затравки
 * расписания: цвет и приглушение видимых голосов дамп ещё знал, а записи УДАЛЁННЫХ голосов (NP5.5:
 * их возвращает отмена удаления) пропадали — замер qf13/repro-client.test.ts на этом модуле: после mute
 * при занятом чтении на диске остался только голос 1.
 *
 * Теперь база — записанное значение: недописанное (дебаунс, повтор) или прочитанное с сервера. Чтение не
 * удалось — изменение ждёт базы в серии этой секции (правило QF1, плашка серии): повтор читает секцию и
 * накладывает на неё все ждущие изменения ПО ПОРЯДКУ, потом пишет. Пока ждёт, следующие изменения
 * встают за ним, не читая сервер: значение всё равно неизвестно.
 *
 * Разрешается, как writeProjectSectionNowFor, после ПЕРВОЙ попытки — записи или неудачного чтения: тот,
 * кто ждёт (mute на странице), не должен стоять, пока держатель держит файл; изменение не теряется.
 */
export async function updateProjectSectionNowFor(path: string, name: string, update: SectionUpdate): Promise<void> {
  // QF13 (замечание 2 критика): открытие проекта этого файла ещё не разрешилось (летит или повторяет
  // «занят») — изменение ждёт его, а тот, кто его прислал, — нет. Прежде здесь стоял await открытия, и
  // mute на странице висел, пока держатель держал файл (а trackStateBusy молча глотал следующие клики):
  // замер критика C1 — 133 с без разрешения. Порядок изменений сохраняется: они встают в очередь
  // открытия и на открытии ложатся в серию секции одним списком.
  const opening = unsettledOpenFor(path)
  if (opening !== null) {
    const queue = opening.waiting.get(name) ?? []
    if (!queue.includes(update)) queue.push(update)
    opening.waiting.set(name, queue)
    return
  }
  const project = await getProjectForPath(path, WRITE_PATH)
  if (project === null) {
    return
  }

  const reg = sections
  const target = sectionTargetOf(project, name, path)
  const key = sectionKey(project.id, name)
  let unwritten = unwrittenSectionValue(key)
  if (unwritten === undefined) {
    try {
      // Отказ чтения заводит серию (waitForSectionBase) с её плашкой — свидетель молчит (QF12, п. 8).
      const read = (await projectApi.fetchSection(project.id, name, undefined, SECTION_SERIES_READ)).value ?? null
      // За время чтения у секции могло появиться недописанное — тогда база оно, а не прочитанное.
      unwritten = unwrittenSectionValue(key) ?? { value: read }
    } catch (error) {
      unwritten = unwrittenSectionValue(key)
      if (unwritten === undefined) {
        waitForSectionBase(reg, target, update, error)
        return
      }
    }
  }
  if ('updates' in unwritten) {
    // Базы ещё нет: встать в очередь ждущих изменений.
    const waiting = reg.retries.get(key)
    if (waiting === undefined || waiting.updates === null || waiting.updates.includes(update)) return
    const onlyRead = onlyReads(waiting)
    waiting.updates.push(update)
    // GAF1.1: серия только читала и молчала; теперь в ней есть незаписанная правка — сказать, если пора.
    if (onlyRead && writeRetryNoticeDue(waiting.failure.kind, reg.clock.now() - waiting.since)) {
      setSectionNotice(reg, { kind: waiting.failure.kind, cause: waiting.failure.cause, path: waiting.target.path, code: waiting.failure.code })
    }
    return
  }

  const next = update(unwritten.value ?? null)
  if (next === SECTION_UNCHANGED) {
    return
  }
  const pending = pendingWrites.get(key)
  if (pending !== undefined) {
    clearTimeout(pending.timer)
    pendingWrites.delete(key)
  }
  await sendSection(target, next, false, reg)
}

/** QF13 (F-0086): чтение базы не удалось, а недописанного у ключа нет — изменение заводит серию ключа и
 *  ждёт базы в ней. */
function waitForSectionBase(aReg: SectionRegistry, aTarget: SectionTarget, aUpdate: SectionUpdate, aError: unknown): void {
  const key = sectionKey(aTarget.projectId, aTarget.name)
  const failure = describeWriteFailure(aError)
  console.warn(`[use-project] чтение секции ${aTarget.name} не удалось — изменение ждёт её (${failure.cause}):`, failure.message)
  continueSectionSeries(aReg, aTarget, aError, failure, (aRetry) => {
    aRetry.updates = [...(aRetry.updates ?? []), aUpdate]
    aRetry.value = undefined
    // Отправка, ещё летящая по этому ключу, — не исход серии: её успех ждущих изменений не пишет
    // (noteSectionWritten), а отказ становится их базой (noteSectionFailure).
    aRetry.sentSeq = aReg.sendSeq.get(key) ?? 0
  })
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
