// ЗАМОК LNP2.2 (план lane-panel, LNP-D4): ФОРМА ДОРОЖКИ LaneForm — ОДИН КОНТРОЛ → ОДНО ДЕЙСТВИЕ.
//
// Что запирается:
//   * каждый контрол формы выпускает ровно одно действие панели с правильным адресом и ЯВНЫМ значением (VF-D7):
//     кривые, режимы, полосы режимов, «Полоса клипов», «Отображать графики», чипы соло, размещение, состав голосов,
//     mute и микс голоса, «зафиксировать» preparse, «Удалить голос», «Удалить дорожку»;
//   * (LNP5.1: вариант 'menu' удалён вместе с меню-глазом LaneViewDropdown) прежний состав меню-глаза: два блока отображения и «Удалить голос» только при
//     адресате; ни «Голосов», ни «Удалить дорожку» (их держит диалог «Настройки дорожки» до LNP3.1); вариант 'panel' —
//     полная форма.
//
// КАК УСТРОЕН. Приёмом settings/new-project-sync-banner.test.ts: компонент собирается настоящим компилятором Vue из файла
// на диске и отрисовывается SSR; Quasar-контролы — заглушки, которые при отрисовке записывают свои пропсы и обработчики
// в реестр. Тест «нажимает» обработчик заглушки и смотрит, что ушло в `action`. Правила (offeredModes, laneModeBands,
// soloParts) — настоящие модули. Незнакомый импорт компонента — отказ, а не пропуск.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createSSRApp, defineComponent, h, provide, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'

import ru from '../i18n/ru.json'
import type { LaneFormSnapshot, LanePanelAction } from '../composables/lane-panel-model'

const DIR = import.meta.dir
const SFC_PATH = resolve(DIR, 'LaneForm.vue')
const workDir = mkdtempSync(join(tmpdir(), 'lnp22-lane-form-'))
afterAll(() => {
  if (basename(workDir).startsWith('lnp22-lane-form-') && dirname(workDir) === tmpdir()) rmSync(workDir, { recursive: true, force: true })
})
const literal = (aPath: string): string => JSON.stringify(aPath)

/** Перевод — по ru.json, путь ключа через точку; незнакомый ключ — сам ключ (видно в подписи). */
function translate(aKey: string): string {
  let node: unknown = ru
  for (const part of aKey.split('.')) node = (node as Record<string, unknown> | undefined)?.[part]
  return typeof node === 'string' ? node : aKey
}

let component: Component | null = null
async function loadLaneForm(): Promise<Component> {
  if (component !== null) return component
  const i18nStub = join(workDir, 'vue-i18n-stub.mjs')
  writeFileSync(i18nStub, `export const useI18n = () => ({ t: globalThis.__lnp22t })\n`)
  const tooltipStub = join(workDir, 'tooltip-stub.mjs')
  // LNP5.6: подсказка записывает свой текст в список подсказок контрола, внутри которого отрисована (provide заглушки).
  writeFileSync(tooltipStub, [
    `import { defineComponent, h, inject } from ${literal(Bun.resolveSync('vue', DIR))}`,
    `const textOf = (aNodes) => aNodes.map((n) => (typeof n.children === 'string' ? n.children : Array.isArray(n.children) ? textOf(n.children) : '')).join('')`,
    `export default defineComponent({ name: 'AppTooltip', setup: (_, { slots }) => { const tips = inject('lnpTips', null); return () => { const kids = slots.default?.() ?? []; if (tips) tips.push(textOf(kids).trim()); return h('i', kids) } } })`,
    '',
  ].join('\n'))
  const pickerStub = join(workDir, 'color-picker-stub.mjs')
  // LCL1.2: общий пикер цвета — свой компонент, а не Quasar-тег: заглушка отдаёт свои атрибуты реестру контролов формы.
  writeFileSync(pickerStub, [
    `import { defineComponent, h } from ${literal(Bun.resolveSync('vue', DIR))}`,
    `export default defineComponent({ name: 'ColorSwatchPicker', inheritAttrs: false, setup: (_, { attrs }) => { globalThis.__lnpPicker?.(attrs); return () => h('span', { class: 'stub-color-swatch-picker ' + String(attrs.class ?? '') }) } })`,
    '',
  ].join('\n'))
  const redirect: Readonly<Record<string, string>> = {
    vue: Bun.resolveSync('vue', DIR),
    'vue-i18n': i18nStub,
    '@tooltip/AppTooltip.vue': tooltipStub,
    './ColorSwatchPicker.vue': pickerStub,
    '../composables/lane-solo-audio': Bun.resolveSync('../composables/lane-solo-audio', DIR),
    '../composables/gtrack-render': Bun.resolveSync('../composables/gtrack-render', DIR),
    '../composables/voice-point-params': Bun.resolveSync('../composables/voice-point-params', DIR),
    '../composables/lane-view-bands': Bun.resolveSync('../composables/lane-view-bands', DIR),
  }
  const { descriptor, errors } = parse(readFileSync(SFC_PATH, 'utf8'), { filename: SFC_PATH })
  if (errors.length > 0) throw new Error(`разбор SFC: ${errors.map(String).join('; ')}`)
  const compiled = compileScript(descriptor, { id: 'lnp22', inlineTemplate: true })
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
  const modulePath = join(workDir, 'LaneForm.mjs')
  writeFileSync(modulePath, rewritten)
  component = ((await import(modulePath)) as { default: Component }).default
  return component
}

/** Что отрисованный контрол о себе сказал: тег, класс, подпись, значение и обработчики. */
interface Control {
  readonly tag: string
  readonly cls: string
  readonly label: string
  readonly modelValue: unknown
  readonly disable: boolean
  readonly ariaLabel: string
  readonly update?: (aValue: unknown) => void
  readonly click?: () => void
  readonly options?: readonly { label: string; value: unknown; slot?: string }[]
  /** LNP5.6: тексты подсказок (AppTooltip), отрисованных внутри контрола, в том числе в слотах кнопок q-btn-toggle. */
  readonly tips: string[]
  /** LCL1.2: пикер цвета — цвет, которым свотч закрашен без своего значения, и подпись сброса. */
  readonly shown?: unknown
  readonly resetLabel?: string
}

const QUASAR_TAGS = ['q-checkbox', 'q-toggle', 'q-btn', 'q-btn-toggle'] as const

async function renderForm(aForm: LaneFormSnapshot): Promise<{ controls: Control[]; actions: LanePanelAction[]; html: string }> {
  const LaneForm = await loadLaneForm()
  ;(globalThis as Record<string, unknown>).__lnp22t = translate
  const controls: Control[] = []
  const actions: LanePanelAction[] = []
  ;(globalThis as Record<string, unknown>).__lnpPicker = (a: Record<string, unknown>) => controls.push({
    tag: 'color-swatch-picker',
    cls: String(a.class ?? ''),
    label: '',
    // По ключу, а не `??`: `null` — значение («своего цвета нет»), и `null ?? undefined` его бы потерял.
    modelValue: 'model-value' in a ? a['model-value'] : a.modelValue,
    disable: false,
    ariaLabel: String(a.label ?? ''),
    update: a['onUpdate:modelValue'] as Control['update'],
    tips: [a.tip].filter((aTip): aTip is string => typeof aTip === 'string'),
    shown: a['shown-color'] ?? a.shownColor,
    resetLabel: String(a['reset-label'] ?? a.resetLabel ?? ''),
  })
  const app = createSSRApp(defineComponent({
    setup: () => () => h(LaneForm, { form: aForm, onAction: (a: LanePanelAction) => actions.push(a) }),
  }))
  for (const tag of QUASAR_TAGS) {
    app.component(tag, defineComponent({
      inheritAttrs: false,
      setup(_props, { attrs, slots }) {
        const a = attrs as Record<string, unknown>
        const tips: string[] = []
        provide('lnpTips', tips)
        controls.push({
          tips,
          tag,
          cls: String(a.class ?? ''),
          label: String(a.label ?? ''),
          modelValue: a['model-value'] ?? a.modelValue,
          disable: a.disable === true || a.disable === '',
          ariaLabel: String(a['aria-label'] ?? ''),
          update: a['onUpdate:modelValue'] as Control['update'],
          click: a.onClick as Control['click'],
          options: a.options as Control['options'],
        })
        // Все слоты, не только default: у q-btn-toggle подсказки кнопок — в именованных слотах опций.
        return () => h('span', { class: `stub-${tag} ${String(a.class ?? '')}` }, Object.values(slots).flatMap((aSlot) => aSlot?.() ?? []))
      },
    }))
  }
  app.directive('close-popup', { getSSRProps: () => ({}) })
  const html = await renderToString(app)
  return { controls, actions, html }
}

const FORM: LaneFormSnapshot = {
  laneId: 7,
  modes: ['base', 'volume'],
  voiceNames: ['A', 'Clip'],
  hidden: false,
  soloMode: 'wave',
  soloInline: false,
  graphsShown: true,
  hiddenParts: [],
  curvesShown: true,
  beatBand: false,
  beatBandAvailable: true,
  balanceBand: true,
  clipBand: true,
  clipBandAvailable: true,
  ownModes: [],
  clipStrip: false,
  clipStripAvailable: true,
  audioOnly: false,
  audioView: { clipView: 'capsules', balance: false, keepClipView: 'capsules' },
  soloWaveScale: 'linear',
  color: { own: null, shown: '#64748b' },
  removableVoiceName: 'A',
  voices: [
    { voiceId: 1, label: 'A', type: 'binaural', dotColor: '#f00', ownColor: '#f00', paletteColor: '#67e8f9', inLane: true, muted: false, inMix: true, preparse: false },
    { voiceId: 2, label: 'Clip', type: 'pcm', dotColor: '#0f0', ownColor: null, paletteColor: '#0f0', inLane: true, muted: true, inMix: false, preparse: false },
    { voiceId: 3, label: 'Gen', type: 'binaural', dotColor: '#00f', ownColor: null, paletteColor: '#00f', inLane: false, muted: false, inMix: true, preparse: true },
  ],
}

/** Нажать контрол и вернуть единственное выпущенное действие. */
function fire(aControls: readonly Control[], aActions: LanePanelAction[], aPick: (aC: Control) => boolean, aValue?: unknown): LanePanelAction {
  const control = aControls.find(aPick)
  if (control === undefined) throw new Error('контрол не найден')
  const before = aActions.length
  if (control.update !== undefined) control.update(aValue)
  else if (control.click !== undefined) control.click()
  else throw new Error(`у контрола ${control.cls} нет обработчика`)
  expect(aActions.length - before).toBe(1)
  return aActions[aActions.length - 1]!
}

describe('LNP2.2: LaneForm, вариант panel — каждый контрол → одно действие', () => {
  test('блок «Gnaural расписание»: кривые, режимы, полосы, «Полоса клипов»', async () => {
    const { controls, actions } = await renderForm(FORM)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__head--schedule'), false))
      .toEqual({ kind: 'set-curves-shown', laneId: 7, value: false })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__mode-box') && c.label === ru.audio.gtrackMode_beat, true))
      .toEqual({ kind: 'toggle-mode', laneId: 7, mode: 'beat', on: true })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__mode-box') && c.label === ru.audio.gtrackMode_base, false))
      .toEqual({ kind: 'toggle-mode', laneId: 7, mode: 'base', on: false })
    // Полоса биений — на строке «Базы» (режим включён — активна); у «Громкости» — баланс и «Клипы».
    expect(controls.find((c) => c.cls.includes('lane-view__band--beat'))!.disable).toBe(false)
    // Режим снят — его полоса инертна.
    const noBase = await renderForm({ ...FORM, modes: ['volume'] })
    expect(noBase.controls.find((c) => c.cls.includes('lane-view__band--beat'))!.disable).toBe(true)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__band--balance'), false))
      .toEqual({ kind: 'set-balance-band', laneId: 7, value: false })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__band--clips'), false))
      .toEqual({ kind: 'set-clip-band', laneId: 7, value: false })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__band--beat'), true))
      .toEqual({ kind: 'set-beat-band', laneId: 7, value: true })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__clip-strip'), true))
      .toEqual({ kind: 'set-clip-strip', laneId: 7, value: true })
  })

  test('блок «Аудио-графики»: флажок, чипы, размещение', async () => {
    const { controls, actions } = await renderForm(FORM)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__head--audio'), false))
      .toEqual({ kind: 'set-graphs-shown', laneId: 7, value: false })
    const chips = controls.filter((c) => c.cls.includes('lane-view__chip'))
    expect(chips.map((c) => c.label)).toEqual([ru.audio.gtrackSoloWave, ru.audio.gtrackSoloSpectrum, ru.audio.gtrackSoloOverlay])
    expect(fire(chips, actions, (c) => c.label === ru.audio.gtrackSoloWave)).toEqual({ kind: 'toggle-solo-part', laneId: 7, part: 'wave', on: false })
    expect(fire(chips, actions, (c) => c.label === ru.audio.gtrackSoloSpectrum)).toEqual({ kind: 'toggle-solo-part', laneId: 7, part: 'spectrum', on: true })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__placement'), true))
      .toEqual({ kind: 'set-solo-inline', laneId: 7, value: true })
  })

  test('блок «Голоса»: состав, mute, микс, preparse — свойства голоса с явным значением', async () => {
    const { controls, actions, html } = await renderForm(FORM)
    expect(html).toContain('data-lane-form-voices')
    const boxes = controls.filter((c) => c.cls.includes('lane-form__voice-box'))
    expect(boxes.map((c) => c.modelValue)).toEqual([true, true, false])
    expect(fire(boxes, actions, (c) => c === boxes[2], true)).toEqual({ kind: 'set-lane-voice', laneId: 7, voiceId: 3, inLane: true })
    expect(fire(boxes, actions, (c) => c === boxes[0], false)).toEqual({ kind: 'set-lane-voice', laneId: 7, voiceId: 1, inLane: false })
    const mutes = controls.filter((c) => c.cls.includes('lane-form__voice-mute'))
    expect(fire(mutes, actions, (c) => c === mutes[0])).toEqual({ kind: 'set-voice-muted', voiceId: 1, muted: true })
    expect(fire(mutes, actions, (c) => c === mutes[1])).toEqual({ kind: 'set-voice-muted', voiceId: 2, muted: false })
    const mixes = controls.filter((c) => c.cls.includes('lane-form__voice-mix'))
    expect(fire(mixes, actions, (c) => c === mixes[1])).toEqual({ kind: 'set-voice-in-mix', voiceId: 2, inMix: true })
    expect(fire(controls, actions, (c) => c.ariaLabel === ru.audio.gtrackFix)).toEqual({ kind: 'fix-preparse', voiceId: 3 })
  })

  test('разрушающий блок: «Удалить голос» и «Удалить дорожку»', async () => {
    const { controls, actions } = await renderForm(FORM)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__remove-voice'))).toEqual({ kind: 'remove-voice', laneId: 7 })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-form__remove-lane'))).toEqual({ kind: 'remove-lane', laneId: 7 })
  })
})

// LNP5.3 (LNP-D24, владелец п. 15: «для PCM голосов настройки избыточны»): аудиоформа — один график клипов. Заменяет
// раскладку LNP3.9 (группы «Клипы»/«Уровни», флажок блока, «Показывать клипы», «Капсулы на громкости», «Полоса клипов»).
describe('LNP5.3 (LNP-D24): форма аудиополосы — один график клипов', () => {
  const AUDIO: LaneFormSnapshot = {
    ...FORM, modes: ['volume'], voiceNames: ['Clip'], audioOnly: true, balanceBand: false,
    audioView: { clipView: 'capsules', balance: false, keepClipView: 'capsules' },
  }
  const modeLabels = (aControls: readonly Control[]): string[] =>
    aControls.filter((c) => c.cls.includes('lane-view__mode-box')).map((c) => c.label)
  const clipViewToggle = (aControls: readonly Control[]): Control | undefined =>
    aControls.find((c) => c.tag === 'q-btn-toggle' && c.cls.includes('lane-form__clip-view'))

  test('состав: «Клипы» Блоки | Капсулы | Скрыть, «Баланс», одна «Полоса баланса»; лишнего нет', async () => {
    const { controls, html } = await renderForm(AUDIO)
    const toggle = clipViewToggle(controls)
    expect(toggle).toBeDefined()
    expect(toggle!.options!.map((o) => [o.label, o.value])).toEqual([
      [ru.audio.gtrackClipViewBlocks, 'blocks'],
      [ru.audio.gtrackClipViewCapsules, 'capsules'],
      [ru.audio.gtrackClipViewHidden, 'hidden'],
    ])
    expect(toggle!.modelValue).toBe('capsules')
    expect(html).toContain(ru.audio.gtrackAudioClipsGroup)
    expect(modeLabels(controls)).toEqual([ru.audio.gtrackMode_balance])
    expect(controls.filter((c) => c.cls.includes('lane-view__band--balance')).length).toBe(1)
    // Нет флажка блока «Gnaural расписание», «Показывать клипы», «Капсул на громкости», «Полосы клипов», частотных строк.
    expect(controls.some((c) => c.cls.includes('lane-view__head--schedule'))).toBe(false)
    expect(controls.some((c) => c.label === ru.audio.gtrackScheduleGraphs)).toBe(false)
    expect(controls.some((c) => c.cls.includes('lane-view__band--clips'))).toBe(false)
    expect(controls.some((c) => c.cls.includes('lane-view__clip-strip'))).toBe(false)
    expect(controls.some((c) => c.cls.includes('lane-view__band--beat'))).toBe(false)
    expect(html).not.toContain('data-lane-form-group="levels"')
    // Обычная форма — прежняя: флажок блока на месте.
    const regular = await renderForm(FORM)
    expect(regular.controls.filter((c) => c.cls.includes('lane-view__head--schedule')).length).toBe(1)
    expect(clipViewToggle(regular.controls)).toBeUndefined()
  })

  test('каждый жест → одно действие set-audio-view с ПОЛНЫМ видом; «Полоса баланса» — прежнее действие', async () => {
    const { controls, actions } = await renderForm(AUDIO)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-form__clip-view'), 'blocks'))
      .toEqual({ kind: 'set-audio-view', laneId: 7, view: { clipView: 'blocks', balance: false } })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__mode-box') && c.label === ru.audio.gtrackMode_balance, true))
      .toEqual({ kind: 'set-audio-view', laneId: 7, view: { clipView: 'capsules', balance: true } })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__band--balance'), true))
      .toEqual({ kind: 'set-balance-band', laneId: 7, value: true })
  })

  test('«Полоса баланса» инертна при «Скрыть»; состояние не из трёх — ни одна кнопка, «Баланс» несёт ближайший вид', async () => {
    const hidden = await renderForm({ ...AUDIO, modes: ['balance'], audioView: { clipView: 'hidden', balance: true, keepClipView: 'hidden' } })
    expect(hidden.controls.find((c) => c.cls.includes('lane-view__band--balance'))!.disable).toBe(true)
    expect(clipViewToggle(hidden.controls)!.modelValue).toBe('hidden')
    const blocks = await renderForm({ ...AUDIO, modes: ['clips'], audioView: { clipView: 'blocks', balance: false, keepClipView: 'blocks' } })
    expect(blocks.controls.find((c) => c.cls.includes('lane-view__band--balance'))!.disable).toBe(false)
    const mixed = await renderForm({ ...AUDIO, modes: ['clips', 'volume'], audioView: { clipView: null, balance: false, keepClipView: 'blocks' } })
    // заглушка читает `model-value ?? modelValue` — null приходит как undefined: ни одно значение кнопки не совпало
    expect(clipViewToggle(mixed.controls)!.modelValue ?? null).toBeNull()
    expect(fire(mixed.controls, mixed.actions, (c) => c.cls.includes('lane-view__mode-box') && c.label === ru.audio.gtrackMode_balance, true))
      .toEqual({ kind: 'set-audio-view', laneId: 7, view: { clipView: 'blocks', balance: true } })
  })

  test('включённый раньше частотный режим остаётся строкой — его можно снять', async () => {
    const { controls, actions, html } = await renderForm({ ...AUDIO, modes: ['base', 'volume'] })
    expect(modeLabels(controls)).toContain(ru.audio.gtrackMode_base)
    expect(modeLabels(controls)).not.toContain(ru.audio.gtrackMode_beat)
    expect(html).toContain(ru.audio.gtrackAudioNoFrequency)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-view__mode-box') && c.label === ru.audio.gtrackMode_base, false))
      .toEqual({ kind: 'toggle-mode', laneId: 7, mode: 'base', on: false })
  })
})

// LNP5.5 (LNP-D25, владелец п. 16.1: «Для графика волны нужен переключатель в каких единицах отображать»).
describe('LNP5.5 (LNP-D25): шкала волны в блоке «Аудио-графики»', () => {
  const scaleToggle = (aControls: readonly Control[]): Control | undefined =>
    aControls.find((c) => c.tag === 'q-btn-toggle' && c.cls.includes('lane-form__wave-scale'))

  test('строка есть, когда настроена волна («Волна», «Волна+Спектр»), в обеих формах; подпись и кнопки — как у общей волны', async () => {
    for (const soloMode of ['wave', 'both', 'overlay'] as const) {
      const { controls, html } = await renderForm({ ...FORM, soloMode })
      const toggle = scaleToggle(controls)
      expect(toggle).toBeDefined()
      expect(toggle!.options!.map((o) => [o.label, o.value])).toEqual([['lin', 'linear'], ['dB', 'db']])
      expect(toggle!.modelValue).toBe('linear')
      expect(html).toContain(ru.audio.waveformScale)
    }
    const audio = await renderForm({ ...FORM, soloMode: 'wave', audioOnly: true, soloWaveScale: 'db' })
    expect(scaleToggle(audio.controls)!.modelValue).toBe('db')
  })

  test('без волны («Спектр», выкл) строки нет', async () => {
    for (const soloMode of ['spectrum', 'off'] as const) {
      expect(scaleToggle((await renderForm({ ...FORM, soloMode })).controls)).toBeUndefined()
    }
  })

  test('жест → одно действие set-solo-wave-scale с явным значением', async () => {
    const { controls, actions } = await renderForm({ ...FORM, soloMode: 'wave' })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-form__wave-scale'), 'db'))
      .toEqual({ kind: 'set-solo-wave-scale', laneId: 7, value: 'db' })
  })
})

// LNP5.6 (LNP-D26, владелец п. 16.2: «В блоке настроек КЛИПЫ и Аудио-графики нужны коротокие подсказки о том, что это
// такое прямо на форме настроек и хинты с подсказками к кажому конролу в этих панелях»).
describe('LNP5.6 (LNP-D26): пояснения на форме и подсказки к контролам «Клипов» и «Аудио-графиков»', () => {
  // Ключи берутся строкой, в том числе новые: отсутствующий ключ — undefined, и toStrictEqual это заметит.
  const a = ru.audio as unknown as Record<string, string>
  const AUDIO: LaneFormSnapshot = {
    ...FORM, modes: ['volume'], voiceNames: ['Clip'], audioOnly: true, soloMode: 'wave',
    audioView: { clipView: 'capsules', balance: false, keepClipView: 'capsules' },
  }
  const one = (aControls: readonly Control[], aPick: (aC: Control) => boolean): Control => {
    const found = aControls.filter(aPick)
    expect(found.length).toBe(1)
    return found[0]!
  }

  const esc = (aText: string): string => aText.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  test('пояснение под «Клипами» аудиоформы и под «Аудио-графиками» — текстом на форме', async () => {
    const audio = await renderForm(AUDIO)
    expect(a.gtrackClipsAbout).toBeString()
    expect(audio.html).toMatch(new RegExp(`data-lane-form-about="clips"[^>]*>${esc(a.gtrackClipsAbout!)}<`, 'u'))
    expect(audio.html).toMatch(new RegExp(`data-lane-form-about="audio"[^>]*>${esc(a.gtrackSoloHint!)}<`, 'u'))
    const regular = await renderForm({ ...FORM, soloMode: 'wave' })
    expect(regular.html).not.toContain('data-lane-form-about="clips"')
    expect(regular.html).toContain('data-lane-form-about="audio"')
  })

  test('«Клипы»: подсказка у каждой кнопки вида, у «Баланса» и «Полосы баланса»', async () => {
    const { controls } = await renderForm(AUDIO)
    expect(one(controls, (c) => c.cls.includes('lane-form__clip-view')).tips)
      .toStrictEqual([a.gtrackClipViewBlocksTip, a.gtrackClipViewCapsulesTip, a.gtrackClipViewHiddenTip])
    expect(one(controls, (c) => c.cls.includes('lane-view__mode-box') && c.label === a.gtrackMode_balance).tips).toStrictEqual([a.gtrackAudioBalanceTip])
    expect(one(controls, (c) => c.cls.includes('lane-view__band--balance')).tips).toStrictEqual([a.gtrackBalanceBandTip])
  })

  test('«Аудио-графики»: подсказка у флажка, каждого чипа, кнопок шкалы и размещения (в обеих формах)', async () => {
    for (const form of [AUDIO, { ...FORM, soloMode: 'wave' as const }]) {
      const { controls } = await renderForm(form)
      expect(one(controls, (c) => c.cls.includes('lane-view__head--audio')).tips).toStrictEqual([a.gtrackAudioGraphsTip])
      expect(controls.filter((c) => c.cls.includes('lane-view__chip')).map((c) => c.tips))
        .toStrictEqual([[a.gtrackSoloWaveTip], [a.gtrackSoloSpectrumTip], [a.gtrackSoloOverlayTip]])
      expect(one(controls, (c) => c.cls.includes('lane-form__wave-scale')).tips).toStrictEqual([a.gtrackWaveScaleLinTip, a.gtrackWaveScaleDbTip])
      expect(one(controls, (c) => c.cls.includes('lane-view__placement')).tips).toStrictEqual([a.gtrackSoloSublaneTip, a.gtrackSoloUnderTip])
    }
  })

  test('тексты подсказок не пустые и есть в обеих локалях', () => {
    const KEYS = ['gtrackClipsAbout', 'gtrackClipViewBlocksTip', 'gtrackClipViewCapsulesTip', 'gtrackClipViewHiddenTip',
      'gtrackAudioBalanceTip', 'gtrackBalanceBandTip', 'gtrackAudioGraphsTip', 'gtrackSoloWaveTip', 'gtrackSoloSpectrumTip',
      'gtrackSoloOverlayTip', 'gtrackWaveScaleLinTip', 'gtrackWaveScaleDbTip', 'gtrackSoloSublaneTip', 'gtrackSoloUnderTip']
    const en = (JSON.parse(readFileSync(resolve(DIR, '..', 'i18n', 'en.json'), 'utf8')) as { audio: Record<string, string> }).audio
    for (const key of KEYS) {
      expect(`${key}=${typeof a[key]}`).toBe(`${key}=string`)
      expect(a[key]!.length).toBeGreaterThan(10)
      expect(`${key}=${typeof en[key]}`).toBe(`${key}=string`)
    }
  })
})

// LCL1.2 (план lane-color, LCL-D3; владелец: «Нужно добавить возможность изменить цвет в панель настроек полосы»).
describe('LCL1.2 (LCL-D3): строка «Цвет полосы»', () => {
  const a = ru.audio as unknown as Record<string, string>
  const AUDIO: LaneFormSnapshot = { ...FORM, modes: ['volume'], voiceNames: ['Clip'], audioOnly: true }
  const pickers = (aControls: readonly Control[]): Control[] =>
    aControls.filter((c) => c.tag === 'color-swatch-picker' && c.cls.includes('lane-form__color-picker'))

  test('в обычной и в аудиоформе — один пикер: значение — свой цвет, свотч без него — цвет полоски; подпись, подсказка, сброс', async () => {
    for (const form of [FORM, AUDIO]) {
      const { controls, html } = await renderForm(form)
      const found = pickers(controls)
      expect(found.length).toBe(1)
      expect(found[0]!.modelValue).toBeNull()
      expect(found[0]!.shown).toBe('#64748b')
      expect(found[0]!.ariaLabel).toBe(String(a.gtrackLaneColor))
      expect(found[0]!.tips).toStrictEqual([a.gtrackLaneColorTip])
      expect(found[0]!.resetLabel).toBe(String(a.gtrackLaneColorReset))
      expect(html).toContain(String(a.gtrackLaneColor))
    }
    const own = pickers((await renderForm({ ...FORM, color: { own: '#123456', shown: '#123456' } })).controls)[0]!
    expect([own.modelValue, own.shown]).toStrictEqual(['#123456', '#123456'])
  })

  test('выбор → одно действие set-lane-color с явным значением; сброс → color: null', async () => {
    const { controls, actions } = await renderForm(FORM)
    expect(fire(controls, actions, (c) => c.cls.includes('lane-form__color-picker'), '#abcdef'))
      .toStrictEqual({ kind: 'set-lane-color', laneId: 7, color: '#abcdef' })
    expect(fire(controls, actions, (c) => c.cls.includes('lane-form__color-picker'), null))
      .toStrictEqual({ kind: 'set-lane-color', laneId: 7, color: null })
  })
})

// LCL1.3 (LCL-D4, LCL-D6; владелец: «Цветная точка у голоса в форме полосы становится кнопкой — тот же пикер, что в диалоге
// создания голоса»).
// LCL1.7 (LCL-D9; владелец, п. 3: «Кружок с выбором цвета перенеси влево, а на его месте сделай кнопку-крестик для закрыти
// япанели настроек»).
describe('LCL1.7 (LCL-D9): строка цвета — кружок слева, крестик закрытия панели справа', () => {
  const a = ru.audio as unknown as Record<string, string>
  const AUDIO: LaneFormSnapshot = { ...FORM, modes: ['volume'], voiceNames: ['Clip'], audioOnly: true }

  test('в обеих формах порядок строки: кружок → подпись «Цвет полосы» → крестик', async () => {
    for (const form of [FORM, AUDIO]) {
      const { html } = await renderForm(form)
      const row = html.slice(html.indexOf('data-lane-form-color'))
      const swatch = row.indexOf('lane-form__color-picker')
      const label = row.indexOf(String(a.gtrackLaneColor))
      const close = row.indexOf('lane-form__close')
      expect([swatch >= 0, label > swatch, close > label]).toStrictEqual([true, true, true])
    }
  })

  // LCL1.9 (LCL-D10; владелец, п. 4: «Крестик должен закрывать только панель натроек полосы/голоса, а не всю большую
  // панель"Параметры полос"»): крестик снимает выбор строки — форма уходит, панель остаётся.
  test('крестик: подпись и подсказка «Закрыть настройки полосы», нажатие → одно действие select с null (не закрытие панели)', async () => {
    const { controls, actions } = await renderForm(FORM)
    const close = controls.filter((c) => c.tag === 'q-btn' && c.cls.includes('lane-form__close'))
    expect(close.length).toBe(1)
    expect(close[0]!.ariaLabel).toBe(String(a.gtrackCloseLaneForm))
    expect(close[0]!.tips).toStrictEqual([a.gtrackCloseLaneForm])
    expect(fire(controls, actions, (c) => c === close[0])).toStrictEqual({ kind: 'select', selection: null })
  })
})

describe('LCL1.3 (LCL-D4, LCL-D6): точка голоса — пикер', () => {
  const a = ru.audio as unknown as Record<string, string>
  const dots = (aControls: readonly Control[]): Control[] =>
    aControls.filter((c) => c.tag === 'color-swatch-picker' && c.cls.includes('lane-form__voice-color'))

  test('у каждой строки голоса — пикер: значение — свой цвет голоса, свотч без него — цвет точки; подпись и подсказка', async () => {
    const { controls } = await renderForm(FORM)
    const found = dots(controls)
    expect(found.map((c) => [c.modelValue, c.shown])).toStrictEqual([['#f00', '#f00'], [null, '#0f0'], [null, '#00f']])
    for (const c of found) {
      expect(c.ariaLabel).toBe(String(a.gtrackVoiceColor))
      expect(c.tips).toStrictEqual([a.gtrackVoiceColorTip])
      expect(c.resetLabel).toBe(String(a.gtrackVoiceColorReset))
    }
  })

  test('выбор → одно set-voice-color с цветом; сброс → цвет палитры по индексу голоса, не null (LCL-D6)', async () => {
    const { controls, actions } = await renderForm(FORM)
    const at = (aIndex: number) => (c: Control) => c === dots(controls)[aIndex]
    expect(fire(controls, actions, at(1), '#abcdef')).toStrictEqual({ kind: 'set-voice-color', voiceId: 2, color: '#abcdef' })
    expect(fire(controls, actions, at(0), null)).toStrictEqual({ kind: 'set-voice-color', voiceId: 1, color: '#67e8f9' })
  })
})

describe('LNP2.2: LaneForm — разрушающий блок', () => {
  test('«Удалить дорожку» есть и без адресата «Удалить голос»', async () => {
    const noVoice = await renderForm({ ...FORM, removableVoiceName: null })
    expect(noVoice.html).toContain('lane-view__block--voice')
    expect(noVoice.controls.some((c) => c.cls.includes('lane-view__remove-voice'))).toBe(false)
    expect(noVoice.controls.some((c) => c.cls.includes('lane-form__remove-lane'))).toBe(true)
  })
})
