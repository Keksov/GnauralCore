// track-editor TE2.2 (TE-D4): the editor's staging copy of the file.
//
// Staging is a SECOND GTrackModel instance with its OWN history container — not a parallel data
// structure. The model class carries no singletons (its undo log is injected), and there is already
// a precedent for a throwaway second instance: use-gtrack-lanes.ts builds one inside
// reconstructUndoLogStateAt. Everything the editor does therefore reuses the model's own
// operations, and «Применить» can replay them into the live model as ONE transaction (TE2.3).
//
// What does NOT live here (TE-D4, quiz-3): `mute`. It is not a model field at all — it lives in the
// project-store `voiceState` section and is not undoable through the model, so the editor applies it
// immediately, straight through AudioPage's voice-state patch, exactly like the track list does.
//
// Module-level singleton for the same reason as the panel stores: the editor panel and (later) its
// history companion must see the same staging without prop plumbing.
import { computed, effectScope, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import {
  GTrackModel,
  createGTrackHistory,
  editableToSchedule,
  pointFieldsEqual,
  segmentsToPoints,
  type GTrackPoint,
  type GTrackVoice,
} from './gtrack-model'
import {
  extractVoiceBlock,
  findPreparseVoiceIds,
  patchGnauralXml,
  replaceVoiceBlock,
  voiceBlockId,
} from './gtrack-xml'
import {
  documentLineToBlockLine,
  issueLine,
  mergeServiceTags,
  stripServiceTags,
  type VoiceXmlIssue,
} from './voice-xml-edit'
import { audioApi } from '../audio-api'
import type { GnauralScheduleData } from '@protocol'
import type { PointTableAction, PointTableGroup } from './point-inspector-model'
import {
  appendVoiceDraft,
  classifyParkedDraft,
  voiceFingerprint,
  type TrackDraftVoiceState,
} from './track-editor-drafts'
import { beatFromHalf, tableValuesToPointPatch } from './point-inspector-model'
import {
  appendPoint as appendPointOp,
  deletePoints,
  insertAfter as insertAfterOp,
  pasteAt,
} from './point-table-ops'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useAudioStore } from '../stores/audio'

/** One voice of the edited track, as the editor's bars render it. */
export interface TrackEditorVoiceRow {
  readonly id: number
  readonly description: string
  readonly mono: boolean
  readonly preparse: boolean
  readonly pointCount: number
  /** Staged value differs from the live model right now (TE-D11: the diff is always staged-vs-live). */
  readonly descriptionChanged: boolean
  readonly monoChanged: boolean
  /** How many of this voice's points differ from live (added/removed count too). */
  readonly pointsChanged: number
}

/** TE5.4: a refusal carries the lines to mark, so the gutter can point at them. */
export type VoiceXmlReplaceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly issues?: readonly VoiceXmlIssue[] }

export interface TrackEditorStaging {
  readonly laneId: Ref<number | null>
  readonly voices: ComputedRef<readonly TrackEditorVoiceRow[]>
  /** Number of staged field changes — the «Применить (N)» counter (mute never counts, TE-D4). */
  readonly pendingCount: ComputedRef<number>
  readonly hasPending: ComputedRef<boolean>
  /** Point the staging at a lane, rebuilding it from the live model. No-op if already there. */
  readonly retarget: (laneId: number | null) => void
  /** Rebuild from the live model, dropping staged changes. */
  readonly reset: () => void
  readonly setVoiceDescription: (voiceId: number, description: string) => void
  readonly setVoiceMono: (voiceId: number, mono: boolean) => void
  /** TE3.3: the voice's points as the shared point table wants them (beat is the FULL beat, GT-D6). */
  readonly voiceGroups: (voiceId: number) => readonly PointTableGroup[]
  /** TE3.3: the staging commit adapter — the same PointTableAction the group mode sends to the live model. */
  readonly applyTableAction: (action: PointTableAction) => void
  /**
   * TE4.2/TE4.5b: voices whose parked draft disagrees with the live document — the document moved under
   * the editor's changes while it was closed. Staging is left ON the live state (TE-D10a: what the graph
   * shows is what is live), the parked state is kept, and the persistent banner asks the user which of
   * the two to keep. Non-empty ⇒ the banner is up.
   */
  readonly conflictVoiceIds: ComputedRef<readonly number[]>
  /** TE4.2: voices whose draft log survived but which are gone from the file — orphaned drafts. */
  readonly orphanVoiceIds: ComputedRef<readonly number[]>
  /**
   * TE4.5b: «Вернуться к правкам» — put every parked state back into staging, on top of the current
   * document. Returns how many voices were restored. «Применить» then writes the editor's voices WHOLE
   * (TE-D11), so the intermediate graph edits are overwritten but stay in the main journal.
   */
  readonly returnToParkedDraft: () => number
  /** TE4.5b: «Редактировать текущее» — keep the document as it is and retire the parked draft. */
  readonly dismissParkedDraft: () => number
  /**
   * TE4.5b: every voice that carries an unapplied change right now — staged in this session, parked by a
   * closed editor, or still sitting in a draft log from a previous run. Drives the track's warning icon
   * (TE-D10a p. 5: «иконка… всегда, пока у трека есть неприменённые правки»).
   */
  readonly pendingVoiceIds: ComputedRef<ReadonlySet<number>>
  /**
   * TE4.4: put one voice of the staging back to a recorded state — what «Применить» on a row of the
   * track-history panel does. Returns false when there is no staging or the voice is not in it.
   */
  readonly restoreVoiceState: (voiceId: number, state: TrackDraftVoiceState) => boolean
  /** TE4.5: voices captured by the open editor — empty when it is closed. */
  readonly capturedVoiceIds: ComputedRef<ReadonlySet<number>>
  /** TE4.5: the editor panel reports its open state; capture follows it. */
  readonly setEditorOpen: (open: boolean) => void
  /**
   * TE4.6 (TE-D13): the editor's OWN undo/redo — the cursor of the staging model's history, not the
   * project journal. Ctrl+Z with focus inside the editor walks these; outside it the main undo is
   * untouched.
   */
  readonly canUndo: ComputedRef<boolean>
  readonly canRedo: ComputedRef<boolean>
  readonly undo: () => boolean
  readonly redo: () => boolean
  /**
   * TE5.1 (TE-D12): the per-voice XML escape hatch. `readVoiceXml` returns the `<voice>` block AS THE
   * EDITOR WOULD WRITE IT (the document patched with the staged points), so what is shown is what
   * «Применить» would produce. `replaceVoiceXml` validates the user's block by splicing it back and
   * letting Gnaural.exe judge; only then does it reach staging, as this voice's delta and nothing else.
   */
  readonly readVoiceXml: (voiceId: number) => Promise<string>
  readonly replaceVoiceXml: (voiceId: number, block: string) => Promise<VoiceXmlReplaceResult>
  /**
   * TE5.5: the live pass behind the gutter markers — `gnaural --validate-strict` on the candidate,
   * findings for this voice only, already placed on the lines of the text the user is editing.
   */
  readonly lintVoiceXml: (voiceId: number, block: string) => Promise<readonly VoiceXmlIssue[]>
  /** TE2.3: replay the staged diff into the live model as ONE transaction. False = nothing done. */
  readonly apply: () => boolean
}

const stagingModel = shallowRef<GTrackModel | null>(null)
const stagingLaneId = ref<number | null>(null)
// GTrackModel is a plain class: mutations swap its internal schedule reference, which Vue cannot
// see. Every staged edit bumps this counter, and the computeds below read it. Same trick as
// use-gtrack-lanes' refreshEditState.
const stagingVersion = ref(0)
// TE4.5: capture only holds while the editor panel is open. The panel store writes this — the staging
// composable must not import the panel (the editor dialog does, and it owns the panel state).
const editorOpen = ref(false)
// Has the user staged anything since the last rebuild? Drives the resync below: while the answer is
// no, the staging copy simply mirrors the live model.
let stagingDirty = false

// TE4.2: drafts whose voice is gone from the file.
const orphanVoices = ref<readonly number[]>([])

/**
 * TE4.5b: one voice's staged state that the editor no longer owns — «черновик».
 *
 * A draft is parked when the editor stops being the truth for its track: the panel is closed, or it is
 * retargeted to another track. From that moment the graph edits the LIVE model again and its changes go
 * to the main journal (TE-D10a p. 2), so the parked state has to be kept somewhere that survives the
 * staging copy being resynced — here, and in the voice's draft log for the next run.
 *
 * `anchorHash` is the live fingerprint at the moment of parking: comparing it with live later answers
 * "did the document move under this draft?", which is the whole banner decision (classifyParkedDraft).
 */
interface ParkedVoiceDraft {
  readonly voiceId: number
  readonly state: TrackDraftVoiceState
  readonly anchorHash: number
  /**
   * TE4.8-fix2 (owner 2026-07-31: «вношу изменения в редакторе, появляется банер»): does this draft
   * still need the USER to choose? Parking alone does not — the document has not moved yet, and the
   * draft will come back by itself on the next open. Only resolveDrafts sets this, and only for the
   * `ask` case. Conflating "parked" with "conflicting" put the banner up the moment a panel was closed.
   */
  readonly needsDecision: boolean
}

/** Parked drafts still waiting for a decision — non-empty ⇒ the editor shows its banner. */
const parkedDrafts = ref<readonly ParkedVoiceDraft[]>([])
/** Generation of the draft-resolving pass; a newer one (or another lane) supersedes an in-flight one. */
let resolveSeq = 0

/**
 * TE4.5b: voices with an unapplied draft ON DISK that this session has not looked at yet. After a
 * restart nothing is parked in memory, but the logs are still there — and a track carrying unapplied
 * changes must show its warning icon before anyone opens an editor on it (TE-D10a p. 5).
 */
const knownDraftVoices = ref<ReadonlySet<number>>(new Set())

/** A short human label for a draft row — the history panel (TE4.4) renders it next to the kind. */
function draftLabelFor(kind: string): string {
  switch (kind) {
    case 'graph-edit': return 'правка в графике'
    case 'apply-row': return 'значения точки'
    case 'apply-row-time': return 'время точки'
    case 'apply-all-rows': return 'значения точек'
    case 'delete-rows': return 'удаление точек'
    case 'insert-after': return 'вставка точки'
    case 'append-point': return 'точка в конец'
    case 'paste-rows': return 'вставка из буфера'
    // TE4.5b: the three rows the draft handover itself writes.
    case 'restore-state': return 'возврат к записи'
    // TE4.6: the editor's own undo/redo (TE-D13) — a move of the staging cursor, logged like any change.
    case 'editor-undo': return 'отмена правки'
    case 'editor-redo': return 'повтор правки'
    case 'draft-return': return 'возврат к черновику'
    case 'dismissed': return 'черновик отложен'
    default: return kind
  }
}

let singleton: TrackEditorStaging | null = null

export function useTrackEditorStaging(): TrackEditorStaging {
  if (singleton !== null) return singleton
  // A DETACHED scope, like useSharedGtrackLanes and useTrackHistorySource: the watchers below must
  // outlive whichever component asked for the staging first. That is load-bearing for TE4.5b — the
  // resync watch is what keeps a PARKED staging copy following the live document while the editor is
  // closed, and if it were registered in the editor panel's own scope it would die with the panel,
  // precisely when it starts to matter.
  const scope = effectScope(true)
  singleton = scope.run(() => buildTrackEditorStaging()) ?? null
  if (singleton === null) throw new Error('useTrackEditorStaging: initialisation failed')
  return singleton
}

function buildTrackEditorStaging(): TrackEditorStaging {
  const gtracks = useSharedGtrackLanes()
  const audio = useAudioStore()

  // ORDER MATTERS HERE (owner, 2026-07-30: the audio tab went blank with «Cannot access 'capturedIds'
  // before initialization»). Everything reactive this builder DECLARES comes first, and everything it
  // REGISTERS — the watches — comes last, at the bottom of the function. (The capture adapter that
  // originally made this ordering load-bearing is gone since JF3.1, but the discipline stays: a watch
  // registered above a declaration reads it in the temporal dead zone, and only the running app sees it.)

  /** The voice ids of the edited lane, in the lane's own order. */
  const laneVoiceIds = computed<readonly number[]>(() => {
    const id = stagingLaneId.value
    if (id === null) return []
    return gtracks.lanes.value.find((l) => l.id === id)?.voiceIds ?? []
  })

  /**
   * JF3.1 (JF-D1, перенесён владельцем 2026-08-02): capture is GONE. The editor no longer owns
   * voices — every edit, whichever surface makes it, goes to the live model, the journal and the
   * write-through file. Always empty; the export survives until JF4.1 deletes the concept.
   */
  const capturedIds = computed<ReadonlySet<number>>(() => new Set<number>())

  // TE4.6: through the reactive liveSchedule, not model.schedule. The model mutates in place, so a
  // computed reading it never re-ran when the document changed — the staged-vs-live diff (and therefore
  // «Применить (N)», the warning icon and what park() considers changed) kept answering against the
  // document as it was when the copy was built. The capture overlay in `gtracks.voices` is the wrong
  // source for the opposite reason: it hands back the staged voice itself.
  function liveVoice(voiceId: number): GTrackVoice | null {
    return gtracks.liveSchedule.value?.voices.find((v) => v.id === voiceId) ?? null
  }

  function build(): void {
    const live = gtracks.model.value
    if (live === null) {
      stagingModel.value = null
      return
    }
    // withPointIds: point identity survives the round-trip, so phase C can address rows by point.
    stagingModel.value = new GTrackModel(
      editableToSchedule(live.schedule, true),
      gtracks.preparseVoiceIds.value,
      createGTrackHistory(),
    )
    stagingDirty = false
    stagingVersion.value += 1
  }

  /** The live voice as a draft payload sees it (TE4.2). */
  function liveVoiceState(voiceId: number): TrackDraftVoiceState | null {
    const voice = liveVoice(voiceId)
    return voice === null ? null : { description: voice.description, mono: voice.mono, points: voice.points }
  }

  function stagedVoiceState(voiceId: number): TrackDraftVoiceState | null {
    const voice = stagingModel.value?.schedule.voices.find((v) => v.id === voiceId)
    return voice === undefined ? null : { description: voice.description, mono: voice.mono, points: voice.points }
  }

  // JF3.1: recordDraft is gone with capture — the editor writes to the live model, so its edits live
  // in the MAIN journal; the draft logs receive nothing new (they stay readable in the history panel).

  /**
   * Write one parked state into a model — the MUTATOR half only. It never opens a transaction of its
   * own: transactions do not nest (beginEdit throws), and both callers already own one — the silent
   * restore below, and «Вернуться к правкам», which goes through editStaging so the return is journalled.
   */
  function applyParkedState(model: GTrackModel, draft: ParkedVoiceDraft): void {
    if (model.schedule.voices.find((v) => v.id === draft.voiceId) === undefined) return
    model.setVoiceDescription(draft.voiceId, draft.state.description)
    model.setVoiceMono(draft.voiceId, draft.state.mono)
    if (draft.state.points.length >= 2) model.replaceVoicePoints(draft.voiceId, draft.state.points)
  }

  /** The silent restore: the draft is simply re-adopted, so it gets no new commit of its own. */
  function stageParked(draft: ParkedVoiceDraft): boolean {
    const staged = stagingModel.value
    if (staged === null) return false
    if (staged.schedule.voices.find((v) => v.id === draft.voiceId) === undefined) return false
    staged.edit(() => applyParkedState(staged, draft), 'track-editor-restore')
    return true
  }

  /**
   * TE4.2 + TE4.5b: decide what happens to each of this track's parked drafts, now that the editor is
   * back on it. The candidate is the state parked in memory THIS session (JF1.4 раунд 2: the log-tip
   * fallback is retired — see candidateDraft). The three-way rule itself is Vue-free and tested
   * (classifyParkedDraft); this only feeds it and acts on the answer.
   */
  async function resolveDrafts(voiceIds: readonly number[]): Promise<void> {
    // The same path the shared gtracks singleton is built from (useSharedGtrackLanes passes
    // audio.displayFilePath) — the draft log lives under that file's project.
    const filePath = audio.displayFilePath
    if (filePath === null || filePath === '') return
    // Reading the logs is asynchronous, and the editor can be closed or retargeted while we are in it.
    // Restoring a draft into a staging copy nobody owns any more would leave it dirty and therefore
    // frozen (the resync watch skips a dirty copy) — so a superseded pass gets out without touching
    // anything, and a pass whose editor closed puts the copy back on the live document.
    const seq = ++resolveSeq
    const lane = stagingLaneId.value
    const superseded = (): boolean => seq !== resolveSeq || stagingLaneId.value !== lane
    const stillParked: ParkedVoiceDraft[] = []
    let restored = false
    for (const voiceId of voiceIds) {
      const live = liveVoiceState(voiceId)
      if (live === null) continue
      const candidate = candidateDraft(voiceId)
      if (superseded()) return
      if (!editorOpen.value) {
        build()
        return
      }
      if (candidate === null) continue
      const disposition = classifyParkedDraft(
        voiceFingerprint(candidate.state),
        candidate.anchorHash,
        voiceFingerprint(live),
      )
      // 'drop': the draft says what the document already says (e.g. the tip right after «Применить»).
      if (disposition === 'drop') continue
      if (disposition === 'restore') {
        if (stageParked(candidate)) restored = true
        continue
      }
      stillParked.push({ ...candidate, needsDecision: true })
    }
    // Only the undecided ones stay parked: a restored draft now lives in staging, a dropped one is gone.
    setParked(stillParked, voiceIds)
    if (restored) {
      stagingDirty = true
      stagingVersion.value += 1
    }

    // TE4.2 (risk «осиротевшие черновики»): a draft whose voice is no longer in the file. We do not
    // delete it — a voice can come back (an undo of its removal), and silently destroying user work is
    // worse than a stale folder. It is reported so the history panel can mark it (TE4.4) and the owner
    // can decide the retention rule later.
    const known = new Set((gtracks.liveSchedule.value?.voices ?? []).map((v) => v.id))
    orphanVoices.value = voiceIds.filter((id) => !known.has(id))
  }

  /**
   * The state to weigh against the document: what THIS SESSION parked — and nothing else. JF1.4
   * (приёмка, раунд 2, 2026-08-02): the log-tip fallback is retired ahead of phase C. Journal-first
   * has no cross-session drafts (the journal IS the history), and unapplied tips from old sessions
   * kept resurrecting the banner honestly-but-unwantedly: «Вернуться к правкам» itself writes a new
   * unapplied tip, so after ANY later graph edit the banner came back, forever (measured on the
   * owner's wakeup.gnaural: a draft-return tip vs a moved document → 'ask' every reopen). The logs
   * stay on disk and in the track-history panel; the whole parking machinery goes in phase C (JF-D11).
   */
  function candidateDraft(voiceId: number): ParkedVoiceDraft | null {
    return parkedDrafts.value.find((d) => d.voiceId === voiceId) ?? null
  }

  /** Replace the parked set, forgetting the on-disk marks of the voices we have just decided about. */
  function setParked(next: readonly ParkedVoiceDraft[], decided: readonly number[]): void {
    const keep = parkedDrafts.value.filter((d) => !decided.includes(d.voiceId) && !next.some((n) => n.voiceId === d.voiceId))
    parkedDrafts.value = [...keep, ...next]
    if (decided.length > 0) {
      const rest = new Set(knownDraftVoices.value)
      for (const id of decided) rest.delete(id)
      knownDraftVoices.value = rest
    }
  }

  /**
   * TE4.5b (TE-D10a p. 2): the editor stops owning this track — park its changes as a draft and let the
   * staging copy follow the live document again.
   *
   * Nothing is written to the log here: every staged mutation already wrote its own commit through
   * editStaging, so the voice's tip IS this state. What park adds is the in-memory copy — the log write
   * is best-effort (it can be off entirely on a pre-TE4.1 server), and losing the user's edits because a
   * POST failed would be the worst outcome of the whole feature.
   */
  function park(): void {
    const changed: ParkedVoiceDraft[] = []
    for (const row of voices.value) {
      if (!row.descriptionChanged && !row.monoChanged && row.pointsChanged === 0) continue
      const state = stagedVoiceState(row.id)
      const live = liveVoiceState(row.id)
      if (state === null || live === null) continue
      // needsDecision stays false: parking is not a conflict. The banner only goes up when the document
      // has actually moved under the draft, which only resolveDrafts can tell.
      changed.push({ voiceId: row.id, state, anchorHash: voiceFingerprint(live), needsDecision: false })
    }
    if (changed.length === 0) return
    setParked(changed, changed.map((d) => d.voiceId))
    // Release the copy: from here the graph is the truth again and the resync watch follows it.
    build()
  }

  /** TE4.5b: «Вернуться к правкам» — the parked state wins over the document the user sees. */
  function returnToParkedDraft(): number {
    // Only what the banner offered: a parked draft of another track is not part of this decision.
    const offered = parkedDrafts.value.filter((d) => d.needsDecision)
    let restored = 0
    for (const draft of offered) {
      // Through editStaging, so the return is itself a draft commit and a row in the track journal.
      if (editStaging('draft-return', [draft.voiceId], (m) => applyParkedState(m, draft))) restored += 1
    }
    parkedDrafts.value = parkedDrafts.value.filter((d) => !d.needsDecision)
    return restored
  }

  /**
   * TE4.5b: «Редактировать текущее» — the document wins. The parked state is NOT deleted: a commit
   * carrying the live state is appended, so the log keeps the draft below it (the history panel can
   * still put any of those rows back) while the tip now agrees with the document and offers nothing.
   */
  function dismissParkedDraft(): number {
    const dismissed = parkedDrafts.value.filter((d) => d.needsDecision)
    parkedDrafts.value = parkedDrafts.value.filter((d) => !d.needsDecision)
    const filePath = audio.displayFilePath
    if (filePath !== null && filePath !== '') {
      const atMs = Date.now()
      for (const draft of dismissed) {
        const live = liveVoiceState(draft.voiceId)
        if (live === null) continue
        void appendVoiceDraft(filePath, draft.voiceId, {
          kind: 'dismissed',
          label: draftLabelFor('dismissed'),
          atMs,
          anchor: { mainCid: gtracks.undoLogCidAt(gtracks.undoCursor.value) ?? null, voiceHash: voiceFingerprint(live) },
          voice: { description: live.description, mono: live.mono, points: live.points.map((p) => ({ ...p })) },
        })
      }
    }
    return dismissed.length
  }

  /**
   * TE4.5b marked, at load time, the voices whose LOG still held an unapplied draft. Retired with
   * the cross-session drafts (JF1.4 раунд 2 — see candidateDraft): old log entries are history, not
   * pending work, so the warning icons follow only what THIS session parks, until phase C removes
   * parking altogether. The function survives as the reset so file switches clear stale marks.
   */
  async function scanDraftLogs(): Promise<void> {
    knownDraftVoices.value = new Set()
  }

  // TE4.4: the row-level «Применить» of the track-history panel. It writes into STAGING (never the
  // live model) — the editor's own «Применить (N)» is still the only path to the project journal.
  // TE4.5b: through editStaging like every other mutation, so the draft log's tip keeps being the staged
  // state. Parking leans on exactly that invariant, and a path that skipped it would park a stale state.
  function restoreVoiceState(voiceId: number, state: TrackDraftVoiceState): boolean {
    try {
      return editStaging('restore-state', [voiceId], (m) => {
        if (m.schedule.voices.find((v) => v.id === voiceId) === undefined) return
        m.setVoiceDescription(voiceId, state.description)
        m.setVoiceMono(voiceId, state.mono)
        if (state.points.length >= 2) m.replaceVoicePoints(voiceId, state.points.map((p) => ({ ...p })))
      })
    } catch {
      return false
    }
  }

  function retarget(laneId: number | null): void {
    if (laneId === stagingLaneId.value && stagingModel.value !== null) return
    // TE4.5b (TE-D10a p. 2): retargeting with a dirty staging parks the changes as a draft first —
    // silently, because the user asked for another track, not for a dialog. They come back the next time
    // this track is opened: untouched document ⇒ by themselves, moved document ⇒ through the banner.
    park()
    stagingLaneId.value = laneId
    build()
    // TE4.2: pick the new track's drafts back up (persistence across restarts, owner req. 6). Only while
    // the editor is open — setEditorOpen does it on mount, and a closed editor must not resurrect a
    // draft behind the user's back.
    if (editorOpen.value) void resolveDrafts(laneVoiceIds.value)
  }

  function reset(): void {
    build()
  }

  /** Points differing from live, by index; a length difference counts as that many changes. */
  function countChangedPoints(staged: readonly GTrackPoint[], live: readonly GTrackPoint[] | null): number {
    if (live === null) return 0
    let n = Math.abs(staged.length - live.length)
    const common = Math.min(staged.length, live.length)
    for (let i = 0; i < common; i += 1) {
      if (!pointFieldsEqual(staged[i]!, live[i]!)) n += 1
    }
    return n
  }

  const voices = computed<readonly TrackEditorVoiceRow[]>(() => {
    void stagingVersion.value
    const staged = stagingModel.value
    if (staged === null) return []
    const rows: TrackEditorVoiceRow[] = []
    for (const voiceId of laneVoiceIds.value) {
      const voice = staged.schedule.voices.find((v) => v.id === voiceId)
      if (voice === undefined) continue
      const live = liveVoice(voiceId)
      rows.push({
        id: voice.id,
        description: voice.description,
        mono: voice.mono,
        preparse: voice.preparse,
        pointCount: voice.points.length,
        descriptionChanged: live !== null && live.description !== voice.description,
        monoChanged: live !== null && live.mono !== voice.mono,
        pointsChanged: countChangedPoints(voice.points, live?.points ?? null),
      })
    }
    return rows
  })

  const pendingCount = computed<number>(() => {
    let n = 0
    for (const row of voices.value) {
      if (row.descriptionChanged) n += 1
      if (row.monoChanged) n += 1
      n += row.pointsChanged
    }
    return n
  })

  // TE3.3: rows for the SHARED point table. The beat convention lives here (TE-D6): the table shows
  // and edits the FULL beat, the model stores the half — the adapter owns both directions, or staging
  // would double the beat on every round-trip.
  function voiceGroups(voiceId: number): readonly PointTableGroup[] {
    void stagingVersion.value
    const staged = stagingModel.value
    const voice = staged?.schedule.voices.find((v) => v.id === voiceId)
    if (voice === undefined) return []
    return [{
      voiceId: voice.id,
      name: voice.description.trim() !== '' ? voice.description : `#${voice.id}`,
      rows: voice.points.map((p, index) => ({
        voiceId: voice.id,
        pointIndex: index,
        timeSec: p.timeSec,
        baseFreq: p.baseFreq,
        beatFreq: beatFromHalf(p.beatFreqHalf),
        volL: p.volL,
        volR: p.volR,
      })),
    }]
  }

  // TE3.3 (TE-D6): the STAGING commit adapter. The very same actions the group mode applies to the
  // live model land here in the staging copy instead — that is the only difference between the two
  // surfaces. 'set-autosave' is inert: in the editor nothing is live until «Применить» (TE-D4).
  function applyTableAction(action: PointTableAction): void {
    // TE4.2/TE4.4-fix: each branch hands editStaging the voices it touches — that single funnel writes
    // the draft entry, and only when the transaction actually changed something.
    switch (action.kind) {
      case 'apply-row':
        editStaging(action.kind, [action.voiceId], (m) =>
          m.setPointFields(action.voiceId, action.pointIndex, tableValuesToPointPatch(action.values)))
        break
      case 'apply-row-time':
        editStaging(action.kind, [action.voiceId], (m) =>
          m.movePoint(action.voiceId, action.pointIndex, Math.max(0, action.timeSec)))
        break
      case 'apply-all-rows':
        editStaging(action.kind, [...new Set(action.rows.map((r) => r.voiceId))], (m) => {
          for (const row of action.rows) {
            if (row.timeSec !== undefined && Number.isFinite(row.timeSec)) {
              m.movePoint(row.voiceId, row.pointIndex, Math.max(0, row.timeSec))
            }
            m.setPointFields(row.voiceId, row.pointIndex, tableValuesToPointPatch(row.values))
          }
        })
        break
      // TE3.4: the Excel operations run through the SAME pure transforms as the live surface; only the
      // model they are applied to differs. replaceVoicePoints refuses fewer than two points, and the
      // transforms return null in that case, so a refusal is a silent no-op rather than a throw.
      case 'delete-rows': {
        const byVoice = new Map<number, number[]>()
        for (const ref of action.refs) {
          const list = byVoice.get(ref.voiceId) ?? []
          list.push(ref.pointIndex)
          byVoice.set(ref.voiceId, list)
        }
        editStaging(action.kind, [...byVoice.keys()], (m) => {
          for (const [voiceId, indices] of byVoice) {
            const voice = m.schedule.voices.find((v) => v.id === voiceId)
            if (voice === undefined) continue
            const next = deletePoints(voice.points, indices, action.mode)
            if (next !== null) m.replaceVoicePoints(voiceId, next)
          }
        })
        break
      }
      case 'insert-after':
        editStaging(action.kind, [action.voiceId], (m) => {
          const voice = m.schedule.voices.find((v) => v.id === action.voiceId)
          const next = voice === undefined ? null : insertAfterOp(voice.points, action.pointIndex)
          if (next !== null) m.replaceVoicePoints(action.voiceId, next)
        })
        break
      case 'append-point':
        editStaging(action.kind, [action.voiceId], (m) => {
          const voice = m.schedule.voices.find((v) => v.id === action.voiceId)
          const next = voice === undefined ? null : appendPointOp(voice.points, 1)
          if (next !== null) m.replaceVoicePoints(action.voiceId, next)
        })
        break
      case 'paste-rows':
        editStaging(action.kind, [action.voiceId], (m) => {
          const voice = m.schedule.voices.find((v) => v.id === action.voiceId)
          const next = voice === undefined ? null : pasteAt(voice.points, action.pointIndex, action.block, action.mode)
          if (next !== null) m.replaceVoicePoints(action.voiceId, next)
        })
        break
      case 'set-autosave':
        break
    }
  }

  const hasPending = computed<boolean>(() => pendingCount.value > 0)

  // JF3.1: the editor's action kinds mapped onto the journal's existing vocabulary, so its rows read
  // like any other edit («Правка точек», «Точки добавлены»…) instead of the generic fallback.
  const JOURNAL_KIND: Record<string, string> = {
    'apply-row': 'point-edit',
    'apply-row-time': 'point-move',
    'apply-all-rows': 'point-edit',
    'delete-rows': 'point-remove',
    'insert-after': 'point-insert',
    'append-point': 'point-insert',
    'paste-rows': 'point-insert',
  }

  /**
   * The ONE funnel for the editor's mutations. JF3.1 (JF-D1, перенесён владельцем 2026-08-02): it
   * writes to the LIVE model — the same path as the graph — so every gesture reaches the main
   * journal and the write-through file at once. Staging stays a read-mirror (the resync watch
   * rebuilds it from liveSchedule after each edit), drafts are no longer recorded, and nothing here
   * can diverge, park or raise a banner. The name survives until JF4.1 renames the module.
   */
  function editStaging(
    kind: string,
    voiceIds: readonly number[],
    mutate: (model: GTrackModel) => void,
  ): boolean {
    void voiceIds // routing died with capture — the live model is the only destination
    return gtracks.applyEditTransaction((m) => mutate(m as unknown as GTrackModel), JOURNAL_KIND[kind] ?? kind)
  }

  /**
   * JF3.1 (JF-D7): one document, one journal — the editor's Ctrl+Z IS the global undo. The local
   * staging cursor died with capture; the buttons and hotkeys stay wired to this forward.
   */
  function moveStagedHistory(direction: 'undo' | 'redo'): boolean {
    if (direction === 'undo') {
      if (!gtracks.canUndo.value) return false
      gtracks.undoEdit()
    } else {
      if (!gtracks.canRedo.value) return false
      gtracks.redoEdit()
    }
    return true
  }

  function setVoiceDescription(voiceId: number, description: string): void {
    editStaging('voice-name', [voiceId], (m) => m.setVoiceDescription(voiceId, description))
  }

  function setVoiceMono(voiceId: number, mono: boolean): void {
    editStaging('voice-mono', [voiceId], (m) => m.setVoiceMono(voiceId, mono))
  }

  // TE2.3 (TE-D4): «Применить» = ONE m.edit transaction on the live model, so the main journal gets
  // exactly one step for the whole batch instead of one per keystroke. TE-D11: the diff is computed
  // staged-vs-live AT THIS MOMENT, so the step never claims a change that is no longer one.
  function apply(): boolean {
    const staged = stagingModel.value
    if (staged === null) return false

    const edits: { voiceId: number; description?: string; mono?: boolean; points?: readonly GTrackPoint[] }[] = []
    for (const row of voices.value) {
      if (!row.descriptionChanged && !row.monoChanged && row.pointsChanged === 0) continue
      const stagedVoice = staged.schedule.voices.find((v) => v.id === row.id)
      edits.push({
        voiceId: row.id,
        ...(row.descriptionChanged ? { description: row.description } : {}),
        ...(row.monoChanged ? { mono: row.mono } : {}),
        // TE3.3: points go over as a whole list via replaceVoicePoints — the existing checkout
        // primitive. It covers value, time, insert and delete in one shot, and commitEdit still
        // reduces it to one compact points delta, so the journal count stays honest.
        ...(row.pointsChanged > 0 && stagedVoice !== undefined ? { points: stagedVoice.points } : {}),
      })
    }
    if (edits.length === 0) return false

    const ok = gtracks.applyEditTransaction((live) => {
      for (const e of edits) {
        if (e.description !== undefined) live.setVoiceDescription(e.voiceId, e.description)
        if (e.mono !== undefined) live.setVoiceMono(e.voiceId, e.mono)
        if (e.points !== undefined) live.replaceVoicePoints(e.voiceId, e.points)
      }
    }, 'track-editor-apply')
    if (!ok) return false

    // TE4.2 (TE-D4): the local journal SURVIVES «Применить» — it gets a marker commit instead. The
    // state below that marker is the pre-apply one, which is what makes «вернуться к состоянию до
    // применения» possible from the history panel. Written before the rebuild, while the staged state
    // is still the one that was applied.
    // The same path the shared gtracks singleton is built from (useSharedGtrackLanes passes
    // audio.displayFilePath) — the draft log lives under that file's project.
    const filePath = audio.displayFilePath
    if (filePath !== null && filePath !== '') {
      const atMs = Date.now()
      for (const edit of edits) {
        const staged = stagedVoiceState(edit.voiceId)
        if (staged === null) continue
        void appendVoiceDraft(filePath, edit.voiceId, {
          kind: 'applied',
          label: 'применено',
          atMs,
          applied: true,
          // The anchor is the state we just wrote INTO the live model, so a later restore sees the
          // draft as equal to live and offers nothing — exactly right after an apply.
          anchor: { mainCid: null, voiceHash: voiceFingerprint(staged) },
          voice: { description: staged.description, mono: staged.mono, points: staged.points.map((p) => ({ ...p })) },
        })
      }
    }

    // TE4.8-fix2 (owner 2026-07-31: «жму применить — иконка и банер остаются на месте»). Applying is a
    // decision: the editor's content is what the user wants for these voices, so their parked drafts are
    // retired with it — the warning icon and the banner go out together. The log keeps the draft's rows
    // below the «применено» marker written above, so nothing is destroyed; only the offer is withdrawn.
    const appliedIds = new Set(edits.map((e) => e.voiceId))
    parkedDrafts.value = parkedDrafts.value.filter((d) => !appliedIds.has(d.voiceId))
    if (knownDraftVoices.value.size > 0) {
      const rest = new Set(knownDraftVoices.value)
      for (const id of appliedIds) rest.delete(id)
      knownDraftVoices.value = rest
    }

    // Staging is now equal to live — rebuild so the diff (and the counter) is empty again.
    build()
    return true
  }

  /**
   * TE4.5b: the two ends of capture. Opening asks the track's drafts to come back (silently when the
   * document has not moved, through the banner when it has); closing parks whatever is staged, so the
   * graph goes back to editing the live model and the changes are not left dangling in memory.
   */
  function setEditorOpen(open: boolean): void {
    if (editorOpen.value === open) return
    editorOpen.value = open
    if (open) void resolveDrafts(laneVoiceIds.value)
    else park()
  }

  /** Voices of the CURRENT lane whose staged state differs from live right now. */
  const stagedVoiceIds = computed<readonly number[]>(() =>
    voices.value
      .filter((row) => row.descriptionChanged || row.monoChanged || row.pointsChanged > 0)
      .map((row) => row.id),
  )

  // --- TE5.1 (TE-D12): the per-voice XML escape hatch --------------------------------------------

  /**
   * The document as the editor currently sees it: the file's own bytes with the STAGED points patched
   * in — the very transformation «Применить» + Save would perform (saveEdits uses the same two calls).
   * Everything the hatch does starts here, so the XML shown and the XML validated describe one state.
   */
  async function stagedDocumentXml(): Promise<string> {
    const filePath = audio.displayFilePath
    const staged = stagingModel.value
    if (filePath === null || filePath === '' || staged === null) {
      throw new Error('track-editor: no document to read XML from')
    }
    const doc = await audioApi.fetchEditorDocument(filePath)
    return patchGnauralXml(doc.content, staged.schedule, { preserveVoiceIds: findPreparseVoiceIds(doc.content) })
  }

  async function readVoiceXml(voiceId: number): Promise<string> {
    const block = extractVoiceBlock(await stagedDocumentXml(), voiceId)
    if (block === null) throw new Error(`track-editor: voice ${voiceId} is not in the document`)
    // TE5.4 (owner): the service tags are the editor's own bookkeeping — hidden from the view and put
    // back on the way in. What the user sees is what the owner listed: description, the three flags
    // and the entries.
    return stripServiceTags(block)
  }

  /**
   * TE5.5: hand the candidate document to `gnaural --validate-strict` and bring back the findings for
   * THIS voice, already placed on the lines of the user's text.
   *
   * `withSchedule` decides how much work Gnaural does: linting while the user types wants issues only,
   * accepting the text also wants the parse (which runs the preparse generators). Both go through the
   * same call so the editor can never mark one thing and accept another.
   */
  async function askGnaural(
    voiceId: number,
    block: string,
    withSchedule: boolean,
  ): Promise<
    | { readonly kind: 'issues'; readonly issues: readonly VoiceXmlIssue[] }
    | { readonly kind: 'rejected'; readonly message: string; readonly issues?: readonly VoiceXmlIssue[] }
    | { readonly kind: 'ok'; readonly schedule?: GnauralScheduleData }
  > {
    const filePath = audio.displayFilePath
    if (filePath === null || filePath === '') return { kind: 'rejected', message: 'no-file' }

    const documentXml = await stagedDocumentXml()
    const original = extractVoiceBlock(documentXml, voiceId)
    if (original === null) return { kind: 'rejected', message: 'voice-missing' }
    const merged = mergeServiceTags(block, original)

    const candidate = replaceVoiceBlock(documentXml, voiceId, merged.block)
    if (candidate === null) return { kind: 'rejected', message: 'voice-missing' }
    // Where the block sits in the candidate document — Gnaural counts lines from the document's top.
    const blockStartLine = candidate.slice(0, candidate.indexOf(merged.block)).split('\n').length

    try {
      const answer = await audioApi.validateEditorDocument({ path: filePath, content: candidate, withSchedule })
      // Other voices of the document may carry findings of their own (an old file with a stale
      // entrycount, say). They are none of this panel's business — it edits one voice.
      const mine = answer.issues.filter((issue) => issue.voiceId === voiceId)
      if (mine.length > 0) {
        return {
          kind: 'issues',
          issues: mine.map((issue) => ({
            line: issueLine(block, issue),
            code: issue.code,
            params: {
              ...(issue.attr === undefined ? {} : { attr: issue.attr }),
              ...(issue.value === undefined ? {} : { value: issue.value }),
              ...(issue.declared === undefined ? {} : { declared: issue.declared }),
              ...(issue.actual === undefined ? {} : { actual: issue.actual }),
              ...(issue.min === undefined ? {} : { min: issue.min }),
              ...(issue.max === undefined ? {} : { max: issue.max }),
            },
          })),
        }
      }
      return { kind: 'ok', ...(answer.schedule === undefined ? {} : { schedule: answer.schedule }) }
    } catch (error) {
      // Malformed XML — the one thing the strict pass cannot phrase as an issue. Gnaural names a line
      // of the WHOLE document; the gutter needs one inside the user's text, so the block offset and the
      // injected service lines come back off. An error outside the block yields no marker rather than a
      // marker on an innocent line.
      const text = error instanceof Error ? error.message : String(error)
      const reported = /line\s+(\d+)/iu.exec(text)
      const line = reported === null
        ? null
        : documentLineToBlockLine(
            Number(reported[1]),
            blockStartLine,
            merged.injectedLines,
            block.split('\n').length,
          )
      return {
        kind: 'rejected',
        message: text,
        ...(line === null ? {} : { issues: [{ line, code: 'gnaural', params: { text } }] }),
      }
    }
  }

  /** TE5.5: the live pass — what the gutter shows while the user types. Never touches staging. */
  async function lintVoiceXml(voiceId: number, block: string): Promise<readonly VoiceXmlIssue[]> {
    if (block.trim() === '') return []
    const answer = await askGnaural(voiceId, block, false)
    if (answer.kind === 'issues') return answer.issues
    if (answer.kind === 'rejected') return answer.issues ?? []
    return []
  }

  async function replaceVoiceXml(
    voiceId: number,
    block: string,
  ): Promise<VoiceXmlReplaceResult> {
    // The block must still be THIS voice (owner: «только пришедший XML, относящийся к текущему
    // голосу»). Pasting another voice's block would edit a track the user is not looking at, and the
    // draft delta would name the wrong voice. An ABSENT id is fine — the view hides it, so the user
    // normally never types one, and the merge puts the original back.
    const pastedId = voiceBlockId(block)
    if (pastedId !== null && pastedId !== voiceId) return { ok: false, message: 'wrong-voice' }

    const answer = await askGnaural(voiceId, block, true)
    if (answer.kind === 'issues') return { ok: false, message: 'invalid', issues: answer.issues }
    if (answer.kind === 'rejected') {
      return {
        ok: false,
        message: answer.message,
        ...(answer.issues === undefined ? {} : { issues: answer.issues }),
      }
    }
    const schedule = answer.schedule
    if (schedule === undefined) return { ok: false, message: 'voice-missing-after-parse' }

    const parsed = schedule.voices.find((v) => v.id === voiceId)
    if (parsed === undefined) return { ok: false, message: 'voice-missing-after-parse' }
    const points = segmentsToPoints(parsed.entries)
    if (points.length < 2) return { ok: false, message: 'too-few-points' }
    // The editor's own invariant, not Gnaural's: every operation assumes the point list is sorted
    // (movePoint clamps between neighbours, the table addresses points by index). Gnaural is lenient
    // with what it accepts — a negative <entry duration> comes back as an absurd START time (a
    // ~97000 s point was measured) rather than a backwards one, so this guard has not been seen to
    // fire; it is here because the hatch takes arbitrary text and an unsorted list would corrupt the
    // copy silently. Absurd-but-sorted values are NOT rejected: Gnaural accepts them, the editor shows
    // what it parsed, and Ctrl+Z takes it back.
    for (let i = 1; i < points.length; i += 1) {
      if (points[i]!.timeSec < points[i - 1]!.timeSec) return { ok: false, message: 'time-not-sorted' }
    }
    if (points[0]!.timeSec < 0) return { ok: false, message: 'time-not-sorted' }

    // Through the one mutation funnel: the draft journal gets this voice's delta and nothing else, and
    // a paste that changes nothing is dropped like any other no-op edit.
    const changed = editStaging('voice-xml', [voiceId], (m) => {
      m.setVoiceDescription(voiceId, parsed.description)
      m.setVoiceMono(voiceId, parsed.mono)
      m.replaceVoicePoints(voiceId, points)
    })
    void changed
    return { ok: true }
  }

  // --- Registrations (see the ORDER MATTERS note at the top) ------------------------------------

  // JF3.1 (JF-D1): the capture adapter is NOT registered any more — the editor stopped owning its
  // track. gtracks' captureRef stays null, so the overlay, editTarget routing and selection mixing
  // guard are all inert until JF4.1 deletes them.

  // use-gtrack-lanes swaps the model INSTANCE when the schedule ref changes (another file, a reload
  // from disk) — plain edits mutate in place, so this fires on "the document underneath changed",
  // not on every keystroke. Rebuild, or the editor would keep showing another file's voices.
  // TE4.5b: the in-memory parked drafts go with it. They are keyed by voice id, and voice ids are only
  // meaningful inside one document — offering another file's draft for "voice 3" would be nonsense. The
  // logs are per project, so nothing is lost: reopening the editor there reads them back.
  watch(() => gtracks.model.value, () => {
    parkedDrafts.value = []
    knownDraftVoices.value = new Set()
    build()
    if (editorOpen.value) void resolveDrafts(laneVoiceIds.value)
    void scanDraftLogs()
  })

  // TE4.5b: mark the tracks whose logs still hold an unapplied draft (see scanDraftLogs). Voices arrive
  // after the path does, hence both dependencies; the scan itself runs once per file.
  // The count comes from liveSchedule, not from gtracks.voices: the scan is about the DOCUMENT, and
  // reading the capture overlay here would make this watch re-enter the staging it is part of.
  watch(
    () => [audio.displayFilePath, gtracks.liveSchedule.value?.voices.length ?? 0] as const,
    () => { void scanDraftLogs() },
    { immediate: true },
  )

  // The live model's CONTENT changed (a graph edit, «Применить», a main-window undo/redo — every path
  // ends in syncSchedule, which replaces the live schedule). While the editor has nothing staged of its
  // own it must follow: after applying a delete and pressing Ctrl+Z the table has to show the points
  // back, not the applied state (owner, live check of phase C). With staged edits present we leave the
  // copy alone — that divergence is the draft handover (TE-D10a, parked by TE4.5b).
  //
  // The source is liveSchedule and NOT gtracks.voices, and that is not a preference — it is what stops
  // an infinite loop (owner, 2026-07-31: «иконка редактора не приводит к тому, что в панели
  // отображается редактор»). Since TE4.5 the `voices` computed carries the capture overlay, so it reads
  // the staging revision; this watch bumps that revision through build(); the bump invalidates `voices`;
  // the watch runs again. Vue gives up with «Maximum recursive updates exceeded» and abandons the rest
  // of that tick's jobs — which is why a panel retargeted while open simply never re-rendered.
  watch(() => gtracks.liveSchedule.value, () => {
    if (!stagingDirty) build()
  })

  const api: TrackEditorStaging = {
    laneId: stagingLaneId,
    voices,
    pendingCount,
    hasPending,
    retarget,
    reset,
    setVoiceDescription,
    setVoiceMono,
    voiceGroups,
    applyTableAction,
    restoreVoiceState,
    capturedVoiceIds: capturedIds,
    setEditorOpen,
    // TE4.8-fix2: the BANNER's model — only drafts the user still has to decide about, never every
    // parked one. A parked draft with no conflict comes back by itself and must stay silent.
    conflictVoiceIds: computed(() => parkedDrafts.value.filter((d) => d.needsDecision).map((d) => d.voiceId)),
    orphanVoiceIds: computed(() => orphanVoices.value),
    returnToParkedDraft,
    dismissParkedDraft,
    readVoiceXml,
    replaceVoiceXml,
    lintVoiceXml,
    // JF3.1 (JF-D7): the editor's undo state IS the global journal's.
    canUndo: computed<boolean>(() => gtracks.canUndo.value),
    canRedo: computed<boolean>(() => gtracks.canRedo.value),
    undo: () => moveStagedHistory('undo'),
    redo: () => moveStagedHistory('redo'),
    pendingVoiceIds: computed<ReadonlySet<number>>(() => {
      const ids = new Set<number>(stagedVoiceIds.value)
      for (const draft of parkedDrafts.value) ids.add(draft.voiceId)
      for (const id of knownDraftVoices.value) ids.add(id)
      return ids
    }),
    apply,
  }
  return api
}
