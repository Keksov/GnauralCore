// track-editor-detach TD1.1 (TD-D1): the wire contract of «Редактор трека» — everything that crosses
// the @panel bridge between the main window (authoritative singletons) and a detached child window.
//
// Two hard rules live here (TD-D7): the snapshot and the actions are PLAIN JSON — numbers, strings,
// booleans, arrays and object literals, никаких Vue-прокси и функций. A structuredClone failure
// (postMessage) lands in the SENDER's catch, so a non-serializable field would silently kill the
// feature while every test stays green.
//
// Mirrors point-inspector-model.ts, which the detached «Параметры точки» already proved (PI-D8).
import type { VoiceOwnKey, VoiceOwnValues } from './noise-voice'
import type { PointTableAction, PointTableGroup } from './point-inspector-model'
import type { VoiceXmlIssue } from './voice-xml-edit'
import type { AudioFileRefCheck, VoiceXmlReplaceResult } from './use-track-editor'

/** One voice bar of the edited track, as the editor renders it. */
export interface TrackEditorVoiceSnapshot {
  readonly id: number
  readonly description: string
  readonly mono: boolean
  /** sam-voice SAM-D9: why mono is not turned ON here (the i18n key of the hint), `null` — it may be; turning it off is
   *  always allowed. */
  readonly monoRefusal: string | null
  /** noise-voice NV4.1: the properties of the voice's type (colour, what moves, the ears); `{}` for the other types. */
  readonly own: Readonly<VoiceOwnValues>
  /** A generator-produced voice: name/mono are read-only and the bar says so (TE2.2). */
  readonly preparse: boolean
  /** PVF4.2 (F-0036, QA-I43): this voice's name is a REFERENCE TO A FILE (vtPCM), not a caption —
   *  the bar shows a link with a file chooser beside it and refuses a value that does not resolve. */
  readonly audioFileRef: boolean
  readonly pointCount: number
  /** TE-D4: mute is NOT a model field — it comes from the schedule's voiceState overlay. */
  readonly muted: boolean
  /** TE3.3: this voice's points for the shared PointTableView (beat already the FULL beat, GT-D6). */
  readonly groups: readonly PointTableGroup[]
}

export interface TrackEditorSnapshot {
  /** false = no track targeted yet: the view shows its empty line and nothing else. */
  readonly hasLane: boolean
  /** The lane's voices as one line, already translated («нет голосов» when the lane has none). */
  readonly voiceNames: string
  readonly durationLabel: string
  /** JF3.1 (JF-D7): the GLOBAL journal's undo state — the editor has no cursor of its own. */
  readonly canUndo: boolean
  readonly canRedo: boolean
  /** TD-D5: «История трека» stays in the MAIN window; this only lights the button up. */
  readonly historyOpen: boolean
  readonly voices: readonly TrackEditorVoiceSnapshot[]
}

/** What the view shows before the first snapshot arrives (and while the panel has no track). */
export const EMPTY_TRACK_EDITOR_SNAPSHOT: TrackEditorSnapshot = {
  hasLane: false,
  voiceNames: '',
  durationLabel: '0:00',
  canUndo: false,
  canRedo: false,
  historyOpen: false,
  voices: [],
}

/**
 * One gesture = one action (TD-D1). The child window sends these over the bridge; the in-window
 * adapter applies the very same objects through the very same applier, so there is one behaviour
 * and not two.
 */
export type TrackEditorAction =
  | { readonly kind: 'rename'; readonly voiceId: number; readonly description: string }
  | { readonly kind: 'set-mono'; readonly voiceId: number; readonly mono: boolean }
  /** noise-voice NV-D17: one property of the voice's type — one journal step. */
  | { readonly kind: 'set-own'; readonly voiceId: number; readonly key: VoiceOwnKey; readonly value: string }
  // TD-D6: applied as AudioPage's voice-state patch, exactly like the track list does (TE-D4).
  | { readonly kind: 'set-mute'; readonly voiceId: number; readonly muted: boolean }
  // PointTableAction is already a plain object — it crosses the bridge as it is.
  | { readonly kind: 'table'; readonly action: PointTableAction }
  | { readonly kind: 'undo' }
  | { readonly kind: 'redo' }
  | { readonly kind: 'toggle-history' }
  // TD-D4: Escape. In-window the applier closes the panel; the remote adapter turns it into the
  // standard 'close' event instead, so the child window closes itself (PW-D6 brings the panel back).
  | { readonly kind: 'close-panel' }
  /** PVF4.2 (требование владельца 3: «поле-ссылка + кнопка выбора»): открыть КАНОНИЧЕСКИЙ выбор
   *  файла с адресатом «этот голос». Своей формы не заводим (PVF-D6) — открывается тот же
   *  FileOpenPanel, что и «Открыть файл», только его выбор уходит в переуказание голоса. */
  | { readonly kind: 'pick-audio-file'; readonly voiceId: number }

/**
 * TD-D3: the XML hatch is request-RESPONSE (fetch + `gnaural --validate-strict`), which the
 * fire-and-forget bridge cannot express. The view therefore takes the three calls as a PROP: in-window
 * they are useTrackEditor's own methods, detached they are bridge-RPC round trips. The view cannot
 * tell the difference — that is the whole point.
 */
export interface TrackEditorXmlApi {
  readonly readVoiceXml: (voiceId: number) => Promise<string>
  readonly lintVoiceXml: (voiceId: number, block: string) => Promise<readonly VoiceXmlIssue[]>
  readonly replaceVoiceXml: (voiceId: number, block: string) => Promise<VoiceXmlReplaceResult>
  /**
   * PVF4.2: ворота ссылки на аудиофайл — проверка у парсера (PVF-D3) и фиксация, если путь
   * разрешился. Как и три вызова люка, в главном окне это метод useTrackEditor, а в отсоединённом —
   * bridge-RPC: поверхность одна и та же, и правило у обеих одно.
   */
  readonly applyAudioFileRef: (voiceId: number, reference: string) => Promise<AudioFileRefCheck>
}

/** The three bridge-RPC names, in ONE place: the child asks by name, the parent answers by name. */
export const TRACK_EDITOR_RPC = {
  read: 'read-voice-xml',
  lint: 'lint-voice-xml',
  replace: 'replace-voice-xml',
  /** PVF4.2: ворота ссылки на аудиофайл — тот же вызов из отсоединённого окна (TD-D3). */
  applyAudioRef: 'apply-audio-file-ref',
} as const

/** A voice's display label: its name, or `#id` while it has none (TE2.2, one rule for all bars). */
export function voiceDisplayName(voiceId: number, description: string): string {
  return description.trim() !== '' ? description : `#${voiceId}`
}

/** The editor's duration row: whole seconds as `m:ss`. */
export function formatDurationLabel(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}
