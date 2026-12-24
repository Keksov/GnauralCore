// GAF3.4 (gnauralcore-audit-fixes, GAF-D7) — журнал правок слоя дорожек отдельным модулем.
//
// Модуль поднимается сам по себе, с настоящей моделью и настоящей очередью журнала, без слоя: порядок объявлений
// внутри него иначе проверял бы только живой редактор. Правила усыновления, веток и слияния заперты своими файлами
// (undo-log-adoption, undo-log-sync, undo-branch-merge, f0019, f0024), здесь — договор со слоем: когда журнал
// пишется, от чего считает, что забывает и в какой миг разрешает разбирать секции проекта.
//
// Подменён один шов — fetch; стаб отвечает только за свой проект и подтверждает ровно принятое (очередь журнала —
// модуль на весь прогон bun, см. reset-initial-clear-history.test.ts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { effectScope, shallowRef, type EffectScope } from 'vue'

import type { GnauralScheduleData, ProjectUndoLogChainResponse } from '../protocol'
import { GTrackModel } from './gtrack-model'
import { createLaneUndoLog, type LaneUndoLogDeps } from './lane-undo-log'
import { flushPendingProjectWritesAwaited } from './use-project'

const FILE = 'C:/probe/gaf34-lane-undo-log.gnaural'
const PROJECT_ID = 'gaf34-project'

const segment = (startSec: number, endSec: number) => ({
  startSec, endSec, durationSec: endSec - startSec, baseFreqStart: 181, baseFreqEnd: 181,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
})
const DUMP = {
  title: 'gaf34', author: 'a', description: '', totalTimeSec: 60, loopCount: 1, overallVolL: 1, overallVolR: 1,
  stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 0, type: 'binaural', typeIndex: 0, description: 'alpha', hidden: false, muted: false, mono: false, color: null,
    audioFilePath: '', totalDurationSec: 60, entryCount: 2, entries: [segment(0, 30), segment(30, 60)],
  }],
} as unknown as GnauralScheduleData

interface Commit { readonly cid: string; readonly parent: string | null; readonly type: string }
let appended: Commit[] = []
let cleared = 0
const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })
const EMPTY_REFS = { main: null, head: null, tags: {} }

beforeAll(() => {
  console.info = () => {}
  console.warn = () => {}
  globalThis.fetch = (async (aInput: unknown, aInit?: { body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    const body = JSON.parse(aInit?.body ?? '{}') as { id?: string; commits?: Commit[] }
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID, dir: 'C:/probe/projects/gaf34', sourceStatus: 'ok', createdAt: '', updatedAt: '', sections: [],
        source: { path: FILE, name: 'gaf34-lane-undo-log.gnaural', bytes: 9, mtimeMs: 1, hash: 'h' }, undoJournalBytes: null, projectBytes: 0,
      })
    }
    if (url.includes('/undo-log/clear')) { if (body.id === PROJECT_ID) cleared += 1; return json(null) }
    if (url.includes('/undo-log/append')) {
      const commits = body.commits ?? []
      if (body.id === PROJECT_ID) appended.push(...commits)
      const main = commits[commits.length - 1]?.cid ?? null
      return json({ id: body.id, appended: commits.length, skipped: 0, rejectedFrom: null, refs: { ...EMPTY_REFS, main } })
    }
    if (url.includes('/undo-log/branches')) return json({ id: PROJECT_ID, branches: [] })
    if (url.includes('/undo-log')) return json({ id: PROJECT_ID, commits: [], refs: EMPTY_REFS, hasMore: false })
    return json({})
  }) as typeof fetch
})
afterAll(async () => {
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

/** Дождаться отправки: номер проекта узнаётся асинхронно, и пачка встаёт в очередь только после него. */
async function sent(): Promise<void> {
  await Bun.sleep(5)
  await flushPendingProjectWritesAwaited(2000)
}

let scope: EffectScope
beforeEach(() => { appended = []; cleared = 0; scope = effectScope(true) })
afterEach(async () => { await sent(); scope.stop() }) // неотправленное одного теста не приезжает в следующий

function make() {
  const m = new GTrackModel(DUMP)
  const model = shallowRef<GTrackModel | null>(m)
  const refreshed: boolean[] = []
  const log = scope.run(() => createLaneUndoLog({
    filePath: shallowRef<string | null>(FILE),
    model: model as unknown as LaneUndoLogDeps['model'],
    preparseVoiceIds: () => [],
    settleLiveEdit: () => {},
    syncSchedule: () => {},
    refreshEditState: (aPersist = true) => { refreshed.push(aPersist) },
    withReplayProbe: (aRun) => aRun(),
    reportDeltaIdMismatch: () => {},
  }))!
  log.reset(DUMP)
  log.pinBase(m)
  const edit = (aBase: number): void => {
    const before = [...m.historySteps]
    m.edit(() => { m.replaceVoicePoints(0, m.schedule.voices[0]!.points.map((p, i) => (i === 1 ? { ...p, baseFreq: aBase } : p))) }, 'point-edit')
    log.sync(m, before)
  }
  const open = (aChain: ProjectUndoLogChainResponse | null, aAdopted: () => void = () => {}, aCurrent: () => boolean = () => true) =>
    log.adoptOnOpen(m as never, FILE, aChain, null, aCurrent, aAdopted)
  return { m, model, log, edit, open, refreshed }
}
const emptyChain = (aTags: Record<string, string> = {}): ProjectUndoLogChainResponse =>
  ({ id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: aTags }, hasMore: false }) as unknown as ProjectUndoLogChainResponse

describe('открытие', () => {
  test('секции проекта разрешено разбирать СРАЗУ, как журнал лёг, — не микрозадачей позже', () => {
    const { open } = make()
    let adopted = 0
    void open(emptyChain(), () => { adopted += 1 })
    expect(adopted).toBe(1)
  })

  test('журнал не прочитался — секции разбираются всё равно, а правки на сервер не идут', async () => {
    const { log, edit, open } = make()
    let adopted = 0
    void open(null, () => { adopted += 1 })
    expect(adopted).toBe(1)
    edit(190)
    await sent()
    expect(appended).toEqual([])
    expect(log.undoLogCidAt(1)).toBeNull()
  })

  test('модель сменилась, пока дочитывали боковую цепочку, — ни журнала, ни разбора секций', async () => {
    const { log, open, model } = make()
    let adopted = 0
    const chain = {
      ...emptyChain(), refs: { main: 'm', head: 'h', tags: {} },
      commits: [{ cid: 'm', parent: null, type: 'snapshot', seq: 1, atMs: 0, payload: { sig: 'чужая', schedule: null } }],
    } as unknown as ProjectUndoLogChainResponse
    const done = open(chain, () => { adopted += 1 })
    model.value = null
    await done
    expect(adopted).toBe(0)
    expect(log.undoLogCidAt(0)).toBeNull()
  })
})

describe('синхронизация', () => {
  test('первая правка укореняет журнал базовым снимком, дальше — шаги, каждый на предыдущем', async () => {
    const { m, log, edit, open } = make()
    void open(emptyChain())
    edit(190)
    edit(200)
    await sent()
    const [first, second] = m.historySteps
    expect(appended.map((c) => c.type)).toEqual(['snapshot', 'delta', 'delta'])
    expect(appended.map((c) => c.parent)).toEqual([null, appended[0]!.cid, first!.id])
    expect(log.undoLogCidAt(2)).toBe(second!.id)
    expect(log.positionOf(first!.id, m.historySteps)).toBe(1)
  })

  test('правка после отмены растёт от позиции курсора: брошенный хвост остаётся веткой', async () => {
    const { m, edit, open } = make()
    void open(emptyChain())
    edit(190)
    edit(200)
    const kept = m.historySteps[0]!.id
    m.undo()
    edit(210)
    await sent()
    expect(appended[appended.length - 1]!.parent).toBe(kept)
  })

  test('до усыновления после новой модели журнал молчит', async () => {
    const { log, edit, open } = make()
    void open(emptyChain())
    log.reset(DUMP)
    edit(190)
    await sent()
    expect(appended).toEqual([])
  })
})

describe('забывание', () => {
  test('«очистить всё» стирает журнал сервера, и следующая правка укореняет его заново', async () => {
    const { m, log, edit, open } = make()
    void open(emptyChain({ метка: 'x' }))
    edit(190)
    await sent()
    expect(log.undoTags.value).toEqual({ метка: 'x' })
    m.clearHistory('all', 0)
    log.trim('all', 0)
    log.pinBase(m)
    await sent()
    expect(cleared).toBe(1)
    expect(log.undoTags.value).toEqual({})
    expect(log.undoLogCidAt(0)).toBeNull()
    appended = []
    edit(200)
    await sent()
    expect(appended.map((c) => c.type)).toEqual(['snapshot', 'delta'])
  })

  test('«очистить старое» сдвигает позиции вслед за историей', () => {
    const { m, log, edit, open } = make()
    void open(emptyChain())
    edit(190)
    edit(200)
    const at1 = log.undoLogCidAt(1)
    m.clearHistory('before', 1)
    log.trim('before', 1)
    expect(log.undoLogCidAt(0)).toBe(at1)
  })
})
