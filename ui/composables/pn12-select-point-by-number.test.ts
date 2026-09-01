// PN1.2 (point-number-nav): selectPointByNumber(n) — навигация по ПОЗИЦИОННОМУ номеру n из «n/N»
// (PN-D2). Смена селекции, не правка модели (PN-D4): цель штампуется targetFor (личность, PTI-D1)
// и селекция следует. Кламп 1..N — инвариант композабла (min/max во view лишь удобство);
// N === 0 (замороженная цель GT10.33, голос опустел) → no-op, а не переход в несуществующий индекс.
//
// Реальные синглтоны (audio store + gtracks + inspector), тот же харнесс, что у
// f0007-point-target-identity.test.ts: стаб fetch отдаёт фикстуру, пиния создаётся только в
// соло-прогоне (реестр модулей у bun общий на прогон).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'

const FILE = 'C:/probe/pn12-select-point-by-number.gnaural'

const DOC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
    <title>probe</title>
    <loops>1</loops>
    <overallvolume_left>1.0</overallvolume_left>
    <overallvolume_right>1.0</overallvolume_right>
    <stereoswap>0</stereoswap>
    <voice>
        <id>0</id>
        <description>alpha</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="200" beatfreq="12" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
    <voice>
        <id>1</id>
        <description>beta</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="210" beatfreq="12" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="210" beatfreq="14" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

/** Та же проводная форма, что в f0007: два голоса по два сегмента (3 точки на голос). */
function scheduleFixture(): unknown {
  const segment = (id: number, index: number, startSec: number, endSec: number, over: Record<string, number> = {}): unknown => ({
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200 + id * 10,
    baseFreqEnd: 200 + id * 10,
    beatFreqHalfStart: 5 + index,
    beatFreqHalfEnd: 6 + index,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
    ...over,
  })
  const voice = (id: number, description: string, entries: unknown[]): unknown => ({
    id,
    type: 'binaural',
    typeIndex: id,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 60,
    entryCount: 2,
    entries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'select-point-by-number cases',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      voice(0, 'alpha', [segment(0, 0, 0, 30), segment(0, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
      voice(1, 'beta', [segment(1, 0, 0, 30), segment(1, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
    ],
  }
}

let mtime = 1000
const originalFetch = globalThis.fetch
const originalInfo = console.info

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст (JF7.8) */ }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(init?.body ?? '{}') as { path?: string }
      mtime += 1
      return new Response(JSON.stringify({ filePath: req.path ?? FILE, changed: true, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    throw new Error('pn12-select-point-by-number.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
})

describe('PN1.2: selectPointByNumber на реальных синглтонах', () => {
  test('переход, кламп за границами, no-op без цели и на пустом голосе', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    const inspector = usePointInspector()
    await nextTick()
    const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
      const deadline = Date.now() + aMs
      while (!aCond() && Date.now() < deadline) {
        await Bun.sleep(50)
        await nextTick()
      }
      await nextTick()
    }

    // --- дренаж соседей: хвостовые таймеры общего синглтона отрабатывают на нашем стабе --------
    await Bun.sleep(700)
    await nextTick()
    if (gtracks.fileConflict.value !== null) gtracks.resolveFileConflict('reload')
    await until(() => gtracks.fileConflict.value === null && !gtracks.dirty.value, 4000)
    inspector.closeInspector()
    gtracks.clearSelection()
    await nextTick()

    const laneId = gtracks.lanes.value[0]!.id
    const points = (voiceId: number): readonly { id: string }[] => gtracks.getVoice(voiceId)!.points
    expect(points(0).length).toBe(3) // два сегмента = три точки (замыкающая зеркалит первую)

    // --- переход: №3 из трёх — цель и селекция на индексе 2, личность штампована ---------------
    inspector.setTarget(laneId, { voiceId: 0, pointIndex: 0 })
    await nextTick()
    inspector.selectPointByNumber(3)
    await nextTick()
    expect(inspector.pointDialogTarget.value).toMatchObject({ voiceId: 0, pointIndex: 2 })
    expect(inspector.pointDialogTarget.value!.pointId).toBe(points(0)[2]!.id)
    expect(gtracks.selection.value).toMatchObject({ voiceId: 0, pointIndex: 2 })

    // --- кламп за границами: 99 → последняя, 0 → первая (инвариант композабла, PN-D4) ----------
    inspector.selectPointByNumber(99)
    await nextTick()
    expect(inspector.pointDialogTarget.value).toMatchObject({ voiceId: 0, pointIndex: 2 })
    inspector.selectPointByNumber(0)
    await nextTick()
    expect(inspector.pointDialogTarget.value).toMatchObject({ voiceId: 0, pointIndex: 0 })
    expect(gtracks.selection.value).toMatchObject({ voiceId: 0, pointIndex: 0 })

    // --- no-op без цели: закрытый инспектор ничего не селектит ---------------------------------
    inspector.closeInspector()
    gtracks.clearSelection()
    await nextTick()
    inspector.selectPointByNumber(2)
    await nextTick()
    expect(inspector.pointDialogTarget.value).toBeNull()
    expect(gtracks.selection.value).toBeNull()

    // --- no-op на пустом голосе (GT10.33): цель заморожена ради Undo, переход не происходит ----
    inspector.setTarget(laneId, { voiceId: 1, pointIndex: 0 })
    await nextTick()
    inspector.deleteCurrentPointFromDialog()
    await nextTick()
    inspector.deleteCurrentPointFromDialog()
    await nextTick()
    inspector.deleteCurrentPointFromDialog()
    await nextTick()
    expect(points(1).length).toBe(0)
    const frozen = inspector.pointDialogTarget.value
    expect(frozen).not.toBeNull() // GT10.33: голос опустел — цель остаётся (ради Undo)
    inspector.selectPointByNumber(1)
    await nextTick()
    expect(inspector.pointDialogTarget.value).toBe(frozen) // ровно тот же объект — no-op
  }, 20_000)
})
