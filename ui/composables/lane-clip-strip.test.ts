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
    expect(resolveLaneClipStrip(restored.clipStrip, [BINAURAL, PCM], restored.modes, false)).toBeTrue()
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

describe('resolveLaneClipStrip — the default: a mixed lane, or a PCM lane whose modes do not show the clips', () => {
  test('mixed lane (PCM + a non-PCM voice): absent -> on, in any mode', () => {
    for (const modes of [['base'], ['volume'], ['clips'], ['beat', 'balance']] as const) {
      expect(resolveLaneClipStrip(undefined, [BINAURAL, PCM], modes, true)).toBeTrue()
      expect(resolveLaneClipStrip(undefined, [PCM, NOISE], modes, false)).toBeTrue()
    }
  })

  test('PCV-D24: PCM-only lane in a mode that does not draw clips (База, Биения, Баланс) -> on', () => {
    expect(resolveLaneClipStrip(undefined, [PCM], ['base'], true)).toBeTrue()
    expect(resolveLaneClipStrip(undefined, [PCM, PCM], ['beat'], true)).toBeTrue()
    expect(resolveLaneClipStrip(undefined, [PCM], ['balance'], true)).toBeTrue()
    expect(resolveLaneClipStrip(undefined, [PCM], [], true)).toBeTrue()
  })

  test('PCM-only lane whose modes already show the clips -> off («Клипы»; «Громкость» with the capsules)', () => {
    expect(resolveLaneClipStrip(undefined, [PCM], ['clips'], true)).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [PCM, PCM], ['base', 'clips'], false)).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [PCM], ['volume'], true)).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [PCM], ['base', 'volume'], true)).toBeFalse()
  })

  test('PCM-only lane in «Громкость» with the capsules OFF -> on (no view shows its clips)', () => {
    expect(resolveLaneClipStrip(undefined, [PCM], ['volume'], false)).toBeTrue()
  })

  test('lane without a PCM voice: off and the row is not available', () => {
    expect(resolveLaneClipStrip(undefined, [BINAURAL], ['base'], false)).toBeFalse()
    expect(resolveLaneClipStrip(undefined, [], ['base'], false)).toBeFalse()
    expect(laneHasPcmVoice([BINAURAL, NOISE])).toBeFalse()
  })

  test('the explicit value wins: false turns any lane off, true turns a PCM lane in «Клипы» on', () => {
    expect(resolveLaneClipStrip(false, [BINAURAL, PCM], ['base'], false)).toBeFalse()
    expect(resolveLaneClipStrip(false, [PCM], ['base'], false)).toBeFalse()
    expect(resolveLaneClipStrip(true, [PCM], ['clips'], true)).toBeTrue()
    expect(resolveLaneClipStrip(true, [BINAURAL, PCM], ['base'], false)).toBeTrue()
  })

  test('but never on without a PCM voice, whatever the field says', () => {
    expect(resolveLaneClipStrip(true, [BINAURAL], ['base'], false)).toBeFalse()
    expect(resolveLaneClipStrip(true, [], ['base'], false)).toBeFalse()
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

const makeHarness = async (aKinds: readonly Kind[]) => {
  setActivePinia(createPinia())
  memory.clear()
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = schedule(aKinds)
  await nextTick()
  await until(() => gtracks.model.value !== null && gtracks.lanes.value.length > 0, 'модель и раскладка собраны')
  return { gtracks, stop: () => scope.stop() }
}

describe('the resolved lane and the setter of the real composable', () => {
  test('lanes: mixed -> strip on by default, PCM-only in «Клипы» -> off, tonal-only -> off and unavailable', async () => {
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
    expect([byId(2).clipStripAvailable, byId(2).clipStrip]).toEqual([true, false])
    expect([byId(3).clipStripAvailable, byId(3).clipStrip]).toEqual([false, false])
    h.stop()
  })

  // F-0117 (PCV-D24): the owner's gesture — «Настройки дорожки» → «Голоса» → untick the tonal voice — and the
  // other way to lose it, deleting the voice. The lane is left PCM-only in «База»; the strip must stay.
  test('F-0117: unticking the tonal voice of a mixed «База» lane keeps the strip; no field is written', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect(lane1.voiceIds).toEqual([1])
    expect([lane1.clipStripAvailable, lane1.clipStrip]).toEqual([true, true])
    expect(g.lanes.value.find((l) => l.id === 1)!.clipStrip).toBeUndefined()
    // ticking it back: still the mixed default
    g.toggleLaneVoice(1, 0)
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    h.stop()
  })

  // PCV-D25 (п. 24): the owner's lane — «База + Биения + Громкость»; in «Громкость» the capsules show the clips, so the
  // default alone turns the strip off. The strip was shown — it stays, as an explicit true.
  test('F-0117/п. 24: unticking the tonal voice of a «База + Биения + Громкость» lane keeps the strip (explicit true)', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base', 'beat', 'volume'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    memory.clear()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.clipBand, lane1.clipStripAvailable, lane1.clipStrip]).toEqual([true, true, true])
    expect(g.lanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    expect([...memory.values()].join('\n')).toContain('"clipStrip":true')
    h.stop()
  })

  test('PCV-D25: a strip the user turned OFF stays off when the tonal voice is unticked', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false, clipStrip: false }]
    await nextTick()
    g.toggleLaneVoice(1, 0)
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeFalse()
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

  test('PCV-D25: deleting the tonal voice of a «Громкость» lane keeps the strip; undo and redo keep it too', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base', 'volume'], hidden: false }]
    await nextTick()
    expect(g.visibleLanes.value[0]!.clipStrip).toBeTrue()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    g.undoEdit()
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.voiceIds).toEqual([0, 1])
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    g.redoEdit()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.voiceIds, lane1.clipStrip]).toEqual([[1], true])
    h.stop()
  })

  test('PCV-D25: the journal replay alone (redo of a removal whose lane had no explicit field) keeps the strip', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['volume'], hidden: false }]
    await nextTick()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    g.undoEdit()
    await nextTick()
    // clear the explicit value the live removal wrote: only the replay may keep the strip now
    g.lanes.value = g.lanes.value.map((l) => (l.id === 1 ? { id: l.id, voiceIds: l.voiceIds, modes: l.modes, hidden: l.hidden } : l))
    await nextTick()
    expect(g.visibleLanes.value.find((l) => l.id === 1)!.clipStrip).toBeTrue()
    g.redoEdit()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect([lane1.voiceIds, lane1.clipStrip]).toEqual([[1], true])
    h.stop()
  })

  test('F-0117: deleting the tonal voice from the project keeps the strip of the lane it shared with a PCM voice', async () => {
    const h = await makeHarness(['binaural', 'pcm'])
    const g = h.gtracks
    g.lanes.value = [{ id: 1, voiceIds: [0, 1], modes: ['base'], hidden: false }]
    await nextTick()
    expect(g.removeVoice(0)).toBeTrue()
    await nextTick()
    const lane1 = g.visibleLanes.value.find((l) => l.id === 1)!
    expect(lane1.voiceIds).toEqual([1])
    expect([lane1.clipStripAvailable, lane1.clipStrip]).toEqual([true, true])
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
