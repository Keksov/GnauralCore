<template>
  <!-- PW5.7c → lane-panel LNP2.3: the DETACHED «Параметры дорожек» adapter (LNP-D14) — the child OS window's content, resolved from
       module.ts panels[] by PanelHostPage. It holds NO gtracks/store/localStorage state of its own (PW-D11: the child is
       a separate JS realm and must not clobber the shared per-file state). It renders whatever snapshot the parent
       pushes over the panel bridge (arriving as the reactive `bridgeState` prop) and forwards every gesture back as a
       serializable LanePanelAction; the parent applies it to the active tab and pushes the updated snapshot back. -->
  <LanePanelView :snapshot="snapshot" @action="onAction" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import LanePanelView from './LanePanelView.vue'
import type { LanePanelAction, LanePanelSnapshot } from '../composables/lane-panel-model'

const props = defineProps<{ bridgeState?: unknown }>()
const emit = defineEmits<{ action: [action: LanePanelAction] }>()

const { t } = useI18n()
const $q = useQuasar()

// Until the first snapshot arrives (child-ready triggers the parent's immediate push), render an empty panel.
// isGnaural=false also keeps the gnaural-only controls hidden during that brief gap.
const EMPTY_SNAPSHOT: LanePanelSnapshot = {
  isGnaural: false, rows: [], voices: [], selection: null, form: null, overallForm: null, allLanesHidden: false,
}
const snapshot = computed<LanePanelSnapshot>(() => (props.bridgeState as LanePanelSnapshot | undefined) ?? EMPTY_SNAPSHOT)

function onAction(aAction: LanePanelAction): void {
  if (aAction.kind === 'fix-preparse') {
    // GT3.7 (owner req. 11 / R6): irreversible — confirm HERE (where the user is) and bridge only the
    // confirmed action; the parent applies it without re-confirming.
    $q.dialog({
      title: t('audio.gtrackFixTitle'),
      message: t('audio.gtrackFixWarning'),
      ok: { label: t('audio.gtrackFix'), color: 'primary' },
      cancel: { label: t('audio.cancel'), flat: true },
      persistent: true,
    }).onOk(() => emit('action', aAction))
    return
  }
  emit('action', aAction)
}
</script>
