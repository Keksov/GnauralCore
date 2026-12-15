// undo-versioned-log VL4.2: pure mapping between the server commit chain and the in-memory
// GTrackHistory window. Everything with logic lives here (bun-testable, no Vue/fetch — VL-D7);
// the lanes singleton only wires these plans to the transport queue.
//
// Vocabulary: a POSITION is a state between steps (0..steps.length). positionCids[i] is the cid
// of the TOPMOST commit representing position i on the server chain — a delta advances the
// position, a snapshot/meta commit re-labels the current one (the state is unchanged, but the
// next child must chain onto the newer commit).
import type { GnauralScheduleData, ProjectUndoLogCommit, ProjectUndoLogCommitInput } from '../protocol'
import { GTrackModel, createGTrackHistory, normalizeScheduleData, sameScheduleContent } from './gtrack-model'
import type { GTrackPoint, GTrackScheduleDelta, GTrackScheduleMeta, GTrackStepSelection, GTrackUndoJournal, GTrackUndoStep } from './gtrack-model'
import { parseStepSelection } from './step-selection'

export interface UndoLogDeltaPayload {
  readonly kind: string
  readonly label: string
  readonly voices: GTrackUndoStep['voices']
  /** JF6.2: present only for a document-level change (the cyclic flag). Absent everywhere else,
   *  including in every commit written before it existed. */
  readonly schedule?: GTrackUndoStep['schedule']
  /** PS7.2: the active point at gesture time — `null` means «there was none», absent means the
   *  commit knows nothing (everything written before PS7.2). The difference is what undo needs. */
  readonly selection?: GTrackStepSelection | null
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
    payload: {
      kind: step.kind,
      label: step.label,
      voices: step.voices,
      ...(step.schedule === undefined ? {} : { schedule: step.schedule }),
      // PS7.2: `null` — значимое значение, поэтому проверка именно на undefined.
      ...(step.selection === undefined ? {} : { selection: step.selection }),
    } satisfies UndoLogDeltaPayload,
  }
}

/** JF6.4: the document-level delta, filtered to the fields the model knows and their real types. */
const SCHEDULE_META_TYPES: Readonly<Record<string, 'string' | 'number' | 'boolean'>> = {
  title: 'string', author: 'string', description: 'string', loopCount: 'number',
  overallVolL: 'number', overallVolR: 'number', stereoSwap: 'boolean', cyclic: 'boolean',
}

function readScheduleMetaSide(raw: Record<string, unknown>): Partial<GTrackScheduleMeta> {
  const out: Record<string, unknown> = {}
  for (const [key, type] of Object.entries(SCHEDULE_META_TYPES)) {
    const value = raw[key]
    if (typeof value === type) out[key] = value
  }
  return out as Partial<GTrackScheduleMeta>
}

function readScheduleDelta(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): GTrackScheduleDelta | undefined {
  const b = readScheduleMetaSide(before)
  const a = readScheduleMetaSide(after)
  if (Object.keys(b).length === 0 && Object.keys(a).length === 0) return undefined
  return { before: b, after: a }
}

/** Best-effort inverse of stepToCommitInput; null when the payload is not a delta of ours. */
export function commitToStep(commit: ProjectUndoLogCommit): GTrackUndoStep | null {
  if (commit.type !== 'delta' || !isRecord(commit.payload)) {
    return null
  }
  const { kind, label, voices, schedule, selection } = commit.payload
  if (typeof kind !== 'string' || typeof label !== 'string' || !Array.isArray(voices)) {
    return null
  }
  // JF6.2/JF6.4: the document-level part is optional and only trusted when it is shaped like one —
  // an unrecognized payload must not silently become a property change. Each side is filtered to
  // the known fields with the right primitive type; anything else is dropped, and a delta left with
  // nothing on either side is treated as absent.
  const scheduleDelta = isRecord(schedule) && isRecord(schedule.before) && isRecord(schedule.after)
    ? readScheduleDelta(schedule.before, schedule.after)
    : undefined
  // PS7.2: та же осторожность, что и с document-level частью — пометка принимается только своей
  // формы; чужая читается как «шаг ничего не знает», а не как выделение на выдуманной точке.
  const stepSelection = 'selection' in commit.payload ? parseStepSelection(selection) : undefined
  return {
    id: commit.cid,
    kind,
    label,
    atMs: commit.atMs,
    voices: voices as GTrackUndoStep['voices'],
    ...(scheduleDelta === undefined ? {} : { schedule: scheduleDelta }),
    ...(stepSelection === undefined ? {} : { selection: stepSelection }),
  }
}

/** JF7.8 (owner, 2026-08-02: «Опять вылезла надпись "Ранняя история", да к тому же ещё и пустая…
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

/** JF7.3: the position (and its anchor commit) whose replayed state equals `currentSig`, or null —
 *  a snapshot is restored and the deltas above it redone one at a time, exactly the way checkout
 *  reconstructs a state. Which snapshot to start from is JF7.7's answer, below. */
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
  // VCH-D2 (F-0146): «the state IS the file» is about content — the colours come from the project section.
  if (sameScheduleContent(temp.currentSignature, currentSig)) {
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
    if (sameScheduleContent(temp.currentSignature, currentSig)) {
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

interface WindowMap {
  /** oldest-first, as positions are counted */
  readonly window: readonly ProjectUndoLogCommit[]
  readonly steps: GTrackUndoStep[]
  readonly positionCids: (string | null)[]
  readonly positionByCid: Map<string, number>
  /** positionAfter[i] = the position commit i leaves behind (a delta advances it, a snapshot does not) */
  readonly positionAfter: number[]
}

/** The window's position bookkeeping, shared by both planners. Null when a delta payload is foreign:
 *  it poisons the mapping, and guessing is worse than refusing (the log itself is untouched). */
function mapWindow(commitsNewestFirst: readonly ProjectUndoLogCommit[]): WindowMap | null {
  const window = [...commitsNewestFirst].reverse()
  const steps: GTrackUndoStep[] = []
  const positionCids: (string | null)[] = [window[0]?.parent ?? null]
  const positionByCid = new Map<string, number>()
  const positionAfter: number[] = []
  let position = 0
  for (const commit of window) {
    if (commit.type === 'delta') {
      const step = commitToStep(commit)
      if (step === null) return null
      steps.push(step)
      position += 1
      positionCids[position] = commit.cid
    } else {
      // snapshot/meta: same state, newer chain tip for this position.
      positionCids[position] = commit.cid
    }
    positionByCid.set(commit.cid, position)
    positionAfter.push(position)
  }
  return { window, steps, positionCids, positionByCid, positionAfter }
}

export function planUndoLogAdoption(
  commitsNewestFirst: readonly ProjectUndoLogCommit[],
  currentSig: string,
  sideCommitsNewestFirst: readonly ProjectUndoLogCommit[] = [],
): UndoLogAdoptionPlan | null {
  // VCH-D2: an anchor written before the colour changed still describes the file's content.
  const onChainAnchor = commitsNewestFirst.find((commit) => {
    const sig = snapshotSig(commit)
    return sig !== null && sameScheduleContent(sig, currentSig)
  })

  const map = mapWindow(commitsNewestFirst)
  if (map === null) return null
  const { window, steps, positionCids, positionByCid } = map
  const cursor = onChainAnchor === undefined ? -1 : positionByCid.get(onChainAnchor.cid) ?? -1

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
    const candidateSig = snapshotSig(candidate)
    if (candidateSig === null || !sameScheduleContent(candidateSig, currentSig) || windowCids.has(candidate.cid)) {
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

/** JF7.11: rebuild the state a POSITION holds, carrying the log's point ids. Starts at the newest
 *  snapshot at or below it and redoes forward — the same move as checkout. */
function replayToPosition(map: WindowMap, targetPosition: number): GTrackModel | null {
  const { window, positionAfter } = map
  for (let i = window.length - 1; i >= 0; i -= 1) {
    const base = window[i]!
    const sig = snapshotSig(base)
    if (sig === null || positionAfter[i]! > targetPosition) continue
    const schedule = normalizeScheduleData((base.payload as { schedule?: unknown }).schedule)
    if (schedule === null) continue
    let temp: GTrackModel
    try {
      temp = new GTrackModel(schedule, [], createGTrackHistory())
    } catch {
      continue
    }
    if (temp.currentSignature !== sig) continue // foreign payload — do not guess
    if (positionAfter[i] === targetPosition) return temp

    const steps: GTrackUndoStep[] = []
    for (let k = i + 1; k < window.length && positionAfter[k]! <= targetPosition; k += 1) {
      if (window[k]!.type !== 'delta') continue
      const step = commitToStep(window[k]!)
      if (step === null) return null
      steps.push(step)
    }
    if (steps.length === 0) continue
    if (!temp.adoptUndoJournal({ version: 3, currentSig: temp.currentSignature, cursor: 0, steps })) continue
    let cursor = positionAfter[i]!
    while (cursor < targetPosition && temp.redo()) cursor += 1
    if (cursor === targetPosition) return temp
  }
  return null
}

export interface ExternalChangeAdoption {
  /** chain steps up to the log's own position + ONE step carrying the outside change */
  readonly journal: GTrackUndoJournal
  readonly positionCids: (string | null)[]
  /** the file's content carrying the LOG's point ids — rebase the live model onto it first */
  readonly stateWithIds: GnauralScheduleData
  /** the steps already on the server: hand this to the sync as `prevSteps` so only the new one is appended */
  readonly syncedSteps: readonly GTrackUndoStep[]
  readonly externalStep: GTrackUndoStep
}

/** JF7.11 (owner, 2026-08-03: «Разве изменения из XML не читаются, как журналируемые действия?»).
 *  They do now. When the file matches NO state of the chain, the difference between the state the
 *  log left off at and the file IS an edit — made outside the program — so it is recorded as one
 *  journal step instead of detaching the whole history.
 *
 *  The gate is absolute: replaying that step from the log's own state must reproduce the file
 *  EXACTLY (signature equality). A change the step model cannot express — a voice added or removed —
 *  fails it, and the caller falls back to detaching. That keeps the invariant everything else rests
 *  on: the journal reproduces the file, or it is not adopted.
 *
 *  F-0021 (владелец 2026-08-12, приёмка A4: подменил .gnaural копией из бэкапа — «Журнал пуст»).
 *  Свойства РАСПИСАНИЯ выпали из «того, что шаг умеет выразить» по недосмотру: модель их носит с
 *  JF6.2/JF6.4 (GTrackScheduleDelta), а этот план подменял только точки. У бэкапа отличался
 *  `<loops>` (1 против 2 в журнале) — и ворота отказывали НАВСЕГДА, унося журнал целиком. Измерено
 *  по его следу: подписи расходятся на символе 134, а там лежит ровно `"loopCount"`. */
/**
 * F-0024 (владелец 2026-08-20): ЧЕЙ это файл, когда он не на цепочке журнала.
 *
 * Живёт отдельной функцией, а не выражением на развилке, по цене прошлого раза: правило «спроси
 * тень» уже действовало в двух соседних ветках (F-0022 и догон хвоста F-0006), а третья его просто
 * не знала — и разошлась молча. Здесь оно записано один раз и проверяется юнитом.
 *
 * `matchesSource` означает: сервер сверил sha256 файла с хешем, снятым СРАЗУ ПОСЛЕ нашей записи, и
 * они равны — байты на диске наши собственные. Тогда расхождение с журналом означает не правку
 * снаружи, а ОТСТАВШИЙ ЖУРНАЛ (картина F-0024), и шаг обязан называться своим именем.
 *
 * Тени нет вовсе (свежая машина, миграция SM4.1) — судить не по чему: остаётся прежнее поведение
 * JF7.11. Это намеренно консервативный исход: «Правка вне программы» при неизвестном происхождении
 * честнее, чем утверждение о нашем авторстве без доказательства.
 */
export function unloggedWriteKind(
  shadow: { readonly shadow: unknown | null; readonly matchesSource: boolean } | null,
): 'external' | 'unlogged-write' {
  return shadow !== null && shadow.shadow !== null && shadow.matchesSource ? 'unlogged-write' : 'external'
}

export function planExternalChangeAdoption(
  commitsNewestFirst: readonly ProjectUndoLogCommit[],
  fileVoices: readonly { readonly id: number; readonly points: readonly GTrackPoint[] }[],
  fileSig: string,
  headCid: string | null,
  kind = 'external',
  /** F-0021: свойства расписания из ФАЙЛА. Отсутствуют — старое поведение (только точки). */
  fileMeta?: Partial<GTrackScheduleMeta>,
): ExternalChangeAdoption | null {
  const map = mapWindow(commitsNewestFirst)
  if (map === null) return null
  const targetPosition = headCid === null ? map.steps.length : map.positionByCid.get(headCid) ?? map.steps.length
  const temp = replayToPosition(map, targetPosition)
  if (temp === null || sameScheduleContent(temp.currentSignature, fileSig)) return null // nothing to attribute (VCH-D2: a colour is not an edit)

  // Reuse the log's ids positionally so the step is a DIFF, not a wholesale replace: a hand-edited
  // value then shows up as one changed point instead of «every point rewritten».
  const idsByVoice = new Map(temp.schedule.voices.map((v) => [v.id, v.points.map((p) => p.id)]))
  temp.edit(() => {
    // F-0021: свойства расписания — в ТОМ ЖЕ шаге, что и точки. Один жест снаружи = одна запись, и
    // отмена возвращает и `<loops>`, и точки разом (модель это умеет с JF6.2 — GTrackScheduleDelta).
    if (fileMeta !== undefined) temp.setScheduleMeta(fileMeta)
    for (const voice of fileVoices) {
      const ids = idsByVoice.get(voice.id)
      if (ids === undefined) continue // a voice the log never had — the gate below refuses this plan
      temp.replaceVoicePoints(voice.id, voice.points.map((p, i) => (ids[i] === undefined ? p : { ...p, id: ids[i]! })))
    }
  }, kind)

  const externalStep = temp.historySteps[temp.historySteps.length - 1]
  if (externalStep === undefined || !sameScheduleContent(temp.currentSignature, fileSig)) return null // THE GATE (content; VCH-D2)
  const steps = [...map.steps.slice(0, targetPosition), externalStep]
  return {
    journal: { version: 3, currentSig: fileSig, cursor: steps.length, steps },
    positionCids: map.positionCids,
    stateWithIds: temp.toScheduleWithIds(),
    syncedSteps: map.steps.slice(0, targetPosition),
    externalStep,
  }
}
