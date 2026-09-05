<template>
  <!-- lint-problems-panel LP1.1 (LP-D2/LP-D3): тонкая композиция стандартного хрома PanelWindow
       (@panel) и списка проблем расписания. Хостится в AudioPage рядом с остальными панелями, а не
       внутри TracksPanel: у q-tab-panels нет keep-alive (PW-D10), и панель, захостенная из вкладки,
       не пережила бы её переключение. Состояние диагностик — общий синглтон useSharedGtrackLanes,
       поэтому второй хост не плодит инстансов (как SS-D1).

       Detach выключен ЯВНО (LP-D3): дочернее окно — отдельный JS-realm без модели расписания, и
       наивный ремоунт выглядел бы рабочим, ничего при этом не исправляя (урок SS-D3/PW-D11).
       Проп передаётся явно, а не опускается: отсутствующий type-only boolean Vue приводит к false
       — здесь это совпало бы с нужным значением, но полагаться на совпадение нельзя (PW5.7c). -->
  <PanelWindow
    :state="panel"
    :title="title"
    icon="report_problem"
    :allow-detach="false"
  >
    <LintProblemsPanel />
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import LintProblemsPanel from './LintProblemsPanel.vue'
import { useLintProblemsPanelState } from '../stores/lint-problems-panel'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'

const { t } = useI18n()
const panel = useLintProblemsPanelState()
const gtracks = useSharedGtrackLanes()

// Счётчик в заголовке — то же, что показывал заголовок прежнего флайаута («Проблемы расписания (N)»).
const title = computed<string>(() => `${t('audio.gtrackProblems')} (${gtracks.diagnostics.value.length})`)
</script>
