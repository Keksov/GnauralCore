<template>
  <!-- PI3.2 (point-inspector-panel): the PURE «Параметры точки» view. Renders a PointInspectorSnapshot
       and emits exactly one PointInspectorAction per committed gesture — no composable/gtracks access.
       It owns only a transient INPUT BUFFER for the numeric fields (PI-D8): typing stays local until a
       blur/enter/Apply commits it as an action; the parent applies it and pushes an updated snapshot,
       which re-seeds the buffer. Used in-window (PointInspectorPanel) and in the detached child
       (PointInspectorRemote) alike. -->
  <div ref="rootEl" class="point-inspector-panel" :class="{ 'point-inspector-panel--horizontal': rowLayout }">
    <!-- Undo/redo apply to the whole model history — shown in every mode.
         NP5.1 (NP-D8): …всякий раз, когда история вообще есть. `editorOps` — объявленное поле
         снимка (см. point-inspector-model.ts), и «Диалог создания голоса» ставит его в false:
         черновик нового голоса не журналируется, и отменять в нём нечего. Пара вечно погашенных
         кнопок над формой была бы не «единым механизмом», а мёртвым хромом. -->
    <div v-if="snapshot.editorOps" class="point-inspector-panel__toolbar">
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
    <!-- Разделитель принадлежит панели журнала: без неё он был бы чертой ни над чем. -->
    <q-separator v-if="snapshot.editorOps" />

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
      <!-- PN1.3 (PN-D2, owner req 3.2): «Голос · Точка #<серийник> [ n ]/<всего>» — серийник остаётся
           текстовой меткой личности, редактируется только ПОЗИЦИОННЫЙ номер. Ключ
           audio.gtrackPointNumber прежний (PN-D7), но {n} теперь несёт только серийную часть («#7»);
           позиция и счёт верстаются вокруг редактора, читается строка по-прежнему. data-point-number
           на корне сохранён, у редактора свой стабильный хук data-point-number-editor (проба PN1.4).
           NP7.9 (NP-D36): номер гаснет и там, где хост форму НЕ ПЕРЕВОДИТ (`canNavigate`, объявленное
           поле снимка): в «Диалоге создания голоса» два редактора приколоты к своим позициям, и живой
           номер показал бы в шапке точку, которую форма не правит. -->
      <div
        v-if="snapshot.pointNumber != null"
        class="point-inspector-panel__identity text-caption text-grey"
        :data-point-number="snapshot.pointNumber"
        :data-point-serial="snapshot.pointSerial ?? undefined"
      >
        <span>{{ snapshot.voiceName }}{{ snapshot.voiceName !== '' ? ' · ' : '' }}{{ identityPrefix }}</span>
        <span class="point-inspector-panel__number-wrap">
          <q-input
            :model-value="numberBuf"
            class="point-inspector-panel__number"
            :style="{ width: numberEditorWidth }"
            data-point-number-editor
            dense borderless hide-bottom-space type="number"
            min="1" :max="snapshot.pointCount ?? undefined" step="1"
            :disable="!snapshot.canNavigate || snapshot.pointCount === 1"
            :aria-label="t('audio.gtrackPointNumberEditor')"
            @update:model-value="(v) => { numberBuf = v ?? '' }"
            @change="commitPointNumber"
            @blur="reseedPointNumberIfBlank"
          />
          <app-tooltip>{{ t('audio.gtrackPointNumberEditor') }}</app-tooltip>
        </span>
        <span v-if="snapshot.pointCount != null">/{{ snapshot.pointCount }}</span>
      </div>
      <!-- pcm-viz PCV-D20 (владелец п. 17): у точки клипа — строка-сведение над полями: файл, длина клипа,
           сколько звучит до следующей точки и обрезан ли. Только чтение: длительность задаёт время
           следующей точки. -->
      <div
        v-if="snapshot.clip !== null"
        class="point-inspector-panel__clip text-caption"
        data-point-clip-info
        :data-clip-kind="snapshot.clip.kind"
      >{{ clipInfoText }}</div>
      <!-- QA-I01: последняя точка на циклическом расписании. Её значения — копия первой, и правка молча возвращается;
           форма говорит об этом до того, как число набрано. -->
      <div v-if="snapshot.mirrorsFirst" class="point-inspector-panel__clip text-caption" data-point-mirrors-first>{{ t('audio.pointMirrorsFirst') }}</div>
      <div class="point-inspector-panel__body" :class="{ 'point-inspector-panel__body--columns': columnsLayout }">
        <!-- zero-anchor-chunks ZAC-D1 (F-0132): у ПЕРВОЙ точки голоса (позиционный номер 1 — и у живой
             точки, и у редактора первой точки в «Диалоге создания голоса») время только читается: она
             стоит на 0 с всегда, файл хранит длительности. Подсказка говорит почему. -->
        <span data-step-field="timeSec" style="display: contents">
          <q-input
            v-model.number="form.timeSec" class="point-inspector-panel__field"
            @update:model-value="(v) => liveField('timeSec', v)"
            dense outlined type="number" :step="fieldStep('0.01')" min="0"
            :readonly="firstPoint" :data-first-point-time="firstPoint ? '' : undefined"
            :label="t('audio.gtrackPointTime')" @blur="commitForm" @keyup.enter="commitForm"
            :error="timeOverLimit" hide-bottom-space
            :error-message="t('audio.gtrackPointTimeOverLimit', { max: GNAURAL_MAX_POINT_TIME_SEC })"
          >
            <app-tooltip v-if="firstPoint">{{ t('audio.gtrackFirstPointTimeLocked') }}</app-tooltip>
          </q-input>
        </span>
        <!-- Owner 2026-08-14: биения — СПРАВА от базовой частоты, парой.
             PCV-D20: у точки клипа пары нет — движок частоты у PCM-голоса не читает. Значения в буфере
             остаются точкиными и уходят в правку как есть. У точки «Шума» частот нет вовсе (NV-D9). -->
        <div v-if="snapshot.clip === null && pointHasFrequency(snapshot.form ?? {})" class="point-inspector-panel__pair">
          <span data-step-field="baseFreq" style="display: contents">
            <q-input
              v-model.number="form.baseFreq" class="point-inspector-panel__field"
              @update:model-value="(v) => liveField('baseFreq', v)"
              dense outlined type="number" :step="fieldStep('0.1')" min="0"
              :label="t('audio.gtrackPointBase')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
          <span data-step-field="beatFreq" style="display: contents">
            <q-input
              v-model.number="form.beatFreq" class="point-inspector-panel__field"
              @update:model-value="(v) => liveField('beatFreq', v)"
              dense outlined type="number" :step="fieldStep('0.1')" min="0"
              :label="t('audio.gtrackPointBeat')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
        </div>
        <!-- Derived controls (GT-D6): editing them maps back onto volL/volR. Owner 2026-08-14: общая
             громкость стоит ВЫШЕ отдельных каналов, слайдер баланса — под ними. -->
        <!-- sam-voice (SAM4.1): у точки голоса SAM слева от общей громкости стоит глубина — поле своего типа голоса
             (voice-point-params). Парой, а не своей строкой: так форма не становится выше, и прокрутка там, где её не
             было, не появляется. Без таких полей обёртка для раскладки не существует (display: contents), и форма
             прочих голосов прежняя. У «Шума» полей три (NV4.1): лишняя пара встаёт строкой выше, на место частот. -->
        <div
          v-for="(row, rowIndex) in ownRows" :key="rowIndex"
          :class="{ 'point-inspector-panel__pair': row.params.length > 0 }" :style="row.params.length > 0 ? undefined : { display: 'contents' }"
        >
          <span v-for="param in row.params" :key="param.key" :data-step-field="param.key" style="display: contents">
            <q-input
              v-model.number="form[param.key]" class="point-inspector-panel__field"
              @update:model-value="(v) => liveField(param.key, v)"
              dense outlined type="number" :step="fieldStep(String(param.fineStep), String(param.bigStep))" :min="param.min" :max="param.max"
              :label="t(param.labelKey)" @blur="commitForm" @keyup.enter="commitForm"
            >
              <app-tooltip v-if="waveSeconds(param, form[param.key]) !== null">{{ t('audio.noiseFlowRateHint', { sec: waveSeconds(param, form[param.key]) }) }}</app-tooltip>
            </q-input>
          </span>
          <q-input
            v-if="row.volume"
            :model-value="Number(volume.toFixed(3))" class="point-inspector-panel__field"
            dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
            :label="t('audio.gtrackMode_volume')"
            @update:model-value="(v) => { setVolume(Number(v) || 0); emitLive() }"
            @blur="commitForm" @keyup.enter="commitForm"
          />
        </div>
        <div class="point-inspector-panel__pair">
          <span data-step-field="volL" style="display: contents">
            <q-input
              v-model.number="form.volL" class="point-inspector-panel__field"
              @update:model-value="(v) => liveField('volL', v)"
              dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
              :label="t('audio.gtrackPointVolL')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
          <span data-step-field="volR" style="display: contents">
            <q-input
              v-model.number="form.volR" class="point-inspector-panel__field"
              @update:model-value="(v) => liveField('volR', v)"
              dense outlined type="number" :step="fieldStep('0.01')" min="0" max="1"
              :label="t('audio.gtrackPointVolR')" @blur="commitForm" @keyup.enter="commitForm"
            />
          </span>
        </div>
        <!-- Caption + slider are ONE block: in the row layout they must wrap together (a lone
             «Баланс: 0.42» torn off its slider reads as a stray label). -->
        <div v-if="!snapshot.mono" class="point-inspector-panel__balance">
          <div class="text-caption text-grey">{{ t('audio.gtrackMode_balance') }}: {{ balance.toFixed(2) }}</div>
          <div class="point-inspector-panel__balance-slider">
            <q-slider
              :model-value="balance" :min="-1" :max="1" :step="0.01" dense
              @update:model-value="(v) => { setBalance(v ?? 0); emitLive() }" @change="commitForm"
            />
          </div>
        </div>
      </div>
      <!-- NP5.1 (NP-D8): строка действий — про НАБОР точек и про редактор, а не про значения этой
           точки, поэтому она закрыта тем же объявленным полем, что и панель журнала. В «Диалоге
           создания голоса» набором распоряжается переключатель «две/одну/ноль» (требование
           владельца п. 7): «Удалить точку» спорила бы с ним, «Добавить точку →» приписывала бы
           точку к голосу, которого ещё нет, а «Показывать выбранную точку» — редакторская
           настройка при отсутствующем вьюпорте. Разделитель уходит вместе со строкой. -->
      <q-separator v-if="snapshot.editorOps" />
      <div v-if="snapshot.editorOps" class="point-inspector-panel__actions">
        <q-btn dense flat no-caps color="negative" icon="delete" :label="t('audio.gtrackDeletePoint')" @click="emit('action', { kind: 'delete-point' })" />
        <!-- NP6.1 (NP-D15, требование владельца п.12): `:disable="!snapshot.hasNext"` СНЯТ. Кнопка
             жива и на последней точке — там жест добавляет точку на шаг правее, и голос удлиняется.
             Серой ей остаётся быть нечему: на пустом голосе правило кладёт первую точку в нуль, а
             отказ сгенерированного голоса (GT3.7) и так живёт в модели. -->
        <q-btn dense flat no-caps icon="add" :label="t('audio.gtrackAddPointRight')" @click="emit('action', { kind: 'add-point-right' })" />
        <q-space />
        <!-- JF3.5 (JF-D6): the «автосохранение» checkbox and this Apply are gone — a field commits
             on blur/Enter, exactly like a table row (owner: «пусть поведение будет однообразно»). -->
        <!-- VF1.1 (VF-D2/VF-D9/VF-D10): «Показывать выбранную точку» — РЕДАКТОРСКАЯ настройка, не
             свойство точки: значение приходит зеркалом в снапшоте, а меняется действием контракта
             (set с явным значением, VF-D7), поэтому и в отсоединённом окне флажок ходит вместе с
             главным. Второй показ того же флага — в «Списке треков», блок «Свойства редактора».
             Стоит В СУЩЕСТВУЮЩЕЙ строке действий (nowrap-флекс) намеренно: отдельная строка
             подняла бы «хром» панели и сдвинула пороги раскладки PL7.4 против PL-D11. -->
        <q-checkbox
          dense size="xs"
          class="point-inspector-panel__follow text-caption"
          :model-value="snapshot.followViewport"
          :label="t('audio.gtrackFollowViewport')"
          data-follow-viewport
          @update:model-value="(v) => emit('action', { kind: 'set-follow-viewport', value: v === true })"
        >
          <app-tooltip>{{ t('audio.gtrackFollowViewportHint') }}</app-tooltip>
        </q-checkbox>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PointTableView from './PointTableView.vue'
import { ctrlStepValue } from '../composables/gtrack-render'
import { formBufIsPristine } from '../composables/point-inspector-model'
import { formatClipSec } from '../composables/pcm-clip-capsules'
import type { PointFormValues, PointInspectorAction, PointInspectorSnapshot } from '../composables/point-inspector-model'
import { VOICE_POINT_PARAMS, mapPointValues, pointHasFrequency, voicePointParamsIn, waveSeconds, type VoicePointParam, type VoicePointValues } from '../composables/voice-point-params'
import { useFieldBigStep } from '../composables/use-field-big-step'
import { GNAURAL_MAX_POINT_TIME_SEC, pointTimeOverEngineLimit } from '../composables/voice-duration-limit'

const props = defineProps<{ snapshot: PointInspectorSnapshot }>()
const emit = defineEmits<{ action: [action: PointInspectorAction] }>()

const { t } = useI18n()
const round3 = (x: number): number => Math.round(x * 1000) / 1000

// PS-D3 (owner req 4): «Точка #<серийник> <номер>/<всего>» — одна форма имени точки на всех
// поверхностях (канва-тултип, журнал, форма). Легаси-точка без серийника деградирует до позиции.
// PN1.3 (PN-D7): общей осталась ФОРМА имени, а не способ сборки — здесь ключ отдаёт только
// «Точка #7», позиция ушла в редактор, «/N» верстается следом.
const identityPrefix = computed<string>(() => {
  const s = props.snapshot.pointSerial
  return t('audio.gtrackPointNumber', { n: s === null ? '' : `#${s}` }).trim()
})

// ---- clip info (pcm-viz PCV-D20) ---------------------------------------------------------------
// Числа — тем же форматом, что подсказка над блоком (formatClipSec): форма и подсказка говорят об одном.
const clipInfoText = computed<string>(() => {
  const c = props.snapshot.clip
  if (c === null) return ''
  switch (c.kind) {
    case 'no-file': return t('audio.pointClipInfoNoFile')
    case 'no-launch': return t('audio.pointClipInfoNoLaunch', { file: c.file })
    case 'unknown': return t('audio.pointClipInfoUnknown', { file: c.file })
    case 'refused': return t('audio.pointClipInfoRefused', { file: c.file, reason: c.reason })
    case 'sounds': {
      const clip = formatClipSec(c.clipSec)
      if (c.truncated) return t('audio.pointClipInfoTruncated', { file: c.file, play: formatClipSec(c.playSec), clip })
      const gap = c.entrySec === null ? 0 : c.entrySec - c.clipSec
      return gap > 0.005
        ? t('audio.pointClipInfoWholeGap', { file: c.file, clip, gap: formatClipSec(gap) })
        : t('audio.pointClipInfoWhole', { file: c.file, clip })
    }
  }
  return ''
})

// ---- point-number editor (PN1.3, PN-D2/PN-D3) --------------------------------------------------
// Локальный буфер позиционного номера. Пересев: по смене pointNumber (переход состоялся, снапшот
// пришёл) И немедленно после эмита локальным клампом — кламп к ТЕКУЩЕМУ номеру («99» на последней
// точке) не меняет ни селекцию, ни pointNumber, снапшот не приходит, и ждать его пересевом нельзя
// (отказ принадлежит значению, а не полю).
const numberBuf = ref<number | string>(1)
watch(() => props.snapshot.pointNumber, (n) => {
  if (n !== null) numberBuf.value = n
}, { immediate: true })

/** PN-D3: ЕДИНСТВЕННЫЙ путь коммита — @change (клик стрелки, Enter, blur с изменённым значением).
 *  Значение из change приходит строкой — приводим явно; Event-объект (на всякий) игнорируем в
 *  пользу буфера, который update:model-value держит актуальным. */
function commitPointNumber(aValue: unknown): void {
  const cur = props.snapshot.pointNumber
  const count = props.snapshot.pointCount
  if (cur === null || count === null) return
  const raw = (typeof aValue === 'string' || typeof aValue === 'number')
    ? String(aValue).trim()
    : String(numberBuf.value).trim()
  const n = Number(raw)
  if (raw === '' || !Number.isFinite(n)) { numberBuf.value = cur; return } // пустое/NaN — только пересев
  const clamped = Math.max(1, Math.min(count, Math.round(n)))
  numberBuf.value = clamped // пересев сразу, не дожидаясь снапшота (PN-D3)
  emit('action', { kind: 'select-point-number', pointNumber: clamped })
}
/** PN-D3: за blur остаётся только пересев пустого/NaN буфера — change такого значения не несёт. */
function reseedPointNumberIfBlank(): void {
  const cur = props.snapshot.pointNumber
  if (cur === null) return
  const raw = String(numberBuf.value).trim()
  if (raw === '' || !Number.isFinite(Number(raw))) numberBuf.value = cur
}
/** Ширина по числу разрядов N — поле держит и трёхзначный номер, не расползаясь на «/N». */
const numberEditorWidth = computed<string>(() => {
  const digits = String(props.snapshot.pointCount ?? 1).length
  return `calc(${Math.max(2, digits)}ch + var(--pi-spin-w) + 8px)`
})

// ---- form layout (PL7.4 / PL-D11) --------------------------------------------------------------
// The COLUMN is the preferred shape (owner 2026-08-14: «предпочтение должно отдаваться расположению в
// столбик, а не в строку»). Docked under the tracks the panel is wide and short and the column no
// longer fits — but the answer is not a row: the fields carry on in a SECOND column, then a third
// («если не помещается в одну колонку, то нужно делать вторую, третью и т.п.»). Reading order stays
// top-to-bottom. The single row is the last resort — «когда по вертикали совсем нет места», i.e. a
// strip too low for even one field, where a column of any count would show nothing but a scrollbar.
//
// Both switches are computed from MEASURED sizes, never from a fitted height: how tall the blocks
// are, how many fit in the panel, how wide the resulting columns come out. Add a field and nothing
// here needs re-tuning. And because each decision is a pure function of the panel's box, the modes
// cannot ping-pong: the same box always yields the same answer.
const rootEl = ref<HTMLElement | null>(null)
const horizontal = ref(false)
const wrapColumns = ref(false)
/** Toolbar + identity + buttons + separators — everything the body does NOT get. Column shape only. */
let chromeHeightPx: number | null = null
let ro: ResizeObserver | null = null

/** The row layout needs room for at least two field columns; below that it is a column in disguise. */
function rowMinWidthPx(aEl: HTMLElement): number {
  const raw = Number.parseFloat(getComputedStyle(aEl).getPropertyValue('--pi-field-w'))
  return (Number.isFinite(raw) ? raw : 168) * 2 + 24
}

/**
 * ОДНА ширина поля на всю форму (owner 2026-08-14: «все поля ввода на форме должны
 * уменьшаться/увеличиваться одновременно» — раньше одиночное поле держало идеал, пока поле в паре
 * уже ужалось вдвое). Ширина — половина строки формы: столько занимает поле, когда пара стоит в
 * ряд, и ровно столько же получает одиночное поле над ней. Не шире идеала и не уже минимума; ниже
 * минимума пара всё равно не помещается в строку, и там мерилом становится вся строка.
 */
function fieldWidthPx(aRoot: HTMLElement, aAvailPx: number): number {
  const style = getComputedStyle(aRoot)
  const num = (aName: string, aFallback: number): number => {
    const raw = Number.parseFloat(style.getPropertyValue(aName))
    return Number.isFinite(raw) ? raw : aFallback
  }
  const ideal = num('--pi-field-w', 168)
  const floor = num('--pi-field-min-w', 105)
  const gap = num('--pi-pair-gap', 8)
  return aAvailPx >= floor * 2 + gap
    ? Math.min(ideal, Math.floor((aAvailPx - gap) / 2))
    : Math.min(ideal, aAvailPx)
}

/** The body's real flex items: the `display: contents` spans hand their child over to the flex box. */
function flexItems(aBody: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const child of Array.from(aBody.children) as HTMLElement[]) {
    if (getComputedStyle(child).display === 'contents') out.push(...(Array.from(child.children) as HTMLElement[]))
    else out.push(child)
  }
  return out
}

/** How wide `aItems` come out when flexbox packs them into columns of `aBoxH` — its own greedy fill. */
function packedWidthPx(aItems: readonly HTMLElement[], aBoxH: number, aGapY: number, aGapX: number): number {
  let total = 0
  let colW = 0
  let colH = 0
  for (const item of aItems) {
    const h = item.offsetHeight
    if (colH > 0 && colH + aGapY + h > aBoxH) {
      total += colW + aGapX
      colW = 0
      colH = 0
    }
    colH += (colH > 0 ? aGapY : 0) + h
    colW = Math.max(colW, item.offsetWidth)
  }
  return total + colW
}

function measure(): void {
  const root = rootEl.value
  if (root === null) return
  const body = root.querySelector<HTMLElement>('.point-inspector-panel__body')
  if (body === null) return
  const items = flexItems(body)
  if (items.length === 0) return
  const style = getComputedStyle(body)
  // clientWidth — это content + padding, а поля живут только в content-боксе: без вычета отступов
  // расчёт считает строку шире, чем она есть, и пара переносится раньше времени.
  const contentW = (aEl: HTMLElement, aStyle: CSSStyleDeclaration): number =>
    aEl.clientWidth - (Number.parseFloat(aStyle.paddingLeft) || 0) - (Number.parseFloat(aStyle.paddingRight) || 0)
  // Ширина полей — ПЕРВЫМ делом: от неё зависят размеры блоков, по которым ниже считаются колонки.
  // В строке ширину тела задают сами поля (оно flex-item по содержимому), поэтому там мерилом
  // остаётся панель — иначе расчёт гнался бы за собственным хвостом.
  const avail = horizontal.value ? contentW(root, getComputedStyle(root)) : contentW(body, style)
  root.style.setProperty('--pi-field-cur', `${fieldWidthPx(root, avail)}px`)
  // In the ROW shape the body shares one wrapping line with the toolbar and the buttons, so its own
  // height says nothing about what a column would get — the height remembered from the column shape
  // does. Deriving both switches from the same number is what keeps them from fighting each other.
  if (!horizontal.value) chromeHeightPx = Math.max(0, root.clientHeight - body.clientHeight)
  const boxH = Math.max(0, root.clientHeight - (chromeHeightPx ?? 0))
  const gapY = Number.parseFloat(style.rowGap) || 0
  const gapX = Number.parseFloat(style.columnGap) || 0

  const tallest = Math.max(...items.map((aItem) => aItem.offsetHeight))
  const wasHorizontal = horizontal.value
  horizontal.value = boxH < tallest && root.clientWidth >= rowMinWidthPx(root)

  const singleColumnH = items.reduce((aSum, aItem) => aSum + aItem.offsetHeight, 0) + gapY * (items.length - 1)
  // Second and third columns only when the first one is genuinely out of room AND they fit sideways —
  // in a panel too narrow for them, a horizontal scrollbar would be the worse trade.
  wrapColumns.value = !horizontal.value &&
    singleColumnH > boxH &&
    packedWidthPx(items, boxH, gapY, gapX) <= contentW(body, style)

  // A shape change moves the body itself, so the widths this pass read belong to the OLD shape (the
  // inline body of the row layout is far narrower than the column's). Settle on the new geometry.
  if (horizontal.value !== wasHorizontal) void nextTick(measure)
}

/** Only the single-point form re-flows: the table and the placeholder own their own layout. */
const rowLayout = computed<boolean>(() => horizontal.value && props.snapshot.mode === 'single')
const columnsLayout = computed<boolean>(() => wrapColumns.value && props.snapshot.mode === 'single')

onMounted(() => {
  measure()
  // Guarded like every other ResizeObserver in this codebase.
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => measure())
    if (rootEl.value !== null) ro.observe(rootEl.value)
  }
})
onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
  // PCV-D18: the panel closing or moving mid-typing still ends the edit it opened.
  if (liveSent) emit('action', { kind: 'live-end' })
})
// A mono/stereo or mode change resizes the CONTENT, not the panel box — no ResizeObserver tick fires,
// so re-measure by hand once the new markup is in the DOM.
watch(() => [props.snapshot.mode, props.snapshot.mono, voicePointParamsIn(props.snapshot.form ?? {}).length, props.snapshot.mirrorsFirst], () => void nextTick(measure))

// ---- single-point input buffer (PI-D8) ---------------------------------------------------------
const form = reactive<{ timeSec: number; baseFreq: number; beatFreq: number; volL: number; volR: number } & VoicePointValues>(
  { timeSec: 0, baseFreq: 0, beatFreq: 0, volL: 0, volR: 0 },
)
// The buffer has the fields of the voice's type exactly when the point has them (reseedForm): a SAM point — the depth.
const ownParams = computed<readonly VoicePointParam[]>(() => voicePointParamsIn(props.snapshot.form ?? {}))
/** Those fields in rows of two; the general volume ends the last row, alone where the voice has none of them. */
const ownRows = computed<ReadonlyArray<{ readonly params: readonly VoicePointParam[]; readonly volume: boolean }>>(() => {
  const params = ownParams.value
  const rows = []
  let from = 0
  for (; from + 2 <= params.length; from += 2) rows.push({ params: params.slice(from, from + 2), volume: false })
  return [...rows, { params: params.slice(from), volume: true }]
})
// point-time-bound PTB-D3 (F-0121): a typed time the engine cannot count. The field says so in words and
// the form applies nothing while it stands; the lanes layer refuses it too (the authority for every caller,
// the detached window included) and takes an open live edit back to where the typing began.
const timeOverLimit = computed<boolean>(() => pointTimeOverEngineLimit(form.timeSec))
// zero-anchor-chunks ZAC-D1 (F-0132): the form edits the voice's FIRST point (positional number 1) — its
// time stays at 0, so the field is read-only (the model pins it anyway, for every caller).
const firstPoint = computed<boolean>(() => props.snapshot.pointNumber === 1)
// PCV-D18: has this form sent a live value since its last commit (see emitLive)? Declared before the
// immediate re-seed watch below reads it.
let liveSent = false
// Re-seed the buffer only when the MODEL form values actually change (a new target, an applied edit,
// an undo) — never on an unrelated snapshot recompute, so mid-typing is not clobbered. A stable value
// key (not object identity) drives the watch.
const formKey = computed<string>(() => {
  const f = props.snapshot.form
  return f === null ? 'none' : `${f.timeSec},${f.baseFreq},${f.beatFreq},${f.volL},${f.volR},${VOICE_POINT_PARAMS.map((param) => f[param.key] ?? '').join(',')}`
})
// PCV-D18: WHICH point the form edits — a crossover re-sort moves the number, not the serial.
const targetKey = computed<string>(() => `${props.snapshot.voiceName}|${props.snapshot.pointSerial ?? `n${props.snapshot.pointNumber}`}`)
function reseedForm(): void {
  const f = props.snapshot.form
  if (f === null) return
  form.timeSec = f.timeSec
  form.baseFreq = f.baseFreq
  form.beatFreq = f.beatFreq
  form.volL = f.volL
  form.volR = f.volR
  for (const { key } of VOICE_POINT_PARAMS) {
    if (f[key] === undefined) delete form[key]
    else form[key] = f[key]
  }
}
watch([formKey, targetKey], ([, aTarget], [, aOldTarget]) => {
  if (liveSent) {
    // PCV-D18: the model moving under the typing is the typing itself coming back — re-seeding
    // would overwrite what is being typed (and a clamped «1» would eat the next digit).
    if (aTarget === aOldTarget) return
    // The target changed without a blur (keyboard navigation): its edit ends here, not on the
    // blur that may never come for it.
    liveSent = false
    emit('action', { kind: 'live-end' })
  }
  reseedForm()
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
  return { timeSec: Number(form.timeSec) || 0, baseFreq: Number(form.baseFreq) || 0, beatFreq: Number(form.beatFreq) || 0, volL: Number(form.volL) || 0, volR: Number(form.volR) || 0, ...mapPointValues(form, (value) => Number(value) || 0) }
}
function formIsPristine(): boolean {
  return formBufIsPristine(form, props.snapshot.form)
}
/** JF3.5 (JF-D6): every field commits on blur/Enter — the journal makes an unwanted value cheap.
 *  PN1.0 (PN-D9): but only what the user CHANGED — a pristine buffer stays silent. The composable
 *  reads the target at apply time, so once navigation makes the target movable, an unconditional
 *  blur-commit would write the old point's values into the new one (TD3.3, the form's turn). */
function commitForm(): void {
  const wasLive = liveSent
  liveSent = false
  // PTB-D3: a refused time commits nothing, and the field keeps what was typed with its error — re-seeding
  // would put the model's value back silently, and the refusal would vanish before it was read.
  const refused = timeOverLimit.value
  if (!refused && !formIsPristine()) emit('action', { kind: 'apply', values: formValues() })
  if (!wasLive) return
  // PCV-D18: what was typed is already in the model — the commit above had nothing new to send, so
  // the live edit is closed explicitly; then the form shows what the model kept (a clamp, a rounding).
  emit('action', { kind: 'live-end' })
  if (!refused) reseedForm()
}

// ---- live edit (pcm-viz PCV-D18, владелец п. 15) ------------------------------------------------
// «клип на графике должен сразу изменять свою позицию, а не дожидаться, когда фокус покинет
// редактор времени»: every change of a field goes to the model at once (`live: true`), and the
// field's blur/Enter (commitForm) closes the edit as ONE journal step. An unfinished entry («», «-»)
// is not a value — v-model.number leaves it a string — and waits for the next keystroke.
function liveField(aField: keyof typeof form, aValue: unknown): void {
  ;(form as Record<string, unknown>)[aField] = aValue // the same assignment v-model made, order-independent
  emitLive()
}
function emitLive(): void {
  const values = [form.timeSec, form.baseFreq, form.beatFreq, form.volL, form.volR, ...voicePointParamsIn(form).map((param) => form[param.key])]
  if (!values.every((v) => typeof v === 'number' && Number.isFinite(v))) return
  if (!liveSent && formIsPristine()) return
  liveSent = true
  emit('action', { kind: 'apply', values: formValues(), live: true })
}

// ---- Alt+Arrow big-step (GT10.22) --------------------------------------------------------------
// The listener moved into use-field-big-step (TE3.1) because the table left this component and would
// have needed a second copy. This host claims only the SINGLE-POINT form's cells: they carry
// data-step-field without a data-step-row, which is exactly how the one old listener told them apart.
const { fieldStep } = useFieldBigStep((field, rowKey, direction) => {
  if (rowKey !== null) return false
  // ZAC-D1: the first point's time field is read-only — Alt+Arrow claims the key and changes nothing.
  if (field === 'timeSec' && firstPoint.value) return true
  const rec = form as unknown as Record<string, number>
  rec[field] = ctrlStepValue(Number(rec[field]), field, direction)
  commitForm()
  return true
})
</script>

<style scoped>
.point-inspector-panel {
  /* PL7.4: one width for every numeric field, in both orientations — enough for «Базовая частота,
     Гц» above a value, and the unit the row layout counts its columns in (see rowMinWidthPx). */
  --pi-field-w: 168px;
  /* Owner 2026-08-14: ниже этого поле нечитаемо — пара разъезжается в столбик, а не сжимается. */
  --pi-field-min-w: 105px;
  /* Зазор внутри пары. Живёт переменной, потому что то же число участвует в расчёте общей
     ширины поля (fieldWidthPx) — CSS и скрипт обязаны считать по одному зазору. */
  --pi-pair-gap: 8px;
  /* Ширина родных стрелок Chromium (~15px) плюс воздух: столько резервируется справа, чтобы
     значение не заезжало под них. Это размер браузерного контрола, а не подобранное число. */
  --pi-spin-w: 18px;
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

/* The identity line had no padding of its own and sat flush against the panel edge (the first letter
   of the voice name was clipped in a narrow dock) — it lines up with the fields below it now. */
.point-inspector-panel__clip {
  /* PCV-D20: строка-сведение клипа — подпись, не поле; переносится, а не растягивает форму. */
  padding: 0 12px 4px;
  color: var(--q-grey-5, #9e9e9e);
  overflow-wrap: anywhere;
}
.point-inspector-panel__identity {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  flex-wrap: nowrap;
  padding: 4px 12px 0;
}

/* PN1.3 (PN-D8): редактор номера — в высоту строки caption (line-height 20px), без рамки и
   плавающей метки: строка идентификации входит в «хром» раскладки PL7.4, и подросшая высота
   сдвинула бы пороги в сторону строчной раскладки против PL-D11. */
.point-inspector-panel__number-wrap {
  display: inline-flex;
  margin-left: 4px;
  position: relative;
}
.point-inspector-panel__number {
  font-size: inherit;
}
.point-inspector-panel__number :deep(.q-field__control) {
  height: 18px;
  min-height: 18px;
}
.point-inspector-panel__number :deep(.q-field__native) {
  /* Стрелки рисует браузер — тёмная схема, как у полей формы (SF16.1). */
  color-scheme: dark;
  line-height: 1;
  min-height: 0;
  padding: 0 var(--pi-spin-w) 0 4px;
  position: relative;
}
/* Та же геометрия родного спиннера, что у полей (SF16.1): колонка во всю высоту контрола, прижатая
   к правой границе. Рамки у borderless-поля нет — стрелки занимают весь padding-box. */
.point-inspector-panel__number :deep(input[type='number']::-webkit-inner-spin-button) {
  bottom: 0;
  margin: 0;
  position: absolute;
  right: 0;
  top: 0;
}

.point-inspector-panel__empty {
  flex: 1 1 auto;
  padding: 16px;
  text-align: center;
}

.point-inspector-panel__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  flex-wrap: nowrap;
  gap: 8px 12px;
  overflow: auto;
  padding: 12px;
}

/* PL-D11: не влезло в одну колонку — поля продолжаются второй, третьей… Порядок чтения остаётся
   сверху вниз; `align-content` прижимает колонки влево (иначе они растянулись бы на всю ширину). */
.point-inspector-panel__body--columns {
  align-content: flex-start;
  flex-wrap: wrap;
}

/* VF1.1: чекбокс делит nowrap-строку действий с кнопками — даём метке ужиматься многоточием,
   а не выталкивать строку за панель. Высоту строки он не меняет (dense/xs), поэтому «хром»
   панели и пороги раскладки PL7.4 остаются прежними. */
.point-inspector-panel__follow {
  min-width: 0;
  overflow: hidden;
}
.point-inspector-panel__follow :deep(.q-checkbox__label) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.point-inspector-panel__actions {
  align-items: center;
  display: flex;
  gap: 4px;
  padding: 8px;
}

/* PL7.4 (owner 2026-08-14): a number field never spans the panel — it is one field wide wherever the
   panel is docked. Ширину задаёт ОДНА величина на всю форму (--pi-field-cur, считает fieldWidthPx),
   поэтому одиночное поле и поле в паре меняются одновременно и всегда равны друг другу. Пока замер
   не сделан, действует идеал. */
.point-inspector-panel__field {
  flex: 0 0 auto;
  max-width: 100%;
  width: var(--pi-field-cur, var(--pi-field-w));
}

/* Owner 2026-08-14 (рис. 2): родные стрелки — не крошечный блок по центру поля, а колонка во всю
   высоту контрола, прижатая к его правой границе. Стрелки именно браузерные (SF16.1: «native arrows
   are the only stepper»), поэтому правится их геометрия, а не заводится свой степпер: убираем правый
   отступ рамки, делаем input контейнером позиционирования и растягиваем стрелки по его padding-box —
   без завязки на внутренние отступы Quasar под плавающую метку. */
.point-inspector-panel__field :deep(.q-field__control) {
  padding-right: 0;
}
.point-inspector-panel__field :deep(.q-field__native) {
  /* Стрелки рисует браузер, и без этой строки он рисует их по СВЕТЛОЙ схеме — во всю высоту поля
     это была бы белая полоса поперёк тёмной формы. Приложение дарк-онли (quasar.config dark: true). */
  color-scheme: dark;
  padding-right: var(--pi-spin-w);
  position: relative;
}
.point-inspector-panel__field :deep(input[type='number']::-webkit-inner-spin-button) {
  /* Owner 2026-08-14: стрелки — ВНУТРИ рамочки. Рамка outlined-поля Quasar рисуется по границе
     контрола (1px, радиус 4px), поэтому стрелки отступают ровно на её толщину и повторяют
     внутренний радиус (4−1): рамка остаётся целой, высота теряет только эту толщину. */
  border-radius: 0 3px 3px 0;
  bottom: 1px;
  margin: 0;
  position: absolute;
  right: 1px;
  top: 1px;
}

/* Пара полей в один ряд (база+биения, левый+правый канал). Ширина та же, что у блока баланса: два
   поля с зазором. Без неё контейнер (в отличие от самих полей) растягивался бы на всю панель — и
   расчёт колонок считал бы форму шире, чем она есть. */
.point-inspector-panel__pair {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: var(--pi-pair-gap);
  max-width: 100%;
  width: calc(var(--pi-field-cur, var(--pi-field-w)) * 2 + var(--pi-pair-gap));
}
/* Owner 2026-08-14: не хватает ширины на двоих — пара встаёт В СТОЛБИК, а не ужимается до
   непригодности. Поля пары той же общей ширины, что и одиночные, поэтому в узкой панели второе
   просто не помещается в строку и уезжает под первое. */

.point-inspector-panel__balance {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  max-width: 100%;
  width: calc(var(--pi-field-cur, var(--pi-field-w)) * 2 + var(--pi-pair-gap));
}
.point-inspector-panel__balance-slider {
  padding: 0 10px;
}

/* ---- row layout (PL7.4) --------------------------------------------------------------------- */
/* Wide-and-short panel: the ROOT becomes the wrapping row, so the toolbar, the point identity, the
   fields and the buttons all share it instead of stacking into a scrollbar. The separators are the
   column's furniture and go away with it. */
.point-inspector-panel--horizontal {
  align-content: flex-start;
  align-items: center;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 4px 12px;
  overflow: auto;
  padding: 6px 8px;
}
.point-inspector-panel--horizontal > .q-separator {
  display: none;
}
.point-inspector-panel--horizontal .point-inspector-panel__toolbar,
.point-inspector-panel--horizontal .point-inspector-panel__identity,
.point-inspector-panel--horizontal .point-inspector-panel__actions {
  flex: 0 0 auto;
  padding: 0;
}
.point-inspector-panel--horizontal .point-inspector-panel__body {
  align-items: center;
  flex: 0 1 auto;
  flex-direction: row;
  flex-wrap: wrap;
  min-width: 0;
  overflow: visible;
  padding: 0;
}
.point-inspector-panel--horizontal .point-inspector-panel__balance {
  align-items: center;
  flex-direction: row;
  gap: 8px;
}
/* Side by side the caption keeps its text and the slider takes what is left — a slider track sizes
   itself from its container, so on its own it would collapse to the thumb. */
.point-inspector-panel--horizontal .point-inspector-panel__balance > .text-caption {
  flex: 0 0 auto;
}
.point-inspector-panel--horizontal .point-inspector-panel__balance-slider {
  flex: 1 1 auto;
  min-width: 0;
}

</style>
