// ЗАМОК LNP5.3 (план lane-panel, LNP-D24, владелец п. 15): правила аудиополосы — признак, что видно в форме, применение
// вида одной правкой и «Клипы» полосе, которая стала аудиополосой без видимых клипов.
import { describe, expect, test } from 'bun:test'

import type { GTrackMode } from './gtrack-render'
import {
  applyLaneAudioView,
  giveClipsToNewAudioLanes,
  laneAudioViewOf,
  laneIsAudioOnly,
  laneModesShowClips,
  type LaneAudioViewFields,
} from './lane-audio-view'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const PCM = { typeIndex: PCM_TYPE_INDEX }
const BINAURAL = { typeIndex: voiceTypeIndexByName('binaural') }

describe('laneIsAudioOnly / laneModesShowClips', () => {
  test('аудиополоса — есть голоса и все PCM; пустая и смешанная — нет', () => {
    expect(laneIsAudioOnly([PCM])).toBeTrue()
    expect(laneIsAudioOnly([PCM, PCM])).toBeTrue()
    expect(laneIsAudioOnly([PCM, BINAURAL])).toBeFalse()
    expect(laneIsAudioOnly([BINAURAL])).toBeFalse()
    expect(laneIsAudioOnly([])).toBeFalse()
  })
  test('клипы видны в «Клипах» и в «Громкости» с капсулами', () => {
    expect(laneModesShowClips(['clips'], false)).toBeTrue()
    expect(laneModesShowClips(['volume'], true)).toBeTrue()
    expect(laneModesShowClips(['volume'], false)).toBeFalse()
    expect(laneModesShowClips(['base', 'beat', 'balance'], true)).toBeFalse()
  })
})

describe('laneAudioViewOf — форма показывает то, что видно', () => {
  const cases: [GTrackMode[], boolean, boolean, ReturnType<typeof laneAudioViewOf>][] = [
    [['clips'], true, false, { clipView: 'blocks', balance: false, keepClipView: 'blocks' }],
    [['clips', 'balance'], true, false, { clipView: 'blocks', balance: true, keepClipView: 'blocks' }],
    [['volume'], true, false, { clipView: 'capsules', balance: false, keepClipView: 'capsules' }],
    [['balance'], true, false, { clipView: 'hidden', balance: true, keepClipView: 'hidden' }],
    [['base', 'beat'], true, false, { clipView: 'hidden', balance: false, keepClipView: 'hidden' }],
    // кривые спрятаны флажком прежней формы — видно «Скрыть», баланс снят
    [['clips', 'balance'], true, true, { clipView: 'hidden', balance: false, keepClipView: 'hidden' }],
    // не из трёх: оба режима, «Громкость» без капсул — ни одна кнопка не горит; жест «Баланса» несёт ближайший вид
    [['clips', 'volume'], true, false, { clipView: null, balance: false, keepClipView: 'blocks' }],
    [['volume', 'balance'], false, false, { clipView: null, balance: true, keepClipView: 'capsules' }],
  ]
  for (const [modes, clipBand, hidden, expected] of cases) {
    test(`${modes.join('+')} capsules=${clipBand} hidden=${hidden} → ${expected.clipView}/${expected.balance}/${expected.keepClipView}`, () => {
      expect(laneAudioViewOf(modes, clipBand, hidden)).toEqual(expected)
    })
  }
})

describe('applyLaneAudioView — одна правка: режимы, капсулы, видимость кривых', () => {
  const lane = (aOver: Partial<LaneAudioViewFields> = {}): LaneAudioViewFields & { id: number } => ({ id: 7, modes: ['volume'], ...aOver })

  test('«Блоки» — «Клипы» без «Громкости», баланс по выбору', () => {
    expect(applyLaneAudioView(lane(), { clipView: 'blocks', balance: false })).toEqual({ id: 7, modes: ['clips'], curvesHidden: false })
    expect(applyLaneAudioView(lane({ modes: ['clips', 'volume'] }), { clipView: 'blocks', balance: true }).modes).toEqual(['clips', 'balance'])
  })
  test('«Капсулы» — «Громкость» без «Клипов»; явный отказ от капсул снимается, отсутствие поля остаётся отсутствием', () => {
    expect(applyLaneAudioView(lane({ modes: ['clips'] }), { clipView: 'capsules', balance: false })).toEqual({ id: 7, modes: ['volume'], curvesHidden: false })
    expect(applyLaneAudioView(lane({ modes: ['clips'], clipBand: false }), { clipView: 'capsules', balance: false }).clipBand).toBeTrue()
    expect('clipBand' in applyLaneAudioView(lane({ modes: ['clips'] }), { clipView: 'capsules', balance: false })).toBeFalse()
  })
  test('«Скрыть» с балансом — остаётся только баланс', () => {
    expect(applyLaneAudioView(lane({ modes: ['clips', 'balance'] }), { clipView: 'hidden', balance: true })).toEqual({ id: 7, modes: ['balance'], curvesHidden: false })
  })
  test('«Скрыть» без баланса — режимы не трогаются (полоса без режимов ушла бы из стека), кривые прячутся', () => {
    expect(applyLaneAudioView(lane({ modes: ['clips', 'balance'] }), { clipView: 'hidden', balance: false })).toEqual({ id: 7, modes: ['clips', 'balance'], curvesHidden: true })
  })
  test('любой показ возвращает спрятанные кривые', () => {
    expect(applyLaneAudioView(lane({ modes: ['clips'], curvesHidden: true }), { clipView: 'hidden', balance: true })).toEqual({ id: 7, modes: ['balance'], curvesHidden: false })
    expect(applyLaneAudioView(lane({ modes: ['clips'], curvesHidden: true }), { clipView: 'blocks', balance: false }).curvesHidden).toBeFalse()
  })
  test('включённый раньше частотный режим остаётся (его строка в форме — чтобы снять)', () => {
    expect(applyLaneAudioView(lane({ modes: ['base', 'beat', 'volume'] }), { clipView: 'blocks', balance: false }).modes).toEqual(['base', 'beat', 'clips'])
  })
})

describe('giveClipsToNewAudioLanes — стала аудиополосой без видимых клипов → «Клипы»', () => {
  type L = { readonly id: number; readonly modes: readonly GTrackMode[] }
  const now = (aMap: Record<number, [boolean, boolean]>) => (aL: L) => ({ audioOnly: aMap[aL.id]![0], clipsShown: aMap[aL.id]![1] })

  test('была смешанной, стала аудио, клипов не видно — «Клипы» в каноническом порядке режимов', () => {
    const out = giveClipsToNewAudioLanes<L>([{ id: 1, modes: ['base', 'beat'] }], new Map([[1, false]]), now({ 1: [true, false] }))
    expect(out[0]!.modes).toEqual(['base', 'beat', 'clips'])
  })
  test('клипы уже видны (капсулы «Громкости») — та же полоса', () => {
    const l: L = { id: 1, modes: ['base', 'volume'] }
    expect(giveClipsToNewAudioLanes<L>([l], new Map([[1, false]]), now({ 1: [true, true] }))[0]).toBe(l)
  })
  test('была аудиополосой и раньше — не трогается (выбор «Скрыть» владельца не отменяется)', () => {
    const l: L = { id: 1, modes: ['balance'] }
    expect(giveClipsToNewAudioLanes<L>([l], new Map([[1, true]]), now({ 1: [true, false] }))[0]).toBe(l)
  })
  test('после смены не аудиополоса — не трогается', () => {
    const l: L = { id: 1, modes: ['base'] }
    expect(giveClipsToNewAudioLanes<L>([l], new Map([[1, false]]), now({ 1: [false, false] }))[0]).toBe(l)
  })
  test('полосы до смены не было (воссоздана журналом) или у неё нет режимов — не трогается', () => {
    const fresh: L = { id: 2, modes: ['base'] }
    const empty: L = { id: 1, modes: [] }
    const out = giveClipsToNewAudioLanes<L>([empty, fresh], new Map([[1, false]]), now({ 1: [true, false], 2: [true, false] }))
    expect(out[0]).toBe(empty)
    expect(out[1]).toBe(fresh)
  })
})
