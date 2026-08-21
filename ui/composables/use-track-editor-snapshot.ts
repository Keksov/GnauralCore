// track-editor-detach TD1.1 (TD-D1): build the reactive «Редактор трека» snapshot from the
// authoritative singletons (shared gtracks + useTrackEditor + the panel's target lane + the schedule's
// mute overlay + the history companion's open flag). Both the in-window adapter (TrackEditorPanel) and
// the detached-window parent (TrackEditorDialog) read the SAME snapshot — the latter pushes it over the
// panel bridge to a child window that holds no state of its own (PW-D11).
//
// Must run where the singletons are live: MAIN WINDOW ONLY. Everything it returns is plain JSON
// (TD-D7) — the rows are rebuilt here rather than forwarded, so no Vue proxy can reach postMessage.
import { computed, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  formatDurationLabel,
  voiceDisplayName,
  type TrackEditorSnapshot,
  type TrackEditorVoiceSnapshot,
} from './track-editor-model'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useTrackEditor } from './use-track-editor'
import { useTrackEditorTarget } from '../stores/track-editor-panel'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import { useAudioStore } from '../stores/audio'

export function useTrackEditorSnapshot(): ComputedRef<TrackEditorSnapshot> {
  const { t } = useI18n()
  const gtracks = useSharedGtrackLanes()
  const staging = useTrackEditor()
  const targetLaneId = useTrackEditorTarget()
  const historyPanel = useTrackHistoryPanelState()
  const audio = useAudioStore()

  const lane = computed(() => {
    const id = targetLaneId.value
    return id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
  })

  const voiceNames = computed<string>(() => {
    const l = lane.value
    if (l === null) return ''
    const names = l.voiceIds.map((vid) => {
      const v = gtracks.voices.value.find((x) => x.id === vid)
      return v === undefined ? `#${vid}` : voiceDisplayName(vid, v.description)
    })
    return names.length === 0 ? t('audio.gtrackNoVoices') : names.join(', ')
  })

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

  // Mute is read from the schedule dump; the project's voiceState is merged into that dump
  // SERVER-side — server.ts::dumpGnauralSchedule via project-voice-state.ts::applyVoiceStateToDump
  // (VSD2.1, F-0037/QA-I44). Two names to grep, so this line can be checked instead of believed.
  const isVoiceMuted = (voiceId: number): boolean =>
    audio.gnauralSchedule?.voices.find((v) => v.id === voiceId)?.muted ?? false

  return computed<TrackEditorSnapshot>(() => {
    const voices: TrackEditorVoiceSnapshot[] = staging.voices.value.map((voice) => ({
      id: voice.id,
      description: voice.description,
      mono: voice.mono,
      preparse: voice.preparse,
      audioFileRef: voice.audioFileRef,
      pointCount: voice.pointCount,
      muted: isVoiceMuted(voice.id),
      // voiceGroups() already rebuilds every row as a plain object (TE3.3) — nothing reactive escapes.
      groups: staging.voiceGroups(voice.id),
    }))

    return {
      hasLane: lane.value !== null,
      voiceNames: voiceNames.value,
      durationLabel: formatDurationLabel(durationSec.value),
      canUndo: staging.canUndo.value,
      canRedo: staging.canRedo.value,
      historyOpen: historyPanel.open,
      voices,
    }
  })
}
