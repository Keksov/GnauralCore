// ЗАМОК NP7.3 — ОТКАЗ РУЧКИ ПРОЕКТА ГОВОРИТ НА ЯЗЫКЕ ИНТЕРФЕЙСА И НАЗЫВАЕТ СВОЮ ПРИЧИНУ.
//
// ЗАЧЕМ ОН. Отказ, найденный владельцем в форме «Сохранить как…» (приёмка NP7.1), дословно:
// «сообщение на двух языках: Не удалось сохранить копию проекта: имя уже занято (Cannot copy a
// project onto itself: noname.gnaural)». Две беды в одной строке: сырой английский текст сервера,
// подставленный в русскую фразу, и НЕВЕРНАЯ причина — имя не «занято», это тот же самый файл.
//
// КАК УСТРОЕН. Настоящее всё, кроме сервера (память «Call the real function in probes»):
//   * текст отказа — ДОСЛОВНЫЕ фразы `GnauralCore/server/project-store.ts` (они перечислены ниже;
//     правка фразы на сервере обязана покраснеть здесь, а не молча уйти в общую причину);
//   * разбор — настоящие `describeProjectNameFailure` / `describeProjectApiFailureReason`;
//   * подпись — настоящий vue-i18n (createI18n, как installHostI18n хоста) над настоящими ru.json и en.json,
//     собранная РОВНО так, как её собирают форма и плашка: `t(title, { reason: t(reason, params) })`.
// Поэтому «ни одного латинского слова сервера» проверяется по ГОТОВОЙ СТРОКЕ, которую увидит
// владелец, а не по ключам или параметрам.
//
// ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ. Соседний `project-name-rules.test.ts` импортирует функции формы пути,
// которых до NP7.3 не было; этот файл зовёт только то, что было и до шага, — поэтому его можно
// прогнать на прежнем исходнике и увидеть красное по существу, а не по отсутствующему импорту.
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { ProjectApiFailure } from '../project-api'
import { describeProjectApiFailureReason, describeProjectNameFailure } from './project-name-rules'

type Translate = (aKey: string, aParams?: Record<string, string>) => string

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

/** Строка ровно такая, какую показывают форма (q-banner) и плашка страницы. */
function render(aLocale: 'ru' | 'en', aFailure: ProjectApiFailure, aOperation: 'copy' | 'rename'): string {
  const notice = describeProjectNameFailure(aFailure, aOperation)
  const t = T[aLocale]
  return t(notice.titleKey, { reason: t(notice.reasonKey, notice.params) })
}

interface ServerFailure {
  readonly failure: ProjectApiFailure
  /** Какую причину обязан назвать разбор (у переименования «тот же файл» — своя, см. ниже). */
  readonly reasonKey: string
}

const failure = (aKind: ProjectApiFailure['kind'], aMessage: string, aReasonKey: string): ServerFailure =>
  ({ failure: { kind: aKind, message: aMessage }, reasonKey: `audio.projectNameReason${aReasonKey}` })

/**
 * ОТКАЗЫ СЕРВЕРА ДОСЛОВНО. 409/404/400 — `throw new ProjectStoreError(…)` из project-store.ts
 * (подставленные в шаблон значения — любые правдоподобные); 500 — голый сбой `fs`, который
 * `mapProjectStoreError` (server.ts) отдаёт как есть: так приходят «нет такого диска» и «нет прав»
 * при полном пути в поле.
 */
const SERVER_FAILURES: readonly ServerFailure[] = [
  // Главный случай шага — отказ владельца.
  failure('conflict', 'Cannot copy a project onto itself: noname.gnaural', 'Self'),
  failure('conflict', 'Cannot rename a project onto itself: Вечер.gnaural', 'Self'),
  failure('conflict', 'Cannot save a copy: a file already exists at C:\\docs\\Вечер.gnaural', 'Exists'),
  failure('conflict', 'Cannot rename: a file already exists at D:\\music\\Вечер.gnaural', 'Exists'),
  failure('conflict', 'A project for this source file already exists', 'Exists'),
  failure('conflict', 'Cannot save a copy: a project folder for this file already exists (вечер-1a2b3c4d)', 'ProjectFolderExists'),
  failure('conflict', 'Cannot rename: a project folder for this name already exists (вечер-1a2b3c4d)', 'ProjectFolderExists'),
  failure('conflict', 'Cannot rename: a folder already exists at C:\\projects\\вечер-1a2b3c4d', 'ProjectFolderExists'),
  // `rethrowAsBusyConflict`: одна фраза на две беды — чужой держатель и отказ в доступе. Без
  // операции это держатель (rename/rm открытого файла на Windows); у КОПИИ EPERM/EACCES — доступ,
  // это заперто отдельным тестом ниже.
  failure('conflict', 'the copy Вечер.gnaural is held by another process (EBUSY) — stop playback and retry', 'Busy'),
  failure('conflict', 'noname.gnaural is held by another process (ENOTEMPTY) — stop playback and retry', 'Busy'),
  failure('conflict', 'the copy Вечер.gnaural is held by another process (EPERM) — stop playback and retry', 'Busy'),
  failure('conflict', 'the document Лес.gnaural is held by another process (EACCES) — stop playback and retry', 'Busy'),
  failure('conflict', 'Cannot rename across volumes (EXDEV): c:\\ -> d:\\ — a different volume needs a copy, not a rename', 'CrossVolume'),
  failure('conflict', 'Cannot rename the document a.gnaural across volumes (EXDEV) — a different volume needs a copy, not a rename', 'CrossVolume'),
  failure('conflict', 'The project source changed while the rename was queued — reopen and retry', 'Conflict'),
  failure('gone', 'Project not found', 'Gone'),
  failure('gone', 'Source file not found', 'Gone'),
  failure('route-missing', 'API route not found', 'RouteMissing'),
  failure('bad-request', 'targetPath must be an absolute path', 'BadRequest'),
  failure('bad-request', 'newName must be a file name, not a path: D:\\x\\Вечер.gnaural', 'BadRequest'),
  failure('network', 'Unable to connect. Is the computer able to access the url?', 'Network'),
  // QF12 (F-0080): копия и переименование неидемпотентны и не повторяются; без ответа исход неизвестен —
  // «повторите» тут посоветовало бы повторить, возможно, уже сделанное (`OutcomeUnknownError`, project-api.ts).
  {
    failure: { kind: 'network', message: 'Unable to connect. Is the computer able to access the url?', outcomeUnknown: true },
    reasonKey: 'audio.projectNameReasonNoAnswer',
  },
  failure('other', "ENOENT: no such file or directory, mkdir 'Z:\\'", 'NotFound'),
  failure('other', "ENOTDIR: not a directory, mkdir 'C:\\docs\\a.txt\\b'", 'NotFolder'),
  failure('other', "EACCES: permission denied, open 'C:\\Windows\\.Вечер.gnaural.tmp-1'", 'Access'),
  failure('other', "EPERM: operation not permitted, mkdir 'C:\\Windows\\x'", 'Access'),
  failure('other', 'EROFS: read-only file system, open', 'Access'),
  failure('other', 'EBUSY: resource busy or locked, rename', 'Busy'),
  failure('other', 'ENOSPC: no space left on device, write', 'NoSpace'),
  failure('other', "ENAMETOOLONG: name too long, mkdir 'C:\\…'", 'PathTooLong'),
  failure('other', 'EIO: i/o error, write', 'OtherCode'),
  failure('other', 'Project folder is outside the projects root', 'Other'),
]

/** Код ошибки — не слово сервера, а имя, по которому ищут: ему в подписи место (причина OtherCode). */
const withoutErrorCode = (aText: string): string => aText.replace(/\bE[A-Z]{2,}\b/g, '')

describe('NP7.3: «копия в самого себя» — своя причина, на языке интерфейса', () => {
  const self: ProjectApiFailure = { kind: 'conflict', message: 'Cannot copy a project onto itself: noname.gnaural' }
  const exists: ProjectApiFailure = { kind: 'conflict', message: 'Cannot save a copy: a file already exists at C:\\docs\\noname.gnaural' }

  test('русская строка владельца — без единой латинской буквы', () => {
    const text = render('ru', self, 'copy')
    expect({ text, latin: /[A-Za-z]/.test(text) }).toEqual({ text, latin: false })
  })

  test('английская строка — без текста сервера', () => {
    const text = render('en', self, 'copy')
    expect({ text, echoesServer: text.includes('onto itself') || text.includes('noname.gnaural') })
      .toEqual({ text, echoesServer: false })
  })

  test('это НЕ «имя занято»: у того же файла и у занятого имени разные подписи', () => {
    expect(render('ru', self, 'copy')).not.toBe(render('ru', exists, 'copy'))
    expect(describeProjectNameFailure(self, 'copy').reasonKey).toBe('audio.projectNameReasonSelf')
  })

  // Совет «другое имя или другая папка» у переименования невыполним — папки у него нет (NP-D5).
  test('у переименования «тот же файл» — это «имя не изменилось», без совета про папку', () => {
    const renameSelf: ProjectApiFailure = { kind: 'conflict', message: 'Cannot rename a project onto itself: Вечер.gnaural' }
    expect(describeProjectNameFailure(renameSelf, 'rename').reasonKey).toBe('audio.projectNameReasonSameName')
    expect(render('ru', renameSelf, 'rename')).not.toContain('папк')
  })
})

describe('NP7.3: каждый отказ сервера — своей причиной и без его слов', () => {
  test('текст сервера различает причину (фразы project-store.ts дословно)', () => {
    const wrong = SERVER_FAILURES
      .map(({ failure: aFailure, reasonKey }) => ({
        message: aFailure.message,
        expected: reasonKey,
        actual: describeProjectApiFailureReason(aFailure).reasonKey,
      }))
      .filter((aRow) => aRow.actual !== aRow.expected)
    expect(wrong).toEqual([])
  })

  test('русская подпись — ни одной латинской буквы (кроме кода ошибки), обе операции', () => {
    const latin = SERVER_FAILURES.flatMap(({ failure: aFailure }) =>
      (['copy', 'rename'] as const)
        .map((aOperation) => render('ru', aFailure, aOperation))
        .filter((aText) => /[A-Za-z]/.test(withoutErrorCode(aText)))
        .map((aText) => `${aFailure.message} → ${aText}`))
    expect(latin).toEqual([])
  })

  test('английская подпись не повторяет текста сервера', () => {
    const echoes = SERVER_FAILURES.flatMap(({ failure: aFailure }) =>
      (['copy', 'rename'] as const)
        .map((aOperation) => render('en', aFailure, aOperation))
        .filter((aText) => aText.includes(aFailure.message) || aText.includes(aFailure.message.slice(0, 24)))
        .map((aText) => `${aFailure.message} → ${aText}`))
    expect(echoes).toEqual([])
  })

  // «Диск без прав» и — ЗАМЕРЕНО пробой NP7.3 — диск, которого нет: Bun 1.3 на
  // `mkdir('Q:\\np73', { recursive: true })` отвечает «EPERM: operation not permitted, mkdir '\'»,
  // и сервер заворачивает это в тот же 409 «held by another process». Копия пишет НОВЫЙ файл —
  // держать его некому, поэтому у неё это «нет доступа», а у переименования — держатель.
  test('EPERM/EACCES под «held by another process»: у копии — доступ, у переименования — держатель', () => {
    const eperm: ProjectApiFailure = {
      kind: 'conflict',
      message: 'the copy Диск NP73.gnaural is held by another process (EPERM) — stop playback and retry',
    }
    const ebusy: ProjectApiFailure = {
      kind: 'conflict',
      message: 'the copy Диск NP73.gnaural is held by another process (EBUSY) — stop playback and retry',
    }
    expect(describeProjectNameFailure(eperm, 'copy').reasonKey).toBe('audio.projectNameReasonAccess')
    expect(describeProjectNameFailure(eperm, 'rename').reasonKey).toBe('audio.projectNameReasonBusy')
    expect(describeProjectNameFailure(ebusy, 'copy').reasonKey).toBe('audio.projectNameReasonBusy')
    expect(render('ru', eperm, 'copy')).toContain('такого диска нет')
  })

  test('код неизвестной ошибки файловой системы называется, а не теряется', () => {
    const eio = SERVER_FAILURES.find(({ reasonKey }) => reasonKey === 'audio.projectNameReasonOtherCode')!
    expect(render('ru', eio.failure, 'copy')).toContain('EIO')
  })
})

describe('NP7.3: заголовки и причины отказа живут в ОБЕИХ локалях', () => {
  /** Ключи — ВЫЗОВОМ разбора над каталогом отказов, а не списком в тесте (замок говорит «то, что код
   *  попросит у i18n, существует»). Переименование добавляет свою причину «имя не изменилось». */
  const referenced = (): string[] => {
    const keys = new Set<string>()
    for (const { failure: aFailure } of SERVER_FAILURES) {
      for (const operation of ['copy', 'rename'] as const) {
        const notice = describeProjectNameFailure(aFailure, operation)
        keys.add(notice.titleKey)
        keys.add(notice.reasonKey)
      }
    }
    return [...keys].sort()
  }

  test('каждый ключ резолвится в строку и в ru, и в en (t() не вернул сам ключ)', () => {
    const broken = referenced().filter((aKey) =>
      (['ru', 'en'] as const).some((aLocale) => {
        const text = T[aLocale](aKey, { reason: '', code: 'EIO' })
        return text === aKey || text.includes('audio.')
      }))
    expect(broken).toEqual([])
  })

  test('замок не проходит сам по себе: каталог отказов покрывает все причины разбора', () => {
    // 4 заголовка операций (QF12: у копии и переименования — ещё и «исход неизвестен», без «не удалось»)
    // + 19 причин: 18 из разбора (QF12: «исход неизвестен») и «имя не изменилось» у переименования.
    expect(referenced()).toEqual([
      'audio.projectNameCopyFailed',
      'audio.projectNameCopyNoAnswer',
      'audio.projectNameReasonAccess',
      'audio.projectNameReasonBadRequest',
      'audio.projectNameReasonBusy',
      'audio.projectNameReasonConflict',
      'audio.projectNameReasonCrossVolume',
      'audio.projectNameReasonExists',
      'audio.projectNameReasonGone',
      'audio.projectNameReasonNetwork',
      'audio.projectNameReasonNoAnswer',
      'audio.projectNameReasonNoSpace',
      'audio.projectNameReasonNotFolder',
      'audio.projectNameReasonNotFound',
      'audio.projectNameReasonOther',
      'audio.projectNameReasonOtherCode',
      'audio.projectNameReasonPathTooLong',
      'audio.projectNameReasonProjectFolderExists',
      'audio.projectNameReasonRouteMissing',
      'audio.projectNameReasonSameName',
      'audio.projectNameReasonSelf',
      'audio.projectNameRenameFailed',
      'audio.projectNameRenameNoAnswer',
    ])
  })
})
