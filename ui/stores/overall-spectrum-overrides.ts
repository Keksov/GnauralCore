// SG3.1 (SG-D7): reactive + persisted wrapper around the pure per-channel override model
// (composables/overall-spectrum-overrides). The MAIN window is authoritative: a detached «Параметры»
// panel runs its own Pinia (SS-D3), so — like the program-level store — the child never writes here
// directly; it bridges actions back to the parent (that is SG3.2's remote wiring).
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import type { SpectrogramSettings } from '../composables/spectrogram-settings'
import {
  bothOverride,
  channelOverride,
  clearBothOverride,
  clearChannelOverride,
  effectiveOverride,
  emptyOverrides,
  ensureChannelOverride,
  isChannelIndividual,
  loadOverrides,
  setBothOverride,
  setChannelOverride,
  type SpectrumOverrides,
} from '../composables/overall-spectrum-overrides'
import { viewKey } from '../view-keys'

// GCY4.3: all three names are the host's (`<prefix>…`, MindWave 'mindwave-…'), built on use.
const STORAGE_KEY = (): string => viewKey('spectrogram-channel-overrides')
// SG3.4 (owner): «Применить к обоим каналам» — persisted separately from the overrides themselves
// (flipping the toggle must not touch the channel data). Default ON, like the waveform's link.
const LINK_STORAGE_KEY = (): string => viewKey('spectrogram-overrides-link')
// SA4.1 (SA-D8 rev): «Авто-диапазон Y» of the OVERALL stack — a GLOBAL editor setting (the
// pointDragMode mirror, per the SA4.1 decision), default ON. localStorage is per-machine editor
// state, so the PR-D13 "never seed the project" rule is untouched here.
const AUTO_RANGE_STORAGE_KEY = (): string => viewKey('overall-spectrum-auto-range')

function loadLinkFromStorage(): boolean {
  try {
    return localStorage.getItem(LINK_STORAGE_KEY()) !== 'false'
  } catch {
    return true
  }
}

function loadAutoRangeFromStorage(): boolean {
  try {
    return localStorage.getItem(AUTO_RANGE_STORAGE_KEY()) !== 'false'
  } catch {
    return true
  }
}

function loadFromStorage(): SpectrumOverrides {
  try {
    const raw = localStorage.getItem(STORAGE_KEY())
    return raw === null ? emptyOverrides() : loadOverrides(JSON.parse(raw))
  } catch {
    return emptyOverrides()
  }
}

export const useOverallSpectrumOverridesStore = defineStore('overall-spectrum-overrides', () => {
  const overrides = ref<SpectrumOverrides>(loadFromStorage())

  function getChannel(ch: number): SpectrogramSettings | null {
    return channelOverride(overrides.value, ch)
  }
  function isIndividual(ch: number): boolean {
    return isChannelIndividual(overrides.value, ch)
  }
  function setChannel(ch: number, settings: SpectrogramSettings): void {
    overrides.value = setChannelOverride(overrides.value, ch, settings)
  }
  function ensureChannel(ch: number, seed: SpectrogramSettings): void {
    overrides.value = ensureChannelOverride(overrides.value, ch, seed)
  }
  function clearChannel(ch: number): void {
    overrides.value = clearChannelOverride(overrides.value, ch)
  }
  // SG3.5 (owner, WS-D9 mirror): «Оба» is its own group slot — these no longer touch the channels.
  function getBoth(): SpectrogramSettings | null {
    return bothOverride(overrides.value)
  }
  function setBoth(settings: SpectrogramSettings): void {
    overrides.value = setBothOverride(overrides.value, settings)
  }
  function clearBoth(): void {
    overrides.value = clearBothOverride(overrides.value)
  }
  /** The override in effect for a rendered channel («Оба» group while linked, else the channel's). */
  function effective(ch: number): SpectrogramSettings | null {
    return effectiveOverride(overrides.value, linkChannels.value, ch)
  }

  // SG3.4: the «Применить к обоим каналам» flag (view locks «Левый»/«Правый» while ON).
  const linkChannels = ref<boolean>(loadLinkFromStorage())
  function setLinkChannels(value: boolean): void {
    linkChannels.value = value
    try {
      localStorage.setItem(LINK_STORAGE_KEY(), String(value))
    } catch {
      // best-effort, matching the overrides persistence
    }
  }

  // SA4.1: the overall stack's «Авто-диапазон Y» flag. A channel WITH its own override ignores
  // auto entirely (SA4.2: per-channel overrides beat auto), so the flag only affects inheriting
  // channels.
  const autoRange = ref<boolean>(loadAutoRangeFromStorage())
  function setAutoRange(value: boolean): void {
    autoRange.value = value
    try {
      localStorage.setItem(AUTO_RANGE_STORAGE_KEY(), String(value))
    } catch {
      // best-effort, matching the overrides persistence
    }
  }

  watch(
    overrides,
    (value) => {
      try {
        localStorage.setItem(STORAGE_KEY(), JSON.stringify(value))
      } catch {
        // best-effort, matching the other spectrogram persistence
      }
    },
    { deep: true },
  )

  return { overrides, getChannel, isIndividual, setChannel, ensureChannel, clearChannel, getBoth, setBoth, clearBoth, effective, linkChannels, setLinkChannels, autoRange, setAutoRange }
})
