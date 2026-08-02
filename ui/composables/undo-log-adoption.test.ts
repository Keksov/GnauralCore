// undo-versioned-log VL4.2: chain <-> history-window mapping (see undo-log-adoption.ts).
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '@protocol'
import { GTrackModel } from './gtrack-model'
import type { GTrackUndoStep } from './gtrack-model'
import { commitToStep, planUndoLogAdoption, stepToCommitInput } from './undo-log-adoption'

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
describe('planUndoLogAdoption — replay when no snapshot matches (JF7.3)', () => {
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
