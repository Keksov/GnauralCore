<template>
  <!-- PW5.6c/PW5.7c → lane-panel LNP2.3: thin composition of the universal PanelWindow chrome (@panel) + the «Параметры дорожек»
       panel (was «Список треков»; the store/key names keep their track-list spelling — they name the panel slot, not the
       word the owner sees). AudioPage teleports it to <body> when floating and hosts it as a flex child when docked; it
       renders only while the panel state is open (v-if host-side).
       In-window the slot renders TrackListPanel. Detached, the panel lives in a child OS window running TrackListRemote
       (PW-D11: no child-side gtracks): the parent pushes the live snapshot of the ACTIVE tab via :bridge-state and
       applies bridged actions through that tab's own action context (lane-panel-host.ts, LNP-D8). -->
  <PanelWindow
    :state="panel"
    :title="t('audio.tracksListPanel')"
    icon="queue_music"
    :bridge-state="snapshot"
    @panel-event="onBridgedEvent"
  >
    <TrackListPanel />
  </PanelWindow>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import PanelWindow from '@panel/PanelWindow.vue'
import { useTracksListPanelState } from '../stores/track-list-panel'
import TrackListPanel from './TrackListPanel.vue'
import { applyLanePanelActionToActiveHost, useLanePanelSnapshot } from '../composables/lane-panel-host'
import type { LanePanelAction } from '../composables/lane-panel-model'

const { t } = useI18n()
const $q = useQuasar()
const panel = useTracksListPanelState()

// PW5.7: the live snapshot pushed to the DETACHED child window (no-op while in-window — the child bridge is null; the
// slot's TrackListPanel renders the same data directly). Any change of the active tab's lanes recomputes it, and
// PanelWindow forwards the change to the child.
const snapshot = useLanePanelSnapshot()

// PW5.7c: an action performed in the DETACHED child arrives over the bridge and is applied HERE (the in-window
// TrackListPanel is unmounted while detached) — through the active tab's context, like the in-window adapter.
// fix-preparse was already confirmed child-side, so it applies directly and we notify.
function onBridgedEvent(aName: string, aPayload: readonly unknown[]): void {
  if (aName !== 'action') return
  applyLanePanelActionToActiveHost(aPayload[0] as LanePanelAction, () => $q.notify({ type: 'positive', message: t('audio.gtrackFixed') }))
}
</script>
