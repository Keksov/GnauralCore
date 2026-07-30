// track-editor TE4.2 (TE-D5): the per-VOICE draft journal — the persistence behind «черновик трека
// должен жить не только во время работы программы, но и после её переоткрытия» (owner req. 6).
//
// Storage is the project's version log engine in a SEPARATE directory per voice (TE4.1 added the
// `log` parameter): `<project>/track-drafts/v<voiceId>/`. One log per voice because voiceId is the
// only stable identity in the file — lane ids and lane composition are not (TE-D5). A track's draft is
// simply the union of its voices' logs, so regrouping lanes cannot orphan a draft.
//
// Shape: ONE commit per editor operation, whose payload carries that voice's WHOLE staged state. So
// the tip of a voice's log IS its staged state (restore = read the tip, no replay), while the chain
// below it is the operation history the companion panel renders (TE4.4). The cost is that a commit
// carries the voice's points rather than a delta; a draft is short-lived by design (it ends at
// «Применить») and the log is per-voice, so this buys a trivial, un-corruptible restore. If draft logs
// ever grow uncomfortably, trimming them is a local change here — nothing else knows the layout.
import { ref, type Ref } from 'vue'
import { getProjectForPath } from './use-project'
import { projectApi } from '../project-api'
import {
  draftLogName,
  isDraftPayload,
  type TrackDraftEntry,
  type TrackDraftPayload,
} from './track-editor-draft-model'
export {
  classifyParkedDraft,
  draftLogName,
  isDraftPayload,
  voiceFingerprint,
  type ParkedDraftDisposition,
  type TrackDraftAnchor,
  type TrackDraftEntry,
  type TrackDraftPayload,
  type TrackDraftVoiceState,
} from './track-editor-draft-model'


// The store demands each commit's parent be the current tip (or null on an empty log), so appends to
// one log must not overlap. One promise chain per log keeps them ordered; the cached tip avoids a
// round-trip per operation.
const tipByLog = new Map<string, string | null>()
const queueByLog = new Map<string, Promise<void>>()

/**
 * A server that predates TE4.1 ignores the `log` parameter and answers about the project's MAIN
 * journal instead. That is the state of a running AppCore until it is restarted — and it is dangerous,
 * not merely useless: trusting those refs would make the NEXT append graft a draft commit onto the
 * project's real undo history. So the first foreign payload seen where a draft should be switches the
 * whole subsystem off for this session: no writes, no reads. Drafts then simply do not persist until
 * the restart, which is the honest failure.
 */
let draftLogUnavailable = false

/**
 * Bumped AFTER a draft commit is actually on disk. The history panel must key off this and not off the
 * staging counter: a draft append is an async POST, so a reload triggered by the edit itself races the
 * write and reads the log a commit behind — which is exactly how the panel looked frozen (owner,
 * 2026-07-30: «удаляю точку — журнал не изменяется»).
 */
const draftRevision = ref(0)

export function useDraftRevision(): Ref<number> {
  return draftRevision
}

/** True while the running server is known not to honour the draft-log parameter (see above). */
export function areDraftsUnavailable(): boolean {
  return draftLogUnavailable
}

function markUnavailable(): void {
  if (draftLogUnavailable) return
  draftLogUnavailable = true
  tipByLog.clear()
  console.warn('[track-drafts] the server answered a draft-log request with main-journal content — '
    + 'draft persistence is disabled until the server is restarted (track-editor TE4.1)')
}

const logKey = (projectId: string, voiceId: number): string => `${projectId}|${draftLogName(voiceId)}`

function newCid(): string {
  const random = globalThis.crypto?.randomUUID?.()
  return random ?? `d${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`
}

/** null = unknown/empty. Also the detector: a non-draft payload here means the server ignored `log`. */
async function resolveTip(projectId: string, voiceId: number): Promise<string | null> {
  const key = logKey(projectId, voiceId)
  const cached = tipByLog.get(key)
  if (cached !== undefined) return cached
  try {
    const chain = await projectApi.fetchUndoLogChain(projectId, { limit: 1, log: draftLogName(voiceId) })
    const head = chain.commits[0]
    if (head !== undefined && !isDraftPayload(head.payload)) {
      markUnavailable()
      return null
    }
    const tip = head === undefined ? null : (chain.refs.main ?? head.cid)
    tipByLog.set(key, tip)
    return tip
  } catch {
    tipByLog.set(key, null)
    return null
  }
}

/** Append one operation to a voice's draft log. Never throws — a failed draft write must not break
 *  the edit the user just made; the in-memory staging stays the source of truth for this session. */
export async function appendVoiceDraft(
  filePath: string,
  voiceId: number,
  payload: TrackDraftPayload,
): Promise<void> {
  if (draftLogUnavailable) return
  const project = await getProjectForPath(filePath)
  if (project === null) return
  const key = logKey(project.id, voiceId)
  const previous = queueByLog.get(key) ?? Promise.resolve()
  const next = previous.then(async () => {
    if (draftLogUnavailable) return
    const parent = await resolveTip(project.id, voiceId)
    if (draftLogUnavailable) return
    const cid = newCid()
    try {
      const result = await projectApi.appendUndoLog({
        id: project.id,
        log: draftLogName(voiceId),
        advanceMain: true,
        commits: [{ cid, parent, type: 'delta', atMs: payload.atMs, payload }],
      })
      // A 409 (rejected parent) is RETURNED, not thrown, and its refs describe whatever log the server
      // actually addressed. Trusting them on a server that ignores `log` would hand us the MAIN
      // journal's tip and the next append would graft a draft onto the project's real history — so a
      // rejection only ever invalidates the cache.
      if (result.appended === 0) {
        tipByLog.delete(key)
        return
      }
      tipByLog.set(key, result.refs.main ?? cid)
      draftRevision.value += 1
    } catch {
      // Unknown state after a failure — forget the cached tip so the next append re-reads it.
      tipByLog.delete(key)
    }
  })
  queueByLog.set(key, next)
  await next
}

/** The newest draft entry of a voice, or null when it has no draft log. */
export async function readVoiceDraftTip(filePath: string, voiceId: number): Promise<TrackDraftEntry | null> {
  const entries = await readVoiceDraftChain(filePath, voiceId, 1)
  return entries[0] ?? null
}

/** The voice's draft operations, newest first (the chain walks parents from `main`). */
export async function readVoiceDraftChain(
  filePath: string,
  voiceId: number,
  limit = 50,
): Promise<readonly TrackDraftEntry[]> {
  if (draftLogUnavailable) return []
  const project = await getProjectForPath(filePath)
  if (project === null) return []
  try {
    const chain = await projectApi.fetchUndoLogChain(project.id, { limit, log: draftLogName(voiceId) })
    const head = chain.commits[0]
    // Same detector as resolveTip: main-journal content where a draft log was asked for means the
    // server predates TE4.1. Reading those rows as "track history" would be a lie, so we stop.
    if (head !== undefined && !isDraftPayload(head.payload)) {
      markUnavailable()
      return []
    }
    tipByLog.set(logKey(project.id, voiceId), head === undefined ? null : (chain.refs.main ?? head.cid))
    return chain.commits
      .filter((commit) => isDraftPayload(commit.payload))
      .map((commit) => ({ cid: commit.cid, payload: commit.payload as TrackDraftPayload }))
  } catch {
    return []
  }
}

/** Drop a voice's whole draft log (its own directory — the project's main journal is untouched). */
export async function clearVoiceDraft(filePath: string, voiceId: number): Promise<void> {
  const project = await getProjectForPath(filePath)
  if (project === null) return
  try {
    await projectApi.clearUndoLog(project.id, undefined, draftLogName(voiceId))
  } catch {
    // Nothing to clear / offline — the caller treats drafts as best-effort.
  }
  tipByLog.delete(logKey(project.id, voiceId))
  draftRevision.value += 1
}

/** Test seam: drop the cached tips (the module is a singleton across the app). */
export function resetDraftTipCache(): void {
  tipByLog.clear()
  queueByLog.clear()
  draftLogUnavailable = false
}
