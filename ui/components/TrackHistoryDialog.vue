<template>
  <!-- track-editor TE4.4 (TE-D3/TE-D16): «История трека» — the SAME UndoJournalPanel the project's
       operation log uses, over the per-track draft journal (TE4.2). Nothing about the panel is
       duplicated; only the source differs, and the source declares that a draft log has no branches,
       no deep server history, no tags and no clearing, so those sections are hidden rather than shown
       empty.
       TD4.5 (TD-D5r2, owner 2026-08-16): the companion FOLLOWS the editor. In the main window it
       stays what it always was — a dock panel of its own; when the editor moves to a separate OS
       window, this panel's content moves with it (detach-host='track-editor', TD-D10) and docks
       there like any panel. It never opens a window of its own, so «Отдельное окно» stays off in its
       own menu: the editor's detach is what carries it.
       While it lives in that window, this component is the parent side of its bridge (TD-D11): it
       pushes the journal snapshot and applies the one action the panel can send back (JF-D12). -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="history"
    :allow-detach="false"
    detach-host="track-editor"
    :bridge-state="snapshot"
    @panel-event="onBridgedEvent"
  >
    <div class="track-history-dialog__body">
      <UndoJournalPanel :source="source" />
    </div>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import UndoJournalPanel from './UndoJournalPanel.vue'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import { useTrackHistorySource } from '../composables/use-track-history-source'
import { useTrackHistorySnapshot } from '../composables/use-track-history-snapshot'
import { useTrackEditor } from '../composables/use-track-editor'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import type { TrackHistoryAction } from '../composables/track-history-model'

const { t } = useI18n()
const panel = useTrackHistoryPanelState()
const source = useTrackHistorySource()
const staging = useTrackEditor()
const gtracks = useSharedGtrackLanes()

// TD4.4 (TD-D12): the rows pushed to the companion while it lives in the editor's window. No-op
// while the panel is in the main window — there is no child bridge to push to.
const snapshot = useTrackHistorySnapshot()

// TD-D11: «Применить» pressed on a row in the OTHER window. It is applied HERE, against the live
// model, exactly like the in-window panel applies it (JF-D12: one compensating entry, never a
// rewrite of history).
function onBridgedEvent(name: string, payload: readonly unknown[]): void {
  if (name !== 'action') return
  const action = payload[0] as TrackHistoryAction
  if (action.kind === 'rollback-to') source.rollbackToCursor(action.target)
}

const trackName = computed<string>(() => {
  const id = staging.laneId.value
  const lane = id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
  if (lane === null) return ''
  return lane.voiceIds
    .map((vid) => {
      const voice = gtracks.voices.value.find((v) => v.id === vid)
      return voice !== undefined && voice.description.trim() !== '' ? voice.description : `#${vid}`
    })
    .join(', ')
})

const panelTitle = computed<string>(() =>
  trackName.value === '' ? t('audio.trackHistoryTitle') : `${t('audio.trackHistoryTitle')}: ${trackName.value}`,
)

// TE4.2 risk «осиротевшие черновики»: a draft whose voice is gone from the file is kept, not deleted —
// say so instead of showing rows that describe a voice the user cannot see.
// Self-healing: re-read the log whenever the panel appears, not only when the source's watch fires.
// The panel can be closed and reopened at any time, and its rows must never be older than the log.
onMounted(() => { void source.reload() })

</script>

<style scoped>
.track-history-dialog__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.track-history-dialog__note {
  flex: 0 0 auto;
  padding: 6px 12px;
}
</style>
