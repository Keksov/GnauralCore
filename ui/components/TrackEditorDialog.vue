<template>
  <!-- track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor in the standard
       dockable @panel chrome, opened by the icon in a track's bar and retargeted to the last
       clicked track (the LaneSpectrumSettingsDialog pattern).
       Detach is OFF for now (TE-D17): a detached window runs its own gtracks singleton, so the
       staging copy of phase B would simply not exist there. Every detachable panel here solves that
       with a *Remote adapter (parent pushes a snapshot, child bridges gestures back as one
       'action') — that adapter can only be written once the editor HAS content, so the decision is
       revisited when staging and the point tables land (phases B/C). -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="edit_note"
    :allow-detach="false"
  >
    <div class="track-editor-dialog__body">
      <div v-if="lane === null" class="track-editor-dialog__empty text-body2 text-grey-7">
        {{ t('audio.trackEditorNoTrack') }}
      </div>
      <template v-else>
        <!-- TE2.1 is the shell only: identity + duration. The voice bars (TE2.2), the point tables
             (phase C) and «Применить» (TE2.3) mount inside this body. -->
        <div class="track-editor-dialog__meta">
          <div class="track-editor-dialog__meta-row">
            <span class="track-editor-dialog__meta-label text-caption text-grey-7">
              {{ t('audio.trackEditorVoices') }}
            </span>
            <span class="track-editor-dialog__meta-value text-body2">{{ voiceNames }}</span>
          </div>
          <div class="track-editor-dialog__meta-row">
            <span class="track-editor-dialog__meta-label text-caption text-grey-7">
              {{ t('audio.trackEditorDuration') }}
            </span>
            <span class="track-editor-dialog__meta-value text-body2">{{ durationLabel }}</span>
          </div>
        </div>
        <q-separator />
        <div class="track-editor-dialog__placeholder text-body2 text-grey-7">
          {{ t('audio.trackEditorShellOnly') }}
        </div>
      </template>
    </div>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import { useTrackEditorPanelState, useTrackEditorTarget } from '../stores/track-editor-panel'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'

const { t } = useI18n()
const panel = useTrackEditorPanelState()
const targetLaneId = useTrackEditorTarget()
const gtracks = useSharedGtrackLanes()

const lane = computed(() => {
  const id = targetLaneId.value
  return id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
})

const voiceNames = computed<string>(() => {
  const l = lane.value
  if (l === null) return ''
  const names = l.voiceIds.map((vid) => {
    const v = gtracks.voices.value.find((x) => x.id === vid)
    return v !== undefined && v.description.trim() !== '' ? v.description : `#${vid}`
  })
  return names.length === 0 ? t('audio.gtrackNoVoices') : names.join(', ')
})

const panelTitle = computed<string>(() =>
  lane.value === null
    ? t('audio.trackEditorTitle')
    : `${t('audio.trackEditorTitle')}: ${voiceNames.value}`,
)

// The lane's own span: the last point of its voices. Falls back to the schedule's one-loop duration
// when the lane has no points yet, so the row never reads 0 for a real track.
const durationSec = computed<number>(() => {
  const l = lane.value
  if (l === null) return 0
  let last = 0
  for (const vid of l.voiceIds) {
    const v = gtracks.voices.value.find((x) => x.id === vid)
    const point = v?.points[v.points.length - 1]
    if (point !== undefined && point.timeSec > last) last = point.timeSec
  }
  return last > 0 ? last : gtracks.durationSec.value
})

const durationLabel = computed<string>(() => {
  const total = Math.max(0, Math.round(durationSec.value))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
})
</script>

<style scoped>
.track-editor-dialog__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
}

.track-editor-dialog__empty,
.track-editor-dialog__placeholder {
  padding: 16px;
}

.track-editor-dialog__meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
}

.track-editor-dialog__meta-row {
  display: flex;
  gap: 8px;
  min-width: 0;
}

.track-editor-dialog__meta-label {
  flex: 0 0 auto;
}

.track-editor-dialog__meta-value {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
