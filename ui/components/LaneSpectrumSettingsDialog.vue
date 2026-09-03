<template>
  <!-- VS2.7 (VS-D3 rev 3, owner): the per-lane solo-spectrum settings in the SAME standard
       dockable/detachable @panel chrome as the overall spectrum's «Параметры» (SpectrumSettingsDialog
       is the model). The content is the SAME pure form (SpectrogramOverridesView) in mono mode; only
       the data binding differs — the lane's single laneSpectrum override instead of the overall
       per-channel overrides. One panel instance, retargeted to the last-clicked lane (SG-D7 pattern).
       Detach mirrors SS-D3: the child owns no store — PanelWindow pushes `snapshot`, and the child
       (LaneSpectrumSettingsRemote) bridges each gesture back as one 'action', applied HERE to the
       authoritative lane override. -->
  <!-- VS2.8 (owner): the caption names the edited entity — «Параметры: <имя голоса>: Спектр» —
       and retargets live with the panel (PanelWindow mirrors it to a detached window's caption). -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="tune"
    :bridge-state="snapshot"
    @panel-event="onBridgedEvent"
  >
    <div class="lane-spectrum-dialog__body">
      <SpectrogramOverridesView mono :snapshot="snapshot" @action="applyAction" />
    </div>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, defineComponent, h } from 'vue'
import { useI18n } from 'vue-i18n'
import { QSpinnerHourglass } from 'quasar'
import PanelWindow from '@panel/PanelWindow.vue'
import { useLaneSpectrumPanelState, useLaneSpectrumTarget } from '../stores/lane-spectrum-panel'
import { isLaneSpectrumAutoRangeOn, useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import { autoSpectrumRange, resolveRangeFields } from '../composables/schedule-freq-range'
import { useAudioStore } from '../stores/audio'
import { useSpectrogramStore } from '../stores/spectrogram'
import {
  applyOverridesAction,
  type OverridesAction,
  type OverridesSnapshot,
} from '../composables/overall-spectrum-overrides-model'

// Kept lazy (as SpectrumSettingsDialog keeps its panel): the editor pulls in the whole spectrogram
// form, so it stays out of the eager chunk until a lane gear is clicked.
const AsyncPanelLoading = defineComponent({
  name: 'AsyncLaneSpectrumLoading',
  setup() {
    return () => h('div', { class: 'lane-spectrum-dialog__placeholder' }, [
      h(QSpinnerHourglass, { color: 'primary', size: '28px' }),
    ])
  },
})
const SpectrogramOverridesView = defineAsyncComponent({
  loader: () => import('./SpectrogramOverridesView.vue'),
  delay: 120,
  loadingComponent: AsyncPanelLoading,
})

const { t } = useI18n()
const panel = useLaneSpectrumPanelState()
const targetLaneId = useLaneSpectrumTarget()
const gtracks = useSharedGtrackLanes()
const spectrogramStore = useSpectrogramStore()
const audio = useAudioStore()

// SA2.2: the target lane's auto Y-range — the flag plus the EFFECTIVE bounds (owner-entered field >
// auto > inherited, same resolveRangeFields as the graph, SA-D2 rev), so the form never shows the
// stored 0/20000 while the picture renders the crop. Mute comes from the dump (SA-D3: not in the
// lane model), matching TracksPanel's isVoiceMuted.
const laneAutoRange = computed<OverridesSnapshot['autoRange']>(() => {
  const id = targetLaneId.value
  const lane = id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
  if (lane === null) return undefined
  const enabled = isLaneSpectrumAutoRangeOn(lane)
  if (!enabled) return { enabled: false, startHz: null, stopHz: null }
  const byId = new Map(gtracks.voices.value.map((v) => [v.id, v]))
  const laneVoices = lane.voiceIds.flatMap((vid) => {
    const v = byId.get(vid)
    return v !== undefined ? [v] : []
  })
  const auto = autoSpectrumRange(
    laneVoices,
    (v) => audio.gnauralSchedule?.voices.find((x) => x.id === v.id)?.muted ?? false,
  )
  const manual = gtracks.getLaneSpectrumRange(lane.id)
  if (auto === null && manual === null) return { enabled: true, startHz: null, stopHz: null }
  const displayed = gtracks.getLaneSpectrum(lane.id) ?? spectrogramStore.settings
  const eff = resolveRangeFields({ start: displayed.startHz, stop: displayed.stopHz }, auto, manual)
  return { enabled: true, startHz: eff.start, stopHz: eff.stop }
})

// VS2.8: «Параметры: <имя голоса>: Спектр» — the voice name(s) of the target lane.
const laneVoiceNames = computed<string>(() => {
  const id = targetLaneId.value
  const lane = id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
  if (lane === null) return ''
  return lane.voiceIds
    .map((vid) => {
      const v = gtracks.voices.value.find((x) => x.id === vid)
      return v !== undefined && v.description.trim() !== '' ? v.description : `#${vid}`
    })
    .join(', ')
})
const panelTitle = computed<string>(() =>
  t('audio.paramsTitle', { entity: t('audio.entityLaneSpectrum', { name: laneVoiceNames.value }) }),
)

// VS2.4/VS2.7: the channel-based OverridesSnapshot contract fits a MONO lane naturally — the single
// laneSpectrum override plays both "channels", so displayedForScope/scopeHasOverride and the SG-D8
// auto-individual seeding all work unchanged over the one entry.
const snapshot = computed<OverridesSnapshot>(() => {
  const id = targetLaneId.value
  const o = id === null ? null : gtracks.getLaneSpectrum(id)
  const override = o === null ? null : { ...o }
  return {
    program: { ...spectrogramStore.settings },
    channel0: override,
    channel1: override,
    // Mono locks the view's scope to 'both', so the lane's single override IS the both group.
    both: override,
    presets: spectrogramStore.allPresets.map((p) => ({ id: p.id, name: p.name, builtin: p.builtin })),
    // Mono: no channels to link — the view hides the toggle, the flag is inert.
    linkChannels: true,
    // SA2.2: presence of this key is what shows the «Авто-диапазон Y» toggle (lane host only).
    autoRange: laneAutoRange.value,
  }
})

function applyAction(action: OverridesAction): void {
  const laneId = targetLaneId.value
  if (laneId === null) return
  // SA2.2 (SA-D2 rev): while auto is ON, a typed Нач./Кон. bound is the owner's MANUAL value — it
  // goes to the narrow per-field slot (and beats auto in the resolver), NOT into the whole-object
  // laneSpectrum override (whose seeding cannot tell "typed" from "inherited"). Every other field
  // keeps the stock set-field path, so editing e.g. brightness never touches the range (SA3.2).
  if (
    action.kind === 'set-field'
    && (action.key === 'startHz' || action.key === 'stopHz')
    && laneAutoRange.value !== undefined
    && laneAutoRange.value.enabled
  ) {
    const num = typeof action.value === 'number' ? action.value : Number(action.value)
    if (Number.isFinite(num)) gtracks.setLaneSpectrumRangeField(laneId, action.key, num)
    return
  }
  applyOverridesAction(action, {
    overrides: {
      getChannel: () => gtracks.getLaneSpectrum(laneId),
      setChannel: (_ch, s) => gtracks.setLaneSpectrum(laneId, s),
      clearChannel: () => gtracks.clearLaneSpectrum(laneId),
      getBoth: () => gtracks.getLaneSpectrum(laneId),
      setBoth: (s) => gtracks.setLaneSpectrum(laneId, s),
      clearBoth: () => gtracks.clearLaneSpectrum(laneId),
    },
    program: spectrogramStore.settings,
    findPreset: (id) => spectrogramStore.allPresets.find((p) => p.id === id)?.settings,
    // SA2.2: the toggle crosses the bridge as set-auto-range; enabling also clears the manual
    // bounds (the composable does it) — toggling off/on is the "trust auto again" gesture.
    setAutoRange: (v) => gtracks.setLaneSpectrumAutoRange(laneId, v),
  })
}

// The detached child's bridged gestures land here (the main window is the single writer, SS-D3).
function onBridgedEvent(name: string, payload: readonly unknown[]): void {
  if (name !== 'action') return
  applyAction(payload[0] as OverridesAction)
}
</script>

<style scoped>
.lane-spectrum-dialog__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.lane-spectrum-dialog__placeholder {
  align-items: center;
  display: flex;
  justify-content: center;
  padding: 24px 0;
}
</style>
