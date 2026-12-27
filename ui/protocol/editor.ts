// gnauralcity GCY3.1 (GCY-D23): часть протокола GnauralCore (точка входа — `./index.ts`) —
// редактор дорожек — документ, сохранение, проверка, правка голоса и живой mute.
// Перенесено из прежнего общего `SharedPasCore/ts/protocol.ts` без изменения кода.

import type { GnauralScheduleData } from './schedule'

export interface AudioEditorDocumentResponse {
  readonly filePath: string
  readonly content: string
  readonly modifiedAtMs: number
}

export interface AudioEditorSaveRequest {
  readonly path: string
  readonly content: string
  readonly expectedModifiedAtMs: number
}


/**
 * track-editor TE5.1 (TE-D12): validate a CANDIDATE document without writing it — the per-voice XML
 * escape hatch splices the user's block into the current document and asks Gnaural.exe whether the
 * result parses. The answer is the parsed schedule itself, so one round-trip both validates the text
 * and yields the voice to put into the editor's staging copy.
 */
export interface AudioEditorValidateRequest {
  /** The real file the candidate belongs to: the probe is written beside it (relative paths, roots). */
  readonly path: string
  readonly content: string
  /**
   * TE5.5: also parse and return the schedule. The editor lints while typing (issues only) and asks for
   * the schedule only when it is about to accept the text — parsing runs the preparse generators, which
   * is far too much work for a keystroke.
   */
  readonly withSchedule?: boolean
}

/**
 * TE5.5: one finding of `gnaural --validate-strict`. It names the voice and the entry INDEX, never a
 * line: the DOM reader carries no line numbers, and the editor — which has the text — maps index to
 * line itself. Codes: `entrycount-mismatch`, `attr-missing`, `attr-not-a-number`, `below-minimum`,
 * `above-maximum`, `unknown-value` (noise-voice NV-D8: a tag of the voice, named in `attr`), `no-entries`, `no-entry`, `voice-too-long` (point-time-bound PTB-D2: the voice's running
 * length crossed the engine's limit at this entry — `value` is that entry's duration, `actual` the sum,
 * `max` the limit in seconds, ui/composables/voice-duration-limit.ts).
 */
export interface AudioEditorValidateIssue {
  readonly voiceId: number
  /** -1 for an issue about the voice as a whole. */
  readonly entryIndex: number
  readonly code: string
  readonly attr?: string
  readonly value?: string
  readonly declared?: number
  readonly actual?: number
  readonly min?: number
  readonly max?: number
}

export interface AudioEditorValidateResponse {
  readonly issues: readonly AudioEditorValidateIssue[]
  /** Present only when `withSchedule` was asked for AND there were no issues. */
  readonly schedule?: GnauralScheduleData
}

export interface AudioEditorSaveResponse {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
}

export interface AudioScheduleVoicePatchRequest {
  readonly path: string
  readonly voiceId: number
  readonly hidden?: boolean
  readonly muted?: boolean
  readonly color?: string
}

export interface AudioScheduleVoicePatchResponse {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
  readonly voiceId: number
  readonly voiceIndex: number
}

// project-store PR2.4 (owner req 9): live in-memory mute for the RUNNING engine — persistence of
// voice colour/hidden/muted lives in the project's voiceState section, not in the .gnaural file.
export interface AudioVoiceMuteItem {
  /** Voice INDEX in dump order (the engine's mute_voice addresses positions, not <id>). */
  readonly voiceIndex: number
  /**
   * new-project NP-D24: the voice's `<id>`, and the address the server PREFERS.
   *
   * WHY an id when the engine understands positions only. The engine plays the schedule it LOADED
   * (`load` goes out from beginStartSequence alone); saving the file while it plays does not reload
   * it — it only wakes the watcher, so the client gets a fresh dump of the FILE and counts indexes
   * in it. Delete a voice mid-playback (NP5.2) and the two compositions differ: playing [A,B,C] and
   * dumping [B,C], index 1 means C to the client and B to the engine — the toggle mutes a different
   * voice. Given `voiceId`, the server resolves the index against the composition the engine loaded
   * (gnaural-session getLoadedSchedule) instead of trusting the client's count.
   *
   * `voiceIndex` above stays REQUIRED: it is the fallback for when there is nothing to resolve
   * against (the engine has not loaded a schedule) and the only thing an older client sends.
   */
  readonly voiceId?: number
  readonly muted: boolean
}

export interface AudioVoiceMuteRequest {
  readonly path: string
  readonly items: readonly AudioVoiceMuteItem[]
}

export interface AudioVoiceMuteResponse {
  readonly applied: number
}
