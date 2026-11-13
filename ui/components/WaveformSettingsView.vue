<template>
  <!-- lane-panel LNP4.1 (LNP-D8, LNP-D9): ЧИСТАЯ форма «Параметры волны» — снимок → действие (PW-D11), по образцу
       SpectrogramOverridesView. Выделена из q-dialog TracksPanel без изменения поведения (WS1.1/WS1.4 — две панели:
       слева область каналов, справа настройки области; VS2.5 — моно-режим соло-волны полосы). Область — состояние
       вида (`v-model:scope`, без привязки — своя); значения и их запись — у хозяина (waveform-form-model.ts). Классы —
       прежние классы диалога: на них держатся сценарии. Корень — div, контракт только объявленный (F-0039/F-0051). -->
  <div class="tracks-panel__wf-settings-body row no-wrap">
    <q-list class="tracks-panel__wf-settings-nav">
      <q-item
        v-for="item in scopeItems"
        :key="String(item.scope)"
        clickable
        :disable="item.disable"
        :active="scope === item.scope"
        active-class="tracks-panel__wf-settings-nav--active"
        @click="selectScope(item)"
      >
        <q-item-section>{{ t(item.labelKey) }}</q-item-section>
      </q-item>
    </q-list>
    <q-separator vertical />
    <div class="tracks-panel__wf-settings-content">
      <q-card-section class="q-gutter-md">
        <!-- owner req 6: переключатель связи живёт НА форме «Оба канала»; пока он включён, пункты каналов заперты.
             У моно его нет — применять не к чему (WS-D4). -->
        <q-toggle
          v-if="snapshot.stereo && scope === 'both'"
          :model-value="snapshot.linkChannels"
          dense
          :label="t('audio.waveformApplyBoth')"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-link', value: v })"
        />
        <div class="row items-center justify-between no-wrap">
          <span class="text-body2">{{ t('audio.waveformColor') }}</span>
          <!-- WS1.4 (owner req 10): свой пикер приложения, не <input type="color"> (у браузерного нет «Закрыть»). -->
          <div
            class="tracks-panel__color-swatch"
            :class="{ disabled: controlsDisabled }"
            :style="{ background: style.color }"
            role="button"
            :tabindex="controlsDisabled ? -1 : 0"
            :aria-label="t('audio.waveformColor')"
          >
            <q-popup-proxy
              v-if="!controlsDisabled"
              anchor="top right" self="top left" :offset="[8, 0]"
              transition-show="scale" transition-hide="scale"
            >
              <div class="tracks-panel__color-popup">
                <div class="row justify-end">
                  <q-btn flat round dense icon="close" v-close-popup :aria-label="t('audio.close')" />
                </div>
                <q-color
                  :model-value="style.color"
                  format-model="hex" no-header-tabs default-view="palette"
                  @update:model-value="(v: string | null) => emit('action', { kind: 'set-color', scope, value: String(v ?? style.color) })"
                />
              </div>
            </q-popup-proxy>
          </div>
        </div>
        <div class="row items-center justify-between no-wrap">
          <span class="text-body2">{{ t('audio.waveformScale') }}</span>
          <q-btn-toggle
            :model-value="style.scale"
            dense unelevated no-caps
            :disable="controlsDisabled"
            toggle-color="primary"
            :options="SCALE_OPTIONS"
            @update:model-value="(v: WaveformScale) => emit('action', { kind: 'set-scale', scope, value: v })"
          />
        </div>
        <!-- VS2.5: у полосы прозрачность важна всегда — она задаёт подложку «Под кривыми». -->
        <div v-if="snapshot.opacityShown">
          <div class="text-body2 q-mb-xs">{{ t('audio.waveformOpacity') }}: {{ Math.round(style.opacity * 100) }}%</div>
          <q-slider
            :model-value="style.opacity"
            :min="0.1" :max="1" :step="0.05"
            dense
            :disable="controlsDisabled"
            @update:model-value="(v: number | null) => emit('action', { kind: 'set-opacity', scope, value: v ?? style.opacity })"
          />
        </div>
      </q-card-section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import {
  coerceWaveformScope,
  scopeControlsDisabled,
  styleForScope,
  waveformScopeItems,
  type WaveformFormAction,
  type WaveformFormSnapshot,
  type WaveformScale,
  type WaveformScope,
  type WaveformScopeItem,
} from '../composables/waveform-form-model'

const props = defineProps<{ snapshot: WaveformFormSnapshot }>()
const emit = defineEmits<{ action: [action: WaveformFormAction] }>()
/** Активная область. Хозяин задаёт её при открытии (шестерёнка канала — свой канал, WS-D5); без привязки — своя. */
const scope = defineModel<WaveformScope>('scope', { default: 'both' })

const { t } = useI18n()

const SCALE_OPTIONS = [{ label: 'lin', value: 'linear' }, { label: 'dB', value: 'db' }]

const scopeItems = computed(() => waveformScopeItems(props.snapshot))
const style = computed(() => styleForScope(props.snapshot, scope.value))
const controlsDisabled = computed(() => scopeControlsDisabled(props.snapshot, scope.value))

// Свой guard: QItem с :disable гасит свой клик, но fallthrough @click всё равно доходит до корня (inheritAttrs не
// выключен), а `.disabled` Quasar меняет только вид — без проверки запертый пункт открывался бы (owner req 6).
function selectScope(aItem: WaveformScopeItem): void {
  if (aItem.disable) return
  scope.value = aItem.scope
}

// R4: файл стал моно или связь заперла каналы (в т. ч. из другого окна) — область назад на «Оба канала».
watch(
  () => [props.snapshot.stereo, props.snapshot.linkChannels, scope.value] as const,
  () => {
    const next = coerceWaveformScope(props.snapshot, scope.value)
    if (next !== scope.value) scope.value = next
  },
  { immediate: true },
)
</script>

<style scoped>
.tracks-panel__wf-settings-body {
  min-height: 220px;
  overflow: hidden;
}
.tracks-panel__wf-settings-nav {
  flex: 0 0 160px;
  overflow: auto;
  padding: 4px 0;
}
.tracks-panel__wf-settings-nav--active {
  background: rgba(25, 118, 210, 0.12);
  color: var(--q-primary);
  font-weight: 600;
}
.tracks-panel__wf-settings-content {
  flex: 1 1 auto;
  min-width: 0;
  overflow: auto;
}
/* GT10.20 (owner req. 69): круглый образец цвета, открывающий пикер. */
.tracks-panel__color-swatch {
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(2, 6, 23, 0.5);
  cursor: pointer;
  height: 28px;
  width: 28px;
}
.tracks-panel__color-swatch:hover {
  border-color: rgba(255, 255, 255, 0.85);
}
.tracks-panel__color-popup {
  background: #1e293b;
  border-radius: 6px;
  padding: 2px;
}
</style>
