// noise-voice NV2.2: the three ways a whole voice is REPLACED in the live model — «Применить» on a row of the track
// journal, «Применить» on a commit of the project log, and the XML hatch — carry the properties of «Шум» as well as its
// points. Each lists the fields of a voice by hand, and a forgotten one answers «done» and keeps the old sound.
//
// The real functions over the real model; one seam is replaced — fetch, answering only for this file and project.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, shallowRef } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { useAudioStore } from '../stores/audio'
import { GTrackModel } from './gtrack-model'
import { createLaneUndoLog, type LaneUndoLogDeps } from './lane-undo-log'
import { voiceOwnValues } from './noise-voice'
import { useGtrackLanes } from './use-gtrack-lanes'
import { flushPendingProjectWritesAwaited } from './use-project'
import { buildTrackEditor } from './use-track-editor'
import { buildTrackHistorySource } from './use-track-history-source'
import { pointValues } from './voice-point-params'

const LOG_FILE = 'C:/probe/nv22-log.gnaural'
const HATCH_FILE = 'C:/probe/nv22-hatch.gnaural'
const PROJECT_ID = 'nv22-project'
const OWN = { noiseColor: 'brown', noiseFlowKind: 'loudness', noiseFlowEars: 'separate' } as const
const OTHER = { noiseColor: 'white', noiseFlowKind: 'brightness', noiseFlowEars: 'common' } as const

const dump = (aOwn: object, aFlow: number): GnauralScheduleData => ({
  title: 'nv22', author: 'a', description: '', totalTimeSec: 20, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 0, type: 'noise', typeIndex: 8, description: 'sea', hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
    totalDurationSec: 20, entryCount: 2,
    entries: [0, 10].map((startSec) => ({
      startSec, endSec: startSec + 10, durationSec: 10, baseFreqStart: 0, baseFreqEnd: 0, beatFreqHalfStart: 0, beatFreqHalfEnd: 0,
      volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1, noiseFlowStart: aFlow, noiseFlowEnd: aFlow,
      noiseFlowRateStart: 12, noiseFlowRateEnd: 12, noiseWidthStart: 60, noiseWidthEnd: 60,
    })),
    ...aOwn,
  }],
}) as unknown as GnauralScheduleData

const HATCH_XML = [
  '<schedule>', '<voice>', '<description>sea</description>', '<id>0</id>', '<type>8</type>', '<voice_mono>0</voice_mono>', '<entrycount>1</entrycount>',
  '<entries>', '<entry duration="20" basefreq="0" beatfreq="0" volume_left="1" volume_right="1"/>', '</entries>', '</voice>', '</schedule>',
].join('\n')

interface Commit { readonly cid: string; readonly parent: string | null; readonly type: string }
let commits: Commit[] = []
const original = { fetch: globalThis.fetch, info: console.info, warn: console.warn }
const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  console.info = () => {}
  console.warn = () => {}
  globalThis.fetch = (async (aInput: unknown, aInit?: { body?: string }) => {
    const url = new URL(typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? ''), 'http://local')
    const path = url.pathname
    const body = JSON.parse(aInit?.body ?? '{}') as { id?: string; path?: string; commits?: Commit[] }
    if (path.endsWith('/api/projects/open') && body.path === LOG_FILE) {
      return json({
        id: PROJECT_ID, dir: 'C:/probe/projects/nv22', sourceStatus: 'ok', createdAt: '', updatedAt: '', sections: [],
        source: { path: LOG_FILE, name: 'nv22-log.gnaural', bytes: 9, mtimeMs: 1, hash: 'h' }, undoJournalBytes: null, projectBytes: 0,
      })
    }
    if (path.endsWith('/undo-log/append')) {
      const added = body.commits ?? []
      if (body.id === PROJECT_ID) commits.push(...added)
      return json({ id: body.id, appended: added.length, skipped: 0, rejectedFrom: null, refs: { main: added.at(-1)?.cid ?? null, head: null, tags: {} } })
    }
    if (path.endsWith('/undo-log/branches')) return json({ id: PROJECT_ID, branches: [] })
    if (path.endsWith('/undo-log')) {
      const chain: Commit[] = []
      for (let at = url.searchParams.get('from'); at !== null;) {
        const commit = commits.find((c) => c.cid === at)
        if (commit === undefined) break
        chain.push(commit)
        at = commit.type === 'snapshot' ? null : commit.parent
      }
      return json({ id: PROJECT_ID, commits: chain, refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (path.endsWith('/api/audio/editor/validate')) return json({ issues: [], schedule: dump(OTHER, 75) })
    if (path.endsWith('/api/audio/editor')) return json({ filePath: HATCH_FILE, content: HATCH_XML })
    return json({})
  }) as typeof fetch
})
afterAll(async () => {
  await flushPendingProjectWritesAwaited(2000)
  Object.assign(globalThis, { fetch: original.fetch })
  Object.assign(console, { info: original.info, warn: original.warn })
})

const until = async (aWhat: string, aDone: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000
  while (!aDone()) {
    if (Date.now() >= deadline) throw new Error(`not within 5 s: ${aWhat}`)
    await Bun.sleep(10)
  }
}

/** Lanes of our own on a store of our own: the shared ones carry a neighbour file's model, and follow its store. */
async function withLanes(aBody: (aLanes: ReturnType<typeof useGtrackLanes>) => Promise<void> | void): Promise<void> {
  const neighbour = getActivePinia()
  setActivePinia(createPinia())
  const scope = effectScope(true)
  try {
    const schedule = ref<GnauralScheduleData | null>(null)
    const gtracks = scope.run(() => useGtrackLanes(schedule, ref<string | null>(null)))!
    schedule.value = dump(OWN, 40)
    await until('the lane is built', () => gtracks.lanes.value.length > 0)
    await scope.run(() => aBody(gtracks))
  } finally {
    scope.stop()
    setActivePinia(neighbour)
  }
}

test('«Применить» on a row of the track journal brings the properties and the curves back', () => withLanes(async (gtracks) => {
  const source = buildTrackHistorySource(gtracks, ref<number | null>(gtracks.lanes.value[0]!.id))
  const start = source.undoSteps.value.length
  expect(gtracks.applyEditTransaction((m) => m.setVoiceOwnValues(0, OTHER), 'voice-own')).toBe(true)
  expect(gtracks.applyEditTransaction((m) => m.setPointFields(0, 1, { noiseFlow: 75 }), 'point-edit')).toBe(true)
  await nextTick()
  expect(voiceOwnValues(gtracks.getVoice(0)!)).toEqual(OTHER)
  expect(source.rollbackToCursor(start)).toBe(true)
  expect(voiceOwnValues(gtracks.getVoice(0)!)).toEqual(OWN)
  expect(gtracks.getVoice(0)!.points[1]!.noiseFlow).toBe(40)
}))

test('«Применить» on a commit of the project log does too, when the properties are all that differs', async () => {
  const m = new GTrackModel(dump(OWN, 40))
  const model = shallowRef<GTrackModel | null>(m)
  const scope = effectScope(true)
  const log = scope.run(() => createLaneUndoLog({
    filePath: shallowRef<string | null>(LOG_FILE), model: model as unknown as LaneUndoLogDeps['model'], preparseVoiceIds: () => [],
    settleLiveEdit: () => {}, syncSchedule: () => {}, refreshEditState: () => {}, withReplayProbe: (aRun) => aRun(), reportDeltaIdMismatch: () => {},
  }))!
  log.reset(dump(OWN, 40))
  log.pinBase(m)
  const chain = { id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false }
  void log.adoptOnOpen(m as never, LOG_FILE, chain as never, null, () => true, () => {})
  const edit = (aOwn: object): void => {
    const before = [...m.historySteps]
    m.edit(() => m.setVoiceOwnValues(0, aOwn), 'voice-own')
    log.sync(m, before)
  }
  edit({ noiseColor: 'pink' })
  edit(OTHER)
  await until('both steps are sent', () => commits.filter((c) => c.type === 'delta').length === 2)
  const first = commits.find((c) => c.type === 'delta')!.cid
  expect(await log.checkoutUndoCommit(first)).toBe('ok')
  expect(voiceOwnValues(m.schedule.voices[0]!)).toEqual({ ...OWN, noiseColor: 'pink' })
  scope.stop()
})

test('the XML hatch: the properties and the curves of the pasted block reach the model', () => withLanes(async (gtracks) => {
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = HATCH_FILE
  audio.selectedNode = { path: HATCH_FILE, fileKind: 'gnaural', name: 'nv22-hatch.gnaural' }
  const editor = buildTrackEditor(gtracks)
  expect(await editor.replaceVoiceXml(0, HATCH_XML.split('\n').slice(1, -1).join('\n'))).toEqual({ ok: true })
  const voice = gtracks.getVoice(0)!
  expect(voiceOwnValues(voice)).toEqual(OTHER)
  expect(voice.points.map((p) => pointValues(p).noiseFlow)).toEqual([75, 75, 75])
}))
