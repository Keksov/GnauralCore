<template>
  <!-- track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor in the standard dockable
       @panel chrome, opened by the icon in a track's bar and retargeted to the last clicked track (the
       LaneSpectrumSettingsDialog pattern).
       TD1.2 (TD-D1): the content moved out into TrackEditorView (pure) + TrackEditorPanel (in-window
       adapter); what is left here is CHROME — the panel window, the dynamic title, the retarget watch,
       the companion's lifetime and the mute re-emit.
       TD-D2: detach stays OFF until the remote adapter and the bridge-RPC exist (Фаза 3) — the old
       TE-D17 reasoning (a staging copy that could not exist in another window) died with JF3.1, the
       only remaining blocker is the standard separate-realm one (PW-D11).
       TE4.6 (TE-D13): the SURFACE marker. Everything inside this panel belongs to the track editor, so
       Ctrl+Z/Ctrl+Y here walk the editor's own commands and the tracks panel's stay out. The view
       carries the same marker for its own realm (TD-D4). -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="edit_note"
    :allow-detach="false"
    data-hotkey-surface="track-editor"
  >
    <TrackEditorPanel @patch-voice-state="(p) => emit('patch-voice-state', p)" />
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import TrackEditorPanel from './TrackEditorPanel.vue'
import { useTrackEditorPanelState, useTrackEditorTarget } from '../stores/track-editor-panel'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import { useTrackEditor } from '../composables/use-track-editor'
import { useTrackEditorSnapshot } from '../composables/use-track-editor-snapshot'

// TE2.2 (TE-D4/TD-D6): mute is not a model field — it round-trips through AudioPage's voice-state
// patch, the same path the track list uses. The adapter emits it, this chrome forwards it (the
// TrackListDialog shape).
const emit = defineEmits<{
  'patch-voice-state': [patch: { voiceId: number; muted?: boolean; hidden?: boolean; color?: string }]
}>()

const { t } = useI18n()
const panel = useTrackEditorPanelState()
const historyPanel = useTrackHistoryPanelState()
const targetLaneId = useTrackEditorTarget()
const staging = useTrackEditor()

// The same snapshot the content renders — here only for the window caption (VS2.8 mirrors it to a
// detached child's OS caption once Фаза 3 turns detach on).
const snapshot = useTrackEditorSnapshot()

const panelTitle = computed<string>(() =>
  !snapshot.value.hasLane
    ? t('audio.trackEditorTitle')
    : `${t('audio.trackEditorTitle')}: ${snapshot.value.voiceNames}`,
)

// The editor follows the panel's target lane. JF4.2: retargeting is just a lane id now — there is no
// staging copy to rebuild and nothing to park.
watch(targetLaneId, (id) => staging.retarget(id), { immediate: true })

onBeforeUnmount(() => {
  // TE4.4 (TE-D3): «панель, которую всегда видно, пока открыт редактор» — so it closes with the editor
  // however the editor was closed. TracksPanel only covered its own toggle; the panel's X button and
  // TE4.6's Escape land here instead, and the companion used to stay behind, pointing at nothing.
  historyPanel.open = false
})

// JF4.1/JF4.2: this used to declare CAPTURE (the panel owned its track and edited a staging copy) and
// to report its open state so parked drafts could be resolved. Both are gone: the editor is a view of
// the live model, and closing it takes nothing with it.
// TD-D4: the window keydown listener moved into TrackEditorView, so the detached window gets the
// editor's hotkeys from the same code — and the main window stops answering them while detached.
</script>
