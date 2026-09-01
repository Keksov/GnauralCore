// PW5.7b: build the reactive «Список треков» snapshot from the authoritative singletons (shared
// gtracks + overall graphs) and the audio store. Both the in-window adapter (TrackListPanel) and the
// detached-window parent (TrackListDialog, PW5.7c) read the SAME snapshot — the latter pushes it over
// the panel bridge to the stateless child. Must run where Pinia is active (main window only).
import { computed, type ComputedRef } from 'vue'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { useOverallGraphs } from './use-overall-graphs'
import { useFollowViewport } from './use-follow-viewport'
import { voiceDotColor } from './gtrack-voice-color'
import { useAudioStore } from '../stores/audio'
import type { TrackListSnapshot } from './track-list-model'

export function useTrackListSnapshot(): ComputedRef<TrackListSnapshot> {
  const audio = useAudioStore()
  const gtracks = useSharedGtrackLanes()
  const overall = useOverallGraphs()
  const { followViewport } = useFollowViewport()

  // BK8a: mute lives in the schedule dump (the editor model drops it), not in gtracks. The project's
  // voiceState is merged into that dump SERVER-side — server.ts::dumpGnauralSchedule via
  // project-voice-state.ts::applyVoiceStateToDump (VSD2.1, F-0037/QA-I44). Two names to grep, so this
  // line can be checked instead of believed.
  const isVoiceMuted = (voiceId: number): boolean =>
    audio.gnauralSchedule?.voices.find((v) => v.id === voiceId)?.muted ?? false

  return computed<TrackListSnapshot>(() => ({
    isGnaural: audio.displayMode === 'gnaural',
    allLanesHidden: gtracks.allLanesHidden.value,
    pointDragMode: gtracks.pointDragMode.value,
    baseScaleMode: gtracks.baseScaleMode.value,
    // VF1.1b: тот же синглтон, что читает снапшот инспектора, и читается он ВНУТРИ computed —
    // иначе пуш моста не среагирует и чекбокс отсоединённой панели протухнет (F-0039/F-0051).
    followViewport: followViewport.value,
    waveHidden: overall.waveHidden.value,
    spectrumHidden: overall.spectrumHidden.value,
    voices: gtracks.voices.value.map((v, vi) => ({
      id: v.id,
      label: v.description.trim() !== '' ? v.description : `#${v.id}`,
      type: v.type,
      preparse: gtracks.isVoicePreparse(v.id),
      mode: gtracks.voiceMode(v.id),
      visible: gtracks.isVoiceVisible(v.id),
      muted: isVoiceMuted(v.id),
      inMix: gtracks.isVoiceInMix(v.id),
      dotColor: voiceDotColor(v, vi),
    })),
  }))
}
