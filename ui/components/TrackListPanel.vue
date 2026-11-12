<template>
  <!-- PW5.6c/PW5.7b → lane-panel LNP2.3: the in-window adapter of the «Параметры дорожек» panel (LNP-D14; was «Дорожки») (was «Список треков»). Renders the
       pure LanePanelView from the snapshot of the ACTIVE editor tab (lane-panel-host.ts — the tab's TracksPanel
       registers its build input and its action context) and applies its actions through that same context, the one
       the tab's lane eye menu uses (LNP2.2). Mute, lane removal (with its undo toast) and «Удалить голос» therefore go
       through the tab exactly as from the track bar. The fix-preparse confirm lives here, adapter-side. -->
  <LanePanelView :snapshot="snapshot" @action="onAction" />
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import LanePanelView from './LanePanelView.vue'
import { applyLanePanelActionToActiveHost, useLanePanelSnapshot } from '../composables/lane-panel-host'
import type { LanePanelAction } from '../composables/lane-panel-model'

const { t } = useI18n()
const $q = useQuasar()

const snapshot = useLanePanelSnapshot()

function onAction(aAction: LanePanelAction): void {
  if (aAction.kind === 'fix-preparse') {
    promptFixPreparse(aAction)
    return
  }
  applyLanePanelActionToActiveHost(aAction)
}

// GT3.7 (owner req. 11 / R6): fixing bakes the generator's expansion into concrete points and loses
// the generator node on Save — irreversible, so confirm first.
function promptFixPreparse(aAction: LanePanelAction): void {
  $q.dialog({
    title: t('audio.gtrackFixTitle'),
    message: t('audio.gtrackFixWarning'),
    ok: { label: t('audio.gtrackFix'), color: 'primary' },
    cancel: { label: t('audio.cancel'), flat: true },
    persistent: true,
  }).onOk(() => {
    applyLanePanelActionToActiveHost(aAction, () => $q.notify({ type: 'positive', message: t('audio.gtrackFixed') }))
  })
}
</script>
