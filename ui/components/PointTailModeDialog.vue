<template>
  <!-- track-editor TE3.4 (owner p. 16, TE-D8): «При удалении спрашивать у пользователя, что делать.
       В этом диалоге предложить радио группу и чекбокс Больше не спрашивать. Этот диалог можно потом
       вызвать через шестерёнку». Paste asks the same question (quiz 1), so the dialog is shared and
       only its title changes. Opened as a settings editor from the gear too — then it just saves. -->
  <q-dialog :model-value="open" @update:model-value="(v: boolean) => { if (!v) emit('cancel') }">
    <q-card class="point-tail-dialog">
      <q-card-section class="text-subtitle2">{{ title }}</q-card-section>
      <q-card-section class="q-pt-none">
        <!-- No `dense` here: it collapses the option rows onto each other (owner, live check). -->
        <q-option-group
          :model-value="mode"
          :options="options"
          type="radio"
          @update:model-value="(v: TailMode) => emit('update:mode', v)"
        />
        <q-checkbox
          :model-value="!ask"
          dense
          class="q-mt-sm"
          :label="t('audio.pointTailDontAsk')"
          @update:model-value="(v: boolean) => emit('update:ask', v !== true)"
        />
      </q-card-section>
      <q-card-actions align="right">
        <q-btn flat no-caps :label="t('audio.exportCancel')" @click="emit('cancel')" />
        <q-btn unelevated no-caps color="primary" :label="confirmLabel" @click="emit('confirm')" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { TailMode } from '../composables/point-table-ops'

const props = defineProps<{
  readonly open: boolean
  readonly mode: TailMode
  readonly ask: boolean
  /** 'delete' | 'paste' | 'settings' — only the wording differs. */
  readonly purpose: 'delete' | 'paste' | 'settings'
}>()
const emit = defineEmits<{
  'update:mode': [mode: TailMode]
  'update:ask': [ask: boolean]
  confirm: []
  cancel: []
}>()

const { t } = useI18n()

const options = computed(() => [
  { label: t('audio.pointTailInPlace'), value: 'in-place' },
  { label: t('audio.pointTailRipple'), value: 'ripple' },
])

const title = computed<string>(() => {
  if (props.purpose === 'delete') return t('audio.pointTailTitleDelete')
  if (props.purpose === 'paste') return t('audio.pointTailTitlePaste')
  return t('audio.pointTailTitleSettings')
})

const confirmLabel = computed<string>(() =>
  props.purpose === 'settings' ? t('audio.pointTailSave') : t('audio.pointTailProceed'),
)
</script>

<style scoped>
.point-tail-dialog {
  min-width: 340px;
}
</style>
