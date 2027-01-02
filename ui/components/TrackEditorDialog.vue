<template>
  <!-- track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor in the standard dockable
       @panel chrome, opened by the icon in a track's bar and retargeted to the last clicked track (the
       LaneSpectrumSettingsDialog pattern).
       TD1.2 (TD-D1): the content moved out into TrackEditorView (pure) + TrackEditorPanel (in-window
       adapter); what is left here is CHROME — the panel window, the dynamic title, the retarget watch,
       the companion's lifetime and the mute re-emit.
       TD3.2 (TD-D2): detach is ON. TE-D17 turned it off because the editor owned a staging copy that
       could not exist in another window; JF3.1 dissolved that — the editor writes to the live model,
       and the only remaining blocker is the standard separate-realm one (PW-D11), solved the standard
       way: in-window the slot renders TrackEditorPanel (binds the singletons directly); detached, the
       child OS window runs TrackEditorRemote, this chrome pushes the live snapshot via :bridge-state
       and applies bridged actions via @panel-event.
       TD-D3: the XML hatch cannot be fire-and-forget, so it goes over the bridge's request-response
       half — the three handlers below are the main window's answers.
       TE4.6 (TE-D13): the SURFACE marker. Everything inside this panel belongs to the track editor, so
       Ctrl+Z/Ctrl+Y here walk the editor's own commands and the tracks panel's stay out. The view
       carries the same marker for its own realm (TD-D4).
       F-0039: it travels as a PROP, not as a bare attribute. PanelWindow's root is a <Teleport>, and
       Vue cannot inherit an attribute onto such a root — it drops it and warns in dev. Written as an
       attribute (as it was until 2026-08-22) the marker never reached the DOM at all, so the promise
       one line above held only for the view's own subtree: the chrome — titlebar and its buttons —
       fell through to the main surface, and the editor's own Escape was dead there. -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="edit_note"
    :bridge-state="snapshot"
    :bridge-request-handlers="xmlRequestHandlers"
    :companions="companions"
    @panel-event="onBridgedEvent"
    hotkey-surface="track-editor"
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
import { TRACK_HISTORY_PANEL_ID, useTrackHistoryPanelState } from '../stores/track-history-panel'
import { useTrackEditor } from '../composables/use-track-editor'
import { useTrackEditorSnapshot } from '../composables/use-track-editor-snapshot'
import { useTrackEditorApi, type VoiceStatePatch } from '../composables/use-track-editor-api'
import { applyTrackEditorAction } from '../composables/track-editor-actions'
import { TRACK_EDITOR_RPC, type TrackEditorAction } from '../composables/track-editor-model'

// TE2.2 (TE-D4/TD-D6): mute is not a model field — it round-trips through AudioPage's voice-state
// patch, the same path the track list uses. The adapter emits it, this chrome forwards it (the
// TrackListDialog shape); a mute performed in a DETACHED window arrives as a bridged action and ends
// up in the very same emit below.
const emit = defineEmits<{
  'patch-voice-state': [patch: VoiceStatePatch]
}>()

const { t } = useI18n()
const panel = useTrackEditorPanelState()
const historyPanel = useTrackHistoryPanelState()
const targetLaneId = useTrackEditorTarget()
const staging = useTrackEditor()

// PW5.7: the live snapshot pushed to the DETACHED child window (no-op while in-window — the child
// bridge is null; the slot's TrackEditorPanel renders the same data directly). Any mutation of the
// shared singletons recomputes it, and PanelWindow forwards the change to the child. Here it also
// feeds the window caption, which VS2.8 mirrors to the child's OS caption.
const snapshot = useTrackEditorSnapshot()

const panelTitle = computed<string>(() =>
  !snapshot.value.hasLane
    ? t('audio.trackEditorTitle')
    : `${t('audio.trackEditorTitle')}: ${snapshot.value.voiceNames}`,
)

// PW5.7c: an action performed in the DETACHED child arrives over the bridge and is applied to the
// authoritative singletons HERE (the in-window TrackEditorPanel is unmounted while detached) — through
// the SAME api object the in-window adapter builds, so the two windows cannot behave differently.
const api = useTrackEditorApi((patch) => emit('patch-voice-state', patch))

function onBridgedEvent(name: string, payload: readonly unknown[]): void {
  if (name !== 'action') return
  applyTrackEditorAction(payload[0] as TrackEditorAction, api)
}

/**
 * TD-D3: the request-response half. The child cannot read the document or run
 * `gnaural --validate-strict` — it holds no file state and must not become a second writer — so it
 * asks, and these three thin wrappers answer with useTrackEditor's own methods. Every argument
 * arrives from another realm through structuredClone, hence the coercions.
 */
const xmlRequestHandlers: Record<string, (...args: unknown[]) => unknown> = {
  [TRACK_EDITOR_RPC.read]: (voiceId) => staging.readVoiceXml(Number(voiceId)),
  [TRACK_EDITOR_RPC.lint]: (voiceId, block) => staging.lintVoiceXml(Number(voiceId), String(block)),
  [TRACK_EDITOR_RPC.replace]: (voiceId, block) => staging.replaceVoiceXml(Number(voiceId), String(block)),
  [TRACK_EDITOR_RPC.applyAudioRef]: (voiceId, reference) =>
    staging.applyAudioFileRef(Number(voiceId), String(reference)),
}

// The editor follows the panel's target lane. JF4.2: retargeting is just a lane id now — there is no
// staging copy to rebuild and nothing to park. Detached, the new snapshot and the new caption both
// reach the child by themselves (PW5.7 + VS2.8).
watch(targetLaneId, (id) => staging.retarget(id), { immediate: true })

/**
 * TD-D5r2 (owner 2026-08-16): «История трека» goes where the editor goes. The list below is what the
 * child window is told to host besides the editor itself; @panel knows nothing about what a history
 * is, only that these ids travel together (TD-D10).
 */
const companions = computed<readonly string[]>(() =>
  historyPanel.open ? [TRACK_HISTORY_PANEL_ID] : [],
)

// The companion's own mode follows the editor's: into the child window with it, back into the main
// window's dock when the editor returns. Its previous in-window place (docked or floating) is
// remembered by prevMode, so coming back does not rearrange the user's layout.
watch(
  () => [panel.mode, historyPanel.open] as const,
  ([mode, historyOpen]) => {
    if (mode === 'detached' && historyOpen) {
      if (historyPanel.mode !== 'detached') {
        // UIP-D15: the editor's window has outlived a change of the view — the history in it belongs to no view either.
        historyPanel.carried = panel.carried
        historyPanel.setMode('detached')
      }
    } else if (historyPanel.mode === 'detached') {
      historyPanel.setMode(historyPanel.prevMode !== 'detached' ? historyPanel.prevMode : 'docked')
    }
  },
  { immediate: true },
)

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
