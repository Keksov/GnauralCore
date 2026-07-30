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
import { computed, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import {
  GTrackModel,
  createGTrackHistory,
  editableToSchedule,
  pointFieldsEqual,
  type GTrackPoint,
  type GTrackVoice,
} from './gtrack-model'
import type { PointTableAction, PointTableGroup } from './point-inspector-model'
import {
  appendVoiceDraft,
  readVoiceDraftTip,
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
   * TE4.2: a restored draft whose anchor no longer matches the live document. Staging is left ON the
   * live state (TE-D10: the visual editor wins); the draft stays in its log. The banner that offers
   * «Вернуться к правкам» is TE4.5.
   */
  readonly conflictVoiceIds: ComputedRef<readonly number[]>
  /** TE4.2: voices whose draft log survived but which are gone from the file — orphaned drafts. */
  readonly orphanVoiceIds: ComputedRef<readonly number[]>
  /**
   * TE4.4: put one voice of the staging back to a recorded state — what «Применить» on a row of the
   * track-history panel does. Returns false when there is no staging or the voice is not in it.
   */
  readonly restoreVoiceState: (voiceId: number, state: TrackDraftVoiceState) => boolean
  /** TE4.5: voices captured by the open editor — empty when it is closed. */
  readonly capturedVoiceIds: ComputedRef<ReadonlySet<number>>
  /** TE4.5: the editor panel reports its open state; capture follows it. */
  readonly setEditorOpen: (open: boolean) => void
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

// TE4.2: voices whose restored draft disagrees with the live document, and drafts whose voice is gone.
const conflictVoices = ref<readonly number[]>([])
const orphanVoices = ref<readonly number[]>([])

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
    default: return kind
  }
}

let singleton: TrackEditorStaging | null = null

export function useTrackEditorStaging(): TrackEditorStaging {
  if (singleton !== null) return singleton

  const gtracks = useSharedGtrackLanes()
  const audio = useAudioStore()

  function liveVoice(voiceId: number): GTrackVoice | null {
    const schedule = gtracks.model.value?.schedule
    return schedule?.voices.find((v) => v.id === voiceId) ?? null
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

  /**
   * TE4.2: write one draft commit per staged operation. Fire-and-forget: the in-memory staging is the
   * source of truth for this session, and a failed draft write must not swallow the user's edit.
   */
  function recordDraft(voiceIds: readonly number[], kind: string, label: string): void {
    // The same path the shared gtracks singleton is built from (useSharedGtrackLanes passes
    // audio.displayFilePath) — the draft log lives under that file's project.
    const filePath = audio.displayFilePath
    if (filePath === null || filePath === '') return
    const atMs = Date.now()
    for (const voiceId of voiceIds) {
      const staged = stagedVoiceState(voiceId)
      const live = liveVoiceState(voiceId)
      if (staged === null) continue
      void appendVoiceDraft(filePath, voiceId, {
        kind,
        label,
        atMs,
        anchor: {
          mainCid: gtracks.undoLogCidAt(gtracks.undoCursor.value) ?? null,
          voiceHash: live === null ? 0 : voiceFingerprint(live),
        },
        voice: { description: staged.description, mono: staged.mono, points: staged.points.map((p) => ({ ...p })) },
      })
    }
  }

  /**
   * TE4.2: restore the track's staged state from the voices' draft tips. A tip is adopted only when its
   * anchor still matches the live voice — otherwise the document moved under the draft and the visual
   * editor wins (TE-D10): staging stays on live, the voice is reported as conflicting, and the draft
   * itself is kept in its log for TE4.5's «Вернуться к правкам».
   */
  async function restoreDrafts(voiceIds: readonly number[]): Promise<void> {
    // The same path the shared gtracks singleton is built from (useSharedGtrackLanes passes
    // audio.displayFilePath) — the draft log lives under that file's project.
    const filePath = audio.displayFilePath
    if (filePath === null || filePath === '') return
    const conflicts: number[] = []
    let restored = false
    for (const voiceId of voiceIds) {
      const entry = await readVoiceDraftTip(filePath, voiceId)
      if (entry === null || entry.payload.applied === true) continue
      const live = liveVoiceState(voiceId)
      if (live === null) continue
      if (entry.payload.anchor.voiceHash !== voiceFingerprint(live)) {
        conflicts.push(voiceId)
        continue
      }
      const draft = entry.payload.voice
      // Nothing to restore when the draft equals live (e.g. the tip is the state right after an apply).
      if (voiceFingerprint(draft) === voiceFingerprint(live)) continue
      const staged = stagingModel.value
      if (staged === null) continue
      staged.edit(() => {
        staged.setVoiceDescription(voiceId, draft.description)
        staged.setVoiceMono(voiceId, draft.mono)
        if (draft.points.length >= 2) staged.replaceVoicePoints(voiceId, draft.points)
      }, 'track-editor-restore')
      restored = true
    }
    conflictVoices.value = conflicts
    if (restored) {
      stagingDirty = true
      stagingVersion.value += 1
    }

    // TE4.2 (risk «осиротевшие черновики»): a draft whose voice is no longer in the file. We do not
    // delete it — a voice can come back (an undo of its removal), and silently destroying user work is
    // worse than a stale folder. It is reported so the history panel can mark it (TE4.4) and the owner
    // can decide the retention rule later.
    const known = new Set(gtracks.voices.value.map((v) => v.id))
    orphanVoices.value = voiceIds.filter((id) => !known.has(id))
  }

  // TE4.4: the row-level «Применить» of the track-history panel. It writes into STAGING (never the
  // live model) — the editor's own «Применить (N)» is still the only path to the project journal.
  function restoreVoiceState(voiceId: number, state: TrackDraftVoiceState): boolean {
    const staged = stagingModel.value
    if (staged === null) return false
    if (staged.schedule.voices.find((v) => v.id === voiceId) === undefined) return false
    try {
      staged.edit(() => {
        staged.setVoiceDescription(voiceId, state.description)
        staged.setVoiceMono(voiceId, state.mono)
        if (state.points.length >= 2) staged.replaceVoicePoints(voiceId, state.points.map((p) => ({ ...p })))
      }, 'track-editor-restore')
    } catch {
      return false
    }
    stagingDirty = true
    stagingVersion.value += 1
    return true
  }

  function retarget(laneId: number | null): void {
    if (laneId === stagingLaneId.value && stagingModel.value !== null) return
    // TE-D10 (phase D): retargeting with a dirty staging must park the changes as a draft first.
    // There is no local journal yet, so for now the rebuild simply drops them — the «Применить»
    // button is the only way to keep changes until phase D lands.
    stagingLaneId.value = laneId
    build()
    // TE4.2: pick the track's drafts back up (persistence across restarts, owner req. 6).
    void restoreDrafts(laneVoiceIds.value)
  }

  function reset(): void {
    build()
  }

  // TE4.5 (TE-D10a): register this staging copy as the CAPTURE target of its track. From here on the
  // graph renders and edits these voices through the staging model, and nothing they receive reaches
  // the project journal until «Применить». Registration is push, not pull: the lane model must not know
  // about the editor panel.
  gtracks.setCaptureAdapter({
    capturedVoiceIds: () => capturedIds.value,
    stagedVoice: (voiceId) => stagingModel.value?.schedule.voices.find((v) => v.id === voiceId),
    stagingModel: () => stagingModel.value,
    revision: () => stagingVersion.value,
    // A graph edit landed in staging: mark it dirty, refresh the derived views and log the draft, the
    // same way an edit made inside the editor does.
    touched: () => {
      stagingDirty = true
      stagingVersion.value += 1
      recordDraft([...capturedIds.value], 'graph-edit', draftLabelFor('graph-edit'))
    },
  })

  // use-gtrack-lanes swaps the model INSTANCE when the schedule ref changes (another file, a reload
  // from disk) — plain edits mutate in place, so this fires on "the document underneath changed",
  // not on every keystroke. Rebuild, or the editor would keep showing another file's voices.
  // Phase D refines this into the draft handover (TE-D10); today the staged changes are dropped.
  watch(() => gtracks.model.value, () => { build() })

  // The live model's CONTENT changed (a graph edit, «Применить», a main-window undo/redo — every path
  // ends in syncSchedule, which replaces gtracks.voices). While the editor has nothing staged of its
  // own it must follow: after applying a delete and pressing Ctrl+Z the table has to show the points
  // back, not the applied state (owner, live check of phase C). With staged edits present we leave the
  // copy alone — that divergence is exactly the draft handover of TE-D10 (phase D).
  watch(() => gtracks.voices.value, () => {
    if (!stagingDirty) build()
  })

  /**
   * TE4.5: the voices this editor OWNS right now — empty while the panel is closed, so capture ends the
   * moment the editor is closed and the graph goes back to the live model (TE-D10a's second branch).
   */
  const capturedIds = computed<ReadonlySet<number>>(() =>
    editorOpen.value ? new Set(laneVoiceIds.value) : new Set<number>(),
  )

  /** The voice ids of the edited lane, in the lane's own order. */
  const laneVoiceIds = computed<readonly number[]>(() => {
    const id = stagingLaneId.value
    if (id === null) return []
    return gtracks.lanes.value.find((l) => l.id === id)?.voiceIds ?? []
  })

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

  /**
   * The ONE funnel for staging mutations — and therefore the one place a draft entry is written.
   *
   * It records nothing when the transaction changed nothing (owner, 2026-07-30: focusing a point field
   * and tabbing away used to add a «правка» row to the track journal). The model already drops
   * signature-equal transactions, which is why the MAIN journal never showed such a row; the draft write
   * sat outside that check and had to repeat it. Putting the write here instead of at each call site
   * means no future operation can forget either the guard or the journal entry.
   */
  function editStaging(
    kind: string,
    voiceIds: readonly number[],
    mutate: (model: GTrackModel) => void,
  ): boolean {
    const staged = stagingModel.value
    if (staged === null) return false
    // "Did anything change?" = "did commitEdit push a step?", and it pushes one only for a transaction
    // whose signature actually moved. Reading the last step's id is O(1); comparing full signatures
    // would serialize the whole schedule twice on every blur. Ids are unique per step, so a new one
    // means a real commit even if a truncated redo tail kept the array length the same.
    const lastStepId = (): string | null => staged.historySteps[staged.historySteps.length - 1]?.id ?? null
    const before = lastStepId()
    // One transaction per gesture: the staging model keeps its own undo log, which TE4.6 turns into the
    // editor's local Ctrl+Z (TE-D13).
    staged.edit(() => mutate(staged), 'track-editor')
    if (lastStepId() === before) return false

    stagingDirty = true
    stagingVersion.value += 1
    if (voiceIds.length > 0) recordDraft(voiceIds, kind, draftLabelFor(kind))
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

    // Staging is now equal to live — rebuild so the diff (and the counter) is empty again.
    build()
    return true
  }

  singleton = {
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
    setEditorOpen: (open: boolean) => { editorOpen.value = open },
    conflictVoiceIds: computed(() => conflictVoices.value),
    orphanVoiceIds: computed(() => orphanVoices.value),
    apply,
  }
  return singleton
}
