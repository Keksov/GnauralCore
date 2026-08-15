<template>
  <!-- track-editor-detach TD4.4 (TD-D5r2/TD-D12): «История трека» inside the editor's detached
       window. The owner's rule is that the companion travels with the editor and behaves there like
       a panel — so this is the SAME UndoJournalPanel the main window shows, over a source rebuilt
       from the snapshot its parent (TrackHistoryDialog) pushes over the bridge. No gtracks, no
       journal and no localStorage of its own (PW-D11); the one gesture this journal has goes back as
       a serializable action. -->
  <div class="track-history-remote">
    <UndoJournalPanel :source="source" />
  </div>
</template>

<script setup lang="ts">
import UndoJournalPanel from './UndoJournalPanel.vue'
import { useRemoteTrackHistorySource } from '../composables/use-remote-track-history-source'
import {
  EMPTY_TRACK_HISTORY_SNAPSHOT,
  type TrackHistoryAction,
  type TrackHistorySnapshot,
} from '../composables/track-history-model'

const props = defineProps<{ readonly bridgeState?: unknown }>()
const emit = defineEmits<{ action: [action: TrackHistoryAction] }>()

// Until the first snapshot arrives the journal is simply empty — the panel renders its «Исходное
// состояние» row and nothing else, which is exactly right for «we do not know yet».
const source = useRemoteTrackHistorySource(
  () => (props.bridgeState as TrackHistorySnapshot | undefined) ?? EMPTY_TRACK_HISTORY_SNAPSHOT,
  (action) => emit('action', action),
)
</script>

<style scoped>
.track-history-remote {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
</style>
