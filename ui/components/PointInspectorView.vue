<template>
  <!-- PI3.2 (point-inspector-panel): the PURE «Параметры точки» view. Renders a PointInspectorSnapshot
       and emits exactly one PointInspectorAction per committed gesture — no composable/gtracks access.
       It owns only a transient INPUT BUFFER for the numeric fields (PI-D8): typing stays local until a
       blur/enter/Apply commits it as an action; the parent applies it and pushes an updated snapshot,
       which re-seeds the buffer. Used in-window (PointInspectorPanel) and in the detached child
       (PointInspectorRemote) alike. -->
  <div class="point-inspector-panel">
    <!-- Undo/redo apply to the whole model history — shown in every mode. -->
    <div class="point-inspector-panel__toolbar">
      <q-btn
        flat dense round size="sm" icon="undo" :disable="!snapshot.canUndo"
        :aria-label="t('audio.gtrackUndo')"
        @click="emit('action', { kind: 'undo' })"
      >
        <app-tooltip>{{ t('audio.gtrackUndo') }}</app-tooltip>
      </q-btn>
      <q-btn
        flat dense round size="sm" icon="redo" :disable="!snapshot.canRedo"
        :aria-label="t('audio.gtrackRedo')"
        @click="emit('action', { kind: 'redo' })"
      >
        <app-tooltip>{{ t('audio.gtrackRedo') }}</app-tooltip>
      </q-btn>
    </div>
    <q-separator />

    <!-- PI-D7: nothing selected — the docked panel keeps its place and invites a selection. -->
    <div v-if="snapshot.mode === 'none'" class="point-inspector-panel__empty text-grey">
      {{ t('audio.gtrackPointInspectorEmpty') }}
    </div>

    <!-- Table mode: value fields across every multi-selected vertex (not time — GT10.40) + bulk
         delete. TE3.1 (TE-D6): the table itself now lives in PointTableView — the SAME component the
         per-track editor hosts — and this mode just forwards its actions on. Behaviour, markup and
         the action contract are unchanged (parity), so the detached-window bridge is unaffected. -->
    <point-table-view
      v-else-if="snapshot.mode === 'table'"
      :groups="snapshot.groups"
      @action="(a) => emit('action', a)"
    />

    <!-- Single-point mode. -->
    <template v-else>
      <!-- PTI-D4 + PS-D3 (owner 2026-08-07): КАКУЮ точку правит форма — видно без наведения:
           «Точка #<серийник> <номер>/<всего>». После F-0007 это опознание, а не украшение:
           соседние точки бывают неотличимы по значениям (3.88 против 3.87), а позиция переезжает
           при вставках/удалениях — серийник остаётся. -->
      <div
        v-if="snapshot.pointNumber != null"
        class="point-inspector-panel__identity text-caption text-grey"
        :data-point-number="snapshot.pointNumber"
        :data-point-serial="snapshot.pointSerial ?? undefined"
      >
        {{ snapshot.voiceName }}{{ snapshot.voiceName !== '' ? ' · ' : '' }}{{ t('audio.gtrackPointNumber', { n: pointIdentity }) }}
      </div>
      <div class="point-inspector-panel__body q-gutter-sm">
        <span data-step-field="timeSec" style="display: contents">
          <q-input
            v-model.number="form.timeSec" dense outlined type="number" :step="fieldStep('0.01')" min="0"
            :label="t('audio.gtrackPointTime')" @blur="commitForm" @keyup.enter="commitForm"
          />
        </span>
        <span data-step-field="baseFreq" style="display: contents">
          <q-input
            v-model.number="form.baseFreq" dense outlined type="number" :step="fieldStep('0.1')" min="0"
            :label="t('audio.gtrackPointBase')" @blur="commitForm" @keyup.enter="commitForm"
          />
        </span>
        <span data-step-field="beatFreq" style="display: contents">
          <q-input
            v-model.number="form.beatFreq" dense outlined type="number" :step="fieldStep('0.1')" min="0"
            :label="t('audio.gtrackPointBeat')" @blur="commitForm" @keyup.enter="commitForm"
          />
        </span>
        <div class="point-inspector-panel__vol-row">
          <span data-step-field="volL" style="display: contents">
            <q-input
              v-model.number="form.volL" dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
              :label="t('audio.gtrackPointVolL')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
          <span data-step-field="volR" style="display: contents">
            <q-input
              v-model.number="form.volR" dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
              :label="t('audio.gtrackPointVolR')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
        </div>
        <!-- Derived controls (GT-D6): editing them maps back onto volL/volR. -->
        <q-input
          :model-value="Number(volume.toFixed(3))" dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
          :label="t('audio.gtrackMode_volume')"
          @update:model-value="(v) => setVolume(Number(v) || 0)"
          @blur="commitForm" @keyup.enter="commitForm"
        />
        <template v-if="!snapshot.mono">
          <div class="text-caption text-grey">{{ t('audio.gtrackMode_balance') }}: {{ balance.toFixed(2) }}</div>
          <div class="point-inspector-panel__balance-slider">
            <q-slider
              :model-value="balance" :min="-1" :max="1" :step="0.01" dense
              @update:model-value="(v) => setBalance(v ?? 0)" @change="commitForm"
            />
          </div>
        </template>
      </div>
      <q-separator />
      <div class="point-inspector-panel__actions">
        <q-btn dense flat no-caps color="negative" icon="delete" :label="t('audio.gtrackDeletePoint')" @click="emit('action', { kind: 'delete-point' })" />
        <q-btn dense flat no-caps icon="add" :label="t('audio.gtrackAddPointRight')" :disable="!snapshot.hasNext" @click="emit('action', { kind: 'add-point-right' })" />
        <q-space />
        <!-- JF3.5 (JF-D6): the «автосохранение» checkbox and this Apply are gone — a field commits
             on blur/Enter, exactly like a table row (owner: «пусть поведение будет однообразно»). -->
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PointTableView from './PointTableView.vue'
import { ctrlStepValue } from '../composables/gtrack-render'
import type { PointFormValues, PointInspectorAction, PointInspectorSnapshot } from '../composables/point-inspector-model'
import { useFieldBigStep } from '../composables/use-field-big-step'

const props = defineProps<{ snapshot: PointInspectorSnapshot }>()
const emit = defineEmits<{ action: [action: PointInspectorAction] }>()

const { t } = useI18n()
const round3 = (x: number): number => Math.round(x * 1000) / 1000

// PS-D3 (owner req 4): «Точка #<серийник> <номер>/<всего>» — одна форма имени точки на всех
// поверхностях (канва-тултип, журнал, форма). Легаси-точка без серийника деградирует до позиции.
const pointIdentity = computed<string>(() => {
  const n = props.snapshot.pointNumber
  if (n === null) return ''
  const c = props.snapshot.pointCount
  const pos = c === null ? `${n}` : `${n}/${c}`
  const s = props.snapshot.pointSerial
  return s === null ? pos : `#${s} ${pos}`
})

// ---- single-point input buffer (PI-D8) ---------------------------------------------------------
const form = reactive({ timeSec: 0, baseFreq: 0, beatFreq: 0, volL: 0, volR: 0 })
// Re-seed the buffer only when the MODEL form values actually change (a new target, an applied edit,
// an undo) — never on an unrelated snapshot recompute, so mid-typing is not clobbered. A stable value
// key (not object identity) drives the watch.
const formKey = computed<string>(() => {
  const f = props.snapshot.form
  return f === null ? 'none' : `${f.timeSec},${f.baseFreq},${f.beatFreq},${f.volL},${f.volR}`
})
watch(formKey, () => {
  const f = props.snapshot.form
  if (f === null) return
  form.timeSec = f.timeSec
  form.baseFreq = f.baseFreq
  form.beatFreq = f.beatFreq
  form.volL = f.volL
  form.volR = f.volR
}, { immediate: true })

const volume = computed(() => (form.volL + form.volR) / 2)
const balance = computed(() => {
  const s = form.volL + form.volR
  return s <= 0 ? 0 : (form.volR - form.volL) / s
})
function setVolume(v: number): void {
  const clamp = (x: number): number => Math.max(0, Math.min(1, x))
  const cur = volume.value
  if (props.snapshot.mono || cur <= 0) {
    form.volL = round3(clamp(v))
    form.volR = round3(clamp(v))
    return
  }
  const f = v / cur
  form.volL = round3(clamp(form.volL * f))
  form.volR = round3(clamp(form.volR * f))
}
function setBalance(b: number): void {
  const clamp = (x: number): number => Math.max(0, Math.min(1, x))
  const s = form.volL + form.volR
  if (s <= 0) return
  const bb = Math.max(-1, Math.min(1, b))
  form.volL = round3(clamp((s * (1 - bb)) / 2))
  form.volR = round3(clamp((s * (1 + bb)) / 2))
}
function formValues(): PointFormValues {
  return { timeSec: Number(form.timeSec) || 0, baseFreq: Number(form.baseFreq) || 0, beatFreq: Number(form.beatFreq) || 0, volL: Number(form.volL) || 0, volR: Number(form.volR) || 0 }
}
/** JF3.5 (JF-D6): every field commits on blur/Enter — the journal makes an unwanted value cheap. */
function commitForm(): void {
  emit('action', { kind: 'apply', values: formValues() })
}

// ---- Alt+Arrow big-step (GT10.22) --------------------------------------------------------------
// The listener moved into use-field-big-step (TE3.1) because the table left this component and would
// have needed a second copy. This host claims only the SINGLE-POINT form's cells: they carry
// data-step-field without a data-step-row, which is exactly how the one old listener told them apart.
const { fieldStep } = useFieldBigStep((field, rowKey, direction) => {
  if (rowKey !== null) return false
  const rec = form as unknown as Record<string, number>
  rec[field] = ctrlStepValue(Number(rec[field]), field, direction)
  commitForm()
  return true
})
</script>

<style scoped>
.point-inspector-panel {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.point-inspector-panel__toolbar {
  display: flex;
  flex: 0 0 auto;
  padding: 2px 4px;
}

.point-inspector-panel__empty {
  flex: 1 1 auto;
  padding: 16px;
  text-align: center;
}

.point-inspector-panel__body {
  flex: 1 1 auto;
  overflow: auto;
  padding: 12px;
}

.point-inspector-panel__actions {
  align-items: center;
  display: flex;
  gap: 4px;
  padding: 8px;
}

.point-inspector-panel__vol-row {
  display: flex;
  gap: 8px;
}
.point-inspector-panel__vol-row > * {
  flex: 1 1 0;
  min-width: 0;
}

.point-inspector-panel__balance-slider {
  padding: 0 10px;
}

</style>
