// SG3.2b (SG-D6, PW5.7 «пульт»): the reactive per-graph OverridesSnapshot + the apply context, both
// built from the two authoritative stores (program-level spectrogram + per-channel overrides). The
// in-window adapter renders the snapshot directly and applies actions locally; SpectrumSettingsDialog
// pushes the SAME snapshot to the detached child and applies its bridged actions here (SS-D3 — only
// the main window writes the override store). Must run where Pinia is active (main window only).
import { computed, type ComputedRef } from 'vue'
import { useAudioStore } from '../stores/audio'
import { useSpectrogramStore } from '../stores/spectrogram'
import { useOverallSpectrumOverridesStore } from '../stores/overall-spectrum-overrides'
import { autoSpectrumRange } from './schedule-freq-range'
import { useSharedGtrackLanes, type GtrackLanes } from './use-gtrack-lanes'
import {
  applyOverridesAction,
  type OverridesAction,
  type OverridesSnapshot,
} from './overall-spectrum-overrides-model'

export function useOverridesSnapshot(): ComputedRef<OverridesSnapshot> {
  const store = useSpectrogramStore()
  const overrides = useOverallSpectrumOverridesStore()
  const gtracks: Pick<GtrackLanes, 'voices'> = useSharedGtrackLanes()
  const audio = useAudioStore()
  return computed<OverridesSnapshot>(() => {
    const ch0 = overrides.getChannel(0)
    const ch1 = overrides.getChannel(1)
    const both = overrides.getBoth()
    // SA4.1 (SA-D8 rev): the overall stack's auto Y-range — the union over ALL tonal, non-muted
    // voices of the file (mute from the dump, SA-D3). Presence of this key shows the toggle; the
    // view patches the displayed bounds only for scopes WITHOUT their own override (SA4.2:
    // per-channel overrides beat auto).
    // owner на SA4.2 (2026-09-03): авто действует только при включённой связке каналов —
    // при linkChannels=false границы null (подпись гаснет), а тумблер в форме заблокирован.
    const auto = overrides.autoRange && overrides.linkChannels
      ? autoSpectrumRange(
          gtracks.voices.value,
          (v) => audio.gnauralSchedule?.voices.find((x) => x.id === v.id)?.muted ?? false,
        )
      : null
    return {
      // Clone so the snapshot is plain serializable data, not the stores' reactive proxies.
      program: { ...store.settings },
      channel0: ch0 === null ? null : { ...ch0 },
      channel1: ch1 === null ? null : { ...ch1 },
      both: both === null ? null : { ...both },
      presets: store.allPresets.map((p) => ({ id: p.id, name: p.name, builtin: p.builtin })),
      linkChannels: overrides.linkChannels,
      autoRange: {
        enabled: overrides.autoRange,
        startHz: auto?.startHz ?? null,
        stopHz: auto?.stopHz ?? null,
      },
    }
  })
}

/** The apply function bound to the live stores — shared by the in-window adapter and the bridge. */
export function useApplyOverridesAction(): (action: OverridesAction) => void {
  const store = useSpectrogramStore()
  const overrides = useOverallSpectrumOverridesStore()
  return (action: OverridesAction): void => {
    applyOverridesAction(action, {
      overrides,
      program: store.settings,
      findPreset: (id) => store.allPresets.find((p) => p.id === id)?.settings,
      setLinkChannels: overrides.setLinkChannels,
      // SA4.1: the overall «Авто-диапазон Y» toggle (a global editor setting, not project data).
      setAutoRange: overrides.setAutoRange,
    })
  }
}
