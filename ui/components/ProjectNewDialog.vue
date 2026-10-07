<template>
  <!-- new-project NP3.3 (NP-D3 «Проект→Новый») — ЧТО СДЕЛАТЬ С ДАННЫМИ noname.
       Требование владельца п.6 дословно: «Если пользователь выберет пункт меню Проект→Новый, а в
       noname есть данные, то у пользователя нужно спросить, что делать с этими данными — Очистить
       (включая журнал) или сделать "Сохранить как"».

       ТА ЖЕ ОСНАСТКА, ЧТО У ФОРМЫ ИМЕНИ (NP3.4): штатный PanelWindow, отрыв выключен
       (`allow-detach=false`) — форма пишет в общие синглтоны (стор запроса, стор аудио), которых у
       отдельного окна нет, а заводить ради трёх кнопок remote-адаптер незачем.

       СЛУШАТЕЛИ — ТОЛЬКО ОБЪЯВЛЕННЫМИ emit-ами. Корень этого компонента — PanelWindow, а его
       собственный корень — `<Teleport>`: атрибут или слушатель, попавший во fallthrough, молча
       теряется (F-0039, F-0051). -->
  <PanelWindow
    :state="panel"
    :title="t('audio.projectNewTitle')"
    icon="note_add"
    :allow-detach="false"
    @close="emit('cancel')"
  >
    <div class="project-new__body">
      <div class="project-new__question text-body2">{{ t('audio.projectNewQuestion') }}</div>

      <!-- ПОЧЕМУ МЫ СЧИТАЕМ noname НЕПУСТЫМ — обеими половинами критерия NP-D3 и по отдельности.
           Владелец имеет право знать, что именно пропадёт, до нажатия, а не после; «шагов: 7» и
           «журнала нет, но файл не совпадает с заготовкой» — разные новости, и вторая важнее:
           её нечем отменить.
           КАКУЮ строку показать, решает чистое правило `projectNewDialogLines`, а не голые поля
           запроса: после правки срабатывают ОБЕ половины критерия, и строка «журнала нет» под
           одним `contentDiffers` спорила со строкой о шагах (находка приёмки NP7.1). -->
      <div v-if="lines.journalSteps !== null" class="project-new__hint text-caption text-grey-7">
        {{ t('audio.projectNewJournalSteps', { count: lines.journalSteps }) }}
      </div>
      <div v-if="lines.noJournalButContentDiffers" class="project-new__hint text-caption text-grey-7">
        {{ t('audio.projectNewContentDiffers') }}
      </div>
      <div class="project-new__hint text-caption text-grey-7">
        {{ t('audio.projectNewTargetHint', { path: nonamePath }) }}
      </div>
      <!-- «Очистить (включая журнал)» — слово владельца; про безвозвратность говорим прямо. -->
      <div class="project-new__hint text-caption text-grey-7">{{ t('audio.projectNewClearHint') }}</div>

      <!-- Отказ ручки показывается ЗДЕСЬ, а не плашкой вместо формы: у владельца на руках второй
           законный выход — «Сохранить как», и закрывать форму ради сообщения нельзя. -->
      <q-banner v-if="failure !== null" dense class="bg-negative text-white q-mt-sm">
        {{ t(notice.titleKey, { reason: t(notice.reasonKey, notice.params) }) }}
      </q-banner>
    </div>

    <template #footer>
      <!-- Порядок кнопок — дословно из NP-D3: «Очистить / Сохранить как / Отмена». -->
      <div class="project-new__actions row justify-end q-gutter-sm">
        <q-btn
          flat
          no-caps
          color="negative"
          icon="delete_forever"
          data-testid="project-new-clear"
          :label="t('audio.projectNewClear')"
          :disable="store.busy"
          :loading="store.busy"
          @click="emit('clear')"
        />
        <q-btn
          unelevated
          no-caps
          color="primary"
          icon="save_as"
          data-testid="project-new-save-as"
          :label="t('audio.menuProjectSaveAs')"
          :disable="store.busy"
          @click="emit('save-as')"
        />
        <q-btn
          flat
          no-caps
          data-testid="project-new-cancel"
          :label="t('audio.cancel')"
          :disable="store.busy"
          @click="emit('cancel')"
        />
      </div>
    </template>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import PanelWindow from '@panel/PanelWindow.vue'

import { describeProjectClearFailure } from '../composables/project-name-rules'
import { projectNewDialogLines, type ProjectNewDialogLines } from '../composables/project-new-rules'
import { useProjectNewStore } from '../stores/project-new'
import { useProjectNewPanelState } from '../stores/project-new-panel'

const emit = defineEmits<{
  /** NP-D3 «Очистить» — `POST /api/projects/reset-default`. */
  (event: 'clear'): void
  /** NP-D3 «Сохранить как» — точка входа NP3.4; сброс noname делает ОНА. */
  (event: 'save-as'): void
  /** Отказ от самого действия (а не судьба данных): кнопка, крестик окна. */
  (event: 'cancel'): void
}>()

const { t } = useI18n()
const panel = useProjectNewPanelState()
const store = useProjectNewStore()

const request = computed(() => store.request)
const failure = computed(() => store.failure)
const nonamePath = computed<string>(() => request.value?.nonamePath ?? '')
/** Строки обоснования — правилом рядом с критерием NP-D3, где их запирает юнит. */
const lines = computed<ProjectNewDialogLines>(() => projectNewDialogLines(request.value))

/**
 * Причина отказа берётся ОБЩИМ разбором (NP3.4 `describeProjectApiFailureReason`): вид отказа у
 * ручек проектов один и тот же, и вторые семь подписей о том же были бы вторым словарём.
 * Заголовок при этом свой — «не удалось очистить noname» ≠ «не удалось переименовать». QF12 (F-0080):
 * сервер не ответил — исход неизвестен, и заголовок другой, без «не удалось» (`describeProjectClearFailure`).
 */
const notice = computed(() =>
  failure.value === null
    ? { titleKey: 'audio.projectNewClearFailed', reasonKey: 'audio.projectNameReasonOther', params: {} }
    : describeProjectClearFailure(failure.value))

// Панель @panel показывает содержимое только пока `open`; решение «форма нужна» принимает стор
// (страница монтирует нас по `request !== null`), поэтому здесь `open` просто следует за жизнью
// компонента — и уходит при размонтировании, чтобы персистированное значение не всплыло на старте.
onMounted(() => { panel.open = true })
onBeforeUnmount(() => { panel.open = false })
</script>

<style scoped lang="scss">
.project-new__body {
  padding: 12px;
  min-width: 360px;
}

.project-new__hint {
  margin-top: 4px;
  overflow-wrap: anywhere;
}

.project-new__actions {
  padding: 0 12px 12px;
}
</style>
