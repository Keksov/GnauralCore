<template>
  <!-- JF6.4 (owner 2026-08-03): «Свойства расписания» — the document's own properties, which the
       editor had no home for until now. The same PanelWindow chrome as every other panel here.
       Detach is off: the panel writes to the shared gtracks singleton, which a detached window
       would not have (the *Remote adapter pattern is only worth it for panels that earn it). -->
  <PanelWindow
    :state="panel"
    :title="t('audio.schedulePropsTitle')"
    icon="tune"
    :allow-detach="false"
  >
    <div class="schedule-props__body">
      <div v-if="meta === null" class="text-body2 text-grey-7">{{ t('audio.schedulePropsNoFile') }}</div>
      <template v-else>
        <!-- Every field writes on change, exactly like the rest of the editor since JF3.4/JF3.5:
             no «Применить», no autosave switch — the edit goes to the journal and the file. -->
        <q-input
          dense outlined
          :model-value="meta.title"
          :label="t('audio.schedulePropsName')"
          @update:model-value="(v) => patch({ title: String(v ?? '') })"
        />
        <q-input
          dense outlined class="q-mt-sm"
          :model-value="meta.author"
          :label="t('audio.schedulePropsAuthor')"
          @update:model-value="(v) => patch({ author: String(v ?? '') })"
        />
        <q-input
          dense outlined class="q-mt-sm"
          type="textarea"
          autogrow
          :model-value="meta.description"
          :label="t('audio.schedulePropsDescription')"
          @update:model-value="(v) => patch({ description: String(v ?? '') })"
        />
        <div class="row q-col-gutter-sm q-mt-xs">
          <div class="col">
            <q-input
              dense outlined
              type="number" min="1" step="1"
              :model-value="meta.loopCount"
              :label="t('audio.schedulePropsLoops')"
              @update:model-value="(v) => patch({ loopCount: Math.max(1, Math.round(Number(v) || 1)) })"
            />
          </div>
          <div class="col">
            <q-input
              dense outlined readonly
              :model-value="durationLabel"
              :label="t('audio.schedulePropsDuration')"
              :hint="t('audio.schedulePropsDurationHint')"
            />
          </div>
        </div>
        <!-- JF-D16 + owner 2026-08-04 («Поля "Повторов" и "Циклическое расписание" должны находиться
             рядом»): both answer the same question — how the schedule REPEATS — so the flag sits
             directly under the loop count, with nothing between them. -->
        <q-toggle
          class="q-mt-xs"
          dense
          data-testid="schedule-props-cyclic"
          :model-value="meta.cyclic"
          :label="t('audio.menuCyclicSchedule')"
          @update:model-value="(v: boolean) => patch({ cyclic: v })"
        />
        <div class="text-caption text-grey-7 q-mt-xs">{{ t('audio.schedulePropsCyclicHint') }}</div>
        <div class="row q-col-gutter-sm q-mt-sm">
          <div class="col">
            <q-input
              dense outlined
              type="number" min="0" max="1" step="0.01"
              :model-value="meta.overallVolL"
              :label="t('audio.schedulePropsVolL')"
              @update:model-value="(v) => patch({ overallVolL: clamp01(Number(v)) })"
            />
          </div>
          <div class="col">
            <q-input
              dense outlined
              type="number" min="0" max="1" step="0.01"
              :model-value="meta.overallVolR"
              :label="t('audio.schedulePropsVolR')"
              @update:model-value="(v) => patch({ overallVolR: clamp01(Number(v)) })"
            />
          </div>
        </div>
        <q-toggle
          class="q-mt-sm"
          dense
          :model-value="meta.stereoSwap"
          :label="t('audio.schedulePropsStereoSwap')"
          @update:model-value="(v: boolean) => patch({ stereoSwap: v })"
        />
      </template>
    </div>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import { useSchedulePropsPanelState } from '../stores/schedule-props-panel'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import type { GTrackScheduleMeta } from '../composables/gtrack-model'
import { formatTime } from '../composables/time-format'

const { t } = useI18n()
const panel = useSchedulePropsPanelState()
const gtracks = useSharedGtrackLanes()

const meta = computed(() => gtracks.scheduleMeta.value)
// JF7.6: the duration is DERIVED from the points, so it is shown and never typed.
const durationLabel = computed(() => formatTime(gtracks.durationSec.value, 'hms'))

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

function patch(aPatch: Partial<GTrackScheduleMeta>): void {
  gtracks.setScheduleMeta(aPatch)
}
</script>

<style scoped lang="scss">
.schedule-props__body {
  padding: 12px;
  min-width: 260px;
}
</style>
