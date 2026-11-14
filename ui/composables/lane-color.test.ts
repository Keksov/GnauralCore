// ЗАМОК LCL1.1 (план lane-color, LCL-D1, LCL-D2): СВОЙ ЦВЕТ ПОЛОСЫ.
//
// Что запирается:
//   * правило (одно, в gtrack-voice-color.ts): свой цвет полосы по форме — он; не задан или не по форме — как до
//     LCL1.1: одноголосая — цвет голоса, многоголосая — без акцента (полоска нейтральная #64748b);
//   * сохранение: поле `color` полосы пишется в раскладку ТОЛЬКО заданным (нетронутая полоса ничего не сеет, PR-D13),
//     переживает JSON; при чтении не по форме — «не задан»;
//   * настоящий композабл: setLaneColor пишет поле и сохраняет раскладку, разрешённая полоса несёт цвет, сброс (`null`)
//     и значение не по форме — «не задан».
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { configureViewKeys } from '../view-keys'
import { LANE_NEUTRAL_STRIPE, laneAccentColor, laneOwnColor, laneStripeColor } from './gtrack-voice-color'
import { mapStoredLane, storedLaneSnapshot, useGtrackLanes, type GTrackLane, type StoredLane } from './use-gtrack-lanes'
import { voiceTypeIndexByName } from './voice-types'

const BAD = ['', 'red', '#abc', '#12345', '#1234567', '#GGGGGG', ' #abcdef', 42, true, {}]

describe('LCL-D1/LCL-D2: правило цвета полосы', () => {
  test('свой цвет по форме — он, у одноголосой и у многоголосой; регистр не трогается', () => {
    expect(laneAccentColor('#AbCdEf', ['#111111'])).toBe('#AbCdEf')
    expect(laneAccentColor('#AbCdEf', ['#111111', '#222222'])).toBe('#AbCdEf')
    expect(laneAccentColor('#AbCdEf', [])).toBe('#AbCdEf')
    expect(laneStripeColor('#AbCdEf', ['#111111', '#222222'])).toBe('#AbCdEf')
  })

  test('не задан — как до LCL1.1: одноголосая — цвет голоса, многоголосая и пустая — без акцента, полоска нейтральная', () => {
    expect(laneAccentColor(null, ['#111111'])).toBe('#111111')
    expect(laneAccentColor(undefined, ['#111111'])).toBe('#111111')
    expect(laneAccentColor(null, ['#111111', '#222222'])).toBeNull()
    expect(laneAccentColor(null, [])).toBeNull()
    expect(laneStripeColor(null, ['#111111'])).toBe('#111111')
    expect(laneStripeColor(null, ['#111111', '#222222'])).toBe(LANE_NEUTRAL_STRIPE)
    expect(LANE_NEUTRAL_STRIPE).toBe('#64748b')
  })

  test('не по форме — как не задан', () => {
    for (const bad of BAD) {
      expect(laneOwnColor(bad)).toBeNull()
      expect(laneAccentColor(bad as string, ['#111111'])).toBe('#111111')
      expect(laneStripeColor(bad as string, ['#111111', '#222222'])).toBe(LANE_NEUTRAL_STRIPE)
    }
    expect(laneOwnColor('#a1B2c3')).toBe('#a1B2c3')
  })
})

const VALID = new Set([0])
const storedLane = (over: Partial<StoredLane> = {}): StoredLane => ({ id: 1, voiceIds: [0], mode: 'base', hidden: false, ...over })
const plainLane = (over: Partial<GTrackLane> = {}): GTrackLane => ({ id: 1, voiceIds: [0], modes: ['base'], hidden: false, ...over })

describe('LCL-D1: поле color в раскладке', () => {
  test('нетронутая полоса поле не пишет; заданный цвет переживает JSON', () => {
    expect(JSON.stringify(storedLaneSnapshot(plainLane()))).not.toContain('"color"')
    const snap = storedLaneSnapshot(plainLane({ color: '#123456' }))
    expect(snap.color).toBe('#123456')
    const back = mapStoredLane(JSON.parse(JSON.stringify(snap)) as StoredLane, VALID)
    expect(back.color).toBe('#123456')
  })

  test('чтение: нет поля и не по форме — «не задан» (undefined)', () => {
    expect(mapStoredLane(storedLane(), VALID).color).toBeUndefined()
    for (const bad of BAD) expect(mapStoredLane(storedLane({ color: bad as string }), VALID).color).toBeUndefined()
  })
})

// --- настоящий композабл ---------------------------------------------------------------------------------------------

const FILE = 'C:/probe/lane-color.gnaural'
const voiceFixture = (aId: number): unknown => ({
  id: aId,
  type: 'binaural',
  typeIndex: voiceTypeIndexByName('binaural'),
  description: `voice ${aId}`,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: '',
  totalDurationSec: 30,
  entryCount: 2,
  entries: [0, 1].map((aIndex) => ({
    startSec: aIndex * 15, endSec: (aIndex + 1) * 15, durationSec: 15,
    baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
    volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
  })),
})
const schedule = (aCount: number): GnauralScheduleData =>
  ({
    title: 'lcl11', author: 'lcl11', description: 'lane color', totalTimeSec: 30, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: aCount,
    voices: Array.from({ length: aCount }, (_, aId) => voiceFixture(aId)),
  }) as unknown as GnauralScheduleData

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const hadStorage = 'localStorage' in globalThis
const originalStorage = (globalThis as { localStorage?: Storage }).localStorage
/** Хранилище в памяти: bun не даёт localStorage, а замок читает ИМЕННО то, что сеттер туда записал. */
const memory = new Map<string, string>()
const storageStub = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => void memory.set(k, v),
  removeItem: (k: string) => void memory.delete(k),
  clear: () => memory.clear(),
  key: (i: number) => [...memory.keys()][i] ?? null,
  get length() { return memory.size },
} as unknown as Storage

let previousViewKeys: ReturnType<typeof configureViewKeys> = null
beforeAll(() => {
  previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)
  console.info = () => { /* синглтоны говорливы */ }
  console.warn = () => { /* запись секции проекта деградирует молча */ }
  globalThis.fetch = (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
  Object.defineProperty(globalThis, 'localStorage', { value: storageStub, configurable: true, writable: true })
})
afterAll(() => {
  configureViewKeys(previousViewKeys)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  if (hadStorage) Object.defineProperty(globalThis, 'localStorage', { value: originalStorage, configurable: true, writable: true })
  else delete (globalThis as { localStorage?: Storage }).localStorage
})

const until = async (aCond: () => boolean, aWhat: string, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}
const makeHarness = async (aCount: number) => {
  setActivePinia(createPinia())
  memory.clear()
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = schedule(aCount)
  await nextTick()
  await until(() => gtracks.model.value !== null && gtracks.lanes.value.length > 0, 'модель и раскладка собраны')
  return { gtracks, stop: () => scope.stop() }
}
/** Что сеттер положил в хранилище: цвета полос из записанной раскладки этого файла. */
const storedColors = (): string[] => [...memory.values()].flatMap((aRaw) => [...aRaw.matchAll(/"color":"([^"]*)"/gu)].map((m) => m[1]!))

describe('LCL1.1: setLaneColor настоящего композабла', () => {
  test('задать — поле, разрешённая полоса и записанная раскладка; сбросить — «не задан» везде', async () => {
    const h = await makeHarness(2)
    const g = h.gtracks
    g.lanes.value = [
      { id: 1, voiceIds: [0], modes: ['base'], hidden: false },
      { id: 2, voiceIds: [0, 1], modes: ['base'], hidden: false },
    ]
    await nextTick()
    const resolved = (aId: number) => g.visibleLanes.value.find((l) => l.id === aId)!
    expect(resolved(2).color).toBeNull()

    g.setLaneColor(2, '#123456')
    await nextTick()
    expect(g.lanes.value.find((l) => l.id === 2)!.color).toBe('#123456')
    expect(resolved(2).color).toBe('#123456')
    expect(resolved(1).color).toBeNull()
    expect(storedColors()).toContain('#123456')

    g.setLaneColor(2, null)
    await nextTick()
    expect(g.lanes.value.find((l) => l.id === 2)!.color).toBeUndefined()
    expect(resolved(2).color).toBeNull()
    expect(storedColors()).not.toContain('#123456')
    h.stop()
  })

  test('значение не по форме — «не задан», прежний цвет снят', async () => {
    const h = await makeHarness(1)
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0], modes: ['base'], hidden: false, color: '#654321' }]
    await nextTick()
    g.setLaneColor(1, 'red')
    await nextTick()
    expect(g.lanes.value[0]!.color).toBeUndefined()
    expect(g.visibleLanes.value[0]!.color).toBeNull()
    h.stop()
  })
})
