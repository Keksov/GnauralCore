// Замок NP7.14 (NP-D42): раскладка формы «Новый проект» в Настройках.
//
// Решение владельца (приёмка NP7.1, пункт 9) дословно: «Поле Тип голоса долно быть сразу справа от
// поля Длительность. На второй строке формы: Базовая частоата (слева) Частота Биения (справа),
// третья строка форсы: Громкость слева, Громкость справа». То есть две колонки и три строки:
//   Длительность    | Тип голоса
//   Базовая частота | Частота биений
//   Громкость L     | Громкость R
//
// Место на экране складывают ДВА свойства, и замок держит оба:
//   * ПОРЯДОК ЯЧЕЕК — тот, что форма РЕАЛЬНО рисует. Компонент не читается регуляркой, а собирается
//     настоящим компилятором Vue из файла на диске и отрисовывается в строку (SSR): порядок решают
//     v-for и v-if/v-else шаблона вместе с данными скрипта, и проверять надо их итог, а не то, как
//     они записаны. Контролы Quasar подменены пустышками, которые выводят подпись и значение, — этого
//     достаточно, чтобы видеть и порядок, и то, что под каждой подписью стоит СВОЁ поле стора;
//   * СЕТКА — ровно две колонки, ячейки кладутся построчно (grid-auto-flow по умолчанию), дорожки не
//     шире панели (минимум ноль — горизонтальной прокрутки нет), а в столбик пара встаёт только там,
//     где поле стало бы уже 105px. Этот порог не написан здесь числом, а ВЫЧИСЛЕН из правила
//     владельца (канон — --pi-field-min-w в PointInspectorView.vue) и зазора самой сетки.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSSRApp, defineComponent, h, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'

import { VOICE_TYPES } from '../composables/voice-types'
import type { NewProjectDefaults } from '../project-api'
import { DEFAULT_NEW_PROJECT_DEFAULTS } from '../stores/new-project-defaults'

const SETTINGS_DIR = import.meta.dir
const UI_ROOT = resolve(SETTINGS_DIR, '..')
const SFC_PATH = resolve(SETTINGS_DIR, 'NewProjectSettingsTab.vue')

/** Решение NP-D42 — подписями, как его видит владелец (ключи i18n, по одному на поле). */
const DECISION_ROWS = [
  ['settings.newProjectDuration', 'settings.newProjectVoiceType'],
  ['settings.newProjectBaseFreq', 'settings.newProjectBeatFreq'],
  ['settings.newProjectVolL', 'settings.newProjectVolR'],
] as const

/** Какое поле стора стоит за какой подписью — чтобы проверить, что ячейка показывает СВОЁ значение. */
const FIELD_OF_LABEL: Readonly<Record<string, keyof NewProjectDefaults>> = {
  'settings.newProjectDuration': 'durationSec',
  'settings.newProjectVoiceType': 'voiceTypeIndex',
  'settings.newProjectBaseFreq': 'baseFreq',
  'settings.newProjectBeatFreq': 'beatFreq',
  'settings.newProjectVolL': 'volL',
  'settings.newProjectVolR': 'volR',
}

// Значения стора-пустышки: все шесть попарно разные и ни одно не совпадает с умолчанием NP-D23 —
// иначе «ячейка показывает своё поле» прошло бы и на перепутанных полях (память «Assertions that
// pass by themselves»).
const nonDefaultVoiceType = VOICE_TYPES.find((aType) => aType.index !== DEFAULT_NEW_PROJECT_DEFAULTS.voiceTypeIndex)
if (nonDefaultVoiceType === undefined) throw new Error('в таблице VOICE_TYPES нет второго типа голоса')
const STUB_DEFAULTS: NewProjectDefaults = {
  durationSec: 1234,
  voiceTypeIndex: nonDefaultVoiceType.index,
  baseFreq: 432.5,
  beatFreq: 7.25,
  volL: 0.3,
  volR: 0.65,
}

// ---- сборка настоящего компонента -------------------------------------------------------------

const workDir = mkdtempSync(join(tmpdir(), 'np714-'))

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

/** Спецификатор импорта как строковый литерал JS: абсолютный путь Windows несёт обратные слеши. */
const literal = (aPath: string): string => JSON.stringify(aPath)

/**
 * Модуль компонента, собранный из файла на диске. Импорты переадресуются явно, и НЕИЗВЕСТНЫЙ
 * импорт — отказ, а не молчаливый пропуск: если компонент завтра потянет новый модуль, замок
 * должен остановиться и спросить, а не отрисовать форму без него.
 *   * `vue` — ровно тот экземпляр, что у этого файла (иначе рендер и компонент живут в разных
 *     рантаймах и не видят друг друга);
 *   * `vue-i18n` — пустышка: подпись = ключ, то есть порядок сверяется по полям, а не по переводу;
 *   * стор — настоящий модуль (его `acceptsNewProjectDefaultsInput` и прочее), но сам стор —
 *     пустышка со STUB_DEFAULTS: pinia, localStorage и сеть этому замку не нужны и не должны
 *     пачкать соседей по прогону (память «Файл замков не должен пачкать синглтоны»);
 *   * `../composables/voice-types` — настоящий;
 *   * `./project-settings-failure` — настоящий (QF11: подпись баннера отказа синхронизации).
 */
async function loadComponent(): Promise<Component> {
  const source = readFileSync(SFC_PATH, 'utf8')
  const { descriptor, errors } = parse(source, { filename: SFC_PATH })
  if (errors.length > 0) throw new Error(`разбор SFC: ${errors.map(String).join('; ')}`)
  const compiled = compileScript(descriptor, { id: 'np714', inlineTemplate: true })
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled.content)

  const storeModule = Bun.resolveSync('../stores/new-project-defaults', SETTINGS_DIR)
  const i18nStub = join(workDir, 'vue-i18n-stub.mjs')
  writeFileSync(i18nStub, 'export const useI18n = () => ({ t: (aKey) => aKey })\n')
  const storeStub = join(workDir, 'store-stub.mjs')
  writeFileSync(
    storeStub,
    [
      `export * from ${literal(storeModule)}`,
      `const store = {`,
      `  defaults: ${JSON.stringify(STUB_DEFAULTS)},`,
      `  serverKnowsDefaults: true,`,
      `  syncFailure: null,`,
      `  setFieldFromInput: () => { throw new Error('np714: запись в стор при отрисовке') },`,
      `  resetToDefaults: () => { throw new Error('np714: сброс при отрисовке') },`,
      `}`,
      `export const useNewProjectDefaultsStore = () => store`,
      '',
    ].join('\n'),
  )

  const redirect: Readonly<Record<string, string>> = {
    vue: Bun.resolveSync('vue', SETTINGS_DIR),
    'vue-i18n': i18nStub,
    '../stores/new-project-defaults': storeStub,
    '../composables/voice-types': Bun.resolveSync('../composables/voice-types', SETTINGS_DIR),
    // QF11 (F-0079): подпись баннера отказа — настоящее правило; при `syncFailure: null` не зовётся.
    './project-settings-failure': Bun.resolveSync('./project-settings-failure', SETTINGS_DIR),
  }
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
  const mod = (await import(modulePath)) as { default: Component }
  return mod.default
}

interface RenderedCell {
  readonly control: 'q-input' | 'q-select'
  readonly label: string
  readonly value: string
}

/** Пустышка контрола: только подпись и значение, остальное (hint, dense, options…) не выводится. */
const cellStub = (aControl: RenderedCell['control']): Component =>
  defineComponent({
    inheritAttrs: false,
    props: { label: { type: String, default: '' }, modelValue: { type: null, default: null } },
    setup: (aProps) => () =>
      h('div', { 'data-cell': aControl, 'data-label': aProps.label, 'data-value': String(aProps.modelValue) }),
  })

const silentStub = (aTag: string): Component =>
  defineComponent({ inheritAttrs: false, setup: () => () => h(aTag) })

let rendered: Promise<string> | null = null

/** Отрисовка одна на файл: компонент собирается из файла на диске один раз. */
const renderForm = (): Promise<string> => (rendered ??= renderOnce())

async function renderOnce(): Promise<string> {
  const component = await loadComponent()
  const app = createSSRApp(component)
  app.config.globalProperties.$t = (aKey: string): string => aKey
  app.component('q-input', cellStub('q-input'))
  app.component('q-select', cellStub('q-select'))
  app.component('q-banner', silentStub('div'))
  app.component('q-btn', silentStub('button'))
  const warnings: string[] = []
  app.config.warnHandler = (aMessage) => void warnings.push(aMessage)
  const html = await renderToString(app)
  if (warnings.length > 0) throw new Error(`Vue предупредил при отрисовке: ${warnings.join(' | ')}`)
  return html
}

const CELL = /<div data-cell="(q-input|q-select)" data-label="([^"]*)" data-value="([^"]*)"><\/div>/gu

const cellsOf = (aHtml: string): RenderedCell[] =>
  [...aHtml.matchAll(CELL)].map((aMatch) => ({
    control: aMatch[1] as RenderedCell['control'],
    label: aMatch[2]!,
    value: aMatch[3]!,
  }))

// ---- CSS сетки --------------------------------------------------------------------------------

const style = (() => {
  const { descriptor } = parse(readFileSync(SFC_PATH, 'utf8'), { filename: SFC_PATH })
  return descriptor.styles.map((aBlock) => aBlock.content).join('\n')
})()

/** Объявления правила `selector { … }` в переданном тексте стиля (весь стиль или тело at-правила). */
function declarationsOf(aCss: string, aSelector: string): Record<string, string> {
  const escaped = aSelector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const body = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(aCss)?.[1]
  if (body === undefined) throw new Error(`в стиле нет правила ${aSelector}`)
  const out: Record<string, string> = {}
  for (const declaration of body.replace(/\/\*[\s\S]*?\*\//gu, '').split(';')) {
    const colon = declaration.indexOf(':')
    if (colon < 0) continue
    out[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim()
  }
  return out
}

/** Стиль без at-правил — то, что действует на любой ширине. */
const topLevelStyle = style.replace(/@container[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/gu, '')

const px = (aValue: string | undefined, aWhat: string): number => {
  const match = /^(\d+(?:\.\d+)?)px$/u.exec(aValue ?? '')
  if (match === null) throw new Error(`${aWhat}: ожидались пиксели, а стоит «${aValue ?? '(нет)'}»`)
  return Number(match[1])
}

// ---- замки ------------------------------------------------------------------------------------

describe('NP7.14 (NP-D42): порядок полей — тот, что форма реально рисует', () => {
  test('шесть ячеек построчно: Длительность | Тип голоса; База | Биения; Громкость L | R', async () => {
    const cells = cellsOf(await renderForm())

    expect(cells.map((aCell) => aCell.label)).toEqual(DECISION_ROWS.flat())
  })

  test('тип голоса — список выбора, остальные пять — числовые поля', async () => {
    const cells = cellsOf(await renderForm())

    expect(cells.map((aCell) => `${aCell.label}:${aCell.control}`)).toEqual(
      DECISION_ROWS.flat().map((aLabel) => `${aLabel}:${aLabel === 'settings.newProjectVoiceType' ? 'q-select' : 'q-input'}`),
    )
  })

  test('под каждой подписью — СВОЁ поле стора, а не соседнее', async () => {
    // Предпосылка проверки — не заявление, а замер: значения пустышки различимы между собой и с NP-D23.
    const stubValues = Object.values(STUB_DEFAULTS).map(String)
    expect(new Set(stubValues).size).toBe(6)
    for (const key of Object.keys(STUB_DEFAULTS) as (keyof NewProjectDefaults)[]) {
      expect(STUB_DEFAULTS[key]).not.toBe(DEFAULT_NEW_PROJECT_DEFAULTS[key])
    }

    const cells = cellsOf(await renderForm())

    expect(cells.map((aCell) => `${aCell.label}=${aCell.value}`)).toEqual(
      DECISION_ROWS.flat().map((aLabel) => `${aLabel}=${String(STUB_DEFAULTS[FIELD_OF_LABEL[aLabel]!])}`),
    )
  })

  test('все шесть — прямые дети сетки: ни обёрток строк, ни полей вне сетки', async () => {
    // Обёртка «строки» сделала бы из шести ячеек три, и сетка в две колонки разложила бы их иначе.
    const html = await renderForm()
    const open = /<div class="new-project-settings-tab__grid"[^>]*>/u.exec(html)
    expect(open).not.toBeNull()
    const inside = html.slice(open!.index + open![0].length)
    // Внутри сетки — только ячейки и служебные якоря фрагментов SSR (<!--[-->, <!--]-->, <!--v-if-->),
    // затем её закрывающий тег.
    const rest = inside.replace(/<!--[\s\S]*?-->/gu, '').replace(CELL, '')
    expect(rest.startsWith('</div>')).toBe(true)
    expect(cellsOf(html.slice(0, open!.index))).toEqual([])
    expect(cellsOf(inside).length).toBe(6)
  })
})

describe('NP7.14 (NP-D42): сетка — две колонки, без горизонтальной прокрутки', () => {
  const grid = declarationsOf(topLevelStyle, '.new-project-settings-tab__grid')

  test('ровно две колонки, дорожки от нуля, ячейки кладутся построчно', () => {
    expect(grid.display).toBe('grid')
    expect(grid['grid-template-columns']).toBe('repeat(2, minmax(0, 1fr))')
    // Построчная укладка — умолчание CSS; «column» здесь переставил бы поля по столбцам.
    expect(grid['grid-auto-flow']).toBeUndefined()
    expect(grid['grid-template-areas']).toBeUndefined()
    // Ни одна ячейка не переставлена поштучно: порядок шаблона — это порядок на экране.
    expect(style).not.toMatch(/\border\s*:|grid-(?:column|row|area)\s*:/u)
  })

  test('в столбик — только там, где поле стало бы уже 105px (правило владельца)', () => {
    const canon = readFileSync(resolve(UI_ROOT, 'components', 'PointInspectorView.vue'), 'utf8')
    const fieldMinPx = px(/--pi-field-min-w:\s*([^;]+);/u.exec(canon)?.[1]?.trim(), '--pi-field-min-w')
    const gapPx = px(grid.gap, 'gap сетки')
    const thresholdPx = 2 * fieldMinPx + gapPx

    // Запрос меряет корень вкладки — он и объявлен контейнером.
    expect(declarationsOf(topLevelStyle, '.new-project-settings-tab')['container-type']).toBe('inline-size')

    const queries = [...style.matchAll(/@container\s*\(([^)]*)\)\s*\{((?:[^{}]*\{[^}]*\})*)\s*\}/gu)]
    expect(queries.length).toBe(1)
    expect(queries[0]![1]!.trim()).toBe(`width < ${thresholdPx}px`)
    expect(declarationsOf(queries[0]![2]!, '.new-project-settings-tab__grid')['grid-template-columns']).toBe(
      'minmax(0, 1fr)',
    )
  })
})
