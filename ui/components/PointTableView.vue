<template>
  <!-- track-editor TE3.1 (TE-D6, owner p. 20): THE point table, extracted verbatim out of
       PointInspectorView so the group-edit mode and the per-track editor can share one mechanism.
       Still a PURE view: it renders groups of rows and emits one PointTableAction per committed
       gesture; the host decides where those land (group mode → straight into the live model and the
       main journal; the track editor → into staging, phase C). It owns only the transient row BUFFER
       (PI-D8): typing stays local until blur/Enter/«Применить» commits it.
       Time is display-only here — TE3.2 makes it editable with a clamp (TE-D7). -->
  <div class="point-table" tabindex="-1" @keydown="onTableKeyDown">
    <!-- TE3.4 (owner p. 15/16): the Excel operations, available on BOTH surfaces (TE-D6). The keys
         Ctrl+C / Ctrl+V / Del / Ins do the same as these buttons. The gear reopens the tail-mode
         question the «Больше не спрашивать» checkbox switched off. -->
    <div class="point-table__toolbar">
      <q-btn dense flat round size="sm" icon="content_copy" :disable="!anyChecked" :aria-label="t('audio.pointOpCopy')" @click="onCopy">
        <app-tooltip>{{ t('audio.pointOpCopy') }} · {{ modifierText('Ctrl+C') }}</app-tooltip>
      </q-btn>
      <q-btn dense flat round size="sm" icon="content_paste" :disable="!canPaste" :aria-label="t('audio.pointOpPaste')" @click="onPaste">
        <app-tooltip>{{ t('audio.pointOpPaste') }} · {{ modifierText('Ctrl+V') }}</app-tooltip>
      </q-btn>
      <q-btn dense flat round size="sm" icon="playlist_add" :disable="activeRow === null" :aria-label="t('audio.pointOpInsert')" @click="onInsert">
        <app-tooltip>{{ t('audio.pointOpInsert') }} · Ins</app-tooltip>
      </q-btn>
      <q-btn dense flat round size="sm" icon="add" :disable="displayGroups.length === 0" :aria-label="t('audio.pointOpAppend')" @click="onAppend">
        <app-tooltip>{{ t('audio.pointOpAppend') }}</app-tooltip>
      </q-btn>
      <q-btn dense flat round size="sm" icon="delete_outline" color="negative" :disable="!anyChecked" :aria-label="t('audio.pointOpDelete')" @click="onDelete">
        <app-tooltip>{{ t('audio.pointOpDelete') }} · Del</app-tooltip>
      </q-btn>
      <q-space />
      <q-btn dense flat round size="sm" icon="settings" :aria-label="t('audio.pointTailTitleSettings')" @click="openSettings">
        <app-tooltip>{{ t('audio.pointTailTitleSettings') }}</app-tooltip>
      </q-btn>
    </div>
    <q-separator />
    <div class="point-table__body">
      <q-markup-table dense flat dark class="point-table__table">
        <thead>
          <tr>
            <!-- Select-all / select-none for the whole table (owner, live check of phase C). -->
            <th class="point-table__col-chk">
              <q-checkbox
                dense
                :model-value="allCheckedState"
                :aria-label="t('audio.pointOpSelectAll')"
                @update:model-value="setAllChecked"
              >
                <app-tooltip>{{ t('audio.pointOpSelectAll') }}</app-tooltip>
              </q-checkbox>
            </th>
            <th class="point-table__col-num point-table__col-idx">#</th>
            <th class="point-table__col-num">{{ t('audio.gtrackPointTime') }}</th>
            <!-- PGS-D6: group-step spinners only on the editable value columns (not time). -->
            <th v-for="col in valueColumns" :key="col.field" class="point-table__col-num">
              <div class="point-table__col-head">
                <span>{{ t(col.label) }}</span>
                <span class="point-table__stepper">
                  <q-btn
                    flat dense size="xs" padding="0" icon="keyboard_arrow_up"
                    class="point-table__step-btn" :disable="!anyChecked"
                    :aria-label="t('audio.gtrackGroupStepUp')"
                    @click="stepColumn(col.field, 1, $event)"
                  >
                    <app-tooltip>{{ t('audio.gtrackGroupStepUp') }} · {{ t('audio.gtrackGroupStepHint') }}</app-tooltip>
                  </q-btn>
                  <q-btn
                    flat dense size="xs" padding="0" icon="keyboard_arrow_down"
                    class="point-table__step-btn" :disable="!anyChecked"
                    :aria-label="t('audio.gtrackGroupStepDown')"
                    @click="stepColumn(col.field, -1, $event)"
                  >
                    <app-tooltip>{{ t('audio.gtrackGroupStepDown') }} · {{ t('audio.gtrackGroupStepHint') }}</app-tooltip>
                  </q-btn>
                </span>
              </div>
            </th>
          </tr>
          <!-- PGS5.1/PGS9.1: sticky bulk-SET row — an absolute value typed here is written to every
               CHECKED point on Enter or on blur (like every other field); autosave commits at once,
               otherwise «Применить» commits. Not on # or time. -->
          <tr class="point-table__bulk-row">
            <th class="point-table__col-chk"></th>
            <th colspan="2" class="point-table__col-num point-table__bulk-label text-grey">
              {{ t('audio.gtrackGroupSetAll') }}
              <app-tooltip>{{ t('audio.gtrackGroupSetAllHint') }}</app-tooltip>
            </th>
            <th v-for="col in valueColumns" :key="`bulk-${col.field}`" class="point-table__col-num">
              <!-- PGS8.1: an outlined text field (visible box, no spinner arrows, no «—» placeholder)
                   so it reads as an editable field; numeric entry via inputmode, clamped on commit. -->
              <q-input
                v-model="bulkInput[col.field]" dense outlined type="text" inputmode="decimal"
                input-class="text-right" :disable="!anyChecked"
                class="point-table__bulk-input"
                @update:model-value="(v) => liveBulk(col.field, v)"
                @blur="onBulkCommit(col.field)"
                @keyup.enter="onBulkCommit(col.field)"
              />
            </th>
          </tr>
        </thead>
        <tbody>
          <template v-for="group in displayGroups" :key="group.voiceId">
            <tr class="point-table__group-row" @click="toggleGroup(group.voiceId)">
              <td :colspan="3 + valueColumns.length">
                <q-icon :name="collapsed.has(group.voiceId) ? 'chevron_right' : 'expand_more'" size="18px" />
                {{ group.name }} <span class="text-grey">({{ group.rows.length }})</span>
              </td>
            </tr>
            <template v-if="!collapsed.has(group.voiceId)">
              <tr
                v-for="row in group.rows"
                :key="`${row.voiceId}:${row.pointIndex}`"
                :class="{ 'point-table__row--active': isActive(row) }"
              >
                <td class="point-table__col-chk"><q-checkbox v-model="row.checked" dense /></td>
                <!-- TE3.4: Excel-style range selection on the index cell — click sets the anchor,
                     Shift+click selects the range from it, Ctrl+click toggles one row. -->
                <td
                  class="point-table__col-num point-table__col-idx point-table__col-pick text-grey"
                  @click="onPickRow(row, $event)"
                >{{ row.pointIndex }}</td>
                <!-- TE3.2 (TE-D7, квиз-3): время правится, но не выходит за соседние точки; у
                     последней точки голоса верхней границы нет. Порядок строк поэтому не меняется
                     никогда, и позиционная адресация «voiceId:pointIndex» остаётся валидной — именно
                     это раньше запрещало колонку времени (GT10.40).
                     zero-anchor-chunks ZAC-D1 (F-0132): у ПЕРВОЙ точки голоса время только читается —
                     она стоит на 0 с всегда (файл хранит длительности), подсказка говорит почему. -->
                <td class="point-table__col-num" data-step-field="timeSec" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.timeSec" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0"
                    :readonly="row.pointIndex === 0" :data-first-point-time="row.pointIndex === 0 ? '' : undefined"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, 'timeSec', v)"
                    @blur="commitRowTimeNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowTimeNow(row.voiceId, row.pointIndex)"
                    :error="pointTimeOverEngineLimit(row.timeSec)" hide-bottom-space
                    :error-message="t('audio.gtrackPointTimeOverLimit', { max: GNAURAL_MAX_POINT_TIME_SEC })"
                  >
                    <app-tooltip v-if="row.pointIndex === 0">{{ t('audio.gtrackFirstPointTimeLocked') }}</app-tooltip>
                  </q-input>
                </td>
                <td v-if="freqColumns" class="point-table__col-num" data-step-field="baseFreq" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <!-- PCV-D20: у строки PCM-голоса частот нет — движок их у клипа не читает. У строки «Шума» — тоже (NV-D9). -->
                  <span v-if="!rowHasFreq(row)" class="text-grey point-table__no-value" :data-pcm-no-freq="pcmVoices.has(row.voiceId) ? '' : undefined">—</span>
                  <q-input
                    v-else
                    v-model.number="row.baseFreq" dense borderless type="number" input-class="text-right" :step="fieldStep('0.1')" min="0"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, 'baseFreq', v)"
                    @blur="commitRowNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowNow(row.voiceId, row.pointIndex)"
                  />
                </td>
                <td v-if="freqColumns" class="point-table__col-num" data-step-field="beatFreq" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <!-- PCV-D20: у строки PCM-голоса частот нет — движок их у клипа не читает. У строки «Шума» — тоже (NV-D9). -->
                  <span v-if="!rowHasFreq(row)" class="text-grey point-table__no-value" :data-pcm-no-freq="pcmVoices.has(row.voiceId) ? '' : undefined">—</span>
                  <q-input
                    v-else
                    v-model.number="row.beatFreq" dense borderless type="number" input-class="text-right" :step="fieldStep('0.1')" min="0"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, 'beatFreq', v)"
                    @blur="commitRowNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowNow(row.voiceId, row.pointIndex)"
                  />
                </td>
                <!-- Столбец поля отдельного типа голоса (voice-point-params) есть, только когда в таблице есть такой голос:
                     у SAM это глубина (SAM4.1). -->
                <td v-for="param in ownColumns" :key="param.key" class="point-table__col-num" :data-step-field="param.key" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <span v-if="row[param.key] === undefined" class="text-grey point-table__no-value">—</span>
                  <q-input
                    v-else
                    v-model.number="row[param.key]" dense borderless type="number" input-class="text-right" :step="fieldStep(String(param.fineStep), String(param.bigStep))" :min="param.min" :max="param.max"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, param.key, v)"
                    @blur="commitRowNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowNow(row.voiceId, row.pointIndex)"
                  >
                    <app-tooltip v-if="waveSeconds(param, row[param.key]) !== null">{{ t('audio.noiseFlowRateHint', { sec: waveSeconds(param, row[param.key]) }) }}</app-tooltip>
                  </q-input>
                </td>
                <td class="point-table__col-num" data-step-field="volL" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.volL" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0" max="1"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, 'volL', v)"
                    @blur="commitRowNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowNow(row.voiceId, row.pointIndex)"
                  />
                </td>
                <td class="point-table__col-num" data-step-field="volR" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.volR" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0" max="1"
                    @update:model-value="(v) => liveRowField(row.voiceId, row.pointIndex, 'volR', v)"
                    @blur="commitRowNow(row.voiceId, row.pointIndex)" @keyup.enter="commitRowNow(row.voiceId, row.pointIndex)"
                  />
                </td>
              </tr>
              <!-- QA-I01: значения последней строки — копия первой точки, правка молча возвращается. -->
              <tr v-if="mirrorVoices.has(group.voiceId)" class="point-table__tail-note" data-point-mirrors-first>
                <td :colspan="3 + valueColumns.length"><div class="point-table__tail-text">{{ t('audio.pointMirrorsFirst') }}</div></td>
              </tr>
            </template>
          </template>
        </tbody>
      </q-markup-table>
    </div>
    <template v-if="!hideFooter">
    <q-separator />
    <!-- PGS6.1: footer — «Удалить выбранные» pinned far right. JF3.5 (JF-D6): the Autosave checkbox
         and its companion Apply are gone — every cell commits on blur/Enter, on both surfaces. -->
    <div class="point-table__actions">
      <q-space />
      <q-btn
        dense flat no-caps color="negative" icon="delete"
        :label="t('audio.gtrackDeleteSelected')"
        :disable="!anyChecked"
        @click="onDelete"
      />
    </div>
    </template>

    <point-tail-mode-dialog
      :open="tailDialog.open"
      :mode="tailPrefs.mode.value"
      :ask="tailPrefs.ask.value"
      :purpose="tailDialog.purpose"
      @update:mode="tailPrefs.setMode"
      @update:ask="tailPrefs.setAsk"
      @confirm="onTailConfirm"
      @cancel="tailDialog.open = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PointTailModeDialog from './PointTailModeDialog.vue'
import { clampFieldValue, ctrlStepValue, stepFieldValue } from '../composables/gtrack-render'
import type { PointTableAction, PointTableGroup, PointRowValues, TableRowBuf } from '../composables/point-inspector-model'
import { markRowBufCommitted, reconcileTableRows, rowBufIsPristine, tableValuesToPointPatch } from '../composables/point-inspector-model'
import { VOICE_POINT_PARAMS, mapPointValues, pointHasFrequency, voicePointParam, voicePointParamsIn, waveSeconds, type VoicePointParam, type VoicePointParamKey } from '../composables/voice-point-params'
import { useFieldBigStep } from '../composables/use-field-big-step'
import { usePointTableClipboard, usePointTableTailPrefs } from '../composables/use-point-table-prefs'
import { GNAURAL_MAX_POINT_TIME_SEC, pointTimeOverEngineLimit } from '../composables/voice-duration-limit'
import { holdsModifier, modifierText } from '../../../HostKitCore/ui/app/client-modifier'

const props = defineProps<{
  readonly groups: readonly PointTableGroup[]
  /** Commit a cell as soon as it is left. The track editor passes true: «immediately» means «into
   *  staging» there, and its own «Применить» is what reaches the live model (TE-D4). */
  /** Hide the autosave/Apply/delete footer — see the template comment (TE3.3). */
  readonly hideFooter?: boolean
  /** Checked state for rows appearing the first time; the editor opens with nothing selected. */
  readonly defaultChecked?: boolean
}>()
const emit = defineEmits<{ action: [action: PointTableAction] }>()

const { t } = useI18n()

// ---- row buffer --------------------------------------------------------------------------------
const rows = ref<TableRowBuf[]>([])
const collapsed = ref<Set<number>>(new Set())
// Reconcile the local buffers against every recompute of `groups` (reconcileTableRows, PI-model):
// keeps mid-edit typing while the model is unchanged, and RE-SEEDS a row when its model values change
// — so an undo/redo done while the table is open updates the rows too, not only the graph.
// PCV-D18: rows being typed into keep their buffer — the model moving under them is the typing coming
// back. `liveRows` is declared here, before the immediate watch reads it (setup order).
type LivePart = 'time' | 'values'
const liveRows = new Set<string>()
function liveRowKeys(): ReadonlySet<string> {
  return new Set([...liveRows].map((k) => k.slice(0, k.indexOf('|'))))
}
watch(() => props.groups, (groups) => {
  rows.value = reconcileTableRows(rows.value, groups, props.defaultChecked !== false, liveRowKeys())
}, { immediate: true })

/** Голоса, у которых среди строк есть последняя точка-копия первой (QA-I01): под их строками — пояснение. */
const mirrorVoices = computed<ReadonlySet<number>>(() => new Set(props.groups.filter((g) => g.tailMirrorsFirst === true).map((g) => g.voiceId)))

const displayGroups = computed(() => {
  const nameByVoice = new Map<number, string>(props.groups.map((g) => [g.voiceId, g.name]))
  const groups = new Map<number, { voiceId: number; name: string; rows: TableRowBuf[] }>()
  for (const row of rows.value) {
    let g = groups.get(row.voiceId)
    if (g === undefined) {
      g = { voiceId: row.voiceId, name: nameByVoice.get(row.voiceId) ?? `#${row.voiceId}`, rows: [] }
      groups.set(row.voiceId, g)
    }
    g.rows.push(row)
  }
  return [...groups.values()]
})

function toggleGroup(voiceId: number): void {
  const next = new Set(collapsed.value)
  if (next.has(voiceId)) next.delete(voiceId)
  else next.add(voiceId)
  collapsed.value = next
}

function rowValues(row: TableRowBuf): PointRowValues {
  return { baseFreq: Number(row.baseFreq) || 0, beatFreq: Number(row.beatFreq) || 0, volL: Number(row.volL) || 0, volR: Number(row.volR) || 0, ...mapPointValues(row, (value) => Number(value) || 0) }
}

/**
 * PEC3.1 (находка F-0002): коммит адресуется ПОЗИЦИЕЙ, а не захваченным объектом строки.
 *
 * Ловушка, которую это снимает: `reconcileTableRows` подменяет объект строки, когда модель
 * изменилась, а Quasar обновляет проваливающиеся слушатели (`@keyup.enter`, `@blur` — не свои
 * эмиты, а нативные) только в собственном `onBeforeUpdate` (`useSplitAttrs`). Если после коммита
 * ОТОБРАЖАЕМОЕ значение не изменилось — а после успешной правки оно как раз совпадает с только что
 * введённым, — QInput не перерисовывается, слушатель не обновляется и продолжает звать замыкание
 * со СТАРЫМ объектом. Тот несёт значение предыдущего поколения, поэтому повторный Enter отправлял
 * в модель то, что там уже есть (no-op, шага журнала нет), а в серии правок мог и воскресить
 * устаревшее значение поверх записанного.
 *
 * Позиционная адресация `voiceId:pointIndex` устойчива по контракту TE3.2/TE-D7 (порядок строк не
 * меняется никогда), и от внутренностей Quasar она не зависит вовсе.
 */
function currentRow(voiceId: number, pointIndex: number): TableRowBuf | undefined {
  return rows.value.find((r) => r.voiceId === voiceId && r.pointIndex === pointIndex)
}

function commitRowNow(voiceId: number, pointIndex: number): void {
  const wasLive = endRowLive(voiceId, pointIndex, 'values')
  const row = currentRow(voiceId, pointIndex)
  // TD3.3: a row nobody typed in has nothing to commit. In one window that was merely wasted work
  // (the journal dropped the no-op); in a DETACHED window it resurrected undone edits — see
  // rowBufIsPristine for the full mechanism.
  if (row !== undefined && !rowBufIsPristine(row)) {
    emit('action', { kind: 'apply-row', voiceId, pointIndex, values: rowValues(row) })
    // Sent — so Enter followed by leaving the cell is ONE commit, not two (TD3.3).
    markRowBufCommitted(row)
  }
  if (wasLive) afterRowLive(voiceId, pointIndex)
}

// TE3.2: the time cell commits on its own action — commitRow's patch is value-only by contract.
function commitRowTimeNow(voiceId: number, pointIndex: number): void {
  const wasLive = endRowLive(voiceId, pointIndex, 'time')
  const row = currentRow(voiceId, pointIndex)
  // point-time-bound PTB-D3 (F-0121): a time the engine cannot count commits nothing, and the cell keeps
  // it with its error (re-seeding would hide the refusal). The lanes layer already took an open live
  // edit back to where the typing began, so closing it gives no step.
  if (row !== undefined && pointTimeOverEngineLimit(row.timeSec)) {
    if (wasLive) emit('action', { kind: 'live-end' })
    return
  }
  if (row !== undefined && !rowBufIsPristine(row)) {
    emit('action', { kind: 'apply-row-time', voiceId, pointIndex, timeSec: Number(row.timeSec) || 0 })
    markRowBufCommitted(row)
  }
  if (wasLive) afterRowLive(voiceId, pointIndex)
}

// ---- live edit (pcm-viz PCV-D18, владелец п. 15) ------------------------------------------------
// Every change of a cell reaches the model at once (`live: true`); its blur/Enter (the commits above)
// closes the edit as ONE journal step. The time cell and the value cells of a row are separate edits,
// as their commits are. An unfinished entry («», «-») is not a value: v-model.number leaves it a string.
const liveKey = (voiceId: number, pointIndex: number, part: LivePart): string => `${voiceId}:${pointIndex}|${part}`
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
function liveRowField(voiceId: number, pointIndex: number, field: 'timeSec' | ValueField, value: unknown): void {
  const row = currentRow(voiceId, pointIndex)
  if (row === undefined) return
  ;(row as unknown as Record<string, unknown>)[field] = value // the same assignment v-model made, order-independent
  const part: LivePart = field === 'timeSec' ? 'time' : 'values'
  const key = liveKey(voiceId, pointIndex, part)
  if (!liveRows.has(key) && rowBufIsPristine(row)) return
  if (part === 'time') {
    if (!isNumber(row.timeSec)) return
    liveRows.add(key)
    emit('action', { kind: 'apply-row-time', voiceId, pointIndex, timeSec: row.timeSec, live: true })
    return
  }
  if (![row.baseFreq, row.beatFreq, row.volL, row.volR, ...voicePointParamsIn(row).map((param) => row[param.key])].every(isNumber)) return
  liveRows.add(key)
  emit('action', { kind: 'apply-row', voiceId, pointIndex, values: rowValues(row), live: true })
}
function endRowLive(voiceId: number, pointIndex: number, part: LivePart): boolean {
  return liveRows.delete(liveKey(voiceId, pointIndex, part))
}
/** After a live cell's commit: close the edit (the commit may have had nothing new to send) and show
 *  what the model kept — a clamp between the neighbours, a rounding — instead of what was typed. */
function afterRowLive(voiceId: number, pointIndex: number): void {
  emit('action', { kind: 'live-end' })
  const row = currentRow(voiceId, pointIndex)
  if (row !== undefined) row.seedSig = ''
  rows.value = reconcileTableRows(rows.value, props.groups, props.defaultChecked !== false, liveRowKeys())
}
onBeforeUnmount(() => {
  if (liveRows.size > 0 || bulkLive) emit('action', { kind: 'live-end' })
})

function applyAllRows(): void {
  // PGS6.1: flush any value still sitting in a bulk-SET cell into the buffer, so «Применить» — not
  // just Enter — applies it.
  for (const col of valueColumns.value) writeBulkToBuffer(col.field)
  // PTB-D3: a row whose time is past the engine's limit (its cell already says so) refuses the batch —
  // the lanes layer would refuse it anyway, as ONE undo unit.
  if (rows.value.some((r) => pointTimeOverEngineLimit(r.timeSec))) return
  // TE3.2: the batch carries each row's time too, applied inside the SAME transaction, so a mixed
  // value+time «Применить» is still exactly one undo step.
  emit('action', {
    kind: 'apply-all-rows',
    rows: rows.value.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: rowValues(r), timeSec: Number(r.timeSec) || 0 })),
  })
}


// ---- group step: header ▲/▼ spinners (PGS-D1..D6) ----------------------------------------------
// A header arrow nudges ITS column across the CHECKED rows by the field's fine step (Alt → ±1, the
// GT10.22 big step), like a normal number field's spinner. Under autosave it commits the affected
// rows via apply-all-rows (setMultiplePointValues = ONE undo per click, GT3.16); with autosave off it
// only stages into the buffer and «Применить» commits — exactly like the per-row inputs.
type ValueField = 'baseFreq' | 'beatFreq' | VoicePointParamKey | 'volL' | 'volR'
const ownColumns = computed<readonly VoicePointParam[]>(() => VOICE_POINT_PARAMS.filter((param) => rows.value.some((r) => r[param.key] !== undefined)))
/** noise-voice NV-D9: в таблице из одного «Шума» столбцов частоты нет; рядом с другими голосами у его строк в них «—». */
const freqColumns = computed<boolean>(() => rows.value.length === 0 || rows.value.some(pointHasFrequency))
const valueColumns = computed<ReadonlyArray<{ readonly field: ValueField; readonly label: string }>>(() => [
  ...(freqColumns.value
    ? [{ field: 'baseFreq', label: 'audio.gtrackPointBase' }, { field: 'beatFreq', label: 'audio.gtrackPointBeat' }] as const
    : []),
  ...ownColumns.value.map((param) => ({ field: param.key, label: param.labelKey })),
  { field: 'volL', label: 'audio.gtrackPointVolL' },
  { field: 'volR', label: 'audio.gtrackPointVolR' },
])
const anyChecked = computed<boolean>(() => rows.value.some((r) => r.checked))
// Tri-state header checkbox: null renders as the indeterminate dash for a partial selection.
const allCheckedState = computed<boolean | null>(() => {
  if (rows.value.length === 0) return false
  if (rows.value.every((r) => r.checked)) return true
  return anyChecked.value ? null : false
})
function setAllChecked(next: boolean | null): void {
  const on = next === true
  for (const row of rows.value) row.checked = on
}

// PCV-D20: строки PCM-голоса (у них частоты не правятся) и отбор строк, которые задевает правка колонки:
// стрелки, общее поле и его живая правка частот строки PCM не трогают. Так же поле отдельного типа не трогает строки без него.
const pcmVoices = computed<ReadonlySet<number>>(() => new Set(props.groups.filter((g) => g.pcm === true).map((g) => g.voiceId)))
const rowHasFreq = (row: TableRowBuf): boolean => !pcmVoices.value.has(row.voiceId) && pointHasFrequency(row)
function columnTargets(field: ValueField): TableRowBuf[] {
  const freq = field === 'baseFreq' || field === 'beatFreq'
  return rows.value.filter((r) => r.checked && !(freq && !rowHasFreq(r)) && !(voicePointParam(field) !== undefined && r[field] === undefined))
}

function stepColumn(field: ValueField, direction: 1 | -1, ev: Event): void {
  const big = (ev as MouseEvent).altKey === true || altBigStep.value
  const affected = columnTargets(field)
  if (affected.length === 0) return
  for (const row of affected) {
    const rec = row as unknown as Record<string, number>
    rec[field] = stepFieldValue(Number(rec[field]), field, direction, big)
  }
  emit('action', {
    kind: 'apply-all-rows',
    rows: affected.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: rowValues(r) })),
  })
}

// ---- group SET: sticky bulk-input row (PGS5.1 / PGS6.1 / PGS9.1) --------------------------------
// An absolute value typed in a column's bulk cell is written into the CHECKED rows' BUFFER (visible in
// the cells) and the cell clears. When Autosave is ON the write is also committed at once (one undo).
// When OFF it only stages into the buffer — «Применить» commits it, exactly like the per-row inputs.
// PGS9.1 (owner): NO input-timeout autosave — applied only on Enter or on blur. Same handler for both.
const bulkInput = reactive<Partial<Record<ValueField, string>>>({})

function writeBulkToBuffer(field: ValueField): TableRowBuf[] | null {
  const raw = String(bulkInput[field] ?? '').trim()
  if (raw === '') return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  const affected = columnTargets(field)
  if (affected.length === 0) return null
  const value = clampFieldValue(field, parsed)
  for (const row of affected) {
    ;(row as unknown as Record<string, number>)[field] = value
  }
  bulkInput[field] = ''
  return affected
}

function commitRows(affected: readonly TableRowBuf[]): void {
  emit('action', {
    kind: 'apply-all-rows',
    rows: affected.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: rowValues(r) })),
  })
}

function onBulkCommit(field: ValueField): void {
  const wasLive = bulkLive
  bulkLive = false
  const affected = writeBulkToBuffer(field)
  if (affected !== null) commitRows(affected)
  else if (wasLive) emit('action', { kind: 'live-end' }) // typed, then erased: the model keeps the last value
}

// PCV-D18: the bulk-SET cell is live too — every checked row shows the value as it is typed. The
// buffers are not written until the commit (writeBulkToBuffer): rows not being typed into re-seed
// from the model, so the cells follow the typing by themselves.
let bulkLive = false
function liveBulk(field: ValueField, aValue: unknown): void {
  bulkInput[field] = String(aValue ?? '') // the same assignment v-model made, order-independent
  const raw = String(bulkInput[field] ?? '').trim()
  const parsed = Number(raw)
  if (raw === '' || !Number.isFinite(parsed)) return
  const affected = columnTargets(field)
  if (affected.length === 0) return
  const value = clampFieldValue(field, parsed)
  bulkLive = true
  emit('action', {
    kind: 'apply-all-rows',
    rows: affected.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: { ...rowValues(r), [field]: value } })),
    live: true,
  })
}

// ---- TE3.4: Excel operations -------------------------------------------------------------------
// Selection: the checkbox column stays the visible selection state, so every existing consumer (bulk
// SET, header steppers, delete) keeps working; range picking just writes into it. `activeRow` is the
// Excel-style anchor — the last row picked, and the target of Insert/Paste.
const activeKey = ref<string | null>(null)
const rowKey = (row: { voiceId: number; pointIndex: number }): string => `${row.voiceId}:${row.pointIndex}`
const activeRow = computed<TableRowBuf | null>(() =>
  rows.value.find((r) => rowKey(r) === activeKey.value) ?? null,
)
function isActive(row: TableRowBuf): boolean {
  return activeKey.value === rowKey(row)
}
function onPickRow(row: TableRowBuf, ev: MouseEvent): void {
  const flat = rows.value
  if (ev.shiftKey && activeKey.value !== null) {
    const from = flat.findIndex((r) => rowKey(r) === activeKey.value)
    const to = flat.findIndex((r) => rowKey(r) === rowKey(row))
    if (from >= 0 && to >= 0) {
      const [lo, hi] = from <= to ? [from, to] : [to, from]
      for (let i = 0; i < flat.length; i += 1) flat[i]!.checked = i >= lo && i <= hi
    }
    return
  }
  if (holdsModifier(ev)) {
    row.checked = !row.checked
    activeKey.value = rowKey(row)
    return
  }
  for (const r of flat) r.checked = false
  row.checked = true
  activeKey.value = rowKey(row)
}

const clipboard = usePointTableClipboard()
const tailPrefs = usePointTableTailPrefs()
const canPaste = computed<boolean>(() => clipboard.block.value.length > 0 && activeRow.value !== null)

// The tail-mode question (TE-D8): asked once per gesture unless «Больше не спрашивать» is set, and
// re-openable from the gear. `pending` is the gesture waiting for an answer.
const tailDialog = reactive<{ open: boolean; purpose: 'delete' | 'paste' | 'settings' }>({ open: false, purpose: 'delete' })
let pendingGesture: (() => void) | null = null

function withTailMode(purpose: 'delete' | 'paste', run: () => void): void {
  if (!tailPrefs.ask.value) {
    run()
    return
  }
  pendingGesture = run
  tailDialog.purpose = purpose
  tailDialog.open = true
}
function onTailConfirm(): void {
  tailDialog.open = false
  const gesture = pendingGesture
  pendingGesture = null
  gesture?.()
}
function openSettings(): void {
  pendingGesture = null
  tailDialog.purpose = 'settings'
  tailDialog.open = true
}

function checkedRefs(): { voiceId: number; pointIndex: number }[] {
  return rows.value.filter((r) => r.checked).map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex }))
}

function onCopy(): void {
  const picked = rows.value.filter((r) => r.checked)
  if (picked.length === 0) return
  // The buffer is model-shaped (half-beat) and carries each point's offset from the block start, so a
  // paste can land it anywhere (TE-D9). The conversion is the shared one, not a local repeat.
  const origin = picked[0]!.timeSec
  clipboard.copy(
    picked.map((r) => ({
      dtSec: (Number(r.timeSec) || 0) - origin,
      ...tableValuesToPointPatch(rowValues(r)),
    })),
    picked[0] === undefined ? '' : `#${picked[0]!.voiceId}`,
  )
}
function onPaste(): void {
  const target = activeRow.value
  if (target === null || clipboard.block.value.length === 0) return
  withTailMode('paste', () => {
    emit('action', {
      kind: 'paste-rows',
      voiceId: target.voiceId,
      pointIndex: target.pointIndex,
      mode: tailPrefs.mode.value,
      block: clipboard.block.value.map((b) => ({ ...b })),
    })
  })
}
function onDelete(): void {
  const refs = checkedRefs()
  if (refs.length === 0) return
  withTailMode('delete', () => {
    emit('action', { kind: 'delete-rows', refs, mode: tailPrefs.mode.value })
  })
}
function onInsert(): void {
  const target = activeRow.value
  if (target === null) return
  emit('action', { kind: 'insert-after', voiceId: target.voiceId, pointIndex: target.pointIndex })
}
function onAppend(): void {
  const voiceId = activeRow.value?.voiceId ?? displayGroups.value[0]?.voiceId
  if (voiceId === undefined) return
  emit('action', { kind: 'append-point', voiceId })
}

// Excel keys. Scoped to the table's own DOM (a window listener would fire for the other surface too),
// and skipped while a cell input has focus so typing a value is never eaten.
function onTableKeyDown(event: KeyboardEvent): void {
  const inField = (event.target as HTMLElement | null)?.closest('input, textarea') !== null
  if (holdsModifier(event) && (event.key === 'c' || event.key === 'C')) {
    if (inField) return
    onCopy()
    event.preventDefault()
    return
  }
  if (holdsModifier(event) && (event.key === 'v' || event.key === 'V')) {
    if (inField) return
    onPaste()
    event.preventDefault()
    return
  }
  if (event.key === 'Delete' && !inField) {
    onDelete()
    event.preventDefault()
    return
  }
  if (event.key === 'Insert') {
    onInsert()
    event.preventDefault()
  }
}

// ---- Alt+Arrow big-step (GT10.22) --------------------------------------------------------------
// Claims only cells that carry a data-step-row matching one of OUR rows, so the host's own handler
// (the single-point form) keeps its cells.
const { altBigStep, fieldStep } = useFieldBigStep((field, rowKey, direction) => {
  if (rowKey === null) return false
  const row = rows.value.find((r) => `${r.voiceId}:${r.pointIndex}` === rowKey)
  // A cell carrying data-step-row is OURS even if the buffer no longer holds that row: claim it and
  // swallow the key, which is what the single pre-extraction listener did (it called preventDefault
  // before looking the row up). Keeps the parity exact instead of letting the input step itself.
  if (row === undefined) return true
  // ZAC-D1: the first point's time cell is read-only — Alt+Arrow claims the key and changes nothing.
  if (field === 'timeSec' && row.pointIndex === 0) return true
  const rec = row as unknown as Record<string, number>
  rec[field] = ctrlStepValue(Number(rec[field]), field, direction)
  // TE3.2: the time cell is stepable too, and commits through its own action.
  if (field === 'timeSec') commitRowTimeNow(row.voiceId, row.pointIndex)
  else commitRowNow(row.voiceId, row.pointIndex)
  return true
})
</script>

<style scoped>
/* PGS5.1: the markup table itself is the vertical scroller, so <thead> — the label/stepper row AND
   the bulk-set row — can be sticky while the data rows scroll. */
.point-table {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.point-table__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.point-table__table {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  /* Ширина видимой части — мера для пояснения под строками (.point-table__tail-text). */
  container-type: inline-size;
}

.point-table__table :deep(.q-field__control) {
  height: 32px;
}
.point-table__table th {
  font-size: 11px;
  white-space: nowrap;
}
.point-table__table td {
  min-width: 64px;
  padding: 2px 6px;
}
.point-table__table th.point-table__col-num,
.point-table__table td.point-table__col-num {
  text-align: right;
}
.point-table__table th.point-table__col-chk,
.point-table__table td.point-table__col-chk {
  min-width: 0;
  width: 28px;
  text-align: center;
}
.point-table__table th.point-table__col-idx,
.point-table__table td.point-table__col-idx {
  min-width: 0;
  width: 36px;
}

.point-table__toolbar {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
  padding: 2px 4px;
}

.point-table__col-pick {
  cursor: pointer;
  user-select: none;
}

.point-table__row--active td {
  background: rgba(25, 118, 210, 0.16);
}

.point-table__group-row {
  cursor: pointer;
  user-select: none;
}
.point-table__group-row td {
  background: rgba(148, 163, 184, 0.12);
  font-weight: 600;
  padding: 4px 6px;
}
/* Пояснение под строками: переносится по ВИДИМОЙ ширине и стоит на месте при прокрутке вбок — таблица в узкой
   панели шире окна, и текст по ширине таблицы обрезался бы краем. */
.point-table__table .point-table__tail-note td {
  color: var(--q-grey-5, #9e9e9e);
  font-size: 12px;
  /* Поля — у самого текста: поле ячейки не дало бы ему дойти до края прокрутки. */
  padding: 0;
  white-space: normal;
}
.point-table__tail-text {
  box-sizing: border-box;
  left: 0;
  padding: 2px 16px;
  position: sticky;
  width: 100cqw;
}
.point-table__group-row:hover td {
  background: rgba(148, 163, 184, 0.2);
}

/* PGS2.1: column header = label + a compact vertical ▲/▼ group-step spinner (right-aligned). */
.point-table__col-head {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  white-space: nowrap;
}
.point-table__stepper {
  display: inline-flex;
  flex-direction: column;
  line-height: 0;
}
.point-table__step-btn {
  min-height: 0;
  opacity: 0.75;
}
.point-table__step-btn:hover {
  opacity: 1;
}
.point-table__step-btn :deep(.q-btn__content) {
  line-height: 0;
}
.point-table__step-btn :deep(.q-icon) {
  font-size: 15px;
}

.point-table__table thead {
  position: sticky;
  top: 0;
  z-index: 2;
}
/* Opaque cells (= the dark table background) so scrolling rows don't show through the stuck header. */
.point-table__table thead th {
  background: var(--q-dark, #1d1d1d);
}
.point-table__bulk-row th {
  padding: 2px 6px 5px;
  vertical-align: middle;
}
.point-table__bulk-label {
  font-weight: 400;
}
/* PGS8.1: the «Задать всем» inputs read as editable boxes — compact outlined field, no spinner. */
.point-table__bulk-input :deep(.q-field__control) {
  height: 26px;
  min-height: 26px;
}
.point-table__bulk-input :deep(.q-field__control)::before {
  border-color: rgba(255, 255, 255, 0.35);
}
.point-table__bulk-input :deep(.q-field__native) {
  padding: 0;
  min-height: 26px;
}

.point-table__actions {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  padding: 8px;
}
</style>
