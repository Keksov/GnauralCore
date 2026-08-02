// track-editor JF3.1 (JF-D1, перенесён владельцем 2026-08-02): capture is GONE — the editor writes to
// the LIVE model through the same funnel as the graph. This is the successor of the TE4.8 phase-D
// smoke test (which walked capture/park/banner flows that no longer exist): the same harness — real
// audio store, real shared lane model, real editor singleton, fetch stubbed — now asserts the NEW
// contract, including the owner's exact banner repro from the JF1.4 acceptance (edit with the editor
// open → close → edit in the graph → reopen → NO banner).
//
// The schedule fetch is the only stubbed endpoint; everything else throws («network disabled»), which
// also exercises the auto-write failure path (JF1.1 catches and retries — tolerated noise here).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useTrackEditorStaging } from './use-track-editor-staging'

const FILE = 'C:/probe/track-editor-staging.gnaural'

/** Two voices, three points each — the same wire shape (segments) the parser produces. */
function scheduleFixture(): unknown {
  const segment = (id: number, index: number, startSec: number, endSec: number): unknown => ({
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
  })
  const voice = (id: number, description: string): unknown => ({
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
    entries: [segment(id, 0, 0, 30), segment(id, 1, 30, 60)],
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'editor-on-live smoke test',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [voice(0, 'alpha'), voice(1, 'beta')],
  }
}

const originalFetch = globalThis.fetch

beforeAll(() => {
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    // Draft/undo-log/editor transports degrade to "no persistence" — the in-memory paths are the test.
    throw new Error('track-editor-staging.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

describe('track editor on the live model (JF3.1 smoke — the singletons must BOOT and behave)', () => {
  test('editor edits are live edits; no capture, no parking, no banner', async () => {
    setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    const staging = useTrackEditorStaging()
    await nextTick()

    const lane = gtracks.lanes.value[0]
    expect(lane).toBeDefined()
    const voiceId = lane!.voiceIds[0]!
    staging.retarget(lane!.id)
    staging.setEditorOpen(true)
    await nextTick()

    // --- 1) a table edit inside the editor lands in the LIVE model and the MAIN journal -----------
    staging.applyTableAction({
      kind: 'apply-row',
      voiceId,
      pointIndex: 1,
      values: { baseFreq: 123.4567, beatFreq: 12, volL: 0.9, volR: 0.9 },
    })
    await nextTick()
    const liveVoice = gtracks.voices.value.find((v) => v.id === voiceId)!
    expect(liveVoice.points[1]!.baseFreq).toBe(123.457) // quantized (JF1.1), in the LIVE model
    expect(gtracks.canUndo.value).toBe(true) // the MAIN journal took the step
    expect(gtracks.undoSteps.value[gtracks.undoSteps.value.length - 1]!.kind).toBe('point-edit')
    // Nothing staged, nothing pending: «Применить» has no reason to exist any more.
    expect(staging.pendingCount.value).toBe(0)
    expect(staging.hasPending.value).toBe(false)

    // --- 2) the owner's JF1.4 repro: edit with the editor OPEN → close → edit in the graph →
    //        reopen. Under capture this parked a draft and raised the banner; now it must not. ------
    staging.applyTableAction({
      kind: 'apply-row',
      voiceId,
      pointIndex: 1,
      values: { baseFreq: 150.5, beatFreq: 12, volL: 0.9, volR: 0.9 },
    })
    await nextTick()
    staging.setEditorOpen(false) // park() must find a CLEAN mirror — nothing to park
    await nextTick()
    const moved = gtracks.applyEditTransaction((m) => m.setPointField(voiceId, 1, 'baseFreq', 160.25), 'point-edit')
    expect(moved).toBe(true)
    staging.setEditorOpen(true)
    await nextTick()
    await Bun.sleep(20) // resolveDrafts is async; give it a beat
    await nextTick()
    expect(staging.conflictVoiceIds.value.length).toBe(0) // NO banner
    expect(staging.pendingVoiceIds.value.size).toBe(0) // no warning icons either
    // The editor mirrors the live document — including the edit made while it was closed.
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[1]!.baseFreq).toBe(160.25)

    // --- 3) the editor's undo IS the global undo (JF-D7) ------------------------------------------
    expect(staging.canUndo.value).toBe(gtracks.canUndo.value)
    expect(staging.undo()).toBe(true)
    await nextTick()
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[1]!.baseFreq).toBe(150.5)
    expect(staging.redo()).toBe(true)
    await nextTick()
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[1]!.baseFreq).toBe(160.25)

    // --- 4) voice-level edits go the same way -----------------------------------------------------
    staging.setVoiceDescription(voiceId, 'alpha renamed')
    await nextTick()
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.description).toBe('alpha renamed')
    expect(staging.pendingCount.value).toBe(0)
  })
})
