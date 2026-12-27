// JF4.2: the editor is a VIEW of the live model — no staging copy, no drafts, no parking. This is the
// successor of the TE4.8 phase-D smoke test and of its JF3.1 rewrite: same harness (real audio store,
// real shared lane model, real editor singleton, fetch stubbed), asserting what is left — the
// singletons boot, a table edit is a live edit with a journal step, the editor follows edits made
// elsewhere, and its undo IS the global undo.
//
// The schedule fetch is the only stubbed endpoint; everything else throws («network disabled»), which
// also exercises the auto-write failure path (JF1.1 catches and retries — tolerated noise here).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useTrackEditor } from './use-track-editor'
import { GNAURAL_MAX_POINT_TIME_SEC } from './voice-duration-limit'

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
    const staging = useTrackEditor()
    await nextTick()

    const lane = gtracks.lanes.value[0]
    expect(lane).toBeDefined()
    const voiceId = lane!.voiceIds[0]!
    staging.retarget(lane!.id)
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

    // --- 2) the editor FOLLOWS the document: an edit made elsewhere (the graph) while the editor is
    //        open must show through immediately. Under staging this needed a resync watch and, when
    //        the copy was dirty, produced the parked draft the owner kept meeting. ------------------
    staging.applyTableAction({
      kind: 'apply-row',
      voiceId,
      pointIndex: 1,
      values: { baseFreq: 150.5, beatFreq: 12, volL: 0.9, volR: 0.9 },
    })
    await nextTick()
    const moved = gtracks.applyEditTransaction((m) => m.setPointField(voiceId, 1, 'baseFreq', 160.25), 'point-edit')
    expect(moved).toBe(true)
    await nextTick()
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[1]!.baseFreq).toBe(160.25)
    // The editor row is the same number — one model, one truth.
    expect(staging.voiceGroups(voiceId)[0]!.rows[1]!.baseFreq).toBe(160.25)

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
    expect(staging.voices.value.find((row) => row.id === voiceId)!.description).toBe('alpha renamed')
  })
})

// point-time-bound PTB-D3 (F-0121): the editor's point table is the SAME cell as the group table's, so it
// refuses a time past the engine's limit the same way — not live, not on commit, not in «Apply all». T-05
// 2026-11-22 found this branch open: «1492» typed on to «149226» went live through applyFieldEdit, the
// cell's commit refused it and sent live-end, and settleLiveEdit committed the refused value as a step.
// Runs on the singletons the test above booted (same file — bun shares modules between files, so a second
// file would have to rebuild them).
describe('track editor point table: time past the engine limit (PTB-D3)', () => {
  test('live typing on to the limit and past it, live-end, commit, «Apply all» — nothing lands', async () => {
    const gtracks = useSharedGtrackLanes()
    const staging = useTrackEditor()
    const voiceId = gtracks.lanes.value[0]!.voiceIds[0]!
    const times = (): number[] => gtracks.voices.value.find((v) => v.id === voiceId)!.points.map((p) => p.timeSec)
    const before = times()
    const last = before.length - 1
    const steps = gtracks.undoSteps.value.length

    // The fuzz gesture: a legal time typed on to an illegal one — the refusal takes the model back to
    // where the typing began, and the cell's end settles nothing.
    staging.applyTableAction({ kind: 'apply-row-time', voiceId, pointIndex: last, timeSec: 14922, live: true })
    await nextTick()
    expect(times()[last]).toBe(14922)
    staging.applyTableAction({ kind: 'apply-row-time', voiceId, pointIndex: last, timeSec: 149226, live: true })
    await nextTick()
    expect(times()).toEqual(before)
    staging.applyTableAction({ kind: 'live-end' })
    await nextTick()
    expect(times()).toEqual(before)
    expect(gtracks.undoSteps.value.length).toBe(steps)

    // Straight to the refused value, and its commit.
    staging.applyTableAction({ kind: 'apply-row-time', voiceId, pointIndex: last, timeSec: 1.5e31, live: true })
    staging.applyTableAction({ kind: 'apply-row-time', voiceId, pointIndex: last, timeSec: 1.5e31 })
    staging.applyTableAction({ kind: 'live-end' })
    await nextTick()
    expect(times()).toEqual(before)
    expect(gtracks.undoSteps.value.length).toBe(steps)

    // «Apply all» with one row past the limit: the whole batch is refused, the legal row's value too.
    const values = { baseFreq: 333, beatFreq: 12, volL: 0.9, volR: 0.9 }
    staging.applyTableAction({
      kind: 'apply-all-rows',
      rows: [
        { voiceId, pointIndex: 0, values, timeSec: 0 },
        { voiceId, pointIndex: last, values, timeSec: 1e12 },
      ],
    })
    await nextTick()
    expect(times()).toEqual(before)
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[0]!.baseFreq).not.toBe(333)
    expect(gtracks.undoSteps.value.length).toBe(steps)

    // At the limit the cell works as before: one step.
    staging.applyTableAction({ kind: 'apply-row-time', voiceId, pointIndex: last, timeSec: GNAURAL_MAX_POINT_TIME_SEC })
    await nextTick()
    expect(times()[last]).toBe(GNAURAL_MAX_POINT_TIME_SEC)
    expect(gtracks.undoSteps.value.length).toBe(steps + 1)
  })
})

describe('sam-voice SAM-D9: «Моно» у голоса SAM', () => {
  // Голоса добавляются в ту модель, что жива сейчас: в полном прогоне общий слой дорожек держит файл соседа.
  test('не включается; включённое в файле выключается', async () => {
    const gtracks = useSharedGtrackLanes()
    const staging = useTrackEditor()
    const add = (mono: boolean): number =>
      gtracks.addVoice({ type: 'sam', typeIndex: 7, audioFilePath: '', description: `sam-${mono}`, mono, color: null, points: [0, 60].map((timeSec) => ({ timeSec, baseFreq: 200, beatFreqHalf: 5, volL: 0.5, volR: 0.5, samDepth: 90 })) }, { modes: ['base'] })!
    const steps = gtracks.undoSteps.value.length
    const [plain, wasMono] = [add(false), add(true)]
    let edits = 2
    try {
      const mono = (id: number): boolean => gtracks.voices.value.find((v) => v.id === id)!.mono
      expect([mono(plain), mono(wasMono)]).toEqual([false, true])
      staging.retarget(gtracks.lanes.value.find((l) => l.voiceIds.includes(plain))!.id)
      await nextTick()
      expect(staging.voices.value.find((row) => row.id === plain)!.monoRefusal).toBe('audio.samMonoHint')
      staging.setVoiceMono(plain, true)
      expect(mono(plain)).toBe(false)
      expect(gtracks.undoSteps.value).toHaveLength(steps + 2)
      staging.setVoiceMono(wasMono, false)
      edits += 1
      expect(mono(wasMono)).toBe(false)
    } finally {
      for (let i = 0; i < edits; i += 1) gtracks.undoEdit() // соседям — прежняя модель
    }
  })
})

describe('noise-voice NV4.1: «Шум» в редакторе дорожки', () => {
  test('цвет, вид и уши правятся по одному, каждый — шаг журнала; «Моно» не включается, включённое выключается', async () => {
    const gtracks = useSharedGtrackLanes()
    const staging = useTrackEditor()
    const own = { noiseColor: 'pink', noiseFlowKind: 'both', noiseFlowEars: 'common' }
    const add = (typeIndex: number, mono: boolean): number =>
      gtracks.addVoice({ type: typeIndex === 8 ? 'noise' : 'binaural', typeIndex, audioFilePath: '', description: `n-${typeIndex}-${mono}`, mono, color: null, points: [0, 60].map((timeSec) => ({ timeSec, baseFreq: 0, beatFreqHalf: 0, volL: 0.5, volR: 0.4 })) }, { modes: ['base'] })!
    const [plain, wasMono, tone] = [add(8, false), add(8, true), add(0, false)]
    const start = gtracks.undoSteps.value.length
    let edits = 3
    try {
      const row = (id: number) => {
        staging.retarget(gtracks.lanes.value.find((l) => l.voiceIds.includes(id))!.id)
        return staging.voices.value.find((v) => v.id === id)!
      }
      expect([row(plain).own, row(plain).monoRefusal]).toEqual([own, 'audio.noiseMonoHint'])
      expect([row(tone).own, row(tone).monoRefusal]).toEqual([{}, null])
      expect(structuredClone(row(plain).own)).toEqual(own)

      const points = JSON.stringify(gtracks.getVoice(plain)!.points)
      const steps = (): number => gtracks.undoSteps.value.length - start
      staging.setVoiceOwnValue(plain, 'noiseColor', 'brown')
      staging.setVoiceOwnValue(plain, 'noiseFlowKind', 'loudness')
      staging.setVoiceOwnValue(plain, 'noiseFlowEars', 'separate')
      expect(row(plain).own).toEqual({ noiseColor: 'brown', noiseFlowKind: 'loudness', noiseFlowEars: 'separate' })
      expect(JSON.stringify(gtracks.getVoice(plain)!.points)).toBe(points)
      expect(steps()).toBe(3)
      edits += 3
      staging.setVoiceOwnValue(plain, 'noiseColor', 'brown') // то же значение — не правка
      staging.setVoiceOwnValue(tone, 'noiseColor', 'white') // у другого типа свойства нет
      staging.setVoiceMono(plain, true)
      expect(steps()).toBe(3)
      gtracks.undoEdit()
      edits -= 1
      expect(row(plain).own.noiseFlowEars).toBe('common')

      staging.setVoiceMono(wasMono, false)
      edits += 1
      expect(gtracks.getVoice(wasMono)!.mono).toBe(false)
    } finally {
      for (let i = 0; i < edits; i += 1) gtracks.undoEdit() // соседям — прежняя модель
      await nextTick()
    }
  })
})
