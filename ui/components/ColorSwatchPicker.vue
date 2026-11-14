<template>
  <!-- LCL-D3 (план lane-color): ОБЩИЙ пикер цвета — свотч + q-color во всплывашке + сброс. Вынесен из VoiceCreateDialog
       (там он появился по WS1.4, req 10: свой пикер приложения, а НЕ <input type="color">, — браузерный рисует хром, на
       который нельзя повесить закрытие). Им пользуются диалог создания голоса, строка «Цвет полосы» формы полосы и точка
       голоса в форме (LCL-D4) — без своих копий.
       `modelValue: null` — «своего цвета нет»: свотч помечен классом `--auto` и закрашен `shownColor` (тем, что видно без
       своего — у полосы цвет её полоски), а без него — значок палитры (у будущего голоса цвета ещё нет, выдумывать нельзя).
       Сброс — только при своём цвете; он выпускает `null`, а что это значит — решает владелец значения.
       `size="sm"` (LCL1.3) — точка в строке списка голосов: кружок 12px, без пунктира, сброс — кнопкой внизу всплывашки
       (после «закрыть»: первая кнопка всплывашки — закрытие, на это опираются сценарии). -->
  <span class="color-swatch-picker" :class="{ 'color-swatch-picker--sm': size === 'sm' }">
    <span
      class="color-swatch"
      :class="{ 'color-swatch--auto': modelValue === null }"
      :style="swatchStyle"
      role="button"
      tabindex="0"
      :data-testid="testid"
      :aria-label="label"
    >
      <q-icon v-if="modelValue === null && !shownColor && size !== 'sm'" name="palette" size="16px" />
      <q-popup-proxy
        anchor="top right" self="top left" :offset="[8, 0]"
        transition-show="scale" transition-hide="scale"
      >
        <div class="color-swatch__popup">
          <div class="row justify-end">
            <q-btn v-close-popup flat round dense icon="close" :aria-label="t('audio.close')" />
          </div>
          <q-color
            :model-value="modelValue ?? shownColor ?? null"
            format-model="hex" no-header-tabs default-view="palette"
            @update:model-value="onPick"
          />
          <div v-if="size === 'sm' && modelValue !== null" class="row justify-end">
            <q-btn
              v-close-popup flat dense no-caps size="sm"
              class="color-swatch__reset"
              icon="format_color_reset"
              :label="resetLabel"
              @click="emit('update:modelValue', null)"
            />
          </div>
        </div>
      </q-popup-proxy>
      <app-tooltip>{{ tip ?? (modelValue ?? resetLabel) }}</app-tooltip>
    </span>
    <q-btn
      v-if="modelValue !== null && size !== 'sm'"
      flat dense round
      class="color-swatch__reset"
      icon="format_color_reset"
      :aria-label="resetLabel"
      @click="emit('update:modelValue', null)"
    >
      <app-tooltip>{{ resetLabel }}</app-tooltip>
    </q-btn>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

const props = withDefaults(defineProps<{
  /** Свой цвет (`#RRGGBB`) или `null` — своего нет. */
  modelValue: string | null
  /** Чем закрасить свотч без своего цвета; нет — значок палитры. */
  shownColor?: string | null
  /** Доступное имя свотча (aria-label). */
  label: string
  /** Подпись сброса (кнопка и её подсказка). */
  resetLabel: string
  /** Подсказка свотча; нет — свой цвет или подпись сброса. */
  tip?: string
  testid?: string
  /** 'sm' — точка в строке списка (LCL1.3). */
  size?: 'md' | 'sm'
}>(), { shownColor: null, tip: undefined, testid: undefined, size: 'md' })

const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>()
const { t } = useI18n()

const swatchStyle = computed(() => {
  const fill = props.modelValue ?? props.shownColor
  return fill ? { background: fill } : undefined
})

function onPick(aValue: string | null): void {
  emit('update:modelValue', aValue === null || aValue === '' ? null : String(aValue))
}
</script>

<style scoped>
.color-swatch-picker {
  align-items: center;
  display: inline-flex;
  gap: 2px;
}

.color-swatch {
  align-items: center;
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(2, 6, 23, 0.5);
  cursor: pointer;
  display: flex;
  height: 28px;
  justify-content: center;
  width: 28px;
}

.color-swatch:hover {
  border-color: rgba(255, 255, 255, 0.85);
}

/* Своего цвета нет: без показанного — пустой свотч (цвет ещё не выбран, показывать выдуманный нельзя); с показанным —
   он, но пунктиром: это цвет «по правилу», а не заданный. */
.color-swatch--auto {
  background: rgba(148, 163, 184, 0.25);
  border-style: dashed;
}

.color-swatch-picker--sm .color-swatch {
  border-style: solid;
  border-width: 1px;
  box-shadow: none;
  height: 12px;
  width: 12px;
}

.color-swatch__popup {
  background: #1e293b;
  border-radius: 6px;
  padding: 2px;
}
</style>
