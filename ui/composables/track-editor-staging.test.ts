// track-editor TE4.8 (owner 2026-07-31): the phase-D acceptance produced three defects in a row that
// NOTHING in the automatic verify could see — a temporal dead zone at setup, an infinite resync loop,
// and a banner reading the wrong list. Tests loaded only Vue-free modules, vue-tsc saw valid
// references, and the bundler happily emitted all three. Each was caught by a hand-run probe that
// BOOTED the real singletons; the owner then approved vue+pinia as devDependencies so that probe could
// become this file.
//
// So this is a smoke test of the composable layer, deliberately end-to-end within the client:
// the real audio store, the real shared lane model, the real staging singleton. It stubs exactly two
// things — the schedule fetch (hermetic: no server, no file on disk) and the project API (the draft
// journal degrades to "no persistence", which is the in-memory path we want to exercise anyway).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useTrackEditorStaging } from './use-track-editor-staging'

const FILE = 'C:/probe/track-editor-staging.gnaural'

/**
 * Two voices, three points each — a lane per voice, and enough points for replaceVoicePoints' min of 2.
 * The wire shape is SEGMENTS (start/end pairs), which is what the parser produces and what the model
 * turns back into points; writing it by hand here keeps the test hermetic.
 */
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
    description: 'staging smoke test',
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
    // The draft journal is best-effort by design; refusing it keeps the test off any real project.
    throw new Error('track-editor-staging.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

describe('track editor staging (TE4.8 smoke test — the singletons must BOOT and behave)', () => {
  test('the whole phase-D flow, on the real composables', async () => {
    setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    // TE4.8-fix: building the staging singleton is itself the assertion the TDZ regression needs — it
    // registers a capture adapter and three watchers, and the order of the two is what broke the app.
    const staging = useTrackEditorStaging()
    await nextTick()

    const lane = gtracks.lanes.value[0]
    expect(lane).toBeDefined()
    const voiceId = lane!.voiceIds[0]!

    // --- the panel is restored OPEN with no target yet, then the track icon retargets it -----------
    // This is the shape that used to hit «Maximum recursive updates exceeded»: the resync watch read
    // the capture overlay, which reads the staging revision, which the watch itself bumps.
    staging.retarget(null)
    staging.setEditorOpen(true)
    await nextTick()
    staging.retarget(lane!.id)
    await nextTick()
    expect(staging.laneId.value).toBe(lane!.id)
    expect(staging.voices.value.length).toBe(lane!.voiceIds.length)

    // --- an edit stages, «Применить» clears --------------------------------------------------------
    staging.setVoiceDescription(voiceId, 'edited-in-editor')
    await nextTick()
    expect(staging.pendingCount.value).toBe(1)
    expect([...staging.pendingVoiceIds.value]).toEqual([voiceId])
    // No banner: nothing has been parked, nothing conflicts.
    expect(staging.conflictVoiceIds.value.length).toBe(0)

    expect(staging.apply()).toBe(true)
    await nextTick()
    expect(staging.pendingCount.value).toBe(0)
    expect([...staging.pendingVoiceIds.value]).toEqual([])
    expect(gtracks.voices.value.find((v) => v.id === voiceId)?.description).toBe('edited-in-editor')

    // --- closing with unapplied changes PARKS them, and parking is not a conflict ------------------
    staging.setVoiceDescription(voiceId, 'parked-draft')
    await nextTick()
    staging.setEditorOpen(false)
    await nextTick()
    expect(staging.pendingCount.value).toBe(0) // the copy went back to the document
    expect([...staging.pendingVoiceIds.value]).toEqual([voiceId]) // …but the track is still marked
    expect(staging.conflictVoiceIds.value.length).toBe(0) // and no banner is raised by parking alone

    // --- the document moves under the parked draft: NOW it is a conflict ---------------------------
    gtracks.applyEditTransaction((live) => { live.setVoiceDescription(voiceId, 'edited-in-graph') }, 'test-live')
    await nextTick()
    staging.setEditorOpen(true)
    await nextTick()
    await nextTick()
    expect(staging.conflictVoiceIds.value).toEqual([voiceId])

    // --- applying while the banner is up is itself a decision (owner's point 3.1) ------------------
    // The user edits something else and presses «Применить» without touching the banner: the editor's
    // content is what they want, so the draft is retired with it and BOTH markers go out.
    staging.setVoiceDescription(voiceId, 'applied-over-the-banner')
    await nextTick()
    expect(staging.conflictVoiceIds.value).toEqual([voiceId]) // still offered while nothing is decided
    expect(staging.apply()).toBe(true)
    await nextTick()
    expect(staging.conflictVoiceIds.value.length).toBe(0)
    expect([...staging.pendingVoiceIds.value]).toEqual([])

    // --- and once more, this time taking the draft back ------------------------------------------
    staging.setVoiceDescription(voiceId, 'parked-draft')
    await nextTick()
    staging.setEditorOpen(false)
    await nextTick()
    gtracks.applyEditTransaction((live) => { live.setVoiceDescription(voiceId, 'edited-in-graph-2') }, 'test-live')
    await nextTick()
    staging.setEditorOpen(true)
    await nextTick()
    await nextTick()
    expect(staging.conflictVoiceIds.value).toEqual([voiceId])

    // «Вернуться к правкам» puts the draft back on top of the current document, and «Применить» lights.
    expect(staging.returnToParkedDraft()).toBe(1)
    await nextTick()
    expect(staging.conflictVoiceIds.value.length).toBe(0)
    expect(staging.hasPending.value).toBe(true)

    // --- applying retires the draft: the banner and the warning icon go out together ---------------
    expect(staging.apply()).toBe(true)
    await nextTick()
    expect(staging.pendingCount.value).toBe(0)
    expect([...staging.pendingVoiceIds.value]).toEqual([])
    expect(staging.conflictVoiceIds.value.length).toBe(0)
    expect(gtracks.voices.value.find((v) => v.id === voiceId)?.description).toBe('parked-draft')

    // --- the editor's own undo walks the staging cursor (TE4.6/TE-D13) ----------------------------
    staging.setVoiceDescription(voiceId, 'undo-me')
    await nextTick()
    expect(staging.canUndo.value).toBe(true)
    expect(staging.undo()).toBe(true)
    await nextTick()
    expect(staging.pendingCount.value).toBe(0)
    expect(staging.canRedo.value).toBe(true)
  })
})
