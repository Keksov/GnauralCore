<template>
  <!-- lint-problems-panel LP1.1 (LP-D2): содержимое панели «Проблемы расписания» — тот же список,
       что жил самодельным флайаутом в TracksPanel (GT9.2/GT9.3), только теперь внутри стандартного
       окна @panel. Данные берутся напрямую из общего синглтона useSharedGtrackLanes: диагностики
       живые, релинт идёт на каждую правку модели.
       LP3.3/LP3.4 (LP-D9/LP-D12): кнопка строки открывает диалог вариантов, а скрытые проблемы
       живут под своим тумблером — скрыть можно всё, поэтому обратный путь обязан быть на виду. -->
  <div class="lint-problems__body">
    <div v-if="diagnostics.length === 0 && ignored.length === 0" class="text-caption text-grey q-pa-sm">
      {{ t('audio.gtrackNoProblems') }}
    </div>

    <q-list v-if="diagnostics.length > 0" dense separator>
      <q-item
        v-for="(d, i) in diagnostics"
        :key="`v-${i}`"
        clickable
        @click="navigateToDiagnostic(d)"
      >
        <q-item-section avatar style="min-width: 28px">
          <q-icon
            :name="d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info'"
            :color="d.severity === 'error' ? 'negative' : d.severity === 'warning' ? 'warning' : 'info'"
            size="20px"
          />
        </q-item-section>
        <q-item-section>
          <q-item-label caption class="lint-problems__msg">{{ t(d.messageKey, d.messageParams) }}</q-item-label>
        </q-item-section>
        <!-- LP3.3 (LP-D9): подпись говорит, что случится по клику — «Исправить…» у правил с
             автофиксом, «Скрыть…» у остальных. Так видно прямо в списке, что чинится само. -->
        <q-item-section side>
          <q-btn
            dense flat no-caps size="sm"
            :color="isDiagFixable(d) ? 'primary' : 'grey'"
            :label="isDiagFixable(d) ? t('audio.gtrackDiagFixOpen') : t('audio.gtrackDiagHideOpen')"
            @click.stop="openDialog(d)"
          />
        </q-item-section>
      </q-item>
    </q-list>

    <!-- LP3.4 (LP-D12): скрытое не исчезает бесследно — иначе, спрятав последнюю проблему,
         пользователь теряет дорогу назад. -->
    <q-expansion-item
      v-if="ignored.length > 0"
      v-model="showHidden"
      dense
      icon="visibility_off"
      :label="t('audio.gtrackDiagShowHidden', { n: ignored.length })"
      class="lint-problems__hidden"
    >
      <q-list dense separator>
        <q-item v-for="(d, i) in ignored" :key="`h-${i}`">
          <q-item-section>
            <q-item-label caption class="lint-problems__msg text-grey">{{ t(d.messageKey, d.messageParams) }}</q-item-label>
          </q-item-section>
          <q-item-section side>
            <q-btn dense flat no-caps size="sm" color="primary" :label="t('audio.gtrackDiagUnignore')" @click="unignore(d)" />
          </q-item-section>
        </q-item>
      </q-list>
    </q-expansion-item>

    <lint-fix-dialog :diagnostic="dialogFor" @close="dialogFor = null" @choose="applyChoice" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import LintFixDialog, { type LintFixChoice } from './LintFixDialog.vue'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import type { GTrackDiagnostic } from '../composables/gtrack-lint'

const { t } = useI18n()
const $q = useQuasar()
const gtracks = useSharedGtrackLanes()

const diagnostics = computed<GTrackDiagnostic[]>(() => gtracks.diagnostics.value)
const ignored = computed<GTrackDiagnostic[]>(() => gtracks.ignoredDiagnostics.value)
const showHidden = ref(false)
const dialogFor = ref<GTrackDiagnostic | null>(null)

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

// GT9.3 (owner req. 42, GT-D21): the fixable rules. LP2.2 added zero-run — оно единственное
// адресуется не голосом, а КОНКРЕТНЫМ местом: правило срабатывает у голоса по нескольку раз,
// поэтому фикс получает pointIndex диагностики (у неё это индекс первой точки кластера).
function isDiagFixable(d: GTrackDiagnostic): boolean {
  if (d.rule === 'zero-run') return d.pointIndex !== null
  return d.rule === 'end-click' || d.rule === 'loop-click'
}

function openDialog(d: GTrackDiagnostic): void {
  dialogFor.value = d
}

/**
 * LP3.3: применяет выбор. Фиксы идут через модель — значит попадают в журнал отмены и оседают в
 * файле только по Ctrl+S (GT9.3). Скрытие правкой модели НЕ является: оно ложится в секцию проекта
 * сразу и в отмену не пишется, поэтому и уведомление у него своё — с подсказкой, где путь назад.
 */
function applyChoice(choice: LintFixChoice): void {
  const d = dialogFor.value
  dialogFor.value = null
  if (d === null) return

  if (choice === 'ignore') {
    gtracks.ignoreDiagnostic(d)
    $q.notify({ type: 'info', message: t('audio.gtrackDiagIgnored') })
    return
  }

  const ok = choice === 'end-fade' ? gtracks.fixEndClick(d.voiceId)
    : choice === 'end-to-start' ? gtracks.fixLoopClick(d.voiceId)
      : choice === 'start-to-end' ? gtracks.fixLoopClickReverse(d.voiceId)
        : choice === 'collapse-run' && d.pointIndex !== null ? gtracks.fixZeroRun(d.voiceId, d.pointIndex)
          : false
  $q.notify(ok
    ? { type: 'positive', message: t('audio.gtrackDiagFixed') }
    : { type: 'negative', message: t('audio.gtrackDiagFixFailed') })
}

function unignore(d: GTrackDiagnostic): void {
  gtracks.unignoreDiagnostic(d.voiceId, d.rule)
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

.lint-problems__hidden {
  border-top: 1px solid rgba(148, 163, 184, 0.18);
}
</style>
