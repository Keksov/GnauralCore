<template>
  <!-- lint-problems-panel LP3.3 (LP-D9, бывший BK5): вместо ОДНОЙ кнопки «Исправить» — выбор.
       Владелец (2026-07-12): «подтянуть последнюю точку к первой; подтянуть первую к последней;
       игнорировать эту ошибку и больше не показывать». Диалог — стандартный q-dialog, а не своя
       форма: правило владельца про канонические формы.

       Варианты собирает optionsFor() по правилу диагностики. «Скрыть» есть у ЛЮБОГО правила,
       включая нечинибельные, — иначе список нечем разгрузить (в CandyWreck 340 строк). -->
  <q-dialog :model-value="diagnostic !== null" @update:model-value="(v: boolean) => { if (!v) emit('close') }">
    <q-card class="lint-fix-dialog">
      <q-card-section class="row items-center no-wrap q-gutter-sm">
        <!-- new-project NP-D7: у диагностики появился уровень `info` (голос без точек, голос из
             одной точки) — без этой ветки такой файл открывал диалог с жёлтым «предупреждением»
             о том, что предупреждением не является. Те же имя/цвет, что в LintProblemsPanel. -->
        <q-icon
          :name="diagnostic?.severity === 'error' ? 'error' : diagnostic?.severity === 'warning' ? 'warning' : 'info'"
          :color="diagnostic?.severity === 'error' ? 'negative' : diagnostic?.severity === 'warning' ? 'warning' : 'info'"
          size="24px"
        />
        <div class="text-subtitle1">{{ t('audio.gtrackDiagDialogTitle') }}</div>
      </q-card-section>

      <q-card-section v-if="diagnostic !== null" class="q-pt-none text-body2 text-grey-4">
        {{ t(diagnostic.messageKey, diagnostic.messageParams) }}
      </q-card-section>

      <q-list separator>
        <q-item
          v-for="opt in options"
          :key="opt.kind"
          clickable
          @click="choose(opt.kind)"
        >
          <q-item-section avatar style="min-width: 32px">
            <q-icon :name="opt.icon" :color="opt.kind === 'ignore' ? 'grey' : 'primary'" size="20px" />
          </q-item-section>
          <q-item-section>
            <q-item-label>{{ t(opt.labelKey) }}</q-item-label>
            <q-item-label caption class="lint-fix-dialog__hint">{{ t(opt.hintKey) }}</q-item-label>
          </q-item-section>
        </q-item>
      </q-list>

      <q-card-actions align="right">
        <q-btn flat no-caps :label="t('audio.cancel')" @click="emit('close')" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { GTrackDiagnostic } from '../composables/gtrack-lint'

/** Что пользователь выбрал. Применяет НЕ диалог, а панель: он только спрашивает. */
export type LintFixChoice = 'end-to-start' | 'start-to-end' | 'end-fade' | 'collapse-run' | 'ignore'

interface LintFixOption {
  readonly kind: LintFixChoice
  readonly labelKey: string
  readonly hintKey: string
  readonly icon: string
}

const props = defineProps<{ diagnostic: GTrackDiagnostic | null }>()
const emit = defineEmits<{ close: []; choose: [choice: LintFixChoice] }>()

const { t } = useI18n()

const IGNORE_OPTION: LintFixOption = {
  kind: 'ignore', labelKey: 'audio.gtrackDiagOptIgnore', hintKey: 'audio.gtrackDiagOptIgnoreHint', icon: 'visibility_off',
}

/**
 * Варианты по правилу. Порядок значим: сначала то, что чинит, последним — «скрыть», чтобы случайный
 * клик по первой строке не прятал проблему вместо исправления.
 */
function optionsFor(d: GTrackDiagnostic | null): LintFixOption[] {
  if (d === null) return []
  switch (d.rule) {
    case 'loop-click':
      return [
        { kind: 'end-to-start', labelKey: 'audio.gtrackDiagOptEndToStart', hintKey: 'audio.gtrackDiagOptEndToStartHint', icon: 'align_horizontal_left' },
        { kind: 'start-to-end', labelKey: 'audio.gtrackDiagOptStartToEnd', hintKey: 'audio.gtrackDiagOptStartToEndHint', icon: 'align_horizontal_right' },
        IGNORE_OPTION,
      ]
    case 'end-click':
      return [
        { kind: 'end-fade', labelKey: 'audio.gtrackDiagOptEndFade', hintKey: 'audio.gtrackDiagOptEndFadeHint', icon: 'trending_down' },
        IGNORE_OPTION,
      ]
    case 'zero-run':
      // Схлопывать нечего, когда правило не назвало место (такого сейчас не бывает, но контракт
      // диагностики допускает pointIndex === null — тогда остаётся только скрыть).
      return d.pointIndex === null
        ? [IGNORE_OPTION]
        : [
            { kind: 'collapse-run', labelKey: 'audio.gtrackDiagOptCollapseRun', hintKey: 'audio.gtrackDiagOptCollapseRunHint', icon: 'compress' },
            IGNORE_OPTION,
          ]
    default:
      return [IGNORE_OPTION]
  }
}

const options = computed<LintFixOption[]>(() => optionsFor(props.diagnostic))

function choose(kind: LintFixChoice): void {
  emit('choose', kind)
}
</script>

<style scoped lang="scss">
.lint-fix-dialog {
  max-width: 520px;
  min-width: 360px;
}

.lint-fix-dialog__hint {
  white-space: normal;
}
</style>
