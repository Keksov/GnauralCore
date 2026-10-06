// ЗАМОК QF9 (F-0074) — ОТКАЗ `/api/project-settings` ВО ВКЛАДКЕ НАСТРОЕК: СЛОВАМИ ИНТЕРФЕЙСА И ПО ПРИЧИНАМ.
//
// ЗАЧЕМ ОН. Замерено пробой QF9 на собранном приложении: поле «Папка пользовательских данных»
// показывало дословно «userDataRoot must point to an existing directory» (нет такой папки) и
// «userDataRoot is outside the sandbox write fence (MW_WRITE_FENCE): C:\…» (папка вне песочницы) —
// английский текст сервера с именем поля протокола, на любом языке интерфейса.
//
// КАК УСТРОЕН. Настоящее всё, кроме сервера (память «Call the real function in probes»):
//   * отказ — настоящий `ProjectApiError` с ДОСЛОВНЫМ текстом и кодом ответа сервера; что фразы и
//     коды именно такие, сверяется по ИСХОДНИКУ сервера (MindWaveCore/server/server.ts), а не по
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
import type { UiTranslate } from '../i18n'
import { ProjectApiError } from '../project-api'
import {
  projectSettingsFailureMessage,
  projectSettingsFailureReason,
  SERVER_MISSING_FOLDER_PHRASE,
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

/** Исходник сервера: .../GnauralCore/ui/settings → .../MindWaveCore/server/server.ts. */
const SERVER_TS = resolve(import.meta.dir, '..', '..', '..', 'MindWaveCore', 'server', 'server.ts')
const WRITE_FENCE_TS = resolve(import.meta.dir, '..', '..', '..', 'MindWaveCore', 'server', 'write-fence.ts')
const TAB_VUE = resolve(import.meta.dir, 'GnauralSettingsTab.vue')

function readSource(aPath: string): string {
  try {
    return readFileSync(aPath, 'utf8')
  } catch (error) {
    // Отказ, а не пропуск: без исходника сервера замок сверял бы фразы с самим собой.
    throw new Error(`исходник не прочитан (${aPath}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Маршрут project-settings в server.ts: от его условия до следующего маршрута (new-project-defaults). */
function projectSettingsRoute(): string {
  const text = readSource(SERVER_TS)
  const start = text.indexOf('segments[1] === "project-settings"')
  const end = text.indexOf('segments[1] === "new-project-defaults"', start)
  if (start < 0 || end < 0) throw new Error('маршрут project-settings в server.ts не найден — разметка сервера сменилась')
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
