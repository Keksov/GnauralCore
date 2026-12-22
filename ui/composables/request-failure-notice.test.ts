// ЗАМОК QF9 (F-0075) — ТОСТ IW2.4 ГОВОРИТ ТО, ЧТО НЕ УДАЛОСЬ, НА ЯЗЫКЕ ИНТЕРФЕЙСА.
//
// Соседний `request-failure-voice.test.ts` запирает, КТО из запросов доходит до тоста и с каким
// объявлением (`carries`); здесь — что тост при этом ГОВОРИТ. До QF9 обе ветки текста («сервер не
// слушает» и «сервер молчал N с») обещали «правка не записана… повторите правку» про любой запрос
// и были русскими строками в коде — тот же текст видел и владелец английского интерфейса.
//
// ЖИВОЙ ПУТЬ ТОСТА, А НЕ ФУНКЦИЯ ТЕКСТА: настоящая обёртка `resilientFetch` отказывает, настоящий
// свидетель (`installRequestFailureNotice`, как его ставит plugin.ts — с переводчиком приложения)
// зовёт `Notify.create`, и замок читает то, что ушло в Notify. Подменены только `fetch` (сервер не
// слушает / молчит) и `Notify.create` (окна нет) — оба возвращаются после каждого случая.
// Переводчик — настоящий vue-i18n над настоящими ru.json/en.json.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'
import { Notify, type QNotifyCreateOptions } from 'quasar'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { UiTranslate } from '../i18n'
import { projectApi } from '../project-api'
import { resilientFetch, type RequestCarries } from '../resilient-request'
import { noteCpuBusy } from '../../../HostKitCore/ui/app/patient-timer'
import {
  installEditWaitNotice,
  installProjectOpenFailureNotice,
  installRequestFailureNotice,
  projectOpenFailureText,
} from './request-failure-notice'
import { flushPendingProjectWritesAwaited } from './use-project'
import { writeVoiceStatePatches } from './use-voice-state'
import { installWriteRetryNotice } from './write-retry-notice'

type Translate = UiTranslate
type Locale = 'ru' | 'en'
type Reason = 'network' | 'timeout'

function makeTranslate(aLocale: Locale): Translate {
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

/** Свой путь на каждый случай: так и схлопывание тостов по имени (5 с) не глотает соседний случай,
 *  и чужой трафик (таймеры соседних файлов) уходит мимо подмены. */
const labelOf = (aLocale: Locale, aCarries: RequestCarries, aReason: Reason): string =>
  `/api/qf9-notice/${aLocale}/${aCarries}/${aReason}`

interface Toast {
  readonly label: string
  readonly text: string
}

/** Что подменённый сервер делает с запросом: свой — отказывает или отвечает, чужой — пропускает. */
type ServerAnswer = 'refuse' | 'hang' | 'pass' | Response | Promise<Response>
type Server = (aUrl: string, aInit?: RequestInit) => ServerAnswer

/**
 * Поставить настоящего свидетеля (`installRequestFailureNotice` с переводчиком, как plugin.ts),
 * подменить `fetch` сервером `aServer` и `Notify.create` — сборщиком, выполнить `aRun` и вернуть
 * тексты всех показанных тостов (сообщение + подпись). Всё подменённое возвращается в `finally`.
 * Чужой трафик (таймеры соседних файлов) уходит в прежний `fetch` нетронутым.
 */
async function captureToasts(aLocale: Locale, aServer: Server, aRun: () => Promise<void>): Promise<string[]> {
  return (await captureNotifies(aLocale, aServer, aRun))
    .map((aOptions) => `${String(aOptions.message ?? '')} ${String(aOptions.caption ?? '')}`)
}

/** То же, но отдаёт уведомления целиком (с классом признака). Ставит ОБА признака plugin.ts этого
 *  шага: свидетеля IW2.4 и сообщение «проект файла не открыт» (замечание 2 критика). */
async function captureNotifies(aLocale: Locale, aServer: Server, aRun: () => Promise<void>): Promise<QNotifyCreateOptions[]> {
  const notify = Notify as unknown as { create?: (aOptions: QNotifyCreateOptions) => unknown }
  const originalCreate = notify.create
  const originalFetch = globalThis.fetch
  const captured: QNotifyCreateOptions[] = []
  notify.create = (aOptions) => {
    captured.push(aOptions)
    return () => undefined
  }
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const answer = aServer(String(aInput), aInit)
    if (answer === 'pass') return await originalFetch(aInput as RequestInfo, aInit)
    if (answer === 'refuse') throw new TypeError('Failed to fetch')
    if (answer === 'hang') {
      // Молчит, пока обёртка не оборвёт по сроку.
      return await new Promise<Response>((_aResolve, aReject) => {
        aInit?.signal?.addEventListener('abort', () => aReject(new DOMException('Ответа нет', 'TimeoutError')))
      })
    }
    return answer
  }) as unknown as typeof fetch
  const off = installRequestFailureNotice(T[aLocale])
  const offOpen = installProjectOpenFailureNotice(T[aLocale])
  try {
    await aRun()
  } finally {
    offOpen()
    off()
    globalThis.fetch = originalFetch
    notify.create = originalCreate
  }
  return captured
}

/** Отказать запросом и вернуть то, что свидетель отдал в Notify (сообщение и подпись). */
async function toastFor(aLocale: Locale, aCarries: RequestCarries, aReason: Reason): Promise<Toast> {
  const label = labelOf(aLocale, aCarries, aReason)
  const shown = await captureToasts(
    aLocale,
    (aUrl) => (aUrl !== label ? 'pass' : aReason === 'network' ? 'refuse' : 'hang'),
    async () => {
      await resilientFetch(label, undefined, {
        label,
        carries: aCarries,
        // Одна попытка: повторы обёртки заперты в resilient-request.test.ts, здесь предмет — текст.
        maxAttempts: 1,
        firstTimeoutMs: 20,
      }).then(
        () => { throw new Error(`${label}: запрос не отказал — подмена не сработала`) },
        () => undefined,
      )
    },
  )
  return { label, text: shown.filter((aText) => aText.includes(label)).join(' | ') }
}

/** Id проекта из запроса — из параметра `id` (GET) или из тела (POST): стаб отвечает только своему. */
function requestProjectId(aUrl: string, aInit?: RequestInit): string | null {
  const fromQuery = new URL(aUrl, 'http://qf9.local').searchParams.get('id')
  if (fromQuery !== null) return fromQuery
  if (typeof aInit?.body !== 'string') return null
  try {
    const body = JSON.parse(aInit.body) as { id?: unknown }
    return typeof body.id === 'string' ? body.id : null
  } catch {
    return null
  }
}

const REASONS: readonly Reason[] = ['network', 'timeout']

describe('QF9: тост сбоя запроса — правда о том, что не удалось', () => {
  // Дословный класс находки: запрос без правки (старт, чтение) — тост про «правку».
  test('запрос без правки — ни слова о правке, ни совета «повторите правку»', async () => {
    for (const reason of REASONS) {
      const ruToast = await toastFor('ru', 'request', reason)
      const enToast = await toastFor('en', 'request', reason)
      expect({ ru: ruToast.text, mentionsEdit: /правк/iu.test(ruToast.text) }).toEqual({ ru: ruToast.text, mentionsEdit: false })
      expect({ en: enToast.text, mentionsEdit: /\bedits?\b/iu.test(enToast.text) }).toEqual({ en: enToast.text, mentionsEdit: false })
      expect(ruToast.text).toMatch(/запрос не выполнен/iu)
    }
  })

  test('запрос с правкой — по-прежнему «правка не записана» (IW-D5 не ослаблен)', async () => {
    for (const reason of REASONS) {
      expect((await toastFor('ru', 'edit', reason)).text).toMatch(/правка не записана/iu)
      expect((await toastFor('en', 'edit', reason)).text).toMatch(/edit was not saved/iu)
    }
  })

  test('«сервер молчал» называет секунды и число попыток, «не слушает» — нет', async () => {
    expect((await toastFor('ru', 'request', 'timeout')).text).toMatch(/молчал \d+(\.\d)? с, попыток: 1/u)
    expect((await toastFor('en', 'edit', 'timeout')).text).toMatch(/silent for \d+(\.\d)? s, attempts: 1/u)
    expect((await toastFor('ru', 'request', 'network')).text).not.toContain('попыток')
  })

  test('тост на языке интерфейса: русский — без латиницы, кроме имени запроса; английский — без кириллицы', async () => {
    const latin: string[] = []
    const cyrillic: string[] = []
    for (const carries of ['edit', 'request'] as const) {
      for (const reason of REASONS) {
        const ruToast = await toastFor('ru', carries, reason)
        const enToast = await toastFor('en', carries, reason)
        if (ruToast.text === '' || /[A-Za-z]/u.test(ruToast.text.split(ruToast.label).join(''))) latin.push(ruToast.text || `${ruToast.label}: тоста нет`)
        if (enToast.text === '' || /[А-Яа-яЁё]/u.test(enToast.text)) cyrillic.push(enToast.text || `${enToast.label}: тоста нет`)
      }
    }
    expect({ latin, cyrillic }).toEqual({ latin: [], cyrillic: [] })
  })

  test('текст сбоя браузера в тост не попадает; ключи резолвятся (t не вернул сам ключ)', async () => {
    const bad: string[] = []
    for (const locale of ['ru', 'en'] as const) {
      for (const carries of ['edit', 'request'] as const) {
        for (const reason of REASONS) {
          const toast = await toastFor(locale, carries, reason)
          if (toast.text.includes('Failed to fetch') || toast.text.includes('audio.')) bad.push(toast.text)
        }
      }
    }
    expect(bad).toEqual([])
    // Замок не проходит сам по себе: две ветки «что» × две ветки «как» — четыре разные строки.
    const distinct = new Set<string>()
    for (const carries of ['edit', 'request'] as const) {
      for (const reason of REASONS) {
        const toast = await toastFor('ru', carries, reason)
        distinct.add(toast.text.split(toast.label).join(''))
      }
    }
    expect(distinct.size).toBe(4)
  })
})

// ЗАМЕЧАНИЕ 1 КРИТИКА QF9 (review-f0074-f0075.md) — тост схлопывался по ОДНОМУ пути, а у чтения и
// записи секции путь общий. На живом пути mute/hide/цвета голоса сначала уходит GET секции (чтение,
// «запрос не выполнен»), потом POST (правка) — и тост про правку гасился первым: правка потеряна,
// голос на экране заглушён, а владелец узнал только, что «запрос не выполнен». Замерено критиком
// пробой `critic-mute-toast.test.ts`; здесь — тот же живой путь как замок.
describe('QF9: тост «правка не записана» не гасится тостом чтения того же пути', () => {
  const MUTE_PATH = 'C:\\qf9-notice\\voice-mute.gnaural'
  const MUTE_PROJECT = 'qf9-notice-voice-mute'

  /** Сервер, который ответил на открытие проекта и перестал слушать для его секций (пока `muteDown`). */
  let muteDown = true
  const muteServer: Server = (aUrl, aInit) => {
    const path = aUrl.split('?')[0]
    if (path === '/api/projects/open') {
      const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: unknown }) : {}
      if (body.path !== MUTE_PATH) return 'pass'
      return new Response(JSON.stringify({ id: MUTE_PROJECT, name: 'voice-mute', source: { path: MUTE_PATH } }), { status: 200 })
    }
    if (path === '/api/projects/section' && requestProjectId(aUrl, aInit) === MUTE_PROJECT) {
      if (muteDown) return 'refuse'
      return new Response(JSON.stringify({ id: MUTE_PROJECT, sections: ['voiceState'] }), { status: 200 })
    }
    return 'pass'
  }

  // QF8 (F-0073): отказ ЗАПИСИ секции больше не тост IW2.4, а плашка серии повторов секций
  // (write-retry-notice.ts, `series: 'sections'`) — запись повторяется сама, и тост «повторите правку»
  // рядом с плашкой «повторяю…» был бы вторым, противоречащим сообщением о том же отказе (так QF1
  // выключил тост у записи документа). Предмет замка прежний: правка, потерянная на живом пути mute,
  // НАЗВАНА владельцу как правка, а не съедена тостом чтения того же пути.
  test('живой путь: mute голоса при упавшем сервере — владелец узнаёт, что правка не записана (ru и en)', async () => {
    for (const locale of ['ru', 'en'] as const) {
      muteDown = true
      const offPlaque = installWriteRetryNotice(T[locale])
      let notifies: QNotifyCreateOptions[] = []
      try {
        notifies = await captureNotifies(locale, muteServer, async () => {
          // Настоящий путь страницы (AudioPage → writeVoiceStatePatches): чтение секции, слияние, запись.
          await writeVoiceStatePatches(MUTE_PATH, [{ voiceId: 1, muted: true }], null)
          // Сервер вернулся: недописанное уходит флашем, серия кончается, плашка уходит.
          muteDown = false
          await flushPendingProjectWritesAwaited(2000)
        })
      } finally {
        offPlaque()
      }
      const toasts = notifies.filter((aOptions) => String(aOptions.classes ?? '').includes('request-failure-notice'))
        .map((aOptions) => `${String(aOptions.message ?? '')} ${String(aOptions.caption ?? '')}`)
        .filter((aText) => aText.includes('/api/projects/section'))
      const plaques = notifies.filter((aOptions) => aOptions.classes === 'write-retry-notice-sections')
        .map((aOptions) => String(aOptions.message ?? ''))
      const edit = locale === 'ru' ? /настройки вида проекта не сохранены/iu : /project view settings are not saved/iu
      // QF12 (п. 8, замечание критика QF13): чтение секции здесь — база, на которой серия строит запись
      // (QF13, F-0086), и его отказ ведёт та же серия с той же плашкой. Тост «запрос не выполнен» рядом с ней
      // был вторым сообщением о той же беде — его больше нет; сообщение одно, и оно про правку.
      expect({
        locale,
        readToasts: toasts,
        editToldOwner: plaques.length === 1 && edit.test(plaques[0]!),
      }).toEqual({ locale, readToasts: [], editToldOwner: true })
    }
  })

  test('чтение и запись одного пути подряд — два тоста, и «правка» не съедена «запросом»', async () => {
    const shown = await captureToasts(
      'ru',
      (aUrl, aInit) => (aUrl.split('?')[0] === '/api/projects/section' && requestProjectId(aUrl, aInit) === MUTE_PROJECT ? 'refuse' : 'pass'),
      async () => {
        await projectApi.fetchSection(MUTE_PROJECT, 'voiceState').catch(() => undefined)
        await projectApi.putSection({ id: MUTE_PROJECT, name: 'voiceState', value: {} }).catch(() => undefined)
        // Повтор той же записи в пределах 5 с — схлопывается, как и раньше: одинаковые тосты не множатся.
        await projectApi.putSection({ id: MUTE_PROJECT, name: 'voiceState', value: {} }).catch(() => undefined)
      },
    )
    const section = shown.filter((aText) => aText.includes('/api/projects/section'))
    expect(section.map((aText) => (/правка не записана/iu.test(aText) ? 'edit' : /запрос не выполнен/iu.test(aText) ? 'request' : aText)))
      .toEqual(['request', 'edit'])
  })
})

// ЗАМЕЧАНИЕ 3 КРИТИКА QF9 — у `deleteUndoLogBranch` свидетель выключен (`CALLER_TELLS`), потому что
// говорит панель журнала. Здесь — первое звено её голоса настоящим вызовом: отказ доходит до
// вызывающего ЗНАЧЕНИЕМ `{ error }` (по нему слой дорожек отдаёт 'failed', а панель показывает
// `audio.undoBranchDeleteFailed`), и тоста при этом нет — сообщение одно. Опись мест вызова и
// второе звено (панель) — в request-failure-voice.test.ts.
describe('QF9: удаление ветки журнала — отказ доходит до панели, тоста нет', () => {
  test('сервер не слушает: deleteProjectUndoLogBranchFor отдаёт { error }, свидетель молчит', async () => {
    const BRANCH_PATH = 'C:\\qf9-notice\\delete-branch.gnaural'
    const BRANCH_PROJECT = 'qf9-notice-delete-branch'
    const { deleteProjectUndoLogBranchFor } = await import('./use-project')
    let result: unknown = null
    const shown = await captureToasts(
      'ru',
      (aUrl, aInit) => {
        const path = aUrl.split('?')[0]
        if (path === '/api/projects/open') {
          const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: unknown }) : {}
          return body.path === BRANCH_PATH
            ? new Response(JSON.stringify({ id: BRANCH_PROJECT, name: 'delete-branch', source: { path: BRANCH_PATH } }), { status: 200 })
            : 'pass'
        }
        return path === '/api/projects/undo-log/delete-branch' && requestProjectId(aUrl, aInit) === BRANCH_PROJECT ? 'refuse' : 'pass'
      },
      async () => {
        result = await deleteProjectUndoLogBranchFor(BRANCH_PATH, 'c1')
      },
    )
    expect({
      reachedCaller: result !== null && typeof result === 'object' && 'error' in result,
      toasts: shown.filter((aText) => aText.includes('delete-branch')),
    }).toEqual({ reachedCaller: true, toasts: [] })
  })
})

// ЗАМЕЧАНИЕ 2 КРИТИКА QF9 — проект файла не открылся. Две беды, обе на настоящем use-project:
//   (а) запись журнала или секции для пути, чей проект не нашёлся, ПЕРВЫМ делом открывает его — и
//       при отказе выбрасывает правку. Тост говорил «запрос не выполнен (/api/projects/open)», хотя
//       не записана именно правка;
//   (б) неудачное открытие файла (`openProjectForFile`) кэширует «проекта нет», и до переоткрытия
//       файла все записи истории и вида уходят в никуда без единого запроса — а `projectOpenError`
//       не показывал никто. Теперь — одно сообщение словами интерфейса на неудачное открытие.
describe('QF9: проект файла не открылся — владелец узнаёт, что история правок и вид не пишутся', () => {
  const projectServer = (aRefused: string, aAnswered: string | null = null): Server => (aUrl, aInit) => {
    if (aUrl.split('?')[0] !== '/api/projects/open') return 'pass'
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: unknown }) : {}
    if (body.path === aRefused) return 'refuse'
    if (aAnswered !== null && body.path === aAnswered) {
      return new Response(JSON.stringify({ id: 'qf9-notice-answered', name: 'answered', source: { path: aAnswered } }), { status: 200 })
    }
    return 'pass'
  }
  const isOpenNotice = (aOptions: QNotifyCreateOptions): boolean => String(aOptions.classes ?? '').includes('project-open-failure-notice')
  const isOpenToast = (aOptions: QNotifyCreateOptions): boolean =>
    String(aOptions.classes ?? '').includes('request-failure-notice') && String(aOptions.message ?? '').includes('/api/projects/open')

  test('(б) открытие файла не удалось — ОДНО сообщение «проект не открыт», без тоста обёртки (ru и en)', async () => {
    const { openProjectForFile } = await import('./use-project')
    for (const locale of ['ru', 'en'] as const) {
      const path = `C:\\qf9-notice\\open-fail-${locale}.gnaural`
      const notifies = await captureNotifies(locale, projectServer(path), async () => {
        await openProjectForFile(path)
      })
      const open = notifies.filter(isOpenNotice).map((aOptions) => String(aOptions.message ?? ''))
      const text = open[0] ?? ''
      const leftover = locale === 'ru'
        ? text.split(`open-fail-${locale}.gnaural`).join('').replace(/[А-Яа-яЁё]/gu, '')
        : text.replace(/[A-Za-z]/gu, '')
      expect({
        locale,
        open,
        sayHistoryLost: locale === 'ru' ? /история правок и вид/u.test(text) : /edit history and view are not saved/u.test(text),
        namesFile: text.includes(`open-fail-${locale}.gnaural`),
        foreignScript: locale === 'ru' ? /[A-Za-z]/u.test(leftover) : /[А-Яа-яЁё]/u.test(leftover),
        wrapperToasts: notifies.filter(isOpenToast).length,
      }).toEqual({ locale, open, sayHistoryLost: true, namesFile: true, foreignScript: false, wrapperToasts: 0 })
      expect(open).toHaveLength(1)
    }
  })

  // Второй проход критика: 404 «Source file not found» на открытии — пропал ФАЙЛ, а не проект.
  // Фраза — литералом, а не импортом из модуля: замок сверяет её с исходником сервера сам.
  const SERVER_FILE_MISSING = 'Source file not found'
  test('открытие файла, которого нет на диске, — «файл не найден», а не «проекта больше нет» (ru и en)', async () => {
    const { openProjectForFile } = await import('./use-project')
    const store = readFileSync(resolve(import.meta.dir, '..', '..', 'server', 'project-store.ts'), 'utf8')
    // Фраза — та, что шлёт сервер (сверка по исходнику, а не по памяти).
    expect(store.includes(`new ProjectStoreError(404, "${SERVER_FILE_MISSING}")`)).toBe(true)
    const shown: Record<string, string> = {}
    for (const locale of ['ru', 'en'] as const) {
      const path = `C:\\qf9-notice\\missing-${locale}.gnaural`
      const notifies = await captureNotifies(locale, (aUrl, aInit) => {
        if (aUrl.split('?')[0] !== '/api/projects/open') return 'pass'
        const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: unknown }) : {}
        return body.path === path ? new Response(JSON.stringify({ error: SERVER_FILE_MISSING }), { status: 404 }) : 'pass'
      }, async () => {
        await openProjectForFile(path)
      })
      shown[locale] = notifies.filter(isOpenNotice).map((aOptions) => String(aOptions.message ?? '')).join(' | ')
    }
    expect({
      ruMissing: shown.ru!.includes('файл не найден на диске'),
      ruNotGone: !shown.ru!.includes('проекта больше нет'),
      enMissing: shown.en!.includes('not on disk'),
      noServerWords: !`${shown.ru} ${shown.en}`.includes(SERVER_FILE_MISSING),
    }).toEqual({ ruMissing: true, ruNotGone: true, enMissing: true, noServerWords: true })
    // А пропавший ПРОЕКТ по-прежнему назван своей причиной.
    expect(projectOpenFailureText({ path: 'C:\\x.gnaural', failure: { kind: 'gone', message: 'Project not found' } }, T.ru))
      .toContain('проекта больше нет')
  })

  test('(а) запись в проект пути, который не открылся, — «правка не записана», чтение — «запрос не выполнен»', async () => {
    const { readProjectSectionFor, writeProjectSectionNowFor } = await import('./use-project')
    const path = 'C:\\qf9-notice\\write-open-fail.gnaural'
    const notifies = await captureNotifies('ru', projectServer(path), async () => {
      await readProjectSectionFor(path, 'qf9Section')
      await writeProjectSectionNowFor(path, 'qf9Section', { qf9: true })
    })
    expect(notifies.filter(isOpenToast).map((aOptions) => (
      /правка не записана/iu.test(String(aOptions.message)) ? 'edit' : /запрос не выполнен/iu.test(String(aOptions.message)) ? 'request' : String(aOptions.message)
    ))).toEqual(['request', 'edit'])
    // Это не открытие ФАЙЛА: сообщения «проект файла не открыт» здесь быть не должно.
    expect(notifies.filter(isOpenNotice)).toEqual([])
  })

  test('открытие, которое уже сменили другим файлом, о своём отказе не говорит', async () => {
    const { closeCurrentProject, openProjectForFile } = await import('./use-project')
    const stale = 'C:\\qf9-notice\\superseded.gnaural'
    const fresh = 'C:\\qf9-notice\\fresh.gnaural'
    const notifies = await captureNotifies('ru', projectServer(stale, fresh), async () => {
      const first = openProjectForFile(stale)
      await openProjectForFile(fresh)
      await first
    })
    closeCurrentProject() // прибрать за собой: открытый здесь проект — не проект соседних файлов набора
    expect(notifies.filter(isOpenNotice)).toEqual([])
  })
})

// ГОНКА ОТКРЫТИЙ (замечание исполнителя QF9, по QF-D9 чинится здесь же). Ответ открытия, которое уже
// сменили другим файлом (или закрыли), не имеет права ничего перезаписать: ни поздний отказ, ни
// поздний успех. Иначе текущий проект становится null или ЧУЖИМ — и записи истории и вида открытого
// файла выбрасываются молча либо уходят в проект другого файла.
describe('QF9: поздний ответ устаревшего открытия не трогает текущий проект', () => {
  const A = 'C:\\qf9-notice\\race-a.gnaural'
  const B = 'C:\\qf9-notice\\race-b.gnaural'
  const projectOf = (aPath: string): Response =>
    new Response(JSON.stringify({ id: aPath.endsWith('race-a.gnaural') ? 'qf9-race-a' : 'qf9-race-b', name: 'race', source: { path: aPath } }), { status: 200 })
  /** A отвечает (или отказывает) только по сигналу; B — сразу. */
  const raceServer = (aLateA: Promise<'refuse' | 'ok'>): Server => (aUrl, aInit) => {
    if (aUrl.split('?')[0] !== '/api/projects/open') return 'pass'
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { path?: unknown }) : {}
    if (body.path === B) return projectOf(B)
    if (body.path !== A) return 'pass'
    return aLateA.then((aVerdict) => {
      if (aVerdict === 'refuse') throw new TypeError('Failed to fetch')
      return projectOf(A)
    })
  }

  async function race(aVerdict: 'refuse' | 'ok', aSecond: 'open-b' | 'close'): Promise<{ current: string | null; error: string | null }> {
    const { closeCurrentProject, openProjectForFile, useProject } = await import('./use-project')
    let releaseA: (aVerdict: 'refuse' | 'ok') => void = () => undefined
    const lateA = new Promise<'refuse' | 'ok'>((aResolve) => { releaseA = aResolve })
    const project = useProject()
    let state: { current: string | null; error: string | null } = { current: null, error: null }
    await captureNotifies('ru', raceServer(lateA), async () => {
      const first = openProjectForFile(A)
      if (aSecond === 'open-b') await openProjectForFile(B)
      else closeCurrentProject()
      releaseA(aVerdict)
      await first
      state = { current: project.currentProject.value?.source.path ?? null, error: project.projectOpenError.value }
    })
    closeCurrentProject() // прибрать за собой
    return state
  }

  test('поздний ОТКАЗ открытия A после успешного открытия B — текущим остаётся B', async () => {
    expect(await race('refuse', 'open-b')).toEqual({ current: B, error: null })
  })

  test('поздний УСПЕХ открытия A после открытия B — текущим остаётся B, а не A', async () => {
    expect(await race('ok', 'open-b')).toEqual({ current: B, error: null })
  })

  test('поздний успех открытия A после закрытия проекта — проект не воскресает', async () => {
    expect(await race('ok', 'close')).toEqual({ current: null, error: null })
  })
})

// LAD2.4 (load-aware-deadlines, F-0151): правка ждёт записи из-за нехватки процессора — отказа нет, но и молчания тоже.
describe('LAD2.4: плашка «правка ещё записывается»', () => {
  for (const locale of ['ru', 'en'] as const) {
    test(`одна на все ждущие правки, уходит с последним ответом (${locale})`, async () => {
      const notify = Notify as unknown as { create?: (aOptions: QNotifyCreateOptions) => unknown }
      const originalCreate = notify.create
      const originalFetch = globalThis.fetch
      const log: string[] = []
      notify.create = (aOptions) => {
        log.push(`${String(aOptions.classes)}: ${String(aOptions.message)} ${String(aOptions.caption)}`)
        return () => log.push('снята')
      }
      const late = new Map([['/api/lad24/a', 300], ['/api/lad24/b', 500]])
      globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
        const ms = late.get(String(aInput))
        if (ms === undefined) return await originalFetch(aInput as RequestInfo, aInit)
        await new Promise((aResolve) => setTimeout(aResolve, ms))
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch
      const off = installEditWaitNotice(T[locale])
      const starving = setInterval(() => noteCpuBusy(20), 20)
      try {
        const both = [...late.keys()].map((aPath) => resilientFetch(aPath, { method: 'POST' }, { idempotent: true, firstTimeoutMs: 100 }))
        await both[0]
        expect(log.length).toBe(1)
        await both[1]
        const words = (locale === 'ru' ? ru : en) as unknown as { audio: Record<string, string> }
        expect(log).toEqual([`edit-waits-notice: ${words.audio.editWaitsForCpu} ${words.audio.editWaitsForCpuHint}`, 'снята'])
      } finally {
        clearInterval(starving)
        off()
        globalThis.fetch = originalFetch
        notify.create = originalCreate
      }
    })
  }
})
