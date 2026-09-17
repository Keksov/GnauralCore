<template>
  <!-- new-project NP5.1 (NP-D8) — «ДИАЛОГ СОЗДАНИЯ ГОЛОСА».
       Требование владельца п. 7 дословно: «при добавлении голоса нужно спросить у пользователя,
       хочет ли он сразу добавить две/одну/ноль точек и предложить ему форму для заполнения. … Если
       он выбирает одну или две точки, то нужно показывать форму параметров точки, которая
       использует уже существующую панель из редактора точки, ЭТО ДОЛЖЕН БЫТЬ ЕДИНЫЙ МЕХАНИЗМ».
       П. 8: «Я ошибся. При создании голоса это [цикличность] не надо спрашивать» — её здесь нет.

       ЕДИНЫЙ МЕХАНИЗМ — БУКВАЛЬНО. Форма точки ниже это `PointInspectorView`, ТОТ ЖЕ компонент,
       который редактор показывает в панели «Свойства точки», без форка и без единого условия
       «а не черновик ли это» внутри его разметки. Он чистый (снимок внутрь, действие наружу), и
       подключение к нему — это другой ПОСТАВЩИК снимка и другой ОБРАБОТЧИК действий; обе половины
       живут в `composables/voice-create-model.ts`, и обе там же и проверены юнитами.

       ТА ЖЕ ОСНАСТКА, ЧТО У NP3.3/NP3.4: штатный PanelWindow, отрыв выключен (`allow-detach=false`)
       — диалог читает синглтон умолчаний Настроек, которого у отдельного окна нет, а заводить ради
       одного разговора remote-адаптер незачем.

       СЛУШАТЕЛИ — ТОЛЬКО ОБЪЯВЛЕННЫМИ emit-ами. Корень этого компонента — PanelWindow, а его
       собственный корень — `<Teleport>`: атрибут или слушатель, попавший во fallthrough, молча
       теряется (F-0039, F-0051). Поэтому контракт объявлен: `create(spec)` и `cancel`. -->
  <PanelWindow
    :state="panel"
    :title="t('audio.voiceCreateTitle')"
    icon="playlist_add"
    :allow-detach="false"
    @close="emit('cancel')"
  >
    <div class="voice-create__body">
      <!-- ТИП ГОЛОСА. Подписи взяты у Настроек нового проекта (NP3.1) и не заведены заново:
           типов семь, они ОДНИ И ТЕ ЖЕ (таблица движка VOICE_TYPES, NP-D8), и ключи там названы
           ИМЕНАМИ типов движка. Вторая подпись того же типа разошлась бы с первой ровно так, как
           расходится вторая копия самой таблицы (см. PCM_TYPE_INDEX в voice-types.ts). -->
      <q-select
        v-model="state.typeIndex"
        dense
        outlined
        emit-value
        map-options
        data-testid="voice-create-type"
        :options="voiceTypeOptions"
        :label="t('audio.voiceCreateType')"
      />

      <!-- ИМЯ. Для PCM оно НЕ ЗАДАЁТСЯ: у этого типа `<description>` — адрес wav-файла, а не
           подпись (PVF2.1 / F-0036), и набранное здесь имя уехало бы в файл путём к несуществующему
           файлу. Поле гаснет, а причина сказана вслух — молча подменять смысл поля нельзя. -->
      <q-input
        v-model="state.name"
        dense
        outlined
        autofocus
        data-testid="voice-create-name"
        :disable="isPcm"
        :label="t('audio.voiceCreateName')"
      />
      <div v-if="isPcm" class="voice-create__hint text-caption text-grey-7">
        {{ t('audio.voiceCreatePcmHint') }}
      </div>

      <div class="voice-create__row">
        <!-- MONO. Не украшение диалога: форма точки ниже читает его из ТОГО ЖЕ снимка, и слайдер
             баланса появляется и исчезает вместе с галочкой — как в живой панели. -->
        <q-toggle
          v-model="state.mono"
          dense
          data-testid="voice-create-mono"
          :label="t('audio.voiceCreateMono')"
        />

        <q-space />

        <!-- ЦВЕТ. Свой пикер приложения (свотч + q-color + X), а НЕ <input type="color">: владелец
             потребовал этого прямо (WS1.4, req 10) — браузерный пикер рисует хром, на который нельзя
             повесить закрытие. Умолчание — `null`, «по палитре»: цвет тогда назначит voiceDotColor
             по порядковому номеру голоса, как у всех остальных. Именно `null`, а не подобранный
             здесь hex: индекс будущего голоса диалогу неизвестен, и выдуманный цвет разошёлся бы
             с кривой его дорожки. -->
        <span class="text-body2">{{ t('audio.voiceCreateColor') }}</span>
        <div
          class="voice-create__swatch"
          :class="{ 'voice-create__swatch--auto': state.color === null }"
          :style="state.color === null ? undefined : { background: state.color }"
          role="button"
          tabindex="0"
          data-testid="voice-create-color"
          :aria-label="t('audio.voiceCreateColor')"
        >
          <q-icon v-if="state.color === null" name="palette" size="16px" />
          <q-popup-proxy
            anchor="top right" self="top left" :offset="[8, 0]"
            transition-show="scale" transition-hide="scale"
          >
            <div class="voice-create__color-popup">
              <div class="row justify-end">
                <q-btn v-close-popup flat round dense icon="close" :aria-label="t('audio.close')" />
              </div>
              <q-color
                :model-value="state.color"
                format-model="hex" no-header-tabs default-view="palette"
                @update:model-value="onPickColor"
              />
            </div>
          </q-popup-proxy>
          <app-tooltip>{{ state.color === null ? t('audio.voiceCreateColorAuto') : state.color }}</app-tooltip>
        </div>
        <q-btn
          v-if="state.color !== null"
          flat dense round
          icon="format_color_reset"
          :aria-label="t('audio.voiceCreateColorAuto')"
          @click="state.color = null"
        >
          <app-tooltip>{{ t('audio.voiceCreateColorAuto') }}</app-tooltip>
        </q-btn>
      </div>

      <q-separator />

      <!-- СТАРТОВЫЕ ТОЧКИ — сам вопрос владельца, «две/одну/ноль». Порядок в переключателе прямой
           (0/1/2), а умолчание — две: это единственный выбор, при котором голос звучит переходом,
           и он же — форма голоса заготовки noname. -->
      <div class="voice-create__row">
        <span class="text-body2">{{ t('audio.voiceCreatePoints') }}</span>
        <q-space />
        <q-btn-toggle
          :model-value="state.pointCount"
          dense unelevated no-caps
          toggle-color="primary"
          data-testid="voice-create-points"
          :options="pointCountOptions"
          @update:model-value="onPointCount"
        />
      </div>
      <div class="voice-create__hint text-caption text-grey-7">{{ t('audio.voiceCreatePointsHint') }}</div>

      <!-- ФОРМА ТОЧКИ — ТА САМАЯ ПАНЕЛЬ. Монтируется только когда есть что показывать: при нуле
           точек снимка нет (`voiceCreateSnapshot` отдаёт null), и формы нет тоже. Пустой режим
           панели сюда не годится — он зовёт «Выберите точку на дорожке», а ни дорожки, ни выбора
           в диалоге создания не существует.
           При ДВУХ точках переход между ними делает штатный редактор номера в шапке панели
           («Точка [1]/2») — своего переключателя заводить не пришлось. -->
      <template v-if="pointSnapshot !== null">
        <q-separator />
        <div class="voice-create__point">
          <PointInspectorView :snapshot="pointSnapshot" @action="onPointAction" />
        </div>
      </template>
    </div>

    <template #footer>
      <div class="voice-create__actions row justify-end q-gutter-sm">
        <q-btn
          flat
          no-caps
          data-testid="voice-create-cancel"
          :label="t('audio.cancel')"
          @click="emit('cancel')"
        />
        <q-btn
          unelevated
          no-caps
          color="primary"
          data-testid="voice-create-confirm"
          :label="t('audio.voiceCreateConfirm')"
          @click="onConfirm"
        />
      </div>
    </template>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PanelWindow from '@panel/PanelWindow.vue'

import PointInspectorView from './PointInspectorView.vue'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  createVoiceCreateState,
  isPcmVoiceType,
  setVoiceCreatePointCount,
  voiceCreateSnapshot,
  type VoiceCreatePointCount,
  type VoiceCreateState,
} from '../composables/voice-create-model'
import { VOICE_TYPES } from '../composables/voice-types'
import type { PointInspectorAction } from '../composables/point-inspector-model'
import type { GTrackVoiceSpec } from '../composables/gtrack-model'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { useVoiceCreatePanelState } from '../stores/voice-create-panel'

const emit = defineEmits<{ create: [spec: GTrackVoiceSpec]; cancel: [] }>()

const { t } = useI18n()
const panel = useVoiceCreatePanelState()
const defaultsStore = useNewProjectDefaultsStore()

// Память «Setup-order TDZ in composables»: сначала состояние, потом производные.
//
// ЧЕРНОВИК СЕЕТСЯ ОДИН РАЗ, ПРИ ОТКРЫТИИ. Умолчания Настроек — это начальные значения разговора, а
// не живая привязка: если владелец правит Настройки, пока диалог открыт, набранные им здесь числа
// перетирать нельзя. `{ ...defaults }` снимает копию с реактивного стора по той же причине.
const state = reactive<VoiceCreateState>(createVoiceCreateState({ ...defaultsStore.defaults }))

const isPcm = computed<boolean>(() => isPcmVoiceType(state.typeIndex))

/** Те же подписи и тот же способ их собрать, что у вкладки Настроек (NewProjectSettingsTab.vue). */
const voiceTypeOptions = computed(() =>
  VOICE_TYPES.map((aType) => ({ value: aType.index, label: t(`settings.newProjectVoiceTypes.${aType.name}`) })),
)

const pointCountOptions = computed(() => [
  { value: 0, label: t('audio.voiceCreatePoints0') },
  { value: 1, label: t('audio.voiceCreatePoints1') },
  { value: 2, label: t('audio.voiceCreatePoints2') },
])

/** Снимок для панели точки. `null` = показывать нечего (ноль точек). */
const pointSnapshot = computed(() => voiceCreateSnapshot(state))

/**
 * ДЕЙСТВИЕ ПАНЕЛИ — наружу, как у всякого её хоста. Черновик берёт из контракта ровно две ручки
 * («правка формы» и «переход по номеру»); остальные панель в этом режиме не рисует (снимок несёт
 * `editorOps: false`), и обработчик о них честно говорит `false`, а не делает вид, что исполнил.
 */
function onPointAction(aAction: PointInspectorAction): void {
  applyVoiceCreateAction(state, aAction)
}

function onPointCount(aValue: VoiceCreatePointCount): void {
  setVoiceCreatePointCount(state, aValue)
}

function onPickColor(aValue: string | null): void {
  state.color = aValue === null || aValue === '' ? null : String(aValue)
}

/** Готовый голос уходит наружу СПЕЦИФИКАЦИЕЙ (`GTrackVoiceSpec`, NP-D6). В модель его положит
 *  обработчик команды — он приедет вместе со своим потребителем на NP5.2. */
function onConfirm(): void {
  emit('create', buildVoiceCreateSpec(state))
}

// Панель @panel показывает содержимое только пока `open`; решение «диалог нужен» принимает хозяин
// (он монтирует нас), поэтому здесь `open` следует за жизнью компонента — и уходит при
// размонтировании, чтобы персистированное значение не всплыло на старте.
onMounted(() => { panel.open = true })
onBeforeUnmount(() => { panel.open = false })
</script>

<style scoped lang="scss">
.voice-create__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 320px;
  padding: 12px;
}

.voice-create__row {
  align-items: center;
  display: flex;
  flex-wrap: nowrap;
  gap: 8px;
}

.voice-create__hint {
  overflow-wrap: anywhere;
}

/* Форма точки — flex-ребёнок с собственной прокруткой: её раскладка (PL7.4) меряет СВОЙ бокс и
   сама решает, встать ей в столбик, в две колонки или в строку. Высоту ей надо дать, а не
   навязать: min-height 0 — чтобы flex не растянул её сверх окна. */
.voice-create__point {
  display: flex;
  flex: 1 1 auto;
  min-height: 220px;
}

.voice-create__swatch {
  align-items: center;
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(2, 6, 23, 0.5);
  cursor: pointer;
  display: flex;
  height: 28px;
  justify-content: center;
  width: 28px;
}

.voice-create__swatch:hover {
  border-color: rgba(255, 255, 255, 0.85);
}

/* «По палитре» — свотч без цвета: он ещё не выбран, и показывать вместо него выдуманный нельзя. */
.voice-create__swatch--auto {
  background: rgba(148, 163, 184, 0.25);
}

.voice-create__color-popup {
  background: #1e293b;
  border-radius: 6px;
  padding: 2px;
}

.voice-create__actions {
  padding: 0 12px 12px;
}
</style>
