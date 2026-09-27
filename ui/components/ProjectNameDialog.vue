<template>
  <!-- new-project NP3.4 (NP-D4 «Сохранить как» / NP-D5 «Переименовать») — ФОРМА ИМЕНИ ПРОЕКТА.
       Та же оснастка PanelWindow, что у всех форм редактора: плана шага требование дословное —
       «форма имени (штатный `PanelWindow`, валидация имени файла Windows)».

       ОТРЫВ ВЫКЛЮЧЕН (`allow-detach=false`), как у «Свойств проекта», и по той же причине: форма
       пишет в общие синглтоны (стор запроса, стор аудио), которых у отдельного окна нет, а
       заводить ради двух полей remote-адаптер незачем.

       СЛУШАТЕЛИ — ТОЛЬКО ОБЪЯВЛЕННЫМИ emit-ами. Корень этого компонента — PanelWindow, а его
       собственный корень — `<Teleport>`: атрибут или слушатель, попавший во fallthrough, молча
       теряется (F-0039, F-0051). Поэтому у формы объявленный контракт: `confirm(name)`,
       `pickFolder` (NP7.3) и `cancel`, и никаких «просто навесим @close снаружи». -->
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
           владелец имеет право увидеть это до нажатия, а не после.
           NP7.3 (NP-D26, дословно: «Слева от имени текщей папки нужна кнопка для выбора папки»):
           кнопка стоит СЛЕВА от этой строки — строка и начинается с имени текущей папки. Открывает
           она ШТАТНЫЙ обозреватель «Открыть файл» в режиме выбора папки (своей формы не заводим —
           тот же приём, что у выбора аудиофайла голоса, PVF-D6); проводку делает страница, форма
           лишь объявляет желание emit-ом.
           У ПЕРЕИМЕНОВАНИЯ кнопки НЕТ, а не серая: оно переименовывает на месте (NP-D5), выбрать
           папку ему нечем ни сейчас, ни после правки имени — серая кнопка обещала бы условие, при
           котором она оживёт, а такого условия нет. Строка «Будет:» при этом остаётся и сама
           говорит, в какой папке документ останется. -->
      <div class="project-name__target row items-center no-wrap">
        <q-btn
          v-if="canChooseFolder"
          flat
          dense
          round
          size="sm"
          icon="folder_open"
          class="project-name__folder-btn"
          data-testid="project-name-folder"
          :aria-label="t('audio.projectNameChooseFolder')"
          :disable="store.busy"
          @click="emit('pickFolder')"
        >
          <app-tooltip>{{ t('audio.projectNameChooseFolder') }}</app-tooltip>
        </q-btn>
        <div class="project-name__hint text-caption text-grey-7" data-testid="project-name-target">{{ t('audio.projectNameTargetHint', { path: targetPath }) }}</div>
      </div>

      <!-- NP-D4/NP-D5: у noname ОБА пункта — копия со сбросом. Молчать об этом нельзя: владелец
           нажал «Переименовать», а получит копию и пустой noname. NP7.4 (NP-D27): из формы «Новый»
           после копии открывается НЕ копия, а чистый noname — и подсказка говорит именно это. -->
      <div v-if="noname" class="project-name__hint text-caption text-grey-7" data-testid="project-name-noname-hint">
        {{ handOver ? t('audio.projectNameNonameNewHint') : t('audio.projectNameNonameHint') }}
      </div>

      <!-- Отказ ручки показывается ЗДЕСЬ, а не плашкой поверх окна: он относится к набранному
           имени, и владелец правит имя, не закрывая формы. -->
      <q-banner v-if="failure !== null" dense class="bg-negative text-white q-mt-sm" data-testid="project-name-failure">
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
import AppTooltip from '@tooltip/AppTooltip.vue'

import {
  checkProjectTarget,
  joinProjectPath,
  projectNameProblemKey,
  typedNamePart,
} from '../composables/project-name-rules'
import { useProjectNameStore } from '../stores/project-name'
import { useProjectNamePanelState } from '../stores/project-name-panel'

/** `pickFolder` — NP7.3: владелец нажал кнопку выбора папки. Обозреватель открывает страница: у
 *  формы нет ни панели «Открыть файл», ни её адресата, и заводить их здесь значило бы вторую копию
 *  проводки, которая уже есть у выбора аудиофайла голоса. */
const emit = defineEmits<{ confirm: [name: string]; pickFolder: []; cancel: [] }>()

const { t } = useI18n()
const panel = useProjectNamePanelState()
const store = useProjectNameStore()

// Память «Setup-order TDZ in composables»: сначала состояние, потом производные, ПОТОМ наблюдатели.
const typedName = ref('')

const request = computed(() => store.request)
const failure = computed(() => store.failure)
const noname = computed<boolean>(() => request.value?.noname === true)
const isRename = computed<boolean>(() => request.value?.mode === 'rename')
/** NP-D27: копию попросила форма «Новый» — после неё откроется чистый noname, а не копия. */
const handOver = computed<boolean>(() => request.value?.afterCopy === 'hand-over')

const titleKey = computed<string>(() =>
  isRename.value ? 'audio.projectNameRenameTitle' : 'audio.projectNameSaveAsTitle')
const confirmKey = computed<string>(() =>
  isRename.value ? 'audio.projectNameConfirmRename' : 'audio.projectNameConfirmSaveAs')
const icon = computed<string>(() => (isRename.value ? 'drive_file_rename_outline' : 'save_as'))

/** Выбор папки есть только там, где зовётся копия: у noname «Переименовать» — тоже копия (NP-D5). */
const canChooseFolder = computed<boolean>(() => request.value?.plan.operation === 'copy')

/** NP7.3: набранное — имя или (у копии) полный путь; папку без пути в поле даёт стор. То же правило
 *  зовёт стор на подтверждении — форма и ручка не могут понять одно поле по-разному. */
const check = computed(() =>
  checkProjectTarget(typedName.value, store.folder, request.value?.plan.operation ?? 'copy'))
const problem = computed(() => (check.value.ok ? null : check.value.problem))
const problemMessage = computed<string>(() =>
  check.value.ok ? '' : t(projectNameProblemKey(check.value.problem), { detail: check.value.detail }))

/**
 * Итоговый путь. Для негодного имени показывается путь БЕЗ имени — та же папка с пустым хвостом:
 * подставлять сюда «почти понятое» имя значило бы обещать то, чего форма не отправит. Папка при
 * этом — уже та, что набрана в поле, если её удалось разобрать (`check.directory`).
 */
const targetPath = computed<string>(() => {
  if (request.value === null) return ''
  return check.value.ok ? check.value.path : joinProjectPath(check.value.directory, '')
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

// NP7.3: папку выбрали КНОПКОЙ — она главнее папки, набранной в поле раньше: иначе путь в поле
// молча перебил бы выбор, который владелец только что сделал. В поле остаётся одно имя.
watch(
  () => store.folderPicks,
  () => { typedName.value = typedNamePart(typedName.value) },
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

// Кнопка и строка «Будет:» — одна строка: кнопка слева от имени папки (NP-D26). Строка переносится
// сама (длинные пути), кнопка при этом держит свой размер и остаётся у начала пути.
.project-name__target {
  margin-top: 4px;
  gap: 4px;

  .project-name__hint {
    margin-top: 0;
    min-width: 0;
  }
}

.project-name__folder-btn {
  flex: 0 0 auto;
}

.project-name__actions {
  padding: 0 12px 12px;
}
</style>
