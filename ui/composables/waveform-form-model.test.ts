// ЗАМОК LNP4.1 (план lane-panel, LNP-D8, LNP-D9): ФОРМА «ПАРАМЕТРЫ ВОЛНЫ» — ПРАВИЛА И РЕГИСТРАТОР.
//
// Что запирается — прежние правила диалога TracksPanel, перенесённые в модель без изменения:
//   * «Оба канала» — своя группа (WS-D9): показ и запись не трогают каналы; канал — своё значение;
//   * моно (файл с одним каналом, соло-волна полосы) — один пункт «Моно», это группа канала 0 (WS-D4), связи нет;
//   * связь включена — «Левый»/«Правый» заперты; выключена — контролы «Оба канала» инертны (WS-D3);
//   * запертая или исчезнувшая область — назад на «Оба канала» (R4);
//   * каждое действие пишет ровно одну группу ровно одним полем; область переразрешается по ТЕКУЩЕМУ стерео хозяина;
//   * снимок и действия переживают JSON (мост отсоединённого окна, PW-D11);
//   * регистратор отдаёт снимок и применяет действие у АКТИВНОЙ вкладки (значения — у вкладки, замер LNP4.1).
import { afterEach, describe, expect, test } from 'bun:test'
import { ref } from 'vue'

import {
  activeWaveformFormSnapshot,
  applyWaveformFormActionToActiveHost,
  registerWaveformFormHost,
  resetWaveformFormHostsForTests,
} from './waveform-form-host'
import {
  applyWaveformFormAction,
  coerceWaveformScope,
  groupForScope,
  scopeControlsDisabled,
  styleForScope,
  waveformScopeItems,
  type WaveformFormAction,
  type WaveformFormSnapshot,
  type WaveformScope,
  type WaveformStyle,
} from './waveform-form-model'

const STEREO: WaveformFormSnapshot = {
  stereo: true,
  linkChannels: true,
  both: { scale: 'db', color: '#bbbbbb', opacity: 0.5 },
  channel0: { scale: 'linear', color: '#000000', opacity: 0.55 },
  channel1: { scale: 'linear', color: '#111111', opacity: 0.7 },
  opacityShown: false,
}
const MONO: WaveformFormSnapshot = { ...STEREO, stereo: false }

describe('LNP4.1: правила формы волны', () => {
  test('показ: «Оба» — своя группа у стерео; у моно любая область — канал 0', () => {
    expect(styleForScope(STEREO, 'both')).toEqual(STEREO.both)
    expect(styleForScope(STEREO, 0)).toEqual(STEREO.channel0)
    expect(styleForScope(STEREO, 1)).toEqual(STEREO.channel1)
    expect(styleForScope(MONO, 'both')).toEqual(MONO.channel0)
    expect(styleForScope(MONO, 1)).toEqual(MONO.channel0)
    expect([groupForScope(true, 'both'), groupForScope(true, 1), groupForScope(false, 'both'), groupForScope(false, 1)])
      .toEqual(['both', 1, 0, 0])
  })

  test('пункты области: моно — один «Моно»; стерео со связью — каналы заперты, без связи — открыты', () => {
    expect(waveformScopeItems(MONO)).toEqual([{ scope: 'both', labelKey: 'audio.waveformChannelMono', disable: false }])
    expect(waveformScopeItems(STEREO).map((aI) => [aI.scope, aI.labelKey, aI.disable])).toEqual([
      ['both', 'audio.waveformChannelsBoth', false],
      [0, 'audio.waveformChannelsLeft', true],
      [1, 'audio.waveformChannelsRight', true],
    ])
    expect(waveformScopeItems({ ...STEREO, linkChannels: false }).every((aI) => !aI.disable)).toBe(true)
  })

  test('инертность: только «Оба канала» стерео без связи', () => {
    const unlinked = { ...STEREO, linkChannels: false }
    expect(scopeControlsDisabled(unlinked, 'both')).toBe(true)
    expect(scopeControlsDisabled(unlinked, 0)).toBe(false)
    expect(scopeControlsDisabled(STEREO, 'both')).toBe(false)
    expect(scopeControlsDisabled({ ...MONO, linkChannels: false }, 'both')).toBe(false)
  })

  test('R4: запертая или исчезнувшая область — назад на «Оба канала»', () => {
    const unlinked = { ...STEREO, linkChannels: false }
    expect(coerceWaveformScope(unlinked, 1)).toBe(1)
    expect(coerceWaveformScope(STEREO, 1)).toBe('both')
    expect(coerceWaveformScope({ ...MONO, linkChannels: false }, 0)).toBe('both')
    expect(coerceWaveformScope(STEREO, 'both')).toBe('both')
  })

  test('действие → одна запись одной группы одним полем; область — по текущему стерео хозяина', () => {
    const writes: [WaveformScope, Partial<WaveformStyle>][] = []
    const links: boolean[] = []
    const ctx = (aStereo: boolean) => ({
      stereo: aStereo,
      writeGroup: (aGroup: WaveformScope, aPatch: Partial<WaveformStyle>) => { writes.push([aGroup, aPatch]) },
      setLinkChannels: (aValue: boolean) => { links.push(aValue) },
    })
    applyWaveformFormAction({ kind: 'set-scale', scope: 'both', value: 'db' }, ctx(true))
    applyWaveformFormAction({ kind: 'set-color', scope: 1, value: '#123456' }, ctx(true))
    applyWaveformFormAction({ kind: 'set-opacity', scope: 0, value: 0.3 }, ctx(true))
    // Действие пришло из окна, где было стерео, а файл уже моно: пишется канал 0, а не «Оба».
    applyWaveformFormAction({ kind: 'set-scale', scope: 'both', value: 'linear' }, ctx(false))
    applyWaveformFormAction({ kind: 'set-link', value: false }, ctx(true))
    expect(writes).toEqual([['both', { scale: 'db' }], [1, { color: '#123456' }], [0, { opacity: 0.3 }], [0, { scale: 'linear' }]])
    expect(links).toEqual([false])
    // Хозяин без каналов (соло-волна полосы) — связь просто некуда писать.
    expect(() => applyWaveformFormAction({ kind: 'set-link', value: true }, { stereo: false, writeGroup: () => undefined })).not.toThrow()
  })

  test('снимок и действия переживают JSON', () => {
    expect(JSON.parse(JSON.stringify(STEREO))).toEqual(STEREO)
    const actions: WaveformFormAction[] = [
      { kind: 'set-scale', scope: 'both', value: 'db' },
      { kind: 'set-color', scope: 0, value: '#abcdef' },
      { kind: 'set-opacity', scope: 1, value: 0.25 },
      { kind: 'set-link', value: true },
    ]
    expect(JSON.parse(JSON.stringify(actions))).toEqual(actions)
  })
})

describe('LNP4.1: регистратор формы общей волны', () => {
  afterEach(() => resetWaveformFormHostsForTests())

  test('снимок и действие — у активной вкладки; нет активной — снимка нет, действие ничего не делает', () => {
    const activeTab = ref<'a' | 'b' | null>('a')
    const written: string[] = []
    const host = (aName: 'a' | 'b', aSnapshot: WaveformFormSnapshot) => ({
      snapshot: () => aSnapshot,
      ctx: () => ({ stereo: true, writeGroup: (aGroup: WaveformScope) => { written.push(`${aName}:${String(aGroup)}`) } }),
    })
    const offA = registerWaveformFormHost(host('a', STEREO), () => activeTab.value === 'a')
    registerWaveformFormHost(host('b', MONO), () => activeTab.value === 'b')
    expect(activeWaveformFormSnapshot.value).toEqual(STEREO)
    applyWaveformFormActionToActiveHost({ kind: 'set-scale', scope: 1, value: 'db' })
    activeTab.value = 'b'
    expect(activeWaveformFormSnapshot.value).toEqual(MONO)
    applyWaveformFormActionToActiveHost({ kind: 'set-scale', scope: 'both', value: 'db' })
    activeTab.value = null
    expect(activeWaveformFormSnapshot.value).toBeNull()
    applyWaveformFormActionToActiveHost({ kind: 'set-scale', scope: 0, value: 'db' })
    expect(written).toEqual(['a:1', 'b:both'])
    // Отписка убирает вкладку.
    activeTab.value = 'a'
    offA()
    expect(activeWaveformFormSnapshot.value).toBeNull()
  })
})
