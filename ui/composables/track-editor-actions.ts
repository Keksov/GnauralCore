// track-editor-detach TD1.1 (TD-D1): the authoritative TrackEditorAction -> state mapping, shared by
// the in-window adapter (TrackEditorPanel) and the detached-window parent (TrackEditorDialog). Total,
// side-effect-only: no dialogs, no notifications, no i18n. The dependencies are typed STRUCTURALLY
// (not via useTrackEditor's return type), so the applier unit-tests with plain fakes and pulls in
// neither Vue nor Pinia — the same shape point-inspector-actions.ts has.
import type { VoiceOwnKey } from './noise-voice'
import type { TrackEditorAction } from './track-editor-model'
import type { PointTableAction } from './point-inspector-model'

export interface TrackEditorApi {
  readonly setVoiceDescription: (voiceId: number, description: string) => void
  readonly setVoiceMono: (voiceId: number, mono: boolean) => void
  readonly setVoiceOwnValue: (voiceId: number, key: VoiceOwnKey, value: string) => void
  /** TD-D6 (TE-D4): mute is not a model field — the host re-emits AudioPage's voice-state patch. */
  readonly setVoiceMuted: (voiceId: number, muted: boolean) => void
  readonly applyTableAction: (action: PointTableAction) => void
  /** JF3.1 (JF-D7): the GLOBAL journal — the editor's undo IS the project's. */
  readonly undo: () => void
  readonly redo: () => void
  /** TD-D5: toggles «История трека», which always lives in the MAIN window. */
  readonly toggleHistory: () => void
  /** TD-D4: Escape in-window. The detached child never gets here — its remote closes the window. */
  readonly closePanel: () => void
  /** PVF4.2 (F-0036): open the CANONICAL file chooser addressed at this voice's audio reference. */
  readonly pickAudioFile: (voiceId: number) => void
}

export function applyTrackEditorAction(action: TrackEditorAction, api: TrackEditorApi): void {
  switch (action.kind) {
    case 'rename':
      api.setVoiceDescription(action.voiceId, action.description)
      break
    case 'set-mono':
      api.setVoiceMono(action.voiceId, action.mono)
      break
    case 'set-own':
      api.setVoiceOwnValue(action.voiceId, action.key, action.value)
      break
    case 'set-mute':
      api.setVoiceMuted(action.voiceId, action.muted)
      break
    case 'table':
      api.applyTableAction(action.action)
      break
    case 'undo':
      api.undo()
      break
    case 'redo':
      api.redo()
      break
    case 'toggle-history':
      api.toggleHistory()
      break
    case 'close-panel':
      api.closePanel()
      break
    case 'pick-audio-file':
      api.pickAudioFile(action.voiceId)
      break
  }
}
