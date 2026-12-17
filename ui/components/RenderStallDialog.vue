<!--
  score-levels-wait SLW1.6 (SLW-D15, D18; треб. 7 владельца; F-0144) — ЕДИНЫЙ МОДАЛЬНЫЙ ДИАЛОГ ЗАВИСШИХ РЕНДЕРОВ.

  Ставится плагином компонента через Dialog Quasar (`installRenderStallDialog` в plugin.ts), только в главном окне.
  Всё содержимое — из одного состояния (render-stall-state.ts): строка на ключ содержимого, все четыре группы
  диагностики (файл и что за рендер; где застрял движок; повтор и секунды; PID, serial, кадры — выделяемым текстом).
  Есть хоть один `retrying` — «Рендер завис (N)», «Перерисовать всё» и «Остановить всё», диалог не закрывается
  (persistent: Esc и щелчок мимо не действуют, крестика нет). Одни `stopped` — «Остановлено: N», «Запустить снова»,
  «Перерисовать всё», «Закрыть». Строк не осталось — состояние убирает диалог само. Образец — q-dialog persistent
  компонента (pages/AudioPage.vue, окно анализа спектрограммы).
-->
<template>
  <q-dialog
    ref="dialogRef"
    :persistent="view.persistent"
    data-render-stall-dialog
    @hide="onDialogHide"
  >
    <q-card class="render-stall-dialog" :data-render-stall-mode="view.mode">
      <q-card-section class="q-pb-sm">
        <div class="text-h6" data-render-stall-title>{{ title }}</div>
      </q-card-section>
      <q-card-section class="render-stall-dialog__rows q-pt-none">
        <div
          v-for="row in rowTexts"
          :key="row.key"
          class="render-stall-dialog__row"
          :data-render-stall-row="row.key"
          :data-render-stall-state="row.state"
          :data-render-stall-pid="row.pid ?? ''"
        >
          <div class="render-stall-dialog__what">{{ row.text.what }} — {{ row.text.state }}</div>
          <div>{{ row.text.where }}</div>
          <div>{{ row.text.progress }}</div>
          <div class="render-stall-dialog__tech">{{ row.text.tech }}</div>
        </div>
      </q-card-section>
      <q-card-actions align="right">
        <q-btn flat no-caps :label="t('audio.renderStallCopy')" data-render-stall-action="copy" @click="copyDiagnostics" />
        <q-btn v-if="view.redrawAll" flat no-caps :label="t('audio.renderStallRedrawAll')" data-render-stall-action="redraw" @click="renderStallRedrawAll" />
        <q-btn v-if="view.restartAll" flat no-caps color="primary" :label="t('audio.renderStallRestartAll')" data-render-stall-action="restart-all" @click="renderStallRestartAll" />
        <q-btn v-if="view.stopAll" unelevated no-caps color="negative" :label="t('audio.renderStallStopAll')" data-render-stall-action="stop-all" @click="renderStallStopAll" />
        <q-btn v-if="view.close" flat no-caps :label="t('audio.renderStallClose')" data-render-stall-action="close" @click="renderStallClose" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useDialogPluginComponent } from 'quasar'
import { useI18n } from 'vue-i18n'

import {
  renderStallClose,
  renderStallDiagnosticsText,
  renderStallRedrawAll,
  renderStallRestartAll,
  renderStallRowText,
  renderStallRows,
  renderStallStopAll,
  renderStallView,
} from '../composables/render-stall-state'

defineEmits([...useDialogPluginComponent.emits])

const { dialogRef, onDialogHide } = useDialogPluginComponent()
const { t } = useI18n()

const rows = computed(() => renderStallRows())
const view = computed(() => renderStallView(rows.value))
const title = computed(() => (view.value.mode === 'stopped'
  ? t('audio.renderStallTitleStopped', { n: String(view.value.count) })
  : t('audio.renderStallTitleRetrying', { n: String(view.value.count) })))
const rowTexts = computed(() => rows.value.map((aRow) => ({
  key: aRow.key,
  state: aRow.state,
  pid: aRow.pid,
  text: renderStallRowText(aRow, t),
})))

async function copyDiagnostics(): Promise<void> {
  const text = renderStallDiagnosticsText(rows.value, t)
  try {
    await navigator.clipboard.writeText(text)
  } catch (aError) {
    console.error('[render-stall] буфер обмена недоступен', aError)
  }
}
</script>

<style scoped>
.render-stall-dialog {
  min-width: 480px;
  max-width: 760px;
}
.render-stall-dialog__rows {
  max-height: 60vh;
  overflow-y: auto;
}
.render-stall-dialog__row {
  padding: 8px 0;
  border-top: 1px solid rgba(0, 0, 0, 0.12);
  font-size: 13px;
}
.render-stall-dialog__row:first-child {
  border-top: none;
}
.render-stall-dialog__what {
  font-weight: 500;
}
.render-stall-dialog__tech {
  font-family: monospace;
  user-select: text;
  opacity: 0.8;
}
</style>
