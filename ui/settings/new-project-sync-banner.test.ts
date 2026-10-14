// ЗАМОК QF11 (F-0079) — БАННЕР ВКЛАДКИ «НОВЫЙ ПРОЕКТ»: ПРИЧИНА ОТКАЗА СЛОВАМИ ИНТЕРФЕЙСА.
//
// ЗАЧЕМ ОН. До QF11 баннер «Сервер ещё не подтвердил эти умолчания…» дописывал к себе
// `store.syncFailure.message` как есть: «— Failed to fetch» (сервер не слушает) или английский текст
// сервера «— new-project defaults: durationSec must be greater than 0», на любом языке интерфейса.
//
// КАК УСТРОЕН. Приёмом np714-new-project-form-layout.test.ts: компонент собирается настоящим
// компилятором Vue из файла на диске и отрисовывается в строку (SSR) — проверяется то, что баннер
// РЕАЛЬНО показывает, а не то, как записан шаблон. Перевод — настоящий vue-i18n над настоящими
// локалями; вид отказа — настоящий `describeProjectApiFailure` над теми ошибками, какие бросает
// projectApi; правило подписи — настоящее. Стор — пустышка с нужным состоянием (pinia и сеть этому
// замку не нужны и не должны пачкать соседей). Незнакомый импорт компонента — отказ, а не пропуск.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createSSRApp, defineComponent, h, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { describeProjectApiFailure, ProjectApiError, type ProjectApiFailure } from '../project-api'
import { DEFAULT_NEW_PROJECT_DEFAULTS } from '../stores/new-project-defaults'

const SETTINGS_DIR = import.meta.dir
const SFC_PATH = resolve(SETTINGS_DIR, 'NewProjectSettingsTab.vue')
/** Исходник сервера: правило формы умолчаний и маршрут ручки — фраза сверяется с ними, не с памятью. */
const NONAME_TEMPLATE_TS = resolve(SETTINGS_DIR, '..', '..', 'server', 'noname-template.ts')
// GCY3.6: ручки сервера — у компонента (server-routes.ts); до него маршрут жил в MindWaveCore/server/server.ts.
const SERVER_TS = resolve(SETTINGS_DIR, '..', '..', 'server', 'server-routes.ts')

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

const workDir = mkdtempSync(join(tmpdir(), 'qf11-banner-'))

afterAll(() => {
  // Только свой каталог из mkdtemp — проверено по имени и родителю перед удалением.
  if (basename(workDir).startsWith('qf11-banner-') && dirname(workDir) === tmpdir()) {
    rmSync(workDir, { recursive: true, force: true })
  }
})

const literal = (aPath: string): string => JSON.stringify(aPath)

interface StubState {
  t: Translate
  store: Record<string, unknown>
}

let state: StubState | null = null
let component: Component | null = null

async function loadComponent(): Promise<{ readonly state: StubState; readonly component: Component }> {
  if (state !== null && component !== null) return { state, component }
  const statePath = join(workDir, 'state.mjs')
  writeFileSync(statePath, 'export const S = { t: null, store: null }\n')
  const i18nStub = join(workDir, 'vue-i18n-stub.mjs')
  writeFileSync(i18nStub, `import { S } from ${literal(statePath)}\nexport const useI18n = () => ({ t: (aKey, aParams) => S.t(aKey, aParams) })\n`)
  const storeModule = Bun.resolveSync('../stores/new-project-defaults', SETTINGS_DIR)
  const storeStub = join(workDir, 'store-stub.mjs')
  writeFileSync(storeStub, `export * from ${literal(storeModule)}\nimport { S } from ${literal(statePath)}\nexport const useNewProjectDefaultsStore = () => S.store\n`)

  const redirect: Readonly<Record<string, string>> = {
    vue: Bun.resolveSync('vue', SETTINGS_DIR),
    'vue-i18n': i18nStub,
    '../stores/new-project-defaults': storeStub,
    '../composables/voice-types': Bun.resolveSync('../composables/voice-types', SETTINGS_DIR),
    './project-settings-failure': Bun.resolveSync('./project-settings-failure', SETTINGS_DIR),
  }

  const { descriptor, errors } = parse(readFileSync(SFC_PATH, 'utf8'), { filename: SFC_PATH })
  if (errors.length > 0) throw new Error(`разбор SFC: ${errors.map(String).join('; ')}`)
  const compiled = compileScript(descriptor, { id: 'qf11banner', inlineTemplate: true })
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled.content)
  const unknown: string[] = []
  const rewritten = js.replace(/(\bfrom\s*)(['"])([^'"]+)\2/gu, (aMatch, aFrom: string, _q: string, aSpec: string) => {
    const target = redirect[aSpec]
    if (target === undefined) {
      unknown.push(aSpec)
      return aMatch
    }
    return `${aFrom}${literal(target)}`
  })
  if (unknown.length > 0) throw new Error(`компонент импортирует незнакомое: ${unknown.join(', ')}`)
  const modulePath = join(workDir, 'NewProjectSettingsTab.mjs')
  writeFileSync(modulePath, rewritten)

  state = ((await import(statePath)) as { S: StubState }).S
  component = ((await import(modulePath)) as { default: Component }).default
  return { state, component }
}

/** Текст баннера, который РЕАЛЬНО отрисован при этом состоянии стора; null — баннера нет. */
async function bannerText(aLocale: Locale, aFailure: ProjectApiFailure | null, aKnows = false): Promise<string | null> {
  const loaded = await loadComponent()
  loaded.state.t = T[aLocale]
  loaded.state.store = {
    defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS },
    serverKnowsDefaults: aKnows,
    syncFailure: aFailure,
    setFieldFromInput: () => { throw new Error('qf11: запись в стор при отрисовке') },
    resetToDefaults: () => { throw new Error('qf11: сброс при отрисовке') },
  }
  const app = createSSRApp(loaded.component)
  ;(app.config.globalProperties as Record<string, unknown>).$t = (aKey: string, aParams?: Record<string, unknown>): string => T[aLocale](aKey, aParams)
  const silent = (aTag: string): Component => defineComponent({ inheritAttrs: false, setup: () => () => h(aTag) })
  app.component('q-input', silent('i'))
  app.component('q-select', silent('i'))
  app.component('q-btn', silent('button'))
  app.component('q-banner', defineComponent({
    inheritAttrs: false,
    setup: (_aProps, { slots }) => () => h('section', { 'data-banner': '' }, slots.default?.()),
  }))
  const warnings: string[] = []
  app.config.warnHandler = (aMessage) => void warnings.push(aMessage)
  const html = await renderToString(app)
  if (warnings.length > 0) throw new Error(`Vue предупредил при отрисовке: ${warnings.join(' | ')}`)
  const match = /<section data-banner(?:="")?>([\s\S]*?)<\/section>/u.exec(html)
  if (match === null) return null
  return match[1]!
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<[^>]+>/gu, '')
    .replace(/&quot;/gu, '"').replace(/&#39;/gu, "'").replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** Отказы ручки `PUT /api/new-project-defaults` — теми ошибками, что бросает projectApi. */
const FAILURES: readonly { readonly name: string; readonly error: unknown }[] = [
  { name: 'сервер не слушает', error: new TypeError('Failed to fetch') },
  { name: 'старый сервер (404)', error: new ProjectApiError('API route not found', 404) },
  { name: 'значения не прошли проверку (400)', error: new ProjectApiError('new-project defaults: durationSec must be greater than 0', 400) },
  { name: 'тело не JSON (400)', error: new ProjectApiError('Invalid JSON body', 400) },
  { name: 'сбой хранилища (400)', error: new ProjectApiError('SQLITE_BUSY: database is locked', 400) },
  { name: 'сервер упал (500)', error: new ProjectApiError('Request failed with status 500', 500) },
]

const serverText = (aError: unknown): string => (aError instanceof Error ? aError.message : String(aError))

describe('QF11 (F-0079): баннер «Новый проект» называет причину словами интерфейса', () => {
  test('сервер не слушает / значения не приняты / старый сервер — дословно (ru)', async () => {
    const [network, routeMissing, rejected, badJson] = FAILURES.map(({ error }) => describeProjectApiFailure(error))
    const tail = 'Пока он их не знает, расписанию без собственного конца он не может подставить длительность.'
    expect(await bannerText('ru', network!)).toBe(
      `Сервер не подтвердил эти умолчания: сервер не ответил — проверьте, что программа запущена; умолчания уйдут на сервер снова при следующей правке. ${tail}`,
    )
    expect(await bannerText('ru', rejected!)).toBe(
      `Сервер не подтвердил эти умолчания: сервер не принял эти значения — исправьте их или сбросьте к умолчаниям. ${tail}`,
    )
    expect(await bannerText('ru', routeMissing!)).toBe(
      `Сервер не подтвердил эти умолчания: сервер этой сборки этого не умеет — обновите программу. ${tail}`,
    )
    // 400, но не «значения не те»: тело не JSON — это сбой, а не отказ значениям.
    expect(await bannerText('ru', badJson!)).toBe(`Сервер не подтвердил эти умолчания: непредвиденный сбой на сервере. ${tail}`)
  })

  test('ни в одной ветке нет текста сервера или браузера; в русской — ни одной латинской буквы', async () => {
    const leaks: string[] = []
    for (const { name, error } of FAILURES) {
      const failure = describeProjectApiFailure(error)
      for (const locale of ['ru', 'en'] as const) {
        const text = (await bannerText(locale, failure)) ?? ''
        if (text === '') leaks.push(`${name} (${locale}): баннера нет — проверять нечего`)
        if (text.includes(serverText(error)) || text.includes(serverText(error).slice(0, 16))) leaks.push(`${name} (${locale}): ${text}`)
        if (locale === 'ru' && /[A-Za-z]/u.test(text)) leaks.push(`${name} (ru, латиница): ${text}`)
        if (text.includes('settings.') || text.includes('audio.')) leaks.push(`${name} (${locale}, ключ): ${text}`)
      }
    }
    expect(leaks).toEqual([])
  })

  test('английский интерфейс — английская фраза', async () => {
    expect(await bannerText('en', describeProjectApiFailure(FAILURES[0]!.error))).toBe(
      'The server did not confirm these defaults: the server did not answer — make sure the application is running; '
        + 'the defaults will be sent again on the next edit. Until it knows them, it cannot supply a duration to a schedule that has no end of its own.',
    )
  })

  test('ждём ответа — прежняя фраза без причины; сервер подтвердил — баннера нет', async () => {
    expect(await bannerText('ru', null)).toBe(
      'Сервер ещё не подтвердил эти умолчания — расписанию без собственного конца он пока не может подставить длительность.',
    )
    expect(await bannerText('ru', null, true)).toBeNull()
  })

  test('фраза «значения не приняты» — та, что пишет сервер (сверка по исходнику)', () => {
    // Префикс отказа формы — в правиле умолчаний; маршрут отдаёт его под 400 как есть.
    expect(readFileSync(NONAME_TEMPLATE_TS, 'utf8')).toContain('return { ok: false, message: `new-project defaults: ${aMessage}` }')
    const server = readFileSync(SERVER_TS, 'utf8')
    const start = server.indexOf('segments[1] === "new-project-defaults"')
    expect(start).toBeGreaterThan(0)
    expect(server.slice(start, start + 1500)).toContain('return errorResponse(400, checked.message)')
  })
})
