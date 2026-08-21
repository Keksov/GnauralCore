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
import { useTrackEditorApi, type VoiceStatePatch } from '../composables/use-track-editor-api'
import { applyTrackEditorAction } from '../composables/track-editor-actions'
import type { TrackEditorAction, TrackEditorXmlApi } from '../composables/track-editor-model'

// TE2.2 (TE-D4/TD-D6): mute is not a model field — it round-trips through AudioPage's voice-state
// patch, the same path the track list uses (TrackListPanel emits the identical event).
const emit = defineEmits<{
  'patch-voice-state': [patch: VoiceStatePatch]
}>()

const snapshot = useTrackEditorSnapshot()
const staging = useTrackEditor()

const xmlApi: TrackEditorXmlApi = {
  readVoiceXml: staging.readVoiceXml,
  lintVoiceXml: staging.lintVoiceXml,
  replaceVoiceXml: staging.replaceVoiceXml,
  applyAudioFileRef: staging.applyAudioFileRef,
}

// TD3.1: the same api object the chrome builds for bridged actions — one behaviour for both windows.
const api = useTrackEditorApi((patch) => emit('patch-voice-state', patch))

function onAction(action: TrackEditorAction): void {
  applyTrackEditorAction(action, api)
}
</script>
