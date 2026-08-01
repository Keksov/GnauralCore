// track-editor TE4.2: the Vue-free half of the per-voice draft journal — its payload shape, the log
// naming rule, the anchor fingerprint and the payload guard. Kept apart from the transport
// (track-editor-drafts.ts, which pulls in use-project and the fetch layer) for the same reason
// undo-log-sync.ts is: everything with actual logic must be importable by `bun test` without Vue.
import type { GTrackPoint } from './gtrack-model'

/** The draft log directory name for a voice — validated server-side as one safe path segment. */
export function draftLogName(voiceId: number): string {
  return `v${voiceId}`
}

/** The staged state of one voice, as a draft commit carries it. */
export interface TrackDraftVoiceState {
  readonly description: string
  readonly mono: boolean
  readonly points: readonly GTrackPoint[]
}

/**
 * TE-D5: what the edit was made against. `mainCid` is the project undo-log commit the live document
 * stood at; `voiceHash` is a cheap fingerprint of the LIVE voice at that moment. Together they answer
 * "did the document move under this draft?" without storing a second copy of the document.
 */
export interface TrackDraftAnchor {
  readonly mainCid: string | null
  readonly voiceHash: number
}

export interface TrackDraftPayload {
  /** Operation kind, for the history row's icon/label. */
  readonly kind: string
  readonly label: string
  readonly atMs: number
  readonly anchor: TrackDraftAnchor
  readonly voice: TrackDraftVoiceState
  /** TE-D4: the marker written right after «Применить» — the state below it is the pre-apply one. */
  readonly applied?: boolean
}

export interface TrackDraftEntry {
  readonly cid: string
  readonly payload: TrackDraftPayload
}

/** djb2 over the fields that make a voice's editable state — exactly what the editor can change. */
export function voiceFingerprint(state: TrackDraftVoiceState): number {
  let hash = 5381
  const push = (value: string | number | boolean): void => {
    const text = typeof value === 'string' ? value : String(value)
    for (let i = 0; i < text.length; i += 1) {
      hash = (((hash << 5) + hash) ^ text.charCodeAt(i)) | 0
    }
  }
  push(state.description)
  push(state.mono)
  for (const p of state.points) {
    push(p.timeSec)
    push(p.baseFreq)
    push(p.beatFreqHalf)
    push(p.volL)
    push(p.volR)
  }
  return hash
}

/**
 * TE4.5b (TE-D10a, ветка «редактор закрыт»): what to do with a PARKED draft when the editor comes back
 * to its track — the whole rule, as three comparisons.
 *
 *  - `drop`    — the draft says exactly what the document already says, OR the draft carries no edits
 *                of its own (draft == anchor): a clean close, an editor undo back to clean, or a
 *                «Редактировать текущее» closure marker. Nothing to offer, no banner — restoring an
 *                edit-free draft would only UNDO the graph edits made since (JF1.4 приёмка,
 *                2026-08-02: точка сдвинута при закрытом редакторе → dismissed-верхушка воскресала
 *                баннером, потому что этот случай падал в ask).
 *  - `restore` — the document has not moved since the draft was made, so there is only one truth: bring
 *                the edits back silently (owner req. 6 — a draft survives closing the editor and
 *                restarting the program).
 *  - `ask`     — the document MOVED under the draft: while the editor was closed a graph edit went to
 *                the main journal (TE-D10a p. 2). Two truths now exist and only the user can choose,
 *                which is what the persistent banner is for.
 *
 * `drop` is checked first on purpose: a graph edit that happens to reproduce the draft leaves nothing
 * to decide, even though the anchor no longer matches.
 */
export type ParkedDraftDisposition = 'drop' | 'restore' | 'ask'

export function classifyParkedDraft(
  draftHash: number,
  anchorHash: number,
  liveHash: number,
): ParkedDraftDisposition {
  if (draftHash === liveHash) return 'drop'
  if (draftHash === anchorHash) return 'drop' // edit-free draft: nothing to return to
  if (anchorHash === liveHash) return 'restore'
  return 'ask'
}

/** Payloads come back as `unknown` (the store is content-opaque) — validate before trusting one. */
export function isDraftPayload(value: unknown): value is TrackDraftPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.kind !== 'string' || typeof record.atMs !== 'number') return false
  const voice = record.voice as Record<string, unknown> | undefined
  if (voice === undefined || typeof voice.description !== 'string' || typeof voice.mono !== 'boolean') return false
  if (!Array.isArray(voice.points)) return false
  const anchor = record.anchor as Record<string, unknown> | undefined
  return anchor !== undefined && typeof anchor.voiceHash === 'number'
}
