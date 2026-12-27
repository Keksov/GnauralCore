// track-editor-detach TD3.1 (TD-D1): the editor's action api over the authoritative singletons, in
// ONE place. Both hosts need exactly this object — the in-window adapter (TrackEditorPanel) for the
// actions its view emits, and the chrome (TrackEditorDialog) for the actions a DETACHED child window
// bridges back — and the two must not drift: a difference here is a feature that behaves one way
// docked and another way in a separate window, which no test would notice.
//
// Only the mute route is a parameter, because only it leaves the model: it rides AudioPage's
// voice-state patch (TE-D4/TD-D6), and each host emits that event to a different parent.
import { requestVoiceAudioPick } from './use-audio-file-pick'
import { useTrackEditor } from './use-track-editor'
import { useFileOpenPanelState } from '../stores/file-open-panel'
import { useTrackEditorPanelState } from '../stores/track-editor-panel'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import type { TrackEditorApi } from './track-editor-actions'

export interface VoiceStatePatch {
  readonly voiceId: number
  readonly muted?: boolean
  readonly hidden?: boolean
  readonly color?: string
}

export function useTrackEditorApi(patchVoiceState: (patch: VoiceStatePatch) => void): TrackEditorApi {
  const staging = useTrackEditor()
  const panel = useTrackEditorPanelState()
  const filePanel = useFileOpenPanelState()
  const historyPanel = useTrackHistoryPanelState()

  return {
    setVoiceDescription: staging.setVoiceDescription,
    setVoiceMono: staging.setVoiceMono,
    setVoiceOwnValue: staging.setVoiceOwnValue,
    setVoiceMuted: (voiceId, muted) => patchVoiceState({ voiceId, muted }),
    applyTableAction: staging.applyTableAction,
    // JF3.1 (JF-D7): the editor's undo IS the project journal's; the boolean it returns says only
    // whether there was anything to undo.
    undo: () => { staging.undo() },
    redo: () => { staging.redo() },
    // TE5.4 / TD-D5: «История трека» is not detachable and always lives in the MAIN window — the
    // button in a detached editor bridges here and opens the companion beside the main tracks view.
    toggleHistory: () => { historyPanel.open = !historyPanel.open },
    // TE4.6: Escape in-window closes the panel. A detached child never reaches this: its remote
    // adapter turns 'close-panel' into the standard 'close' event and shuts its own window (TD-D4).
    closePanel: () => { panel.open = false },
    // PVF4.2 (требование владельца 3): кнопка у голоса-ссылки открывает КАНОНИЧЕСКИЙ выбор файла —
    // ту же панель «Открыть файл», — только её выбор адресован этому голосу (PVF-D6, своей формы
    // не заводим). Из ОТСОЕДИНЁННОГО окна действие приезжает сюда же: панель открывается в главном
    // окне, где живут документ и модель (PW-D11), и там же её можно отсоединить.
    pickAudioFile: (voiceId) => {
      requestVoiceAudioPick(voiceId)
      filePanel.open = true
    },
  }
}
