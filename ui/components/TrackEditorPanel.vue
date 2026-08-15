<template>
  <!-- track-editor-detach TD1.2 (TD-D1): the IN-WINDOW adapter. Builds the snapshot from the
       authoritative singletons, renders the pure TrackEditorView, and applies each emitted action
       straight back through applyTrackEditorAction — the SAME applier the detached-window parent
       (TrackEditorDialog) uses for bridged actions, so the two windows cannot drift apart.
       The XML hatch calls go in directly (TD-D3): in this realm they are useTrackEditor's own
       asynchronous methods, no bridge involved. -->
  <TrackEditorView :snapshot="snapshot" :xml-api="xmlApi" @action="onAction" />
</template>

<script setup lang="ts">
import TrackEditorView from './TrackEditorView.vue'
import { useTrackEditorSnapshot } from '../composables/use-track-editor-snapshot'
import { useTrackEditor } from '../composables/use-track-editor'
import { applyTrackEditorAction, type TrackEditorApi } from '../composables/track-editor-actions'
import type { TrackEditorAction, TrackEditorXmlApi } from '../composables/track-editor-model'
import { useTrackEditorPanelState } from '../stores/track-editor-panel'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'

// TE2.2 (TE-D4/TD-D6): mute is not a model field — it round-trips through AudioPage's voice-state
// patch, the same path the track list uses (TrackListPanel emits the identical event).
const emit = defineEmits<{
  'patch-voice-state': [patch: { voiceId: number; muted?: boolean; hidden?: boolean; color?: string }]
}>()

const snapshot = useTrackEditorSnapshot()
const staging = useTrackEditor()
const panel = useTrackEditorPanelState()
const historyPanel = useTrackHistoryPanelState()

const xmlApi: TrackEditorXmlApi = {
  readVoiceXml: staging.readVoiceXml,
  lintVoiceXml: staging.lintVoiceXml,
  replaceVoiceXml: staging.replaceVoiceXml,
}

const api: TrackEditorApi = {
  setVoiceDescription: staging.setVoiceDescription,
  setVoiceMono: staging.setVoiceMono,
  setVoiceMuted: (voiceId, muted) => emit('patch-voice-state', { voiceId, muted }),
  applyTableAction: staging.applyTableAction,
  undo: () => { staging.undo() },
  redo: () => { staging.redo() },
  // TE5.4 / TD-D5: the companion lives in this window whichever window the gesture came from.
  toggleHistory: () => { historyPanel.open = !historyPanel.open },
  // TE4.6: Escape in-window closes the panel itself.
  closePanel: () => { panel.open = false },
}

function onAction(action: TrackEditorAction): void {
  applyTrackEditorAction(action, api)
}
</script>
