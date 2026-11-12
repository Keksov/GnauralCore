<template>
  <!-- lane-panel LNP2.3 (LNP-D1, LNP-D2, LNP-D3, LNP-D10, LNP-D13): панель «Параметры дорожек» (имя — LNP-D14) — мастер-деталь, ЧИСТЫЙ вид
       (PW-D11, LNP-D8). Рисует один снимок (lane-panel-model.ts) и шлёт по действию на жест; своего состояния gtracks у
       неё нет — в окне её кормит TrackListPanel, в отсоединённом окне TrackListRemote (снимок по мосту).
       Слева — строки по ДОРОЖКАМ в порядке стека, скрытые приглушены на своих местах, общие графики документа тоже
       строки; соседние дорожки одного голоса — группа с заголовком (звук и микс голоса — там, у дорожки только глаз;
       LNP-D18); внизу — голоса без дорожки с «+ дорожка». Справа — форма выбранной дорожки (LaneForm, вариант 'panel');
       без формы правой области нет вовсе, список на всю панель (LNP-D17).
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
    <div class="lane-panel__body" :class="{ 'lane-panel__body--list-only': snapshot.form === null }">
      <div class="lane-panel__list">
        <template v-for="entry in entries" :key="entry.key">
        <!-- LNP3.5 (LNP-D18, владелец п. 11): заголовок группы голоса — имя, звук и микс ОДИН раз; клик сворачивает. -->
        <div
          v-if="entry.type === 'head'"
          class="lane-panel__row lane-panel__group-head"
          :class="{ 'lane-panel__row--selected': entry.collapsed && groupHoldsSelection(entry.group) }"
          :data-lane-panel-group="entry.group.key"
          role="button"
          tabindex="0"
          :aria-expanded="!entry.collapsed"
          @click="toggleGroup(entry.group.key)"
          @keydown.enter="toggleGroup(entry.group.key)"
        >
          <q-icon class="lane-panel__chevron" :name="entry.collapsed ? 'chevron_right' : 'expand_more'" size="16px" />
          <span class="lane-panel__stripe" :style="{ background: entry.group.accentColor ?? 'transparent' }" />
          <span class="lane-panel__label ellipsis" :title="entry.group.voiceNames.join(', ')">{{ entry.group.voiceNames.join(', ') }}</span>
          <span v-if="entry.collapsed" class="lane-panel__group-summary" data-lane-panel-group-summary>
            {{ t('audio.lanePanelGroupSummary', { n: entry.group.lanes.length, visible: entry.group.lanes.filter((aLane) => !aLane.hidden).length }) }}
          </span>
          <q-btn
            dense flat round size="xs"
            class="lane-panel__row-mute"
            :icon="entry.group.muted ? 'volume_off' : 'volume_up'"
            :color="entry.group.muted ? 'grey-7' : undefined"
            :aria-label="entry.group.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute')"
            @click.stop="emit('action', { kind: 'set-lane-muted', laneId: entry.group.lanes[0]!.laneId, muted: !entry.group.muted })"
          >
            <app-tooltip>{{ entry.group.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute') }}</app-tooltip>
          </q-btn>
          <q-btn
            dense flat round size="xs"
            class="lane-panel__row-mix"
            icon="graphic_eq"
            :color="entry.group.inMix ? undefined : 'grey-7'"
            :aria-label="entry.group.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude')"
            @click.stop="emit('action', { kind: 'set-lane-in-mix', laneId: entry.group.lanes[0]!.laneId, inMix: !entry.group.inMix })"
          >
            <app-tooltip>{{ entry.group.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude') }}</app-tooltip>
          </q-btn>
        </div>
        <div
          v-else
          class="lane-panel__row"
          :class="{ 'lane-panel__row--selected': isSelected(entry.row), 'lane-panel__row--hidden': entry.row.hidden, 'lane-panel__row--in-group': entry.inGroup }"
          :data-lane-panel-row="entry.row.blockId"
          role="button"
          tabindex="0"
          @click="select(entry.row)"
          @keydown.enter="select(entry.row)"
        >
          <span class="lane-panel__stripe" :style="{ background: entry.row.kind === 'lane' && entry.row.accentColor !== null ? entry.row.accentColor : 'transparent' }" />
          <!-- LNP3.6 (LNP-D19, п. 12): одиночная дорожка — «Голос · режим», режим приглушён; так список везде читается по голосам. -->
          <span class="lane-panel__label ellipsis" :title="rowLabel(entry.row, entry.inGroup)">{{ rowParts(entry.row, entry.inGroup).main }}<span v-if="rowParts(entry.row, entry.inGroup).sub !== ''" class="lane-panel__label-sub"> · {{ rowParts(entry.row, entry.inGroup).sub }}</span></span>
          <q-btn
            dense flat round size="xs"
            class="lane-panel__row-eye"
            :icon="entry.row.hidden ? 'visibility_off' : 'visibility'"
            :color="entry.row.hidden ? 'grey-7' : undefined"
            :aria-label="entry.row.hidden ? t('audio.trackShow') : t('audio.trackHide')"
            @click.stop="toggleHidden(entry.row)"
          >
            <app-tooltip>{{ entry.row.hidden ? t('audio.trackShow') : t('audio.trackHide') }}</app-tooltip>
          </q-btn>
          <template v-if="entry.row.kind === 'lane' && !entry.inGroup">
            <q-btn
              dense flat round size="xs"
              class="lane-panel__row-mute"
              :icon="entry.row.muted ? 'volume_off' : 'volume_up'"
              :color="entry.row.muted ? 'grey-7' : undefined"
              :disable="entry.row.voiceCount === 0"
              :aria-label="entry.row.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute')"
              @click.stop="emit('action', { kind: 'set-lane-muted', laneId: entry.row.laneId, muted: !entry.row.muted })"
            >
              <app-tooltip>{{ entry.row.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute') }}</app-tooltip>
            </q-btn>
            <q-btn
              dense flat round size="xs"
              class="lane-panel__row-mix"
              icon="graphic_eq"
              :color="entry.row.inMix ? undefined : 'grey-7'"
              :aria-label="entry.row.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude')"
              @click.stop="emit('action', { kind: 'set-lane-in-mix', laneId: entry.row.laneId, inMix: !entry.row.inMix })"
            >
              <app-tooltip>{{ entry.row.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude') }}</app-tooltip>
            </q-btn>
          </template>
        </div>
        </template>
        <template v-if="snapshot.orphanVoices.length > 0">
          <div class="lane-panel__group">{{ t('audio.lanePanelOrphans') }}</div>
          <div
            v-for="v in snapshot.orphanVoices"
            :key="v.voiceId"
            class="lane-panel__orphan"
            :data-lane-panel-orphan="v.voiceId"
          >
            <span class="lane-panel__dot" :style="{ background: v.dotColor }" />
            <span class="lane-panel__label ellipsis" :title="v.label">{{ v.label }}</span>
            <q-btn
              dense flat no-caps size="sm"
              class="lane-panel__add-lane"
              icon="add"
              :label="t('audio.lanePanelAddLane')"
              @click="emit('action', { kind: 'add-lane-for-voice', voiceId: v.voiceId })"
            />
          </div>
        </template>
      </div>
      <!-- LNP3.4 (LNP-D17, владелец п. 10: «по умолчанию вообще не отображать эту область. Показывать только тогда,
           когда выбрана реальная дорожка»): заглушки «Выберите дорожку слева…» больше нет — в узкой панели «слева»
           было неправдой. Строки общих графиков формы пока не имеют (волна/спектр получат её в LNP4.2). -->
      <div v-if="snapshot.form !== null" class="lane-panel__detail" data-lane-panel-detail>
        <LaneForm :form="snapshot.form" variant="panel" @action="(a: LanePanelAction) => emit('action', a)" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import LaneForm from './LaneForm.vue'
import { offeredModes } from '../composables/gtrack-render'
import { groupLanePanelRows, type LanePanelAction, type LanePanelLaneRow, type LanePanelRow, type LanePanelSnapshot, type LanePanelVoiceGroup } from '../composables/lane-panel-model'

const props = defineProps<{ snapshot: LanePanelSnapshot }>()
const emit = defineEmits<{ action: [action: LanePanelAction] }>()

const { t } = useI18n()

// PCV-D15: «Клипы» — режим только PCM-дорожки, в «Все в типе…» его нет (превратил бы тональные дорожки в пустые графики).
const allModes = computed(() => offeredModes(false))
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
 * Подпись строки: главное и (приглушённое) уточнение. Голоса первыми, режимы через «+» после точки (LNP-D19 — список читается
 * по голосам, как и заголовки групп); в группе голоса имя голоса — в заголовке группы, у дорожки только режимы (LNP-D18).
 */
function rowParts(aRow: LanePanelRow, aInGroup = false): { main: string; sub: string } {
  if (aRow.kind === 'overall') return { main: t(aRow.labelKey), sub: '' }
  const modes = aRow.modes.map((aMode) => t(`audio.gtrackMode_${aMode}`)).join(' + ')
  const voices = aRow.voiceNames.length === 0 ? t('audio.gtrackNoVoices') : aRow.voiceNames.join(', ')
  if (aInGroup && modes !== '') return { main: modes, sub: '' }
  return { main: voices, sub: modes }
}

function rowLabel(aRow: LanePanelRow, aInGroup = false): string {
  const parts = rowParts(aRow, aInGroup)
  return parts.sub === '' ? parts.main : `${parts.main} · ${parts.sub}`
}

// ── группы голоса (LNP3.5, LNP-D18) ──
// Свёртка — состояние ВИДА (каждое окно своё, PW-D11: снимок её не несёт); по умолчанию группы развёрнуты.
type ListEntry =
  | { readonly type: 'head'; readonly key: string; readonly group: LanePanelVoiceGroup; readonly collapsed: boolean }
  | { readonly type: 'row'; readonly key: string; readonly row: LanePanelRow; readonly inGroup: boolean }
const collapsedGroups = ref<ReadonlySet<string>>(new Set())
const groups = computed(() => groupLanePanelRows(props.snapshot.rows))
const entries = computed<ListEntry[]>(() => groups.value.flatMap((aItem): ListEntry[] => {
  if (aItem.kind === 'row') return [{ type: 'row', key: aItem.row.blockId, row: aItem.row, inGroup: false }]
  const collapsed = collapsedGroups.value.has(aItem.key)
  const head: ListEntry = { type: 'head', key: `group:${aItem.key}`, group: aItem, collapsed }
  return collapsed ? [head] : [head, ...aItem.lanes.map((aLane: LanePanelLaneRow): ListEntry => ({ type: 'row', key: aLane.blockId, row: aLane, inGroup: true }))]
}))

function toggleGroup(aKey: string): void {
  const next = new Set(collapsedGroups.value)
  if (!next.delete(aKey)) next.add(aKey)
  collapsedGroups.value = next
}

function groupHoldsSelection(aGroup: LanePanelVoiceGroup): boolean {
  const selection = props.snapshot.selection
  return selection !== null && selection.kind === 'lane' && aGroup.lanes.some((aLane) => aLane.laneId === selection.laneId)
}

// Выбор пришёл в свёрнутую группу (клик по имени на трекбаре, LNP3.1) — группа разворачивается, строка на виду.
watch(() => props.snapshot.selection, (aSelection) => {
  if (aSelection === null || aSelection.kind !== 'lane') return
  const holder = groups.value.find((aItem): aItem is LanePanelVoiceGroup => aItem.kind === 'group' && aItem.lanes.some((aLane) => aLane.laneId === aSelection.laneId))
  if (holder !== undefined && collapsedGroups.value.has(holder.key)) toggleGroup(holder.key)
})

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
.lane-panel__label-sub {
  opacity: 0.6;
}
.lane-panel__group-head .lane-panel__label {
  font-weight: 500;
}
.lane-panel__chevron {
  flex: 0 0 auto;
  margin-left: -2px;
  opacity: 0.7;
}
.lane-panel__group-summary {
  flex: 0 0 auto;
  font-size: 11px;
  opacity: 0.65;
}
/* Дорожка группы — с отступом под шеврон заголовка: видно, чья она. */
.lane-panel__row--in-group {
  padding-left: 18px;
}
.lane-panel__group {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  margin-top: 10px;
  opacity: 0.75;
  text-transform: uppercase;
}
.lane-panel__orphan {
  align-items: center;
  display: flex;
  gap: 6px;
  min-height: 26px;
  padding-left: 4px;
}
.lane-panel__dot {
  border-radius: 50%;
  flex: 0 0 auto;
  height: 10px;
  width: 10px;
}
</style>
