// ЗАМОК score-levels-wait SLW1.6 (SLW-D15, D18; треб. 7 владельца) — ЕДИНЫЙ ДИАЛОГ ЗАВИСШИХ РЕНДЕРОВ: ЧТО ОН ПОКАЗЫВАЕТ И
// ЧТО ДЕЛАЮТ ЕГО КНОПКИ.
//
// Приёмом new-project-sync-banner.test.ts: RenderStallDialog.vue собирается настоящим компилятором Vue из файла на диске и
// отрисовывается в строку (SSR). Состояние — НАСТОЯЩЕЕ render-stall-state.ts (тот же модуль, что видит тест). Quasar
// подставлен: q-dialog запоминает свои свойства (persistent — это и есть «Esc и щелчок мимо не закрывают»: у Quasar
// persistent отключает оба), q-btn — подпись, атрибуты и обработчик щелчка; щелчок — вызов этого обработчика.
// Перевод — настоящий vue-i18n над настоящими локалями. Незнакомый импорт компонента — отказ, а не пропуск.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createSSRApp, defineComponent, h, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { createI18n } from 'vue-i18n'

import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import type { RenderStatusEvent } from '../protocol'
import {
  applyRenderStatus,
  installRenderStallDialog,
  renderStallDialogShown,
  resetRenderStallForTests,
  type RenderStallCommand,
} from '../composables/render-stall-state'

type Locale = 'ru' | 'en'
type Translate = (aKey: string, aParams?: Record<string, unknown>) => string
function makeTranslate(aLocale: Locale): Translate {
  const i18n = createI18n({ locale: aLocale, legacy: false, missingWarn: false, fallbackWarn: false, messages: { en, ru } as Record<string, any> })
  const g = i18n.global as unknown as { t: Translate }
  return (aKey, aParams) => (aParams === undefined ? g.t(aKey) : g.t(aKey, aParams))
}
const T: Record<Locale, Translate> = { ru: makeTranslate('ru'), en: makeTranslate('en') }

const COMPONENTS_DIR = import.meta.dir
const SFC_PATH = resolve(COMPONENTS_DIR, 'RenderStallDialog.vue')
const workDir = mkdtempSync(join(tmpdir(), 'slw16-dialog-'))
afterAll(() => {
  // Только свой каталог из mkdtemp — проверено по имени и родителю перед удалением.
  if (basename(workDir).startsWith('slw16-dialog-') && dirname(workDir) === tmpdir()) rmSync(workDir, { recursive: true, force: true })
})

const literal = (aPath: string): string => JSON.stringify(aPath)
interface StubState { t: Translate }
let loaded: { state: StubState; component: Component } | null = null

async function loadComponent(): Promise<{ state: StubState; component: Component }> {
  if (loaded !== null) return loaded
  const statePath = join(workDir, 'state.mjs')
  writeFileSync(statePath, 'export const S = { t: null }\n')
  const i18nStub = join(workDir, 'vue-i18n-stub.mjs')
  writeFileSync(i18nStub, `import { S } from ${literal(statePath)}\nexport const useI18n = () => ({ t: (aKey, aParams) => S.t(aKey, aParams) })\n`)
  const quasarStub = join(workDir, 'quasar-stub.mjs')
  writeFileSync(quasarStub, [
    `import { ref } from ${literal(Bun.resolveSync('vue', COMPONENTS_DIR))}`,
    'export function useDialogPluginComponent() { return { dialogRef: ref(null), onDialogHide: () => {} } }',
    "useDialogPluginComponent.emits = ['ok', 'hide']",
    '',
  ].join('\n'))
  const redirect: Readonly<Record<string, string>> = {
    vue: Bun.resolveSync('vue', COMPONENTS_DIR),
    quasar: quasarStub,
    'vue-i18n': i18nStub,
    '../composables/render-stall-state': Bun.resolveSync('../composables/render-stall-state', COMPONENTS_DIR),
  }
  const { descriptor, errors } = parse(readFileSync(SFC_PATH, 'utf8'), { filename: SFC_PATH })
  if (errors.length > 0) throw new Error(`разбор SFC: ${errors.map(String).join('; ')}`)
  const compiled = compileScript(descriptor, { id: 'slw16dialog', inlineTemplate: true })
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
  const modulePath = join(workDir, 'RenderStallDialog.mjs')
  writeFileSync(modulePath, rewritten)
  loaded = {
    state: ((await import(statePath)) as { S: StubState }).S,
    component: ((await import(modulePath)) as { default: Component }).default,
  }
  return loaded
}

interface Rendered {
  readonly html: string
  readonly dialogProps: Record<string, unknown>
  readonly buttons: Map<string, { label: string; click: () => unknown }>
}

async function render(aLocale: Locale): Promise<Rendered> {
  const { state, component } = await loadComponent()
  state.t = T[aLocale]
  const app = createSSRApp(component)
  let dialogProps: Record<string, unknown> = {}
  const buttons = new Map<string, { label: string; click: () => unknown }>()
  const slotted = (aTag: string): Component => defineComponent({
    inheritAttrs: false,
    setup: (_aProps, { slots }) => () => h(aTag, slots.default?.()),
  })
  app.component('q-dialog', defineComponent({
    inheritAttrs: false,
    setup: (_aProps, { attrs, slots }) => () => {
      dialogProps = { ...attrs }
      return h('section', { 'data-dialog': '' }, slots.default?.())
    },
  }))
  app.component('q-card', defineComponent({
    inheritAttrs: false,
    setup: (_aProps, { attrs, slots }) => () => h('div', { 'data-mode': attrs['data-render-stall-mode'] }, slots.default?.()),
  }))
  app.component('q-card-section', slotted('div'))
  app.component('q-card-actions', slotted('footer'))
  app.component('q-btn', defineComponent({
    inheritAttrs: false,
    setup: (_aProps, { attrs }) => () => {
      const action = String(attrs['data-render-stall-action'])
      buttons.set(action, { label: String(attrs.label), click: attrs.onClick as () => unknown })
      return h('button', { 'data-action': action }, String(attrs.label))
    },
  }))
  const warnings: string[] = []
  app.config.warnHandler = (aMessage) => void warnings.push(aMessage)
  const html = await renderToString(app)
  if (warnings.length > 0) throw new Error(`Vue предупредил при отрисовке: ${warnings.join(' | ')}`)
  return { html, dialogProps, buttons }
}

const FILE = 'C:\\slw16\\Forest.gnaural'
function stall(aKey: string, aState: 'retrying' | 'stopped', aPid: number): RenderStatusEvent {
  return {
    type: 'render_status', state: aState, key: aKey, filePath: FILE, set: 'mix', kind: 'full', rangeSec: null,
    stage: 'synth', what: 'mix block at frame 4096', attempt: 2, stalledSec: 11, elapsedSec: 40,
    pid: aPid, serial: 99, done: 4096, total: 8192, atMs: 1,
  }
}
function deps() {
  const sent: RenderStallCommand[] = []
  let hides = 0
  installRenderStallDialog({
    isPanelWindow: () => false,
    show: () => () => { hides += 1 },
    send: (aCommand) => { sent.push(aCommand) },
    activeFilePath: () => FILE,
  })
  return { sent, hides: () => hides }
}
const text = (aHtml: string): string => aHtml.replace(/<!--[\s\S]*?-->/gu, '').replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim()

afterEach(() => {
  resetRenderStallForTests()
})

describe('SLW-D15: единый диалог — вид и кнопки', () => {
  test('retrying двух ключей: заголовок «Рендер завис (2)», две строки с PID, persistent, кнопки «Перерисовать всё» и «Остановить всё», «Закрыть» и «Запустить снова» нет', async () => {
    const d = deps()
    applyRenderStatus(stall('k1', 'retrying', 4242))
    applyRenderStatus(stall('k2', 'retrying', 5353))
    const r = await render('ru')
    expect(r.dialogProps.persistent).toBe(true)
    expect(text(r.html)).toContain('Рендер завис (2)')
    expect(r.html).toContain('data-render-stall-row="k1"')
    expect(r.html).toContain('data-render-stall-pid="5353"')
    expect(text(r.html)).toContain('PID 4242 · serial 99 · кадров 4096 / 8192')
    expect(text(r.html)).toContain('Где: synth — mix block at frame 4096')
    expect([...r.buttons.keys()].sort()).toEqual(['copy', 'redraw', 'stop-all'])
    expect(r.buttons.get('stop-all')!.label).toBe('Остановить всё')
    r.buttons.get('stop-all')!.click()
    expect(d.sent).toEqual([{ type: 'render_stop_all' }])
    r.buttons.get('redraw')!.click()
    expect(d.sent[1]).toEqual({ type: 'render_redraw', filePath: FILE })
  })

  test('одни stopped: «Остановлено рендеров: 1», не persistent; «Запустить снова» — render_restart_all; «Закрыть» — диалог убран, команды нет', async () => {
    const d = deps()
    applyRenderStatus(stall('k1', 'retrying', 4242))
    applyRenderStatus(stall('k1', 'stopped', 4242))
    const r = await render('ru')
    expect(r.dialogProps.persistent).toBe(false)
    expect(text(r.html)).toContain('Остановлено рендеров: 1')
    expect(text(r.html)).toContain('остановлено')
    expect([...r.buttons.keys()].sort()).toEqual(['close', 'copy', 'redraw', 'restart-all'])
    r.buttons.get('restart-all')!.click()
    expect(d.sent).toEqual([{ type: 'render_restart_all' }])
    expect(renderStallDialogShown()).toBe(true)
    r.buttons.get('close')!.click()
    expect(renderStallDialogShown()).toBe(false)
    expect(d.hides()).toBe(1)
    expect(d.sent).toEqual([{ type: 'render_restart_all' }])
  })

  test('«Скопировать» кладёт в буфер всю диагностику', async () => {
    deps()
    applyRenderStatus(stall('k1', 'retrying', 4242))
    const written: string[] = []
    const nav = globalThis.navigator as unknown as Record<string, unknown>
    const had = Object.getOwnPropertyDescriptor(nav, 'clipboard')
    Object.defineProperty(nav, 'clipboard', { configurable: true, value: { writeText: async (aText: string) => { written.push(aText) } } })
    try {
      const r = await render('ru')
      await r.buttons.get('copy')!.click()
      expect(written).toHaveLength(1)
      expect(written[0]).toContain(FILE)
      expect(written[0]).toContain('PID 4242 · serial 99 · кадров 4096 / 8192')
      expect(written[0]).toContain('key=k1')
    } finally {
      if (had === undefined) delete nav.clipboard
      else Object.defineProperty(nav, 'clipboard', had)
    }
  })

  test('en: заголовок и кнопки по-английски', async () => {
    deps()
    applyRenderStatus(stall('k1', 'retrying', 4242))
    const r = await render('en')
    expect(text(r.html)).toContain('Render stalled (1)')
    expect(r.buttons.get('stop-all')!.label).toBe('Stop all')
    expect(r.buttons.get('redraw')!.label).toBe('Redraw all')
  })
})
