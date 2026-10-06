// ЗАМОК QF9 (F-0075) — СООБЩЕНИЕ О СБОЕ СТАРТА ГОВОРИТ, ЧТО НЕ УДАЛОСЬ, И НЕ ГОВОРИТ ПРО ПРАВКУ.
//
// ЗАЧЕМ ОН. Замерено пробой QF9 на собранном приложении (create-default обрывается соединением):
// владелец получал ДВА сообщения — тост «Сервер не отвечает: правка не записана… Повторите правку»
// (правок на старте нет) и «Не удалось открыть проект по умолчанию (noname): Failed to fetch.
// Программа работает…» с сырым текстом браузера внутри русской фразы. Тост у create-default выключен
// (его запирает request-failure-voice.test.ts); здесь — единственное оставшееся сообщение.
//
// Настоящее всё: `startupFailureMessage` — та функция, которую зовёт AudioPage (что зовёт именно
// её, сверяет key-references.test.ts), виды отказа — настоящий `describeProjectApiFailure` над
// настоящими ошибками, перевод — настоящий vue-i18n над ru.json/en.json.
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'
import { describeProjectApiFailure, ProjectApiError, type ProjectApiFailure } from '../project-api'
import { startupFailureMessage, type StartupFailureStage } from './startup-failure-notice'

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

interface Case {
  readonly name: string
  readonly failure: ProjectApiFailure
  readonly stage: StartupFailureStage
}

/** Отказы create-default — тем путём, каким их разбирает стор старта (`describeProjectApiFailure`). */
const fromError = (aName: string, aError: unknown, aStage: StartupFailureStage = 'request'): Case =>
  ({ name: aName, failure: describeProjectApiFailure(aError), stage: aStage })

const CASES: readonly Case[] = [
  // Случай находки дословно: сервер не слушает — браузер говорит «Failed to fetch».
  fromError('сервер не слушает', new TypeError('Failed to fetch')),
  fromError('сервер молчит (срок)', new DOMException('Ответа нет 3000 мс', 'TimeoutError')),
  fromError('старый сервер', new ProjectApiError('API route not found', 404)),
  // 400 у create-default — отвергнутые умолчания Настроек (noname-template.ts на сервере).
  fromError('умолчания не приняты', new ProjectApiError("new-project defaults: a `defaults` object is required (the client's Settings own them, NP-D16)", 400)),
  // `rethrowAsBusyConflict` при записи заготовки.
  fromError('noname занят', new ProjectApiError('noname.gnaural is held by another process (EPERM) — stop playback and retry', 409)),
  fromError('нет прав на documents', new ProjectApiError("EACCES: permission denied, mkdir 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents'", 500)),
  // Ответ получен, но открыть его не вышло — поломка клиента (stores/startup-project.ts, stage 'open').
  { name: 'редактор не открыл noname', failure: { kind: 'other', message: "Cannot read properties of undefined (reading 'path')" }, stage: 'open' },
]

/** Допустимые латинские слова в русской строке: имя документа и код ошибки fs. */
const withoutAllowedLatin = (aText: string): string => aText.replace(/\bnoname\b/gu, '').replace(/\bE[A-Z]{2,}\b/gu, '')

const render = (aLocale: 'ru' | 'en', aCase: Case): string => startupFailureMessage(aCase.failure, aCase.stage, T[aLocale])

describe('QF9 (F-0075): сообщение о сбое старта', () => {
  test('сервер не ответил — «noname не открыт», без слова о правке и без текста браузера', () => {
    const ruText = render('ru', CASES[0]!)
    expect(ruText).toBe('Сервер не ответил, и проект по умолчанию (noname) не открыт. Программа работает: откройте файл вручную; если сервер так и не ответит — перезапустите программу.')
    expect(render('ru', CASES[1]!)).toBe(ruText)
    const enText = render('en', CASES[0]!)
    expect({ enText, echo: enText.includes('Failed to fetch'), edit: /\bedits?\b/iu.test(enText) })
      .toEqual({ enText, echo: false, edit: false })
  })

  test('ни в одном случае старт не говорит про правку', () => {
    const edits = CASES.flatMap((aCase) => [
      ...(/правк/iu.test(render('ru', aCase)) ? [`${aCase.name} (ru) → ${render('ru', aCase)}`] : []),
      ...(/\bedits?\b/iu.test(render('en', aCase)) ? [`${aCase.name} (en) → ${render('en', aCase)}`] : []),
    ])
    expect(edits).toEqual([])
  })

  test('русская строка — без латиницы (кроме noname и кода ошибки); английская — без текста сбоя', () => {
    const latin = CASES.filter((aCase) => /[A-Za-z]/u.test(withoutAllowedLatin(render('ru', aCase))))
      .map((aCase) => `${aCase.name} → ${render('ru', aCase)}`)
    const echoes = CASES.filter((aCase) => render('en', aCase).includes(aCase.failure.message.slice(0, 20)))
      .map((aCase) => `${aCase.name} → ${render('en', aCase)}`)
    expect({ latin, echoes }).toEqual({ latin: [], echoes: [] })
  })

  test('каждый случай назван своей причиной', () => {
    // Срок и «не слушает» — одно и то же для владельца (одна строка); остальные все различаются.
    expect(new Set(CASES.map((aCase) => render('ru', aCase))).size).toBe(CASES.length - 1)
    expect(render('ru', CASES[2]!)).toContain('обновите программу')
    expect(render('ru', CASES[3]!)).toContain('умолчания нового проекта')
    expect(render('ru', CASES[4]!)).toContain('заняты другой программой')
    expect(render('ru', CASES[5]!)).toContain('нет доступа на запись')
  })

  // Поломка открытия — не сбой сервера (шапка stores/startup-project.ts): сказать «на сервере» — увести поиск не туда.
  test('редактор не открыл полученный noname — без «сервера» в причине', () => {
    const ruText = render('ru', CASES[6]!)
    expect(ruText).toContain('получен, но редактор его не открыл')
    expect(ruText).not.toMatch(/сервер/iu)
    expect(render('en', CASES[6]!)).not.toMatch(/server/iu)
  })

  test('каждый ключ резолвится в обеих локалях (t не вернул сам ключ)', () => {
    const broken = CASES.flatMap((aCase) => (['ru', 'en'] as const)
      .map((aLocale) => render(aLocale, aCase))
      .filter((aText) => aText.includes('audio.') || aText.includes('{reason}'))
      .map((aText) => `${aCase.name} → ${aText}`))
    expect(broken).toEqual([])
  })
})
