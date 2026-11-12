<template>
  <!-- JF6.4 (owner 2026-08-03): the document's own properties, which the editor had no home for
       until now. The same PanelWindow chrome as every other panel here. Detach is off: the panel
       writes to the shared gtracks singleton, which a detached window would not have (the *Remote
       adapter pattern is only worth it for panels that earn it).
       NP3.5 (NP-D10/NP-D11): the panel is unchanged, its TITLE is not — «Свойства расписания» →
       «Свойства проекта», from the one key the menu item and the toolbar button also read. The
       field keys keep their `scheduleProps*` prefix: they name this panel's form, not the word the
       owner sees. -->
  <PanelWindow
    :state="panel"
    :title="t('audio.projectPropsTitle')"
    icon="tune"
    :allow-detach="false"
  >
    <div class="schedule-props__body">
      <div v-if="meta === null" class="text-body2 text-grey-7">{{ t('audio.schedulePropsNoFile') }}</div>
      <template v-else>
        <!-- SPC2.2 (владелец 2026-08-20: «каждая новая буква попадает в жунал изменений… нужно
             чтобы туда попадало только финальное значение по аналогии с названием голоса»):
             каждое печатаемое поле набирается в ЛОКАЛЬНЫЙ буфер и фиксируется по Enter/blur, и
             только так (QA-I12) — покадрового коммита (шаг журнала и запись в файл на каждую
             букву) здесь больше нет. Буфер — общий модуль commit-buffer.ts, тот же, что держит
             имя голоса (SPC-D1). Кнопки «Применить» по-прежнему нет: фиксация и есть правка.
             Слушателям @keyup.enter/@blur передаётся ИМЯ поля — примитив: подменяемый объект в
             проваливающемся слушателе Quasar протухает навсегда (F-0002). -->
        <q-input
          dense outlined
          :model-value="fields.display('title')"
          :label="t('audio.schedulePropsName')"
          @update:model-value="(v) => fields.input('title', v)"
          @keyup.enter="commitField('title')"
          @blur="commitField('title')"
        />
        <q-input
          dense outlined class="q-mt-sm"
          :model-value="fields.display('author')"
          :label="t('audio.schedulePropsAuthor')"
          @update:model-value="(v) => fields.input('author', v)"
          @keyup.enter="commitField('author')"
          @blur="commitField('author')"
        />
        <!-- Описание многострочное, поэтому Enter здесь — перевод строки, а не фиксация:
             фиксирует только уход из поля (и закрытие панели, см. onBeforeUnmount). -->
        <q-input
          dense outlined class="q-mt-sm"
          type="textarea"
          autogrow
          :model-value="fields.display('description')"
          :label="t('audio.schedulePropsDescription')"
          @update:model-value="(v) => fields.input('description', v)"
          @blur="commitField('description')"
        />
        <div class="row q-col-gutter-sm q-mt-xs">
          <div class="col">
            <q-input
              dense outlined
              type="number" min="1" step="1"
              :model-value="fields.display('loopCount')"
              :label="t('audio.schedulePropsLoops')"
              @update:model-value="(v) => fields.input('loopCount', v)"
              @keyup.enter="commitField('loopCount')"
              @blur="commitField('loopCount')"
            />
          </div>
          <div class="col">
            <q-input
              dense outlined readonly
              :model-value="durationLabel"
              :label="t('audio.schedulePropsDuration')"
              :hint="t('audio.schedulePropsDurationHint')"
            />
          </div>
        </div>
        <!-- JF-D16 + owner 2026-08-04 («Поля "Повторов" и "Циклическое расписание" должны находиться
             рядом»): both answer the same question — how the schedule REPEATS — so the flag sits
             directly under the loop count, with nothing between them. -->
        <q-toggle
          class="q-mt-xs"
          dense
          data-testid="schedule-props-cyclic"
          :model-value="meta.cyclic"
          :label="t('audio.menuCyclicSchedule')"
          @update:model-value="(v: boolean) => patch({ cyclic: v })"
        />
        <div class="text-caption text-grey-7 q-mt-xs">{{ t('audio.schedulePropsCyclicHint') }}</div>
        <div class="row q-col-gutter-sm q-mt-sm">
          <div class="col">
            <q-input
              dense outlined
              type="number" min="0" max="1" step="0.01"
              :model-value="fields.display('overallVolL')"
              :label="t('audio.schedulePropsVolL')"
              @update:model-value="(v) => fields.input('overallVolL', v)"
              @keyup.enter="commitField('overallVolL')"
              @blur="commitField('overallVolL')"
            />
          </div>
          <div class="col">
            <q-input
              dense outlined
              type="number" min="0" max="1" step="0.01"
              :model-value="fields.display('overallVolR')"
              :label="t('audio.schedulePropsVolR')"
              @update:model-value="(v) => fields.input('overallVolR', v)"
              @keyup.enter="commitField('overallVolR')"
              @blur="commitField('overallVolR')"
            />
          </div>
        </div>
        <!-- Флажки — дискретные жесты: один клик и есть фиксация, буфер им не нужен (SPC-D2). -->
        <q-toggle
          class="q-mt-sm"
          dense
          :model-value="meta.stereoSwap"
          :label="t('audio.schedulePropsStereoSwap')"
          @update:model-value="(v: boolean) => patch({ stereoSwap: v })"
        />
      </template>
      <!-- lane-panel LNP1.2 (LNP-D5, владелец п. 3: «В «Свойства проекта»» — «Рядом с другими общими
           параметрами; но они не свойство файла, а предпочтение редактора»): раздел «Редактор». Переехал
           из низа «Списка треков» без смены хранения: режим перетаскивания точек и шкала базовой частоты —
           localStorage редактора (use-gtrack-lanes.ts, setPointDragMode/setBaseScaleMode), «Показывать
           выбранную точку» — синглтон use-follow-viewport (VF-D10; второй показ того же флага — на форме
           точки). Общие для всех проектов, в .gnaural не попадают — подпись раздела говорит это прямо.
           Вне v-else: раздел не про файл, ему не нужна модель документа. -->
      <!-- LNP3.3 (LNP-D16, владелец п. 9: «кнопка вылезает за рамку диалога, блок редактор нужно оформить красиво,
           добавить подсказки к кнопкам, а то не понятно что это такое»): переключатели без spread — по ширине своих
           вариантов, переносятся, а не вылезают; у каждого варианта подсказка, под переключателем — что делает
           выбранный. -->
      <div class="schedule-props__editor" data-schedule-props-editor>
        <q-separator class="q-my-md" />
        <div class="text-subtitle2">{{ t('audio.schedulePropsEditorTitle') }}</div>
        <div class="text-caption text-grey-7 q-mb-sm">{{ t('audio.schedulePropsEditorHint') }}</div>
        <div class="schedule-props__setting">
          <div class="schedule-props__setting-label">{{ t('audio.gtrackDragMode') }}</div>
          <q-btn-toggle
            :model-value="gtracks.pointDragMode.value"
            dense unelevated no-caps
            class="schedule-props__toggle"
            toggle-color="primary"
            data-editor-setting="point-drag-mode"
            :options="[
              { label: t('audio.gtrackDragMode_crossover'), value: 'crossover', slot: 'drag-crossover' },
              { label: t('audio.gtrackDragMode_clamp'), value: 'clamp', slot: 'drag-clamp' },
            ]"
            @update:model-value="(m: GTrackPointDragMode) => gtracks.setPointDragMode(m)"
          >
            <template #drag-crossover><app-tooltip>{{ t('audio.gtrackDragMode_crossoverHint') }}</app-tooltip></template>
            <template #drag-clamp><app-tooltip>{{ t('audio.gtrackDragMode_clampHint') }}</app-tooltip></template>
          </q-btn-toggle>
          <div class="schedule-props__setting-hint" data-editor-setting-hint="point-drag-mode">
            {{ gtracks.pointDragMode.value === 'clamp' ? t('audio.gtrackDragMode_clampHint') : t('audio.gtrackDragMode_crossoverHint') }}
          </div>
        </div>
        <!-- TS-D1 (owner 2026-07-18): global base-frequency display scale — log (classic auto) / linear.
             Only affects the base-frequency lanes. -->
        <div class="schedule-props__setting">
          <div class="schedule-props__setting-label">{{ t('audio.gtrackBaseScale') }}</div>
          <q-btn-toggle
            :model-value="gtracks.baseScaleMode.value"
            dense unelevated no-caps
            class="schedule-props__toggle"
            toggle-color="primary"
            data-editor-setting="base-scale"
            :options="[
              { label: t('audio.gtrackBaseScale_log'), value: 'log', slot: 'scale-log' },
              { label: t('audio.gtrackBaseScale_linear'), value: 'linear', slot: 'scale-linear' },
            ]"
            @update:model-value="(m: GTrackBaseScale) => gtracks.setBaseScaleMode(m)"
          >
            <template #scale-log><app-tooltip>{{ t('audio.gtrackBaseScale_logHint') }}</app-tooltip></template>
            <template #scale-linear><app-tooltip>{{ t('audio.gtrackBaseScale_linearHint') }}</app-tooltip></template>
          </q-btn-toggle>
          <div class="schedule-props__setting-hint" data-editor-setting-hint="base-scale">
            {{ gtracks.baseScaleMode.value === 'linear' ? t('audio.gtrackBaseScale_linearHint') : t('audio.gtrackBaseScale_logHint') }}
          </div>
        </div>
        <!-- VF-D7: set с явным значением, не тогл. -->
        <div class="schedule-props__setting">
          <q-checkbox
            :model-value="followViewport"
            dense size="xs"
            class="schedule-props__setting-label"
            :label="t('audio.gtrackFollowViewport')"
            data-follow-viewport
            @update:model-value="(v: boolean | null) => setFollowViewport(v === true)"
          >
            <app-tooltip>{{ t('audio.gtrackFollowViewportHint') }}</app-tooltip>
          </q-checkbox>
          <div class="schedule-props__setting-hint">{{ t('audio.gtrackFollowViewportHint') }}</div>
        </div>
      </div>
    </div>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'
import AppTooltip from '@tooltip/AppTooltip.vue'
import { useSchedulePropsPanelState } from '../stores/schedule-props-panel'
import { useSharedGtrackLanes, type GTrackPointDragMode } from '../composables/use-gtrack-lanes'
import type { GTrackBaseScale } from '../composables/gtrack-render'
import { useFollowViewport } from '../composables/use-follow-viewport'
import { useCommitBuffers } from '../composables/commit-buffer'
import type { GTrackScheduleMeta } from '../composables/gtrack-model'
import { formatTime } from '../composables/time-format'

const { t } = useI18n()
const panel = useSchedulePropsPanelState()
const gtracks = useSharedGtrackLanes()
// LNP1.2: «Показывать выбранную точку» — тот же синглтон, что читает форма точки (VF-D10).
const { followViewport, setFollowViewport } = useFollowViewport()

const meta = computed(() => gtracks.scheduleMeta.value)
// JF7.6: the duration is DERIVED from the points, so it is shown and never typed.
const durationLabel = computed(() => formatTime(gtracks.durationSec.value, 'hms'))

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0)

/** SPC2.2: печатаемые поля формы. Флажки сюда не входят — они фиксируются кликом. */
type ScheduleField = 'title' | 'author' | 'description' | 'loopCount' | 'overallVolL' | 'overallVolR'

// SPC-D1: тот же буфер, что у имени голоса. Читатель модели отдаёт undefined, когда файла нет —
// тогда фиксировать некуда, и буферы уходят пересевом (см. commit-buffer.ts).
const fields = useCommitBuffers<ScheduleField>((aField) => {
  const m = meta.value
  if (m === null) return undefined
  const value = m[aField]
  return typeof value === 'number' ? String(value) : value
})

// Перестройка модели (наша запись, отмена, правка снаружи) — пересев буферов: набор с
// НЕИЗМЕНИВШИМСЯ значением переживает её, сдвинувшееся значение показывается правдой модели.
watch(meta, () => { fields.reseed() })

/**
 * SPC-D2: разбор и клампы живут ЗДЕСЬ, на фиксации, — ровно те же, что раньше стояли на каждом
 * нажатии клавиши. Буфер хранит сырую строку, поэтому недонабранное («», «-», «0.») превращается
 * в число один раз и по тем же правилам: повторов не меньше одного, громкость в 0..1.
 */
function patchOf(aField: ScheduleField, aRaw: string): Partial<GTrackScheduleMeta> {
  switch (aField) {
    case 'title': return { title: aRaw }
    case 'author': return { author: aRaw }
    case 'description': return { description: aRaw }
    case 'loopCount': return { loopCount: Math.max(1, Math.round(Number(aRaw) || 1)) }
    case 'overallVolL': return { overallVolL: clamp01(Number(aRaw)) }
    case 'overallVolR': return { overallVolR: clamp01(Number(aRaw)) }
  }
}

function commitField(aField: ScheduleField): void {
  const raw = fields.commit(aField)
  if (raw !== null) patch(patchOf(aField, raw))
  // Отработавший буфер уходит сразу: поле обязано показать то, что модель ПРИНЯЛА (число
  // разобрано, громкость подрезана), а не то, что было набрано.
  fields.reseed()
}

// SPC-D3 (риск QA-I23): закрытие панели — Esc, крестик, докинг — размонтирует поля БЕЗ браузерного
// blur, и незафиксированный набор иначе умер бы молча. Закрытие поверхности = уход из поля; всё
// недобранное уходит ОДНОЙ транзакцией, то есть одним шагом журнала (QA-I04).
onBeforeUnmount(() => {
  const committed = fields.commitAll()
  if (committed.length === 0) return
  let combined: Partial<GTrackScheduleMeta> = {}
  for (const { key, value } of committed) combined = { ...combined, ...patchOf(key, value) }
  patch(combined)
})

function patch(aPatch: Partial<GTrackScheduleMeta>): void {
  gtracks.setScheduleMeta(aPatch)
}
</script>

<style scoped lang="scss">
/* LNP3.3 (LNP-D16): тело панели прокручивается само. Без этого форма, не влезшая по высоте, обрезалась нижней рамкой
   панели (плавающая PanelWindow — overflow: hidden), и до раздела «Редактор» было не добраться — это и была «кнопка
   вылезает за рамку диалога» на снимке владельца (замер T-192: по ширине варианты помещались и при 280px). */
.schedule-props__body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 260px;
  overflow-y: auto;
  padding: 12px;
}
/* LNP3.3 (LNP-D16): настройка редактора — подпись, переключатель, строка «что делает выбранное». */
.schedule-props__setting {
  margin-top: 10px;
}
.schedule-props__setting-label {
  font-size: 13px;
  font-weight: 500;
  margin-bottom: 4px;
}
/* Без spread: ширина — по вариантам; не влезло — варианты переносятся, рамку не пересекают. */
.schedule-props__toggle {
  border: 1px solid rgba(148, 163, 184, 0.4);
  flex-wrap: wrap;
  max-width: 100%;
}
.schedule-props__setting-hint {
  font-size: 12px;
  margin-top: 4px;
  opacity: 0.7;
}
</style>
