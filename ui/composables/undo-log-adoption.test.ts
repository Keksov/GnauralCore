// undo-versioned-log VL4.2: chain <-> history-window mapping (see undo-log-adoption.ts).
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import { GTrackModel, createGTrackHistory, normalizeScheduleData } from './gtrack-model'
import type { GTrackUndoStep } from './gtrack-model'
import { commitToStep, planExternalChangeAdoption, planUndoLogAdoption, stepToCommitInput, undoLogHasEarlierHistory } from './undo-log-adoption'

const step = (id: string, atMs = 1): GTrackUndoStep => {
  return { id, kind: 'point-edit', label: 'voice', atMs, voices: [] }
}

let seq = 0
const deltaCommit = (cid: string, parent: string | null): ProjectUndoLogCommit => {
  seq += 1
  return { cid, parent, type: 'delta', atMs: seq, payload: { kind: 'point-edit', label: 'voice', voices: [] }, seq }
}

const snapshotCommit = (cid: string, parent: string | null, sig: string): ProjectUndoLogCommit => {
  seq += 1
  return { cid, parent, type: 'snapshot', atMs: seq, payload: { sig, schedule: { fake: true } }, seq }
}

describe('step <-> commit round-trip', () => {
  test('stepToCommitInput and commitToStep invert each other', () => {
    const s = step('abc', 42)
    const commit = { ...stepToCommitInput(s, 'p'), seq: 7 } as ProjectUndoLogCommit
    expect(commitToStep(commit)).toEqual(s)
  })

  test('foreign payloads map to null', () => {
    const bad = { cid: 'x', parent: null, type: 'delta', atMs: 1, payload: { nope: 1 }, seq: 1 } as ProjectUndoLogCommit
    expect(commitToStep(bad)).toBeNull()
    const meta = { cid: 'm', parent: null, type: 'meta', atMs: 1, payload: null, seq: 2 } as ProjectUndoLogCommit
    expect(commitToStep(meta)).toBeNull()
  })
})

describe('planUndoLogAdoption', () => {
  test('anchor mid-chain: deltas below become undo, deltas above become redo', () => {
    // oldest-first: S0(root) -> d1 -> d2 -> S1(saved) -> d3 (unsaved tail); head fetch is newest-first
    const chain = [
      snapshotCommit('s0', null, 'sig-old'),
      deltaCommit('d1', 's0'),
      deltaCommit('d2', 'd1'),
      snapshotCommit('s1', 'd2', 'sig-file'),
      deltaCommit('d3', 's1'),
    ].reverse()

    const plan = planUndoLogAdoption(chain, 'sig-file')
    expect(plan).not.toBeNull()
    expect(plan!.journal.cursor).toBe(2)
    expect(plan!.journal.steps.map((s) => s.id)).toEqual(['d1', 'd2', 'd3'])
    expect(plan!.anchorCid).toBe('s1')
    // positions: 0 -> s0 (override of the root position), 1 -> d1, 2 -> s1 (override over d2!), 3 -> d3
    expect(plan!.positionCids).toEqual(['s0', 'd1', 's1', 'd3'])
  })

  test('no matching snapshot -> null (external edit; the log stays)', () => {
    const chain = [snapshotCommit('s0', null, 'other'), deltaCommit('d1', 's0')].reverse()
    expect(planUndoLogAdoption(chain, 'sig-file')).toBeNull()
  })

  test('a graft/fetch boundary leaves position 0 with the parent cid of the oldest commit', () => {
    const chain = [deltaCommit('d5', 'cut-away'), snapshotCommit('s2', 'd5', 'sig-file')].reverse()
    const plan = planUndoLogAdoption(chain, 'sig-file')
    expect(plan!.positionCids).toEqual(['cut-away', 's2'])
    expect(plan!.journal.cursor).toBe(1)
  })

  test('a foreign delta payload refuses the adoption entirely', () => {
    const foreign = { cid: 'z', parent: null, type: 'delta', atMs: 1, payload: 42, seq: 90 } as ProjectUndoLogCommit
    const chain = [foreign, snapshotCommit('s1', 'z', 'sig-file')].reverse()
    expect(planUndoLogAdoption(chain, 'sig-file')).toBeNull()
  })

  test('a SIDE anchor (mid-history save) anchors the cursor at its parent position (VL5.2 round 2)', () => {
    // main line: S0 -> d1 -> d2 -> d3 (main=d3); the save happened at position 1, its snapshot
    // hangs off d1 and is only reachable via head.
    const mainChain = [
      snapshotCommit('s0', null, 'sig-old'),
      deltaCommit('d1', 's0'),
      deltaCommit('d2', 'd1'),
      deltaCommit('d3', 'd2'),
    ].reverse()
    const side = snapshotCommit('sMid', 'd1', 'sig-file')

    expect(planUndoLogAdoption(mainChain, 'sig-file')).toBeNull() // not on the main chain
    const plan = planUndoLogAdoption(mainChain, 'sig-file', [side, deltaCommit('d1', 's0')])
    expect(plan).not.toBeNull()
    expect(plan!.anchorCid).toBe('sMid')
    expect(plan!.journal.cursor).toBe(1)
    expect(plan!.journal.steps.map((s) => s.id)).toEqual(['d1', 'd2', 'd3']) // redo tail preserved
    // the side snapshot re-labels its position: a future delta after an undo chains onto it
    expect(plan!.positionCids).toEqual(['s0', 'sMid', 'd2', 'd3'])
  })

  test('a side snapshot whose parent is outside the window does not anchor', () => {
    const mainChain = [snapshotCommit('s0', null, 'sig-old'), deltaCommit('d1', 's0')].reverse()
    const stray = snapshotCommit('sX', 'elsewhere', 'sig-file')
    expect(planUndoLogAdoption(mainChain, 'sig-file', [stray])).toBeNull()
  })
})

// JF7.3 (owner, 2026-08-02): «вношу изменения, закрываю программу, захожу обратно — журнал пуст».
// Under write-through the file lands on the chain's TIP after every gesture, while anchor snapshots
// are written only every K deltas — so no snapshot's signature matched the file and adoption refused
// the WHOLE journal. The cursor is now found by replaying the base snapshot forward. These cases use
// a REAL schedule + REAL model steps, because the replay runs the production model.
const fileData = (): GnauralScheduleData => ({
  title: 'T', author: 'A', description: 'D', totalTimeSec: 20, loopCount: 1,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 7, type: 'tone', typeIndex: 0, description: 'v', hidden: false, muted: false, mono: false,
    color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
    entries: [
      { startSec: 0, endSec: 10, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
      { startSec: 10, endSec: 20, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
    ],
  }],
})

describe('planUndoLogAdoption — replay when no snapshot matches (JF7.3)', () => {
  /** A base snapshot + two real deltas, as the live session would have written them. */
  function chainWithEdits(): { commits: ProjectUndoLogCommit[]; sigAfterOne: string; sigAfterTwo: string } {
    const m = new GTrackModel(fileData())
    const baseCid = 's-base'
    const base: ProjectUndoLogCommit = {
      cid: baseCid, parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 250))
    const sigAfterOne = m.currentSignature
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, baseCid), seq: 2 } as ProjectUndoLogCommit
    m.edit(() => m.setPointField(7, 1, 'volL', 0.5))
    const sigAfterTwo = m.currentSignature
    const d2 = { ...stepToCommitInput(m.historySteps[1]!, d1.cid), seq: 3 } as ProjectUndoLogCommit
    return { commits: [base, d1, d2], sigAfterOne, sigAfterTwo }
  }

  test('the file at the chain TIP adopts with the cursor at the end', () => {
    const { commits, sigAfterTwo } = chainWithEdits()
    const plan = planUndoLogAdoption([...commits].reverse(), sigAfterTwo)
    expect(plan).not.toBeNull()
    expect(plan!.journal.cursor).toBe(2) // both deltas applied
    expect(plan!.journal.steps.length).toBe(2)
    expect(plan!.anchorCid).toBe('s-base')
  })

  test('the file at a MIDDLE position adopts there, the tail stays redoable', () => {
    const { commits, sigAfterOne } = chainWithEdits()
    const plan = planUndoLogAdoption([...commits].reverse(), sigAfterOne)
    expect(plan).not.toBeNull()
    expect(plan!.journal.cursor).toBe(1)
    expect(plan!.journal.steps.length).toBe(2)
  })

  // JF7.7 (owner's trail, 2026-08-02): a log written before the JF7.6 invariants contains deltas
  // whose point ids no state in the chain ever had, so a replay from the OLDEST snapshot drifts into
  // phantom points and matches nothing — while the newest snapshot plus the edits above it describe
  // the file exactly. The search therefore starts at the newest snapshot and walks back.
  test('a corrupt older stretch does not block adoption from a newer snapshot', () => {
    const { commits, sigAfterTwo } = chainWithEdits()
    // A delta that references a point id from another model generation — exactly what a full rebuild
    // used to produce. Inserted BELOW a fresh baseline of the final state.
    const poisoned: ProjectUndoLogCommit = {
      cid: 'd-poison', parent: commits[commits.length - 1]!.cid, type: 'delta', atMs: 4,
      payload: {
        kind: 'point-move', label: 'v',
        voices: [{ voiceId: 7, description: 'voice', points: [{ id: 'from-another-generation', before: null, beforeIndex: null, after: { id: 'from-another-generation', timeSec: 5, baseFreq: 1, beatFreqHalf: 1, volL: 1, volR: 1 }, afterIndex: 1 }] }],
      },
      seq: 4,
    }
    const m = new GTrackModel(fileData())
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 250))
    m.edit(() => m.setPointField(7, 1, 'volL', 0.5))
    const fresh: ProjectUndoLogCommit = {
      cid: 's-fresh', parent: 'd-poison', type: 'snapshot', atMs: 5,
      payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() }, seq: 5,
    }
    const chain = [...commits, poisoned, fresh]
    const plan = planUndoLogAdoption([...chain].reverse(), sigAfterTwo)
    expect(plan).not.toBeNull()
    expect(plan!.anchorCid).toBe('s-fresh') // anchored above the poison, not below it
  })

  test('a file that the log never produced is still refused', () => {
    const { commits } = chainWithEdits()
    expect(planUndoLogAdoption([...commits].reverse(), 'sig-of-an-externally-edited-file')).toBeNull()
  })
})

// NP1.7 (NP-D25, владелец 2026-09-16): длительность расписания производна от точек (JF7.6), и до
// этого шага её выводил ТОЛЬКО commitEdit. Реплей журнала идёт другим путём — redo поверх снимка,
// то есть через applyDelta, — поэтому шаг, двигающий конец расписания, уводил реплей в состояние,
// отличавшееся от файла ровно на totalTimeSec. Ни один снимок не сходился, planUndoLogAdoption
// отвечал null, и после перезапуска терялась ВСЯ история. Замок берёт самый явный такой шаг —
// добавление голоса ДЛИННЕЕ существующего.
describe('planUndoLogAdoption — реплей через удлиняющий voice-add (NP-D25)', () => {
  /** Спецификация голоса ДЛИННЕЕ того, что в fileData() (конец 40 против 20). */
  const longerVoice = {
    type: 'tone', typeIndex: 0, description: 'длинный', mono: false, color: null, audioFilePath: '',
    points: [0, 20, 40].map((timeSec) => ({ timeSec, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 })),
  }

  /** Снимок + один РЕАЛЬНЫЙ шаг voice-add поверх него, как их написала бы живая сессия. */
  function chainWithLongerVoice(): {
    commits: ProjectUndoLogCommit[]
    sigAtBase: string
    sigAtTip: string
    tipFile: GnauralScheduleData
  } {
    const m = new GTrackModel(fileData())
    const sigAtBase = m.currentSignature
    const base: ProjectUndoLogCommit = {
      cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: sigAtBase, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    m.edit(() => m.addVoice(longerVoice), 'voice-add')
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
    return { commits: [base, d1], sigAtBase, sigAtTip: m.currentSignature, tipFile: m.toSchedule() }
  }

  test('предпосылка: шаг ДЕЙСТВИТЕЛЬНО удлиняет расписание — иначе замок ничего не ловит', () => {
    const { sigAtBase, sigAtTip, tipFile } = chainWithLongerVoice()
    expect((JSON.parse(sigAtBase) as { totalTimeSec: number }).totalTimeSec).toBe(20)
    expect((JSON.parse(sigAtTip) as { totalTimeSec: number }).totalTimeSec).toBe(40)
    expect(tipFile.totalTimeSec).toBe(40) // и в файл уезжает та же, выведенная, длительность
  })

  test('реплей из снимка сходится на вершине: журнал принимается целиком', () => {
    const { commits, sigAtTip } = chainWithLongerVoice()
    const plan = planUndoLogAdoption([...commits].reverse(), sigAtTip)
    expect(plan).not.toBeNull()
    expect(plan!.anchorCid).toBe('s-base')
    expect(plan!.journal.cursor).toBe(1) // шаг УЖЕ применён в файле — курсор на вершине
    expect(plan!.journal.steps.length).toBe(1)
    expect(plan!.journal.steps[0]!.kind).toBe('voice-add')
  })

  test('перезапуск целиком: файл без идентичности точек усыновляет журнал и отменяет шаг', () => {
    const { commits, sigAtBase, tipFile } = chainWithLongerVoice()
    // предпосылка: настоящий .gnaural не несёт ни одного id — перезагрузка не может их унаследовать
    expect(tipFile.voices.every((v) => v.entries.every((e) => e.pointId === undefined))).toBe(true)

    const reloaded = new GTrackModel(tipFile, [], createGTrackHistory())
    const plan = planUndoLogAdoption([...commits].reverse(), reloaded.currentSignature)
    expect(plan).not.toBeNull()
    expect(reloaded.rebasePointIds(plan!.stateWithIds!)).toBe(true)
    expect(reloaded.adoptUndoJournal(plan!.journal)).toBe(true)

    expect(reloaded.schedule.voices.length).toBe(2)
    expect(reloaded.undo()).toBe(true)
    expect(reloaded.schedule.voices.length).toBe(1)
    expect(reloaded.schedule.totalTimeSec).toBe(20)
    expect(reloaded.currentSignature).toBe(sigAtBase) // ровно то состояние, с которого начали
  })
})

// JF7.8 (owner, 2026-08-02: «Журнал появляется после перезапуска, но теперь в нём полная каша —
// точки перепутаны местами»). A .gnaural file stores NO point ids, so a reload mints fresh ones
// while the log's deltas address points BY id. Adoption therefore has to rebase the model onto the
// ids of the state the FILE equals — which, since replay adoption (JF7.3), normally sits SEVERAL
// DELTAS ABOVE the anchor snapshot. Rebasing against the anchor (the old code) fails its content
// gate and silently leaves the ids foreign; then applyPointsDeltaSide matches nothing, removes
// nothing and splices the recorded points back in — undo GROWS the voice and scrambles its order.
describe('planUndoLogAdoption — point ids survive the file round trip (JF7.8)', () => {
  /** A base snapshot + a real INSERT above it; `tipFile` is the file as a reload sees it. */
  function chainWithInsert(): { commits: ProjectUndoLogCommit[]; tipFile: GnauralScheduleData; sigAtBase: string } {
    const m = new GTrackModel(fileData())
    const sigAtBase = m.currentSignature
    const base: ProjectUndoLogCommit = {
      cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: sigAtBase, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    m.edit(() => m.insertPoint(7, 5))
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
    return { commits: [base, d1], tipFile: m.toSchedule(), sigAtBase }
  }

  const pointCount = (m: GTrackModel): number => m.schedule.voices.reduce((n, v) => n + v.points.length, 0)

  test('undo after a reload REMOVES the inserted point instead of splicing a phantom one', () => {
    const { commits, tipFile, sigAtBase } = chainWithInsert()
    // the premise: a real file carries no ids at all, so the reload cannot inherit them
    expect(tipFile.voices[0]!.entries.every((e) => e.pointId === undefined)).toBe(true)

    const reloaded = new GTrackModel(tipFile, [], createGTrackHistory())
    const plan = planUndoLogAdoption([...commits].reverse(), reloaded.currentSignature)
    expect(plan).not.toBeNull()
    expect(plan!.stateWithIds).not.toBeNull()
    expect(reloaded.rebasePointIds(plan!.stateWithIds!)).toBe(true)
    expect(reloaded.adoptUndoJournal(plan!.journal)).toBe(true)

    const atTip = pointCount(reloaded)
    expect(reloaded.undo()).toBe(true)
    expect(pointCount(reloaded)).toBe(atTip - 1)
    expect(reloaded.currentSignature).toBe(sigAtBase)
  })

  test('undo of a MOVE restores the point instead of growing the voice', () => {
    // The owner's exact symptom. Without the rebase the recorded "before" point is spliced back in
    // while the moved one stays put: measured 4 points -> 5 after a single undo, with a duplicate
    // sitting at the old time. With it, undo lands back on the base state exactly.
    const m = new GTrackModel(fileData())
    const sigAtBase = m.currentSignature
    const base: ProjectUndoLogCommit = {
      cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: sigAtBase, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    m.edit(() => m.movePoint(7, 1, 8))
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit

    const reloaded = new GTrackModel(m.toSchedule(), [], createGTrackHistory())
    const plan = planUndoLogAdoption([d1, base], reloaded.currentSignature)
    expect(reloaded.rebasePointIds(plan!.stateWithIds!)).toBe(true)
    expect(reloaded.adoptUndoJournal(plan!.journal)).toBe(true)

    const atTip = pointCount(reloaded)
    expect(reloaded.undo()).toBe(true)
    expect(pointCount(reloaded)).toBe(atTip)
    expect(reloaded.currentSignature).toBe(sigAtBase)
  })

  test('the ANCHOR snapshot is not a usable rebase reference once the file is above it', () => {
    // Why the plan must carry the CURSOR state: the anchor describes a different state, so the
    // model's content gate rejects it — which is how the ids stayed foreign and the track got
    // scrambled. This is the regression, pinned.
    const { commits, tipFile } = chainWithInsert()
    const reloaded = new GTrackModel(tipFile, [], createGTrackHistory())
    const anchorSchedule = normalizeScheduleData((commits[0]!.payload as { schedule: unknown }).schedule)
    expect(anchorSchedule).not.toBeNull()
    expect(reloaded.rebasePointIds(anchorSchedule!)).toBe(false)
  })

  test('the id-carrying cursor state is the TIP state, not the anchor state', () => {
    const { commits } = chainWithInsert()
    const tipModel = new GTrackModel(fileData())
    tipModel.edit(() => tipModel.insertPoint(7, 5))
    const plan = planUndoLogAdoption([...commits].reverse(), tipModel.currentSignature)
    const anchorPoints = (commits[0]!.payload as { schedule: GnauralScheduleData }).schedule.voices[0]!.entries.length + 1
    const statePoints = plan!.stateWithIds!.voices[0]!.entries.length + 1
    expect(statePoints).toBe(anchorPoints + 1)
  })
})

// JF7.11 (owner, 2026-08-03: «Разве изменения из XML не читаются, как журналируемые действия?»).
// A file edited outside the program matches no state of its chain. Instead of detaching the whole
// history, the difference between the state the log left off at and the file is recorded as ONE
// step — but only when replaying that step reproduces the file EXACTLY.
describe('planExternalChangeAdoption (JF7.11)', () => {
  /** A base snapshot + one real delta, as a session would have written them. */
  function chain(): { commits: ProjectUndoLogCommit[]; tipModel: GTrackModel; tipCid: string } {
    const m = new GTrackModel(fileData())
    const base: ProjectUndoLogCommit = {
      cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    m.edit(() => m.setPointField(7, 1, 'baseFreq', 250))
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
    return { commits: [base, d1], tipModel: m, tipCid: d1.cid }
  }

  /** The file as a reload sees it (no point ids), after a hand edit in the XML. */
  function handEdited(tip: GTrackModel, field: 'baseFreq' | 'volL', value: number): GTrackModel {
    const edited = new GTrackModel(tip.toSchedule())
    edited.edit(() => edited.setPointField(7, 1, field, value))
    return new GTrackModel(edited.toSchedule())
  }

  test('a hand-edited value becomes ONE step on top of the journal', () => {
    const { commits, tipModel, tipCid } = chain()
    const file = handEdited(tipModel, 'baseFreq', 177.5)
    expect(planUndoLogAdoption([...commits].reverse(), file.currentSignature)).toBeNull() // today's refusal

    const ext = planExternalChangeAdoption([...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid)
    expect(ext).not.toBeNull()
    expect(ext!.journal.steps.length).toBe(2) // the chain's own step + the outside one
    expect(ext!.journal.cursor).toBe(2)
    expect(ext!.externalStep.kind).toBe('external')
    expect(ext!.syncedSteps.length).toBe(1) // only the new step is appended to the log
    // the step is a DIFF, not a wholesale replace: exactly one point changed
    const delta = ext!.externalStep.voices[0]!
    expect('points' in delta ? delta.points.length : -1).toBe(1)
  })

  test('the live model adopts it and can undo back to the pre-external state', () => {
    const { commits, tipModel, tipCid } = chain()
    const sigBefore = tipModel.currentSignature
    const file = handEdited(tipModel, 'baseFreq', 177.5)
    const ext = planExternalChangeAdoption([...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid)!

    expect(file.rebasePointIds(ext.stateWithIds)).toBe(true)
    expect(file.adoptUndoJournal(ext.journal)).toBe(true)
    expect(file.undo()).toBe(true)
    expect(file.currentSignature).toBe(sigBefore) // back to what the journal recorded
    expect(file.redo()).toBe(true)
    expect(file.schedule.voices[0]!.points[1]!.baseFreq).toBe(177.5)
  })

  test('a file the log already describes is not attributed to anyone', () => {
    const { commits, tipModel, tipCid } = chain()
    const same = new GTrackModel(tipModel.toSchedule())
    expect(planExternalChangeAdoption([...commits].reverse(), same.schedule.voices, same.currentSignature, tipCid)).toBeNull()
  })

  // F-0021 (владелец, 2026-08-12, приёмка A4): «Заменил gnaural файл на копию из бекапа. Открыл
  // программу. Журнал пуст». У копии отличался <loops> — свойство РАСПИСАНИЯ, а план подменял только
  // точки, поэтому ворота отказывали навсегда и уносили журнал целиком. Измерено по его следу:
  // подписи расходятся на символе 134, а там лежит ровно "loopCount".
  test('внешняя подмена, тронувшая свойства расписания, становится ОДНИМ шагом вместе с точками', () => {
    const { commits, tipModel, tipCid } = chain()
    const edited = new GTrackModel(tipModel.toSchedule())
    edited.edit(() => {
      edited.setScheduleMeta({ loopCount: tipModel.schedule.loopCount + 1 })
      edited.setPointField(7, 1, 'baseFreq', 177.5)
    })
    const file = new GTrackModel(edited.toSchedule()) // как видит перезагрузка: без id точек
    const meta = { loopCount: file.schedule.loopCount }

    // Без свойств расписания — ровно поведение, на котором владелец потерял журнал.
    expect(planExternalChangeAdoption([...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid)).toBeNull()

    const ext = planExternalChangeAdoption(
      [...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid, 'external', meta,
    )
    expect(ext).not.toBeNull()
    expect(ext!.journal.steps.length).toBe(2)
    expect(ext!.externalStep.schedule?.after.loopCount).toBe(file.schedule.loopCount)

    // И отмена возвращает ОБА изменения разом — это и есть «сохранить старую модель для отката».
    expect(file.rebasePointIds(ext!.stateWithIds)).toBe(true)
    expect(file.adoptUndoJournal(ext!.journal)).toBe(true)
    expect(file.undo()).toBe(true)
    expect(file.currentSignature).toBe(tipModel.currentSignature)
    expect(file.schedule.loopCount).toBe(tipModel.schedule.loopCount)
  })

  test('a change the step model cannot express is REFUSED, not guessed at', () => {
    // A voice ADDED outside the program: a step carries per-voice deltas only, so replaying it from
    // the log's state cannot produce a file with a voice the log never had. The strict gate refuses
    // and the caller falls back to detaching — the real signature is used, so the gate is the only
    // thing that can reject this.
    const { commits, tipCid } = chain()
    const twoVoiceData = fileData()
    const withExtraVoice: GnauralScheduleData = {
      ...twoVoiceData,
      voiceCount: 2,
      voices: [...twoVoiceData.voices, { ...twoVoiceData.voices[0]!, id: 99, description: 'added outside' }],
    }
    const file = new GTrackModel(withExtraVoice)
    expect(file.schedule.voices.length).toBe(2)
    expect(planExternalChangeAdoption([...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid)).toBeNull()
  })
})

// JF7.8 (owner, 2026-08-02: «Опять вылезла надпись "Ранняя история", да к тому же ещё и пустая…
// У нас не может быть никакой ранней истории в принципе или я ошибаюсь?»).
describe('undoLogHasEarlierHistory (JF7.8)', () => {
  test('a complete fetch has nothing earlier — deltas below the anchor are already displayed', () => {
    const chain = [snapshotCommit('s1', 'd1', 'sig-file'), deltaCommit('d1', 's0'), snapshotCommit('s0', null, 'old')]
    expect(undoLogHasEarlierHistory(chain, false)).toBe(false)
  })

  test('a CUT fetch does have earlier history', () => {
    expect(undoLogHasEarlierHistory([deltaCommit('d9', 'd8')], true)).toBe(true)
  })

  test('a graft boundary — the oldest commit still names a parent — counts as earlier history', () => {
    expect(undoLogHasEarlierHistory([deltaCommit('d9', 'cut-away')], false)).toBe(true)
  })

  test('an empty chain has nothing earlier', () => {
    expect(undoLogHasEarlierHistory([], false)).toBe(false)
  })
})

// new-project NP-D6: шаг жизненного цикла голоса едет по журналу как любой другой. Сервер дельту не
// разбирает (stepToCommitInput кладёт `voices` как есть), поэтому единственное, что здесь нужно
// доказать, — реплей: снимок + voice-add + правка точки ВНУТРИ добавленного голоса обязаны собрать
// состояние, чья подпись равна подписи файла. Реплей идёт через настоящий applyDelta, то есть
// проверяется именно splice по индексу, а не переписанная в тесте копия.
describe('planUndoLogAdoption — реплей шага voice-add (NP-D6)', () => {
  /** Точки нового голоса задаёт ВЫЗЫВАЮЩИЙ (NP-D16); последняя — не дальше 20 с, см. ниже. */
  const addedSpec = {
    type: 'tone', typeIndex: 0, description: 'добавленный', mono: false,
    color: null as string | null, audioFilePath: '',
    points: [
      { timeSec: 0, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
      { timeSec: 10, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
    ],
  }

  test('журнал [снимок, voice-add, point-move] реплеится до подписи файла с добавленным голосом', () => {
    const m = new GTrackModel(fileData())
    const base: ProjectUndoLogCommit = {
      cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
      payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() }, seq: 1,
    }
    let addedId = -1
    m.edit(() => { addedId = m.addVoice(addedSpec) }, 'voice-add')
    const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
    m.edit(() => m.movePoint(addedId, 1, 7), 'point-move')
    const d2 = { ...stepToCommitInput(m.historySteps[1]!, d1.cid), seq: 3 } as ProjectUndoLogCommit
    const sigTip = m.currentSignature

    const plan = planUndoLogAdoption([base, d1, d2].reverse(), sigTip)
    expect(plan).not.toBeNull()
    expect(plan!.anchorCid).toBe('s-base')
    expect(plan!.journal.cursor).toBe(2) // обе дельты применены — реплей дошёл до файла
    expect(plan!.journal.steps.map((s) => s.kind)).toEqual(['voice-add', 'point-move'])
    // Реплей и правда СОБРАЛ голос, а не просто совпал подписью на пустом месте.
    expect(plan!.stateWithIds!.voices.map((v) => v.id)).toEqual([7, addedId])
  })

  test('дельта жизненного цикла переживает round-trip коммита без разбора сервером', () => {
    const m = new GTrackModel(fileData())
    m.edit(() => m.addVoice(addedSpec), 'voice-add')
    const original = m.historySteps[0]!
    const commit = { ...stepToCommitInput(original, null), seq: 1 } as ProjectUndoLogCommit
    // Через JSON — так дельта и лежит на сервере.
    const back = commitToStep(JSON.parse(JSON.stringify(commit)) as ProjectUndoLogCommit)
    expect(back).toEqual(JSON.parse(JSON.stringify(original)) as GTrackUndoStep)
  })
})
