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
  withVoiceDescription,
} from './gtrack-xml'
import {
  documentLineToBlockLine,
  issueLine,
  mergeServiceTags,
  stripServiceTags,
  type VoiceXmlIssue,
} from './voice-xml-edit'
import { audioRefMatchesResolved, proposeAudioFileRef } from './audio-file-ref'
import { audioApi } from '../audio-api'
import type { GnauralScheduleData } from '../protocol'
import type { PointTableAction, PointTableGroup } from './point-inspector-model'
import { beatFromHalf, pointMirrorsFirst, tableValuesToPointPatch } from './point-inspector-model'
import {
  deletePoints,
  insertAfter as insertAfterOp,
  pasteAt,
} from './point-table-ops'
import { useSharedGtrackLanes, type GtrackLanes } from './use-gtrack-lanes'
import { pointTimeWithinEngineLimit } from './voice-duration-limit'
import { voiceOwnValues, type VoiceOwnKey, type VoiceOwnValues } from './noise-voice'
import { pointValues } from './voice-point-params'
import { PCM_TYPE_INDEX, monoRefusalKey, voiceTypeTakesMono } from './voice-types'
import { useAudioStore } from '../stores/audio'

/** One voice of the edited track, as the editor's bars render it. */
export interface TrackEditorVoiceRow {
  readonly id: number
  readonly description: string
  readonly mono: boolean
  /** sam-voice SAM-D9: why mono is not turned ON here, `null` — it may be; turning it off is always allowed. */
  readonly monoRefusal: string | null
  /** noise-voice NV4.1: the properties of the voice's type. */
  readonly own: Readonly<VoiceOwnValues>
  readonly preparse: boolean
  readonly pointCount: number
  /**
   * PVF4.2 (F-0036, QA-I43): this voice's `description` is a REFERENCE TO A FILE, not a caption —
   * `vtPCM` (typeIndex 2), the one type whose `<description>` the parser turns into the wav path.
   * The bar shows it as a link with a file chooser beside it, and a value that does not resolve is
   * refused visibly instead of silently destroying the sound.
   */
  readonly audioFileRef: boolean
}

/** PVF4.2: `vtPCM` in GnauralSchedule.pas — the voice type whose `<description>` is a file path. */
const PCM_VOICE_TYPE_INDEX = 2

/** TE5.4: a refusal carries the lines to mark, so the gutter can point at them. */
export type VoiceXmlReplaceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly issues?: readonly VoiceXmlIssue[] }

/**
 * PVF4.1 (F-0036, QA-I43): the answer to «is this a usable audio-file reference for THIS document?».
 *
 * `resolved` is the absolute path the PARSER made of it — the same string that becomes the voice's
 * sound. `unresolved` is every way it can fail at once, and deliberately so: the file may be
 * missing, or the relative path may climb out of the document's directory (the parser blanks both
 * the same way). `error` means we never got an answer — the document could not be read or Gnaural
 * could not be reached; the caller must NOT treat that as a refusal.
 */
export type AudioFileRefCheck =
  | { readonly kind: 'resolved'; readonly audioFilePath: string }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'error'; readonly message: string }

export interface TrackEditor {
  readonly laneId: Ref<number | null>
  readonly voices: ComputedRef<readonly TrackEditorVoiceRow[]>
  /** Point the editor at a lane. No-op if it is already there. */
  readonly retarget: (laneId: number | null) => void
  readonly setVoiceDescription: (voiceId: number, description: string) => void
  readonly setVoiceMono: (voiceId: number, mono: boolean) => void
  readonly setVoiceOwnValue: (voiceId: number, key: VoiceOwnKey, value: string) => void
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
  /**
   * PVF4.1 (F-0036, QA-I43): THE one place that answers whether `reference` is a usable audio-file
   * reference for this voice. Asked of the parser (PVF-D3) — never re-implemented on this side.
   */
  readonly checkAudioFileRef: (voiceId: number, reference: string) => Promise<AudioFileRefCheck>
  /**
   * PVF4.2: ворота пользовательской правки ссылки на аудиофайл — проверить у парсера и, только если
   * путь разрешился, зафиксировать ссылку ВМЕСТЕ с разрешённым путём. Отказ возвращается вызывающему:
   * показать его человеку (QA-I37) обязана поверхность.
   */
  readonly applyAudioFileRef: (voiceId: number, reference: string) => Promise<AudioFileRefCheck>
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

/** The editor itself. The lanes are a parameter with the usual default, as in buildTrackHistorySource: the shared ones
 *  are one object for the whole `bun test` run and follow the store of the first file that asked. */
export function buildTrackEditor(gtracks: GtrackLanes = useSharedGtrackLanes()): TrackEditor {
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
        monoRefusal: monoRefusalKey(voice.typeIndex),
        own: voiceOwnValues(voice),
        preparse: voice.preparse,
        pointCount: voice.points.length,
        audioFileRef: voice.typeIndex === PCM_VOICE_TYPE_INDEX,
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
      // pcm-viz PCV-D20: у строк PCM-голоса частоты не правятся.
      ...(voice.typeIndex === PCM_TYPE_INDEX ? { pcm: true } : {}),
      ...(pointMirrorsFirst(gtracks.cyclic.value, voice.points.length, voice.points.length - 1) ? { tailMirrorsFirst: true as const } : {}),
      rows: voice.points.map((p, index) => ({
        voiceId: voice.id,
        pointIndex: index,
        timeSec: p.timeSec,
        baseFreq: p.baseFreq,
        beatFreq: beatFromHalf(p.beatFreqHalf),
        volL: p.volL,
        volR: p.volR,
        ...pointValues(p),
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
      // PCV-D18: a cell's typed value (`live`) and its commit go through the same live field edit
      // as the group table's (applyFieldEdit, the same keys) — the graph follows the typing.
      case 'apply-row':
        editField(action.kind, `row:${action.voiceId}:${action.pointIndex}`, action.live === true, (m) =>
          m.setPointFields(action.voiceId, action.pointIndex, tableValuesToPointPatch(action.values)))
        break
      case 'apply-row-time': {
        const key = `row-time:${action.voiceId}:${action.pointIndex}`
        // point-time-bound PTB-D3 (F-0121): the same cell as the group table's, so the same refusal as
        // setPointTime — the typed value is judged before the clamp, and a refused one undoes the open
        // live edit, so the cell's own end (live-end) settles nothing. T-05 2026-11-22 found this path
        // open: «1492» typed on to «149226» went live, and live-end committed it as a step.
        if (!pointTimeWithinEngineLimit(action.timeSec)) {
          gtracks.refuseFieldEdit(key, JOURNAL_KIND[action.kind]!)
          break
        }
        editField(action.kind, key, action.live === true, (m) =>
          m.movePoint(action.voiceId, action.pointIndex, Math.max(0, action.timeSec)))
        break
      }
      case 'live-end':
        gtracks.settleLiveEdit()
        break
      case 'apply-all-rows': {
        const key = `rows:${action.rows.map((r) => `${r.voiceId}:${r.pointIndex}`).join(',')}`
        // PTB-D3: one row past the engine's limit refuses the whole batch, as setMultiplePointValues does.
        if (action.rows.some((r) => r.timeSec !== undefined && Number.isFinite(r.timeSec) && !pointTimeWithinEngineLimit(r.timeSec))) {
          gtracks.refuseFieldEdit(key, JOURNAL_KIND[action.kind]!)
          break
        }
        editField(action.kind, key, action.live === true, (m) => {
          for (const row of action.rows) {
            if (row.timeSec !== undefined && Number.isFinite(row.timeSec)) {
              m.movePoint(row.voiceId, row.pointIndex, Math.max(0, row.timeSec))
            }
            m.setPointFields(row.voiceId, row.pointIndex, tableValuesToPointPatch(row.values))
          }
        })
        break
      }
      // TE3.4: the Excel operations run through the SAME pure transforms as the live surface; only the
      // model they are applied to differs. NP-D7: neither side floors at two points any more — the
      // table may empty a voice, and replaceVoicePoints takes whatever is left. A transform still
      // returns null when it has nothing to do at all (an empty selection, a missing anchor), and
      // that stays a silent no-op rather than a throw. The Append case left this list on NP6.1: it
      // is now ONE op shared with the live surface (see its branch below).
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
      // NP6.1 (NP-D15): «Добавить после» — жест с ОДНИМ правилом шага на все входы, и табличная
      // половина редактора дорожки ничем не выделена: она зовёт тот же `gtracks.addPointAfter`, что
      // и панель точки, и пункт меню. Прежняя ветка повторяла здесь и `+1 с`, и обход голоса —
      // вторая запись одного правила, расходящаяся молча. `editStaging` ей больше не нужен: он и
      // сам сводится к `gtracks.applyEditTransaction` с видом шага по JOURNAL_KIND, а вид у этого
      // жеста — тот же `point-insert`.
      case 'append-point':
        gtracks.addPointAfter(action.voiceId, null)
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
    // NP6.1: 'append-point' СНЯТ с карты вместе с веткой — он больше не проходит через editStaging,
    // а вид шага ставит общий оп (`addPointAfter`, тот же 'point-insert'). Запись, которую некому
    // прочесть, врала бы, что вид жеста решается здесь.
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

  /** PCV-D18: a field's edit — live while typed, one journal step on its commit (applyFieldEdit). */
  function editField(kind: string, key: string, live: boolean, mutate: (model: GTrackModel) => void): boolean {
    return gtracks.applyFieldEdit(key, JOURNAL_KIND[kind] ?? kind, null, (m) => mutate(m as unknown as GTrackModel), live)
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
    // SAM-D9: the bar's toggle is disabled then; this is the same refusal for a detached window that lags behind.
    const voice = liveVoice(voiceId)
    if (mono && voice !== null && !voiceTypeTakesMono(voice.typeIndex)) return
    editStaging('voice-mono', [voiceId], (m) => m.setVoiceMono(voiceId, mono))
  }

  /** noise-voice NV-D17: a property of the voice's type. A voice that has no such property is left alone. */
  function setVoiceOwnValue(voiceId: number, key: VoiceOwnKey, value: string): void {
    if (liveVoice(voiceId)?.[key] === undefined) return
    editStaging('voice-own', [voiceId], (m) => m.setVoiceOwnValues(voiceId, { [key]: value }))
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

  /**
   * PVF4.1 (F-0036, QA-I43): «годная ли это ссылка на аудиофайл ЭТОГО документа?» — в одном месте.
   *
   * The question is put to the PARSER (PVF-D3), because the parser is the only side that answers it
   * for real: `GnauralSchedule.pas:790-802` resolves a PCM voice's `<description>` into
   * `AudioFilePath` — an absolute path must pass `FileExists`, a relative one is expanded from the
   * document's `baseDir` and must stay under it. Re-implementing those two rules in TypeScript is
   * forbidden here: F-0036 IS the story of a second implementation that did not know the rule.
   *
   * The mechanics: take the document as the editor sees it, put `reference` into THIS voice's
   * `<description>`, and hand the candidate to the same `validateEditorDocument(withSchedule)` the
   * XML hatch already uses. The parsed voice comes back with `audioFilePath` filled in when the
   * reference resolved and EMPTY when it did not. Nothing is written to disk on the way.
   *
   * Cost: one Gnaural.exe run per call (measured in PVF4.1 — ~0.2 s on the sandbox fixture), so it
   * belongs on a COMMIT, never on a keystroke.
   */
  async function checkAudioFileRef(voiceId: number, reference: string): Promise<AudioFileRefCheck> {
    const filePath = audio.displayFilePath
    if (filePath === null || filePath === '') return { kind: 'error', message: 'no-file' }
    try {
      const docXml = await documentXml()
      const block = extractVoiceBlock(docXml, voiceId)
      if (block === null) return { kind: 'error', message: 'voice-missing' }
      const candidateBlock = withVoiceDescription(block, reference)
      // No <description> tag at all: the patcher would not write one either (it repairs, never
      // invents), so there is nothing this reference could become. Not a refusal of the VALUE.
      if (candidateBlock === null) return { kind: 'error', message: 'no-description-tag' }
      const candidate = replaceVoiceBlock(docXml, voiceId, candidateBlock)
      if (candidate === null) return { kind: 'error', message: 'voice-missing' }
      const answer = await audioApi.validateEditorDocument({
        path: filePath,
        content: candidate,
        withSchedule: true,
      })
      const parsed = answer.schedule?.voices.find((v) => v.id === voiceId)
      if (parsed === undefined) return { kind: 'error', message: 'voice-missing-after-parse' }
      return parsed.audioFilePath === ''
        ? { kind: 'unresolved' }
        : { kind: 'resolved', audioFilePath: parsed.audioFilePath }
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * PVF4.2 (F-0036, QA-I43): THE GATE. Every user edit of a voice's audio reference goes through
   * here — the field the owner types into and the canonical file chooser alike, in this window and
   * in a detached one. A reference the parser did not resolve is REFUSED (and the caller shows the
   * refusal — QA-I37); one it did resolve is committed together with the resolved path, so every
   * layer below can tell a backed reference from a typed caption (gtrack-xml's pcmRefIsBacked).
   *
   * The journal replay is deliberately NOT routed here (PVF-D4): it restores the state as it WAS,
   * including a path that no longer resolves, or undo on a file whose wav has moved would refuse.
   *
   * The stored spelling agrees with the parser's answer: `./nature.wav` resolves fine but is not
   * the tail of the expanded path, so it is stored as the parser's own spelling of the same file.
   * Otherwise the pair would disagree and the patcher would quietly refuse to write it.
   */
  async function applyAudioFileRef(voiceId: number, reference: string): Promise<AudioFileRefCheck> {
    const check = await checkAudioFileRef(voiceId, reference)
    if (check.kind !== 'resolved') return check
    const stored = audioRefMatchesResolved(reference, check.audioFilePath)
      ? reference
      : proposeAudioFileRef(audio.displayFilePath, check.audioFilePath)
    editStaging('voice-name', [voiceId], (m) => m.setVoiceAudioRef(voiceId, stored, check.audioFilePath))
    return check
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
    // PVF4.3 (F-0036, QA-I43): the hatch writes <description> too, so it is the SECOND way to
    // destroy a PCM voice's wav path — and the rule must live here as well (PVF-D8: a copy that
    // does not know the rule is exactly how this finding was born). The check costs nothing: the
    // answer in hand IS the parser's, and it already says whether the reference resolved
    // (audioFilePath is empty when it did not) — no extra Gnaural run (PVF-D5).
    // Only a CHANGED reference is judged: a file whose wav has already moved must still be
    // editable through the hatch — the paste is not what broke it.
    const currentDescription = liveVoice(voiceId)?.description ?? ''
    if (
      parsed.typeIndex === PCM_VOICE_TYPE_INDEX &&
      parsed.description !== currentDescription &&
      parsed.audioFilePath === ''
    ) {
      return { ok: false, message: 'audio-ref-unresolved' }
    }
    // NP-D7: a parsed voice of 0 or 1 points is a legitimate voice now, so the old `< 2` refusal is
    // gone. Note what guards the empty end of the range, and where: NOTHING does any more, on
    // purpose. Until NP1.5 `<entries></entries>` was rejected upstream by Gnaural's own
    // --validate-strict (code `no-entry`), so the hatch never got this far; NP-D19 (owner
    // 2026-09-16: «Пустой голос не должен ронять движок») dropped that finding — the engine keeps
    // an empty voice silent instead of failing on it, so an empty voice now arrives here and is
    // accepted. That is the engine's rule, not the editor's, and this is not the place to duplicate
    // or to contradict it.
    const points = segmentsToPoints(parsed.entries)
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
    // NP-D7: `points` may now legitimately be empty, and `points[0]!` is a non-null ASSERTION — TS
    // would have let this become a TypeError the moment the `< 2` guard above went away.
    if (points.length > 0 && points[0]!.timeSec < 0) return { ok: false, message: 'time-not-sorted' }

    // Through the one mutation funnel: the draft journal gets this voice's delta and nothing else, and
    // a paste that changes nothing is dropped like any other no-op edit.
    const changed = editStaging('voice-xml', [voiceId], (m) => {
      // PVF4.3: имя и разрешённый путь — парой, как их отдал парсер (см. setVoiceAudioRef): у
      // PCM-голоса это одно и то же сведение, и половина пары ниже по течению неотличима от
      // набранной подписи.
      m.setVoiceAudioRef(voiceId, parsed.description, parsed.audioFilePath)
      m.setVoiceMono(voiceId, parsed.mono)
      m.setVoiceOwnValues(voiceId, voiceOwnValues(parsed))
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
    setVoiceOwnValue,
    voiceGroups,
    applyTableAction,
    readVoiceXml,
    replaceVoiceXml,
    lintVoiceXml,
    checkAudioFileRef,
    applyAudioFileRef,
    // JF3.1 (JF-D7): the editor's undo state IS the global journal's.
    canUndo: computed<boolean>(() => gtracks.canUndo.value),
    canRedo: computed<boolean>(() => gtracks.canRedo.value),
    undo: () => moveStagedHistory('undo'),
    redo: () => moveStagedHistory('redo'),
  }
  return api
}
