<template>
  <!-- pcm-viz PCV3.5 (PCV-D9): the ONE header of the overall graphs that have no channels — the score, the voice levels and
       the stereo map. It used to be spelled out per graph in TracksPanel (two ~40-line copies, a third would have been a
       third); now it is a component of the registry's descriptor. The bar is the lane header's: a grip stripe (reorders the
       block), a fold chevron, the title, an eye that hides the graph (the overall wave/spectrum have channels and gears,
       so they keep their own markup in TracksPanel). The look comes from TracksPanel's `.tracks-panel__gtrack-header*`
       rules (reached through :deep there); the DOM is the one the probes read: the root's classes, data-focus-stop,
       data-block-id and the hide button's own data hook (`hideAttr`: data-score-hide, data-voice-levels-hide, …). -->
  <div
    class="tracks-panel__gtrack-header tracks-panel__overall-header"
    :class="{
      'tracks-panel__gtrack-header--focused': focused,
      'audio-page__track--dragging': dragging,
    }"
    :data-focus-stop="graph.focusStop"
    :data-block-id="graph.blockId"
    @pointerdown="emit('focus-stop')"
  >
    <span
      class="tracks-panel__gtrack-header-stripe tracks-panel__gtrack-header-stripe--grip"
      :style="{ background: stripeColor }"
      :aria-label="t('audio.gtrackReorder')"
      @pointerdown="emit('grip-down', $event)"
    >
      <app-tooltip>{{ t('audio.gtrackReorder') }}</app-tooltip>
    </span>
    <q-btn
      dense flat round size="xs"
      class="tracks-panel__gtrack-fold"
      :icon="folded ? 'chevron_right' : 'expand_more'"
      :aria-label="foldLabel"
      @click="emit('toggle-fold')"
    >
      <app-tooltip>{{ foldLabel }}</app-tooltip>
    </q-btn>
    <span class="tracks-panel__gtrack-header-title">{{ t(graph.labelKey) }}</span>
    <q-btn
      dense flat size="xs"
      class="tracks-panel__gtrack-header-act"
      icon="visibility"
      :aria-label="t('audio.trackHide')"
      v-bind="hideHook"
      @click="emit('hide')"
    >
      <app-tooltip>{{ t('audio.trackHide') }}</app-tooltip>
    </q-btn>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import type { OverallGraphDescriptor } from '../composables/overall-graph-registry'

const props = defineProps<{
  /** The registry entry: the block id, the focus stop and the title key all come from it. */
  graph: OverallGraphDescriptor
  /** The graph's block is the keyboard-focused stop. */
  focused: boolean
  /** The graph's block is being dragged (the block reorder). */
  dragging: boolean
  folded: boolean
  /** The grip stripe's colour — the host's neutral stripe (the lanes' colour is ambiguous for an overall graph). */
  stripeColor: string
  /** The name of the data attribute the hide button carries — the probes' hook (`data-score-hide`, …). */
  hideAttr: string
}>()

const emit = defineEmits<{
  /** A press anywhere on the bar: the host moves the keyboard focus to this graph. */
  (event: 'focus-stop'): void
  /** A press on the grip stripe: the host starts the block-reorder drag. */
  (event: 'grip-down', pointer: PointerEvent): void
  (event: 'toggle-fold'): void
  /** The eye: hide the graph (it returns from the hidden-tracks dropdown). */
  (event: 'hide'): void
}>()

const { t } = useI18n()
const foldLabel = computed(() => (props.folded ? t('audio.gtrackUnfold') : t('audio.gtrackFold')))
const hideHook = computed<Record<string, string>>(() => ({ [props.hideAttr]: '' }))
</script>
