<template>
  <!-- track-editor TE4.4 (TE-D3/TE-D16): «История трека» — the SAME UndoJournalPanel the project's
       operation log uses, over the per-track draft journal (TE4.2). Nothing about the panel is
       duplicated; only the source differs, and the source declares that a draft log has no branches,
       no deep server history, no tags and no clearing, so those sections are hidden rather than shown
       empty.
       Detach is off for the same reason as the editor's (TE-D17): a detached window owns a separate
       gtracks/staging realm, so its rows would describe nothing. -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="history"
    :allow-detach="false"
  >
    <div class="track-history-dialog__body">
      <div v-if="orphanNote !== ''" class="track-history-dialog__note text-caption text-orange-8">
        {{ orphanNote }}
      </div>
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
import { useTrackEditorStaging } from '../composables/use-track-editor-staging'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'

const { t } = useI18n()
const panel = useTrackHistoryPanelState()
const source = useTrackHistorySource()
const staging = useTrackEditorStaging()
const gtracks = useSharedGtrackLanes()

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

const orphanNote = computed<string>(() =>
  staging.orphanVoiceIds.value.length === 0
    ? ''
    : t('audio.trackHistoryOrphans', { ids: staging.orphanVoiceIds.value.join(', ') }),
)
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
