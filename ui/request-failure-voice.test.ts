// ЗАМОК QF9 (F-0075) — ТОСТ «ПРАВКА НЕ ЗАПИСАНА» ТОЛЬКО У ЗАПРОСА, КОТОРЫЙ НЁС ПРАВКУ.
//
// ЗАЧЕМ ОН. Сбой `create-default` на старте (замерено пробой QF9 на собранном приложении) давал
// владельцу тост «Сервер не отвечает: правка не записана (/api/projects/create-default). Повторите
// правку…» — правок на старте нет, — и рядом второе сообщение, собственное сообщение старта. Причина
// общая для всех ручек: свидетель отказа IW2.4 слышал КАЖДЫЙ запрос обоих `requestJson`
// (project-api.ts, audio-api.ts) и про каждый говорил одно и то же.
//
// ПРАВИЛО (одно на все ручки, объявлено у каждого метода API):
//   * 'edit'    — запрос несёт правку: свидетель говорит «правка не записана» (IW-D5);
//   * 'request' — правки в запросе нет: свидетель говорит «запрос не выполнен»;
//   * 'silent'  — вызывающий сам говорит об отказе словами интерфейса: свидетель молчит, сообщение
//                 одно, а не два (так QF1 выключил его у записи документа).
//
// КАК УСТРОЕН. Настоящие методы `projectApi` и `audioApi`, настоящая обёртка, настоящий свидетель
// (`onRequestFailure`); подменён только `fetch` — он отвергает соединение, как остановленный сервер.
// Методы зовутся ВСЕ РАЗОМ, а отказ привязывается к методу через AsyncLocalStorage: стаб знает, чей
// это вызов, и кладёт имя метода в текст ошибки, который обёртка отдаёт свидетелю. Так нет ни
// подсчёта по времени, ни путаницы одинаковых путей (GET и POST секции — один путь).
//
// ЗАМОК НЕ ПРОХОДИТ САМ ПО СЕБЕ. Таблица ниже обязана покрыть КАЖДУЮ функцию обоих объектов API:
// новый метод без объявления краснеет здесь, а не тихо получает умолчание обёртки.
//
// ЧУЖОЙ ТРАФИК. `bun test` делит модули между файлами, и таймеры соседа (очередь журнала, секции)
// могут выстрелить в наш `fetch` (память «Стаб fetch собирает чужой трафик»). Вызов без нашего
// контекста уходит в прежний `fetch` нетронутым, а свидетель считает только отказы с нашей меткой.
import { AsyncLocalStorage } from 'node:async_hooks'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { audioApi } from './audio-api'
import { projectApi } from './project-api'
import { onRequestFailure, type RequestFailure } from './resilient-request'
import { uiProfilesApi } from './ui-profiles/ui-profiles-api'

type Voice = 'edit' | 'request' | 'silent'

const MARK = 'qf9-voice:'
const caller = new AsyncLocalStorage<string>()

const DEFAULTS = {
  baseFreq: 200,
  beatFreq: 10,
  volume: 0.5,
  balance: 0,
  durationSec: 60,
  loops: 1,
}

type ProjectApi = typeof projectApi
type AudioApi = typeof audioApi

/** Каждый метод — настоящий вызов с правдоподобными аргументами и ожидаемый голос свидетеля. */
const PROJECT_CASES: Readonly<Record<keyof ProjectApi, readonly [Voice, (aApi: ProjectApi) => Promise<unknown>]>> = {
  openProject: ['request', (a) => a.openProject('C:\\qf9\\a.gnaural')],
  // QF11 (F-0077): список проектов вкладка Настроек называет словами интерфейса на месте списка.
  fetchProjects: ['silent', (a) => a.fetchProjects()],
  fetchProject: ['request', (a) => a.fetchProject('qf9')],
  fetchSection: ['request', (a) => a.fetchSection('qf9', 'gtrackLanes')],
  putSection: ['edit', (a) => a.putSection({ id: 'qf9', name: 'gtrackLanes', value: {} })],
  fetchShadow: ['request', (a) => a.fetchShadow('qf9')],
  putShadow: ['edit', (a) => a.putShadow({ id: 'qf9', schedule: {} } as never)],
  fetchUndoLogChain: ['request', (a) => a.fetchUndoLogChain('qf9')],
  appendUndoLog: ['edit', (a) => a.appendUndoLog({ id: 'qf9', commits: [] } as never)],
  putUndoLogRefs: ['edit', (a) => a.putUndoLogRefs({ id: 'qf9' } as never)],
  clearUndoLog: ['request', (a) => a.clearUndoLog('qf9')],
  fetchUndoLogBranches: ['request', (a) => a.fetchUndoLogBranches('qf9')],
  deleteUndoLogBranch: ['silent', (a) => a.deleteUndoLogBranch({ id: 'qf9', tip: 'c1' })],
  relinkProject: ['silent', (a) => a.relinkProject({ id: 'qf9', path: 'C:\\qf9\\b.gnaural' })],
  putNewProjectDefaults: ['request', (a) => a.putNewProjectDefaults(DEFAULTS as never)],
  // Главный случай находки: сбой старта говорит СВОИМ сообщением, тоста про правку нет.
  createDefaultProject: ['silent', (a) => a.createDefaultProject(DEFAULTS as never)],
  resetDefaultProject: ['silent', (a) => a.resetDefaultProject(DEFAULTS as never)],
  copyProject: ['silent', (a) => a.copyProject('qf9', 'C:\\qf9\\copy.gnaural')],
  renameProject: ['silent', (a) => a.renameProject('qf9', 'new.gnaural')],
  // QF11 (F-0077, F-0078): действия списка проектов — сообщение вкладки Настроек словами интерфейса.
  deleteProject: ['silent', (a) => a.deleteProject('qf9')],
  exportProject: ['silent', (a) => a.exportProject('qf9')],
  importProject: ['silent', (a) => a.importProject({}, false)],
  revealProject: ['silent', (a) => a.revealProject('qf9')],
  // F-0074: оба отказа вкладка Настроек называет словами интерфейса.
  fetchProjectSettings: ['silent', (a) => a.fetchProjectSettings()],
  updateProjectSettings: ['silent', (a) => a.updateProjectSettings({ userDataRoot: 'C:\\qf9', migrate: false })],
}

const AUDIO_CASES: Readonly<Record<Exclude<keyof AudioApi, 'getFileUrl'>, readonly [Voice, (aApi: AudioApi) => Promise<unknown>]>> = {
  fetchSchedule: ['request', (a) => a.fetchSchedule('C:\\qf9\\a.gnaural')],
  // pcm-viz PCV1.2: о сбое сводки клипа говорит стор клипов (запись failed; старый сервер — одна подсказка).
  fetchClipSummary: ['silent', (a) => a.fetchClipSummary('C:\\qf9\\a.wav')],
  // pcm-viz PCV3.3: о сбое уровней слоёв говорит стор уровней (запись failed; старый сервер — одна подсказка).
  fetchSoloLevels: ['silent', (a) => a.fetchSoloLevels('C:\\qf9\\a.gnaural', [1])],
  // QF11 (F-0077, F-0078): аудио-кэш — вкладка Настроек говорит сама (сводка на месте, удаление сообщением).
  fetchAudioCacheSummary: ['silent', (a) => a.fetchAudioCacheSummary()],
  // AMS1.3 (F-0131): память анализов — отказ называет форма раздела «Аудио-кэш» строкой на месте.
  fetchAnalysisMemory: ['silent', (a) => a.fetchAnalysisMemory()],
  putAnalysisMemory: ['silent', (a) => a.putAnalysisMemory({ keepClosedShown: false, budgetGb: 3 })],
  // GRL2.4: подробный след установленной программы — об отказе говорит use-detailed-trail.ts.
  fetchDetailedTrail: ['silent', (a) => a.fetchDetailedTrail()],
  putDetailedTrail: ['silent', (a) => a.putDetailedTrail(true)],
  deleteAudioCache: ['silent', (a) => a.deleteAudioCache({ cacheFile: 'qf9.wav' })],
  fetchEditorDocument: ['request', (a) => a.fetchEditorDocument('C:\\qf9\\a.gnaural')],
  saveEditorDocument: ['edit', (a) => a.saveEditorDocument({ path: 'C:\\qf9\\a.gnaural', content: '' } as never)],
  validateEditorDocument: ['request', (a) => a.validateEditorDocument({ path: 'C:\\qf9\\a.gnaural', content: '' } as never)],
  applyLiveVoiceMute: ['request', (a) => a.applyLiveVoiceMute('C:\\qf9\\a.gnaural', [{ voiceIndex: 0, muted: true }])],
  patchScheduleVoiceState: ['edit', (a) => a.patchScheduleVoiceState({ path: 'C:\\qf9\\a.gnaural' } as never)],
  patchScheduleVoiceStates: ['edit', (a) => a.patchScheduleVoiceStates('C:\\qf9\\a.gnaural', [{ voiceId: 0, muted: true }])],
  // Блоб звука идёт голым fetch, мимо обёртки: свидетель его не слышит и не слышал.
  fetchAudioFileBlob: ['silent', (a) => a.fetchAudioFileBlob('C:\\qf9\\a.wav')],
}

// ui-profiles UIP3.2: об отказе говорит раздел «Профили» (ui-profiles/ui-profiles-form.ts).
const PROFILE = { name: 'qf9', savedAt: '', values: {} }
type UiProfilesApi = typeof uiProfilesApi
const UI_PROFILE_CASES: Readonly<Record<keyof UiProfilesApi, readonly [Voice, (aApi: UiProfilesApi) => Promise<unknown>]>> = {
  fetchUiProfiles: ['silent', (a) => a.fetchUiProfiles()],
  fetchDefaultUiProfile: ['silent', (a) => a.fetchDefaultUiProfile()],
  fetchUiProfile: ['silent', (a) => a.fetchUiProfile('qf9')],
  saveUiProfile: ['silent', (a) => a.saveUiProfile(PROFILE, true)],
  saveDefaultUiProfile: ['silent', (a) => a.saveDefaultUiProfile(PROFILE)],
  removeOwnDefaultUiProfile: ['silent', (a) => a.removeOwnDefaultUiProfile()],
  renameUiProfile: ['silent', (a) => a.renameUiProfile('qf9', 'qf9-2')],
  deleteUiProfile: ['silent', (a) => a.deleteUiProfile('qf9')],
  // UIP3.3: о замене вида говорит ui-profiles/use-ui-profile-switch.ts.
  fetchUiViewSwitch: ['silent', (a) => a.fetchUiViewSwitch()],
  beginUiViewSwitch: ['silent', (a) => a.beginUiViewSwitch({ target: { name: null, values: {} }, previous: {}, scope: 'all' })],
  resumeUiViewSwitch: ['silent', (a) => a.resumeUiViewSwitch()],
  giveBackUiView: ['silent', (a) => a.giveBackUiView()],
  settleUiViewSwitch: ['silent', (a) => a.settleUiViewSwitch({ outcome: 'applied', takenAt: 'qf9' })],
}

/** QF1: место вызова выключает свидетеля у записи документа — правило QF9 этого не отменяет. */
const CALL_SITE_CASES: Readonly<Record<string, readonly [Voice, () => Promise<unknown>]>> = {
  'fetchEditorDocument@write': ['silent', () => audioApi.fetchEditorDocument('C:\\qf9\\a.gnaural', undefined, { reportFailure: false })],
  'saveEditorDocument@write': ['silent', () => audioApi.saveEditorDocument({ path: 'C:\\qf9\\a.gnaural', content: '' } as never, undefined, { reportFailure: false })],
}

const originalFetch = globalThis.fetch
const heard: RequestFailure[] = []
/** Сколько раз каждый вызов дошёл до подменённого сервера. «Свидетель молчал» засчитывается только
 *  вызову, который ДОШЁЛ (замечание 3 критика): иначе потерянный контекст AsyncLocalStorage увёл бы
 *  запрос в прежний `fetch`, отказ пришёл бы без метки — и пять «молчащих» методов зеленели бы сами. */
const reached = new Map<string, number>()
let offFailure: (() => void) | null = null

beforeAll(() => {
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const who = caller.getStore()
    // Чужой вызов (таймер соседнего файла) — не наш: пусть его обслужит тот fetch, что стоял до нас.
    if (who === undefined) return await originalFetch(aInput as RequestInfo, aInit)
    reached.set(who, (reached.get(who) ?? 0) + 1)
    // Сервер не слушает: соединение отвергнуто — обёртка отповторит своё и сдастся.
    throw new TypeError(`${MARK}${who}`)
  }) as unknown as typeof fetch
  offFailure = onRequestFailure((aFailure) => {
    if (aFailure.message.startsWith(MARK)) heard.push(aFailure)
  })
})

afterAll(() => {
  offFailure?.()
  globalThis.fetch = originalFetch
})

/** Голос свидетеля для каждого вызова: что он сказал (по `carries`) или что промолчал. */
async function voices(aCases: Readonly<Record<string, readonly [Voice, () => Promise<unknown>]>>): Promise<Record<string, string>> {
  heard.length = 0
  reached.clear()
  await Promise.all(Object.entries(aCases).map(async ([name, [, call]]) => {
    await caller.run(name, async () => {
      await call().then(
        () => { throw new Error(`${name}: вызов не отказал — стаб не сработал`) },
        () => undefined,
      )
    })
  }))
  const result: Record<string, string> = {}
  for (const name of Object.keys(aCases)) {
    const mine = heard.filter((aFailure) => aFailure.message === `${MARK}${name}`)
    if ((reached.get(name) ?? 0) === 0) {
      // Запрос до сервера не дошёл — о голосе свидетеля этот прогон не говорит ничего.
      result[name] = 'не дошёл до сервера'
      continue
    }
    // Больше одного голоса на вызов — тоже дефект: значит, обёртка сообщает на каждой попытке.
    result[name] = mine.length === 0 ? 'silent' : mine.map((aFailure) => aFailure.carries).join('+')
  }
  return result
}

const expected = (aCases: Readonly<Record<string, readonly [Voice, unknown]>>): Record<string, string> =>
  Object.fromEntries(Object.entries(aCases).map(([name, [voice]]) => [name, voice]))

describe('QF9 (F-0075): свидетель отказа говорит правду о том, что нёс запрос', () => {
  test('таблица покрывает каждую функцию projectApi и audioApi — новый метод без объявления краснеет', () => {
    const functions = (aApi: object): string[] =>
      Object.entries(aApi).filter(([, aValue]) => typeof aValue === 'function').map(([aName]) => aName).sort()
    expect({
      project: functions(projectApi),
      audio: functions(audioApi).filter((aName) => aName !== 'getFileUrl'),
      uiProfiles: functions(uiProfilesApi),
    }).toEqual({
      project: Object.keys(PROJECT_CASES).sort(),
      audio: Object.keys(AUDIO_CASES).sort(),
      uiProfiles: Object.keys(UI_PROFILE_CASES).sort(),
    })
  })

  test('projectApi: «правка не записана» — только у записей правки; старт, форма имени и Настройки — молча', async () => {
    const cases = Object.fromEntries(
      Object.entries(PROJECT_CASES).map(([name, [voice, call]]) => [name, [voice, () => call(projectApi)] as const]),
    )
    expect(await voices(cases)).toEqual(expected(PROJECT_CASES))
  })

  test('audioApi: «правка не записана» — только у записи документа и состояния голосов в файле', async () => {
    const cases = Object.fromEntries(
      Object.entries(AUDIO_CASES).map(([name, [voice, call]]) => [name, [voice, () => call(audioApi)] as const]),
    )
    expect(await voices(cases)).toEqual(expected(AUDIO_CASES))
  })

  test('uiProfilesApi: правки проекта эти запросы не несут, об отказе говорит раздел', async () => {
    const cases = Object.fromEntries(
      Object.entries(UI_PROFILE_CASES).map(([name, [voice, call]]) => [name, [voice, () => call(uiProfilesApi)] as const]),
    )
    expect(await voices(cases)).toEqual(expected(UI_PROFILE_CASES))
  })

  test('QF1 цел: запись документа с `reportFailure: false` свидетелю не сообщает', async () => {
    expect(await voices(CALL_SITE_CASES)).toEqual(expected(CALL_SITE_CASES))
  })
})

// ОПИСЬ МЕСТ ВЫЗОВА `CALLER_TELLS` (замечание 3 критика QF9). Свидетель у метода выключен потому, что
// говорит ВЫЗЫВАЮЩИЙ, — а это свойство мест вызова, не метода. Новое место вызова такого метода
// (или его обёрток, через которые идёт голос) краснеет здесь, пока его не внесут в опись: с тем, кто
// говорит владельцу, и с замком, который это доказывает настоящим вызовом.
//
// Граница проверки названа: места ищутся по тексту исходников (комментарии вырезаны), как в
// key-references.test.ts; доказательство голоса — существующий тест с настоящим вызовом, на который
// опись ссылается по файлу и началу названия (их существование проверяется здесь же).

/** Методы API с выключенным свидетелем — выводятся из таблиц выше (обеих, QF11), а не перечисляются
 *  заново. `fetchAudioFileBlob` молчит по другой причине: он идёт мимо обёртки. */
const CALLER_TELLS_METHODS: readonly string[] = [...Object.entries(PROJECT_CASES), ...Object.entries(AUDIO_CASES), ...Object.entries(UI_PROFILE_CASES)]
  .filter(([name, [voice]]) => voice === 'silent' && name !== 'fetchAudioFileBlob')
  .map(([name]) => name)
  .sort()

/** Обёртки, сквозь которые голос метода доходит до экрана: их места вызова описываются так же. */
const VOICE_WRAPPERS: Readonly<Record<string, string>> = {
  resetNonameWithView: 'resetDefaultProject',
  deleteProjectUndoLogBranchFor: 'deleteUndoLogBranch',
  deleteUndoBranch: 'deleteUndoLogBranch',
}

interface CallerSite {
  /** `<файл относительно GnauralCore/ui>:<вызываемое>`. */
  readonly site: string
  /** Кто и как говорит владельцу об отказе. */
  readonly voice: string
  /** Замок с настоящим вызовом: файл и начало названия теста. */
  readonly guard: readonly [string, string]
}

/** ui-profiles UIP3.2: раздел «Профили» — каждый метод зовётся из одного места, замок у каждого свой. */
const PROFILE_SITES: readonly CallerSite[] = ([
  ['fetchUiProfiles', 'строка на месте списка', 'список не загрузился'],
  ['saveUiProfile', 'сообщение «не сохранён» / «не импортирован»', 'имя занято'],
  ['saveDefaultUiProfile', 'сообщение «не сохранён»', 'профиль по умолчанию'],
  ['removeOwnDefaultUiProfile', 'сообщение «не возвращён»; «уже нет» — возвращён', 'профиль по умолчанию'],
  ['renameUiProfile', 'сообщение «не переименован»', 'переименование'],
  ['deleteUiProfile', 'сообщение «не удалён»; «уже нет» — удалён', 'удаление'],
  ['fetchUiProfile', 'сообщение «не экспортирован»', 'экспорт'],
  ['fetchDefaultUiProfile', 'сообщение «не экспортирован»', 'экспорт'],
] as const).map(([method, voice, title]) => ({
  site: `ui-profiles/ui-profiles-form.ts:${method}`, voice, guard: ['ui-profiles/ui-profiles-form.test.ts', title],
}))
const SWITCH_SITES: readonly CallerSite[] = ([
  ['ui-profile-switch', 'beginUiViewSwitch', 'сообщение «Вид не изменён» / «исход неизвестен»', 'сервер отказал'],
  ['ui-profile-switch', 'resumeUiViewSwitch', 'то же', 'прерванное применение'],
  ['ui-profile-switch', 'giveBackUiView', 'то же', 'возврат'],
  ['ui-profile-switch', 'fetchUiViewSwitch', 'нет ответа — нет и строки «Вернуть прежний вид»; применение при незаконченном отказывает сервер', 'сервер прежней сборки'],
  ['use-ui-profile-switch', 'settleUiViewSwitch', 'пометка «не закончено» остаётся, спросит следующий старт', 'сервер не принял окончание'],
] as const).map(([file, method, voice, title]) => ({
  site: `ui-profiles/${file}.ts:${method}`, voice, guard: ['ui-profiles/ui-profile-switch.test.ts', title],
}))

const CALLER_SITES: readonly CallerSite[] = [
  ...PROFILE_SITES,
  ...SWITCH_SITES,
  {
    site: 'pages/AudioPage.vue:fetchDetailedTrail',
    voice: 'нет пункта меню: с сервером, который выключателя не знает, переключать нечего',
    guard: ['composables/use-detailed-trail.test.ts', 'a workspace, and a server without the switch: no item'],
  },
  {
    site: 'pages/AudioPage.vue:putDetailedTrail',
    voice: 'сообщение audio.trailFailed с путём файла',
    guard: ['composables/use-detailed-trail.test.ts', 'a refusal is told and the item stays as it was'],
  },
  {
    site: 'stores/startup-project.ts:createDefaultProject',
    voice: 'исход failed → AudioPage.vue, startupFailureMessage → $q.notify',
    guard: ['stores/startup-project.test.ts', 'сервер не слушает: свидетель IW2.4 молчит'],
  },
  {
    site: 'composables/noname-view-template.ts:resetDefaultProject',
    voice: 'resetNonameWithView бросает отказ наружу — говорят его вызывающие (две строки ниже)',
    guard: ['stores/project-new.test.ts', 'reset-default отказал: форма ОСТАЁТСЯ'],
  },
  {
    site: 'stores/project-new.ts:resetNonameWithView',
    voice: 'clear-failed → диалог «Новый» и плашка AudioPage (describeProjectApiFailureReason)',
    guard: ['stores/project-new.test.ts', 'reset-default отказал: форма ОСТАЁТСЯ'],
  },
  {
    site: 'stores/project-name.ts:resetNonameWithView',
    voice: 'resetFailure → плашка AudioPage «копия легла, сброс не удался»',
    guard: ['stores/project-name.test.ts', 'сброс не удался — копия всё равно СОСТОЯЛАСЬ'],
  },
  {
    site: 'stores/project-name.ts:copyProject',
    voice: 'форма имени, describeProjectNameFailure (NP7.3)',
    guard: ['stores/project-name.test.ts', '409 «имя занято»: форма ОСТАЁТСЯ открытой'],
  },
  {
    site: 'stores/project-name.ts:renameProject',
    voice: 'форма имени, describeProjectNameFailure (NP7.3)',
    guard: ['stores/project-name.test.ts', 'кросс-томный перенос (EXDEV) назван своей причиной'],
  },
  {
    site: 'composables/use-project.ts:deleteUndoLogBranch',
    voice: 'deleteProjectUndoLogBranchFor отдаёт { error } — дальше слой дорожек (строка ниже)',
    guard: ['composables/request-failure-notice.test.ts', 'сервер не слушает: deleteProjectUndoLogBranchFor отдаёт { error }'],
  },
  {
    site: 'composables/lane-undo-log.ts:deleteProjectUndoLogBranchFor',
    voice: 'deleteUndoBranch → \'failed\' → панель журнала (строка ниже)',
    guard: ['composables/request-failure-notice.test.ts', 'сервер не слушает: deleteProjectUndoLogBranchFor отдаёт { error }'],
  },
  {
    site: 'components/UndoJournalPanel.vue:deleteUndoBranch',
    voice: "не 'ok' и не 'tagged' → Notify audio.undoBranchDeleteFailed (проверено ниже по исходнику)",
    guard: ['request-failure-voice.test.ts', 'панель журнала говорит об отказе удаления ветки сама'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:fetchProjectSettings',
    voice: 'поле «Папка пользовательских данных», projectSettingsFailureMessage (F-0074)',
    guard: ['settings/project-settings-failure.test.ts', 'загрузка и сохранение настройки папки — через projectSettingsFailureMessage'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:updateProjectSettings',
    voice: 'поле «Папка пользовательских данных», projectSettingsFailureMessage (F-0074)',
    guard: ['settings/project-settings-failure.test.ts', 'загрузка и сохранение настройки папки — через projectSettingsFailureMessage'],
  },
  // QF11 (F-0077, F-0078): прочие действия вкладки Настроек. Замок — настоящий setup() вкладки.
  {
    site: 'settings/GnauralSettingsTab.vue:fetchProjects',
    voice: 'строка на месте списка (projectsListError), projectsListFailureMessage',
    guard: ['settings/settings-tab-actions.test.ts', 'список проектов: отказ — строкой на месте списка'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:relinkProject',
    voice: '$q.notify, projectRowFailureMessage(relink)',
    guard: ['settings/settings-tab-actions.test.ts', 'привязка к файлу: отказ — одно сообщение'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:deleteProject',
    voice: '$q.notify, projectRowFailureMessage(delete) / orphanGcFailureMessage (сборка сирот)',
    guard: ['settings/settings-tab-actions.test.ts', 'удаление проекта: отказ — сообщение, журнал открытого файла НЕ забыт'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:exportProject',
    voice: '$q.notify, projectRowFailureMessage(export)',
    guard: ['settings/settings-tab-actions.test.ts', 'экспорт, «Открыть папку», импорт: отказ — одно сообщение'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:revealProject',
    voice: '$q.notify, projectRowFailureMessage(reveal)',
    guard: ['settings/settings-tab-actions.test.ts', 'экспорт, «Открыть папку», импорт: отказ — одно сообщение'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:importProject',
    voice: '$q.notify, projectImportFailureMessage (409 «уже есть» — диалог «заменить?»)',
    guard: ['settings/settings-tab-actions.test.ts', 'экспорт, «Открыть папку», импорт: отказ — одно сообщение'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:fetchAudioCacheSummary',
    voice: 'баннер аудио-кэша (cacheError), audioCacheFailureMessage(load)',
    guard: ['settings/settings-tab-actions.test.ts', 'аудио-кэш: отказ сводки — на месте, отказ удаления — сообщением'],
  },
  // pcm-viz PCV1.2: сводка клипа PCM-голоса. Тост выключен у самого запроса — сбой стор клипов превращает
  // в запись `failed` (следующий request повторит), а «сервер старой сборки» — в флаг `routeMissing` и
  // одно событие `onRouteMissing` (подсказка `clipSummaryRouteMissingMessage`; на экран её ставит холст).
  {
    site: 'composables/clip-summary-store.ts:fetchClipSummary',
    voice: 'запись failed / флаг routeMissing + одна подсказка clipSummaryRouteMissingMessage (PCV-D13)',
    guard: ['composables/clip-summary-store.test.ts', 'стор клипов: старый сервер (настоящий 404)'],
  },
  // pcm-viz PCV3.3 (PCV-D21): уровни слоёв партитуры — тем же устройством, что сводка клипа: запись failed, старый
  // сервер — флаг routeMissing и одна весть (подсказку `audio.soloLevelsRouteMissing` ставит clip-summary-notice.ts).
  {
    site: 'composables/solo-levels-store.ts:fetchSoloLevels',
    voice: 'запись failed / флаг routeMissing + одна подсказка audio.soloLevelsRouteMissing (PCV-D21)',
    guard: ['composables/solo-levels-store.test.ts', 'старый сервер — признак, одна весть, дальше запросов нет'],
  },
  // score-levels-wait SLW1.5 (F-0144): замороженная копия стора SLW1.2 (3d1e9c5) — клиент старой сборки для замка
  // совместимости; в продакшен её никто не импортирует. Голос тот же, что у стора SLW1.2: отказ — запись failed.
  {
    site: 'composables/solo-levels-store.slw12-copy.ts:fetchSoloLevels',
    voice: 'запись failed (копия стора SLW1.2 — только для замка совместимости, SLW-D13)',
    guard: ['composables/solo-levels-stopped.test.ts', '409 render-stopped на первый запрос — запись failed, запрос один (не повторяется), не «старый сервер»'],
  },
  // analysis-memory AMS1.3 (F-0131): форма памяти анализов — отказ строкой на месте (memoryFailure), без тоста.
  {
    site: 'settings/GnauralSettingsTab.vue:fetchAnalysisMemory',
    voice: 'баннер формы памяти анализов (memoryFailure), settings.analysisMemoryLoadFailed',
    guard: ['settings/settings-tab-actions.test.ts', 'сервер отказал при загрузке: строка на месте словами интерфейса'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:putAnalysisMemory',
    voice: 'баннер формы памяти анализов (memoryFailure), settings.analysisMemorySaveFailed; переключатель — откат',
    guard: ['settings/settings-tab-actions.test.ts', 'память анализов: отказ записи — строкой на месте, без тоста'],
  },
  {
    site: 'settings/GnauralSettingsTab.vue:deleteAudioCache',
    voice: '$q.notify, audioCacheFailureMessage(delete)',
    guard: ['settings/settings-tab-actions.test.ts', 'аудио-кэш: отказ сводки — на месте, отказ удаления — сообщением'],
  },
]

const UI_ROOT = resolve(import.meta.dir)

/** Комментарии — вон: иначе опись читала бы прозу (объяснения цитируют вызовы). Приём QA-I66. */
const withoutComments = (aText: string): string =>
  aText.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/(^|[^:])\/\/[^\n]*/gu, '$1').replace(/<!--[\s\S]*?-->/gu, ' ')

function sourceFiles(aDir: string, aSink: string[] = []): string[] {
  for (const entry of readdirSync(aDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(aDir, entry.name)
    if (entry.isDirectory()) sourceFiles(path, aSink)
    else if ((path.endsWith('.ts') || path.endsWith('.vue')) && !path.endsWith('.test.ts')) aSink.push(path)
  }
  return aSink
}

describe('QF9: свидетель выключен только там, где вызывающий говорит сам (опись мест вызова)', () => {
  test('метод с выключенным свидетелем и его обёртки зовутся ровно в описанных местах', () => {
    // Метод API — только вызов НА ОБЪЕКТЕ API (`projectApi.имя(`, в том числе цепочкой через перевод
    // строки): у вкладки Настроек локальные функции и кнопки шаблона называются так же, как методы
    // (`@click="deleteProject(project)"`), и голое имя находило бы их, а не вызов API (замечание 5
    // критика QF11). Обёртки голоса зовутся и голыми, и через объект — для них прежнее правило: `.имя(`
    // или `имя(`, но не объявление (`function имя(`, `имя(…): Promise` в объекте).
    const apiCallRe = new RegExp(`\\b(?:projectApi|audioApi|uiProfilesApi)\\s*\\.\\s*(${CALLER_TELLS_METHODS.join('|')})\\s*\\(`, 'gu')
    const wrapperCallRe = new RegExp(`(?<![A-Za-z0-9_$])(?<!function\\s)(${Object.keys(VOICE_WRAPPERS).join('|')})\\s*\\(`, 'gu')
    const found = new Set<string>()
    for (const file of sourceFiles(UI_ROOT)) {
      const rel = file.slice(UI_ROOT.length + 1).replace(/\\/gu, '/')
      // Объект API объявляет методы, а не зовёт их.
      if (rel === 'project-api.ts' || rel === 'audio-api.ts' || rel === 'ui-profiles/ui-profiles-api.ts') continue
      const text = withoutComments(readFileSync(file, 'utf8'))
      for (const match of text.matchAll(apiCallRe)) found.add(`${rel}:${match[1]}`)
      for (const match of text.matchAll(wrapperCallRe)) {
        // Объявление метода в объекте (`async deleteUndoBranch(tip: string)` и т. п.) — не вызов.
        const lineStart = text.lastIndexOf('\n', match.index ?? 0) + 1
        const head = text.slice(lineStart, match.index ?? 0)
        if (/^\s*(export\s+)?(async\s+)?(function\s+)?$/u.test(head)) continue
        found.add(`${rel}:${match[1]}`)
      }
    }
    expect([...found].sort()).toEqual(CALLER_SITES.map((aSite) => aSite.site).sort())
  })

  test('у каждой строки описи есть замок с настоящим вызовом — файл и тест существуют', () => {
    const missing = CALLER_SITES.filter(({ guard: [file, title] }) => {
      try {
        return !readFileSync(join(UI_ROOT, file), 'utf8').includes(`test('${title}`)
      } catch {
        return true
      }
    }).map(({ site, guard }) => `${site} → ${guard.join(' :: ')}`)
    expect(missing).toEqual([])
  })

  test('опись не проходит сама по себе: у каждого метода без свидетеля есть хоть одно место вызова', () => {
    const described = new Set(CALLER_SITES.map(({ site }) => site.slice(site.lastIndexOf(':') + 1)))
    const voiced = (aName: string): boolean =>
      described.has(aName) || Object.entries(VOICE_WRAPPERS).some(([wrapper, method]) => method === aName && described.has(wrapper))
    expect(CALLER_TELLS_METHODS.filter((aName) => !voiced(aName))).toEqual([])
    expect(CALLER_TELLS_METHODS.length).toBeGreaterThan(5)
  })

  // Объявление `CALLER_TELLS` ставят и места вызова (use-project: открытие файла и удаление ветки), а
  // не только методы API. Каждое такое место — тоже в описи, со своим голосом и замком.
  test('`CALLER_TELLS` вне объекта API — ровно в описанных местах', () => {
    const SITES: Readonly<Record<string, { readonly count: number; readonly voice: string; readonly guard: readonly [string, string] }>> = {
      'composables/use-project.ts': {
        count: 2,
        voice: 'openProjectForFile → сообщение «проект файла не открыт» (installProjectOpenFailureNotice); '
          + 'deleteProjectUndoLogBranchFor → { error } → панель журнала',
        guard: ['composables/request-failure-notice.test.ts', '(б) открытие файла не удалось — ОДНО сообщение'],
      },
    }
    const found: Record<string, number> = {}
    for (const file of sourceFiles(UI_ROOT)) {
      const rel = file.slice(UI_ROOT.length + 1).replace(/\\/gu, '/')
      // Объекты API объявляют методы (QF11: аудио-кэш объявлен в audio-api.ts) — это не места вызова.
      if (rel === 'resilient-request.ts' || rel === 'project-api.ts' || rel === 'audio-api.ts' || rel === 'ui-profiles/ui-profiles-api.ts') continue
      const text = withoutComments(readFileSync(file, 'utf8')).split('\n').filter((aLine) => !/^\s*import\b/u.test(aLine)).join('\n')
      const count = text.match(/\bCALLER_TELLS\b/gu)?.length ?? 0
      if (count > 0) found[rel] = count
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(SITES).map(([rel, { count }]) => [rel, count])))
    for (const { guard: [file, title] } of Object.values(SITES)) {
      expect(`${file} :: ${readFileSync(join(UI_ROOT, file), 'utf8').includes(`test('${title}`)}`).toBe(`${file} :: true`)
    }
  })

  // Последнее звено голоса удаления ветки — SFC, в `bun test` не монтируется: проверяется его исходник.
  test('панель журнала говорит об отказе удаления ветки сама', () => {
    const panel = withoutComments(readFileSync(join(UI_ROOT, 'components', 'UndoJournalPanel.vue'), 'utf8'))
    const handler = panel.slice(panel.indexOf('async function deleteBranch('), panel.indexOf('async function deleteBranch(') + 800)
    expect({
      callsLanes: handler.includes('source.deleteUndoBranch(tip)'),
      saysFailed: /else\s*\{\s*Notify\.create\(\{\s*type:\s*'negative',\s*message:\s*t\('audio\.undoBranchDeleteFailed'\)/u.test(handler),
    }).toEqual({ callsLanes: true, saysFailed: true })
  })
})
