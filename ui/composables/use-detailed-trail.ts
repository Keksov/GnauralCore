// gnauralcity-release GRL2.4: the menu item that switches the detailed trail of an installed program. In a workspace
// the trail is always written, so there is no item; nor with a server that does not know the switch.
import { computed, ref, type ComputedRef } from 'vue'

import type { MenuNode } from '../components/app-menu/menu-node'
import type { DetailedTrailState } from '../protocol'

export interface DetailedTrailApi {
  fetchDetailedTrail(): Promise<DetailedTrailState>
  putDetailedTrail(aRecording: boolean): Promise<DetailedTrailState>
}

export type DetailedTrailTell = (aType: 'info' | 'negative', aMessageKey: string, aPath: string) => void

export function useDetailedTrail(aApi: DetailedTrailApi, aTell: DetailedTrailTell): {
  readonly menuNodes: ComputedRef<readonly MenuNode[]>
  readonly load: () => Promise<void>
  readonly toggle: () => Promise<void>
} {
  const state = ref<DetailedTrailState | null>(null)

  const load = async (): Promise<void> => {
    try {
      state.value = await aApi.fetchDetailedTrail()
    } catch {
      state.value = null
    }
  }

  const toggle = async (): Promise<void> => {
    if (state.value === null) return
    try {
      state.value = await aApi.putDetailedTrail(!state.value.recording)
      aTell('info', state.value.recording ? 'audio.trailStarted' : 'audio.trailStopped', state.value.path)
    } catch {
      aTell('negative', 'audio.trailFailed', state.value.path)
    }
  }

  const menuNodes = computed<readonly MenuNode[]>(() => state.value?.onRequest !== true ? [] : [{
    id: 'detailedTrail',
    labelKey: state.value.recording ? 'audio.menuTrailStop' : 'audio.menuTrailStart',
    icon: 'bug_report',
    run: () => { void toggle() },
    noMru: true,
  }])

  return { menuNodes, load, toggle }
}
