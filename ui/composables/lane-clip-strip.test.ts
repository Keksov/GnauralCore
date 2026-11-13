// pcm-viz PCV2.9 (PCV-D15, «Полоса клипов») — МОДЕЛЬ переключателя: трёхзначное поле дорожки `clipStrip`,
// умолчание «смешанная дорожка с PCM», строка меню только у дорожки с PCM-голосом.
//
// Слово владельца (п. 14): «на дорожке с тональным голосом режимы не меняются, но появляется полоса клипов».
// Решение: отсутствие поля = включено, если на дорожке есть PCM-голос И не-PCM голос; без PCM-голоса полосы нет
// вовсе (рисовать нечего), что бы ни говорило поле.
// PCV-D24 (п. 23, F-0117, 2026-11-04): «если убрать бинуриальный голос, то вместе с ним исчезает график pcm клипов,
// если выбраны клипы, то их нужно продолжать показывать». Посылка «PCM-только дорожка уже показывает клипы режимом
// «Клипы»» неверна — такую дорожку даёт и снятие тонального голоса, а режим при этом прежний. Умолчание у PCM-только
// дорожки теперь — «клипы больше нигде не видны»: нет «Клипов» и нет «Громкости» с капсулами (clipBand) → полоса есть.
// PCV-D25 (п. 24, снимок владельца — «База + Биения + Громкость» с Meditative и семью клипами): одного умолчания мало —
// в «Громкости» клипы видны капсулами, и умолчание полосу гасит. Правило владельца: показанная полоса при смене
// состава дорожки остаётся — keepShownClipStrips пишет явное true, если умолчание погасило бы её. Санитайз хранит только явное true/false (как clipBand, PCV-D5): паттерн
// `=== true` из соседних флагов приводит отсутствие к false и молча выключил бы полосу у всех смешанных дорожек.
//
// LNP-D24 (план lane-panel, п. 15, 2026-11-14): «зачем такой дорожке Полоса клипов, когда она сам и есть полоса
// клипов?» — у АУДИОПОЛОСЫ (все голоса PCM) полосы клипов нет при любом поле, переключатель доступен только смешанной.
// Ответ на конфликт с п. 24 — «Клипы остаются в графике»: смена состава, после которой полоса стала аудиополосой и
// клипы на ней не видны (нет «Клипов», нет «Громкости» с капсулами), добавляет ей режим «Клипы» вместо полосы.
//
// Сеттер ОБЯЗАН сам звать persist() (у раскладки нет watcher-а; PCV2.4: setLaneClipBand без persist() потерял
// выключатель на каждом перезапуске) — замок читает записанное в хранилище.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { configureViewKeys } from '../view-keys'
import {
  keepShownClipStrips,
  laneHasPcmVoice,
  mapStoredLane,
  resolveLaneClipStrip,
  storedLaneSnapshot,
  useGtrackLanes,
  type GTrackLane,
  type StoredLane,
} from './use-gtrack-lanes'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const BINAURAL = { typeIndex: voiceTypeIndexByName('binaural') }
const NOISE = { typeIndex: voiceTypeIndexByName('pink_noise') }
const PCM = { typeIndex: PCM_TYPE_INDEX }
const VALID = new Set([0])

function storedLane(over: Partial<StoredLane> = {}): StoredLane {
  return { id: 1, voiceIds: [0], mode: 'volume', hidden: false, ...over }
}
function lane(over: Partial<GTrackLane> = {}): GTrackLane {
  return { id: 1, voiceIds: [0], modes: ['volume'], hidden: false, ...over }
}

describe('restore (mapStoredLane) keeps the ABSENCE of clipStrip', () => {
  test('a stored lane without the field (every layout saved before PCV2.9) -> undefined, not false', () => {
    const restored = mapStoredLane(storedLane(), VALID)
    expect(restored.clipStrip).toBeUndefined()
    expect(resolveLaneClipStrip(restored.clipStrip, [BINAURAL, PCM])).toBeTrue()
  })

  test('explicit false and true survive the restore as given', () => {
    expect(mapStoredLane(storedLane({ clipStrip: false }), VALID).clipStrip).toBeFalse()
    expect(mapStoredLane(storedLane({ clipStrip: true }), VALID).clipStrip).toBeTrue()
  })

  test('garbage in the field stays undefined (= the default), not false', () => {
    expect(mapStoredLane(storedLane({ clipStrip: 'off' as unknown as boolean }), VALID).clipStrip).toBeUndefined()
    expect(mapStoredLane(storedLane({ clipStrip: 0 as unknown as boolean }), VALID).clipStrip).toBeUndefined()
    expect(mapStoredLane(storedLane({ clipStrip: null as unknown as boolean }), VALID).clipStrip).toBeUndefined()
  })

  test('the sibling clipBand is untouched (its own tri-state)', () => {
    expect(mapStoredLane(storedLane({ clipBand: false }), VALID).clipBand).toBeFalse()
    expect(mapStoredLane(storedLane(), VALID).clipBand).toBeUndefined()
  })
})

describe('persist (storedLaneSnapshot) seeds nothing for an untouched lane', () => {
  test('undefined clipStrip does not reach the serialized snapshot', () => {
    expect(JSON.stringify(storedLaneSnapshot(lane()))).not.toContain('clipStrip')
  })

  test('the owner\'s explicit off (and on) round-trips snapshot -> JSON -> restore', () => {
    for (const v of [false, true]) {
      const json = JSON.stringify(storedLaneSnapshot(lane({ clipStrip: v })))
      expect(json).toContain(`"clipStrip":${v}`)
      expect(mapStoredLane(JSON.parse(json) as StoredLane, VALID).clipStrip).toBe(v)
    }
  })
})

describe('resolveLaneClipStrip — only a MIXED lane has the strip (LNP-D24); absent there = on', () => {
  test('mixed lane (PCM + a non-PCM voice): absent -> on', () => {
    expect(resolveLaneClipStrip(undefined, [BINAURAL, PCM])).toBeTrue()
    expect(resolveLaneClipStrip(undefined, [PCM, NOISE])).toBeTrue()
  })

  test('LNP-D24: an audio lane (every voice PCM) has no strip, whatever the field says', () => {
    expect(resolveLaneClipStrip(undefined, [PCM])).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [PCM, PCM])).toBeFalse()
    expect(resolveLaneClipStrip(true, [PCM])).toBeFalse()
    expect(resolveLaneClipStrip(false, [PCM, PCM])).toBeFalse()
  })

  test('lane without a PCM voice: off', () => {
    expect(resolveLaneClipStrip(undefined, [BINAURAL])).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [])).toBeFalse()
    expect(laneHasPcmVoice([BINAURAL, NOISE])).toBeFalse()
  })

  test('on a mixed lane the explicit value wins', () => {
    expect(resolveLaneClipStrip(false, [BINAURAL, PCM])).toBeFalse()
    expect(resolveLaneClipStrip(true, [BINAURAL, PCM])).toBeTrue()
  })

  test('but never on without a PCM voice, whatever the field says', () => {
    expect(resolveLaneClipStrip(true, [BINAURAL])).toBeFalse()
    expect(resolveLaneClipStrip(true, [])).toBeFalse()
  })
})

type Strippable = { readonly id: number; readonly clipStrip?: boolean }
describe('keepShownClipStrips (PCV-D25) — a strip that was shown stays shown', () => {
  const now = (aMap: Record<number, [boolean, boolean]>) => (aL: { id: number }) => ({ available: aMap[aL.id]![0], shown: aMap[aL.id]![1] })
  test('shown before, absent field, now resolves off -> explicit true', () => {
    const out = keepShownClipStrips<Strippable>([{ id: 1 }], new Set([1]), now({ 1: [true, false] }))
    expect(out[0]!.clipStrip).toBeTrue()
  })
  test('shown before and still on by default -> nothing written', () => {
    expect(keepShownClipStrips<Strippable>([{ id: 1 }], new Set([1]), now({ 1: [true, true] }))[0]!.clipStrip).toBeUndefined()
  })
  test('not shown before -> untouched, even if off now', () => {
    expect(keepShownClipStrips<Strippable>([{ id: 1 }], new Set<number>(), now({ 1: [true, false] }))[0]!.clipStrip).toBeUndefined()
  })
  test('an explicit value is never touched', () => {
    expect(keepShownClipStrips<Strippable>([{ id: 1, clipStrip: false }], new Set([1]), now({ 1: [true, false] }))[0]!.clipStrip).toBeFalse()
  })
  test('no PCM voice left (strip unavailable) -> untouched', () => {
    expect(keepShownClipStrips<Strippable>([{ id: 1 }], new Set([1]), now({ 1: [false, false] }))[0]!.clipStrip).toBeUndefined()
  })
  test('other lanes keep their identity', () => {
    const other = { id: 2 }
    expect(keepShownClipStrips<Strippable>([other], new Set([1]), now({ 2: [true, false] }))[0]).toBe(other)
  })
})

// --- the real composable: the resolved lane and the setter's persistence (own instance, own scope) ---------------------
const FILE = 'C:/probe/lane-clip-strip.gnaural'
type Kind = 'binaural' | 'pcm'
const voiceFixture = (aId: number, aKind: Kind): unknown => ({
  id: aId,
  type: aKind,
  typeIndex: voiceTypeIndexByName(aKind),
  description: aKind === 'pcm' ? `C:/probe/clip-${aId}.wav` : `voice ${aId}`,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: aKind === 'pcm' ? `C:/probe/clip-${aId}.wav` : '',
  totalDurationSec: 30,
  entryCount: 2,
  entries: [0, 1].map((aIndex) => ({
    startSec: aIndex * 15,
    endSec: (aIndex + 1) * 15,
    durationSec: 15,
    baseFreqStart: aKind === 'binaural' ? 200 : 0,
    baseFreqEnd: aKind === 'binaural' ? 200 : 0,
    beatFreqHalfStart: aKind === 'binaural' ? 5 : 0,
    beatFreqHalfEnd: aKind === 'binaural' ? 5 : 0,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  })),
})
const schedule = (aKinds: readonly Kind[]): GnauralScheduleData =>
  ({
    title: 'pcv29',
    author: 'pcv29',
    description: 'clip strip',
    totalTimeSec: 30,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: aKinds.length,
    voices: aKinds.map((aKind, aId) => voiceFixture(aId, aKind)),
  }) as unknown as GnauralScheduleData

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const hadStorage = 'localStorage' in globalThis
const originalStorage = (globalThis as { localStorage?: Storage }).localStorage
/** Минимальное хранилище в памяти: bun не даёт localStorage, а замок читает ИМЕННО то, что сеттер туда записал. */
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
  // viewKey() throws until the host has named its prefix; writeStoredLanes swallows that, so without it the lock reads nothing.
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

// aFile: bun test shares the module singletons between the tests of a file, and the undo journal of a path outlives a
// harness — a test that redoes a step must not meet a step of an earlier test on the same path.
const makeHarness = async (aKinds: readonly Kind[], aFile: string = FILE) => {
  setActivePinia(createPinia())
  memory.clear()
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = aFile
  scheduleRef.value = schedule(aKinds)
  await nextTick()
  await until(() => gtracks.model.value !== null && gtracks.lanes.value.length > 0, 'модель и раскладка собраны')
  return { gtracks, stop: () => scope.stop() }
}

describe('the resolved lane and the setter of the real composable', () => {
  test('lanes: mixed -> strip on by default, audio lane -> off and unavailable (LNP-D24), tonal-only -> off and unavailable', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [
      { id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false },
      { id: 2, voiceIds: [1], modes: ['clips'], hidden: false },
      { id: 3, voiceIds: [0], modes: ['base'], hidden: false },
    ]
    await nextTick()
    const byId = (aId: number) => g.visibleLanes.value.find((l) => l.id === aId)!
    expect([byId(1).clipStripAvailable, byId(1).clipStrip]).toEqual([true, true])
    expect([byId(2).clipStripAvailable, byId(2).clipStrip]).toEqual([false, false])
    expect([byId(3).clipStripAvailable, byId(3).clipStrip]).toEqual([false, false])
    h.stop()
  })

  // F-0117 (PCV-D24) → LNP-D24: the owner's gesture — untick the tonal voice in the lane's «Голоса» — and the other way to
  // lose it, deleting the voice. The lane is left an audio lane in «База», where nothing draws its clips: it gets «Клипы»
  // (the clips stay on the graph, п. 15 answer 2), and no strip.
  test('LNP-D24: unticking the tonal voice of a mixed «База» lane gives it «Клипы», no strip; no field is written', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect(lane1.voiceIds).toEqual([1])
    expect(lane1.modes).toEqual(['base', 'clips'])
    expect([lane1.clipStripAvailable, lane1.clipStrip]).toEqual([false, false])
    expect(g.lanes.value.find((l) => l.id === 1)!.clipStrip).toBeUndefined()
    // ticking it back: the mixed default strip again; «Клипы» stays (it may be the user's choice by now)
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const back = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([back.modes, back.clipStrip]).toEqual([['base', 'clips'], true])
    h.stop()
  })

  // PCV-D25 (п. 24) → LNP-D24: the owner's lane — «База + Биения + Громкость». After the tonal voice is gone it is an audio
  // lane: no strip; the clips stay on the graph as the capsules of «Громкость», so no mode is added and nothing is written.
  test('LNP-D24/п. 24: unticking the tonal voice of a «База + Биения + Громкость» lane — capsules stay, no strip, nothing written', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base', 'beat', 'volume'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    memory.clear()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect(lane1.modes).toEqual(['base', 'beat', 'volume'])
    expect([lane1.clipBand, lane1.clipStripAvailable, lane1.clipStrip]).toEqual([true, false, false])
    expect(g.lanes.value.find((l) => l.id === 1)!.clipStrip).toBeUndefined()
    expect([...memory.values()].join('\n')).not.toContain('"clipStrip"')
    h.stop()
  })

  test('LNP-D24: a mixed lane whose strip the user turned OFF also gets «Клипы» when it becomes an audio lane', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false, clipStrip: false }]
    await nextTick()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.modes, lane1.clipStrip]).toEqual([['base', 'clips'], false])
    h.stop()
  })

  test('PCV-D25: a PCM lane in «Громкость» that had no strip does not get one from an unrelated toggle', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [
      { id: 1, voiceIds: [1], modes: ['volume'], hidden: false },
      { id: 2, voiceIds: [0], modes: ['base'], hidden: false },
    ]
    await nextTick()
    g.toggleLaneVoice(2, 1)
    await nextTick()
    expect(g.lanes.value.find((l) => l.id === 1)!.clipStrip).toBeUndefined()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeFalse()
    h.stop()
  })

  test('LNP-D24: deleting the tonal voice of a «Громкость» lane — capsules, no strip; undo brings the mixed strip back, redo removes it', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base', 'volume'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    const removed = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([removed.modes, removed.clipStrip]).toEqual([['base', 'volume'], false])
    g.undoEdit()
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.voiceIds).toEqual([0, 1])
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    g.redoEdit()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.voiceIds, lane1.modes, lane1.clipStrip]).toEqual([[1], ['base', 'volume'], false])
    h.stop()
  })

  test('LNP-D24: the journal replay alone (redo of a removal) gives «Клипы» to a «База» lane — what it was is read from the cache', async () => {
    const h = await makeHarness(['binaural', 'pcm'], 'C:/probe/lane-clip-strip-replay.gnaural')
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    g.undoEdit()
    await nextTick()
    // drop the «Клипы» the live removal added: only the replay may add it now
    g.lanes.value = g.lanes.value.map((l) => (l.id === 1 ? { ...l, modes: ['base'] } : l))
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.voiceIds).toEqual([0, 1])
    g.redoEdit()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.voiceIds, lane1.modes, lane1.clipStrip]).toEqual([[1], ['base', 'clips'], false])
    h.stop()
  })

  test('LNP-D24: deleting the tonal voice from the project gives «Клипы» to the «База» lane it shared with a PCM voice', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect(lane1.voiceIds).toEqual([1])
    expect(lane1.modes).toEqual(['base', 'clips'])
    expect([lane1.clipStripAvailable, lane1.clipStrip]).toEqual([false, false])
    h.stop()
  })

  test('LNP-D24: setLaneAudioView writes the view in ONE change and persists it; «Скрыть» without balance keeps the lane in the stack', async () => {
    const h = await makeHarness(['pcm', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['volume'], hidden: false, clipBand: false }]
    await nextTick()
    memory.clear()
    g.setLaneAudioView(1, { clipView: 'capsules', balance: true })
    await nextTick()
    const capsules = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([capsules.modes, capsules.clipBand, capsules.curvesHidden]).toEqual([['volume', 'balance'], true, false])
    expect([...memory.values()].join('\n')).toContain('"clipBand":true')
    g.setLaneAudioView(1, { clipView: 'hidden', balance: false })
    await nextTick()
    const hidden = g.visibleLanes.value.find((l) => l.id === 1)
    expect(hidden).toBeDefined()
    expect([hidden!.modes, hidden!.curvesHidden]).toEqual([['volume', 'balance'], true])
    expect([...memory.values()].join('\n')).toContain('"curvesHidden":true')
    g.setLaneAudioView(1, { clipView: 'blocks', balance: false })
    await nextTick()
    const blocks = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([blocks.modes, blocks.curvesHidden]).toEqual([['clips'], false])
    h.stop()
  })

  test('setLaneClipStrip: stores the explicit value, RESOLVES it, and PERSISTS it (false survives a restart)', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    memory.clear()
    g.setLaneClipStrip(1, false)
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeFalse()
    expect(g.visibleLanes.value[0]!.clipStripAvailable).toBeTrue()
    const stored = [...memory.values()].join('\n')
    expect(stored).toContain('"clipStrip":false')
    g.setLaneClipStrip(1, true)
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    expect([...memory.values()].join('\n')).toContain('"clipStrip":true')
    h.stop()
  })
})

// lane-panel LNP2.2 (LNP-D4): the menu's markup moved into the ONE lane form (LaneForm.vue), its inputs into the form
// snapshot (lane-panel-model.ts) and the update into the shared applier (lane-panel-actions.ts) — the locks follow it.
describe('the menu row exists only on a lane with a PCM voice', () => {
  const UI_DIR = resolve(import.meta.dir, '..')
  const form = readFileSync(resolve(UI_DIR, 'components', 'LaneForm.vue'), 'utf8')
  const model = readFileSync(resolve(UI_DIR, 'composables', 'lane-panel-model.ts'), 'utf8')
  const actions = readFileSync(resolve(UI_DIR, 'composables', 'lane-panel-actions.ts'), 'utf8')
  const panel = readFileSync(resolve(UI_DIR, 'components', 'TracksPanel.vue'), 'utf8')

  test('LaneForm: the toggle is gated by clipStripAvailable and sits outside the mode rows', () => {
    const open = /<q-toggle\s+v-if="form\.clipStripAvailable"[^>]*?class="lane-view__clip-strip"/su
    expect(open.test(form)).toBeTrue()
    // OUTSIDE the mode rows: after the v-for row block closes, not inside it.
    expect(form.indexOf('lane-view__clip-strip')).toBeGreaterThan(form.indexOf('v-for="row in modeRows"'))
    const rowsEnd = form.indexOf('<!-- PCV-D15: «Полоса клипов»')
    expect(rowsEnd).toBeGreaterThan(form.indexOf('v-for="band in row.bands"'))
  })

  test('the fields are REQUIRED (an absent Boolean casts to false and would hide the row silently)', () => {
    expect(model).toMatch(/\n\s+readonly clipStrip: boolean\n/u)
    expect(model).toMatch(/\n\s+readonly clipStripAvailable: boolean\n/u)
    expect(model).not.toMatch(/clipStrip\??:\s*boolean\s*\|\s*undefined|clipStripAvailable\?:/u)
    expect(form).toMatch(/defineProps<\{\n\s+form: LaneFormSnapshot\n/u)
  })

  test('TracksPanel wires the resolved flags, the update and the strip itself', () => {
    // lane-panel LNP3.1: the form lives in the «Дорожки» panel only. The resolved flags travel in its snapshot, built from
    // the tab's RESOLVED lanes that TracksPanel registers as the panel's host …
    expect(panel).toContain('registerLanePanelHost({ input: lanePanelInput, scope: lanePanelScope, ctx: laneActionCtx }')
    expect(panel).toMatch(/const resolvedLaneById = computed\(\(\) => new Map\(\[\.\.\.gtracks\.visibleLanes\.value, \.\.\.gtracks\.hiddenLanes\.value\]/u)
    expect(model).toContain('clipStrip: aLane.clipStrip,')
    expect(model).toContain('clipStripAvailable: aLane.clipStripAvailable,')
    // … and the update is one action applied by the shared applier through the tab's context.
    expect(panel).toContain('const laneActionCtx: LanePanelActionContext = {')
    expect(actions).toMatch(/case 'set-clip-strip':\n\s+g\.setLaneClipStrip\(aAction\.laneId, aAction\.value\)/u)
    expect(panel).toMatch(/<ClipStripView\s+v-if="block\.lane\.clipStrip && !block\.lane\.curvesHidden"\s+v-show="!block\.lane\.folded"/u)
    // above the graph stack
    expect(panel.indexOf('<ClipStripView')).toBeLessThan(panel.indexOf('<template v-for="g in block.graphs"'))
  })
})
