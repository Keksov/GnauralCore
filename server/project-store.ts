// project-store (PR1.1, plan docs/project-store): identity + folder layout for the "Project" entity.
//
// A project is a per-source-file folder under <userDataRoot>/projects/ holding everything the
// editor knows about that file (project.scp.json sections, the undo-log/ commit log; caches stay central, PR-D9).
// Identity (PR-D2): the normalized absolute source path, case-folded like the editor-store write
// locks, hashed to 8 hex chars and prefixed with a sanitized basename slug: <slug>-<hash8>. The
// folder name is deterministic — opening the same file always lands in the same project folder;
// renames/moves of the source are handled via source.path + relink (PR1.3/PR4.1).

import { createHash, randomUUID } from "node:crypto"
import type { Dirent } from "node:fs"
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from "node:path"
import type { ProjectInfo, ProjectSourceInfo } from "./protocol"
// new-project NP2.1: заготовка noname и форма умолчаний нового проекта. Зависимость односторонняя —
// noname-template про стор не знает (см. его шапку), поэтому цикла нет.
import { buildNonameTemplateXml, checkNewProjectDefaults, type NewProjectDefaults } from "./noname-template"
// Type-only (no runtime cycle: version-log-store imports SerialQueues from this module).
import type { VersionLogCommit, VersionLogRefs, VersionLogStore } from "./version-log-store"
// QF3 (F-0067): the ONE name rule of this server — rename, copy and «Создать папку» all ask it.
import { localFolderNameProblem, WINDOWS_FORBIDDEN_NAME_CHARS } from "./local-name-rule"
// QF3 (F-0071): the sandbox write fence (HK_WRITE_FENCE) for the copy and the rename of a document.
import { isInsideWriteFence } from "./write-fence"
import { HOST_PATHS, pathCaseKey, type PathPlatform } from "./path-platform"

export type { ProjectInfo, ProjectSourceInfo } from "./protocol"
export type { NewProjectDefaults } from "./noname-template"

export const PROJECTS_DIR_NAME = "projects"
/** new-project NP-D1: каталог документов пользователя, СОСЕД `projects/` под тем же корнем данных.
 *  Там лежит noname, и туда же «Сохранить как» предлагает сохранять по умолчанию. */
export const DOCUMENTS_DIR_NAME = "documents"
/** NP-D1/NP-D2: файл проекта по умолчанию. Обычный проект по общему правилу — никакого спецслучая
 *  в идентичности, папке и журнале у него нет. */
export const DEFAULT_PROJECT_FILE_NAME = "noname.gnaural"
/** new-project NP2.2: расширение документа проекта. Не украшение — маршруты расписания пускают
 *  только файл, для которого `getAudioFileKind` вернул "gnaural"
 *  (GnauralCore/server/audio-file-utils.ts, `server.ts:2201/:2350`), так что копия с любым другим
 *  расширением была бы проектом, который редактор не сможет открыть. */
export const PROJECT_SOURCE_EXTENSION = ".gnaural"
/** project-temp-files PTF-D1: рабочие копии расписания внутри папки проекта. */
export const TEMP_DIR_NAME = "tmp"
export const PROJECT_FILE_NAME = "project.scp.json"
/** Legacy v3 journal file — dead since undo-legacy-removal; the name survives only for the
 *  import-time sweep of old project folders. */
export const UNDO_FILE_NAME = "undo.json"
/** undo-versioned-log VL3.1: the per-project append-only commit log folder (version-log-store). */
export const UNDO_LOG_DIR_NAME = "undo-log"
/** new-project NP7.5 (NP-D28): куда «Очистить» отодвигает папку проекта, пока переписывает
 *  документ. Каталог С ТОЧКИ внутри `projects/`, а отложенная папка лежит в нём УРОВНЕМ НИЖЕ:
 *  `projects/.reset-trash/<id>.<uuid>/`. Глубина здесь и есть защита. Всё, что ищет проекты, —
 *  listProjects, запасной обход locateProject, а за пределами стора пробы uitest (`project-dir.ts`,
 *  `readProjectsOnDisk` сценария np33, откат корпуса) — читает `projects/<имя>/project.scp.json`
 *  ровно на один уровень. У самого `.reset-trash` такого файла нет никогда, поэтому ни отложенная
 *  папка, ни её уцелевший `project.scp.json` с `source.path` на noname проектом не прочтутся — даже
 *  у того, кто про неё не знает. Отложенную папку рядом, на уровне проектов, те же пробы приняли бы
 *  за проект noname. */
export const RESET_TRASH_DIR_NAME = ".reset-trash"
// JF4.2 (JF-D23): the per-track editor used to keep DRAFT journals in `track-drafts/<name>/`, one
// subfolder per voice, with their own lifecycle so clearing the project history could not wipe
// unapplied drafts. Drafts are gone (journal-first: one document, one journal), and with them the
// directory, the name validation and the `log` parameter that selected them.

/** The project's undo log directory. Pure (no I/O), so the routing rule stays unit-testable. */
export function resolveProjectLogDir(aProjectDir: string): string {
  return join(aProjectDir, UNDO_LOG_DIR_NAME)
}
export const PROJECT_KIND = "SoundCoreProject"

const SLUG_MAX_LENGTH = 40

// Windows-forbidden name chars (the server's one set, local-name-rule.ts — QF3), control chars, and
// whitespace are replaced; checked by char code on purpose — an escape-range regex here would embed
// literal control bytes into this file and make ripgrep treat it as binary (the server.ts NUL-byte trap).
const isReplacedSlugChar = (aChar: string): boolean => {
  return aChar.charCodeAt(0) < 0x20 || WINDOWS_FORBIDDEN_NAME_CHARS.has(aChar) || aChar.trim() === ""
}

export class ProjectStoreError extends Error {
  public readonly status: number

  public constructor(aStatus: number, aMessage: string) {
    super(aMessage)
    this.name = "ProjectStoreError"
    this.status = aStatus
  }
}

export const isProjectStoreError = (aValue: unknown): aValue is ProjectStoreError => {
  return aValue instanceof ProjectStoreError
}

/** Normalized absolute source path (original case preserved — it is stored for display/relink). */
export const normalizeSourcePath = (aSourcePath: string, aPaths: PathPlatform = HOST_PATHS): string => {
  const trimmed = aSourcePath.trim()
  if (trimmed === "") {
    throw new ProjectStoreError(400, "path is required")
  }

  return aPaths.path.resolve(trimmed)
}

/** Identity key — the same normalization the editor store uses for its write locks: case-folded where the
 *  OS's file system is case-insensitive (Windows, macOS), exact on Linux (LMX-D14). */
export const projectIdentityKey = (aSourcePath: string, aPaths: PathPlatform = HOST_PATHS): string => {
  return pathCaseKey(normalizeSourcePath(aSourcePath, aPaths), aPaths)
}

const projectHash8 = (aSourcePath: string): string => {
  return createHash("sha1").update(projectIdentityKey(aSourcePath)).digest("hex").slice(0, 8)
}

/** Human-readable folder-name prefix: the source basename without its extension, Windows-safe.
 *  Lowercased like the identity key — the folder name must not depend on the casing a path
 *  happened to arrive with (the pretty original stays in source.path). */
export const projectSlug = (aSourcePath: string): string => {
  const base = basename(normalizeSourcePath(aSourcePath))
  const extension = extname(base)
  const stem = extension === "" ? base : base.slice(0, base.length - extension.length)
  const sanitized = [...stem.toLowerCase()]
    .map((aChar) => (isReplacedSlugChar(aChar) ? "_" : aChar))
    .join("")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/[._]+$/g, "")

  return sanitized === "" ? "project" : sanitized
}

/** Deterministic project folder name: <slug>-<hash8 of the case-folded absolute source path>. */
export const projectDirName = (aSourcePath: string): string => {
  return `${projectSlug(aSourcePath)}-${projectHash8(aSourcePath)}`
}

/** Absolute path of the project folder for a source file under the given user-data root. */
export const resolveProjectDir = (aUserDataRoot: string, aSourcePath: string): string => {
  return join(resolve(aUserDataRoot), PROJECTS_DIR_NAME, projectDirName(aSourcePath))
}

/** Default user-data root (PR-D6, owner req 8): %LOCALAPPDATA%\<aRootName> on Windows; a dotted
 *  home fallback keeps non-Windows dev environments working.
 *  GCY3.5 (gnauralcity, GCY-D27): the root's NAME is the host's parameter — MindWave passes
 *  `KKSoundCore` (the very literal this function held before, so no migration), Gnauralcity its own.
 *  The fallback is the same name lower-cased behind a dot (`~/.kksoundcore` for MindWave, as before).
 *  A name that is not one folder name is refused loudly rather than turned into some other path. */
export const defaultUserDataRoot = (aRootName: string): string => {
  const rootName = aRootName.trim()
  if (rootName === "" || rootName === "." || rootName === ".." || /[\\/]/.test(rootName)) {
    throw new Error(`defaultUserDataRoot: the user-data root name must be one folder name, got ${JSON.stringify(aRootName)} (GCY-D27)`)
  }
  const localAppData = Bun.env.LOCALAPPDATA
  if (localAppData !== undefined && localAppData.trim() !== "") {
    return join(localAppData, rootName)
  }

  return join(homedir(), `.${rootName.toLowerCase()}`)
}

// --- project.scp.json storage (PR1.2, PR-D4/D7) ---------------------------------------------

export type ProjectSourceFingerprint = ProjectSourceInfo

/** Parsed project.scp.json. Sections are opaque, subsystem-owned JSON (PR-D4); unknown sections
 *  and unknown top-level fields written by a future version are preserved on rewrite. */
export interface ProjectFileData {
  readonly [extra: string]: unknown
  readonly schemaVersion: number
  readonly kind: string
  readonly source: ProjectSourceFingerprint
  readonly createdAt: string
  readonly updatedAt: string
  readonly sections: Record<string, unknown>
}

const PROJECT_SCHEMA_VERSION = 1

const formatFileTimestamp = (aDate: Date): string => {
  const pad = (aValue: number, aWidth: number): string => String(aValue).padStart(aWidth, "0")
  const date = `${aDate.getFullYear()}-${pad(aDate.getMonth() + 1, 2)}-${pad(aDate.getDate(), 2)}`
  const time = `${pad(aDate.getHours(), 2)}-${pad(aDate.getMinutes(), 2)}-${pad(aDate.getSeconds(), 2)}-${pad(aDate.getMilliseconds(), 3)}`
  return `${date}_${time}`
}

const isRecordValue = (aValue: unknown): aValue is Record<string, unknown> => {
  return aValue !== null && typeof aValue === "object" && !Array.isArray(aValue)
}

const isProjectFileData = (aValue: unknown): aValue is ProjectFileData => {
  if (!isRecordValue(aValue)) {
    return false
  }

  return (
    aValue.schemaVersion === PROJECT_SCHEMA_VERSION &&
    aValue.kind === PROJECT_KIND &&
    isRecordValue(aValue.source) &&
    typeof aValue.source.path === "string" &&
    isRecordValue(aValue.sections)
  )
}

/** Fresh in-memory project file for a just-provisioned project. */
export const createProjectFileData = (aSource: ProjectSourceFingerprint): ProjectFileData => {
  const now = new Date().toISOString()

  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    kind: PROJECT_KIND,
    source: aSource,
    createdAt: now,
    updatedAt: now,
    sections: {},
  }
}

const errorCodeOf = (aError: unknown): string =>
  isRecordValue(aError) && typeof aError.code === "string" ? aError.code : ""

/** QF8 (F-0082): отказы чтения, которые значат «файла нет». Всё остальное — файл ЕСТЬ, и решать по
 *  нему «проекта нет» нельзя. */
const FILE_ABSENT_CODES = new Set(["ENOENT", "ENOTDIR"])

/**
 * light-routes-load LRL2.1 (LRL-D3, LRL-D6, F-0148): обращения к диску, которыми список проектов и сведения о
 * проекте (buildInfo) читают папки проектов. Параметр стора (`ProjectStoreOptions.diskAccess`) с умолчанием —
 * настоящими функциями; юнит-замок подставляет свои с задержкой и счётом (не mock.module: модули в bun test
 * общие для файлов). Ошибки — как у настоящих: readdir отсутствующей папки и stat пропавшего файла бросают.
 */
export interface ProjectStoreDiskAccess {
  readonly readFile: (aPath: string) => Promise<string>
  readonly readdir: (aPath: string) => Promise<Dirent[]>
  readonly stat: (aPath: string) => Promise<{ readonly size: number }>
  readonly exists: (aPath: string) => Promise<boolean>
}

const realDiskAccess: ProjectStoreDiskAccess = {
  readFile: (aPath) => readFile(aPath, "utf8"),
  readdir: (aPath) => readdir(aPath, { withFileTypes: true }),
  stat: (aPath) => stat(aPath),
  exists: (aPath) => Bun.file(aPath).exists(),
}

/**
 * LRL2.1 (LRL-D3): сколько обращений к диску одного списка (или одних сведений) идут одновременно. Замер LRL1.1
 * (под рецептом «три рендера A2 + лавина запусков Git Bash», прототип с ограничением 1, 2, 4, 8, 16, три прогона):
 * максимум времени списка при 8 — 113 / 1 812 / 2 541 мс, при 16 — 74 / 2 050 / 4 269 мс, медиана от 8 к 16 почти
 * не падает (5→4, 9→8 мс в двух прогонах из трёх). 8 — наименьшее, при котором время под нагрузкой перестаёт падать.
 * Не подогнанное число: при другом пуле или другой машине — новый замер, а не правка на глаз.
 */
export const PROJECT_DISK_CONCURRENCY = 8

/** Обращения `aDisk`, из которых одновременно идут не больше `aLimit` (общая очередь на все четыре вида). */
const limitDiskAccess = (aDisk: ProjectStoreDiskAccess, aLimit: number): ProjectStoreDiskAccess => {
  let active = 0
  const waiting: (() => void)[] = []
  // Освободившееся место передаётся ожидающему из рук в руки (active не убывает): иначе между освобождением и
  // пробуждением его успел бы занять новый вызов, и одновременно шло бы больше aLimit.
  const limited = <A, R>(aFn: (aArg: A) => Promise<R>) => async (aArg: A): Promise<R> => {
    if (active < aLimit) active += 1
    else await new Promise<void>((aResolve) => waiting.push(aResolve))
    try {
      return await aFn(aArg)
    } finally {
      const next = waiting.shift()
      if (next === undefined) active -= 1
      else next()
    }
  }
  return {
    readFile: limited(aDisk.readFile),
    readdir: limited(aDisk.readdir),
    stat: limited(aDisk.stat),
    exists: limited(aDisk.exists),
  }
}

/**
 * QF8 (F-0082): чтение с тем же ограниченным повтором занятости, что и rename (PROJECT_FILE_RENAME_RETRY_DELAYS_MS).
 * Держатель без общего чтения — антивирус, индексатор, чужая программа — обычно отпускает файл за доли
 * секунды, и чтение просто дожидается его. Дольше 635 мс — отказ с кодом наверх (readJsonFileTolerant).
 */
const readFileRetryingBusy = async (aFilePath: string, aRead: (aPath: string) => Promise<string> = realDiskAccess.readFile): Promise<string> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const text = await aRead(aFilePath)
      if (attempt > 0) {
        console.warn(`[project-store] read of a busy file succeeded on attempt ${attempt + 1}: ${aFilePath}`)
      }
      return text
    } catch (error) {
      const delayMs = PROJECT_FILE_RENAME_RETRY_DELAYS_MS[attempt]
      if (!RENAME_BUSY_CODES.has(errorCodeOf(error)) || delayMs === undefined) {
        throw error
      }
      await Bun.sleep(delayMs)
    }
  }
}

/** QF8 (F-0082): существующий, но нечитаемый файл проекта — с кодом ОС, которым отказало чтение.
 *  QF13 (F-0087): код нужен запасному обходу locateProject — держатель (EBUSY) и запрет доступа
 *  (EPERM/EACCES) значат для него разное, см. там. QF13 (замечание 2 критика): и статус разный —
 *  503 «занят» у держателя, 403 «нет доступа» у запрета (readJsonFileTolerant). */
class ProjectFileUnreadableError extends ProjectStoreError {
  public readonly osCode: string

  public constructor(aStatus: 403 | 503, aOsCode: string, aMessage: string) {
    super(aStatus, aMessage)
    this.osCode = aOsCode
  }
}

/** Отказы чтения, которые значат «нет доступа», а не «держат» (замер QF13: запрет чтения в ACL — EPERM,
 *  держатель без общего чтения — EBUSY). */
const READ_ACCESS_DENIED_CODES = new Set(["EPERM", "EACCES"])

/** QF8 (F-0082): существующий, но нечитаемый файл проекта (503 или, с QF13, 403 из readJsonFileTolerant). */
const isProjectFileUnreadable = (aError: unknown): boolean => aError instanceof ProjectFileUnreadableError

const readJsonFileTolerant = async (
  aDir: string,
  aFileName: string,
  aIsValid: (aValue: unknown) => boolean,
  aRecoverBroken: boolean,
  aRead?: (aPath: string) => Promise<string>,
): Promise<unknown | null> => {
  const filePath = join(aDir, aFileName)
  let text: string

  try {
    text = await readFileRetryingBusy(filePath, aRead)
  } catch (error) {
    // QF8 (F-0082): «файла нет» — ТОЛЬКО когда его нет. До QF8 любой отказ чтения был null, то есть
    // «проекта нет»: держатель без общего чтения (FileShare.None) превращал существующий проект в
    // 404 у getProject/putSection, а у openProject — в «создать заново» с пустыми секциями поверх
    // настоящих. Пока rename поверх занятого файла падал сразу, это почти не стреляло; повтор rename
    // (QF8) дал openProject дождаться ухода держателя и стереть секции — замер критика QF8: 2 из 2.
    // Теперь файл, который есть, но не читается, — отказ «занят» (503 с кодом ОС): ни вызывающий, ни
    // клиент не принимают его за пропавший проект, а клиент повторяет его как «занят» (QF-D1).
    const code = errorCodeOf(error)
    if (FILE_ABSENT_CODES.has(code)) {
      return null
    }
    // QF13 (замечание 2 критика QF13): запрет чтения (ACL) — НЕ «занят». Прежде он тоже уходил 503 «held by
    // another process», клиент узнавал в нём занятость и повторял открытие проекта вечно (раз в 5 с плюс
    // 635 мс повтора здесь) с ложной плашкой «занят другой программой, повторяю», а mute/цвет этого файла
    // стояли — замер критика C1: 31 открытие за 133 с. Держателя здесь нет, и сам отказ не пройдёт:
    // 403 «нет доступа» с кодом — клиент говорит об этом один раз и не повторяет (кода «занят» у 403 нет,
    // write-retry.ts describeWriteFailure). Код — тот же, что у запасного обхода (readLocateCandidate).
    if (READ_ACCESS_DENIED_CODES.has(code)) {
      throw new ProjectFileUnreadableError(403, code, `${aFileName} cannot be read — no access (${code}): ${filePath}`)
    }
    throw new ProjectFileUnreadableError(503, code, `${aFileName} cannot be read — held by another process (${code || "unknown"}); retry: ${filePath}`)
  }

  try {
    const parsed = JSON.parse(text) as unknown
    if (aIsValid(parsed)) {
      return parsed
    }
  } catch {
    // fall through to the broken-file recovery below
  }

  if (!aRecoverBroken) {
    return null
  }

  const brokenPath = `${filePath}.broken-${formatFileTimestamp(new Date())}`
  await rename(filePath, brokenPath).catch(() => undefined)
  console.error(`[project-store] Corrupt ${aFileName} moved aside: ${brokenPath}`)
  return null
}

/** QF8 (F-0073): паузы повтора `rename` поверх `project.scp.json`, отказавшего занятостью. Сумма —
 *  635 мс, восемь попыток. Почему повтор, а не чтение в очереди проекта, и откуда числа — у
 *  renameOverBusyTarget ниже. */
export const PROJECT_FILE_RENAME_RETRY_DELAYS_MS: readonly number[] = [5, 10, 20, 40, 80, 160, 320]

/** Коды, которыми Windows отвечает на `rename` поверх ЗАНЯТОГО файла (замер QF1, bun 1.3.13): любой
 *  открытый хэндл на цель — EPERM, временный файл держат без FILE_SHARE_DELETE — EBUSY; EACCES — тот
 *  же отказ доступа в другой обёртке. ENOTEMPTY из BUSY_ERROR_CODES здесь не нужен: он про папки. */
const RENAME_BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"])

/**
 * QF8 (F-0073): `rename` временного файла поверх цели с ОГРАНИЧЕННЫМ повтором занятости.
 *
 * Что было. Запись секции отвечала 500 «EPERM rename …project.scp.json.tmp-…» (3 из 22 прогонов
 * np34, QF4), и клиент терял секцию молча. Причина — тот же класс, что F-0070: на Windows `rename`
 * поверх файла отказывает, пока цель открыта КЕМ УГОДНО, хоть на чтение. А читают `project.scp.json`
 * постоянно и вне очереди проекта: getProject — им резолвит проект КАЖДАЯ дописка журнала и тень,
 * getSection и openProject — каждый рендер (voiceState, resolveTempDir), listProjects и запасной
 * обход locateProject — файлы ВСЕХ проектов. Снаружи его читают пробы, антивирус, индексатор.
 *
 * Почему повтор, а не чтения в очереди проекта (замер qf8/repro-server.ts на этом файле, 2026-10-06,
 * настоящий стор, секция ~50 КБ, по три putSection разом, как на переключении файла):
 *   * чтения этого же процесса в цикле (getProject) — EPERM у 45 из 300 и 40 из 300 записей;
 *   * ВНЕШНИЙ процесс читает файл в цикле — EPERM у 199 из 300: очередь проекта его не видит и
 *     не может видеть, а значит чтение в очереди убрало бы только часть столкновений;
 *   * перевести в очередь пришлось бы и чтения ЧУЖИХ проектов (listProjects, обход locateProject), и
 *     чтения, которые уже стоят внутри очередей (rename/copy берут по две) — вложенный запуск того же
 *     ключа у SerialQueues это вечный дедлок.
 * Повтор лечит всех держателей разом: держатель на чтение отпускает файл за доли миллисекунды (одно
 * readFile), и уже следующая попытка проходит. Тот же замер после правки: чтения этого процесса —
 * 0 отказов из 1200 записей (159 прошли со 2-6 попытки); внешний читатель в непрерывном цикле — 1
 * отказ из 1200 (остальные со 2-8 попытки) — и этот единственный уже забота клиента.
 *
 * Повтор — ВНУТРИ очереди проекта (стор зовёт writeProjectFile только из неё): следующая запись того же
 * проекта не обгонит эту, а записывается ровно снятое в очереди содержимое. Бюджет ограничен:
 * держатель, переживший 635 мс, — это уже программа, держащая файл открытым, и о нём говорит клиент
 * (повторы с растущей паузой и плашка, QF-D1); прежний отказ доезжает до него как был — 500 с кодом.
 *
 * QF8 (замечание 9 критика) — цель «только для чтения» отвечает тем же EPERM, но не пройдёт НИКОГДА:
 * повторять её незачем, а «занят другой программой» — неправда. Различает её stat (нет бита записи —
 * тот же приём, что у документа в QF1, gnaural-editor-store.ts readOnlyRefusal): сразу 403 с фразой
 * «read-only», и клиент называет причину «только для чтения» и повторяет редко.
 */
export const renameOverBusyTarget = async (
  aFromPath: string,
  aToPath: string,
  aDelaysMs: readonly number[] = PROJECT_FILE_RENAME_RETRY_DELAYS_MS,
): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(aFromPath, aToPath)
      if (attempt > 0) {
        console.warn(`[project-store] rename over a busy file succeeded on attempt ${attempt + 1}: ${aToPath}`)
      }
      return
    } catch (error) {
      const code = errorCodeOf(error)
      if (attempt === 0 && (code === "EPERM" || code === "EACCES")) {
        const mode = await stat(aToPath).then((aStat) => aStat.mode, () => null)
        if (mode !== null && (mode & 0o200) === 0) {
          throw new ProjectStoreError(403, `${basename(aToPath)} is read-only — clear the read-only attribute to save (${code})`)
        }
      }
      const delayMs = aDelaysMs[attempt]
      if (!RENAME_BUSY_CODES.has(code) || delayMs === undefined) {
        if (RENAME_BUSY_CODES.has(code)) {
          console.warn(`[project-store] rename over a busy file gave up after ${attempt + 1} attempts (${code}): ${aToPath}`)
        }
        throw error
      }
      await Bun.sleep(delayMs)
    }
  }
}

const writeJsonFileAtomic = async (aDir: string, aFileName: string, aValue: unknown): Promise<void> => {
  await mkdir(aDir, { recursive: true })
  const filePath = join(aDir, aFileName)
  const tempFilePath = join(aDir, `.${aFileName}.tmp-${randomUUID()}`)

  try {
    try {
      await Bun.write(tempFilePath, `${JSON.stringify(aValue, null, 2)}\n`)
    } catch (error) {
      // QF8 (замечание 9 критика), как у документа в QF1: временный файл — НОВОЕ имя с uuid, держать
      // его некому; EPERM/EACCES здесь — нет прав писать в папку проекта. Повтором не лечится.
      const code = errorCodeOf(error)
      if (code === "EPERM" || code === "EACCES") {
        throw new ProjectStoreError(403, `No write permission in the project folder of ${aFileName} (${code})`)
      }
      throw error
    }
    await renameOverBusyTarget(tempFilePath, filePath)
  } finally {
    await rm(tempFilePath, { force: true }).catch(() => {
      // Ignore temp cleanup failures.
    })
  }
}

/** Tolerant read (PR-D4): missing file -> null; unparsable/foreign content is moved aside to
 *  project.scp.json.broken-<ts> (never silently destroyed) and null is returned so the caller
 *  restarts with a fresh file. Pass aRecoverBroken=false for read-only flows (listing) that must
 *  not touch other projects' files.
 *  QF8 (F-0082): a file that EXISTS but cannot be read (held without share-read past the retry
 *  window, no access) is NOT null — it throws ProjectStoreError(503) so no caller mistakes it for a
 *  missing project. Callers that scan many projects skip such a folder (readProjectFileOrSkip).
 *  QF13: no access (EPERM/EACCES, an ACL deny) is 403, not 503 — it is not a holder and never clears. */
export const readProjectFile = async (
  aProjectDir: string,
  aRecoverBroken = true,
  aRead?: (aPath: string) => Promise<string>,
): Promise<ProjectFileData | null> => {
  const parsed = await readJsonFileTolerant(aProjectDir, PROJECT_FILE_NAME, isProjectFileData, aRecoverBroken, aRead)
  if (parsed === null) {
    return null
  }

  const data = parsed as ProjectFileData
  return { ...data, sections: { ...data.sections } }
}

/** QF8 (F-0082): для списка проектов (listProjects). Нечитаемый чужой файл не имеет права сорвать
 *  список — обход его просто пропускает. Запасной поиск locateProject так НЕ делает (QF13, F-0087):
 *  там пропуск занятого кандидата и есть решение «проекта нет» — см. readLocateCandidate. */
const readProjectFileOrSkip = async (aProjectDir: string, aRead?: (aPath: string) => Promise<string>): Promise<ProjectFileData | null> => {
  try {
    return await readProjectFile(aProjectDir, false, aRead)
  } catch (error) {
    if (!isProjectFileUnreadable(error)) throw error
    console.warn(`[project-store] skipping an unreadable project file: ${String((error as Error).message)}`)
    return null
  }
}

/**
 * QF13 (F-0087): одна папка запасного обхода locateProject — её проект, «проекта нет» или `"held"`.
 *
 * Что было. Обход пропускал нечитаемый кандидат (readProjectFileOrSkip) и, никого не найдя, отвечал
 * «проекта нет» — а openProject на это заводил НОВЫЙ проект под хэшем нового пути. Если пропущенным
 * был ПЕРЕПРИВЯЗАННЫЙ проект этого же документа (папка названа по старому пути, а `source.path` —
 * новый), появлялся дубликат: следующие открытия находили его первичным поиском, а журнал и секции
 * настоящего оставались сиротой в списке (замер qf13/repro-f0087.ts, настоящий стор, держатель
 * FileShare.None 2 с: `opened id=new-… sameAsRelinked=false`, папок две, и после ухода держателя — та
 * же новая).
 *
 * `"held"` — файл есть, но его держат без общего чтения (EBUSY, уже после 635 мс повтора чтения): чей
 * это проект, сейчас не узнать, и решать «проекта нет» нельзя — locateProject отвечает 503 «занят»,
 * клиент повторяет открытие (QF13, F-0085). Отказ ДОСТУПА (EPERM/EACCES — запрет чтения в ACL, замер
 * NP7.5: право `D` даёт на чтении EPERM) — не держатель, он не пройдёт сам: такой кандидат по-прежнему
 * пропускается, иначе одна испорченная чужая папка навсегда запретила бы открывать новые файлы.
 */
const readLocateCandidate = async (aProjectDir: string): Promise<ProjectFileData | null | "held"> => {
  try {
    return await readProjectFile(aProjectDir, false)
  } catch (error) {
    if (!isProjectFileUnreadable(error)) throw error
    if (error instanceof ProjectFileUnreadableError && error.osCode === "EBUSY") return "held"
    console.warn(`[project-store] skipping an unreadable project file: ${String((error as Error).message)}`)
    return null
  }
}

/** QF8 (F-0082): «здесь проект?» — для решения, где лежат рабочие копии рендера. Нечитаемый файл —
 *  тоже проект: файл есть, просто сейчас занят. */
const projectFilePresent = async (aProjectDir: string): Promise<boolean> => {
  try {
    return (await readProjectFile(aProjectDir, false)) !== null
  } catch (error) {
    if (isProjectFileUnreadable(error)) return true
    throw error
  }
}

/** Atomic write (PR-D4): pretty JSON into a dot-temp file in the same dir, then rename over. */
export const writeProjectFile = async (aProjectDir: string, aData: ProjectFileData): Promise<void> => {
  await writeJsonFileAtomic(aProjectDir, PROJECT_FILE_NAME, aData)
}

/** new-project NP2.1: атомарная запись ТЕКСТОВОГО файла — та же пара temp + rename, что у
 *  writeJsonFileAtomic, только для документа `.gnaural` (половины заготовки на диске не бывает).
 *  Имя временного файла начинается с точки, как у атомарного сохранения редактора
 *  (`.<name>.gnaural.tmp-…`): это и его форма, и защита F-0011 — такой файл не станет проектом,
 *  даже если переживёт падение процесса между записью и переименованием. */
export const writeTextFileAtomic = async (aFilePath: string, aText: string): Promise<void> => {
  const dir = dirname(aFilePath)
  await mkdir(dir, { recursive: true })
  const tempFilePath = join(dir, `.${basename(aFilePath)}.tmp-${randomUUID()}`)

  try {
    await Bun.write(tempFilePath, aText)
    await rename(tempFilePath, aFilePath)
  } finally {
    await rm(tempFilePath, { force: true }).catch(() => {
      // Ignore temp cleanup failures.
    })
  }
}

/** Есть ли ЧТО-НИБУДЬ по этому пути — файл, папка, что угодно. `Bun.file().exists()` здесь не
 *  годится: он отвечает про файл, а папка на месте документа ломает копию ровно так же. */
const pathExists = async (aPath: string): Promise<boolean> => {
  try {
    await stat(aPath)
    return true
  } catch {
    return false
  }
}

/** new-project NP2.2 (NP-D4): копия документа тем же атомарным приёмом, что и writeTextFileAtomic, —
 *  `copyFile` во временный файл С ТОЧКИ в каталоге назначения и `rename` поверх. Половины документа
 *  на диске не бывает, а точка в имени — защита F-0011: переживший падение огрызок не станет
 *  проектом. Именно `copyFile`, а НЕ `fs.cp`/`fs.cpSync`: на Windows они портят не-ASCII путь
 *  (память проекта fpc-rtl-filesystem-codepage), а «Сохранить как» в «Документы» — ровно такой. */
const copyFileAtomic = async (aFromPath: string, aToPath: string): Promise<void> => {
  const dir = dirname(aToPath)
  await mkdir(dir, { recursive: true })
  const tempFilePath = join(dir, `.${basename(aToPath)}.tmp-${randomUUID()}`)

  try {
    await copyFile(aFromPath, tempFilePath)
    // Окно между проверкой коллизии у вызывающего и этим `rename` узкое, но не нулевое, а `rename`
    // МОЛЧА перезаписывает чужой файл. Сверяемся ещё раз вплотную к нему: «Сохранить как» не имеет
    // права потерять чужие данные, и цена вопроса — один stat.
    if (await pathExists(aToPath)) {
      throw new ProjectStoreError(409, `Cannot save a copy: a file already exists at ${aToPath}`)
    }
    await rename(tempFilePath, aToPath)
  } finally {
    await rm(tempFilePath, { force: true }).catch(() => {
      // Ignore temp cleanup failures.
    })
  }
}

/** NP2.1/NP-D3: чужой держатель файла или папки. На Windows живой хэндл (движок играет расписание,
 *  проводник открыл папку) даёт EBUSY/EPERM/EACCES на rm и rename. Это не 500: состояние осталось
 *  прежним и целым, а клиенту есть что сделать — остановить сессию (NP3.3) и повторить. */
const BUSY_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"])

const rethrowAsBusyConflict = (aError: unknown, aWhat: string): never => {
  const code = isRecordValue(aError) && typeof aError.code === "string" ? aError.code : ""
  if (BUSY_ERROR_CODES.has(code)) {
    throw new ProjectStoreError(409, `${aWhat} is held by another process (${code}) — stop playback and retry`)
  }

  throw aError
}

/** new-project NP2.3 (NP-D5): переименование не имеет права сменить том. `fs.rename` между томами
 *  даёт EXDEV, и подменять его копированием мы не станем: копия — отдельная ручка со своими
 *  правилами (NP-D4), а «переименовал, а получилась копия» владельцу никто не обещал.
 *
 *  Том сравнивается по КОРНЮ пути (`path.parse(...).root`), а не через `realpath`: асинхронный
 *  `fs.realpath("D:\\")` на Windows возвращает "D:" — без разделителя, — и любое сравнение по нему
 *  разъезжается (память проекта async-realpath-strips-drive-root-sep). Регистр буквы диска не
 *  значит ничего: `C:\` и `c:\` — один том. */
export const assertSameVolume = (aFromPath: string, aToPath: string): void => {
  const fromRoot = parse(resolve(aFromPath)).root.toLowerCase()
  const toRoot = parse(resolve(aToPath)).root.toLowerCase()

  if (fromRoot !== toRoot) {
    throw new ProjectStoreError(
      409,
      `Cannot rename across volumes (EXDEV): ${fromRoot} -> ${toRoot} — a different volume needs a copy, not a rename`,
    )
  }
}

/** NP2.3: отказы самого `fs.rename`, которым нельзя стать пятисоткой. EXDEV сюда доезжает только
 *  сюрпризом ОС (junction, уводящий каталог на другой том): по построению нового пути — то же имя
 *  в том же каталоге — проверка assertSameVolume выше сработать не может, но звучать отказ обязан
 *  одинаково с ней. Всё остальное — занятость (EBUSY/EPERM/EACCES/ENOTEMPTY), общий 409. */
export const mapRenameError = (aError: unknown, aWhat: string): never => {
  const code = isRecordValue(aError) && typeof aError.code === "string" ? aError.code : ""
  if (code === "EXDEV") {
    throw new ProjectStoreError(
      409,
      `Cannot rename ${aWhat} across volumes (EXDEV) — a different volume needs a copy, not a rename`,
    )
  }

  return rethrowAsBusyConflict(aError, aWhat)
}

// --- NP7.5 (NP-D28): отложенная папка «Очистить» -------------------------------------------------

const resetTrashDir = (aProjectsRoot: string): string => join(aProjectsRoot, RESET_TRASH_DIR_NAME)

const RESET_TOMBSTONE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Имя отложенной папки проекта — `<id>.<uuid>`. uuid делает каждое «Очистить» своим: повтор после
 *  неудачи не споткнётся об остаток предыдущего. */
const resetTombstoneName = (aProjectId: string): string => `${aProjectId}.${randomUUID()}`

/** Отложенная папка ИМЕННО этого проекта. Хвост сверяется целиком, а не префиксом: id сам может
 *  содержать точку (`a-12345678.b-87654321` — законный id со слагом `a-12345678.b`), и префикс
 *  `a-12345678.` задел бы чужое. */
const isResetTombstoneOf = (aName: string, aProjectId: string): boolean => {
  return aName.startsWith(`${aProjectId}.`) && RESET_TOMBSTONE_UUID.test(aName.slice(aProjectId.length + 1))
}

/** Пустой `.reset-trash` не оставляем: пробы uitest и откат корпуса считают записи `projects/`
 *  поштучно, и лишний каталог стал бы «проектом» в их счёте. Непустой (остаток неудачного удаления)
 *  `rmdir` не тронет — ENOTEMPTY глотается намеренно. */
const removeResetTrashIfEmpty = async (aProjectsRoot: string): Promise<void> => {
  await rmdir(resetTrashDir(aProjectsRoot)).catch(() => undefined)
}

/** Подобрать остатки прошлых «Очистить» этого проекта. Отложенная папка — мусор ПО ПОСТРОЕНИЮ: в ней
 *  лежит история, которую владелец велел стереть, и стор её обратно журналом не сделает никогда (см.
 *  resetDefaultProject). Удаление — по возможности: тот же держатель, что сорвал его в прошлый раз,
 *  может жить и сейчас, и отказ здесь не повод ронять ни старт программы, ни следующий сброс.
 *  Зовётся ТОЛЬКО из очереди проекта `aProjectId` — поэтому не может снести отложенную папку, которую
 *  параллельный сброс того же проекта ещё собирается вернуть на место. */
const sweepResetTombstones = async (aProjectsRoot: string, aProjectId: string): Promise<void> => {
  const trashDir = resetTrashDir(aProjectsRoot)
  const names = await readdir(trashDir).catch(() => [] as string[])

  for (const name of names) {
    if (!isResetTombstoneOf(name, aProjectId)) {
      continue
    }

    await rm(join(trashDir, name), { recursive: true, force: true }).catch((aError: unknown) => {
      console.warn(`[project-store] reset leftover not removed yet (${String(aError)}): ${join(trashDir, name)}`)
    })
  }

  await removeResetTrashIfEmpty(aProjectsRoot)
}

/** NP2.3 (NP-D5): форма НОВОГО ИМЕНИ документа. Именно имени, а не пути, — ручка переименовывает
 *  файл НА МЕСТЕ; переезд в другой каталог — это «Сохранить как» (NP-D4), у него свои правила и
 *  своя ручка. Расширение здесь ТРЕБУЕТСЯ, а не дописывается: у копии оно требуется
 *  (`requireCopyTargetPath`), и два разных правила на один и тот же вопрос «как называется документ
 *  проекта» разъехались бы при первой же правке. Дописать `.gnaural` к тому, что набрал владелец, —
 *  работа клиента (NP2.4), там же, где он предлагает старое имя без расширения. */
const requireRenameFileName = (aNewName: string): string => {
  if (aNewName.trim() === "") {
    throw new ProjectStoreError(400, "newName is required")
  }

  // Разделитель молча увёл бы документ из его каталога — вместе с ним «переименование» стало бы
  // перемещением, которого ни владелец, ни NP-D5 не просили.
  if (aNewName.includes("/") || aNewName.includes("\\") || basename(aNewName) !== aNewName) {
    throw new ProjectStoreError(400, `newName must be a file name, not a path: ${aNewName}`)
  }

  if (aNewName.includes("..")) {
    throw new ProjectStoreError(400, `newName must not contain "..": ${aNewName}`)
  }

  // F-0011: имя с точки — служебный файл, а не документ; openProject такой откажется открыть, то
  // есть переименование туда было бы переименованием в никуда.
  if (aNewName.startsWith(".")) {
    throw new ProjectStoreError(400, `Temporary or hidden files cannot be a project document: ${aNewName}`)
  }

  // QF3 (F-0067): годность ИМЕНИ — одним правилом сервера (local-name-rule.ts), тем же, которым
  // судят «Сохранить как» и «Создать папку». Своих копий набора символов, хвостовых точки и пробела
  // (Windows их молча срезает — на диске было бы не то имя, что в `source.path`) и предела 255 здесь
  // больше нет: до QF3 их копии отвергали «a?b», но пропускали «CON.gnaural». Проверка идёт ДО
  // расширения, чтобы «имя.gnaural.» назвало хвостовую точку, а не расширение.
  const problem = localFolderNameProblem(aNewName)
  if (problem !== null) {
    throw new ProjectStoreError(400, `newName is not a legal file name: ${problem}`)
  }

  if (extname(aNewName).toLowerCase() !== PROJECT_SOURCE_EXTENSION) {
    throw new ProjectStoreError(400, `A project document must be a ${PROJECT_SOURCE_EXTENSION} file: ${aNewName}`)
  }

  return aNewName
}

/** new-project NP2.2 (NP-D4 + NP-D1): форма пути назначения копии. Каталог по умолчанию
 *  (`documents/`) предлагает КЛИЕНТ — сервер принимает любой абсолютный путь и своего не
 *  подставляет, поэтому все проверки здесь — про сам путь. */
const requireCopyTargetPath = (aTargetPath: string): string => {
  const trimmed = aTargetPath.trim()
  // Относительный путь резолвился бы по cwd СЕРВЕРА — это не то место, куда владелец сохраняет.
  if (trimmed === "" || !isAbsolute(trimmed)) {
    throw new ProjectStoreError(400, "targetPath must be an absolute path")
  }

  const normalized = normalizeSourcePath(trimmed)
  const name = basename(normalized)
  // F-0011: имя с точки — служебный файл, а не документ; openProject такой откажется открыть, то
  // есть копия туда была бы копией в никуда.
  if (name.startsWith(".")) {
    throw new ProjectStoreError(400, `Temporary or hidden files cannot be a project copy: ${name}`)
  }

  if (extname(name).toLowerCase() !== PROJECT_SOURCE_EXTENSION) {
    throw new ProjectStoreError(400, `A project copy must be a ${PROJECT_SOURCE_EXTENSION} file: ${name}`)
  }

  // QF3 (F-0067): имя копии И КАЖДАЯ папка пути — по общему правилу имени Windows, тому самому,
  // которым судят «Переименовать» (requireRenameFileName) и «Создать папку» (`localFolderNameProblem`).
  // Папки — потому что копия их СОЗДАЁТ: copyFileAtomic зовёт mkdir recursive, и он, замерено пробой
  // QF3, создаёт «CON» и «папка.» буквально. А запрещённый символ в имени («a:b.gnaural» — поток
  // NTFS) без этой проверки доезжал до rename голым EINVAL и оставлял на диске файл «.a».
  const root = parse(normalized).root
  for (const segment of normalized.slice(root.length).split(sep)) {
    const problem = segment === "" ? null : localFolderNameProblem(segment)
    if (problem !== null) {
      throw new ProjectStoreError(400, `targetPath is not a legal path: ${problem} (${segment})`)
    }
  }

  return normalized
}

/** NP2.2: остальное содержимое папки проекта — файлами, как есть. Не копируется ровно четыре вещи:
 *  `project.scp.json` (его пишет writeProjectFile, и уже с НОВЫМ source), `undo-log/` (журнал
 *  переносит `versionLog.importLog`: сырое копирование `seg-*.jsonl` шло бы мимо очереди стора и
 *  могло схватить полузаписанный сегмент), `tmp/` (рабочие копии ОДНОГО рендера, PTF-D1 — их
 *  пересоздаст первый же рендер копии) и имена с точки (временные файлы атомарных записей, F-0011).
 *
 *  Остальное едет — и это не «до кучи»: главный здесь `schedule-shadow.json` (SM-D6). Тень держит
 *  идентификаторы точек, а документ копии побайтово тот же, значит её `sourceHash` сходится и копия
 *  продолжает ТУ ЖЕ работу (NP-D4), а не перечеканивает точки заново (F-0003) — иначе перенесённый
 *  журнал ссылался бы на идентификаторы, которых в копии больше нет. */
const copyProjectExtras = async (aFromDir: string, aToDir: string): Promise<void> => {
  const skipped = new Set<string>([PROJECT_FILE_NAME, UNDO_LOG_DIR_NAME, TEMP_DIR_NAME])

  for (const entry of await readdir(aFromDir, { withFileTypes: true })) {
    if (skipped.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) {
      continue
    }

    const from = join(aFromDir, entry.name)
    const to = join(aToDir, entry.name)
    if (entry.isDirectory()) {
      await copyDirRecursive(from, to)
    } else if (entry.isFile()) {
      await copyFile(from, to)
    }
  }
}

/** NP-D16: сервер умолчаний не знает — присланное либо проходит проверку формы, либо это 400.
 *  Сообщение готовит noname-template (чистая функция), статус приклеивает стор. */
const requireNewProjectDefaults = (aDefaults: unknown): NewProjectDefaults => {
  const checked = checkNewProjectDefaults(aDefaults)
  if (!checked.ok) {
    throw new ProjectStoreError(400, checked.message)
  }

  return checked.defaults
}

/** Per-key sequential task queues (PR-D7) — the editor-store withFileLock pattern, keyed by
 *  project id: writes to one project never interleave, different projects proceed in parallel. */
export class SerialQueues {
  private readonly queues = new Map<string, Promise<void>>()

  public async run<T>(aKey: string, aAction: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(aKey) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(aAction)
    const queueTail = next.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(aKey, queueTail)

    try {
      return await next
    } finally {
      if (this.queues.get(aKey) === queueTail) {
        this.queues.delete(aKey)
      }
    }
  }
}

// --- ProjectStore service (PR1.3, PR-D5) ------------------------------------------------------

export interface ProjectStoreOptions {
  readonly resolveUserDataRoot: () => string | Promise<string>
  /** undo-versioned-log VL4.4: the SHARED version-log store (one instance per process — its
   *  per-dir caches and write queues must not be duplicated). Powers the export/import bundle;
   *  when absent, bundles carry undoLog: null. */
  readonly versionLog?: VersionLogStore
  /** QF3 (F-0071): забор песочницы uitest (HK_WRITE_FENCE). Задан — документ проекта пишется только
   *  внутри него: копия ложится внутрь, переименовывается только лежащий внутри; вне — 403 ДО первой
   *  записи. Не задан или пуст — забора нет (обычная работа), поведение прежнее. Папки проектов в
   *  корне пользовательских данных стор забором НЕ судит — держится это на том, что сам корень за
   *  забор не уводится: в песочнице он по умолчанию в `<песочница>\localappdata`, а сменить его
   *  можно только внутрь забора (PATCH /api/project-settings, userDataRootFenceProblem в
   *  write-fence.ts). */
  readonly writeFenceRoot?: string
  /** LRL2.1 (LRL-D6): обращения к диску списка проектов и сведений о проекте; по умолчанию — настоящие. */
  readonly diskAccess?: ProjectStoreDiskAccess
}

export interface ProjectStore {
  openProject(aSourcePath: string): Promise<ProjectInfo>
  /** PTF1.2: папка рабочих копий расписания для исходника — `<папка проекта>/tmp`; null, если проекта
   *  ещё нет (PTF-D1). Реализация с PTF1.2 (2026-08-11) жила только в классе: server.ts и юниты звали метод
   *  мимо интерфейса, и заметить это было некому — серверный код до QF14 (F-0089) на типы не
   *  проверялся. */
  resolveTempDir(aSourcePath: string): Promise<string | null>
  getProject(aProjectId: string): Promise<ProjectInfo | null>
  listProjects(): Promise<readonly ProjectInfo[]>
  getSection(aProjectId: string, aSectionName: string): Promise<unknown>
  putSection(aProjectId: string, aSectionName: string, aValue: unknown): Promise<ProjectInfo>
  /**
   * ui-profiles UIP2.2: каждый проект (или один `aProjectId`) и те из секций `aNames`, что у него есть. `unread` —
   * сколько проектов прочесть не удалось: файл занят, закрыт, испорчен или (у названного) его нет.
   */
  readOwnSections(aNames: readonly string[], aProjectId?: string): Promise<ProjectSectionsReading>
  /**
   * ui-profiles UIP2.2 (C18): заменить названные секции разом (null — убрать), не трогая `updatedAt`: это не работа над
   * проектом, и порядок недавних от неё не меняется. Испорченный файл не отодвигается — отказ 404.
   */
  swapSections(aProjectId: string, aNext: Readonly<Record<string, unknown>>): Promise<void>
  deleteProject(aProjectId: string): Promise<void>
  relinkProject(aProjectId: string, aNewSourcePath: string): Promise<ProjectInfo>
  exportProject(aProjectId: string): Promise<ProjectExportBundle>
  importProject(aBundle: unknown, aOverwrite: boolean): Promise<ProjectInfo>
  /** new-project NP-D2: проект по умолчанию — создать из заготовки, если файла нет, и открыть.
   *  Умолчания приходят НЕПРОВЕРЕННЫМИ (`unknown`): тело запроса разбирает стор, а не маршрут, —
   *  иначе у каждого следующего вызывающего была бы своя проверка и свой 400. */
  createDefaultProject(aDefaults: unknown): Promise<DefaultProjectResult>
  /** NP-D3 «Очистить»: снести папку проекта вместе с журналом, переписать файл заготовкой и
   *  открыть заново. Путь и id те же — это тот же проект, у которого больше нет истории.
   *  NP-D28: всё или ничего — отказ оставляет на диске и документ, и журнал ровно прежними. */
  resetDefaultProject(aDefaults: unknown): Promise<DefaultProjectResetResult>
  /** NP-D4 «Сохранить как»: копия документа И папки проекта под новым путём. Работа продолжается
   *  в копии — её открывает клиент по возвращённому `path`; исходный проект не меняется ни байтом,
   *  а любая коллизия имени (файл или папка проекта) — отказ 409 ДО первой записи на диск. */
  copyProject(aProjectId: string, aTargetPath: string): Promise<ProjectCopyResult>
  /** NP-D5 «Переименовать»: документ И папка проекта переезжают под новое имя ОДНОЙ операцией.
   *  Это ТОТ ЖЕ проект — `createdAt`, секции, тень и журнал остаются его, — но идентичность
   *  считается от пути, поэтому меняются и id, и имя папки (`<slug'>-<hash8'>`). Всё, что держит
   *  старый путь на стороне сервера (сессия движка, вотчер расписания, очередь записей
   *  редактора), отпускает его в `aHooks.beforeRename` — до первого `fs.rename`. */
  renameProject(aProjectId: string, aNewName: string, aHooks?: ProjectRenameHooks): Promise<ProjectRenameResult>
}

export interface ProjectSectionsReading {
  readonly projects: readonly { readonly id: string; readonly sourcePath: string; readonly sections: Readonly<Record<string, unknown>> }[]
  readonly unread: number
}

export interface DefaultProjectResult {
  /** Абсолютный путь `<userDataRoot>/documents/noname.gnaural` — его клиент открывает через
   *  `useAudioFileSelection.selectExternalPath` (NP-D2). */
  readonly path: string
  readonly project: ProjectInfo
  /** true — файла не было и он создан из заготовки; false — уже лежал, и его НЕ тронули. */
  readonly created: boolean
}

export interface DefaultProjectResetResult {
  readonly path: string
  readonly project: ProjectInfo
}

/** NP2.2 (NP-D18): тип ответа `copy` живёт ЗДЕСЬ, а не в `SharedPasCore/ts/protocol.ts`, — как
 *  `DefaultProjectResult` у NP2.1: разделяемым он станет тогда, когда его начнёт читать Pascal. */
export interface ProjectCopyResult {
  /** Абсолютный путь НОВОГО документа — его клиент открывает штатным `selectExternalPath`. */
  readonly path: string
  /** Проект копии: новый id `<slug'>-<hash8'>`, своя папка, перенесённые секции и журнал. */
  readonly project: ProjectInfo
}

/** NP2.3 (NP-D18): тип ответа `rename` живёт ЗДЕСЬ, рядом с `ProjectCopyResult`, а не в
 *  `SharedPasCore/ts/protocol.ts`: разделяемым он станет тогда, когда его начнёт читать Pascal. */
export interface ProjectRenameResult {
  /** Абсолютный путь ПЕРЕИМЕНОВАННОГО документа — его клиент переоткрывает штатным
   *  `selectExternalPath`, и это пересоздаёт сессию движка, вотчеры и SpectrogramSession (NP-D5). */
  readonly path: string
  /** Тот же проект под новой идентичностью: новый id, новая папка, прежние `createdAt` и секции. */
  readonly project: ProjectInfo
}

/** NP2.3 (NP-D5, шаги 1-2): стор не знает ни про сессию движка, ни про вотчер расписания, ни про
 *  редакторский стор — он живёт и в юнитах, и без сервера. Поэтому «отпустить старый путь» он
 *  получает одним хуком от того, у кого эти подсистемы есть. Вызывается РОВНО ОДИН РАЗ и строго до
 *  первого `fs.rename`, уже внутри очереди проекта: между хуком и переименованием чужой записи в
 *  этот проект не случится. Очередь СВОЕГО стора журналов (`versionLog.quiesce`) стор дренирует
 *  сам, сразу после хука. */
export interface ProjectRenameHooks {
  readonly beforeRename?: (aOldSourcePath: string) => Promise<void>
}

export interface ProjectUndoLogBundle {
  readonly commits: readonly VersionLogCommit[]
  readonly refs: VersionLogRefs
}

/** PR5.1 (PR-D10): a single text bundle — the whole project as one portable JSON document.
 *  undo-versioned-log VL4.4 (VL-D8): the journal side is now the whole commit log (S15). */
export interface ProjectExportBundle {
  readonly schemaVersion: number
  readonly kind: "SoundCoreProjectExport"
  readonly exportedAt: string
  readonly project: ProjectFileData
  readonly undoLog: ProjectUndoLogBundle | null
  /** Legacy v3 journal of pre-VL bundles: present in old files, IGNORED on import with a console
   *  warning (undo-legacy-removal UR-D2) — the client migration path is gone. */
  readonly undo?: unknown
}

const EXPORT_BUNDLE_KIND = "SoundCoreProjectExport"

const isProjectExportBundle = (aValue: unknown): aValue is ProjectExportBundle => {
  return (
    isRecordValue(aValue) &&
    aValue.schemaVersion === PROJECT_SCHEMA_VERSION &&
    aValue.kind === EXPORT_BUNDLE_KIND &&
    isProjectFileData(aValue.project)
  )
}

const SECTION_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const PROJECT_ID_HASH_SUFFIX = /-[0-9a-f]{8}$/

const isInsideDir = (aBaseDir: string, aTarget: string): boolean => {
  const base = resolve(aBaseDir)
  const target = resolve(aTarget)
  return target === base || target.startsWith(base + sep)
}

const assertValidSectionName = (aSectionName: string): void => {
  if (!SECTION_NAME_PATTERN.test(aSectionName)) {
    throw new ProjectStoreError(400, "Invalid section name")
  }
}

/** A project id is a folder name we generated: no separators, ends with the 8-hex hash. */
export const isSafeProjectId = (aProjectId: string): boolean => {
  return (
    aProjectId.length > 0 &&
    aProjectId.length <= 128 &&
    !aProjectId.includes("/") &&
    !aProjectId.includes("\\") &&
    !aProjectId.includes("..") &&
    basename(aProjectId) === aProjectId &&
    PROJECT_ID_HASH_SUFFIX.test(aProjectId)
  )
}

const assertSafeProjectId = (aProjectId: string): void => {
  if (!isSafeProjectId(aProjectId)) {
    throw new ProjectStoreError(400, "Invalid project id")
  }
}

const fingerprintSource = async (aNormalizedPath: string): Promise<ProjectSourceFingerprint> => {
  try {
    const sourceStat = await stat(aNormalizedPath)
    if (!sourceStat.isFile()) {
      throw new ProjectStoreError(400, "Source path is not a file")
    }

    return {
      path: aNormalizedPath,
      sizeBytes: sourceStat.size,
      modifiedAtMs: Math.trunc(sourceStat.mtimeMs),
    }
  } catch (error) {
    if (isProjectStoreError(error)) {
      throw error
    }

    throw new ProjectStoreError(404, "Source file not found")
  }
}

class ProjectStoreImpl implements ProjectStore {
  private readonly queues = new SerialQueues()

  public constructor(private readonly options: ProjectStoreOptions) {}

  /** LRL2.1: обращения к диску одного вызова — с общим ограничением PROJECT_DISK_CONCURRENCY на весь вызов. */
  private limitedDisk(): ProjectStoreDiskAccess {
    return limitDiskAccess(this.options.diskAccess ?? realDiskAccess, PROJECT_DISK_CONCURRENCY)
  }

  public async openProject(aSourcePath: string): Promise<ProjectInfo> {
    // F-0011: a temp render input is never a project. The render pipeline writes its working copy
    // NEXT TO the source (`.solo-…`, `.solor-…`, `.sl-…`, `.pm-…` — Gnaural resolves preparse
    // generators and PCM files relative to the schedule's own directory, so it cannot live in TEMP),
    // and the editor's atomic save goes through `.<name>.gnaural.tmp-…`. Each of those lives for one
    // render and disappears; a project for it means a directory, a journal and a ~161 KB shadow left
    // behind as an orphan — measured on the corpus, where `projects` went 1 -> 2 and the journal
    // metric silently doubled.
    //
    // The gate lives HERE, in the one place a project is created on disk, rather than in a caller:
    // there are two callers today (the voice-mute lookup and POST /api/projects/open) and the next
    // one would reopen the same hole. A hidden file is not a schedule a person edits, so refusing is
    // safe in both directions — the unit lock checks the negative side too.
    if (basename(aSourcePath).startsWith(".")) {
      throw new ProjectStoreError(400, `Temporary or hidden files cannot be opened as a project: ${basename(aSourcePath)}`)
    }
    const normalizedPath = normalizeSourcePath(aSourcePath)
    const fingerprint = await fingerprintSource(normalizedPath)
    const projectsRoot = await this.projectsRoot()
    const located = await this.locateProject(projectsRoot, normalizedPath)

    return this.queues.run(located.id, async () => {
      const existing = await readProjectFile(located.dir)

      if (existing === null) {
        const created = createProjectFileData(fingerprint)
        await writeProjectFile(located.dir, created)
        return this.buildInfo(located.id, located.dir, created)
      }

      const fingerprintChanged =
        existing.source.path !== fingerprint.path ||
        existing.source.sizeBytes !== fingerprint.sizeBytes ||
        existing.source.modifiedAtMs !== fingerprint.modifiedAtMs
      // A case-only path variation must not rewrite the stored (pretty) path on every open.
      const identityEqual = projectIdentityKey(existing.source.path) === projectIdentityKey(fingerprint.path)
      const nextSourcePath = identityEqual ? existing.source.path : fingerprint.path

      if (!fingerprintChanged) {
        return this.buildInfo(located.id, located.dir, existing)
      }

      const updated: ProjectFileData = {
        ...existing,
        source: { ...fingerprint, path: nextSourcePath },
        updatedAt: new Date().toISOString(),
      }
      await writeProjectFile(located.dir, updated)
      return this.buildInfo(located.id, located.dir, updated)
    })
  }

  /**
   * project-temp-files PTF1.2 (owner 2026-08-10: «нужно сделать так чтобы все временные файлы
   * сохранялись в папке проекта и их размер учитывался при подсчёте места, занимаемого проектом»).
   *
   * Где держать рабочие копии расписания для этого исходника: `<папка проекта>/tmp`, созданная по
   * требованию. Возвращает null, если проекта на диске ещё нет (файл открыт, но проект не заведён) —
   * тогда вызывающий пишет копию рядом с исходником, как раньше (PTF-D1): учёт места не стоит того,
   * чтобы из-за него падал рендер. Ничего не создаёт, кроме самой `tmp` уже существующего проекта, и
   * НЕ заводит проект — иначе служебный файл сам стал бы проектом (F-0011).
   */
  public async resolveTempDir(aSourcePath: string): Promise<string | null> {
    // PTF2.1 раунд 2 (владелец: «.slr появились рядом с gnaural файлом»). Рендер бывает
    // ДВУХСТУПЕНЧАТЫМ: сначала пишется копия с наложенным соло/мьютом, а диапазонный рендер пишет
    // свою копию уже от НЕЁ. Спрашивать проект по имени копии нельзя — оно начинается с точки, и
    // отказ ниже защищает от F-0011, — но папка у неё уже есть, ровно та же. Узнаём её по форме:
    // родитель называется tmp и лежит внутри папки с project-файлом.
    const parentDir = dirname(resolve(aSourcePath))
    if (basename(parentDir) === TEMP_DIR_NAME && (await projectFilePresent(dirname(parentDir)))) {
      return parentDir
    }
    if (basename(aSourcePath).startsWith(".")) return null // рабочая копия не просит папку для себя
    try {
      const normalizedPath = normalizeSourcePath(aSourcePath)
      const projectsRoot = await this.projectsRoot()
      const located = await this.locateProject(projectsRoot, normalizedPath)
      if (!(await projectFilePresent(located.dir))) return null
      const tempDir = join(located.dir, TEMP_DIR_NAME)
      await mkdir(tempDir, { recursive: true })
      return tempDir
    } catch {
      return null // недоступный корень данных не имеет права ронять рендер
    }
  }

  // --- new-project NP2.1 (NP-D1/NP-D2/NP-D3): проект по умолчанию -----------------------------
  //
  // noname — ОБЫЧНЫЙ проект: идентичность, имя папки, журнал и tmp у него общие (NP-D1). Спецслучай
  // ровно один — заготовка, из которой берётся содержимое файла, когда его ещё (или уже) нет.
  // Поэтому оба метода заканчиваются штатным openProject: find-or-create папки живёт там, и второй
  // его копии здесь нет.

  /** NP-D1: путь файла noname — `<userDataRoot>/documents/noname.gnaural`. */
  private async defaultProjectFilePath(): Promise<string> {
    const userDataRoot = await this.options.resolveUserDataRoot()
    return join(resolve(userDataRoot), DOCUMENTS_DIR_NAME, DEFAULT_PROJECT_FILE_NAME)
  }

  /** Путь noname ВМЕСТЕ с его проектом на диске. Папку ищет общий locateProject — у noname тоже
   *  может быть папка, названная по старому пути (relink), и сносить надо именно её. */
  private async locateDefaultProject(): Promise<{
    readonly path: string
    readonly id: string
    readonly dir: string
    readonly projectsRoot: string
  }> {
    const path = await this.defaultProjectFilePath()
    const projectsRoot = await this.projectsRoot()
    const located = await this.locateProject(projectsRoot, normalizeSourcePath(path))
    return { path, id: located.id, dir: located.dir, projectsRoot }
  }

  public async createDefaultProject(aDefaults: unknown): Promise<DefaultProjectResult> {
    const defaults = requireNewProjectDefaults(aDefaults)
    const { path, id, projectsRoot } = await this.locateDefaultProject()

    // Очередь по id проекта: старт клиента и «Очистить» адресуют ОДИН файл, и два одновременных
    // create не должны оба решить «файла нет». Ключ тот же, что у reset ниже, — их порядок
    // определён, а не случаен.
    const created = await this.queues.run(id, async () => {
      // NP7.5 (NP-D28): «при следующем открытии» — старт программы подбирает то, что прошлое
      // «Очистить» не смогло удалить. Внутри очереди: сброс того же проекта сюда не вклинится.
      await sweepResetTombstones(projectsRoot, id)

      // NP-D2: файл есть — не трогать его ни байтом. Заготовка нужна только тому, у кого файла нет.
      if (await Bun.file(path).exists()) {
        return false
      }

      try {
        await writeTextFileAtomic(path, buildNonameTemplateXml(defaults))
      } catch (error) {
        return rethrowAsBusyConflict(error, DEFAULT_PROJECT_FILE_NAME)
      }

      return true
    })

    // Вне очереди намеренно: у openProject своя очередь по ТОМУ ЖЕ ключу, и вложенный запуск был бы
    // дедлоком (SerialQueues ждёт хвост, который не может начаться).
    return { path, project: await this.openProject(path), created }
  }

  public async resetDefaultProject(aDefaults: unknown): Promise<DefaultProjectResetResult> {
    const defaults = requireNewProjectDefaults(aDefaults)
    // Документ собирается ДО всякого удаления: кривые умолчания не должны стоить владельцу журнала.
    const templateXml = buildNonameTemplateXml(defaults)
    const { path, id, dir, projectsRoot } = await this.locateDefaultProject()

    if (!isInsideDir(projectsRoot, dir)) {
      throw new ProjectStoreError(403, "Project folder is outside the projects root")
    }

    await this.queues.run(id, async () => {
      const versionLog = this.options.versionLog
      const logDir = resolveProjectLogDir(dir)

      // Порядок шагов выбран по тому, что остаётся ПОСЛЕ сбоя каждого из них (NP-D28: «при
      // неудаче не меняется ничего»). Две дыры, которые нельзя открыть:
      //   * журнал сносится, а файл переписать не удалось — старый документ без истории. Так
      //     работал прежний порядок «папка первой»: занятый документ (Windows, EPERM на rename поверх
      //     открытого файла) стоил владельцу журнала при ответе «отказ» (находка NP6.4);
      //   * файл переписан, а журнал удалить не удалось — журнал СТАРОГО содержимого рядом с УЖЕ
      //     новым файлом, история не того документа, которую повтор не починит. Её открыл бы
      //     буквальный обратный порядок «сначала файл, потом папка».
      // Поэтому папка сначала не удаляется, а ОТОДВИГАЕТСЯ одним rename (обратимо и атомарно), файл
      // переписывается вторым шагом, а удаляется папка только после его удачи:
      //   (1) отодвинуть не вышло — не изменилось ничего, отказ;
      //   (2) файл не переписан — папка возвращается тем же rename назад, отказ; на диске всё как
      //       было;
      //   (3) файл переписан — отодвинутая папка уже не журнал проекта, а мусор (RESET_TRASH_DIR_NAME
      //       — почему проектом она не прочтётся), и сбой её удаления документу не вредит: остаток
      //       подберёт следующий старт программы или следующий сброс (sweepResetTombstones).
      //
      // Сначала — остатки прошлых сбросов: в них история, которую владелец уже велел стереть.
      await sweepResetTombstones(projectsRoot, id)

      // Кэш состояний журнала живёт в памяти по КАТАЛОГУ и переживает переезд папки (F-0013 — иначе
      // следующий append сверит родителя по памяти и примет коммит в журнал, которого на этом месте
      // уже нет). Прежде clear() делал здесь и снос, и забывание; сносить до записи файла теперь
      // нельзя, поэтому работа разложена на пару, заведённую для переезда каталога журнала:
      // quiesce -> rename -> forget (контракт VersionLogStore.quiesce). quiesce дренирует очередь
      // стора журналов: поставленный раньше append не доедет до диска посреди rename.
      await versionLog?.quiesce(logDir)

      let tombstone: string | null = null
      // Папки может не быть (сброс на пустом месте) — тогда отодвигать нечего, и шаг (2) остаётся
      // единственным изменением.
      if (await pathExists(dir)) {
        const candidate = join(resetTrashDir(projectsRoot), resetTombstoneName(id))
        try {
          await mkdir(resetTrashDir(projectsRoot), { recursive: true })
          await rename(dir, candidate)
        } catch (error) {
          await removeResetTrashIfEmpty(projectsRoot)
          // Держатель ВНУТРИ папки (рабочая копия расписания в tmp/, открытая движком) — EPERM на
          // rename папки; прежний rm в том же случае успевал снести часть папки до отказа.
          return mapRenameError(error, "the noname project folder")
        }
        tombstone = candidate
        versionLog?.forget(logDir)
      }

      try {
        await writeTextFileAtomic(path, templateXml)
      } catch (error) {
        if (tombstone !== null) {
          try {
            await rename(tombstone, dir)
            await removeResetTrashIfEmpty(projectsRoot)
          } catch (rollbackError) {
            // Держатель, пустивший папку в сторону мгновение назад, не пускает её обратно — окно
            // здесь узкое (очередь проекта наша, стор журналов дренирован), но не нулевое. Тогда на
            // диске ПРЕЖНИЙ документ без истории: ровно то состояние, которое прежний порядок
            // оставлял при любом сбое записи, — честное и доводимое до конца повтором. История
            // остаётся в отложенной папке и журналом больше не станет: следующая уборка снесёт её,
            // как любую другую, — это та история, которую владелец велел стереть. Дыры «журнал
            // старого содержимого рядом с новым файлом» нет и здесь: файл не переписан.
            console.error(
              `[project-store] reset-default rollback failed (${String(rollbackError)}): the noname journal stays in ${tombstone}`,
            )
          }
          versionLog?.forget(logDir)
        }
        return rethrowAsBusyConflict(error, DEFAULT_PROJECT_FILE_NAME)
      }

      // Файл новый — дальше идёт только уборка, и её сбой не имеет права стать отказом: отказ
      // после изменённого документа соврал бы клиенту о том, что лежит на диске.
      //
      // clear() — в собственной очереди стора журналов, то есть после любой записи, успевшей
      // встать в неё после quiesce: такая запись воссоздала бы под старым путём журнал СТАРОГО
      // документа рядом с новым файлом. clear() сносит её и забывает состояние.
      if (versionLog !== undefined) {
        await versionLog.clear(logDir).catch((aError: unknown) => {
          console.warn(`[project-store] reset-default: journal cleanup failed (${String(aError)}): ${logDir}`)
        })
      }

      if (tombstone !== null) {
        await rm(tombstone, { recursive: true, force: true }).catch((aError: unknown) => {
          console.warn(`[project-store] reset-default: moved-aside folder not removed yet (${String(aError)}): ${tombstone}`)
        })
        await removeResetTrashIfEmpty(projectsRoot)
      }
    })

    // Папка заводится заново штатным путём: тот же id (путь не менялся), пустые секции, журнала и
    // tmp/ нет — их создаст первая правка.
    return { path, project: await this.openProject(path) }
  }

  // --- new-project NP2.2 (NP-D4): «Сохранить как» = копия --------------------------------------
  //
  // Копия — это НОВЫЙ проект: новый документ, новая идентичность `<slug'>-<hash8'>` и своя папка, в
  // которую переезжает всё, что знает о работе владельца, — журнал, секции и тень. Исходный проект
  // не меняется ни байтом: «Сохранить как» ничего не переносит, оно РАЗДВАИВАЕТ. Кэши
  // `<root>/cache/*` не трогаем вовсе (NP-D4) — они ключуются по пути и просто перестроятся.

  public async copyProject(aProjectId: string, aTargetPath: string): Promise<ProjectCopyResult> {
    assertSafeProjectId(aProjectId)
    const { dir: sourceDir, data } = await this.requireProjectData(aProjectId)
    const normalizedTarget = requireCopyTargetPath(aTargetPath)
    this.assertInsideWriteFence(normalizedTarget, "Cannot save a copy")

    // Все отказы — ДО первой записи на диск. Это и есть обещание ручки: отказавшая копия оставляет
    // диск ровно таким, каким он был, и владельцу не приходится разбирать обломки.
    //
    // Первым делом — сам исходник: у проекта бывает `sourceStatus: "missing"` (файл переименовали
    // мимо нас), и копировать тогда нечего. Тем же fingerprintSource, что у openProject, — чтобы
    // ответ был знакомым 404, а не 500 от голого ENOENT в середине копирования.
    await fingerprintSource(normalizeSourcePath(data.source.path))

    if (projectIdentityKey(data.source.path) === projectIdentityKey(normalizedTarget)) {
      throw new ProjectStoreError(409, `Cannot copy a project onto itself: ${basename(normalizedTarget)}`)
    }
    if (await pathExists(normalizedTarget)) {
      throw new ProjectStoreError(409, `Cannot save a copy: a file already exists at ${normalizedTarget}`)
    }

    const projectsRoot = await this.projectsRoot()
    // Тот же find-or-create, что у openProject: имя папки детерминировано путём, но перелинкованный
    // проект зовётся по СТАРОМУ пути — его находит запасной обход, и занятым считается именно он.
    const target = await this.locateProject(projectsRoot, normalizedTarget)
    if ((await readProjectFile(target.dir, false)) !== null) {
      throw new ProjectStoreError(409, `Cannot save a copy: a project folder for this file already exists (${target.id})`)
    }

    const versionLog = this.options.versionLog
    const sourceLogDir = resolveProjectLogDir(sourceDir)
    const targetLogDir = resolveProjectLogDir(target.dir)

    return this.queues.run(target.id, async () => {
      // Была ли папка на месте ДО нас — от этого зависит, что откат имеет право снести. Проверка
      // коллизии выше пускает сюда каталог БЕЗ project.scp.json, а такой каталог бывает не пустым:
      // именно там лежит `project.scp.json.broken-<ts>`, который стор обещал никогда молча не
      // уничтожать.
      const targetDirExisted = await pathExists(target.dir)

      // Порядок шагов выбран по тому, что остаётся ПОСЛЕ сбоя каждого из них.
      // Документ идёт первым: если дальше что-то откажет, а откат (сам способный упереться в тот же
      // EBUSY) не доедет, на диске останется ОДИН лишний документ — его видно, его можно открыть, и
      // открытие заведёт ему чистый проект. Обратный порядок в том же окне оставил бы папку проекта
      // с журналом и `source.path` на несуществующий файл: осиротевший проект в списке, которому
      // владельцу нечем найти объяснение.
      try {
        await copyFileAtomic(data.source.path, normalizedTarget)
      } catch (error) {
        // rethrowAsBusyConflict пропускает мимо себя всё, у чего нет кода занятости, — 409 самого
        // copyFileAtomic (цель успела появиться) доедет до вызывающего как есть.
        return rethrowAsBusyConflict(error, `the copy ${basename(normalizedTarget)}`)
      }

      try {
        const fingerprint = await fingerprintSource(normalizedTarget)
        const now = new Date().toISOString()
        const copied: ProjectFileData = {
          ...data,
          source: fingerprint,
          // Копия — ДРУГОЙ проект, заведённый сейчас, и `createdAt` — единственное поле, которым он
          // отличим от исходника в списке. Импорт бундла (importProject) сохраняет чужой
          // `createdAt` намеренно — там это ТОТ ЖЕ проект, восстановленный на другой машине; здесь
          // же исходник остаётся жить рядом, и общая дата рождения у них была бы неправдой.
          createdAt: now,
          updatedAt: now,
          sections: { ...data.sections },
        }
        await writeProjectFile(target.dir, copied)

        if (versionLog !== undefined) {
          // Журнал переносится через стор, а не файлами: чтение идёт его очередью и не застанет
          // недописанный сегмент. refs снимаются ПЕРВЫМИ, коммиты вторыми — порядок не косметика:
          // между двумя чтениями в источник может лечь новый шаг, и пара «свежие refs + старый
          // список» указывала бы на коммит, которого в списке нет (importLog такую отвергает, 400).
          // В этом порядке дописанное лишь удлиняет список, а снятые раньше refs остаются внутри него.
          const refs = await versionLog.getRefs(sourceLogDir)
          const commits = await versionLog.listCommits(sourceLogDir)
          // Пустой журнал importLog принимает как «оставить чистое место» — отдельной ветки не надо.
          await versionLog.importLog(targetLogDir, commits, refs)
        }

        await copyProjectExtras(sourceDir, target.dir)
        return { path: normalizedTarget, project: await this.buildInfo(target.id, target.dir, copied) }
      } catch (error) {
        // Полупроекта после отказа быть не должно — сносим ровно то, что создали этим вызовом, и не
        // больше. Свою папку убираем целиком; чужую, уже стоявшую здесь, не трогаем, а вынимаем из
        // неё только project.scp.json и журнал: без них она перестаёт быть проектом и в списке не
        // появится, а её прежнее содержимое остаётся владельцу.
        await rm(normalizedTarget, { force: true }).catch(() => undefined)
        if (targetDirExisted) {
          await rm(join(target.dir, PROJECT_FILE_NAME), { force: true }).catch(() => undefined)
          await rm(targetLogDir, { recursive: true, force: true }).catch(() => undefined)
        } else {
          await rm(target.dir, { recursive: true, force: true }).catch(() => undefined)
        }
        // Состояния version-log живут в памяти по каталогу и спокойно переживают rm папки — забыть
        // их обязан тот, кто удаляет, иначе следующий append сверит родителя по памяти и примет
        // коммит в журнал, которого нет (F-0013). Строго ПОСЛЕ rm.
        versionLog?.forget(targetLogDir)
        return rethrowAsBusyConflict(error, "the project copy")
      }
    })
  }

  // --- new-project NP2.3 (NP-D5): «Переименовать» = документ и папка проекта одной операцией -----
  //
  // Отличие от копии (NP-D4) — в том, что остаётся ПОСЛЕ. Копия раздваивает: исходник живёт дальше,
  // а новая папка заводится с нуля. Переименование ПЕРЕНОСИТ: старого пути после него не существует,
  // и всё, что о нём знал сервер, обязано отпустить его ЗАРАНЕЕ — иначе Windows отвечает на
  // `fs.rename` папки EPERM/EBUSY (замерено: один незакрытый хэндл на сегмент журнала внутри папки
  // роняет её переименование, хотя сам документ при этом переименовывается свободно).
  //
  // Кэши `<root>/cache/*` не трогаем (как и копия): они ключуются путём и просто перестроятся.
  // Держатели старого пути на стороне соединения: наблюдатели сокетов (`socketWatchedPaths`) отпускает
  // хук переименования МОДУЛЯ (`beforeProjectRename` → `releaseScheduleWatchers`, ET1.1) — они держат
  // хэндл и могли бы уронить переименование; `SpectrogramSession` — не наша забота: по NP-D5 её
  // пересоздаёт клиентское переоткрытие нового пути. Молчаливого
  // «успеха» по старому пути при этом не будет: документа там больше нет, и `openProject(старый)`
  // отвечает знакомым 404 «Source file not found», а `getProject(старый id)` — null.

  public async renameProject(
    aProjectId: string,
    aNewName: string,
    aHooks: ProjectRenameHooks = {},
  ): Promise<ProjectRenameResult> {
    assertSafeProjectId(aProjectId)
    const newName = requireRenameFileName(aNewName)
    const { dir: oldDir, data } = await this.requireProjectData(aProjectId)
    const oldPath = normalizeSourcePath(data.source.path)
    // Новое имя — без разделителей (requireRenameFileName), то есть документ остаётся в том же
    // каталоге: забор достаточно спросить про него самого. Открыть документ вне забора можно
    // (openProject — это чтение), переименовать — нет.
    this.assertInsideWriteFence(oldPath, "Cannot rename a document")

    // Все отказы — ДО первого изменения на диске И до хука: остановленная сессия владельца не
    // должна быть платой за имя, которое ручка всё равно не примет.
    //
    // Первым делом сам документ: у проекта бывает `sourceStatus: "missing"` (файл переименовали
    // мимо нас), и переименовывать тогда нечего. Тем же fingerprintSource, что у open/copy, — чтобы
    // ответ был знакомым 404, а не 500 от голого ENOENT посреди операции.
    await fingerprintSource(oldPath)

    // QF13 (F-0084): project.scp.json «только для чтения». Переименование обязано его ПЕРЕПИСАТЬ (новый
    // source.path), а сделать это нечем — и узнавалось это в самом конце, у writeProjectFile. Замер
    // (qf13/probe-readonly-rename.ts, настоящий стор): ответ 403, а документ и папка уже переехали,
    // project.scp.json со старым source.path, и openProject нового пути — тоже 403: владелец читает «не
    // удалось», а на диске полупереименованный проект, который больше не открывается. Отказ — здесь, до
    // первого изменения. Тот же признак, что у записи (renameOverBusyTarget): нет бита записи.
    const projectFileMode = await stat(join(oldDir, PROJECT_FILE_NAME)).then((aStat) => aStat.mode, () => null)
    if (projectFileMode !== null && (projectFileMode & 0o200) === 0) {
      throw new ProjectStoreError(403, `${PROJECT_FILE_NAME} is read-only — clear the read-only attribute to rename the project (EPERM)`)
    }
    // QF13 (замечание 1 критика QF13): тот же 403 у записи секций рождает и запрет записи в ПАПКУ проекта
    // (ACL; writeJsonFileAtomic: «No write permission in the project folder»), а бит записи файла его не
    // видит — замер критика qf13c/probe-acl-rename.ts: документ и папка переехали, ответ 403, новый путь
    // не открывается. Проверяется ТЕМ ЖЕ действием, что сделает запись в конце: временный файл рядом.
    const writeProbe = join(oldDir, `.${PROJECT_FILE_NAME}.tmp-${randomUUID()}`)
    try {
      await Bun.write(writeProbe, "")
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === "EPERM" || code === "EACCES") {
        throw new ProjectStoreError(403, `No write permission in the project folder — the project cannot be renamed (${code})`)
      }
      throw error
    } finally {
      await rm(writeProbe, { force: true }).catch(() => undefined)
    }

    const newPath = join(dirname(oldPath), newName)
    if (newPath === oldPath) {
      throw new ProjectStoreError(409, `Cannot rename a project onto itself: ${newName}`)
    }

    // Смена ТОЛЬКО регистра — законное переименование, и у него свой ход: NTFS его выполняет
    // (замерено пробой), но идентичность проекта регистр сворачивает (PR-D2), поэтому папка при
    // нём НЕ переезжает и коллизия «файл уже есть» относится к нему же самому.
    const sameFile = projectIdentityKey(oldPath) === projectIdentityKey(newPath)
    if (!sameFile && (await pathExists(newPath))) {
      throw new ProjectStoreError(409, `Cannot rename: a file already exists at ${newPath}`)
    }

    const projectsRoot = await this.projectsRoot()
    if (!isInsideDir(projectsRoot, oldDir)) {
      throw new ProjectStoreError(403, "Project folder is outside the projects root")
    }

    // Тот же find-or-create, что у openProject/copyProject: имя папки детерминировано путём, но
    // перелинкованный проект зовётся по СТАРОМУ пути — его находит запасной обход, и занятым
    // считается именно он. Свой же проект (переименование по регистру) занятым не считается.
    const target = await this.locateProject(projectsRoot, newPath)
    const newId = target.id
    const newDir = target.dir
    if (newId !== aProjectId) {
      if ((await readProjectFile(newDir, false)) !== null) {
        throw new ProjectStoreError(409, `Cannot rename: a project folder for this name already exists (${newId})`)
      }
      // Каталог без project.scp.json — не проект, но `rename` на него всё равно не встанет: на
      // Windows переименование папки поверх существующей даёт EPERM даже когда та ПУСТА (замерено).
      // Отказ здесь понятнее, чем тот же 409 из середины операции, уже после переименования файла.
      if (await pathExists(newDir)) {
        throw new ProjectStoreError(409, `Cannot rename: a folder already exists at ${newDir}`)
      }
    }

    const versionLog = this.options.versionLog
    const oldLogDir = resolveProjectLogDir(oldDir)
    const newLogDir = resolveProjectLogDir(newDir)

    const body = async (): Promise<ProjectRenameResult> => {
      // Данные перечитываются ВНУТРИ очереди: между проверками выше и этим местом мог пройти
      // putSection, а переименование переписывает project.scp.json целиком — снимок, снятый до
      // очереди, потерял бы его правку (у копии этой опасности нет: она исходник не переписывает).
      const current = await readProjectFile(oldDir)
      if (current === null) {
        throw new ProjectStoreError(404, "Project not found")
      }
      if (projectIdentityKey(current.source.path) !== projectIdentityKey(oldPath)) {
        throw new ProjectStoreError(409, "The project source changed while the rename was queued — reopen and retry")
      }

      // NP-D5, шаги (1) и (2). Сначала чужие держатели старого пути (сессия движка, вотчер,
      // очередь записей редактора) — это хук, стор про них не знает. Потом свой стор журналов:
      // его записи асинхронны, и поставленный ранее append доехал бы до диска уже посреди rename,
      // воссоздав старую папку. quiesce состояние в памяти не трогает — его забываем ПОСЛЕ
      // переезда (F-0013).
      await aHooks.beforeRename?.(oldPath)
      await versionLog?.quiesce(oldLogDir)

      assertSameVolume(oldPath, newPath)
      if (newId !== aProjectId) {
        assertSameVolume(oldDir, newDir)
      }

      // Окно между проверкой коллизии и rename узкое, но не нулевое, а `rename` МОЛЧА
      // перезаписывает чужой файл (замерено пробой). Сверяемся ещё раз вплотную: переименование не
      // имеет права потерять чужие данные, и цена вопроса — один stat.
      if (!sameFile && (await pathExists(newPath))) {
        throw new ProjectStoreError(409, `Cannot rename: a file already exists at ${newPath}`)
      }

      // Порядок шагов — по NP-D5: сначала документ, потом папка. Документ переименовывается почти
      // всегда (открытый на чтение хэндл ему не мешает), папка — то место, где ломается, поэтому
      // откат нужен ровно один и ровно здесь.
      try {
        await rename(oldPath, newPath)
      } catch (error) {
        return mapRenameError(error, `the document ${basename(oldPath)}`)
      }

      if (newId !== aProjectId) {
        try {
          await rename(oldDir, newDir)
        } catch (error) {
          // Откат ровно того, что успели сделать. Если и он не доедет (тот же держатель), на диске
          // останется документ под НОВЫМ именем и папка под старым id с `source.path` на старый
          // файл: осиротевший проект в списке, но не потеря — журнал и секции целы и лежат на виду.
          await rename(newPath, oldPath).catch(() => undefined)
          return mapRenameError(error, "the project folder")
        }
      }

      // Состояния version-log ключуются КАТАЛОГОМ и живут в памяти: переезд папки они переживают в
      // обе стороны. Старый ключ обязан уйти (иначе следующий append сверит родителя по памяти и
      // примет коммит в журнал, которого нет, — F-0013), новый — тоже: под ним мог остаться кэш от
      // прежнего жильца этого id, а въезжает туда ЧУЖОЙ журнал. Строго ПОСЛЕ переезда.
      versionLog?.forget(oldLogDir)
      versionLog?.forget(newLogDir)

      // `createdAt` сохраняется намеренно: это ТОТ ЖЕ проект, у которого сменилось имя, — в отличие
      // от копии (NP-D4), где новая дата и есть единственное, чем копия отличима от исходника.
      const updated: ProjectFileData = {
        ...current,
        source: await fingerprintSource(newPath),
        updatedAt: new Date().toISOString(),
      }
      // QF13 (замечание 1 критика QF13): запись сорвалась уже ПОСЛЕ переезда (проверки выше её не
      // предсказали: держатель дольше 635 мс, атрибут, поставленный в это окно) — откатить оба rename.
      // Прежде здесь надеялись на самоисцеление (openProject нового пути перепишет отпечаток), но у 403
      // его нет: новый путь не открывался, а владелец читал «не удалось» при уже переехавшем документе.
      // Откат — в обратном порядке; не удался откат папки — документ не трогаем (пара «документ и папка
      // под новым именем» хотя бы открывается заново, когда держатель уйдёт).
      try {
        await writeProjectFile(newDir, updated)
      } catch (error) {
        let folderBack = true
        if (newId !== aProjectId) {
          await rename(newDir, oldDir).catch((aRollbackError: unknown) => {
            folderBack = false
            console.warn(`[project-store] rename rollback: the project folder stays at ${newDir} (${String(aRollbackError)})`)
          })
        }
        if (folderBack) {
          await rename(newPath, oldPath).catch((aRollbackError: unknown) => {
            console.warn(`[project-store] rename rollback: the document stays at ${newPath} (${String(aRollbackError)})`)
          })
        }
        versionLog?.forget(oldLogDir)
        versionLog?.forget(newLogDir)
        throw error
      }

      return { path: newPath, project: await this.buildInfo(newId, newDir, updated) }
    }

    // Очередей нужно ДВЕ: своя, чтобы никто не писал в проект посреди переезда, и очередь нового
    // id, чтобы параллельный openProject(новый путь) не завёл там папку нам навстречу. Берутся они
    // в порядке сравнения ключей: два встречных переименования (A->B и B->A) взяли бы их крест-накрест
    // и повисли навсегда — у SerialQueues нет ни срока, ни отмены. Совпадение ключей (переименование
    // по регистру) — отдельная ветка: вложенный запуск ТОГО ЖЕ ключа это дедлок сам по себе.
    if (newId === aProjectId) {
      return this.queues.run(aProjectId, body)
    }

    const [firstKey, secondKey] = aProjectId < newId ? [aProjectId, newId] : [newId, aProjectId]
    return this.queues.run(firstKey, () => this.queues.run(secondKey, body))
  }

  public async getProject(aProjectId: string): Promise<ProjectInfo | null> {
    assertSafeProjectId(aProjectId)
    const projectsRoot = await this.projectsRoot()
    const dir = join(projectsRoot, aProjectId)
    const data = await readProjectFile(dir)

    return data === null ? null : this.buildInfo(aProjectId, dir, data)
  }

  /**
   * light-routes-load LRL2.1 (LRL-D3, F-0148): проекты — параллельно, с общим ограничением одновременных обращений
   * к диску на весь список (PROJECT_DISK_CONCURRENCY). Прежде всё шло строго подряд: для корня владельца (29
   * проектов, 66 папок, 84 файла) — 254 последовательных обращения, и под нагрузкой ЦП (LRL1.1: три рендера плюс
   * чужая нагрузка) ожидание каждого умножалось на 254 — список отвечал 20–49 с. Ответ прежний байт в байт: тот же
   * порядок папок до сортировки (Promise.all сохраняет порядок readdir), та же устойчивая сортировка, те же размеры.
   */
  public async listProjects(): Promise<readonly ProjectInfo[]> {
    const projectsRoot = await this.projectsRoot()
    const disk = this.limitedDisk()
    let entries: Dirent[]

    try {
      entries = await disk.readdir(projectsRoot)
    } catch {
      return []
    }

    const infos = await Promise.all(entries.filter((aEntry) => aEntry.isDirectory()).map(async (aEntry) => {
      const dir = join(projectsRoot, aEntry.name)
      const data = await readProjectFileOrSkip(dir, disk.readFile)
      return data === null ? null : this.buildInfo(aEntry.name, dir, data, disk)
    }))

    return infos
      .filter((aInfo): aInfo is ProjectInfo => aInfo !== null)
      .sort((aLeft, aRight) => aRight.updatedAt.localeCompare(aLeft.updatedAt))
  }

  public async getSection(aProjectId: string, aSectionName: string): Promise<unknown> {
    assertValidSectionName(aSectionName)
    const data = await this.requireProjectData(aProjectId)
    return data.data.sections[aSectionName] ?? null
  }

  public async putSection(aProjectId: string, aSectionName: string, aValue: unknown): Promise<ProjectInfo> {
    assertSafeProjectId(aProjectId)
    assertValidSectionName(aSectionName)

    return this.queues.run(aProjectId, async () => {
      const { dir, data } = await this.requireProjectData(aProjectId)
      const sections = { ...data.sections }

      if (aValue === null || aValue === undefined) {
        delete sections[aSectionName]
      } else {
        sections[aSectionName] = aValue
      }

      const updated: ProjectFileData = { ...data, sections, updatedAt: new Date().toISOString() }
      await writeProjectFile(dir, updated)
      return this.buildInfo(aProjectId, dir, updated)
    })
  }

  public async readOwnSections(aNames: readonly string[], aProjectId?: string): Promise<ProjectSectionsReading> {
    if (aProjectId !== undefined) assertSafeProjectId(aProjectId)
    const projectsRoot = await this.projectsRoot()
    const disk = this.limitedDisk()
    const ids = aProjectId !== undefined
      ? [aProjectId]
      : (await disk.readdir(projectsRoot).catch((aError: unknown) => {
        if (FILE_ABSENT_CODES.has(errorCodeOf(aError))) return [] as Dirent[]
        throw aError
      })).filter((aEntry) => aEntry.isDirectory() && isSafeProjectId(aEntry.name)).map((aEntry) => aEntry.name)
    const read = await Promise.all(ids.map(async (aId) => {
      const dir = join(projectsRoot, aId)
      const data = await readProjectFileOrSkip(dir, disk.readFile)
      // Папка без файла проекта — не проект; но о проекте, который назвали, промолчать нельзя.
      if (data === null) return aProjectId !== undefined || (await pathExists(join(dir, PROJECT_FILE_NAME))) ? "unread" as const : null
      const sections = Object.fromEntries(aNames.filter((aName) => data.sections[aName] != null).map((aName) => [aName, data.sections[aName]]))
      return { id: aId, sourcePath: data.source.path, sections }
    }))

    return {
      projects: read.filter((aItem) => aItem !== null && aItem !== "unread"),
      unread: read.filter((aItem) => aItem === "unread").length,
    }
  }

  public async swapSections(aProjectId: string, aNext: Readonly<Record<string, unknown>>): Promise<void> {
    assertSafeProjectId(aProjectId)
    for (const name of Object.keys(aNext)) assertValidSectionName(name)
    const dir = join(await this.projectsRoot(), aProjectId)

    await this.queues.run(aProjectId, async () => {
      const data = await readProjectFile(dir, false)
      if (data === null) throw new ProjectStoreError(404, "Project not found")
      const merged = { ...data.sections, ...aNext }
      const sections = Object.fromEntries(Object.entries(merged).filter(([, aValue]) => aValue !== null && aValue !== undefined))
      if (!Bun.deepEquals(sections, data.sections)) await writeProjectFile(dir, { ...data, sections })
    })
  }

  public async deleteProject(aProjectId: string): Promise<void> {
    assertSafeProjectId(aProjectId)
    const projectsRoot = await this.projectsRoot()
    const dir = join(projectsRoot, aProjectId)

    if (!isInsideDir(projectsRoot, dir)) {
      throw new ProjectStoreError(403, "Project folder is outside the projects root")
    }

    await this.queues.run(aProjectId, async () => {
      // QF8 (F-0083): 404 — ТОЛЬКО когда папки нет. Прежде судил project.scp.json: повреждённый,
      // занятый без общего чтения или стёртый прошлым частичным rm файл давал 404 при папке на месте —
      // клиент (QF11, isProjectAlreadyGone) принимал это за удаление и забывал журнал открытого файла,
      // а папка с журналом оставалась на диске невидимой: в списке её нет, удалить её нечем.
      if (!(await directoryExists(dir))) {
        throw new ProjectStoreError(404, "Project not found")
      }

      // Всё или ничего, тем же приёмом, что «Очистить» (NP7.5, NP-D28): папка сначала ОТОДВИГАЕТСЯ
      // одним rename. Прежний `rm -r` при держателе внутри папки (рабочая копия рендера в tmp/) успевал
      // снести часть — например, project.scp.json — и оставлял журнал без проекта (замер критика QF11).
      // Держатель — честный отказ «занят», и на диске не изменилось ничего. Журнал — парой
      // quiesce → rename → forget (контракт VersionLogStore.quiesce, F-0013).
      const versionLog = this.options.versionLog
      const logDir = resolveProjectLogDir(dir)
      await versionLog?.quiesce(logDir)
      const tombstone = join(resetTrashDir(projectsRoot), resetTombstoneName(aProjectId))
      try {
        await mkdir(resetTrashDir(projectsRoot), { recursive: true })
        await rename(dir, tombstone)
      } catch (error) {
        await removeResetTrashIfEmpty(projectsRoot)
        return mapRenameError(error, "the project folder")
      }
      versionLog?.forget(logDir)

      // Папки проекта больше нет — дальше только уборка, и её сбой не отказ: остаток в `.reset-trash`
      // не проект, а подберёт его следующее удаление или сброс этого id (sweepResetTombstones).
      await rm(tombstone, { recursive: true, force: true }).catch((aError: unknown) => {
        console.warn(`[project-store] delete: moved-aside folder not removed yet (${String(aError)}): ${tombstone}`)
      })
      await sweepResetTombstones(projectsRoot, aProjectId)
    })
  }

  public async exportProject(aProjectId: string): Promise<ProjectExportBundle> {
    const { dir, data } = await this.requireProjectData(aProjectId)

    // VL4.4 (S15): the bundle carries the whole commit log; an empty log exports as null.
    // track-editor TE4.1 (TE-D15): the per-track editor's DRAFT logs are deliberately NOT in the
    // bundle. A draft is unapplied work against one machine's current file state, and the bundle slot
    // is a single log — carrying N drafts would change the bundle schema for data that is meaningless
    // once the project is opened elsewhere. Drafts survive a restart (owner req. 6) because they live
    // in the project folder, not because they travel with an export.
    let undoLog: ProjectUndoLogBundle | null = null
    const versionLog = this.options.versionLog
    if (versionLog !== undefined) {
      const logDir = join(dir, UNDO_LOG_DIR_NAME)
      const commits = await versionLog.listCommits(logDir)
      const refs = await versionLog.getRefs(logDir)
      const empty = commits.length === 0 && refs.main === null && refs.head === null && Object.keys(refs.tags).length === 0
      undoLog = empty ? null : { commits, refs }
    }

    return {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      kind: EXPORT_BUNDLE_KIND,
      exportedAt: new Date().toISOString(),
      project: data,
      undoLog,
    }
  }

  public async importProject(aBundle: unknown, aOverwrite: boolean): Promise<ProjectInfo> {
    if (!isProjectExportBundle(aBundle)) {
      throw new ProjectStoreError(400, "Not a SoundCoreProject export bundle")
    }

    const sourcePath = aBundle.project.source.path
    const id = projectDirName(sourcePath)
    const projectsRoot = await this.projectsRoot()
    const dir = join(projectsRoot, id)

    return this.queues.run(id, async () => {
      const existing = await readProjectFile(dir, false)
      if (existing !== null && !aOverwrite) {
        throw new ProjectStoreError(409, "A project for this source file already exists")
      }

      const imported: ProjectFileData = {
        ...aBundle.project,
        sections: { ...aBundle.project.sections },
        updatedAt: new Date().toISOString(),
      }
      await writeProjectFile(dir, imported)

      // VL4.4 (S15): restore the commit log byte-for-byte (raw import — GC graft roots and
      // orphan branches are legal in a STORED log, so append semantics do not apply here).
      const versionLog = this.options.versionLog
      if (versionLog !== undefined) {
        const logDir = join(dir, UNDO_LOG_DIR_NAME)
        const rawLog = aBundle.undoLog
        if (isRecordValue(rawLog) && Array.isArray(rawLog.commits) && isRecordValue(rawLog.refs)) {
          const refs = rawLog.refs as { main?: unknown; head?: unknown; tags?: unknown }
          await versionLog.importLog(logDir, rawLog.commits as VersionLogCommit[], {
            main: typeof refs.main === "string" ? refs.main : null,
            head: typeof refs.head === "string" ? refs.head : null,
            tags: isRecordValue(refs.tags) ? (refs.tags as Record<string, string>) : {},
          })
        } else {
          await versionLog.clear(logDir)
        }
      }

      // undo-legacy-removal (UR-D2): the legacy v3 `undo` journal of pre-VL bundles is ignored —
      // the migration verbs are gone. Loud skip; any stale undo.json in the target dir is swept.
      if (aBundle.undo !== null && aBundle.undo !== undefined) {
        console.warn(
          `[project-store] import ${id}: legacy \`undo\` journal ignored (${JSON.stringify(aBundle.undo).length} bytes) — the v3 migration path was removed (undo-legacy-removal)`,
        )
      }
      await rm(join(dir, UNDO_FILE_NAME), { force: true }).catch(() => undefined)

      return this.buildInfo(id, dir, imported)
    })
  }

  public async relinkProject(aProjectId: string, aNewSourcePath: string): Promise<ProjectInfo> {
    assertSafeProjectId(aProjectId)
    const normalizedPath = normalizeSourcePath(aNewSourcePath)
    const fingerprint = await fingerprintSource(normalizedPath)

    return this.queues.run(aProjectId, async () => {
      const { dir, data } = await this.requireProjectData(aProjectId)
      const updated: ProjectFileData = {
        ...data,
        source: fingerprint,
        updatedAt: new Date().toISOString(),
      }
      await writeProjectFile(dir, updated)
      return this.buildInfo(aProjectId, dir, updated)
    })
  }

  private async projectsRoot(): Promise<string> {
    const userDataRoot = await this.options.resolveUserDataRoot()
    return join(resolve(userDataRoot), PROJECTS_DIR_NAME)
  }

  /** Primary lookup by the deterministic hash dir; falls back to scanning stored source paths so a
   *  relinked project (folder named after the OLD path) is still found when its file is reopened.
   *  QF13 (F-0087): a held candidate (EBUSY) that could be that relinked project is a 503, not "none". */
  private async locateProject(
    aProjectsRoot: string,
    aNormalizedPath: string,
  ): Promise<{ readonly id: string; readonly dir: string }> {
    const id = projectDirName(aNormalizedPath)
    const dir = join(aProjectsRoot, id)

    if (await readProjectFile(dir, false) !== null) {
      return { id, dir }
    }

    const identityKey = projectIdentityKey(aNormalizedPath)
    let entries: Dirent[]

    try {
      entries = await readdir(aProjectsRoot, { withFileTypes: true })
    } catch {
      return { id, dir }
    }

    // QF13 (F-0087): занятые кандидаты — чьи они, не узнать (readLocateCandidate).
    const held: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue
      }

      const candidateDir = join(aProjectsRoot, entry.name)
      const data = await readLocateCandidate(candidateDir)
      if (data === "held") {
        held.push(entry.name)
        continue
      }
      if (data !== null && projectIdentityKey(data.source.path) === identityKey) {
        return { id: entry.name, dir: candidateDir }
      }
    }

    // Никто из читаемых не наш, а занятый мог быть нашим: «проекта нет» здесь — догадка, и создание по
    // ней завело бы дубликат. Отказ «занят» (503 с кодом — клиент повторяет его как занятость, QF-D1).
    if (held.length > 0) {
      throw new ProjectStoreError(
        503,
        `Cannot tell whether this file already has a project: the project file of ${held.join(", ")} is held by another process (EBUSY); retry`,
      )
    }

    return { id, dir }
  }

  private async requireProjectData(aProjectId: string): Promise<{ readonly dir: string; readonly data: ProjectFileData }> {
    assertSafeProjectId(aProjectId)
    const projectsRoot = await this.projectsRoot()
    const dir = join(projectsRoot, aProjectId)
    const data = await readProjectFile(dir)

    if (data === null) {
      throw new ProjectStoreError(404, "Project not found")
    }

    return { dir, data }
  }

  /** QF3 (F-0071): документ вне забора песочницы — 403, до первой записи и до хуков. Код EACCES в
   *  тексте поставлен намеренно, как EXDEV у assertSameVolume: ОС здесь ещё не спрашивали, но отказ
   *  того же рода («сюда писать нельзя»), а клиент различает причину отказа ручки ИМЕННО по коду в
   *  тексте (GnauralCore/ui/composables/project-name-rules.ts, fileSystemReason) — без кода форма
   *  назвала бы его «непредвиденным сбоем на сервере». Код стоит раньше пути: разбор берёт первый. */
  private assertInsideWriteFence(aPath: string, aWhat: string): void {
    if (!isInsideWriteFence(this.options.writeFenceRoot ?? "", aPath)) {
      throw new ProjectStoreError(403, `${aWhat} outside the sandbox write fence (EACCES): ${aPath}`)
    }
  }

  private async buildInfo(aProjectId: string, aDir: string, aData: ProjectFileData, aDisk = this.limitedDisk()): Promise<ProjectInfo> {
    // PTF3.1: сколько проект занимает на диске ЦЕЛИКОМ — журнал, тень, секции и рабочие копии
    // расписания, которые с PTF2.1 живут в его tmp/. Рекурсивно, потому что и журнал, и tmp — папки.
    // undo-global-journal UG4.2 (req 6) + undo-versioned-log VL3.1 (VL-D8): one number for the
    // project's undo footprint — the undo-log/ folder alone (legacy undo.json is dead and
    // uncounted, undo-legacy-removal UR-D3): its direct FILES.
    // LRL2.1 (LRL-D3): обе суммы — из ОДНОГО обхода (прежде undo-log/ обходился второй раз), и обход параллельный
    // под ограничением aDisk; исходник проверяется одновременно с обходом. Слагаемые собираются и складываются
    // после (`total += await …` читал бы total ДО ожидания и терял бы параллельные слагаемые).
    interface Tree { readonly total: number; readonly directFiles: number; readonly undo: number }
    const sum = (aParts: readonly Tree[], aKey: keyof Tree): number => aParts.reduce((aSum, aPart) => aSum + aPart[aKey], 0)
    const walk = async (aTarget: string): Promise<Tree> => {
      const entries = await aDisk.readdir(aTarget).catch(() => [] as Dirent[])
      const parts = await Promise.all(entries.map(async (aEntry): Promise<Tree> => {
        const path = join(aTarget, aEntry.name)
        if (aEntry.isDirectory()) {
          const sub = await walk(path)
          // Журнал — прямые ФАЙЛЫ папки undo-log/ в корне проекта (как прежний addDirBytes).
          return { total: sub.total, directFiles: 0, undo: aTarget === aDir && aEntry.name === UNDO_LOG_DIR_NAME ? sub.directFiles : 0 }
        }
        const size = await aDisk.stat(path).then((aStat) => aStat.size).catch(() => 0)
        return { total: size, directFiles: aEntry.isFile() ? size : 0, undo: 0 }
      }))
      return { total: sum(parts, "total"), directFiles: sum(parts, "directFiles"), undo: sum(parts, "undo") }
    }
    const [sourceExists, tree] = await Promise.all([
      aDisk.exists(aData.source.path).catch(() => false),
      walk(aDir),
    ])
    const projectBytes = tree.total
    const undoJournalBytes = tree.undo === 0 ? null : tree.undo

    return {
      id: aProjectId,
      dir: aDir,
      source: aData.source,
      sourceStatus: sourceExists ? "ok" : "missing",
      createdAt: aData.createdAt,
      updatedAt: aData.updatedAt,
      sections: Object.keys(aData.sections),
      undoJournalBytes,
      projectBytes,
      // ui-profiles UIP-D15: вид проекта нужен странице раньше любой его секции, поэтому едет вместе с ответом.
      ...(isOwnView(aData.sections.ownView) ? { ownView: aData.sections.ownView } : {}),
    }
  }
}

const isOwnView = (aValue: unknown): aValue is Readonly<Record<string, string>> =>
  isRecordValue(aValue) && Object.values(aValue).every((aItem) => typeof aItem === "string")

export const createProjectStore = (aOptions: ProjectStoreOptions): ProjectStore => {
  return new ProjectStoreImpl(aOptions)
}

// --- user-data root migration (PR3.2, PR-D6) --------------------------------------------------

export interface ProjectsMigrationSummary {
  readonly copied: number
  readonly skipped: number
}

const directoryExists = async (aPath: string): Promise<boolean> => {
  try {
    return (await stat(aPath)).isDirectory()
  } catch {
    return false
  }
}

const copyDirRecursive = async (aFromDir: string, aToDir: string): Promise<void> => {
  await mkdir(aToDir, { recursive: true })
  const entries = await readdir(aFromDir, { withFileTypes: true })

  for (const entry of entries) {
    const from = join(aFromDir, entry.name)
    const to = join(aToDir, entry.name)
    if (entry.isDirectory()) {
      await copyDirRecursive(from, to)
    } else if (entry.isFile()) {
      await copyFile(from, to)
    }
  }
}

/** Copy every project folder from <fromRoot>/projects into <toRoot>/projects. A folder that
 *  already exists at the destination is left untouched (skipped); the source is never modified —
 *  the old root stays intact as a manual fallback (plan: no auto-delete). */
export const copyProjectsTree = async (aFromRoot: string, aToRoot: string): Promise<ProjectsMigrationSummary> => {
  const fromDir = join(resolve(aFromRoot), PROJECTS_DIR_NAME)
  const toDir = join(resolve(aToRoot), PROJECTS_DIR_NAME)
  if (pathCaseKey(fromDir) === pathCaseKey(toDir)) {
    return { copied: 0, skipped: 0 }
  }

  let entries: Dirent[]
  try {
    entries = await readdir(fromDir, { withFileTypes: true })
  } catch {
    return { copied: 0, skipped: 0 }
  }

  let copied = 0
  let skipped = 0
  for (const entry of entries) {
    // NP7.5: отложенные папки «Очистить» — мусор, а не проекты. В новом корне их не подобрал бы
    // никто: noname там — другой путь, другой id, и остаток старого id не совпал бы ни с одним.
    if (!entry.isDirectory() || entry.name === RESET_TRASH_DIR_NAME) {
      continue
    }

    const target = join(toDir, entry.name)
    if (await directoryExists(target)) {
      skipped += 1
      continue
    }

    await copyDirRecursive(join(fromDir, entry.name), target)
    copied += 1
  }

  return { copied, skipped }
}
