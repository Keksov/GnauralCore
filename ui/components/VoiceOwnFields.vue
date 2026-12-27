<template>
  <!-- noise-voice NV4.1 (NV-D1, NV-D22, NV-D24): the switches of the properties only one voice type has — for «Шум» its
       colour, what its movement changes and whether the ears move together. The list is VOICE_OWN_PROPS (NV-D26); a voice
       without such properties shows nothing. One component for the new-voice dialog and the track editor. -->
  <div v-if="shown.length > 0" class="voice-own-fields">
    <div v-for="prop in shown" :key="prop.key" class="voice-own-fields__row">
      <span class="text-caption">
        {{ t(prop.labelKey) }}
        <app-tooltip>{{ t(`${prop.labelKey}Hint`) }}</app-tooltip>
      </span>
      <q-btn-toggle
        :model-value="values[prop.key]"
        class="voice-own-fields__toggle"
        dense unelevated no-caps
        size="sm" padding="2px 8px"
        toggle-color="primary"
        :disable="disable"
        :data-voice-own="prop.key"
        :options="prop.values.map((value) => ({ value, label: t(`${prop.labelKey}_${value}`) }))"
        @update:model-value="(value: string) => emit('change', prop.key, value)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import { VOICE_OWN_PROPS, type VoiceOwnKey, type VoiceOwnValues } from '../composables/noise-voice'

const props = defineProps<{ values: Readonly<VoiceOwnValues>; disable?: boolean }>()
const emit = defineEmits<{ change: [key: VoiceOwnKey, value: string] }>()

const { t } = useI18n()
const shown = computed(() => VOICE_OWN_PROPS.filter(({ key }) => props.values[key] !== undefined))
</script>

<style scoped>
.voice-own-fields {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* The name and its switch on one line; where they do not fit, the switch goes under the name. */
.voice-own-fields__row {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  justify-content: space-between;
}
.voice-own-fields__toggle {
  max-width: 100%;
}
/* The names of the values stand in the journal in the middle of a line, so they are lower case there. */
.voice-own-fields__toggle :deep(.block)::first-letter {
  text-transform: uppercase;
}
</style>
