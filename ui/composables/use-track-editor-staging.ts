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
import { beatFromHalf, tableValuesToPointPatch } from './point-inspector-model'
import {
  appendPoint as appendPointOp,
  deletePoints,
  insertAfter as insertAfterOp,
  pasteAt,
} from './point-table-ops'
import { useSharedGtrackLanes } from './use-gtrack-lanes'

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
  /** TE2.3: replay the staged diff into the live model as ONE transaction. False = nothing done. */
  readonly apply: () => boolean
}

const stagingModel = shallowRef<GTrackModel | null>(null)
const stagingLaneId = ref<number | null>(null)
// GTrackModel is a plain class: mutations swap its internal schedule reference, which Vue cannot
// see. Every staged edit bumps this counter, and the computeds below read it. Same trick as
// use-gtrack-lanes' refreshEditState.
const stagingVersion = ref(0)
// Has the user staged anything since the last rebuild? Drives the resync below: while the answer is
// no, the staging copy simply mirrors the live model.
let stagingDirty = false

let singleton: TrackEditorStaging | null = null

export function useTrackEditorStaging(): TrackEditorStaging {
  if (singleton !== null) return singleton

  const gtracks = useSharedGtrackLanes()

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

  function retarget(laneId: number | null): void {
    if (laneId === stagingLaneId.value && stagingModel.value !== null) return
    // TE-D10 (phase D): retargeting with a dirty staging must park the changes as a draft first.
    // There is no local journal yet, so for now the rebuild simply drops them — the «Применить»
    // button is the only way to keep changes until phase D lands.
    stagingLaneId.value = laneId
    build()
  }

  function reset(): void {
    build()
  }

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
    switch (action.kind) {
      case 'apply-row':
        editStaging((m) => m.setPointFields(action.voiceId, action.pointIndex, tableValuesToPointPatch(action.values)))
        break
      case 'apply-row-time':
        editStaging((m) => m.movePoint(action.voiceId, action.pointIndex, Math.max(0, action.timeSec)))
        break
      case 'apply-all-rows':
        editStaging((m) => {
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
        editStaging((m) => {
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
        editStaging((m) => {
          const voice = m.schedule.voices.find((v) => v.id === action.voiceId)
          const next = voice === undefined ? null : insertAfterOp(voice.points, action.pointIndex)
          if (next !== null) m.replaceVoicePoints(action.voiceId, next)
        })
        break
      case 'append-point':
        editStaging((m) => {
          const voice = m.schedule.voices.find((v) => v.id === action.voiceId)
          const next = voice === undefined ? null : appendPointOp(voice.points, 1)
          if (next !== null) m.replaceVoicePoints(action.voiceId, next)
        })
        break
      case 'paste-rows':
        editStaging((m) => {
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

  function editStaging(mutate: (model: GTrackModel) => void): void {
    const staged = stagingModel.value
    if (staged === null) return
    // One transaction per gesture: the staging model keeps its own undo log, which phase D turns
    // into the editor's local Ctrl+Z (TE-D13).
    staged.edit(() => mutate(staged), 'track-editor')
    stagingDirty = true
    stagingVersion.value += 1
  }

  function setVoiceDescription(voiceId: number, description: string): void {
    editStaging((m) => m.setVoiceDescription(voiceId, description))
  }

  function setVoiceMono(voiceId: number, mono: boolean): void {
    editStaging((m) => m.setVoiceMono(voiceId, mono))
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

    // Staging is now equal to live — rebuild so the diff (and the counter) is empty again.
    // The local journal survives «Применить» with an «Применено» marker (TE-D4) — phase D.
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
    apply,
  }
  return singleton
}
