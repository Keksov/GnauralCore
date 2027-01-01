// GCY3.4 (план gnauralcity, GCY-D24): настройки компонента GnauralCore на сервере — в СВОЁМ файле.
//
// ЧТО ЗДЕСЬ ХРАНИТСЯ. Две настройки, которые принадлежат аудио-компоненту, а жили в чужой базе — в
// таблице `app_settings` базы журнала BodyMonitor (`MindWaveCore/server/log-db.ts`):
//   * `userDataRoot` — корень пользовательских данных (папки проектов, noname, кэши). Пустая строка —
//     «не задан»: действует корень по умолчанию, который знает хост (PR-D6);
//   * `newProjectDefaults` — умолчания нового проекта, присланные клиентом (NP-D16, NP-D20). `null` —
//     «не присылали»: своих сервер не придумывает, и `--fallback-duration` тогда не подставляется.
// И третья, своя с рождения (analysis-memory AMS1.2, F-0131, AMS-D2):
//   * `analysisMemory` — память анализов спектра: «не освобождать закрытые анализы показанного трека» и порог
//     в ГБ (правило — `GnauralCore/ui/settings/analysis-memory.ts`). Поле НЕОБЯЗАТЕЛЬНО: файл без него (все
//     файлы до AMS1.2) — умолчания; негодное значение в файле — умолчание по полю, не отказ (AMS-D4: ошибка этой
//     настройки ничего у пользователя не прячет). Пишется только когда его задали.
//
// И четвёртая, только установленной программы (gnauralcity-release GRL2.4):
//   * `detailedTrail` — писать ли подробный журнал (`ui-diag.log`). Необязательное; нет поля — не писать. Хранится,
//     чтобы пережить перезапуск: ошибку бывает видно только на нём.
//
// ГДЕ ФАЙЛ. `<каталог рантайма хоста>/var/gnaural-settings.json`. Каталог рантайма — параметр хоста
// (GCY-D26: модуль не строит путей от `import.meta.dir`); у MindWave это `server/` или `HK_RUNTIME_DIR`
// песочницы uitest — тот же каталог, в чьём `var/` лежит база журнала. `var/`, а не сам каталог
// рантайма: у MindWave им по умолчанию служит папка ИСХОДНИКОВ сервера, и `var/` в ней — то место, где
// уже живёт всё состояние рантайма (и оно в .gitignore). Не внутри корня данных: корень не может
// храниться внутри самого себя (GCY-D24).
//
// ФОРМАТ. JSON с версией схемы:
//   { "schemaVersion": 1, "userDataRoot": "", "newProjectDefaults": null }
//   (+ необязательное "analysisMemory": { "keepClosedShown": false, "budgetGb": 3 }, "detailedTrail": true)
// Набор полей точный. Чужое или битое содержимое — ГРОМКИЙ отказ (GnauralSettingsError с путём и
// причиной), а не тихое «умолчание»: умолчание для этого файла значит «корень данных по умолчанию»,
// и владелец молча «терял» бы свои проекты. Отсутствующий файл — другое дело: это первый запуск (или
// хост, которому переносить нечего), и тогда действуют умолчания. Перенос из старой базы — забота
// хоста (у MindWave — `MindWaveCore/server/gnaural-settings-migration.ts`), не этого модуля.
//
// ПРОВЕРКА УМОЛЧАНИЙ НОВОГО ПРОЕКТА — ПАРАМЕТР. Правило формы (`checkNewProjectDefaults`) жило в
// `MindWaveCore/server/noname-template.ts`, а модуль хост не импортирует (GCY-D1, GCY-D14) — поэтому хост
// отдаёт функцию. С GCY3.5 (GCY-D4) правило лежит рядом, в `noname-template.ts` этого каталога; параметр
// оставлен — шаг переезда API не меняет (GCY-D12), а кто подставляет правило, решает форма серверного
// модуля (GCY3.6, GCY-D25).
// Одна и та же функция проверяет тело ручки, запись и чтение файла: на диск не попадает то, что этот же
// стор потом отказался бы прочесть.
//
// ЧТЕНИЕ И ЗАПИСЬ СИНХРОННЫ. Файл крошечный, а читают его на каждом вызове (корень данных — на каждой
// операции проекта, длительность — на каждом рендере), как прежде строку SQLite: копия в памяти была
// бы вторым источником правды. Синхронная запись заодно исключает гонку «прочитал — переписал» двух
// одновременных запросов (между чтением и записью нет ни одного `await`), и хост может перенести
// настройки при старте до первого чтения, без top-level await.
//
// ЗАПИСЬ АТОМАРНА: временный файл с точкой рядом (`.gnaural-settings.json.tmp-<uuid>`), fsync, затем
// rename поверх — тот же приём, что у project-store и сохранения редактора. Половины файла на диске не
// бывает: падение процесса до rename оставляет прежний файл (или его отсутствие) и, может быть,
// временный огрызок, который никто не читает. Rename поверх файла, который кто-то держит открытым
// (антивирус, индексатор), на Windows отказывает EPERM/EBUSY — повтор ограничен по образцу
// `renameOverBusyTarget` в project-store (те же паузы, 635 мс в сумме); файл «только для чтения»
// отказывает сразу и своими словами.

import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { NewProjectDefaults } from '../ui/composables/noname-template'
import {
  analysisMemoryBudgetBytes,
  checkAnalysisMemory,
  DEFAULT_ANALYSIS_MEMORY_SETTINGS,
  normalizeAnalysisMemory,
  type AnalysisMemorySettings,
} from '../ui/settings/analysis-memory'
import type { AnalysisMemoryLimits } from './spectrogram-session'
import type { ProjectSettings } from './protocol'

/** Имя файла в `<каталог рантайма>/var/`. */
export const GNAURAL_SETTINGS_FILE_NAME = 'gnaural-settings.json'
/** Версия схемы файла. Другая версия — отказ: файл писала другая сборка, и угадывать её поля нельзя. */
export const GNAURAL_SETTINGS_SCHEMA_VERSION = 1

const RUNTIME_VAR_DIR_NAME = 'var'
const KNOWN_FIELDS: ReadonlySet<string> = new Set(['schemaVersion', 'userDataRoot', 'newProjectDefaults', 'analysisMemory', 'detailedTrail'])

/** Паузы повтора rename поверх занятого файла — те же, что `PROJECT_FILE_RENAME_RETRY_DELAYS_MS`
 *  в project-store (QF8, F-0073): восемь попыток, 635 мс в сумме. */
const RENAME_RETRY_DELAYS_MS: readonly number[] = [5, 10, 20, 40, 80, 160, 320]
const RENAME_BUSY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

export interface GnauralSettings {
  /** Корень пользовательских данных; `""` — не задан, действует корень хоста по умолчанию. */
  readonly userDataRoot: string
  /** Умолчания нового проекта; `null` — клиент их ещё не присылал (NP-D16). */
  readonly newProjectDefaults: NewProjectDefaults | null
  /** AMS-D2: память анализов спектра; нет поля — умолчания (`DEFAULT_ANALYSIS_MEMORY_SETTINGS`). */
  readonly analysisMemory?: AnalysisMemorySettings
  /** GRL2.4: подробный журнал установленной программы включён; нет поля — выключен. */
  readonly detailedTrail?: boolean
}

/** Что действует без файла: первый запуск. */
export const DEFAULT_GNAURAL_SETTINGS: GnauralSettings = Object.freeze({ userDataRoot: '', newProjectDefaults: null })

/** Проверка формы умолчаний нового проекта — та, которой хост проверяет тело ручки (NP-D16). */
export type NewProjectDefaultsValidator = (aValue: unknown) =>
  | { readonly ok: true; readonly defaults: NewProjectDefaults }
  | { readonly ok: false; readonly message: string }

export interface GnauralSettingsStoreOptions {
  /** Каталог рантайма хоста (GCY-D26). Файл ляжет в его `var/`. */
  readonly runtimeDir: string
  readonly checkNewProjectDefaults: NewProjectDefaultsValidator
}

/** Отказ хранилища: файл нечитаем, чужой или битый, либо запись не удалась. Сообщение называет путь.
 *  Статус всегда 500: это беда сервера, а не запроса, и коды 400/403 у ручек настроек уже заняты
 *  причинами, которые клиент узнаёт по коду (403 — забор песочницы). */
export class GnauralSettingsError extends Error {
  public readonly status = 500
  public readonly filePath: string

  public constructor(aFilePath: string, aMessage: string) {
    super(aMessage)
    this.name = 'GnauralSettingsError'
    this.filePath = aFilePath
  }
}

export const isGnauralSettingsError = (aError: unknown): aError is GnauralSettingsError => {
  return aError instanceof GnauralSettingsError
}

export interface GnauralSettingsStore {
  /** Полный путь файла настроек. */
  readonly filePath: string
  /** Есть ли файл (любой — и битый тоже: битый не «отсутствует», он отказ при чтении). */
  exists(): boolean
  /** Настройки из файла; нет файла — умолчания; битый или чужой файл — GnauralSettingsError. */
  read(): GnauralSettings
  /** Записать настройки целиком (атомарно) и вернуть прочитанное обратно с диска. */
  write(aSettings: GnauralSettings): GnauralSettings
  /** Форма ответа ручки `/api/project-settings` (поле `userDataRoot`). */
  getProjectSettings(): ProjectSettings
  /** Сменить корень данных, не трогая умолчания нового проекта. */
  updateUserDataRoot(aUserDataRoot: string): ProjectSettings
  getNewProjectDefaults(): NewProjectDefaults | null
  /** Запомнить умолчания нового проекта, не трогая корень данных. Ответ — прочитанное с диска. */
  updateNewProjectDefaults(aDefaults: NewProjectDefaults): NewProjectDefaults | null
  /** AMS-D2: действующая настройка памяти анализов (нет в файле — умолчания). */
  getAnalysisMemory(): AnalysisMemorySettings
  /** AMS-D2: записать настройку памяти анализов, не трогая прочие поля. Ответ — прочитанное с диска. */
  updateAnalysisMemory(aSettings: AnalysisMemorySettings): AnalysisMemorySettings
  /** GRL2.4: включён ли подробный журнал (нет в файле — нет). */
  getDetailedTrail(): boolean
  updateDetailedTrail(aEnabled: boolean): boolean
}

const isRecordValue = (aValue: unknown): aValue is Record<string, unknown> => {
  return aValue !== null && typeof aValue === 'object' && !Array.isArray(aValue)
}

/** Код ошибки Node/Bun (`ENOENT`, `EPERM`…), если он есть. */
const errorCodeOf = (aError: unknown): string => {
  const code = (aError as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}

const refusal = (aFilePath: string, aReason: string): GnauralSettingsError => {
  return new GnauralSettingsError(
    aFilePath,
    `Gnaural settings file ${aFilePath} ${aReason}. The server does not fall back to the defaults ` +
      '(that would silently switch the user-data root); fix the file or move it aside.',
  )
}

/** Разбор содержимого файла: точный набор полей, версия схемы, та же проверка умолчаний, что у ручки. */
const parseSettingsText = (aText: string, aFilePath: string, aCheck: NewProjectDefaultsValidator): GnauralSettings => {
  // Файл, сохранённый Блокнотом, начинается с BOM — это правка руками, а не порча.
  const text = aText.charCodeAt(0) === 0xfeff ? aText.slice(1) : aText
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw refusal(aFilePath, `is not valid JSON (${error instanceof Error ? error.message : String(error)})`)
  }

  if (!isRecordValue(parsed)) {
    throw refusal(aFilePath, 'is not a JSON object')
  }

  if (parsed.schemaVersion !== GNAURAL_SETTINGS_SCHEMA_VERSION) {
    throw refusal(aFilePath, `has schemaVersion ${JSON.stringify(parsed.schemaVersion) ?? 'undefined'}; this build reads ${GNAURAL_SETTINGS_SCHEMA_VERSION}`)
  }

  const unknownFields = Object.keys(parsed).filter((aKey) => !KNOWN_FIELDS.has(aKey))
  if (unknownFields.length > 0) {
    throw refusal(aFilePath, `has unknown field(s): ${unknownFields.join(', ')}`)
  }

  if (typeof parsed.userDataRoot !== 'string') {
    throw refusal(aFilePath, 'has no string userDataRoot ("" means the default root)')
  }

  if (!('newProjectDefaults' in parsed)) {
    throw refusal(aFilePath, 'has no newProjectDefaults (null means "not sent yet")')
  }

  let newProjectDefaults: NewProjectDefaults | null = null
  if (parsed.newProjectDefaults !== null) {
    const checked = aCheck(parsed.newProjectDefaults)
    if (!checked.ok) {
      throw refusal(aFilePath, `has invalid newProjectDefaults (${checked.message})`)
    }
    newProjectDefaults = checked.defaults
  }

  return {
    userDataRoot: parsed.userDataRoot.trim(),
    newProjectDefaults,
    ...('analysisMemory' in parsed ? { analysisMemory: normalizeAnalysisMemory(parsed.analysisMemory) } : {}),
    ...('detailedTrail' in parsed ? { detailedTrail: parsed.detailedTrail === true } : {}),
  }
}

/** rename временного файла поверх цели: ограниченный повтор занятости, «только для чтения» — сразу. */
const renameOverBusyTargetSync = (aFromPath: string, aToPath: string): void => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(aFromPath, aToPath)
      if (attempt > 0) {
        console.warn(`[gnaural-settings] rename over a busy file succeeded on attempt ${attempt + 1}: ${aToPath}`)
      }
      return
    } catch (error) {
      const code = errorCodeOf(error)
      if (attempt === 0 && (code === 'EPERM' || code === 'EACCES')) {
        let mode: number | null = null
        try {
          mode = statSync(aToPath).mode
        } catch {
          mode = null
        }
        if (mode !== null && (mode & 0o200) === 0) {
          // 500, а не 403, как у документа в редакторе: у ручки `/api/project-settings` код 403 —
          // это забор песочницы, по нему клиент и называет причину (project-settings-failure.ts).
          throw new GnauralSettingsError(aToPath, `Gnaural settings file ${aToPath} is read-only — clear the read-only attribute to save (${code})`)
        }
      }
      const delayMs = RENAME_RETRY_DELAYS_MS[attempt]
      if (!RENAME_BUSY_CODES.has(code) || delayMs === undefined) {
        throw new GnauralSettingsError(aToPath, `Gnaural settings file ${aToPath} could not be replaced (${code || String(error)})`)
      }
      Bun.sleepSync(delayMs)
    }
  }
}

class GnauralSettingsStoreImpl implements GnauralSettingsStore {
  public readonly filePath: string
  private readonly dir: string
  private readonly check: NewProjectDefaultsValidator

  public constructor(aOptions: GnauralSettingsStoreOptions) {
    this.dir = join(aOptions.runtimeDir, RUNTIME_VAR_DIR_NAME)
    this.filePath = join(this.dir, GNAURAL_SETTINGS_FILE_NAME)
    this.check = aOptions.checkNewProjectDefaults
  }

  public exists(): boolean {
    try {
      statSync(this.filePath)
      return true
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        return false
      }
      // Есть, но не stat-ится (нет доступа) — это не «нет файла»: пусть read() скажет, что с ним.
      return true
    }
  }

  public read(): GnauralSettings {
    let text: string
    try {
      text = readFileSync(this.filePath, 'utf8')
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT') {
        return DEFAULT_GNAURAL_SETTINGS
      }
      throw refusal(this.filePath, `cannot be read (${code || String(error)})`)
    }

    return parseSettingsText(text, this.filePath, this.check)
  }

  public write(aSettings: GnauralSettings): GnauralSettings {
    let newProjectDefaults: NewProjectDefaults | null = null
    if (aSettings.newProjectDefaults !== null) {
      const checked = this.check(aSettings.newProjectDefaults)
      if (!checked.ok) {
        // Вызывающий обязан проверить форму сам (ручка отвечает 400); сюда негодное значение
        // доходит только ошибкой в коде — и на диск оно не попадёт.
        throw new GnauralSettingsError(this.filePath, `Refusing to write invalid newProjectDefaults to ${this.filePath}: ${checked.message}`)
      }
      newProjectDefaults = checked.defaults
    }

    let analysisMemory: AnalysisMemorySettings | undefined
    if (aSettings.analysisMemory !== undefined) {
      const checked = checkAnalysisMemory(aSettings.analysisMemory)
      if (!checked.ok) {
        // Как и с умолчаниями: ручка отвечает 400 сама, сюда негодное доходит только ошибкой в коде.
        throw new GnauralSettingsError(this.filePath, `Refusing to write invalid analysisMemory to ${this.filePath}: ${checked.message}`)
      }
      analysisMemory = checked.settings
    }

    const content = {
      schemaVersion: GNAURAL_SETTINGS_SCHEMA_VERSION,
      userDataRoot: aSettings.userDataRoot.trim(),
      newProjectDefaults,
      ...(analysisMemory === undefined ? {} : { analysisMemory }),
      ...(aSettings.detailedTrail === undefined ? {} : { detailedTrail: aSettings.detailedTrail }),
    }
    this.writeFileAtomic(`${JSON.stringify(content, null, 2)}\n`)
    return this.read()
  }

  public getProjectSettings(): ProjectSettings {
    return { userDataRoot: this.read().userDataRoot }
  }

  public updateUserDataRoot(aUserDataRoot: string): ProjectSettings {
    const written = this.write({ ...this.read(), userDataRoot: aUserDataRoot })
    return { userDataRoot: written.userDataRoot }
  }

  public getNewProjectDefaults(): NewProjectDefaults | null {
    return this.read().newProjectDefaults
  }

  public updateNewProjectDefaults(aDefaults: NewProjectDefaults): NewProjectDefaults | null {
    return this.write({ ...this.read(), newProjectDefaults: aDefaults }).newProjectDefaults
  }

  public getAnalysisMemory(): AnalysisMemorySettings {
    return this.read().analysisMemory ?? DEFAULT_ANALYSIS_MEMORY_SETTINGS
  }

  public updateAnalysisMemory(aSettings: AnalysisMemorySettings): AnalysisMemorySettings {
    return this.write({ ...this.read(), analysisMemory: aSettings }).analysisMemory ?? DEFAULT_ANALYSIS_MEMORY_SETTINGS
  }

  public getDetailedTrail(): boolean {
    return this.read().detailedTrail === true
  }

  public updateDetailedTrail(aEnabled: boolean): boolean {
    return this.write({ ...this.read(), detailedTrail: aEnabled }).detailedTrail === true
  }

  private writeFileAtomic(aText: string): void {
    const tempFilePath = join(this.dir, `.${GNAURAL_SETTINGS_FILE_NAME}.tmp-${randomUUID()}`)
    try {
      try {
        mkdirSync(this.dir, { recursive: true })
        const fd = openSync(tempFilePath, 'wx')
        try {
          writeSync(fd, aText)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        throw new GnauralSettingsError(this.filePath, `Gnaural settings could not be written next to ${this.filePath} (${errorCodeOf(error) || String(error)})`)
      }
      renameOverBusyTargetSync(tempFilePath, this.filePath)
    } finally {
      try {
        rmSync(tempFilePath, { force: true })
      } catch {
        // Огрызок временного файла никто не читает; уборка не имеет права сорвать запись.
      }
    }
  }
}

/** AMS-D2: пределы сессии спектрограммы из стора — ровно то, что сессия спросит в момент вытеснения. */
export const readAnalysisMemoryLimits = (aStore: Pick<GnauralSettingsStore, 'getAnalysisMemory'>): AnalysisMemoryLimits => {
  const settings = aStore.getAnalysisMemory()
  return { keepClosedShown: settings.keepClosedShown, budgetBytes: analysisMemoryBudgetBytes(settings) }
}

/** Хранилище настроек компонента в `<aOptions.runtimeDir>/var/gnaural-settings.json`. Файл при
 *  создании не трогается: до первой записи действуют умолчания. */
export const createGnauralSettingsStore = (aOptions: GnauralSettingsStoreOptions): GnauralSettingsStore => {
  return new GnauralSettingsStoreImpl(aOptions)
}
