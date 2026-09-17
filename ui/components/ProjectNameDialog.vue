<template>
  <!-- new-project NP3.4 (NP-D4 «Сохранить как» / NP-D5 «Переименовать») — ФОРМА ИМЕНИ ПРОЕКТА.
       Та же оснастка PanelWindow, что у всех форм редактора: плана шага требование дословное —
       «форма имени (штатный `PanelWindow`, валидация имени файла Windows)».

       ОТРЫВ ВЫКЛЮЧЕН (`allow-detach=false`), как у «Свойств проекта», и по той же причине: форма
       пишет в общие синглтоны (стор запроса, стор аудио), которых у отдельного окна нет, а
       заводить ради двух полей remote-адаптер незачем.

       СЛУШАТЕЛИ — ТОЛЬКО ОБЪЯВЛЕННЫМИ emit-ами. Корень этого компонента — PanelWindow, а его
       собственный корень — `<Teleport>`: атрибут или слушатель, попавший во fallthrough, молча
       теряется (F-0039, F-0051). Поэтому у формы объявленный контракт: `confirm(name)` и `cancel`,
       и никаких «просто навесим @close снаружи». -->
  <PanelWindow
    :state="panel"
    :title="t(titleKey)"
    :icon="icon"
    :allow-detach="false"
    @close="emit('cancel')"
  >
    <div class="project-name__body">
      <!-- Буфера commit-buffer здесь нет намеренно: в отличие от «Свойств проекта», набор в этом
           поле НИЧЕГО не правит по дороге — ни модели, ни файла, ни журнала. Правка случается один
           раз, по кнопке, и локального ref для неё достаточно. -->
      <!-- data-testid — для uitest-сценария NP3.4: подписи зависят от языка, а у поля ввода нет
           иконки, по которой его можно адресовать (тот же приём, что у «schedule-props-cyclic»).
           ВНИМАНИЕ, ЗАМЕРЕНО: QInput — не QToggle. Непропсовый атрибут он проваливает на НАТИВНЫЙ
           `input.q-field__native`, а не на корень поля, поэтому адресовать поле надо селектором
           `input[data-testid="project-name-input"]`; `[data-testid=…] input` не находит НИЧЕГО.
           У соседних кнопок иначе — корень QBtn и есть `button`, там атрибут садится на него. -->
      <q-input
        dense
        outlined
        autofocus
        data-testid="project-name-input"
        :model-value="typedName"
        :label="t('audio.projectNameField')"
        :disable="store.busy"
        :error="problem !== null"
        :error-message="problemMessage"
        @update:model-value="onInput"
        @keyup.enter="onConfirm"
        @keyup.esc="emit('cancel')"
      />

      <!-- Куда в итоге ляжет документ. Показывается ВСЕГДА, потому что у копии каталог может
           отличаться от каталога исходника: по NP-D1 «Сохранить как» предлагает `documents/`, и
           владелец имеет право увидеть это до нажатия, а не после. -->
      <div class="project-name__hint text-caption text-grey-7">{{ t('audio.projectNameTargetHint', { path: targetPath }) }}</div>

      <!-- NP-D4/NP-D5: у noname ОБА пункта — копия со сбросом. Молчать об этом нельзя: владелец
           нажал «Переименовать», а получит копию и пустой noname. -->
      <div v-if="noname" class="project-name__hint text-caption text-grey-7">{{ t('audio.projectNameNonameHint') }}</div>

      <!-- Отказ ручки показывается ЗДЕСЬ, а не плашкой поверх окна: он относится к набранному
           имени, и владелец правит имя, не закрывая формы. -->
      <q-banner v-if="failure !== null" dense class="bg-negative text-white q-mt-sm">
        {{ t(failure.titleKey, { reason: t(failure.reasonKey, failure.params) }) }}
      </q-banner>
    </div>

    <template #footer>
      <div class="project-name__actions row justify-end q-gutter-sm">
        <q-btn
          flat
          no-caps
          data-testid="project-name-cancel"
          :label="t('audio.cancel')"
          :disable="store.busy"
          @click="emit('cancel')"
        />
        <q-btn
          unelevated
          no-caps
          color="primary"
          data-testid="project-name-confirm"
          :label="t(confirmKey)"
          :disable="problem !== null || store.busy"
          :loading="store.busy"
          @click="onConfirm"
        />
      </div>
    </template>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'

import { checkProjectName, projectNameProblemKey, replaceFileName } from '../composables/project-name-rules'
import { useProjectNameStore } from '../stores/project-name'
import { useProjectNamePanelState } from '../stores/project-name-panel'

const emit = defineEmits<{ confirm: [name: string]; cancel: [] }>()

const { t } = useI18n()
const panel = useProjectNamePanelState()
const store = useProjectNameStore()

// Память «Setup-order TDZ in composables»: сначала состояние, потом производные, ПОТОМ наблюдатели.
const typedName = ref('')

const request = computed(() => store.request)
const failure = computed(() => store.failure)
const noname = computed<boolean>(() => request.value?.noname === true)
const isRename = computed<boolean>(() => request.value?.mode === 'rename')

const titleKey = computed<string>(() =>
  isRename.value ? 'audio.projectNameRenameTitle' : 'audio.projectNameSaveAsTitle')
const confirmKey = computed<string>(() =>
  isRename.value ? 'audio.projectNameConfirmRename' : 'audio.projectNameConfirmSaveAs')
const icon = computed<string>(() => (isRename.value ? 'drive_file_rename_outline' : 'save_as'))

const check = computed(() => checkProjectName(typedName.value))
const problem = computed(() => (check.value.ok ? null : check.value.problem))
const problemMessage = computed<string>(() =>
  check.value.ok ? '' : t(projectNameProblemKey(check.value.problem), { detail: check.value.detail }))

/**
 * Итоговый путь. Для негодного имени показывается путь БЕЗ имени — тот же каталог с пустым хвостом:
 * подставлять сюда «почти понятое» имя значило бы обещать то, чего форма не отправит.
 */
const targetPath = computed<string>(() => {
  const pending = request.value
  if (pending === null) return ''
  return replaceFileName(pending.templatePath, check.value.ok ? check.value.fileName : '')
})

function onInput(aValue: string | number | null): void {
  typedName.value = aValue === null ? '' : String(aValue)
  // Память «Отказ принадлежит значению, а не полю»: гасит ЛЮБАЯ смена значения, а не только та,
  // которая исправила причину отказа.
  store.clearFailure()
}

function onConfirm(): void {
  if (!check.value.ok || store.busy) return
  emit('confirm', typedName.value)
}

// Панель @panel показывает содержимое только пока `open`; решение «форма нужна» принимает стор
// (страница монтирует нас по `request !== null`), поэтому здесь `open` просто следует за жизнью
// компонента — и уходит при размонтировании, чтобы персистированное значение не всплыло на старте.
onMounted(() => { panel.open = true })
onBeforeUnmount(() => { panel.open = false })

// Запрос может СМЕНИТЬСЯ под живой формой (пункт меню нажали второй раз, другой режим): поле
// обязано пересесть на новое имя, иначе владелец правил бы имя прошлого разговора.
watch(
  () => (request.value === null ? null : `${request.value.mode}|${request.value.sourcePath}`),
  () => { typedName.value = request.value?.initialName ?? '' },
  { immediate: true },
)
</script>

<style scoped lang="scss">
.project-name__body {
  padding: 12px;
  min-width: 320px;
}

.project-name__hint {
  margin-top: 4px;
  overflow-wrap: anywhere;
}

.project-name__actions {
  padding: 0 12px 12px;
}
</style>
