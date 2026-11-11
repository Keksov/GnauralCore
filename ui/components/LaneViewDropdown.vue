<template>
  <!-- lane-solo-eye (LS-D1/LS-D2, owner 2026-08-14): the lane's visibility eye lives in the track's
       header bar, immediately left of the settings gear, and carries a caret that opens this
       sub-form. TWO glued buttons rather than a `split` q-btn-dropdown: QBtnDropdown's default slot
       IS the menu content, so an AppTooltip put there renders inside the popup instead of on the
       button (see ViewModeDropdown.vue) — and every icon-only control here owes a tooltip.
       LS-D15 (owner 2026-08-14): the form is now the track's WHOLE visibility form — two blocks,
       «Gnaural расписание» (the schedule curves, moved here out of the settings dialog) and
       «Аудио-графики» (the solo wave/spectrum) — each headed by its own checkbox. -->
  <span class="lane-view">
    <q-btn
      dense flat size="xs"
      class="lane-view__eye"
      icon="visibility"
      :aria-label="t('audio.trackHide')"
      @click="emit('hide')"
    >
      <app-tooltip>{{ t('audio.trackHide') }}</app-tooltip>
    </q-btn>
    <q-btn
      dense flat size="xs"
      class="lane-view__caret"
      icon="arrow_drop_down"
      :color="audioActive ? 'primary' : undefined"
      :aria-label="t('audio.gtrackViewMenu')"
    >
      <app-tooltip>{{ t('audio.gtrackViewMenu') }}</app-tooltip>
      <q-menu anchor="bottom right" self="top right">
        <!-- lane-panel LNP2.2 (LNP-D4): содержимое меню — ОДНА форма дорожки LaneForm (та же, что в панели «Дорожки»), в
             варианте 'menu' — прежний состав. Жест формы — действие панели; применяет его хозяин (TracksPanel). -->
        <div class="lane-view__menu">
          <LaneForm :form="form" variant="menu" @action="(a: LanePanelAction) => emit('action', a)" />
        </div>
      </q-menu>
    </q-btn>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import LaneForm from './LaneForm.vue'
import { soloActive } from '../composables/lane-solo-audio'
import type { LaneFormSnapshot, LanePanelAction } from '../composables/lane-panel-model'

const props = defineProps<{
  /** lane-panel LNP2.2: снимок формы этой дорожки (buildLaneFormSnapshot) — всё, что раньше шло отдельными пропсами. */
  form: LaneFormSnapshot
}>()

const emit = defineEmits<{
  (event: 'hide'): void
  /** LNP2.2: любой жест формы — действие панели «Дорожки» (lane-panel-model.ts); применитель — у хозяина. */
  (event: 'action', action: LanePanelAction): void
}>()

const { t } = useI18n()

const audioActive = computed(() => soloActive(props.form.soloMode))
</script>

<style scoped>
/* The two buttons read as ONE control: no gap, and the caret is a narrow strip beside the eye.
   LS4.3 (owner 2026-08-14, req 2: «стрелочка практически не видима»): the pair is a bordered chip
   with a divider before the caret, and both glyphs are drawn at full contrast instead of inheriting
   the bar's dimmed text colour. */
.lane-view {
  align-items: center;
  background: rgba(148, 163, 184, 0.16);
  border: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 4px;
  display: inline-flex;
  flex: 0 0 auto;
  height: 18px;
}
.lane-view:hover {
  background: rgba(148, 163, 184, 0.28);
  border-color: rgba(203, 213, 225, 0.8);
}
.lane-view__eye {
  border-radius: 3px 0 0 3px;
  color: #e2e8f0;
  min-height: 0;
  padding: 0 3px;
}
.lane-view__caret {
  border-left: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 0;
  color: #e2e8f0;
  min-height: 0;
  min-width: 0;
  padding: 0;
}

/* LS-D15 rev 2 (owner 2026-08-15): the band moved back UNDER its checkbox, so the row no longer has
   to fit two controls side by side — 360px is enough for the longest band label («Полоса баланса
   (L/R громкость)») on one line, and the form goes back to being compact. */
.lane-view__menu {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  width: 360px;
}
/* lane-panel LNP2.2: стили блоков формы переехали в LaneForm.vue вместе с разметкой. */
</style>
