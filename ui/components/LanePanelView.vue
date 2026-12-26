<template>
  <!-- lane-panel LNP2.3 (LNP-D1, LNP-D2, LNP-D3, LNP-D10, LNP-D13): панель «Параметры дорожек» (имя — LNP-D14) — мастер-деталь, ЧИСТЫЙ вид
       (PW-D11, LNP-D8). Рисует один снимок (lane-panel-model.ts) и шлёт по действию на жест; своего состояния gtracks у
       неё нет — в окне её кормит TrackListPanel, в отсоединённом окне TrackListRemote (снимок по мосту).
       Слева два раздела (LNP-D20, п. 13): «Полосы» — строка на каждую полосу трекбара в порядке стека (скрытые приглушены
       на своих местах, общие графики документа тоже строки), подпись «Голос: режим + режим» — что на ней нарисовано, у
       строки только глаз; «Голоса» — свойства голоса (звук, микс), у голоса без полосы «+ полоса». Справа — форма
       выбранной полосы (LaneForm, вариант 'panel'); без формы правой области нет вовсе, список на всю панель (LNP-D17).
       Корень — div, контракт только объявленный (F-0039/F-0051). -->
  <div class="lane-panel" data-lane-panel>
    <div v-if="snapshot.isGnaural" class="lane-panel__head">
      <!-- LNP-D10: пресеты раскладки — одно меню; семантика прежняя. -->
      <q-btn-dropdown
        dense flat no-caps size="sm"
        class="lane-panel__layout"
        icon="view_quilt"
        :label="t('audio.lanePanelLayout')"
      >
        <q-list dense style="min-width: 260px">
          <q-item v-for="preset in presets" :key="preset.kind" clickable v-close-popup :data-lane-panel-preset="preset.kind" @click="emit('action', preset.action)">
            <q-item-section avatar style="min-width: 28px"><q-icon :name="preset.icon" size="18px" /></q-item-section>
            <q-item-section>{{ preset.label }}</q-item-section>
          </q-item>
          <q-separator />
          <q-item-label header class="lane-panel__menu-header">{{ t('audio.gtrackAllInMode') }}</q-item-label>
          <q-item
            v-for="mode in allModes"
            :key="mode"
            clickable v-close-popup
            :data-lane-panel-all-mode="mode"
            @click="emit('action', { kind: 'set-all-mode', mode })"
          >
            <q-item-section>{{ t(`audio.gtrackMode_${mode}`) }}</q-item-section>
          </q-item>
        </q-list>
      </q-btn-dropdown>
    </div>
    <div class="lane-panel__body" :class="{ 'lane-panel__body--list-only': !hasDetail }">
      <div class="lane-panel__list">
        <div v-if="snapshot.isGnaural" class="lane-panel__group" data-lane-panel-section="strips">{{ t('audio.lanePanelStrips') }}</div>
        <!-- LNP3.7 (LNP-D20, владелец п. 13): строка = ровно одна полоса трекбара; совмещённые на ней режимы видны в подписи.
             Звук и микс — свойства голоса, они в разделе «Голоса» ниже, не здесь. -->
        <div
          v-for="row in snapshot.rows"
          :key="row.blockId"
          class="lane-panel__row"
          :class="{ 'lane-panel__row--selected': isSelected(row), 'lane-panel__row--hidden': row.hidden }"
          :data-lane-panel-row="row.blockId"
          role="button"
          tabindex="0"
          @click="select(row)"
          @keydown.enter="select(row)"
        >
          <span class="lane-panel__stripe" :style="{ background: row.kind === 'lane' && row.accentColor !== null ? row.accentColor : 'transparent' }" />
          <span class="lane-panel__label ellipsis" :title="rowLabel(row)">{{ rowParts(row).main }}<span v-if="rowParts(row).modes !== ''" class="lane-panel__label-modes">: {{ rowParts(row).modes }}</span></span>
          <q-btn
            dense flat round size="xs"
            class="lane-panel__row-eye"
            :icon="row.hidden ? 'visibility_off' : 'visibility'"
            :color="row.hidden ? 'grey-7' : undefined"
            :aria-label="row.hidden ? t('audio.trackShow') : t('audio.trackHide')"
            @click.stop="toggleHidden(row)"
          >
            <app-tooltip>{{ row.hidden ? t('audio.trackShow') : t('audio.trackHide') }}</app-tooltip>
          </q-btn>
        </div>
        <template v-if="snapshot.voices.length > 0">
          <div class="lane-panel__group" data-lane-panel-section="voices">{{ t('audio.lanePanelVoices') }}</div>
          <div
            v-for="v in snapshot.voices"
            :key="v.voiceId"
            class="lane-panel__voice"
            :class="{ 'lane-panel__voice--muted': v.muted }"
            :data-lane-panel-voice="v.voiceId"
            :data-lane-panel-orphan="v.laneCount === 0 ? v.voiceId : undefined"
          >
            <span class="lane-panel__dot" :style="{ background: v.dotColor }" />
            <span class="lane-panel__label ellipsis" :title="v.label">{{ v.label }}</span>
            <q-btn
              v-if="v.laneCount === 0"
              dense flat no-caps size="sm"
              class="lane-panel__add-lane"
              icon="add"
              :label="t('audio.lanePanelAddLane')"
              @click="emit('action', { kind: 'add-lane-for-voice', voiceId: v.voiceId })"
            />
            <q-btn
              dense flat round size="xs"
              class="lane-panel__voice-mute"
              :icon="v.muted ? 'volume_off' : 'volume_up'"
              :color="v.muted ? 'grey-7' : undefined"
              :aria-label="v.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute')"
              @click="emit('action', { kind: 'set-voice-muted', voiceId: v.voiceId, muted: !v.muted })"
            >
              <app-tooltip>{{ v.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute') }}</app-tooltip>
            </q-btn>
            <q-btn
              dense flat round size="xs"
              class="lane-panel__voice-mix"
              icon="graphic_eq"
              :color="v.inMix ? undefined : 'grey-7'"
              :aria-label="v.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude')"
              @click="emit('action', { kind: 'set-voice-in-mix', voiceId: v.voiceId, inMix: !v.inMix })"
            >
              <app-tooltip>{{ v.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude') }}</app-tooltip>
            </q-btn>
          </div>
        </template>
      </div>
      <!-- LNP3.4 (LNP-D17, владелец п. 10: «по умолчанию вообще не отображать эту область. Показывать только тогда,
           когда выбрана реальная дорожка»): заглушки «Выберите дорожку слева…» больше нет — в узкой панели «слева»
           было неправдой. У общих графиков форма — только у волны и спектра (LNP4.2). -->
      <!-- LNP4.2 (LNP-D9, LNP-D17): у строк «Общая волна» / «Общий спектр» справа их СУЩЕСТВУЮЩИЕ формы — те же чистые
           виды, что в диалоге волны и в «Параметрах» спектра; жест формы уходит обёрнутым действием панели. -->
      <div v-if="hasDetail" class="lane-panel__detail" data-lane-panel-detail>
        <LaneForm v-if="snapshot.form !== null" :form="snapshot.form" @action="(a: LanePanelAction) => emit('action', a)" />
        <div v-else-if="snapshot.overallForm?.kind === 'wave'" data-lane-panel-overall-form="wave">
          <WaveformSettingsView
            :snapshot="snapshot.overallForm.snapshot"
            @action="(a: WaveformFormAction) => emit('action', { kind: 'waveform-form', action: a })"
          />
        </div>
        <div v-else-if="snapshot.overallForm?.kind === 'spectrum'" data-lane-panel-overall-form="spectrum">
          <SpectrogramOverridesView
            :snapshot="snapshot.overallForm.snapshot"
            @action="(a: OverridesAction) => emit('action', { kind: 'spectrum-form', action: a })"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import LaneForm from './LaneForm.vue'
import WaveformSettingsView from './WaveformSettingsView.vue'
import type { WaveformFormAction } from '../composables/waveform-form-model'
import type { OverridesAction } from '../composables/overall-spectrum-overrides-model'
import { offeredModes } from '../composables/gtrack-render'
import type { LanePanelAction, LanePanelRow, LanePanelSnapshot } from '../composables/lane-panel-model'

const props = defineProps<{ snapshot: LanePanelSnapshot }>()
const emit = defineEmits<{ action: [action: LanePanelAction] }>()

const { t } = useI18n()

// Форма спектра тянет весь набор полей спектрограммы — лениво, как её держит SpectrumSettingsDialog.
const SpectrogramOverridesView = defineAsyncComponent(() => import('./SpectrogramOverridesView.vue'))

/** LNP-D17 + LNP4.2: правая область — только когда у выбранной строки есть форма. */
const hasDetail = computed(() => props.snapshot.form !== null || props.snapshot.overallForm !== null)

// PCV-D15: «Клипы» — режим только PCM-дорожки, в «Все в типе…» его нет (превратил бы тональные дорожки в пустые графики).
const allModes = computed(() => offeredModes({ pcm: false, sam: false }))
const presets = computed(() => [
  { kind: 'merge-all', icon: 'call_merge', label: t('audio.gtrackMergeAll'), action: { kind: 'merge-all' } as LanePanelAction },
  { kind: 'spread-all', icon: 'call_split', label: t('audio.gtrackSpreadAll'), action: { kind: 'spread-all' } as LanePanelAction },
  { kind: 'show-all-modes', icon: 'grid_view', label: t('audio.gtrackAllModes'), action: { kind: 'show-all-modes' } as LanePanelAction },
  { kind: 'show-all-modes-stacked', icon: 'view_agenda', label: t('audio.gtrackAllModesStacked'), action: { kind: 'show-all-modes-stacked' } as LanePanelAction },
  {
    kind: 'set-all-hidden',
    icon: props.snapshot.allLanesHidden ? 'visibility' : 'visibility_off',
    label: props.snapshot.allLanesHidden ? t('audio.gtrackShowAll') : t('audio.gtrackHideAll'),
    action: { kind: 'set-all-hidden', hidden: !props.snapshot.allLanesHidden } as LanePanelAction,
  },
])

/**
 * Подпись строки полосы (LNP-D20): голоса, затем после двоеточия режимы через «+» — что на полосе нарисовано. Совмещённые
 * на одной полосе режимы так видны сразу; у общего графика — его имя.
 */
function rowParts(aRow: LanePanelRow): { main: string; modes: string } {
  if (aRow.kind === 'overall') return { main: t(aRow.labelKey), modes: '' }
  return {
    main: aRow.voiceNames.length === 0 ? t('audio.gtrackNoVoices') : aRow.voiceNames.join(', '),
    modes: aRow.modes.map((aMode) => t(`audio.gtrackMode_${aMode}`)).join(' + '),
  }
}

function rowLabel(aRow: LanePanelRow): string {
  const parts = rowParts(aRow)
  return parts.modes === '' ? parts.main : `${parts.main}: ${parts.modes}`
}

function isSelected(aRow: LanePanelRow): boolean {
  const selection = props.snapshot.selection
  if (selection === null) return false
  return selection.kind === 'lane'
    ? aRow.kind === 'lane' && aRow.laneId === selection.laneId
    : aRow.kind === 'overall' && aRow.graphId === selection.graphId
}

function select(aRow: LanePanelRow): void {
  emit('action', {
    kind: 'select',
    selection: aRow.kind === 'lane' ? { kind: 'lane', laneId: aRow.laneId } : { kind: 'overall', graphId: aRow.graphId },
  })
}

function toggleHidden(aRow: LanePanelRow): void {
  if (aRow.kind === 'lane') emit('action', { kind: 'set-lane-hidden', laneId: aRow.laneId, hidden: !aRow.hidden })
  else emit('action', { kind: 'set-overall-hidden', graphId: aRow.graphId, hidden: !aRow.hidden })
}

</script>

<style scoped>
/* LNP3.3 (LNP-D15): порог раскладки — ширина САМОЙ панели (она бывает пристыкована сбоку), отсюда контейнер. */
.lane-panel {
  container-name: lane-panel;
  container-type: inline-size;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.lane-panel__head {
  align-items: center;
  border-bottom: 1px solid rgba(148, 163, 184, 0.25);
  display: flex;
  padding: 4px 8px;
}
.lane-panel__menu-header {
  padding-bottom: 2px;
  padding-top: 6px;
}
/* LNP3.3 (LNP-D15, владелец п. 9: «Блок управления параметрами дорожки сейчас отображается в самом низу списка. При
   большом числе дорожек его не видно»): тело панели целиком НЕ прокручивается — у каждой колонки своя прокрутка.
   Широкая панель — две колонки рядом; узкая — список сверху, не выше 40% высоты, форма под ним всегда на экране. */
.lane-panel__body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.lane-panel__list {
  border-right: 1px solid rgba(148, 163, 184, 0.2);
  display: flex;
  flex: 1 1 240px;
  flex-direction: column;
  gap: 1px;
  max-width: 420px;
  min-height: 0;
  min-width: 220px;
  overflow-y: auto;
  padding: 6px;
}
.lane-panel__list > * {
  flex-shrink: 0;
}
.lane-panel__detail {
  flex: 1 1 340px;
  min-height: 0;
  min-width: 300px;
  overflow-y: auto;
  padding: 8px;
}
/* LNP-D17: без формы список занимает всю панель — ни ограничения ширины колонки, ни разделителя. */
.lane-panel__body--list-only > .lane-panel__list {
  border-right: none;
  max-width: none;
}
@container lane-panel (max-width: 560px) {
  .lane-panel__body {
    flex-direction: column;
  }
  .lane-panel__list {
    border-bottom: 1px solid rgba(148, 163, 184, 0.2);
    border-right: none;
    flex: 0 1 auto;
    max-height: 40%;
    max-width: none;
    min-width: 0;
  }
  .lane-panel__body--list-only > .lane-panel__list {
    border-bottom: none;
    flex: 1 1 auto;
    max-height: none;
  }
  .lane-panel__detail {
    flex: 1 1 auto;
    min-width: 0;
  }
}
.lane-panel__row {
  align-items: center;
  border-radius: 4px;
  cursor: pointer;
  display: flex;
  gap: 4px;
  min-height: 26px;
  padding: 1px 4px 1px 0;
}
.lane-panel__row:hover {
  background: rgba(148, 163, 184, 0.12);
}
.lane-panel__row--selected {
  background: rgba(59, 130, 246, 0.22);
}
.lane-panel__row--hidden .lane-panel__label {
  opacity: 0.5;
}
.lane-panel__stripe {
  align-self: stretch;
  border-radius: 2px;
  flex: 0 0 4px;
}
.lane-panel__label {
  flex: 1 1 auto;
  font-size: 12px;
  min-width: 0;
}
.lane-panel__group {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  margin: 10px 0 2px;
  opacity: 0.75;
  text-transform: uppercase;
}
.lane-panel__group:first-child {
  margin-top: 2px;
}
.lane-panel__voice {
  align-items: center;
  display: flex;
  gap: 6px;
  min-height: 26px;
  padding: 1px 4px;
}
.lane-panel__voice--muted .lane-panel__label {
  opacity: 0.5;
}
.lane-panel__dot {
  border-radius: 50%;
  flex: 0 0 auto;
  height: 10px;
  width: 10px;
}
</style>
