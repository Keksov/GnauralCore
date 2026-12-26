<template>
  <!-- NP3.1 (NP-D16/NP-D23): вкладка «Новый проект» в диалоге Настроек. Ни рамки, ни карточки —
       контейнер даёт правая панель диалога, как и у соседней GnauralSettingsTab. -->
  <div class="new-project-settings-tab">
    <div>
      <div class="text-h6">{{ $t('settings.newProjectTitle') }}</div>
      <div class="text-caption text-grey-7">{{ $t('settings.newProjectSubtitle') }}</div>
    </div>

    <!-- NP-D42: две колонки, три строки — порядок задаёт FORM_ROWS в скрипте, ячейки идут в сетку
         построчно. Числовые поля — ШТАТНАЯ форма настроек (SpectrogramSettingsFields.vue:29-51):
         значение показывается из локальной копии, ввод пишется в неё сырым, а зажим в границы
         делает @blur. -->
    <div class="new-project-settings-tab__grid">
      <!-- Тип голоса — список выбора: типы из таблицы движка (VOICE_TYPES, NP-D8), подписи по ИМЕНИ
           типа, поэтому восьмой тип движка потребует здесь только нового ключа i18n. Выбор из
           списка негодным быть не может, поэтому локальная копия и @blur ему не нужны. -->
      <template v-for="cell in formCells" :key="cell.key">
        <q-select
          v-if="cell.key === 'voiceTypeIndex'"
          :model-value="store.defaults.voiceTypeIndex"
          :options="voiceTypeOptions"
          dense
          outlined
          emit-value
          map-options
          :label="$t('settings.newProjectVoiceType')"
          :hint="$t('settings.newProjectVoiceTypeHint')"
          @update:model-value="(v: number) => store.setFieldFromInput('voiceTypeIndex', v)"
        />
        <q-input
          v-else
          :model-value="local[cell.key]"
          type="number"
          :min="cell.min"
          :max="cell.max"
          :step="cell.step"
          dense
          outlined
          :label="$t(`settings.${cell.labelKey}`)"
          :hint="$t(`settings.${cell.hintKey}`)"
          @update:model-value="(v: string | number | null) => onInput(cell.key, v)"
          @blur="onBlur(cell.key)"
        />
      </template>
    </div>

    <!-- NP-D20: сервер ХРАНИТ умолчания и подставляет длительность в рендер расписания без своего
         конца. Пока он их не подтвердил, об этом честно сказано здесь: старая сборка сервера этого
         маршрута не знает, и молчание было бы худшим из ответов.
         QF11 (F-0079): причина отказа — словами интерфейса, а не текстом сервера или браузера
         (`syncFailure.message` стор и так кладёт в консоль). -->
    <q-banner v-if="!store.serverKnowsDefaults" dense rounded class="bg-orange-1 text-orange-10">
      {{ bannerText }}
    </q-banner>

    <div class="new-project-settings-tab__actions">
      <q-btn flat no-caps icon="restart_alt" :label="$t('settings.newProjectReset')" @click="store.resetToDefaults()" />
    </div>
  </div>
</template>

<script setup lang="ts">
// NP3.1: чистая форма над стором умолчаний — ни одного ЗНАЧЕНИЯ здесь нет, все шесть живут в
// DEFAULT_NEW_PROJECT_DEFAULTS (NP-D23), а границы и зажим — в правилах стора.
//
// Форма ШТАТНАЯ, канон — SpectrogramSettingsFields.vue (:29-51 разметка, :96-120 скрипт): у полей
// есть ЛОКАЛЬНАЯ реактивная копия, ввод пишется в неё сырым, зажим в границы делает `@blur`.
// Копия нужна ровно затем, чтобы поле не дёргалось под пальцами: пустое поле или «5» в громкости —
// это ещё не значение, и подменять его на лету значит мешать владельцу набирать.
//
// ОДНО отличие от канона, и оно вынужденное: канон отдаёт в стор сырое значение на каждом нажатии,
// а за его стором нет сервера. За нашим — есть (NP-D20), и негодное значение в сторе стало бы 400
// от `checkNewProjectDefaults` на ближайшей отложенной отправке. Поэтому на лету в стор уходит
// только УЖЕ ДОПУСТИМОЕ (`acceptsNewProjectDefaultsInput`) — так набранное не теряется, если диалог
// закроют не сняв фокус, — а недопустимое доживает в локальной копии до `@blur` и там зажимается.
import { computed, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { VOICE_TYPES } from '../composables/voice-types'
import {
  acceptsNewProjectDefaultsInput,
  useNewProjectDefaultsStore,
  type NewProjectDefaultsField,
} from '../stores/new-project-defaults'
import { newProjectDefaultsSyncFailureMessage } from './project-settings-failure'

const { t } = useI18n()
const store = useNewProjectDefaultsStore()

/** Баннер «сервер не подтвердил умолчания»: ждём ответа — общая фраза; отказ — с причиной словами. */
const bannerText = computed(() =>
  store.syncFailure === null
    ? t('settings.newProjectServerUnknown')
    : newProjectDefaultsSyncFailureMessage(store.syncFailure, (aKey, aParams) => t(aKey, aParams ?? {})),
)

interface NumberField {
  readonly key: Exclude<NewProjectDefaultsField, 'voiceTypeIndex'>
  readonly labelKey: string
  readonly hintKey: string
  readonly min: number
  readonly max?: number
  readonly step: number
}

// Границы `min`/`max` здесь — ПОДСКАЗКА БРАУЗЕРУ (стрелки, спиннер), а не правило: правило одно и
// живёт в стore (FIELD_RULES), и именно оно зажимает значение на `@blur`.
const numberFields: readonly NumberField[] = [
  { key: 'durationSec', labelKey: 'newProjectDuration', hintKey: 'newProjectDurationHint', min: 0, step: 1 },
  { key: 'baseFreq', labelKey: 'newProjectBaseFreq', hintKey: 'newProjectBaseFreqHint', min: 0, step: 1 },
  { key: 'beatFreq', labelKey: 'newProjectBeatFreq', hintKey: 'newProjectBeatFreqHint', min: 0, step: 0.1 },
  { key: 'volL', labelKey: 'newProjectVolL', hintKey: 'newProjectVolHint', min: 0, max: 1, step: 0.05 },
  { key: 'volR', labelKey: 'newProjectVolR', hintKey: 'newProjectVolHint', min: 0, max: 1, step: 0.05 },
]

type NumberFieldKey = NumberField['key']

// NP-D42 (владелец, приёмка NP7.1, пункт 9): «Поле Тип голоса долно быть сразу справа от поля
// Длительность. На второй строке формы: Базовая частоата (слева) Частота Биения (справа), третья
// строка форсы: Громкость слева, Громкость справа». Строки — ровно как сказано, слева направо;
// сетка в две колонки кладёт ячейки построчно, поэтому этот список и есть раскладка. Список полей
// выше остаётся списком СВОЙСТВ полей (границы, подписи), а не порядком их показа.
const FORM_ROWS = [
  ['durationSec', 'voiceTypeIndex'],
  ['baseFreq', 'beatFreq'],
  ['volL', 'volR'],
] as const satisfies readonly (readonly [NewProjectDefaultsField, NewProjectDefaultsField])[]

/** Ячейка сетки: тип голоса — список выбора, остальные пять — числовые поля со своими свойствами. */
type FormCell = { readonly key: 'voiceTypeIndex' } | NumberField

function numberFieldOf(aKey: NumberFieldKey): NumberField {
  const field = numberFields.find((aField) => aField.key === aKey)
  if (field === undefined) throw new Error(`NewProjectSettingsTab: у поля ${aKey} нет свойств в numberFields`)
  return field
}

const formCells: readonly FormCell[] = FORM_ROWS.flat().map((aKey) =>
  aKey === 'voiceTypeIndex' ? { key: aKey } : numberFieldOf(aKey),
)

function pickNumbers(): Record<NumberFieldKey, number> {
  return {
    durationSec: store.defaults.durationSec,
    baseFreq: store.defaults.baseFreq,
    beatFreq: store.defaults.beatFreq,
    volL: store.defaults.volL,
    volR: store.defaults.volR,
  }
}

const local = reactive<Record<NumberFieldKey, string | number>>(pickNumbers())

// Копия подтягивается за стором, когда тот сменился НЕ нашим вводом («Сбросить к умолчаниям»).
// Сверка идёт с тем, что копия видела в прошлый раз, а не с самой копией: иначе правка ОДНОГО поля
// переписывала бы недонабранное значение в СОСЕДНЕМ — ровно тот прыжок, ради устранения которого
// локальная копия и заведена.
let seen: Record<NumberFieldKey, number> = pickNumbers()

watch(
  () => store.defaults,
  () => {
    const next = pickNumbers()
    for (const field of numberFields) {
      if (next[field.key] !== seen[field.key]) local[field.key] = next[field.key]
    }
    seen = next
  },
  { deep: true },
)

/** Набор: сырое — в копию; в стор — только то, что уже допустимо как есть. */
function onInput(aKey: NumberFieldKey, aValue: string | number | null): void {
  local[aKey] = aValue ?? ''
  if (acceptsNewProjectDefaultsInput(aKey, aValue)) {
    seen[aKey] = store.setFieldFromInput(aKey, aValue)
  }
}

/** Потеря фокуса: вот теперь значение окончательное — зажать и показать зажатое. */
function onBlur(aKey: NumberFieldKey): void {
  const committed = store.setFieldFromInput(aKey, local[aKey])
  seen[aKey] = committed
  local[aKey] = committed
}

const voiceTypeOptions = computed(() =>
  // sam-voice SAM-D10: SAM появляется в списке шагом SAM3.2 — вместе с глубиной у новых точек.
  VOICE_TYPES.filter((aType) => aType.name !== 'sam').map((aType) => ({ value: aType.index, label: t(`settings.newProjectVoiceTypes.${aType.name}`) })),
)
</script>

<style scoped>
.new-project-settings-tab {
  /* Контейнер для запроса ширины ниже: сетка меряет доступную ей ширину, а не окно. */
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* NP-D42: ровно две колонки. Нижняя граница дорожки — ноль, а не ширина содержимого: колонки
   делят ширину панели поровну и никогда не толкают её в горизонтальную прокрутку. */
.new-project-settings-tab__grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

/* Совсем нет места: поле уже 105px нечитаемо (правило владельца 2026-08-14, канон — --pi-field-min-w
   в PointInspectorView.vue), и пара встаёт В СТОЛБИК, а не ужимается. Порог — две такие ширины и
   зазор между ними: 2 × 105 + 12 = 222px. Порядок ячеек тот же, поэтому пары остаются соседями. */
@container (width < 222px) {
  .new-project-settings-tab__grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.new-project-settings-tab__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}
</style>
