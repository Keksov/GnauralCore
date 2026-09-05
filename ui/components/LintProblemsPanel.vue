<template>
  <!-- lint-problems-panel LP1.1 (LP-D2): содержимое панели «Проблемы расписания» — тот же список,
       что жил самодельным флайаутом в TracksPanel (GT9.2/GT9.3), только теперь внутри стандартного
       окна @panel. Данные берутся напрямую из общего синглтона useSharedGtrackLanes: диагностики
       живые, релинт идёт на каждую правку модели. -->
  <div class="lint-problems__body">
    <div v-if="diagnostics.length === 0" class="text-caption text-grey q-pa-sm">
      {{ t('audio.gtrackNoProblems') }}
    </div>
    <q-list v-else dense separator>
      <q-item
        v-for="(d, i) in diagnostics"
        :key="i"
        clickable
        @click="navigateToDiagnostic(d)"
      >
        <q-item-section avatar style="min-width: 28px">
          <q-icon
            :name="d.severity === 'error' ? 'error' : 'warning'"
            :color="d.severity === 'error' ? 'negative' : 'warning'"
            size="20px"
          />
        </q-item-section>
        <q-item-section>
          <q-item-label caption class="lint-problems__msg">{{ t(d.messageKey, d.messageParams) }}</q-item-label>
        </q-item-section>
        <!-- GT9.3: one-click auto-fix for the fixable rules (undoable; Ctrl+S to persist). -->
        <q-item-section side v-if="isDiagFixable(d)">
          <q-btn dense flat no-caps size="sm" color="primary" :label="t('audio.gtrackDiagFix')" @click.stop="fixDiagnostic(d)" />
        </q-item-section>
      </q-item>
    </q-list>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import type { GTrackDiagnostic } from '../composables/gtrack-lint'

const { t } = useI18n()
const $q = useQuasar()
const gtracks = useSharedGtrackLanes()

const diagnostics = computed<GTrackDiagnostic[]>(() => gtracks.diagnostics.value)

/**
 * GT9.2: клик по проблеме наводит на её точку.
 *
 * LP1.2 (LP-D4, бывший BK3): панель при этом НЕ закрывается. Прежняя версия делала
 * `diagnosticsOpen.value = false` последней строкой, и починка нескольких проблем подряд требовала
 * открывать список заново с каждого клика. Здесь закрывать нечего в принципе: видимостью владеет
 * состояние окна @panel, а не эта функция.
 */
function navigateToDiagnostic(d: GTrackDiagnostic): void {
  const lane = gtracks.visibleLanes.value.find((l) => l.voiceIds.includes(d.voiceId))
  if (lane === undefined) {
    // The voice has no visible lane (e.g. an audiofile/noise voice not shown) — point the user there.
    $q.notify({ type: 'info', message: t('audio.gtrackProblemVoiceHidden') })
    return
  }
  // PM2.1 (PM-D6): navigating to a diagnostic used to switch the lane into the point-edit mode first;
  // the mode is gone and vertices are always selectable, so it just selects the offending point.
  if (d.pointIndex !== null) {
    gtracks.selectPoint(lane.id, { voiceId: d.voiceId, pointIndex: d.pointIndex })
    gtracks.clearMultiSelection()
  }
}

// GT9.3 (owner req. 42, GT-D21): confirmed one-click fixes for the fixable diagnostics. The explicit
// button + full undo + the separate Ctrl+S Save are the safeguards (nothing persists until Save).
// LP2.2 (LP-D7): к чинибельным добавился zero-run — кластер «нулевых» сегментов. Он единственный
// адресуется не голосом, а КОНКРЕТНЫМ местом: правило срабатывает у голоса по нескольку раз,
// поэтому фикс получает pointIndex диагностики (у неё это индекс первой точки кластера).
function isDiagFixable(d: GTrackDiagnostic): boolean {
  if (d.rule === 'zero-run') return d.pointIndex !== null
  return d.rule === 'end-click' || d.rule === 'loop-click'
}
function fixDiagnostic(d: GTrackDiagnostic): void {
  const ok = d.rule === 'end-click' ? gtracks.fixEndClick(d.voiceId)
    : d.rule === 'loop-click' ? gtracks.fixLoopClick(d.voiceId)
    : d.rule === 'zero-run' && d.pointIndex !== null ? gtracks.fixZeroRun(d.voiceId, d.pointIndex)
    : false
  $q.notify(ok
    ? { type: 'positive', message: t('audio.gtrackDiagFixed') }
    : { type: 'negative', message: t('audio.gtrackDiagFixFailed') })
}
</script>

<style scoped lang="scss">
.lint-problems__body {
  flex: 1 1 auto;
  overflow: auto;
  min-width: 240px;
}

/* Сообщения линта длинные (имя голоса + числа) — переносим, а не режем. */
.lint-problems__msg {
  white-space: normal;
}
</style>
