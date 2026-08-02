// undo-versioned-log VL4.2: pure mapping between the server commit chain and the in-memory
// GTrackHistory window. Everything with logic lives here (bun-testable, no Vue/fetch — VL-D7);
// the lanes singleton only wires these plans to the transport queue.
//
// Vocabulary: a POSITION is a state between steps (0..steps.length). positionCids[i] is the cid
// of the TOPMOST commit representing position i on the server chain — a delta advances the
// position, a snapshot/meta commit re-labels the current one (the state is unchanged, but the
// next child must chain onto the newer commit).
import type { GnauralScheduleData, ProjectUndoLogCommit, ProjectUndoLogCommitInput } from '@protocol'
import { GTrackModel, createGTrackHistory, normalizeScheduleData } from './gtrack-model'
import type { GTrackUndoJournal, GTrackUndoStep } from './gtrack-model'

export interface UndoLogDeltaPayload {
  readonly kind: string
  readonly label: string
  readonly voices: GTrackUndoStep['voices']
}

export interface UndoLogSnapshotPayload {
  readonly sig: string
  readonly schedule: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

/** A history step becomes a delta commit: envelope carries {cid=id, atMs}, payload the rest. */
export function stepToCommitInput(step: GTrackUndoStep, parent: string | null): ProjectUndoLogCommitInput {
  return {
    cid: step.id,
    parent,
    type: 'delta',
    atMs: step.atMs,
    payload: { kind: step.kind, label: step.label, voices: step.voices } satisfies UndoLogDeltaPayload,
  }
}

/** Best-effort inverse of stepToCommitInput; null when the payload is not a delta of ours. */
export function commitToStep(commit: ProjectUndoLogCommit): GTrackUndoStep | null {
  if (commit.type !== 'delta' || !isRecord(commit.payload)) {
    return null
  }
  const { kind, label, voices } = commit.payload
  if (typeof kind !== 'string' || typeof label !== 'string' || !Array.isArray(voices)) {
    return null
  }
  return { id: commit.cid, kind, label, atMs: commit.atMs, voices: voices as GTrackUndoStep['voices'] }
}

/** JF7.9 (owner, 2026-08-02: «Опять вылезла надпись "Ранняя история", да к тому же ещё и пустая…
 *  У нас не может быть никакой ранней истории в принципе или я ошибаюсь?»). Not in principle, no:
 *  the adopted window carries EVERY delta the fetch returned — including the ones below the anchor
 *  — so after a full fetch there is nothing older left to page in. Earlier history exists only when
 *  the window is CUT: the fetch hit its limit, or the oldest commit still names a parent (a graft
 *  boundary). The previous test («any non-snapshot commit below the anchor») counted rows the panel
 *  was already showing, which is exactly why the pager opened empty. */
export function undoLogHasEarlierHistory(
  commitsNewestFirst: readonly ProjectUndoLogCommit[],
  hasMore: boolean,
): boolean {
  if (hasMore) return true
  const oldest = commitsNewestFirst[commitsNewestFirst.length - 1]
  return oldest !== undefined && oldest.parent !== null
}

export function snapshotSig(commit: ProjectUndoLogCommit): string | null {
  if (commit.type !== 'snapshot' || !isRecord(commit.payload) || typeof commit.payload.sig !== 'string') {
    return null
  }
  return commit.payload.sig
}

export interface UndoLogAdoptionPlan {
  /** Synthetic v3 journal — model.adoptUndoJournal applies it with its usual signature gate. */
  readonly journal: GTrackUndoJournal
  /** length = journal.steps.length + 1; entries may be null below a graft/fetch boundary. */
  readonly positionCids: (string | null)[]
  readonly anchorCid: string
  /** JF7.8: the id-carrying schedule of the state at `journal.cursor` — the one the FILE equals.
   *  The caller rebases the freshly-loaded model's point ids onto it, because a .gnaural file
   *  stores no point ids (segmentsToPoints mints new ones on every open) while the log's deltas
   *  address points BY id. Null only for a legacy id-less anchor. NOT the anchor's schedule: with
   *  replay adoption (JF7.3) the cursor sits ABOVE the anchor, and those are different states. */
  readonly stateWithIds: GnauralScheduleData | null
}

/** Map a fetched chain (newest-first, as GET returns it) onto a history window anchored at the
 *  snapshot whose sig matches the freshly-loaded file. Deltas below the anchor become undo
 *  steps, deltas above it (the unsaved tail of the previous session) become redo — the v3
 *  baseSig/baseCursor semantics generalized to the log.
 *
 *  A save at a MID-history position writes its snapshot as a SIDE commit off the line (VL5.2
 *  round 2: advancing main onto it would orphan the redo tail) — such an anchor is not on the
 *  main chain and arrives via `sideCommitsNewestFirst` (the head-chain fetch): it matches when
 *  its parent lies on the main window, and it anchors the cursor at that parent's position.
 *
 *  Returns null when no snapshot matches anywhere (external edit): the history window stays
 *  empty, the LOG stays intact (VL-D5). */
/**
 * JF7.3: the position (and its anchor commit) whose replayed state equals `currentSig`, or null.
 * Starts at the OLDEST usable snapshot in the window — the bootstrap baseline for a normal log —
 * and redoes the deltas above it one at a time, exactly the way checkout reconstructs a state.
 */
/**
 * JF7.5: WHY a replay failed, in one line — the step at which the chain stopped describing the file
 * (point count, ordering, first signature divergence). Filled by findCursorByReplay on refusal and
 * logged by the caller; the answer belongs in the trail, not in a scratch probe.
 */
export let lastReplayReport = ''

interface ReplayHit {
  readonly cursor: number
  readonly anchorCid: string
  /** JF7.8: the replayed state itself, carrying the log's point ids — see UndoLogAdoptionPlan. */
  readonly stateWithIds: GnauralScheduleData
}

function findCursorByReplay(
  windowOldestFirst: readonly ProjectUndoLogCommit[],
  currentSig: string,
): ReplayHit | null {
  // JF7.7 (owner's trail, 2026-08-02): try the NEWEST snapshot first and walk back. Starting at the
  // oldest one replayed every delta ever written — and a log that predates JF7.6 contains deltas
  // whose point ids no state in the chain ever had (they were re-minted by a full rebuild), so the
  // replay drifted into phantom points and NOTHING matched, even though the newest baseline plus
  // the edits above it describe the file exactly. Measured on the owner's log: replay from the
  // oldest base reached 100 points against the file's 99; from the newest, one delta reaches it.
  lastReplayReport = '' // the NEWEST attempt's report is the informative one — keep only that
  const positions: number[] = []
  let position = 0
  for (const commit of windowOldestFirst) {
    positions.push(position)
    if (commit.type === 'delta') position += 1
  }
  for (let i = windowOldestFirst.length - 1; i >= 0; i -= 1) {
    if (windowOldestFirst[i]!.type === 'delta' || snapshotSig(windowOldestFirst[i]!) === null) continue
    const found = replayFromSnapshot(windowOldestFirst, i, positions[i]!, currentSig)
    if (found !== null) return found
  }
  return null
}

/** JF7.7: one attempt — rebuild `baseIndex`'s snapshot and redo the deltas above it. */
function replayFromSnapshot(
  windowOldestFirst: readonly ProjectUndoLogCommit[],
  baseIndex: number,
  basePosition: number,
  currentSig: string,
): ReplayHit | null {
  const base = windowOldestFirst[baseIndex]!

  let temp: GTrackModel
  try {
    // BM1.3: older anchors stored the editable (points) shape — normalizeScheduleData takes both.
    const schedule = normalizeScheduleData((base.payload as { schedule?: unknown }).schedule)
    if (schedule === null) return null
    temp = new GTrackModel(schedule, [], createGTrackHistory())
  } catch {
    return null
  }
  if (temp.currentSignature !== snapshotSig(base)) return null // foreign payload — do not guess
  if (temp.currentSignature === currentSig) {
    return { cursor: basePosition, anchorCid: base.cid, stateWithIds: temp.toScheduleWithIds() }
  }

  const steps: GTrackUndoStep[] = []
  for (let i = baseIndex + 1; i < windowOldestFirst.length; i += 1) {
    const commit = windowOldestFirst[i]!
    if (commit.type !== 'delta') continue
    const step = commitToStep(commit)
    if (step === null) return null
    steps.push(step)
  }
  if (steps.length === 0) return null
  if (!temp.adoptUndoJournal({ version: 3, currentSig: temp.currentSignature, cursor: 0, steps })) return null
  let cursor = basePosition
  const pointCount = (): number => temp.schedule.voices.reduce((n, v) => n + v.points.length, 0)
  const unsorted = (): number => temp.schedule.voices.filter((v) => v.points.some((p, i) => i > 0 && v.points[i - 1]!.timeSec > p.timeSec)).length
  const trail: string[] = [`base=${pointCount()}pts`]
  while (temp.redo()) {
    cursor += 1
    if (temp.currentSignature === currentSig) {
      return { cursor, anchorCid: base.cid, stateWithIds: temp.toScheduleWithIds() }
    }
    const step = steps[cursor - basePosition - 1]
    trail.push(`${step?.kind ?? '?'}→${pointCount()}pts${unsorted() > 0 ? '(UNSORTED)' : ''}`)
  }
  // JF7.5: nothing matched — record the shape of the divergence for the trail.
  let i = 0
  const replayed = temp.currentSignature
  while (i < replayed.length && i < currentSig.length && replayed[i] === currentSig[i]) i += 1
  if (lastReplayReport === '') {
    lastReplayReport = `from ${base.cid}: ${trail.join(' ')} | tip vs file: diffAt=${i} replayedLen=${replayed.length} fileLen=${currentSig.length}`
  }
  return null
}

export function planUndoLogAdoption(
  commitsNewestFirst: readonly ProjectUndoLogCommit[],
  currentSig: string,
  sideCommitsNewestFirst: readonly ProjectUndoLogCommit[] = [],
): UndoLogAdoptionPlan | null {
  const onChainAnchor = commitsNewestFirst.find((commit) => snapshotSig(commit) === currentSig)

  const window = [...commitsNewestFirst].reverse() // oldest-first
  const steps: GTrackUndoStep[] = []
  const positionCids: (string | null)[] = [window[0]?.parent ?? null]
  const positionByCid = new Map<string, number>()
  let position = 0
  let cursor = -1

  for (const commit of window) {
    if (commit.type === 'delta') {
      const step = commitToStep(commit)
      if (step === null) {
        // A foreign delta payload poisons the position mapping — refuse the whole adoption
        // rather than guess (the log itself is untouched).
        return null
      }
      steps.push(step)
      position += 1
      positionCids[position] = commit.cid
    } else {
      // snapshot/meta: same state, newer chain tip for this position.
      positionCids[position] = commit.cid
    }
    positionByCid.set(commit.cid, position)
    if (onChainAnchor !== undefined && commit.cid === onChainAnchor.cid) {
      cursor = position
    }
  }

  if (onChainAnchor !== undefined && cursor >= 0) {
    return {
      journal: { version: 3, currentSig, cursor, steps },
      positionCids,
      anchorCid: onChainAnchor.cid,
      // The anchor's own sig IS the file's here, so the anchor's schedule is the cursor state.
      stateWithIds: normalizeScheduleData((onChainAnchor.payload as { schedule?: unknown }).schedule),
    }
  }

  // JF7.3 (owner, 2026-08-02: «вношу изменения… закрываю программу, захожу обратно — журнал правок
  // пуст»). Adoption used to REQUIRE a snapshot whose payload signature equals the file, because
  // that snapshot named the cursor. Under write-through the file is at the chain's TIP after every
  // gesture, while anchors are written only every K deltas — so nothing matched and the whole
  // journal was refused. The cursor is now found by REPLAY instead: rebuild the base snapshot's
  // state and walk the deltas forward until the state IS the file. Same guarantee as before (the
  // journal is adopted only onto a state the log actually produces), without needing an anchor at
  // the tip.
  const replayed = findCursorByReplay(window, currentSig)
  if (replayed !== null) {
    return {
      journal: { version: 3, currentSig, cursor: replayed.cursor, steps },
      positionCids,
      anchorCid: replayed.anchorCid,
      stateWithIds: replayed.stateWithIds,
    }
  }

  const windowCids = new Set(window.map((commit) => commit.cid))
  for (const candidate of sideCommitsNewestFirst) {
    if (snapshotSig(candidate) !== currentSig || windowCids.has(candidate.cid)) {
      continue
    }
    const anchorPosition = candidate.parent === null ? (window.length === 0 ? 0 : null) : positionByCid.get(candidate.parent) ?? null
    if (anchorPosition === null) {
      continue
    }
    // The side snapshot becomes the top commit of its position (future deltas after an undo
    // chain onto it — the same shape the live session writes).
    positionCids[anchorPosition] = candidate.cid
    return {
      journal: { version: 3, currentSig, cursor: anchorPosition, steps },
      positionCids,
      anchorCid: candidate.cid,
      // Matched by its own sig, so this side snapshot IS the cursor state.
      stateWithIds: normalizeScheduleData((candidate.payload as { schedule?: unknown }).schedule),
    }
  }

  return null
}
