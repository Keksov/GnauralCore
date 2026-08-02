// JF1.1 (journal-first JF-D2): write-through — the .gnaural file follows the journal. This is the
// same singleton-boot harness as track-editor-staging.test.ts (bun isolates module registries per
// test file, so the shared lanes singleton here is fresh): the real audio store, the real shared
// lane model, fetch stubbed. It proves the client side of the contract end-to-end:
//   - an edit schedules ONE debounced save (undo-log tick), a burst coalesces into one write;
//   - the posted document is the patched XML carrying the QUANTIZED value (gtrack-model JF1.1);
//   - the post-save reload lands in the cheap buildModel guard («content equals the edited state;
//     markSaved») — history kept, model NOT rebuilt, dirty cleared — because quantization makes the
//     round trip exact.
// The server half (the file actually changing on disk, the watcher echo) is the live check on
// PAUSE JF1.4.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/auto-file-write.gnaural'

/** Same wire shape as the staging harness: two voices, two segments each (3 points per voice). */
function scheduleFixture(v0p1Base: number): unknown {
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
    description: 'auto write-through smoke test',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      // JF7.6: a REAL dump wraps — the last segment ENDS on the first point's values (the cyclic
      // format has no slot of its own). The fixture must obey that or it tests a state the pipeline
      // cannot produce (it did, and that hid the mirror invariant).
      voice(0, 'alpha', [
        segment(0, 0, 0, 30, { baseFreqEnd: v0p1Base }),
        segment(0, 1, 30, 60, { baseFreqStart: v0p1Base, beatFreqHalfEnd: 5 }),
      ]),
      voice(1, 'beta', [segment(1, 0, 0, 30), segment(1, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
    ],
  }
}

/** The document the editor "reads from disk" — voice ids must match the schedule for the patcher. */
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

// What /api/audio/schedule serves — the test moves it to the EDITED state before the debounced save
// fires, standing in for the dump of the just-written file (quantization makes them equal).
let scheduleJson: unknown = scheduleFixture(200)
let mtime = 1000
const savedBodies: { content: string; expectedModifiedAtMs: number }[] = []

// JF7.4: lets a test park the save request and release it after another edit has landed.
let holdSave = false
let releaseHeld: (() => void) | null = null
const releaseSave = (): void => { holdSave = false; releaseHeld?.(); releaseHeld = null }

const originalFetch = globalThis.fetch
const originalInfo = console.info

beforeAll(() => {
  console.info = () => { /* the singletons narrate; the assertions read state, not text (JF7.8) */ }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(init?.body ?? '{}') as { content: string; expectedModifiedAtMs: number }
      savedBodies.push(req)
      // JF7.4: the stub must behave like a FILE — what the schedule endpoint serves next is what was
      // just written. (Before this, the test set the served schedule by hand and a second save could
      // legitimately reload stale content, which masked the very race being tested.)
      const written = [...req.content.matchAll(/basefreq="([\d.]+)"/g)]
      if (written.length >= 2) scheduleJson = scheduleFixture(Number(written[1]![1]))
      if (holdSave) await new Promise<void>((resolve) => { releaseHeld = resolve })
      mtime += 1
      return new Response(JSON.stringify({ filePath: FILE, changed: true, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleJson), { headers: { 'content-type': 'application/json' } })
    }
    // Undo-log / project-store transports degrade to "no persistence" — same as the staging harness.
    throw new Error('auto-file-write.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
})

describe('JF1.1 write-through auto-save (real singletons)', () => {
  test('an edit debounces into one quantized save; the reload hits the cheap markSaved guard', async () => {
    setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    await nextTick()
    expect(gtracks.lanes.value.length).toBeGreaterThan(0)

    const pointIds = (): string[] =>
      (gtracks.model.value?.schedule.voices ?? []).flatMap((v) => v.points.map((p) => p.id))
    const modelBefore = gtracks.model.value
    const idsBefore = pointIds()
    expect(idsBefore.length).toBeGreaterThan(0)

    // --- one edit with a drag-grade float -----------------------------------------------------
    const ok = gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 123.4567), 'point-edit')
    expect(ok).toBe(true)
    expect(gtracks.dirty.value).toBe(true)
    // The "file" now dumps the edited (quantized) content once the save lands.
    scheduleJson = scheduleFixture(123.457)

    await Bun.sleep(700)
    await nextTick()

    expect(savedBodies.length).toBe(1)
    expect(savedBodies[0]!.content).toContain('basefreq="123.457"')
    expect(savedBodies[0]!.content).not.toContain('123.4567')
    // Guard #2, not a rebuild: dirty cleared, the history step survived.
    expect(gtracks.dirty.value).toBe(false)
    expect(gtracks.canUndo.value).toBe(true)
    // JF7.8: assert the guard by BEHAVIOUR, not by a trace line — the trail is switched off in daily
    // use, and keying on it made this check pass vacuously the moment the flag flipped. A full
    // rebuild constructs a new model and re-mints every point id (that id churn is what broke the
    // journal in the first place); the markSaved guard keeps the very same points.
    expect(gtracks.model.value).toBe(modelBefore)
    expect(pointIds()).toEqual(idsBefore)

    // --- a burst coalesces into a single follow-up write --------------------------------------
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 150.1111), 'point-edit')
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 150.2222), 'point-edit')
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 150.3333), 'point-edit')
    scheduleJson = scheduleFixture(150.333)

    await Bun.sleep(700)
    await nextTick()

    expect(savedBodies.length).toBe(2)
    expect(savedBodies[1]!.content).toContain('basefreq="150.333"')
    expect(gtracks.dirty.value).toBe(false)

    // --- clean state writes nothing -----------------------------------------------------------
    await Bun.sleep(400)
    expect(savedBodies.length).toBe(2)
  })

  // JF7.4 (owner, 2026-08-02: «подвигал точку, вышел, открыл заново — в журнале ничего нет»). The
  // auto-write fires every 250 ms, so an edit lands WHILE a save is in flight and its reload carries
  // a document one edit BEHIND the model. Rebuilding on it dropped that edit and re-minted every
  // point id, after which the history steps — and the journal commits written from them — named ids
  // no state in the chain ever had, and the journal could no longer be adopted at reopen.
  test('an edit made DURING a save survives, and the point ids stay stable', async () => {
    const gtracks = useSharedGtrackLanes()
    const voiceId = 0
    const idsBefore = gtracks.voices.value.find((v) => v.id === voiceId)!.points.map((p) => p.id)
    const stepsBefore = gtracks.undoSteps.value.length

    // The save's reload must carry the state as of the FIRST edit only.
    gtracks.applyEditTransaction((m) => m.setPointField(voiceId, 1, 'baseFreq', 171.5), 'point-edit')
    scheduleJson = scheduleFixture(171.5)
    holdSave = true // the POST parks until we release it — the race window
    await Bun.sleep(400) // the debounce fires and the save is now in flight

    // …and the user edits again while it is in flight.
    gtracks.applyEditTransaction((m) => m.setPointField(voiceId, 1, 'baseFreq', 172.75), 'point-edit')
    releaseSave()
    await Bun.sleep(600)
    await nextTick()

    // The second edit is still in the model (not clobbered by the stale reload)…
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points[1]!.baseFreq).toBe(172.75)
    // …both edits are in the journal…
    expect(gtracks.undoSteps.value.length).toBe(stepsBefore + 2)
    // …and every point kept its identity, so the journal's deltas stay applicable.
    expect(gtracks.voices.value.find((v) => v.id === voiceId)!.points.map((p) => p.id)).toEqual(idsBefore)
  })

  // JF1.2 (JF-D9): the two conflict detectors + both resolutions, on the same booted singletons.
  test('external mtime → the write is held and the conflict raised; «оставить моё» overwrites', async () => {
    const gtracks = useSharedGtrackLanes()
    const baseline = savedBodies.length
    mtime += 100 // an external program touched the file since our last write
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 151.5), 'point-edit')
    scheduleJson = scheduleFixture(151.5)
    await Bun.sleep(500)
    expect(savedBodies.length).toBe(baseline) // no write happened
    expect(gtracks.fileConflict.value).not.toBeNull()
    expect(gtracks.dirty.value).toBe(true)
    // further edits must not schedule writes while the conflict pends
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 152), 'point-edit')
    scheduleJson = scheduleFixture(152)
    await Bun.sleep(400)
    expect(savedBodies.length).toBe(baseline)
    gtracks.resolveFileConflict('keepMine')
    await Bun.sleep(500)
    expect(gtracks.fileConflict.value).toBeNull()
    expect(savedBodies.length).toBe(baseline + 1)
    expect(savedBodies[savedBodies.length - 1]!.content).toContain('basefreq="152"')
    expect(gtracks.dirty.value).toBe(false)
  })

  test('an external reload while dirty is HELD; «перечитать» adopts the external state', async () => {
    const gtracks = useSharedGtrackLanes()
    const audio = useAudioStore() as unknown as Record<string, unknown>
    const baseline = savedBodies.length
    gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 153.5), 'point-edit')
    // an external write lands before the debounced save: new content arrives via the watcher reload
    const external = scheduleFixture(190) as Record<string, unknown>
    external.description = 'external edit'
    scheduleJson = external
    mtime += 100
    await (audio.loadGnauralSchedule as (p: string, f: boolean) => Promise<void>)(FILE, true)
    await nextTick()
    expect(gtracks.fileConflict.value).not.toBeNull()
    // the model kept OUR unwritten edit while the reload is held
    const held = gtracks.voices.value.find((v) => v.id === 0)!
    expect(held.points[1]!.baseFreq).toBe(153.5)
    await Bun.sleep(400) // the pending auto-write fires into the suspension — nothing written
    expect(savedBodies.length).toBe(baseline)
    gtracks.resolveFileConflict('reload')
    await nextTick()
    expect(gtracks.fileConflict.value).toBeNull()
    const adopted = gtracks.voices.value.find((v) => v.id === 0)!
    expect(adopted.points[1]!.baseFreq).toBe(190)
    expect(gtracks.dirty.value).toBe(false)
    await Bun.sleep(400)
    expect(savedBodies.length).toBe(baseline) // adopting the external state writes nothing
  })
})
