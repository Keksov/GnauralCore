// ЗАМОК QF11 (F-0077, F-0078) — ДЕЙСТВИЯ ВКЛАДКИ НАСТРОЕК: ОТКАЗ ОДНИМ СООБЩЕНИЕМ СЛОВАМИ ИНТЕРФЕЙСА,
// А ЖУРНАЛ ОТКРЫТОГО ФАЙЛА ЗАБЫВАЕТСЯ ТОЛЬКО ЗА ПОДТВЕРЖДЁННЫМ УДАЛЕНИЕМ.
//
// ЗАЧЕМ ОН. Замерено пробой QF11 на настоящем коде вкладки (до правки):
//   * сборка сирот, DELETE ответил 500 EBUSY: `forgot = ["C:\qf11\open.gnaural"]`, сообщений нет —
//     проект на диске цел, а история открытого файла из памяти и панели уже стёрта (F-0078);
//   * удаление проекта, 500 EBUSY: сообщение — дословно «EBUSY: resource busy or locked, rmdir …»;
//   * список проектов при упавшем сервере: «Failed to fetch» тостом ПЛЮС тост свидетеля (два);
//   * удаление кэша при упавшем сервере: о самом удалении — ни слова (F-0078);
//   * привязка к несуществующему файлу: «Source file not found» (F-0077).
//
// КАК УСТРОЕН. Настоящее всё, кроме окружения (память «Call the real function in probes»):
//   * вкладка — сам GnauralSettingsTab.vue, собранный compiler-sfc из файла на диске; зовётся его
//     настоящий `setup()`, и действия идут теми же функциями, что висят на кнопках, — с подтверждением
//     диалога, как его жмёт владелец;
//   * projectApi, audioApi, resilientFetch, свидетель отказа и разбор отказов — настоящие;
//   * перевод — настоящий vue-i18n над настоящими ru.json/en.json;
//   * подменены: `fetch` (сервер), `$q` (диалог и тост записываются), слой дорожек (шпион
//     `forgetJournalAfterProjectDelete`), стор аудио (какой файл открыт), настройки журнала (ref).
//   Неизвестный импорт вкладки — отказ, а не пропуск: новый модуль обязан быть назван здесь.
//
// ЧУЖОЙ ТРАФИК. `bun test` делит модули между файлами: таймеры соседей могут выстрелить в наш
// `fetch`. Наш вызов узнаётся по контексту AsyncLocalStorage, чужой уходит в прежний `fetch`, а
// свидетель засчитывает только отказы из нашего контекста.
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createSSRApp, defineComponent, h, type Component } from 'vue'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { projectApi as sharedProjectApi } from '../project-api'
import { onRequestFailure, type RequestFailure } from '../resilient-request'

const SETTINGS_DIR = import.meta.dir
const SFC_PATH = resolve(SETTINGS_DIR, 'GnauralSettingsTab.vue')

type Locale = 'ru' | 'en'
type Translate = (aKey: string, aParams?: Record<string, unknown>) => string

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

const T: Record<Locale, Translate> = { ru: makeTranslate('ru'), en: makeTranslate('en') }

// ---- сборка настоящей вкладки ------------------------------------------------------------------

interface Dialog {
  readonly options: Record<string, unknown>
  ok: ((aValue?: unknown) => unknown) | null
}

interface Harness {
  mounted: (() => unknown)[]
  notes: { type: string; message: string }[]
  dialogs: Dialog[]
  forgot: (string | null)[]
  openPath: string | null
  /** ET2.3: пути ещё открытых вкладок (кроме openPath) и вкладок с выгруженным слоем дорожек. */
  extraTabs: string[]
  unloaded: string[]
  t: Translate
}

const workDir = mkdtempSync(join(tmpdir(), 'qf11-tab-'))

afterAll(() => {
  // Только свой каталог из mkdtemp — проверено по имени и родителю перед удалением.
  if (basename(workDir).startsWith('qf11-tab-') && dirname(workDir) === tmpdir()) {
    rmSync(workDir, { recursive: true, force: true })
  }
})

const literal = (aPath: string): string => JSON.stringify(aPath)

let harness: Harness
let tabSetup: () => Record<string, any>
let compiledProjectApiPath = ''

async function loadTab(): Promise<void> {
  const vuePath = Bun.resolveSync('vue', SETTINGS_DIR)
  const statePath = join(workDir, 'state.mjs')
  writeFileSync(statePath, 'export const S = { mounted: [], notes: [], dialogs: [], forgot: [], openPath: null, extraTabs: [], unloaded: [], t: null }\n')
  const stub = (aName: string, aText: string): string => {
    const path = join(workDir, aName)
    writeFileSync(path, aText)
    return path
  }
  const S = `import { S } from ${literal(statePath)}\n`
  compiledProjectApiPath = Bun.resolveSync('../project-api', SETTINGS_DIR)
  const redirect: Readonly<Record<string, string>> = {
    // onMounted перехватывается: загрузки при монтировании зовёт тест, когда ему нужно.
    vue: stub('vue.mjs', `export * from ${literal(vuePath)}\n${S}export function onMounted(aHook) { S.mounted.push(aHook) }\n`),
    quasar: stub(
      'quasar.mjs',
      `${S}export const useQuasar = () => ({\n`
        + '  notify: (aOptions) => { S.notes.push({ type: aOptions.type, message: aOptions.message }) },\n'
        + '  dialog: (aOptions) => {\n'
        + '    const dialog = { options: aOptions, ok: null }\n'
        + '    const chain = { onOk: (aHook) => { dialog.ok = aHook; return chain }, onCancel: () => chain }\n'
        + '    S.dialogs.push(dialog)\n'
        + '    return chain\n'
        + '  },\n'
        + '})\n',
    ),
    'vue-i18n': stub('vue-i18n.mjs', `${S}export const useI18n = () => ({ t: (aKey, aParams) => S.t(aKey, aParams) })\n`),
    '../audio-api': Bun.resolveSync('../audio-api', SETTINGS_DIR),
    '../project-api': compiledProjectApiPath,
    './project-settings-failure': Bun.resolveSync('./project-settings-failure', SETTINGS_DIR),
    // AMS1.3: форма памяти анализов — настоящая (её запросы идут через настоящий audioApi в подменённый fetch).
    './analysis-memory-form': Bun.resolveSync('./analysis-memory-form', SETTINGS_DIR),
    '../composables/use-undo-journal-settings': stub(
      'undo-settings.mjs',
      `import { ref } from ${literal(vuePath)}\n`
        + 'const settings = ref({ maxSteps: 0, maxAgeDays: 0, maxSizeKb: 0, clearOnClose: false })\n'
        + 'export const useUndoJournalSettings = () => ({ settings })\n',
    ),
    // ET4.2: режим фона — одиночка с подгрузкой из localStorage; вкладке здесь нужен только ref.
    '../composables/background-tab-mode': stub(
      'background-tab-mode.mjs',
      `import { ref } from ${literal(vuePath)}\n`
        + "const mode = ref('model-and-frame')\n"
        + 'export const useBackgroundTabMode = () => mode\n',
    ),
    // LNP1.1: флаги «Внешний вид → Дорожки» — одиночки с подгрузкой из localStorage; вкладке нужны только ref.
    '../composables/lane-view-settings': stub(
      'lane-view-settings.mjs',
      `import { ref } from ${literal(vuePath)}\n`
        + 'const dropdown = ref(false)\n'
        + 'const nameClick = ref(true)\n'
        + 'export const useHiddenLanesToolbarDropdown = () => dropdown\n'
        + 'export const useLaneNameClickOpensPanel = () => nameClick\n',
    ),
    '../composables/use-gtrack-lanes': stub(
      'lanes.mjs',
      // ET2.3: слой ЭТОЙ вкладки по пути (null — вкладки нет или её слой выгружен), не фасад активной.
      `${S}const key = (a) => a.replace(/\\//g, '\\\\').toLowerCase()\n`
        + 'const tabs = () => [...(S.openPath === null ? [] : [S.openPath]), ...S.extraTabs]\n'
        + 'export const gtrackLanesForTab = (aPath) => {\n'
        + '  const tab = tabs().find((a) => key(a) === key(aPath))\n'
        + '  if (tab === undefined || S.unloaded.some((a) => key(a) === key(tab))) return null\n'
        + '  return { forgetJournalAfterProjectDelete: () => { S.forgot.push(tab) } }\n'
        + '}\n',
    ),
    '../stores/audio': stub(
      'audio-store.mjs',
      `${S}export const useAudioStore = () => ({\n`
        + '  get displayFilePath() { return S.openPath },\n'
        + "  get editorTabs() { return [...(S.openPath === null ? [] : [S.openPath]), ...S.extraTabs].map((a) => ({ path: a, fileKind: 'gnaural' })) },\n"
        + '})\n',
    ),
    // UIP3.2: раздел «Профили» — свой компонент со своим замком (ui-profiles/ui-profiles-form.test.ts).
    './UiProfilesSection.vue': stub('ui-profiles-section.mjs', 'export default { render: () => null }\n'),
    '../composables/project-name-rules': Bun.resolveSync('../composables/project-name-rules', SETTINGS_DIR),
    '../composables/server-platform': Bun.resolveSync('../composables/server-platform', SETTINGS_DIR),
  }

  const { descriptor, errors } = parse(readFileSync(SFC_PATH, 'utf8'), { filename: SFC_PATH })
  if (errors.length > 0) throw new Error(`разбор SFC: ${errors.map(String).join('; ')}`)
  // Без inlineTemplate: setup() возвращает свои привязки — это и есть ручки, на которых висят кнопки.
  const compiled = compileScript(descriptor, { id: 'qf11', inlineTemplate: false })
  // Шаблон — отдельной render-функцией над теми же привязками (замечание 4 критика QF11): его правки
  // отрисовываются в строку (SSR) настоящим шаблоном, а не угадываются по исходнику.
  if (descriptor.template === null) throw new Error('у вкладки нет шаблона')
  const template = compileTemplate({
    source: descriptor.template.content,
    filename: SFC_PATH,
    id: 'qf11',
    compilerOptions: { bindingMetadata: compiled.bindings },
  })
  if (template.errors.length > 0) throw new Error(`шаблон вкладки: ${template.errors.map(String).join('; ')}`)
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled.content)
  if (!script.includes('export default ')) throw new Error('компилятор сменил форму модуля: нет export default')
  const js = `${script.replace('export default ', 'const __qf11Tab = ')}\n${template.code}\n__qf11Tab.render = render\nexport default __qf11Tab\n`
  const unknown: string[] = []
  const rewritten = js.replace(/(\bfrom\s*)(['"])([^'"]+)\2/gu, (aMatch, aFrom: string, _q: string, aSpec: string) => {
    const target = redirect[aSpec]
    if (target === undefined) {
      unknown.push(aSpec)
      return aMatch
    }
    return `${aFrom}${literal(target)}`
  })
  if (unknown.length > 0) throw new Error(`вкладка импортирует незнакомое: ${unknown.join(', ')}`)
  const modulePath = join(workDir, 'GnauralSettingsTab.mjs')
  writeFileSync(modulePath, rewritten)

  harness = ((await import(statePath)) as { S: Harness }).S
  const component = ((await import(modulePath)) as { default: TabComponent }).default
  tabComponent = component
  tabSetup = () => component.setup({}, { expose: () => undefined })
}

type TabComponent = { setup: (aProps: object, aCtx: object) => Record<string, any>; render: unknown }
let tabComponent: TabComponent

/** Теги Quasar шаблона — пустышки, выводящие своё имя и содержимое слота по умолчанию. */
const QUASAR_TAGS = [
  'q-input', 'q-btn', 'q-space', 'q-list', 'q-item', 'q-item-section', 'q-item-label', 'q-badge',
  'q-separator', 'q-checkbox', 'q-expansion-item', 'q-banner', 'q-radio', 'q-toggle',
] as const

/**
 * Настоящий шаблон вкладки, отрисованный в строку при состоянии, которое задаёт `aPrepare` (он
 * получает привязки setup() до отрисовки). Незнакомый компонент или предупреждение Vue — отказ.
 */
async function renderTab(aLocale: Locale, aPrepare: (aBindings: Record<string, any>) => void, aSection: 'projects' | 'cache' = 'projects'): Promise<string> {
  harness.t = T[aLocale]
  harness.openPath = OPEN
  const wrapper = {
    ...tabComponent,
    setup: (aProps: object, aCtx: object): Record<string, any> => {
      const bindings = tabComponent.setup(aProps, aCtx)
      aPrepare(bindings)
      return bindings
    },
  }
  // Раздел «Проекты» (владелец 2026-10-22: вкладка показывает один раздел диалога): шаблонный замок
  // ниже — про список проектов.
  const app = createSSRApp(wrapper as unknown as Component, { section: aSection })
  ;(app.config.globalProperties as Record<string, unknown>).$t = (aKey: string, aParams?: Record<string, unknown>): string => T[aLocale](aKey, aParams)
  for (const tag of QUASAR_TAGS) {
    app.component(tag, defineComponent({
      inheritAttrs: false,
      setup: (_aProps, { slots }) => () => h('div', { 'data-q': tag }, slots.default?.()),
    }))
  }
  const warnings: string[] = []
  app.config.warnHandler = (aMessage) => void warnings.push(aMessage)
  const html = await renderToString(app)
  if (warnings.length > 0) throw new Error(`Vue предупредил при отрисовке: ${warnings.join(' | ')}`)
  return html
}

/** Тексты элементов шаблона: пустышки баннеров и подписи (div.text-caption) — без разметки. */
const bannersOf = (aHtml: string): string[] =>
  [...aHtml.matchAll(/<div data-q="q-banner">([\s\S]*?)<\/div>/gu)].map((aMatch) => aMatch[1]!.replace(/<!--[\s\S]*?-->/gu, '').trim())

// ---- сервер-заглушка и свидетель ---------------------------------------------------------------

const ours = new AsyncLocalStorage<true>()
type Route = (aUrl: URL, aMethod: string) => Response
let route: Route = () => json({})
const requests: string[] = []
const heard: RequestFailure[] = []
const originalFetch = globalThis.fetch
let offFailure: (() => void) | null = null

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const noContent = (): Response => new Response(null, { status: 204 })
/** Сервер не слушает: соединение отвергнуто (обёртка отповторит своё и сдастся). */
const refused = (): never => {
  throw new TypeError('Failed to fetch')
}

beforeAll(async () => {
  await loadTab()
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    if (ours.getStore() !== true) return await originalFetch(aInput as RequestInfo, aInit)
    const url = new URL(String(aInput), 'http://qf11.invalid')
    const method = aInit?.method ?? 'GET'
    requests.push(`${method} ${url.pathname}`)
    return route(url, method)
  }) as unknown as typeof fetch
  offFailure = onRequestFailure((aFailure) => {
    if (ours.getStore() === true) heard.push(aFailure)
  })
})

afterAll(() => {
  offFailure?.()
  globalThis.fetch = originalFetch
})

const OPEN = 'C:\\qf11\\open.gnaural'
const project = (aId: string, aPath: string): Record<string, unknown> => ({
  id: aId,
  dir: `C:\\qf11-data\\projects\\${aId}`,
  source: { path: aPath, sizeBytes: 1, modifiedAtMs: 1 },
  sourceStatus: 'missing',
  createdAt: '2026-10-06T00:00:00.000Z',
  updatedAt: '2026-10-06T00:00:00.000Z',
  projectBytes: 1,
})
const OPEN_PROJECT = project('open-qf11aaaaaaaaaaaa', OPEN)
const OTHER_PROJECT = project('other-qf11bbbbbbbbbbb', 'C:\\qf11\\other.gnaural')

const EBUSY = "EBUSY: resource busy or locked, rmdir 'C:\\qf11-data\\projects\\open-qf11aaaaaaaaaaaa'"

/** Свежая вкладка в нашем контексте: всё, что она запустит (и её таймеры повторов), — наше. */
function freshTab(aLocale: Locale): Record<string, any> {
  harness.mounted.length = 0
  harness.notes.length = 0
  harness.dialogs.length = 0
  harness.forgot.length = 0
  harness.openPath = OPEN
  harness.extraTabs.length = 0
  harness.unloaded.length = 0
  harness.t = T[aLocale]
  requests.length = 0
  heard.length = 0
  return ours.run(true, () => tabSetup())
}

/** Нажатие «ОК» в последнем диалоге — в нашем контексте, как и сам жест. */
const confirmDialog = (aValue?: unknown): unknown => ours.run(true, () => harness.dialogs.at(-1)?.ok?.(aValue))

/** Действие вкладки в нашем контексте. */
const act = <R>(aCall: () => R): R => ours.run(true, aCall)

async function until(aCondition: () => boolean, aWhat: string, aTimeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + aTimeoutMs
  while (!aCondition()) {
    if (Date.now() > deadline) throw new Error(`не дождался: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 10))
  }
}

/** Даём фоновым цепочкам вкладки досказать своё (ничего лишнего не должно появиться). */
const settle = async (): Promise<void> => await new Promise((aResolve) => setTimeout(aResolve, 60))

const messages = (): string[] => harness.notes.map((aNote) => `${aNote.type}: ${aNote.message}`)
const witness = (): string[] => heard.map((aFailure) => `${aFailure.carries}|${aFailure.label}`)

/** Латиница в русской строке — только имя файла в «…» и код ошибки fs. */
const latinOutsideNames = (aText: string): boolean =>
  /[A-Za-z]/u.test(aText.replace(/«[^»]*»/gu, '').replace(/\bE[A-Z]{2,}\b/gu, ''))

describe('QF11: замок не проходит сам по себе', () => {
  test('вкладка собрана на ТОМ ЖЕ projectApi, что слышит свидетель этого файла', async () => {
    const compiledApi = ((await import(compiledProjectApiPath)) as { projectApi: unknown }).projectApi
    expect(compiledApi === sharedProjectApi).toBe(true)
    // Свидетель слышит запрос, объявленный «запросом», — значит, молчание ниже не от глухоты.
    freshTab('ru')
    route = refused
    await act(() => sharedProjectApi.fetchSection('qf11', 'gtrackLanes').catch(() => undefined))
    expect(witness()).toEqual(['request|/api/projects/section'])
  })
})

describe('QF11 (F-0077): отказ действия вкладки — одно сообщение словами интерфейса', () => {
  test('список проектов: отказ — строкой на месте списка, словами интерфейса', async () => {
    const tab = freshTab('ru')
    route = refused
    await act(() => tab.loadProjects())
    expect({ list: tab.projectsListError.value, notes: messages(), witness: witness() }).toEqual({
      list: 'Список проектов не загружен: сервер не ответил — проверьте, что программа запущена, и повторите',
      notes: [],
      witness: [],
    })

    route = () => json({ error: "EACCES: permission denied, scandir 'C:\\qf11-data\\projects'" }, 500)
    await act(() => tab.loadProjects())
    expect(tab.projectsListError.value).toBe(
      'Список проектов не загружен: нет доступа на запись — такого диска нет, папка защищена от записи или занята другой программой',
    )

    // Ответ пришёл — строка отказа уходит, список на месте.
    route = (aUrl, aMethod) => (aUrl.pathname === '/api/projects' && aMethod === 'GET' ? json({ projects: [OTHER_PROJECT] }) : json({}))
    await act(() => tab.loadProjects())
    expect({ list: tab.projectsListError.value, count: tab.projects.value.length }).toEqual({ list: null, count: 1 })

    const enTab = freshTab('en')
    route = refused
    await act(() => enTab.loadProjects())
    expect(enTab.projectsListError.value).toBe(
      'The projects list was not loaded: the server did not answer — make sure the application is running and try again',
    )
  })

  test('привязка к файлу: отказ — одно сообщение словами интерфейса, по причине', async () => {
    const cases: readonly (readonly [string, Route, string])[] = [
      ['нет файла (404)', () => json({ error: 'Source file not found' }, 404), 'по этому пути нет файла — укажите путь к существующему файлу'],
      ['не файл (400)', () => json({ error: 'Source path is not a file' }, 400), 'по этому пути не файл — укажите путь к файлу, а не к папке'],
      ['путь пуст (400)', () => json({ error: 'path is required' }, 400), 'путь не указан'],
      ['проекта нет (404)', () => json({ error: 'Project not found' }, 404), 'проекта уже нет — список обновлён'],
      ['сервер не слушает', refused, 'сервер не ответил — проверьте, что программа запущена, и повторите'],
    ]
    const wrong: string[] = []
    for (const [name, failing, reason] of cases) {
      const tab = freshTab('ru')
      route = (aUrl) => (aUrl.pathname === '/api/projects/relink' ? failing(aUrl, 'POST') : json({ projects: [] }))
      act(() => tab.relinkProject(OTHER_PROJECT))
      confirmDialog('C:\\qf11\\moved.gnaural')
      await until(() => harness.notes.length > 0, `сообщение отказа привязки (${name})`)
      await settle()
      const expected = [`negative: Проект «other.gnaural» не привязан к файлу: ${reason}`]
      // «Список обновлён» обязан быть правдой: при «проекта нет» список перечитан, при прочих — нет.
      const reloaded = requests.includes('GET /api/projects')
      if (JSON.stringify(messages()) !== JSON.stringify(expected) || witness().length > 0 || reloaded !== name.startsWith('проекта нет')) {
        wrong.push(`${name}: ${JSON.stringify({ notes: messages(), witness: witness(), reloaded })}`)
      }
    }
    expect(wrong).toEqual([])
  })

  test('экспорт, «Открыть папку», импорт: отказ — одно сообщение словами интерфейса', async () => {
    // Экспорт: проекта уже нет — и список правда перечитан.
    let tab = freshTab('ru')
    route = (aUrl) => (aUrl.pathname === '/api/projects' ? json({ projects: [] }) : json({ error: 'Project not found' }, 404))
    await act(() => tab.exportProject(OTHER_PROJECT))
    expect({ notes: messages(), witness: witness(), requests: [...requests] }).toEqual({
      notes: ['negative: Проект «other.gnaural» не экспортирован: проекта уже нет — список обновлён'],
      witness: [],
      requests: ['GET /api/projects/export', 'GET /api/projects'],
    })

    // Экспорт: ответ получен, а файл не собрался (здесь — нет DOM) — своим сообщением, не «сервер».
    tab = freshTab('ru')
    route = () => json({ schemaVersion: 1, kind: 'x', project: {}, undoLog: null })
    await act(() => tab.exportProject(OTHER_PROJECT))
    expect({ notes: messages(), witness: witness() }).toEqual({
      notes: ['negative: Проект «other.gnaural» получен с сервера, но файл экспорта не собран — повторите экспорт'],
      witness: [],
    })

    // «Открыть папку»: сервер не слушает. QF12 (F-0080): reveal неидемпотентен (каждый приход — окно
    // Проводника) и не повторяется, а значит и не знает, не открылось ли окно, — так и говорит, без «не
    // открыта» (замечание 1 критика QF12); запрос один.
    tab = freshTab('ru')
    route = refused
    act(() => tab.revealProject(OTHER_PROJECT))
    await until(() => harness.notes.length > 0, 'сообщение отказа «Открыть папку»')
    await settle()
    expect({ notes: messages(), witness: witness(), requests: [...requests] }).toEqual({
      notes: ['negative: Сервер не ответил на открытие папки проекта «other.gnaural» — окно Проводника могло всё же открыться'],
      witness: [],
      requests: ['POST /api/projects/reveal'],
    })

    const pick = (aText: string): Event =>
      ({ target: { files: [{ text: async () => aText }], value: 'x.scpexport.json' } }) as unknown as Event

    // Импорт: JSON, но не экспорт проекта — та же подпись, что у разбора на клиенте.
    tab = freshTab('ru')
    route = () => json({ error: 'Not a SoundCoreProject export bundle' }, 400)
    await act(() => tab.onImportFilePicked(pick('{"a":1}')))
    expect(messages()).toEqual(['negative: Файл не похож на экспорт проекта (.scpexport.json).'])

    // Импорт поверх существующего: 409 — это вопрос «заменить?», а не отказ; замена падает на диске.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'POST'
      ? (requests.length === 1
          ? json({ error: 'A project for this source file already exists' }, 409)
          : json({ error: "ENOSPC: no space left on device, write 'C:\\qf11-data\\projects\\x\\project.json'" }, 500))
      : json({ projects: [] }))
    await act(() => tab.onImportFilePicked(pick('{"a":1}')))
    expect({ dialogs: harness.dialogs.length, notes: messages() }).toEqual({ dialogs: 1, notes: [] })
    confirmDialog()
    await until(() => harness.notes.length > 0, 'сообщение отказа импорта с заменой')
    await settle()
    expect({ notes: messages(), witness: witness() }).toEqual({
      notes: ['negative: Проект не импортирован: на диске не хватает места'],
      witness: [],
    })
  })

  test('шаблон: отказ списка — баннером на месте списка, «Проектов пока нет» при этом не пишется', async () => {
    const EMPTY_RU = 'Проектов пока нет — они появятся при открытии файлов.'
    const failed = 'Список проектов не загружен: сервер не ответил — проверьте, что программа запущена, и повторите'
    // Отказ при пустом списке: баннер с причиной, без ложного «проектов нет».
    let html = await renderTab('ru', (aBindings) => {
      aBindings.projectsListError.value = failed
    })
    expect({ banners: bannersOf(html), empty: html.includes(EMPTY_RU) }).toEqual({ banners: [failed], empty: false })
    // Список прочитан и пуст: баннера нет, «проектов нет» — есть.
    html = await renderTab('ru', () => undefined)
    expect({ banners: bannersOf(html), empty: html.includes(EMPTY_RU) }).toEqual({ banners: [], empty: true })
    // Перечитывание отказало после удачного: баннер над прежними строками (они остаются видны).
    html = await renderTab('en', (aBindings) => {
      aBindings.projects.value = [OTHER_PROJECT]
      aBindings.projectsListError.value = 'list failed'
    })
    expect({ banners: bannersOf(html), row: html.includes('other.gnaural'), empty: html.includes('No projects yet') })
      .toEqual({ banners: ['list failed'], row: true, empty: false })
  })

  test('английский интерфейс — английская фраза, без текста сервера', async () => {
    const tab = freshTab('en')
    route = () => json({ error: EBUSY }, 500)
    act(() => tab.deleteProject(OTHER_PROJECT))
    confirmDialog()
    await until(() => harness.notes.length > 0, 'сообщение отказа удаления (en)')
    await settle()
    expect(messages()).toEqual([
      'negative: The project "other.gnaural" was not deleted: the file or folder is in use by another program — stop playback and try again',
    ])
  })
})

describe('QF11 (F-0078): удаление не глотает отказ, журнал забывается только за подтверждённым удалением', () => {
  test('удаление проекта: отказ — сообщение, журнал открытого файла НЕ забыт; успех — забыт', async () => {
    let tab = freshTab('ru')
    route = (aUrl, aMethod) => (aMethod === 'DELETE' ? json({ error: EBUSY }, 500) : json({ projects: [OPEN_PROJECT] }))
    act(() => tab.deleteProject(OPEN_PROJECT))
    confirmDialog()
    await until(() => harness.notes.length > 0, 'сообщение отказа удаления')
    await settle()
    expect({ forgot: harness.forgot, notes: messages(), witness: witness() }).toEqual({
      forgot: [],
      notes: ['negative: Проект «open.gnaural» не удалён: файл или папка заняты другой программой — остановите воспроизведение и повторите'],
      witness: [],
    })
    // Ответ сервера был — список перечитан (папка могла уйти наполовину).
    expect(requests).toEqual(['DELETE /api/projects', 'GET /api/projects'])

    // Сервер не слушает: сообщение одно, журнал цел, перечитывания нет (оно дало бы второе сообщение).
    tab = freshTab('ru')
    route = refused
    act(() => tab.deleteProject(OPEN_PROJECT))
    confirmDialog()
    await until(() => harness.notes.length > 0, 'сообщение отказа удаления (сеть)')
    await settle()
    expect({ forgot: harness.forgot, notes: messages().length, witness: witness(), list: tab.projectsListError.value }).toEqual({
      forgot: [],
      notes: 1,
      witness: [],
      list: null,
    })
    expect(requests.every((aRequest) => aRequest === 'DELETE /api/projects')).toBe(true)

    // Удаление прошло — вот теперь журнал открытого файла забыт.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? noContent() : json({ projects: [] }))
    act(() => tab.deleteProject(OPEN_PROJECT))
    confirmDialog()
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после удаления')
    await settle()
    expect({ forgot: harness.forgot, notes: messages() }).toEqual({ forgot: [OPEN], notes: [] })

    // 404 «Project not found» на удалении — проекта на сервере нет, цель достигнута (замечание 2
    // критика QF11): журнал забыт, сообщения «не удалён» нет.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? json({ error: 'Project not found' }, 404) : json({ projects: [] }))
    act(() => tab.deleteProject(OPEN_PROJECT))
    confirmDialog()
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после удаления (404)')
    await settle()
    expect({ forgot: harness.forgot, notes: messages(), witness: witness() }).toEqual({ forgot: [OPEN], notes: [], witness: [] })
  })

  test('ET2.3: «открыт» — в ЛЮБОЙ вкладке; забывается журнал слоя ЭТОЙ вкладки, у выгруженной — ничего', async () => {
    const front = 'C:\\qf11\\front.gnaural'
    const deleteOpenAndConfirm = async (aUnloaded: boolean): Promise<void> => {
      const tab = freshTab('ru')
      // Активна другая вкладка; удаляемый проект открыт в соседней, не показанной.
      harness.openPath = front
      harness.extraTabs.push(OPEN)
      if (aUnloaded) harness.unloaded.push(OPEN)
      route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? noContent() : json({ projects: [] }))
      act(() => tab.deleteProject(OPEN_PROJECT))
      // Вопрос — как про ОТКРЫТЫЙ файл («уносит и текущую историю»), а не про безымянный проект на диске.
      expect(harness.dialogs.at(-1)?.options.message).toBe(T.ru('settings.projectsDeleteOpenConfirm', { name: 'open.gnaural' }))
      confirmDialog()
      await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после удаления')
      await settle()
    }

    await deleteOpenAndConfirm(false)
    expect({ forgot: harness.forgot, notes: messages() }).toEqual({ forgot: [OPEN], notes: [] })

    // Слой этой вкладки выгружен: в памяти забывать нечего, падения нет.
    await deleteOpenAndConfirm(true)
    expect({ forgot: harness.forgot.length, notes: messages() }).toEqual({ forgot: 0, notes: [] })

    // Проект файла, которого нет ни в одной вкладке, — не «открыт»: вопрос обычный, журнал не трогается.
    const tab = freshTab('ru')
    harness.openPath = front
    route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? noContent() : json({ projects: [] }))
    act(() => tab.deleteProject(OTHER_PROJECT))
    expect(harness.dialogs.at(-1)?.options.message).toBe(T.ru('settings.projectsDeleteConfirm', { name: 'other.gnaural' }))
    confirmDialog()
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после удаления чужого')
    await settle()
    expect({ forgot: harness.forgot.length, notes: messages() }).toEqual({ forgot: 0, notes: [] })
  })

  test('сборка сирот: журнал открытого файла забыт ТОЛЬКО за его подтверждённым удалением', async () => {
    const list = (): Response => json({ projects: [OPEN_PROJECT, OTHER_PROJECT] })
    const deleteOf = (aUrl: URL): string => aUrl.searchParams.get('id') ?? ''

    // Открытый — отказ (EBUSY), второй — удалён: журнал НЕ забыт, сообщение одно на пачку.
    let tab = freshTab('ru')
    route = (aUrl, aMethod) => (aMethod === 'DELETE'
      ? (deleteOf(aUrl) === OPEN_PROJECT.id ? json({ error: EBUSY }, 500) : noContent())
      : list())
    await act(() => tab.loadProjects())
    requests.length = 0
    act(() => tab.gcOrphans())
    confirmDialog()
    // Ждём перечитывания списка (его делает и старый код), а не сообщения: иначе на старом коде
    // замок упал бы по сроку, не показав, что журнал забыт.
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после сборки сирот')
    await settle()
    expect({ forgot: harness.forgot, notes: messages(), witness: witness() }).toEqual({
      forgot: [],
      notes: [
        'negative: Удалены не все осиротевшие проекты (1 из 2): файл или папка заняты другой программой — остановите воспроизведение и повторите',
      ],
      witness: [],
    })

    // Открытый удалён, второй — отказ: журнал открытого файла забыт (его удаление подтверждено).
    tab = freshTab('ru')
    route = (aUrl, aMethod) => (aMethod === 'DELETE'
      ? (deleteOf(aUrl) === OPEN_PROJECT.id ? noContent() : json({ error: EBUSY }, 500))
      : list())
    await act(() => tab.loadProjects())
    requests.length = 0
    act(() => tab.gcOrphans())
    confirmDialog()
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после сборки сирот (2)')
    await settle()
    expect({ forgot: harness.forgot, notes: messages() }).toEqual({
      forgot: [OPEN],
      notes: ['negative: Удалены не все осиротевшие проекты (1 из 2): файл или папка заняты другой программой — остановите воспроизведение и повторите'],
    })

    // 404 «Project not found» у сироты — её уже нет: засчитана как удалённая, журнал забыт, сообщения
    // нет (замечание 2 критика QF11; старый код тоже забывал журнал здесь — новый не должен отставать).
    tab = freshTab('ru')
    route = (aUrl, aMethod) => (aMethod === 'DELETE'
      ? (deleteOf(aUrl) === OPEN_PROJECT.id ? json({ error: 'Project not found' }, 404) : noContent())
      : list())
    await act(() => tab.loadProjects())
    requests.length = 0
    act(() => tab.gcOrphans())
    confirmDialog()
    await until(() => requests.includes('GET /api/projects'), 'перечитывание списка после сборки сирот (404)')
    await settle()
    expect({ forgot: harness.forgot, notes: messages(), witness: witness() }).toEqual({ forgot: [OPEN], notes: [], witness: [] })

    // Сервер не слушает: дальше первого не идём, одно сообщение, журнал цел, список не перечитан.
    tab = freshTab('ru')
    route = list
    await act(() => tab.loadProjects())
    route = refused
    requests.length = 0
    act(() => tab.gcOrphans())
    confirmDialog()
    await until(() => harness.notes.length > 0 || requests.includes('GET /api/projects'), 'сообщение сборки сирот (сеть)')
    await settle()
    expect({
      forgot: harness.forgot,
      notes: messages(),
      witness: witness(),
      deletedIds: [...new Set(requests)],
      list: tab.projectsListError.value,
    }).toEqual({
      forgot: [],
      notes: ['negative: Осиротевшие проекты не удалены: сервер не ответил — проверьте, что программа запущена, и повторите'],
      witness: [],
      deletedIds: ['DELETE /api/projects'],
      list: null,
    })
    // Все попытки — по ПЕРВОМУ сироте: второй не запрашивался.
    expect(requests.length).toBeLessThanOrEqual(3)
  })

  test('сборка сирот: сервер замолчал ПОСЛЕ первого удаления — одно сообщение, без перечитывания в тишину', async () => {
    // Замечание 3 критика QF11: первая сирота удалилась, дальше сервер не отвечает. Журнал забыт только за
    // первой; сообщение одно; списка в ту же тишину не перечитываем (иначе второе сообщение о той же
    // беде), а подтверждённо удалённую строку убираем из списка на месте.
    const THIRD_PROJECT = project('third-qf11ccccccccccc', 'C:\\qf11\\third.gnaural')
    const tab = freshTab('ru')
    route = () => json({ projects: [OPEN_PROJECT, OTHER_PROJECT, THIRD_PROJECT] })
    await act(() => tab.loadProjects())
    let deletes = 0
    route = (_aUrl, aMethod) => {
      if (aMethod !== 'DELETE') return refused()
      deletes += 1
      return deletes === 1 ? noContent() : refused()
    }
    requests.length = 0
    act(() => tab.gcOrphans())
    confirmDialog()
    await until(() => harness.notes.length > 0 || requests.includes('GET /api/projects'), 'сообщение сборки сирот (обрыв посреди пачки)')
    await settle()
    expect({
      forgot: harness.forgot,
      notes: messages(),
      witness: witness(),
      reloaded: requests.includes('GET /api/projects'),
      listError: tab.projectsListError.value,
      rows: tab.projects.value.map((aProject: { id: string }) => aProject.id),
    }).toEqual({
      forgot: [OPEN],
      notes: ['negative: Удалены не все осиротевшие проекты (1 из 3): сервер не ответил — проверьте, что программа запущена, и повторите'],
      witness: [],
      reloaded: false,
      listError: null,
      rows: [OTHER_PROJECT.id, THIRD_PROJECT.id],
    })
  })

  test('аудио-кэш: отказ сводки — на месте, отказ удаления — сообщением', async () => {
    const summary = { totalBytes: 10, sources: [], orphanBytes: 0, orphans: [] }

    // Сводка: 500 — строка на месте сводки, без тоста и без свидетеля.
    let tab = freshTab('ru')
    route = () => json({ error: 'Request failed' }, 500)
    await act(() => tab.loadCache())
    expect({ banner: tab.cacheError.value, notes: messages(), witness: witness() }).toEqual({
      banner: 'Не удалось прочитать аудио-кэш: непредвиденный сбой на сервере',
      notes: [],
      witness: [],
    })
    route = refused
    await act(() => tab.loadCache())
    expect(tab.cacheError.value).toBe('Не удалось прочитать аудио-кэш: сервер не ответил — проверьте, что программа запущена, и повторите')

    // Удаление файла кэша: сервер не слушает — ОДНО сообщение, сводка не перечитана.
    tab = freshTab('ru')
    route = refused
    await act(() => tab.deleteEntry('C:\\qf11-data\\cache\\x.wav'))
    await settle()
    expect({ notes: messages(), witness: witness(), banner: tab.cacheError.value, reloaded: requests.includes('GET /api/audio/cache') }).toEqual({
      notes: ['negative: Кэш не удалён: сервер не ответил — проверьте, что программа запущена, и повторите'],
      witness: [],
      banner: null,
      reloaded: false,
    })

    // Удаление файла вне каталогов кэша — единственный HTTP-отказ маршрута (400): сообщение, сводка перечитана.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? json({ error: 'cacheFile is not inside the cache directory' }, 400) : json(summary))
    await act(() => tab.deleteEntry('C:\\elsewhere\\x.wav'))
    await settle()
    expect({ notes: messages(), requests: [...requests], banner: tab.cacheError.value }).toEqual({
      notes: ['negative: Кэш не удалён: сервер не принял имя или путь'],
      requests: ['DELETE /api/audio/cache', 'GET /api/audio/cache'],
      banner: null,
    })

    // «Очистить всё», один файл держит другая программа — ТОТ ответ, что сервер даёт на самом деле
    // (замечание 1 критика QF11; audio-cache-manifest.test.ts держит его на настоящем занятом файле):
    // 200 с `failed`. Сообщение — сколько не удалено и почему; сводка перечитана.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'DELETE'
      ? json({ deleted: 2, failed: [{ cacheFile: 'C:\\qf11-data\\cache\\audio-render\\held.wav', code: 'EBUSY' }] })
      : json(summary))
    act(() => tab.clearAllCache())
    await confirmDialog()
    await settle()
    expect({ notes: messages(), witness: witness(), requests: [...requests] }).toEqual({
      notes: ['negative: Не удалено файлов кэша: 1 из 3 — файл или папка заняты другой программой — остановите воспроизведение и повторите'],
      witness: [],
      requests: ['DELETE /api/audio/cache', 'GET /api/audio/cache'],
    })

    // Удаление прошло — сообщений нет, сводка перечитана.
    tab = freshTab('ru')
    route = (_aUrl, aMethod) => (aMethod === 'DELETE' ? json({ deleted: 1 }) : json(summary))
    act(() => tab.deleteSource('C:\\qf11\\other.gnaural'))
    await confirmDialog()
    await settle()
    expect({ notes: messages(), requests: [...requests] }).toEqual({
      notes: [],
      requests: ['DELETE /api/audio/cache', 'GET /api/audio/cache'],
    })
  })

  test('русские сообщения всех веток — без латиницы (кроме имени файла и кода ошибки)', async () => {
    const tab = freshTab('ru')
    route = () => json({ error: EBUSY }, 500)
    await act(() => tab.loadProjects())
    await act(() => tab.loadCache())
    await act(() => tab.exportProject(OTHER_PROJECT))
    await act(() => tab.deleteEntry('x'))
    const texts = [...harness.notes.map((aNote) => aNote.message), tab.projectsListError.value as string, tab.cacheError.value as string]
    expect(texts.filter(latinOutsideNames)).toEqual([])
    expect(texts.length).toBe(4)
  })
})

// analysis-memory AMS1.3 (F-0131, AMS-D2): раздел «Аудио-кэш» — форма памяти анализов на настоящей вкладке, настоящем
// audioApi и настоящем шаблоне. Сама логика формы (границы, откат переключателя, тело запроса) — в
// analysis-memory-form.test.ts.
describe('AMS1.3: память анализов спектра в разделе «Аудио-кэш»', () => {
  test('загрузка показывает сохранённое; порог сохраняется ручкой, тост об успехе; свидетель молчит', async () => {
    const tab = freshTab('ru')
    requests.length = 0
    heard.length = 0
    let stored = { keepClosedShown: true, budgetGb: 10 }
    route = (aUrl, aMethod) => {
      if (aUrl.pathname !== '/api/analysis-memory') return json({ error: 'unexpected' }, 500)
      if (aMethod === 'PUT') stored = { ...stored, budgetGb: 12 }
      return json({ analysisMemory: stored })
    }
    await act(() => tab.memoryForm.load())
    expect(tab.memoryKeepClosed.value).toBe(true)
    expect(tab.memoryBudgetText.value).toBe('10')
    expect(tab.memoryCanSave.value).toBe(false) // ничего не изменено — сохранять нечего
    tab.memoryBudgetText.value = '12'
    expect(tab.memoryCanSave.value).toBe(true)
    await act(() => tab.saveMemoryBudget())
    expect(requests).toEqual(['GET /api/analysis-memory', 'PUT /api/analysis-memory'])
    expect(tab.memoryForm.saved.value).toEqual({ keepClosedShown: true, budgetGb: 12 })
    expect(messages()).toEqual(['positive: Настройка памяти анализов сохранена'])
    expect(witness()).toEqual([])
  })

  test('сервер отказал при загрузке: строка на месте словами интерфейса, без тоста; показаны умолчания', async () => {
    const tab = freshTab('ru')
    heard.length = 0
    route = () => json({ error: EBUSY }, 500)
    await act(() => tab.memoryForm.load())
    expect(tab.memoryFailure.value).toEqual({ key: 'settings.analysisMemoryLoadFailed' })
    expect(tab.memoryBudgetText.value).toBe('3')
    expect(messages()).toEqual([])
    expect(witness()).toEqual([])
  })

  test('шаблон раздела: заголовок, пояснения и подсказка порога на обоих языках, ключей наружу нет; отказ — баннером', async () => {
    const ru = await renderTab('ru', () => undefined, 'cache')
    expect(ru).toContain('Память анализов спектра')
    expect(ru).toContain('Анализ графика на экране не освобождается никогда.')
    expect(ru).toContain('Для машин с большим запасом памяти.')
    expect(ru).not.toContain('settings.analysisMemory')
    const en = await renderTab('en', () => undefined, 'cache')
    expect(en).toContain('Spectrum analysis memory')
    expect(en).not.toContain('settings.analysisMemory')
    const failed = await renderTab('ru', (aBindings) => {
      aBindings.memoryFailure.value = { key: 'settings.analysisMemorySaveFailed' }
    }, 'cache')
    expect(bannersOf(failed)).toContain('Настройка памяти анализов не сохранена')
  })
})

describe('AMS1.3: отказ записи памяти анализов', () => {
  test('память анализов: отказ записи — строкой на месте, без тоста; переключатель возвращается', async () => {
    const tab = freshTab('ru')
    heard.length = 0
    route = (_aUrl, aMethod) => (aMethod === 'PUT' ? json({ error: EBUSY }, 500) : json({ analysisMemory: { keepClosedShown: false, budgetGb: 3 } }))
    await act(() => tab.memoryForm.load())
    expect(await act(() => tab.memoryForm.setKeepClosedShown(true))).toBe(false)
    expect(tab.memoryKeepClosed.value).toBe(false)
    expect(tab.memoryFailure.value).toEqual({ key: 'settings.analysisMemorySaveFailed' })
    expect(messages()).toEqual([])
    expect(witness()).toEqual([])
  })
})
