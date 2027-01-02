// ЗАМОК QF12 (F-0080) — НЕИДЕМПОТЕНТНЫЙ ЗАПРОС НЕ ПОВТОРЯЕТСЯ ВСЛЕПУЮ.
//
// ЗАЧЕМ ОН. Обёртка `resilientFetch` (resilient-request.ts) повторяла по сроку (10 с) и по обрыву ЛЮБОЙ
// запрос обоих объектов API, а её шапка уверяла, что все они идемпотентны. «Сохранить как» большой
// папки дольше срока: копия ложится, первая попытка обрывается по сроку, повтор того же POST видит файл
// на месте и получает 409 «a file already exists» — форма говорит «в этой папке уже есть файл с таким
// именем» о собственной, только что легшей копии. Переименование так же получало 404 «проекта нет», старт
// — `created: false` (вид заготовки noname не вставал), импорт — вопрос «заменить?», «Открыть папку» —
// второе окно Проводника. Долгие сброс noname и импорт с заменой повторялись со сроком 3 с в очередь за
// первой попыткой: отказ при состоявшемся действии — и ещё до семи выполнений после него.
//
// ПРАВИЛО. Идемпотентность объявляет МЕТОД API (`idempotent(…)` / `notIdempotent(…)`, resilient-request.ts):
// идемпотентный повторяется, как прежде; неидемпотентный идёт ОДНОЙ попыткой со сроком всей серии, и его
// молчание — `OutcomeUnknownError`, «исход неизвестен», а не повтор. Идемпотентный, но долгий (`longWork`,
// F-0088: процесс движка, бандл экспорта) — попытка со сроком серии и без повтора ПО СРОКУ, отказ обычный:
// повтор со сроком 3 с за долгой первой попыткой не успел бы, а работу сервер проделал бы заново. По обрыву
// соединения он повторяется, как любой идемпотентный (замечание 8 критика).
//
// КАК УСТРОЕН. Настоящие `projectApi` и `audioApi`, настоящие `requestJson` и обёртка; подменён только
// `fetch` — он ведёт себя как сервер. Методы зовутся ВСЕ РАЗОМ, вызов узнаётся через AsyncLocalStorage
// (приём request-failure-voice.test.ts): ни подсчёта по времени, ни путаницы одинаковых путей.
//   * ОБРЫВ: соединение отвергнуто — сколько раз запрос дошёл до «сервера».
//   * ПОЗДНИЙ ОТВЕТ: «сервер» выполняет первую попытку и отвечает ПОЗЖЕ срока первой попытки обёртки
//     (`FIRST_ATTEMPT_TIMEOUT_MS`, число — из исходника), но раньше срока единственной попытки
//     неидемпотентного (`singleAttemptTimeoutMs`). Это настоящие 10 с — один общий прогон на весь файл.
//
// ЗАМОК НЕ ПРОХОДИТ САМ ПО СЕБЕ. Опись обязана покрыть КАЖДУЮ функцию обоих объектов API: новый метод
// без строки здесь краснеет, а без объявления в коде — краснеет его строка (умолчание обёртки — одна
// попытка, «повтор» не наблюдается). Каждое ожидание — наблюдение по настоящему вызову, а не чтение опции.
//
// ЧУЖОЙ ТРАФИК. Вызов без нашего контекста уходит в прежний `fetch` нетронутым; свидетель считает только
// отказы с нашей меткой; id проектов — свои ('qf12-…').
import { AsyncLocalStorage } from 'node:async_hooks'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import { audioApi } from './audio-api'
import { describeProjectClearFailure, describeProjectNameFailure } from './composables/project-name-rules'
import en from './i18n/en.json'
import type { UiTranslate } from './i18n'
import ru from './i18n/ru.json'
import { describeProjectApiFailure, projectApi, type ProjectApiFailure } from './project-api'
import { uiProfilesApi } from './ui-profiles/ui-profiles-api'
import {
  projectImportFailureMessage,
  projectRowFailureMessage,
  projectSettingsFailureMessage,
} from './settings/project-settings-failure'
import {
  FIRST_ATTEMPT_TIMEOUT_MS,
  onRequestFailure,
  OutcomeUnknownError,
  singleAttemptTimeoutMs,
  type RequestFailure,
} from './resilient-request'

/** Что наблюдается: 'repeat' — повтор был; 'once' — одна попытка через обёртку, отказ «исход
 *  неизвестен»; 'long' — идемпотентный, но долгий (F-0088): по сроку одна попытка, по обрыву — повтор;
 *  'bare' — мимо обёртки (голый fetch, без сигнала срока): одна попытка, и обёртке объявлять нечего. */
type Repeat = 'repeat' | 'once' | 'long' | 'bare'

interface Case {
  readonly repeat: Repeat
  /** Почему — сверено с сервером (MindWaveCore/server). Строка нужна читателю описи, а не машине. */
  readonly why: string
  readonly call: () => Promise<unknown>
}

const DEFAULTS = { durationSec: 60, baseFreq: 200, beatFreq: 10, volL: 0.5, volR: 0.5, voiceTypeIndex: 0 } as never
const PATH = 'C:\\qf12\\a.gnaural'
const BUNDLE = { schemaVersion: 1, kind: 'qf12', project: {}, undoLog: null }

const c = (aRepeat: Repeat, aWhy: string, aCall: () => Promise<unknown>): Case => ({ repeat: aRepeat, why: aWhy, call: aCall })

/** Настоящий vue-i18n над настоящими локалями — как installHostI18n хоста (приём project-name-failure-text.test.ts). */
function translator(aLocale: 'ru' | 'en'): UiTranslate {
  const i18n = createI18n({
    locale: aLocale,
    fallbackLocale: 'en',
    legacy: false,
    missingWarn: false,
    fallbackWarn: false,
    messages: { en, ru } as Record<string, any>,
  })
  const global = i18n.global as unknown as { t: UiTranslate }
  return (aKey, aParams) => (aParams === undefined ? global.t(aKey) : global.t(aKey, aParams))
}

/**
 * ОПИСЬ. Ключ — имя метода; у метода, чья идемпотентность зависит от аргумента, — ещё и вариант через
 * «@» (покрытие сверяется по имени до «@»; варианты одного метода обязаны расходиться — иначе это шум).
 */
const PROJECT_CASES: Readonly<Record<string, Case>> = {
  openProject: c('repeat', 'find-or-create в очереди проекта: повтор находит заведённое', () => projectApi.openProject(PATH)),
  fetchProjects: c('repeat', 'чтение', () => projectApi.fetchProjects()),
  fetchProject: c('repeat', 'чтение', () => projectApi.fetchProject('qf12')),
  fetchSection: c('repeat', 'чтение', () => projectApi.fetchSection('qf12', 'gtrackLanes')),
  putSection: c('repeat', 'секция пишется целиком', () => projectApi.putSection({ id: 'qf12', name: 'gtrackLanes', value: {} })),
  fetchShadow: c('repeat', 'чтение', () => projectApi.fetchShadow('qf12')),
  putShadow: c('repeat', 'тень пишется целиком', () => projectApi.putShadow({ id: 'qf12', schedule: null } as never)),
  fetchUndoLogChain: c('repeat', 'чтение', () => projectApi.fetchUndoLogChain('qf12')),
  appendUndoLog: c('repeat', 'дубликат отсеивается по cid (skipped)', () => projectApi.appendUndoLog({ id: 'qf12', commits: [] } as never)),
  putUndoLogRefs: c('repeat', 'ссылки ставятся значениями', () => projectApi.putUndoLogRefs({ id: 'qf12' } as never)),
  clearUndoLog: c('repeat', 'очистка пустого — тот же 204', () => projectApi.clearUndoLog('qf12')),
  fetchUndoLogBranches: c('repeat', 'чтение', () => projectApi.fetchUndoLogBranches('qf12')),
  deleteUndoLogBranch: c('repeat', 'повтор → 404 «Unknown commit», его узнают как удаление (isUndoBranchGoneError)', () => projectApi.deleteUndoLogBranch({ id: 'qf12', tip: 'c1' })),
  relinkProject: c('repeat', 'отпечаток того же файла — тот же', () => projectApi.relinkProject({ id: 'qf12', path: 'C:\\qf12\\b.gnaural' })),
  putNewProjectDefaults: c('repeat', 'умолчания запоминаются значением', () => projectApi.putNewProjectDefaults(DEFAULTS)),
  createDefaultProject: c('once', 'повтор → created:false: вид заготовки noname не встал бы', () => projectApi.createDefaultProject(DEFAULTS)),
  resetDefaultProject: c('once', 'сброс долог: повторы встают в очередь за ним, не отвечают вовремя, а сбрасывают noname ещё раз', () => projectApi.resetDefaultProject(DEFAULTS)),
  copyProject: c('once', 'повтор → 409 «a file already exists» о собственной копии (F-0080)', () => projectApi.copyProject('qf12', 'C:\\qf12\\copy.gnaural')),
  renameProject: c('once', 'повтор → 404 «Project not found»: старого id после переименования нет', () => projectApi.renameProject('qf12', 'new.gnaural')),
  deleteProject: c('repeat', 'повтор → 404, его узнают как удаление (isProjectAlreadyGone, QF11)', () => projectApi.deleteProject('qf12')),
  exportProject: c('long', 'чтение, но сервер на каждом приходе сериализует бандл со всем журналом', () => projectApi.exportProject('qf12')),
  // Без overwrite повтор → 409 и вопрос «заменить?» о своём же импорте; С overwrite (зовётся здесь — случай,
  // который легко счесть идемпотентным) импорт долог, и повтор переписал бы проект ещё раз поверх новой работы.
  importProject: c('once', 'повтор → «заменить?» о своём импорте / второй долгий импорт поверх новой работы', () => projectApi.importProject(BUNDLE, true)),
  revealProject: c('once', 'каждый приход открывает окно Проводника', () => projectApi.revealProject('qf12')),
  fetchProjectSettings: c('repeat', 'чтение', () => projectApi.fetchProjectSettings()),
  'updateProjectSettings@set': c('repeat', 'без переноса ставится значение настройки', () => projectApi.updateProjectSettings({ userDataRoot: 'C:\\qf12', migrate: false })),
  'updateProjectSettings@migrate': c('once', 'перенос на повторе отвечает «перенесено 0» о перенесённом', () => projectApi.updateProjectSettings({ userDataRoot: 'C:\\qf12', migrate: true })),
}

const AUDIO_CASES: Readonly<Record<string, Case>> = {
  fetchSchedule: c('long', 'чтение, но каждый приход — Gnaural.exe --dump-schedule', () => audioApi.fetchSchedule(PATH)),
  fetchClipSummary: c('long', 'чтение, но холодный приход — процесс движка --convert-audio (PCV1.1)', () => audioApi.fetchClipSummary('C:\\qf12\\a.wav')),
  fetchSoloLevels: c('repeat', 'чтение; рендер не держит запрос — сервер отвечает «ещё считается» не позже 1 с, сроки обычные (SLW-D3/D6/D10, F-0144)', () => audioApi.fetchSoloLevels('C:\\qf12\\a.gnaural', [1])),
  fetchAudioCacheSummary: c('repeat', 'чтение', () => audioApi.fetchAudioCacheSummary()),
  fetchAnalysisMemory: c('repeat', 'чтение (AMS1.3)', () => audioApi.fetchAnalysisMemory()),
  putAnalysisMemory: c('repeat', 'значение ставится, а не прибавляется: повтор пишет то же (AMS1.3)', () => audioApi.putAnalysisMemory({ keepClosedShown: false, budgetGb: 3 })),
  fetchDetailedTrail: c('repeat', 'чтение (GRL2.4)', () => audioApi.fetchDetailedTrail()),
  putDetailedTrail: c('repeat', 'значение ставится, а не прибавляется: повтор пишет то же (GRL2.4)', () => audioApi.putDetailedTrail(true)),
  deleteAudioCache: c('repeat', 'rm с force: уже удалённое — тот же успех; вкладка числа не показывает', () => audioApi.deleteAudioCache({ cacheFile: 'qf12.wav' })),
  fetchEditorDocument: c('repeat', 'чтение', () => audioApi.fetchEditorDocument(PATH)),
  saveEditorDocument: c('repeat', 'ожидаемый mtime: 409 на повторе клиент узнаёт как свою запись (NP7.13)', () => audioApi.saveEditorDocument({ path: PATH, content: '', expectedModifiedAtMs: 1 })),
  validateEditorDocument: c('long', 'ничего не меняет, но каждый приход — процесс Gnaural.exe', () => audioApi.validateEditorDocument({ path: PATH, content: '' } as never)),
  applyLiveVoiceMute: c('repeat', 'mute ставится значением', () => audioApi.applyLiveVoiceMute(PATH, [{ voiceIndex: 0, muted: true }])),
  patchScheduleVoiceState: c('repeat', 'значения ставятся, а не прибавляются', () => audioApi.patchScheduleVoiceState({ path: PATH, voiceId: 0, muted: true })),
  patchScheduleVoiceStates: c('repeat', 'значения ставятся, а не прибавляются', () => audioApi.patchScheduleVoiceStates(PATH, [{ voiceId: 0, muted: true }])),
  fetchAudioFileBlob: c('bare', 'голый fetch мимо обёртки: повторов нет вовсе', () => audioApi.fetchAudioFileBlob('C:\\qf12\\a.wav')),
}

// ui-profiles UIP3.2: сверено с GnauralCore/server/ui-profile-store.ts.
const PROFILE = { name: 'qf12', savedAt: '', values: {} }
const UI_PROFILE_CASES: Readonly<Record<string, Case>> = {
  fetchUiProfiles: c('repeat', 'чтение', () => uiProfilesApi.fetchUiProfiles()),
  fetchDefaultUiProfile: c('repeat', 'чтение', () => uiProfilesApi.fetchDefaultUiProfile()),
  fetchUiProfile: c('repeat', 'чтение', () => uiProfilesApi.fetchUiProfile('qf12')),
  'saveUiProfile@new': c('once', 'повтор → 409 о собственном файле: раздел спросил бы «заменить?»', () => uiProfilesApi.saveUiProfile(PROFILE, false)),
  'saveUiProfile@over': c('repeat', 'файл пишется целиком', () => uiProfilesApi.saveUiProfile(PROFILE, true)),
  saveDefaultUiProfile: c('repeat', 'файл пишется целиком', () => uiProfilesApi.saveDefaultUiProfile(PROFILE)),
  removeOwnDefaultUiProfile: c('repeat', 'повтор → 404, его узнают как удаление', () => uiProfilesApi.removeOwnDefaultUiProfile()),
  renameUiProfile: c('once', 'повтор → 404: прежнего имени уже нет', () => uiProfilesApi.renameUiProfile('qf12', 'qf12-2')),
  deleteUiProfile: c('repeat', 'повтор → 404, его узнают как удаление', () => uiProfilesApi.deleteUiProfile('qf12')),
  // UIP3.3: сверено с GnauralCore/server/ui-view-switch.ts.
  fetchUiViewSwitch: c('repeat', 'чтение', () => uiProfilesApi.fetchUiViewSwitch()),
  beginUiViewSwitch: c('once', 'повтор → 409 о собственной копии: «прошлое применение не закончено»', () =>
    uiProfilesApi.beginUiViewSwitch({ target: { name: null, values: {} }, previous: {}, scope: 'all' })),
  resumeUiViewSwitch: c('long', 'убирает то же самое; работа длиной во все проекты', () => uiProfilesApi.resumeUiViewSwitch()),
  giveBackUiView: c('long', 'возвращает то же самое; работа длиной во все проекты', () => uiProfilesApi.giveBackUiView()),
  settleUiViewSwitch: c('repeat', 'копия названа своим временем: вторая просьба чужую не тронет', () =>
    uiProfilesApi.settleUiViewSwitch({ outcome: 'applied', takenAt: 'qf12' })),
}

const ALL_CASES: Readonly<Record<string, Case>> = { ...PROJECT_CASES, ...AUDIO_CASES, ...UI_PROFILE_CASES }

// ---- «сервер» ------------------------------------------------------------------------------------

const MARK = 'qf12-idem:'
type Mode = 'refuse' | 'late'
interface Context {
  readonly name: string
  readonly mode: Mode
  /** Ответ на n-й приход (с 1). Поздним бывает только первый: «сервер» выполнил его и замешкался с ответом. */
  readonly answer: (aArrival: number) => Response
}
const caller = new AsyncLocalStorage<Context>()

/** Позже срока первой попытки обёртки — но раньше срока единственной попытки неидемпотентного. */
const LATE_MS = FIRST_ATTEMPT_TIMEOUT_MS + 300

const originalFetch = globalThis.fetch
const arrivals = new Map<string, number>()
/** Шёл ли первый приход с сигналом: обёртка ставит его ВСЕГДА (свой срок), голый fetch без сигнала вызывающего — нет. */
const signalled = new Map<string, boolean>()
const heard: RequestFailure[] = []
let offFailure: (() => void) | null = null

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const context = caller.getStore()
    // Чужой вызов (таймер соседнего файла) — не наш: пусть его обслужит тот fetch, что стоял до нас.
    if (context === undefined) return await originalFetch(aInput as RequestInfo, aInit)
    const arrival = (arrivals.get(context.name) ?? 0) + 1
    arrivals.set(context.name, arrival)
    if (arrival === 1) signalled.set(context.name, aInit?.signal != null)
    // Сервер не слушает / соединение оборвано.
    if (context.mode === 'refuse') throw new TypeError(`${MARK}${context.name}`)
    if (arrival > 1) return context.answer(arrival)
    // Первая попытка ВЫПОЛНЕНА; ответ уходит поздно. Обрыв соединения клиентом — как у настоящего fetch.
    return await new Promise<Response>((aResolve, aReject) => {
      const signal = aInit?.signal
      const timer = setTimeout(() => aResolve(context.answer(arrival)), LATE_MS)
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        aReject(signal.reason)
      })
    })
  }) as unknown as typeof fetch
  offFailure = onRequestFailure((aFailure) => {
    if (aFailure.message.startsWith(MARK)) heard.push(aFailure)
  })
})

afterAll(() => {
  offFailure?.()
  globalThis.fetch = originalFetch
})

/** Ответ «всё хорошо» — правдоподобный для любого метода (переименованию нужен путь и проект). */
const okAnswer = (): Response => json({ path: 'C:\\qf12\\new.gnaural', project: { id: 'qf12-new' } })

interface Observed {
  readonly arrivals: number
  readonly signalled: boolean
  readonly settled: 'resolved' | 'rejected'
  readonly failure: ProjectApiFailure | null
  /** Чем отказал (null — не отказал). */
  readonly error: unknown
  /** Что вернул (null — отказал). */
  readonly value: unknown
}

async function runAll(aMode: Mode, aCases: Readonly<Record<string, { readonly call: () => Promise<unknown>; readonly answer?: (aArrival: number) => Response }>>): Promise<Record<string, Observed>> {
  const names = Object.keys(aCases)
  for (const name of names) {
    arrivals.delete(name)
    signalled.delete(name)
  }
  const results = await Promise.all(names.map(async (name) => {
    const { call, answer = okAnswer } = aCases[name]!
    return await caller.run({ name, mode: aMode, answer }, async () => {
      return await call().then(
        (aValue): readonly [string, Observed] => [name, { arrivals: 0, signalled: false, settled: 'resolved', failure: null, error: null, value: aValue }],
        (aError: unknown): readonly [string, Observed] => [name, { arrivals: 0, signalled: false, settled: 'rejected', failure: describeProjectApiFailure(aError), error: aError, value: null }],
      )
    })
  }))
  return Object.fromEntries(results.map(([name, observed]) => [name, { ...observed, arrivals: arrivals.get(name) ?? 0, signalled: signalled.get(name) === true }]))
}

/** Классификация по НАБЛЮДЕНИЮ: сколько раз дошёл до «сервера» и чем отказал. */
const classify = (aObserved: Observed): string => {
  if (aObserved.arrivals === 0) return 'не дошёл до сервера'
  if (aObserved.arrivals > 1) return 'repeat'
  if (aObserved.error instanceof OutcomeUnknownError) return 'once'
  return aObserved.signalled ? 'long' : 'bare'
}

const expectedRepeat = (aCases: Readonly<Record<string, Case>>): Record<string, Repeat> =>
  Object.fromEntries(Object.entries(aCases).map(([name, { repeat }]) => [name, repeat]))

// ---- опись -----------------------------------------------------------------------------------------

describe('QF12 (F-0080): опись идемпотентности покрывает каждый метод API', () => {
  test('каждая функция projectApi и audioApi описана; метод с вариантами — во всех', () => {
    const functions = (aApi: object): string[] =>
      Object.entries(aApi).filter(([, aValue]) => typeof aValue === 'function').map(([aName]) => aName).sort()
    const described = (aCases: Readonly<Record<string, Case>>): string[] =>
      [...new Set(Object.keys(aCases).map((aKey) => aKey.split('@')[0]!))].sort()
    expect({
      project: described(PROJECT_CASES),
      audio: described(AUDIO_CASES),
      uiProfiles: described(UI_PROFILE_CASES),
    }).toEqual({
      project: functions(projectApi),
      audio: functions(audioApi).filter((aName) => aName !== 'getFileUrl'),
      uiProfiles: functions(uiProfilesApi),
    })
    // Вариант заводится только там, где исход и правда разный: иначе он — шум, прячущий ошибку описи.
    const variants = Object.keys(ALL_CASES).filter((aKey) => aKey.includes('@'))
    const byMethod = new Map<string, Set<Repeat>>()
    for (const key of variants) {
      const method = key.split('@')[0]!
      byMethod.set(method, (byMethod.get(method) ?? new Set()).add(ALL_CASES[key]!.repeat))
    }
    expect([...byMethod].filter(([, kinds]) => kinds.size < 2).map(([method]) => method)).toEqual([])
  })
})

// ---- обрыв -----------------------------------------------------------------------------------------

describe('QF12 (F-0080): обрыв соединения не порождает второго запроса у неидемпотентного', () => {
  let observed: Record<string, Observed> = {}

  beforeAll(async () => {
    heard.length = 0
    observed = await runAll('refuse', ALL_CASES)
  })

  test('опись совпадает с наблюдением: повтор — только у идемпотентных', () => {
    // Долгая работа по ОБРЫВУ повторяется, как любая идемпотентная (замечание 8 критика QF12): отвергнутое
    // соединение её не начинало. Отличие 'long' видно только по сроку — в «позднем ответе» ниже.
    const wanted = Object.fromEntries(Object.entries(expectedRepeat(ALL_CASES)).map(([name, repeat]) => [name, repeat === 'long' ? 'repeat' : repeat]))
    expect(Object.fromEntries(Object.entries(observed).map(([name, aObserved]) => [name, classify(aObserved)])))
      .toEqual(wanted)
  })

  test('отказ неидемпотентного — «сеть, исход неизвестен», у идемпотентного — просто «сеть»', () => {
    const seen = Object.fromEntries(Object.entries(observed)
      .filter(([name]) => ALL_CASES[name]!.repeat !== 'bare')
      .map(([name, aObserved]) => [name, `${aObserved.failure?.kind}:${aObserved.failure?.outcomeUnknown === true}`]))
    const wanted = Object.fromEntries(Object.entries(ALL_CASES)
      .filter(([, aCase]) => aCase.repeat !== 'bare')
      .map(([name, aCase]) => [name, `network:${aCase.repeat === 'once'}`]))
    expect(seen).toEqual(wanted)
  })

  test('неидемпотентный свидетелю не сообщает: «запрос не выполнен» о нём может быть неправдой', () => {
    // Свидетель IW2.4 говорит «правка не записана» / «запрос не выполнен» — а исход неизвестен. Говорить
    // обязан вызывающий (`CALLER_TELLS`), и говорит «могло выполниться — проверьте» (тест ниже).
    const once = Object.entries(ALL_CASES).filter(([, aCase]) => aCase.repeat === 'once').map(([name]) => name)
    expect(once.length).toBeGreaterThan(3)
    // Свидетель этого файла слышит (запрос с голосом «запрос не выполнен») — молчание ниже не от глухоты.
    expect(heard.some((aFailure) => aFailure.message === `${MARK}fetchProject`)).toBe(true)
    expect(heard.filter((aFailure) => once.some((name) => aFailure.message === `${MARK}${name}`)).map((aFailure) => aFailure.label))
      .toEqual([])
  })

  // Замечание 1 критика QF12: «исход неизвестен» под заголовком «не удалось / не открыта / не импортирован /
  // не сохранена» противоречил сам себе. Здесь — ГОТОВАЯ строка владельца: настоящий отказ настоящего вызова
  // выше, настоящий разбор места вызова, настоящий vue-i18n над настоящими локалями (обе).
  test('исход неизвестен: владелец читает «сервер не ответил на …», а не «не удалось»', () => {
    const failureOf = (aName: string): ProjectApiFailure => observed[aName]!.failure!
    const lines = (t: UiTranslate): Record<string, string> => {
      const notice = (aNotice: { titleKey: string; reasonKey: string; params: Readonly<Record<string, string>> }): string =>
        t(aNotice.titleKey, { reason: t(aNotice.reasonKey, aNotice.params) })
      return {
        copyProject: notice(describeProjectNameFailure(failureOf('copyProject'), 'copy')),
        renameProject: notice(describeProjectNameFailure(failureOf('renameProject'), 'rename')),
        resetDefaultProject: notice(describeProjectClearFailure(failureOf('resetDefaultProject'))),
        revealProject: projectRowFailureMessage(observed.revealProject!.error, 'reveal', 'qf12.gnaural', t),
        importProject: projectImportFailureMessage(observed.importProject!.error, t),
        'updateProjectSettings@migrate': projectSettingsFailureMessage(observed['updateProjectSettings@migrate']!.error, 'save', t),
      }
    }
    const ru = lines(translator('ru'))
    const en = lines(translator('en'))
    const wrong = [
      ...Object.entries(ru).filter(([, aText]) => !aText.startsWith('Сервер не ответил на ') || /не удалось|не открыта|не импортирован|не сохранена/iu.test(aText)),
      ...Object.entries(en).filter(([, aText]) => !aText.startsWith('The server did not answer ') || /could not|was not/iu.test(aText)),
    ].map(([name, aText]) => `${name}: ${aText}`)
    expect(wrong).toEqual([])
    // Описано ровно то, что неидемпотентно и говорит с владельцем (create-default — своё сообщение старта,
    // ветка журнала — своё), и все они правда отказали «исходом неизвестен».
    expect(Object.keys(ru).every((aName) => ALL_CASES[aName]!.repeat === 'once' && observed[aName]!.error instanceof OutcomeUnknownError)).toBe(true)
  })

  // Вторая очередь (AudioPage.vue): сброс noname ПОСЛЕ легшей копии — копия состоялась, и об этом строка
  // говорит прямо, а про noname — что ответа нет, без «не удалось очистить / вернуть». Подстановки — как у
  // страницы (имя и папка копии).
  test('сброс noname после копии без ответа: «копия сохранена/создана», про noname — «сервер не ответил»', () => {
    const failure = observed.resetDefaultProject!.failure!
    const render = (t: UiTranslate, aContext: 'saved-as-copy' | 'copy-reset'): string => {
      const notice = describeProjectClearFailure(failure, aContext)
      return t(notice.titleKey, { name: 'Копия.gnaural', folder: 'C:\\qf12', reason: t(notice.reasonKey, notice.params) })
    }
    const lines = {
      ru: [render(translator('ru'), 'saved-as-copy'), render(translator('ru'), 'copy-reset')],
      en: [render(translator('en'), 'saved-as-copy'), render(translator('en'), 'copy-reset')],
    }
    const wrong = [
      ...lines.ru.filter((aText) => !/^Копия (сохранена|создана)/u.test(aText) || !aText.includes('сервер не ответил') || /не удалось/iu.test(aText)),
      ...lines.en.filter((aText) => !/^(A copy was saved|The copy was created)/u.test(aText) || !aText.includes('server did not answer') || /could not/iu.test(aText)),
    ]
    expect(wrong).toEqual([])
  })
})

// ---- поздний ответ ------------------------------------------------------------------------------------

// Один прогон на все тесты ниже: срок первой попытки — настоящие 10 с, и платить их дважды незачем.
let lateRun: Promise<Record<string, Observed>> | null = null

/** «Сервер» F-0080: копия ЛЕГЛА на первой попытке; повтор видит файл на месте (текст — project-store.ts). */
const COPY_TARGET = 'C:\\qf12\\copy.gnaural'
const STORY_CASES = {
  'F-0080 copy': {
    call: () => projectApi.copyProject('qf12-src', COPY_TARGET),
    answer: (aArrival: number) => aArrival === 1
      ? json({ path: COPY_TARGET, project: { id: 'qf12-copy' } })
      : json({ error: `Cannot save a copy: a file already exists at ${COPY_TARGET}` }, 409),
  },
  'F-0080 rename': {
    call: () => projectApi.renameProject('qf12-old', 'new.gnaural'),
    answer: (aArrival: number) => aArrival === 1
      ? json({ path: 'C:\\qf12\\new.gnaural', project: { id: 'qf12-new' } })
      : json({ error: 'Project not found' }, 404),
  },
  'F-0080 create-default': {
    call: () => projectApi.createDefaultProject(DEFAULTS),
    answer: (aArrival: number) => json({ path: 'C:\\qf12\\noname.gnaural', project: { id: 'qf12-noname' }, created: aArrival === 1 }),
  },
}

function late(): Promise<Record<string, Observed>> {
  lateRun ??= runAll('late', { ...ALL_CASES, ...STORY_CASES })
  return lateRun
}

describe('QF12 (F-0080): ответ позже срока первой попытки', () => {
  test('условие замка: «поздно» — позже срока первой попытки и раньше срока единственной', () => {
    expect(LATE_MS).toBeGreaterThan(FIRST_ATTEMPT_TIMEOUT_MS)
    expect(LATE_MS).toBeLessThan(singleAttemptTimeoutMs())
  })

  test('«Сохранить как»: копия легла, ответ опоздал — владелец видит копию, второго POST нет', async () => {
    const copy = (await late())['F-0080 copy']!
    // До починки: два прихода, 409 — и форма «в этой папке уже есть файл с таким именем».
    const owner = copy.failure === null ? null : describeProjectNameFailure(copy.failure, 'copy').reasonKey
    expect({ arrivals: copy.arrivals, settled: copy.settled, owner, path: (copy.value as { path?: string } | null)?.path })
      .toEqual({ arrivals: 1, settled: 'resolved', owner: null, path: COPY_TARGET })
  }, 30_000)

  test('переименование и старт noname: поздний ответ — правда первой попытки', async () => {
    const run = await late()
    const rename = run['F-0080 rename']!
    const start = run['F-0080 create-default']!
    expect({
      rename: { arrivals: rename.arrivals, settled: rename.settled, failure: rename.failure?.kind ?? null },
      // `created: true` — файл написала эта попытка: старт поставит вид заготовки (QF10).
      start: { arrivals: start.arrivals, created: (start.value as { created?: boolean } | null)?.created },
    }).toEqual({
      rename: { arrivals: 1, settled: 'resolved', failure: null },
      start: { arrivals: 1, created: true },
    })
  }, 30_000)

  test('каждый метод: неидемпотентный дожидается ответа одной попыткой, идемпотентный — повторяет', async () => {
    const run = await late()
    const seen = Object.fromEntries(Object.keys(ALL_CASES).map((name) => [name, `${run[name]!.arrivals}:${run[name]!.settled}`]))
    const wanted = Object.fromEntries(Object.entries(ALL_CASES).map(([name, aCase]) => [name, `${aCase.repeat === 'repeat' ? 2 : 1}:resolved`]))
    expect(seen).toEqual(wanted)
  }, 30_000)
})
