<template>
  <!-- track-editor TE3.1 (TE-D6, owner p. 20): THE point table, extracted verbatim out of
       PointInspectorView so the group-edit mode and the per-track editor can share one mechanism.
       Still a PURE view: it renders groups of rows and emits one PointTableAction per committed
       gesture; the host decides where those land (group mode → straight into the live model and the
       main journal; the track editor → into staging, phase C). It owns only the transient row BUFFER
       (PI-D8): typing stays local until blur/Enter/«Применить» commits it.
       Time is display-only here — TE3.2 makes it editable with a clamp (TE-D7). -->
  <div class="point-table">
    <div class="point-table__body">
      <q-markup-table dense flat dark class="point-table__table">
        <thead>
          <tr>
            <th class="point-table__col-chk"></th>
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
                @blur="onBulkCommit(col.field)"
                @keyup.enter="onBulkCommit(col.field)"
              />
            </th>
          </tr>
        </thead>
        <tbody>
          <template v-for="group in displayGroups" :key="group.voiceId">
            <tr class="point-table__group-row" @click="toggleGroup(group.voiceId)">
              <td colspan="7">
                <q-icon :name="collapsed.has(group.voiceId) ? 'chevron_right' : 'expand_more'" size="18px" />
                {{ group.name }} <span class="text-grey">({{ group.rows.length }})</span>
              </td>
            </tr>
            <template v-if="!collapsed.has(group.voiceId)">
              <tr v-for="row in group.rows" :key="`${row.voiceId}:${row.pointIndex}`">
                <td class="point-table__col-chk"><q-checkbox v-model="row.checked" dense /></td>
                <td class="point-table__col-num point-table__col-idx text-grey">{{ row.pointIndex }}</td>
                <!-- TE3.2 (TE-D7, квиз-3): время правится, но не выходит за соседние точки; у
                     последней точки голоса верхней границы нет. Порядок строк поэтому не меняется
                     никогда, и позиционная адресация «voiceId:pointIndex» остаётся валидной — именно
                     это раньше запрещало колонку времени (GT10.40). -->
                <td class="point-table__col-num" data-step-field="timeSec" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.timeSec" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0"
                    @blur="autosaveRowTime(row)" @keyup.enter="autosaveRowTime(row)"
                  />
                </td>
                <td class="point-table__col-num" data-step-field="baseFreq" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.baseFreq" dense borderless type="number" input-class="text-right" :step="fieldStep('0.1')" min="0"
                    @blur="autosaveRow(row)" @keyup.enter="autosaveRow(row)"
                  />
                </td>
                <td class="point-table__col-num" data-step-field="beatFreq" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.beatFreq" dense borderless type="number" input-class="text-right" :step="fieldStep('0.1')" min="0"
                    @blur="autosaveRow(row)" @keyup.enter="autosaveRow(row)"
                  />
                </td>
                <td class="point-table__col-num" data-step-field="volL" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.volL" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0" max="1"
                    @blur="autosaveRow(row)" @keyup.enter="autosaveRow(row)"
                  />
                </td>
                <td class="point-table__col-num" data-step-field="volR" :data-step-row="`${row.voiceId}:${row.pointIndex}`">
                  <q-input
                    v-model.number="row.volR" dense borderless type="number" input-class="text-right" :step="fieldStep('0.01')" min="0" max="1"
                    @blur="autosaveRow(row)" @keyup.enter="autosaveRow(row)"
                  />
                </td>
              </tr>
            </template>
          </template>
        </tbody>
      </q-markup-table>
    </div>
    <template v-if="!hideFooter">
    <q-separator />
    <!-- PGS6.1: footer — Autosave + Apply together on the left (Apply only when autosave off),
         then a spacer, «Удалить выбранные» pinned far right. TE3.3: the per-track editor hides this
         footer — it has ONE «Применить» for the whole track, and nothing there is live until it is
         pressed, so an autosave checkbox and a second Apply would both be lies. -->
    <div class="point-table__actions">
      <q-checkbox
        :model-value="autosave" dense
        :label="t('audio.gtrackAutosave')"
        @update:model-value="(v) => emit('action', { kind: 'set-autosave', on: v === true })"
      />
      <q-btn
        v-if="!autosave"
        dense unelevated no-caps color="primary"
        :label="t('audio.spectrogramZoomApply')"
        @click="applyAllRows"
      />
      <q-space />
      <q-btn
        dense flat no-caps color="negative" icon="delete"
        :label="t('audio.gtrackDeleteSelected')"
        :disable="!anyChecked"
        @click="removeChecked"
      />
    </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import { clampFieldValue, ctrlStepValue, stepFieldValue } from '../composables/gtrack-render'
import type { PointTableAction, PointTableGroup, PointRowValues, TableRowBuf } from '../composables/point-inspector-model'
import { reconcileTableRows } from '../composables/point-inspector-model'
import { useFieldBigStep } from '../composables/use-field-big-step'

const props = defineProps<{
  readonly groups: readonly PointTableGroup[]
  /** Commit a cell as soon as it is left. The track editor passes true: «immediately» means «into
   *  staging» there, and its own «Применить» is what reaches the live model (TE-D4). */
  readonly autosave: boolean
  /** Hide the autosave/Apply/delete footer — see the template comment (TE3.3). */
  readonly hideFooter?: boolean
}>()
const emit = defineEmits<{ action: [action: PointTableAction] }>()

const { t } = useI18n()

// ---- row buffer --------------------------------------------------------------------------------
const rows = ref<TableRowBuf[]>([])
const collapsed = ref<Set<number>>(new Set())
// Reconcile the local buffers against every recompute of `groups` (reconcileTableRows, PI-model):
// keeps mid-edit typing while the model is unchanged, and RE-SEEDS a row when its model values change
// — so an undo/redo done while the table is open updates the rows too, not only the graph.
watch(() => props.groups, (groups) => {
  rows.value = reconcileTableRows(rows.value, groups)
}, { immediate: true })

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
  return { baseFreq: Number(row.baseFreq) || 0, beatFreq: Number(row.beatFreq) || 0, volL: Number(row.volL) || 0, volR: Number(row.volR) || 0 }
}

function autosaveRow(row: TableRowBuf): void {
  if (props.autosave) emit('action', { kind: 'apply-row', voiceId: row.voiceId, pointIndex: row.pointIndex, values: rowValues(row) })
}

// TE3.2: the time cell commits on its own action — commitRow's patch is value-only by contract.
function autosaveRowTime(row: TableRowBuf): void {
  if (props.autosave) {
    emit('action', { kind: 'apply-row-time', voiceId: row.voiceId, pointIndex: row.pointIndex, timeSec: Number(row.timeSec) || 0 })
  }
}

function applyAllRows(): void {
  // PGS6.1: flush any value still sitting in a bulk-SET cell into the buffer, so «Применить» — not
  // just Enter — applies it.
  for (const col of valueColumns) writeBulkToBuffer(col.field)
  // TE3.2: the batch carries each row's time too, applied inside the SAME transaction, so a mixed
  // value+time «Применить» is still exactly one undo step.
  emit('action', {
    kind: 'apply-all-rows',
    rows: rows.value.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: rowValues(r), timeSec: Number(r.timeSec) || 0 })),
  })
}

function removeChecked(): void {
  emit('action', { kind: 'remove-checked', refs: rows.value.filter((r) => r.checked).map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex })) })
}

// ---- group step: header ▲/▼ spinners (PGS-D1..D6) ----------------------------------------------
// A header arrow nudges ITS column across the CHECKED rows by the field's fine step (Alt → ±1, the
// GT10.22 big step), like a normal number field's spinner. Under autosave it commits the affected
// rows via apply-all-rows (setMultiplePointValues = ONE undo per click, GT3.16); with autosave off it
// only stages into the buffer and «Применить» commits — exactly like the per-row inputs.
type ValueField = 'baseFreq' | 'beatFreq' | 'volL' | 'volR'
const valueColumns: ReadonlyArray<{ readonly field: ValueField; readonly label: string }> = [
  { field: 'baseFreq', label: 'audio.gtrackPointBase' },
  { field: 'beatFreq', label: 'audio.gtrackPointBeat' },
  { field: 'volL', label: 'audio.gtrackPointVolL' },
  { field: 'volR', label: 'audio.gtrackPointVolR' },
]
const anyChecked = computed<boolean>(() => rows.value.some((r) => r.checked))

function stepColumn(field: ValueField, direction: 1 | -1, ev: Event): void {
  const big = (ev as MouseEvent).altKey === true || altBigStep.value
  const affected = rows.value.filter((r) => r.checked)
  if (affected.length === 0) return
  for (const row of affected) {
    const rec = row as unknown as Record<string, number>
    rec[field] = stepFieldValue(Number(rec[field]), field, direction, big)
  }
  if (props.autosave) {
    emit('action', {
      kind: 'apply-all-rows',
      rows: affected.map((r) => ({ voiceId: r.voiceId, pointIndex: r.pointIndex, values: rowValues(r) })),
    })
  }
}

// ---- group SET: sticky bulk-input row (PGS5.1 / PGS6.1 / PGS9.1) --------------------------------
// An absolute value typed in a column's bulk cell is written into the CHECKED rows' BUFFER (visible in
// the cells) and the cell clears. When Autosave is ON the write is also committed at once (one undo).
// When OFF it only stages into the buffer — «Применить» commits it, exactly like the per-row inputs.
// PGS9.1 (owner): NO input-timeout autosave — applied only on Enter or on blur. Same handler for both.
const bulkInput = reactive<Record<ValueField, string>>({ baseFreq: '', beatFreq: '', volL: '', volR: '' })

function writeBulkToBuffer(field: ValueField): TableRowBuf[] | null {
  const raw = String(bulkInput[field] ?? '').trim()
  if (raw === '') return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  const affected = rows.value.filter((r) => r.checked)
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
  const affected = writeBulkToBuffer(field)
  if (affected !== null && props.autosave) commitRows(affected)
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
  const rec = row as unknown as Record<string, number>
  rec[field] = ctrlStepValue(Number(rec[field]), field, direction)
  // TE3.2: the time cell is stepable too, and commits through its own action.
  if (field === 'timeSec') autosaveRowTime(row)
  else autosaveRow(row)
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

.point-table__group-row {
  cursor: pointer;
  user-select: none;
}
.point-table__group-row td {
  background: rgba(148, 163, 184, 0.12);
  font-weight: 600;
  padding: 4px 6px;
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
