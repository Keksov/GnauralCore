// ЗАМОК QF9 (F-0074) — ОТКАЗ `/api/project-settings` ВО ВКЛАДКЕ НАСТРОЕК: СЛОВАМИ ИНТЕРФЕЙСА И ПО ПРИЧИНАМ.
//
// ЗАЧЕМ ОН. Замерено пробой QF9 на собранном приложении: поле «Папка пользовательских данных»
// показывало дословно «userDataRoot must point to an existing directory» (нет такой папки) и
// «userDataRoot is outside the sandbox write fence (MW_WRITE_FENCE): C:\…» (папка вне песочницы) —
// английский текст сервера с именем поля протокола, на любом языке интерфейса.
//
// КАК УСТРОЕН. Настоящее всё, кроме сервера (память «Call the real function in probes»):
//   * отказ — настоящий `ProjectApiError` с ДОСЛОВНЫМ текстом и кодом ответа сервера; что фразы и
//     коды именно такие, сверяется по ИСХОДНИКУ сервера (с GCY3.6 — ручки компонента,
//     GnauralCore/server/server-routes.ts; до него — MindWaveCore/server/server.ts), а не по
//     памяти: правка фразы на сервере краснеет здесь, а не уходит молча в общую причину;
//   * разбор и строка — настоящие `projectSettingsFailureReason` / `projectSettingsFailureMessage`;
//   * перевод — настоящий vue-i18n над настоящими ru.json/en.json;
//   * проводка — сама вкладка: обе ветки отказа (загрузка и сохранение) обязаны идти через эту
//     функцию, а не класть в поле `error.message` (проверка по исходнику вкладки — SFC в `bun test`
//     не монтируется, а правило «строка поля = эта функция» и есть то, что сломалось).
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { AudioApiError } from '../audio-api'
import type { UiTranslate } from '../i18n'
import { ProjectApiError } from '../project-api'
import {
  audioCacheFailureMessage,
  audioCacheUndeletedMessage,
  isProjectAlreadyGone,
  isProjectImportConflict,
  orphanGcFailureMessage,
  projectImportFailureMessage,
  projectRowFailureMessage,
  projectSettingsFailureMessage,
  projectSettingsFailureReason,
  projectsListFailureMessage,
  SERVER_IMPORT_EXISTS_PHRASE,
  SERVER_MISSING_FOLDER_PHRASE,
  SERVER_NOT_A_BUNDLE_PHRASE,
  SERVER_PROJECT_GONE_PHRASE,
  SERVER_SOURCE_EMPTY_PHRASE,
  SERVER_SOURCE_MISSING_PHRASE,
  SERVER_SOURCE_NOT_FILE_PHRASE,
  settingsActionFailureReason,
} from './project-settings-failure'

type Translate = UiTranslate

function makeTranslate(aLocale: 'ru' | 'en'): Translate {
  const i18n = createI18n({
    locale: aLocale,
    fallbackLocale: 'en',
    legacy: false,
    missingWarn: false,
    fallbackWarn: false,
    messages: { en, ru } as Record<string, any>,
  })
  const global = i18n.global as unknown as { t: Translate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

const T = { ru: makeTranslate('ru'), en: makeTranslate('en') }

/** Исходник ручек сервера: .../GnauralCore/ui/settings → .../GnauralCore/server/server-routes.ts (GCY3.6;
 *  до него ручки жили в MindWaveCore/server/server.ts). */
const SERVER_TS = resolve(import.meta.dir, '..', '..', 'server', 'server-routes.ts')
const WRITE_FENCE_TS = resolve(import.meta.dir, '..', '..', 'server', 'write-fence.ts')
const TAB_VUE = resolve(import.meta.dir, 'GnauralSettingsTab.vue')

function readSource(aPath: string): string {
  try {
    return readFileSync(aPath, 'utf8')
  } catch (error) {
    // Отказ, а не пропуск: без исходника сервера замок сверял бы фразы с самим собой.
    throw new Error(`исходник не прочитан (${aPath}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Маршрут project-settings в server-routes.ts: от его условия до следующего маршрута (new-project-defaults). */
function projectSettingsRoute(): string {
  const text = readSource(SERVER_TS)
  const start = text.indexOf('segments[1] === "project-settings"')
  const end = text.indexOf('segments[1] === "new-project-defaults"', start)
  if (start < 0 || end < 0) throw new Error('маршрут project-settings в server-routes.ts не найден — разметка сервера сменилась')
  return text.slice(start, end)
}

interface Case {
  readonly name: string
  readonly error: unknown
  readonly reasonKey: string
}

const FENCE_TEXT = 'userDataRoot is outside the sandbox write fence (MW_WRITE_FENCE): C:\\Users\\1\\AppData\\Local\\Temp\\mindwave-uitest\\qf9'

/** Каталог отказов ручки — каждый, что есть в маршруте, плюс сеть. */
const CASES: readonly Case[] = [
  { name: 'нет такой папки (400)', error: new ProjectApiError(SERVER_MISSING_FOLDER_PHRASE, 400), reasonKey: 'settings.projectsRootReasonMissing' },
  { name: 'папка вне забора песочницы (403)', error: new ProjectApiError(FENCE_TEXT, 403), reasonKey: 'settings.projectsRootReasonFence' },
  // Сбой переноса проектов («Скопировать»): голый fs-текст под 400 из catch маршрута.
  { name: 'перенос: нет прав (400 EACCES)', error: new ProjectApiError("EACCES: permission denied, mkdir 'D:\\data\\projects'", 400), reasonKey: 'audio.projectNameReasonAccess' },
  { name: 'перенос: нет прав (400 EPERM)', error: new ProjectApiError("EPERM: operation not permitted, copyfile 'C:\\a' -> 'D:\\b'", 400), reasonKey: 'audio.projectNameReasonAccess' },
  { name: 'перенос: нет места (400 ENOSPC)', error: new ProjectApiError('ENOSPC: no space left on device, write', 400), reasonKey: 'audio.projectNameReasonNoSpace' },
  { name: 'перенос: неизвестный код (400 EIO)', error: new ProjectApiError('EIO: i/o error, write', 400), reasonKey: 'audio.projectNameReasonOtherCode' },
  { name: 'форма запроса (400)', error: new ProjectApiError('userDataRoot must be provided as a string', 400), reasonKey: 'audio.projectNameReasonBadRequest' },
  { name: 'тело не JSON (400)', error: new ProjectApiError('Invalid JSON body', 400), reasonKey: 'audio.projectNameReasonBadRequest' },
  { name: 'сервер не ответил', error: new TypeError('Failed to fetch'), reasonKey: 'audio.projectNameReasonNetwork' },
  { name: 'сервер упал (500)', error: new ProjectApiError('Request failed with status 500', 500), reasonKey: 'audio.projectNameReasonOther' },
  { name: 'старый сервер (404)', error: new ProjectApiError('API route not found', 404), reasonKey: 'audio.projectNameReasonRouteMissing' },
]

const serverText = (aError: unknown): string => (aError instanceof Error ? aError.message : String(aError))

/** Код ошибки — не слово сервера, а имя, по которому ищут: ему в строке место (как у формы имени). */
const withoutErrorCode = (aText: string): string => aText.replace(/\bE[A-Z]{2,}\b/gu, '')

describe('QF9 (F-0074): отказ project-settings называет свою причину', () => {
  test('каждый отказ ручки — своей причиной', () => {
    const wrong = CASES
      .map(({ name, error, reasonKey }) => ({ name, expected: reasonKey, actual: projectSettingsFailureReason(error).reasonKey }))
      .filter((aRow) => aRow.actual !== aRow.expected)
    expect(wrong).toEqual([])
  })

  // Дословные случаи находки: две строки, которые владелец видел в поле.
  test('нет папки и вне песочницы — по-русски, своими словами', () => {
    expect(projectSettingsFailureMessage(CASES[0]!.error, 'save', T.ru))
      .toBe('Папка не сохранена: по этому пути нет папки — укажите существующую папку')
    expect(projectSettingsFailureMessage(CASES[1]!.error, 'save', T.ru)).toContain('песочниц')
    expect(projectSettingsFailureMessage(CASES[0]!.error, 'save', T.en))
      .toBe('The folder was not saved: there is no folder at this path — specify an existing folder')
  })

  test('русская строка — ни одной латинской буквы (кроме кода ошибки), обе операции', () => {
    const latin = CASES.flatMap(({ name, error }) => (['load', 'save'] as const)
      .map((aOperation) => projectSettingsFailureMessage(error, aOperation, T.ru))
      .filter((aText) => /[A-Za-z]/u.test(withoutErrorCode(aText)))
      .map((aText) => `${name} → ${aText}`))
    expect(latin).toEqual([])
  })

  test('английская строка не повторяет текста сервера', () => {
    const echoes = CASES.flatMap(({ name, error }) => (['load', 'save'] as const)
      .map((aOperation) => projectSettingsFailureMessage(error, aOperation, T.en))
      .filter((aText) => aText.includes(serverText(error)) || aText.includes(serverText(error).slice(0, 20)) || aText.includes('userDataRoot'))
      .map((aText) => `${name} → ${aText}`))
    expect(echoes).toEqual([])
  })

  test('каждый ключ резолвится в обеих локалях; загрузка и сохранение говорят разное', () => {
    const broken = CASES.flatMap(({ name, error }) => (['ru', 'en'] as const).flatMap((aLocale) => (['load', 'save'] as const)
      .map((aOperation) => projectSettingsFailureMessage(error, aOperation, T[aLocale]))
      .filter((aText) => aText.includes('settings.') || aText.includes('audio.'))
      .map((aText) => `${name} (${aLocale}) → ${aText}`)))
    expect(broken).toEqual([])
    expect(projectSettingsFailureMessage(CASES[8]!.error, 'load', T.ru))
      .not.toBe(projectSettingsFailureMessage(CASES[8]!.error, 'save', T.ru))
  })
})

describe('QF9 (F-0074): фразы и коды — те, что шлёт сервер (сверка по исходнику)', () => {
  test('«нет папки» — дословная фраза маршрута, под 400', () => {
    expect(projectSettingsRoute()).toContain(`errorResponse(400, "${SERVER_MISSING_FOLDER_PHRASE}")`)
  })

  test('403 у маршрута один — забор песочницы; по коду его и узнаём', () => {
    const route = projectSettingsRoute()
    expect(route.match(/errorResponse\(403,[^)]*\)/gu)).toEqual(['errorResponse(403, fenceProblem)'])
    expect(route).toContain('userDataRootFenceProblem(writeFenceRoot, userDataRoot)')
    // И текст забора — тот, что в каталоге выше (его английская подробность в строку не попадает).
    expect(readSource(WRITE_FENCE_TS)).toContain('`userDataRoot is outside the sandbox write fence (MW_WRITE_FENCE): ${aUserDataRoot}`')
  })

  test('сбой переноса проектов приходит под 400 текстом исключения — разбор по коду fs', () => {
    const route = projectSettingsRoute()
    expect(route).toContain('migrated = await copyProjectsTree(previousRoot, nextRoot)')
    expect(route).toContain('return errorResponse(400, message)')
  })
})

describe('QF9 (F-0074): вкладка Настроек показывает отказ ТОЛЬКО через этот разбор', () => {
  const tab = readSource(TAB_VUE)

  test('загрузка и сохранение настройки папки — через projectSettingsFailureMessage', () => {
    // Признаки, а не вся вкладка в сообщении о падении: так красное читается с одного взгляда.
    expect({
      load: tab.includes("projectsError.value = projectSettingsError(error, 'load')"),
      save: tab.includes("projectsError.value = projectSettingsError(error, 'save')"),
      viaRule: tab.includes('projectSettingsFailureMessage(aError, aOperation,'),
    }).toEqual({ load: true, save: true, viaRule: true })
  })

  test('сырой текст ошибки в поле больше не кладётся', () => {
    expect(tab.match(/projectsError\.value = error instanceof Error/gu) ?? []).toEqual([])
  })
})

// ---- QF11 (F-0077, F-0078): прочие действия вкладки — разбор причин и сверка фраз с сервером --------
//
// Проводку (вкладка зовёт эти правила, сообщение одно, журнал забывается только за удалением) держит
// settings-tab-actions.test.ts настоящим setup() вкладки. Здесь — правило причины и то, что фразы, по
// которым различаются отказы с одним кодом, ДОСЛОВНО те, что пишет сервер.

const PROJECT_STORE_TS = resolve(import.meta.dir, '..', '..', 'server', 'project-store.ts')

describe('QF11 (F-0077): причина отказа действия вкладки', () => {
  const rows: readonly (readonly [string, unknown, string])[] = [
    ['привязка: нет файла (404)', new ProjectApiError(SERVER_SOURCE_MISSING_PHRASE, 404), 'settings.projectsReasonSourceMissing'],
    ['привязка: не файл (400)', new ProjectApiError(SERVER_SOURCE_NOT_FILE_PHRASE, 400), 'settings.projectsReasonSourceNotFile'],
    ['привязка: путь пуст (400)', new ProjectApiError(SERVER_SOURCE_EMPTY_PHRASE, 400), 'settings.projectsReasonSourceEmpty'],
    ['проекта уже нет (404)', new ProjectApiError(SERVER_PROJECT_GONE_PHRASE, 404), 'settings.projectsReasonGone'],
    ['папку держит программа (500 EBUSY)', new ProjectApiError("EBUSY: resource busy or locked, rmdir 'C:\\p'", 500), 'audio.projectNameReasonBusy'],
    ['сервер не ответил', new TypeError('Failed to fetch'), 'audio.projectNameReasonNetwork'],
    // Отказ audioApi разбирается тем же разбором (статус тот же), а не зачисляется в «сеть».
    ['кэш: старый сервер (404)', new AudioApiError(404, 'API route not found'), 'audio.projectNameReasonRouteMissing'],
    ['кэш: сбой на диске (500 EPERM)', new AudioApiError(500, "EPERM: operation not permitted, unlink 'C:\\c.wav'"), 'audio.projectNameReasonAccess'],
    ['кэш: не тот файл (400)', new AudioApiError(400, 'cacheFile is not inside the cache directory'), 'audio.projectNameReasonBadRequest'],
  ]

  test('каждый отказ — своей причиной', () => {
    expect(rows
      .map(([name, error, expected]) => ({ name, expected, actual: settingsActionFailureReason(error).reasonKey }))
      .filter((aRow) => aRow.actual !== aRow.expected)).toEqual([])
  })

  test('импорт: «не экспорт» — та же подпись, что у разбора на клиенте; 409 «уже есть» — вопрос, а не отказ', () => {
    expect(projectImportFailureMessage(new ProjectApiError(SERVER_NOT_A_BUNDLE_PHRASE, 400), T.ru))
      .toBe('Файл не похож на экспорт проекта (.scpexport.json).')
    expect(isProjectImportConflict(new ProjectApiError(SERVER_IMPORT_EXISTS_PHRASE, 409))).toBe(true)
    // Другой 409 (например, от журнала) — не повод предлагать замену.
    expect(isProjectImportConflict(new ProjectApiError('Commit chain conflict', 409))).toBe(false)
  })

  test('удаление: «проекта нет» — это достигнутая цель; «маршрута нет» (тоже 404) — нет', () => {
    expect({
      gone: isProjectAlreadyGone(new ProjectApiError(SERVER_PROJECT_GONE_PHRASE, 404)),
      routeMissing: isProjectAlreadyGone(new ProjectApiError('API route not found', 404)),
      sourceMissing: isProjectAlreadyGone(new ProjectApiError(SERVER_SOURCE_MISSING_PHRASE, 404)),
      network: isProjectAlreadyGone(new TypeError('Failed to fetch')),
    }).toEqual({ gone: true, routeMissing: false, sourceMissing: false, network: false })
  })

  test('сборка сирот: при нуле удалённых — «не удалены», а не «не все (0 из N)»', () => {
    const error = new TypeError('Failed to fetch')
    expect(orphanGcFailureMessage(0, 2, error, T.ru)).toBe(
      'Осиротевшие проекты не удалены: сервер не ответил — проверьте, что программа запущена, и повторите',
    )
    expect(orphanGcFailureMessage(1, 2, error, T.ru)).toStartWith('Удалены не все осиротевшие проекты (1 из 2): ')
  })

  test('кэш: ответ с `failed` — сколько не удалено и почему (код fs); без `failed` — молчание', () => {
    expect(audioCacheUndeletedMessage({ deleted: 2, failed: [{ code: 'EBUSY' }] }, T.ru)).toBe(
      'Не удалено файлов кэша: 1 из 3 — файл или папка заняты другой программой — остановите воспроизведение и повторите',
    )
    expect(audioCacheUndeletedMessage({ deleted: 0, failed: [{ code: 'EPERM' }] }, T.en)).toBe(
      '1 of 1 cache files were not deleted — no write access — the drive does not exist, the folder is write-protected, or it is in use by another program',
    )
    expect(audioCacheUndeletedMessage({ deleted: 0, failed: [{ code: '' }] }, T.ru)).toBe('Не удалено файлов кэша: 1 из 1 — непредвиденный сбой на сервере')
    // Сервер прошлой сборки поля `failed` не шлёт; всё удалено — сообщения нет.
    expect([audioCacheUndeletedMessage({ deleted: 3 }, T.ru), audioCacheUndeletedMessage({ deleted: 3, failed: [] }, T.ru)]).toEqual([null, null])
  })

  test('все подписи действий резолвятся в обеих локалях и не повторяют текста сервера', () => {
    const error = new ProjectApiError("EBUSY: resource busy or locked, rmdir 'C:\\p'", 500)
    const texts = (['ru', 'en'] as const).flatMap((aLocale) => [
      ...(['relink', 'delete', 'export', 'reveal'] as const).map((aAction) => projectRowFailureMessage(error, aAction, 'x.gnaural', T[aLocale])),
      projectsListFailureMessage(error, T[aLocale]),
      projectImportFailureMessage(error, T[aLocale]),
      orphanGcFailureMessage(1, 3, error, T[aLocale]),
      audioCacheFailureMessage(error, 'load', T[aLocale]),
      audioCacheFailureMessage(error, 'delete', T[aLocale]),
    ])
    expect(texts.filter((aText) => aText.includes('settings.') || aText.includes('audio.') || aText.includes('resource busy') || aText.includes('{'))).toEqual([])
    expect(new Set(texts).size).toBe(texts.length)
  })
})

describe('QF11: фразы отказов — те, что шлёт сервер (сверка по исходнику project-store.ts / server-routes.ts)', () => {
  test('каждая фраза стоит в project-store.ts под своим кодом', () => {
    const store = readSource(PROJECT_STORE_TS)
    expect({
      gone: store.includes(`new ProjectStoreError(404, "${SERVER_PROJECT_GONE_PHRASE}")`),
      sourceMissing: store.includes(`new ProjectStoreError(404, "${SERVER_SOURCE_MISSING_PHRASE}")`),
      notFile: store.includes(`new ProjectStoreError(400, "${SERVER_SOURCE_NOT_FILE_PHRASE}")`),
      empty: store.includes(`new ProjectStoreError(400, "${SERVER_SOURCE_EMPTY_PHRASE}")`),
      notBundle: store.includes(`new ProjectStoreError(400, "${SERVER_NOT_A_BUNDLE_PHRASE}")`),
      importExists: store.includes(`new ProjectStoreError(409, "${SERVER_IMPORT_EXISTS_PHRASE}")`),
    }).toEqual({ gone: true, sourceMissing: true, notFile: true, empty: true, notBundle: true, importExists: true })
  })

  // Замечание 6 критика QF11: у «Открыть папку» «Project not found» пишет САМ маршрут, а не стор.
  test('«Открыть папку»: 404 «проекта нет» — та же фраза в маршруте server-routes.ts', () => {
    const server = readSource(SERVER_TS)
    const start = server.indexOf('segments[2] === "reveal"')
    if (start < 0) throw new Error('маршрут reveal в server-routes.ts не найден — разметка сервера сменилась')
    expect(server.slice(start, start + 1200)).toContain(`errorResponse(404, "${SERVER_PROJECT_GONE_PHRASE}")`)
  })

  test('стор отдаёт отказы клиенту как есть — статус и текст (mapProjectStoreError)', () => {
    const server = readSource(SERVER_TS)
    const start = server.indexOf('const mapProjectStoreError')
    expect(start).toBeGreaterThan(0)
    expect(server.slice(start, start + 300)).toContain('return errorResponse(aError.status, aError.message)')
  })
})
