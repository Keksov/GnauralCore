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
}

/** TE5.4: a refusal carries the lines to mark, so the gutter can point at them. */
export type VoiceXmlReplaceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly issues?: readonly VoiceXmlIssue[] }

export interface TrackEditor {
  readonly laneId: Ref<number | null>
  readonly voices: ComputedRef<readonly TrackEditorVoiceRow[]>
  /** Point the editor at a lane. No-op if it is already there. */
  readonly retarget: (laneId: number | null) => void
  readonly setVoiceDescription: (voiceId: number, description: string) => void
  readonly setVoiceMono: (voiceId: number, mono: boolean) => void
  /** TE3.3: the voice's points as the shared point table wants them (beat is the FULL beat, GT-D6). */
  readonly voiceGroups: (voiceId: number) => readonly PointTableGroup[]
  /** TE3.3: the commit adapter — the same PointTableAction the graph's group mode sends. */
  readonly applyTableAction: (action: PointTableAction) => void
  /** JF3.1 (JF-D7): one document, one journal — the editor's undo IS the global one. */
  readonly canUndo: ComputedRef<boolean>
  readonly canRedo: ComputedRef<boolean>
  readonly undo: () => boolean
  readonly redo: () => boolean
  /**
   * TE5.1 (TE-D12): the per-voice XML escape hatch. `readVoiceXml` returns the `<voice>` block AS THE
   * EDITOR WOULD WRITE IT (the document patched from the live model), so what is shown is what the
   * file holds. `replaceVoiceXml` validates the user's block by splicing it back and letting
   * Gnaural.exe judge; only then does it reach the model, as this voice's delta and nothing else.
   */
  readonly readVoiceXml: (voiceId: number) => Promise<string>
  readonly replaceVoiceXml: (voiceId: number, block: string) => Promise<VoiceXmlReplaceResult>
  /**
   * TE5.5: the live pass behind the gutter markers — `gnaural --validate-strict` on the candidate,
   * findings for this voice only, already placed on the lines of the text the user is editing.
   */
  readonly lintVoiceXml: (voiceId: number, block: string) => Promise<readonly VoiceXmlIssue[]>
}

const editorLaneId = ref<number | null>(null)
let singleton: TrackEditor | null = null

export function useTrackEditor(): TrackEditor {
  if (singleton !== null) return singleton
  // A DETACHED scope, like useSharedGtrackLanes and useTrackHistorySource: what it holds must outlive
  // whichever component asked for the editor first — the panel is mounted and unmounted freely.
  const scope = effectScope(true)
  singleton = scope.run(() => buildTrackEditor()) ?? null
  if (singleton === null) throw new Error('useTrackEditor: initialisation failed')
  return singleton
}

function buildTrackEditor(): TrackEditor {
  const gtracks = useSharedGtrackLanes()
  const audio = useAudioStore()

  // ORDER MATTERS HERE (owner, 2026-07-30: the audio tab went blank with «Cannot access 'capturedIds'
  // before initialization» — a ref the capture adapter needed, declared below the watch that read it).
  // Everything reactive this builder DECLARES comes first, and everything it REGISTERS — the watches —
  // comes last, at the bottom of the function. Capture itself is gone (JF3.1/JF4.1), but the discipline
  // stays: a watch registered above a declaration reads it in the temporal dead zone, and only the
  // running app sees it — no test, no typecheck and no build will.

  /** The voice ids of the edited lane, in the lane's own order. */
  const laneVoiceIds = computed<readonly number[]>(() => {
    const id = editorLaneId.value
    if (id === null) return []
    return gtracks.lanes.value.find((l) => l.id === id)?.voiceIds ?? []
  })

  // TE4.6: through the reactive liveSchedule, not model.schedule. The model mutates in place, so a
  // computed reading it never re-ran when the document changed — the staged-vs-live diff (and therefore
  // «Применить (N)», the warning icon and what park() considers changed) kept answering against the
  // document as it was when the copy was built. The capture overlay in `gtracks.voices` is the wrong
  // source for the opposite reason: it hands back the staged voice itself.
  function liveVoice(voiceId: number): GTrackVoice | null {
    return gtracks.liveSchedule.value?.voices.find((v) => v.id === voiceId) ?? null
  }

  // JF4.2: retarget used to REBUILD a staging copy of the whole schedule and park whatever was
  // unapplied in the old one. The editor reads the live model now, so pointing it at another lane is
  // just that — a lane id.
  function retarget(laneId: number | null): void {
    editorLaneId.value = laneId
  }

  const voices = computed<readonly TrackEditorVoiceRow[]>(() => {
    const rows: TrackEditorVoiceRow[] = []
    for (const voiceId of laneVoiceIds.value) {
      const voice = liveVoice(voiceId)
      if (voice === null) continue
      rows.push({
        id: voice.id,
        description: voice.description,
        mono: voice.mono,
        preparse: voice.preparse,
        pointCount: voice.points.length,
      })
    }
    return rows
  })

  // TE3.3: rows for the SHARED point table. The beat convention lives here (TE-D6): the table shows
  // and edits the FULL beat, the model stores the half — the adapter owns both directions, or staging
  // would double the beat on every round-trip.
  function voiceGroups(voiceId: number): readonly PointTableGroup[] {
    const voice = liveVoice(voiceId)
    if (voice === null) return []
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
    }
  }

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

  // --- TE5.1 (TE-D12): the per-voice XML escape hatch --------------------------------------------

  /**
   * The document as the editor currently sees it: the file's own bytes with the STAGED points patched
   * in — the very transformation «Применить» + Save would perform (saveEdits uses the same two calls).
   * Everything the hatch does starts here, so the XML shown and the XML validated describe one state.
   */
  async function documentXml(): Promise<string> {
    const filePath = audio.displayFilePath
    const live = gtracks.model.value
    if (filePath === null || filePath === '' || live === null) {
      throw new Error('track-editor: no document to read XML from')
    }
    const doc = await audioApi.fetchEditorDocument(filePath)
    // Patched from the live model rather than read raw: the debounced write-through may still be a
    // few hundred milliseconds behind, and the hatch must show the state the user is looking at.
    return patchGnauralXml(doc.content, live.schedule, { preserveVoiceIds: findPreparseVoiceIds(doc.content) })
  }

  async function readVoiceXml(voiceId: number): Promise<string> {
    const block = extractVoiceBlock(await documentXml(), voiceId)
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

    const docXml = await documentXml()
    const original = extractVoiceBlock(docXml, voiceId)
    if (original === null) return { kind: 'rejected', message: 'voice-missing' }
    const merged = mergeServiceTags(block, original)

    const candidate = replaceVoiceBlock(docXml, voiceId, merged.block)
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

  // JF4.2: three watches lived here — rebuild the staging copy when the document changes, scan the
  // draft logs of a newly opened file, and resync the copy while nothing was staged. All three served
  // the copy; the editor reads the live model directly, so it follows by itself.

  const api: TrackEditor = {
    laneId: editorLaneId,
    voices,
    retarget,
    setVoiceDescription,
    setVoiceMono,
    voiceGroups,
    applyTableAction,
    readVoiceXml,
    replaceVoiceXml,
    lintVoiceXml,
    // JF3.1 (JF-D7): the editor's undo state IS the global journal's.
    canUndo: computed<boolean>(() => gtracks.canUndo.value),
    canRedo: computed<boolean>(() => gtracks.canRedo.value),
    undo: () => moveStagedHistory('undo'),
    redo: () => moveStagedHistory('redo'),
  }
  return api
}
