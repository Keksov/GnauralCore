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
       теряется (F-0039, F-0051). Поэтому контракт объявлен: `create(spec)`, `duplicate(spec)` и
       `cancel`.

       NP7.10 (NP-D37) — РЕЖИМ ДУБЛИРОВАНИЯ. Владелец дословно: «При дублировании нужно показать
       диалог со свойствами голоса чтобы пользователь мог выбрать цвет, название и все остальные
       свойства, если потребуется»; из вариантов выбраны «Диалог создания голоса» и «Тип как у
       оригинала». Это ТОТ ЖЕ диалог, а режим — ОБЪЯВЛЕННЫЙ: хозяин отдаёт засеянный оригиналом
       черновик пропом `seed` (`createVoiceDuplicateState`), и режим читается из его поля
       `duplicateOf`, а не угадывается разметкой. В этом режиме тип показан и погашен, блока точек
       нет (точки копируются целиком), подписи — свои, а подтверждение уходит `duplicate`, не
       `create`: копию кладёт модель, а не `addVoice`. -->
  <PanelWindow
    :state="panel"
    :title="isDuplicate ? t('audio.voiceDuplicateTitle') : t('audio.voiceCreateTitle')"
    :icon="isDuplicate ? 'content_copy' : 'playlist_add'"
    :allow-detach="false"
    @close="emit('cancel')"
  >
    <div class="voice-create__body">
      <!-- ТИП ГОЛОСА. Подписи взяты у Настроек нового проекта (NP3.1) и не заведены заново:
           типов семь, они ОДНИ И ТЕ ЖЕ (таблица движка VOICE_TYPES, NP-D8), и ключи там названы
           ИМЕНАМИ типов движка. Вторая подпись того же типа разошлась бы с первой ровно так, как
           расходится вторая копия самой таблицы (см. PCM_TYPE_INDEX в voice-types.ts).
           NP7.10: у дубля тип оригинала, показан, но не меняется («Тип как у оригинала»). -->
      <q-select
        v-model="state.typeIndex"
        dense
        outlined
        emit-value
        map-options
        data-testid="voice-create-type"
        :disable="isDuplicate"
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
      <!-- У дубля PCM причина другая: поле хранит ссылку оригинала, и копия играет тот же файл. -->
      <div v-if="isPcm" class="voice-create__hint text-caption text-grey-7">
        {{ isDuplicate ? t('audio.voiceDuplicatePcmHint') : t('audio.voiceCreatePcmHint') }}
      </div>

      <div class="voice-create__row">
        <!-- МОНО / СТЕРЕО (NP-D35, владелец дословно: «Сейчас есть тоггл "Моно" (off) нужно сделать
             переключаель Моно-Стерео, по умолчанию Стерео»). Переключатель из двух названных
             вариантов, а не галочка: у галочки «Моно» выключенное состояние не названо вовсе, и
             стерео приходилось вычитывать из отсутствия отметки. Поле за ним ПРЕЖНЕЕ — `state.mono`,
             и его смысл не тронут: `false` = стерео, это умолчание черновика
             (`createVoiceCreateState`), в голос уходит то же `mono`.
             Не украшение диалога: формы точек ниже читают его из ТОГО ЖЕ снимка, и слайдер баланса
             появляется и исчезает вместе с переключателем — как в живой панели. -->
        <q-btn-toggle
          v-model="state.mono"
          dense unelevated no-caps
          toggle-color="primary"
          data-testid="voice-create-mono"
          :options="channelOptions"
        />

        <q-space />

        <!-- ЦВЕТ. Свой пикер приложения (свотч + q-color + X), а НЕ <input type="color">: владелец
             потребовал этого прямо (WS1.4, req 10) — браузерный пикер рисует хром, на который нельзя
             повесить закрытие. Умолчание — `null`, «по палитре»: цвет тогда назначит voiceDotColor
             по порядковому номеру голоса, как у всех остальных. Именно `null`, а не подобранный
             здесь hex: индекс будущего голоса диалогу неизвестен, и выдуманный цвет разошёлся бы
             с кривой его дорожки. У дубля (NP7.10) начальное значение — поле оригинала как есть,
             `null` включительно; довод — у `createVoiceDuplicateState`. -->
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

      <!-- СТАРТОВЫЕ ТОЧКИ — сам вопрос владельца, «две/одну/ноль». Порядок в переключателе прямой
           (0/1/2), а умолчание — две: это единственный выбор, при котором голос звучит переходом,
           и он же — форма голоса заготовки noname.
           NP7.10: у дубля этого блока нет целиком — точки копируются из оригинала все, и вопроса
           «сколько» не существует. -->
      <template v-if="!isDuplicate">
        <q-separator />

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

        <!-- ФОРМЫ ТОЧЕК — ТА САМАЯ ПАНЕЛЬ, по экземпляру на точку (NP7.9, NP-D36; владелец
             дословно: «Если выбрать "две точки", то нужно отобразить два редактора одновременно - для
             первой и второй точки. Положи поля для каждой точки на общий бекграунд чтобы визуально
             было понятно»). Два экземпляра `PointInspectorView` без форка (NP-D8): снимков столько,
             сколько выбрано точек (`voiceCreateSnapshots`); при нуле список пуст, и форм нет вовсе —
             пустой режим панели зовёт «Выберите точку на дорожке», а ни дорожки, ни выбора в диалоге
             создания не существует.

             РЕДАКТОР k ПРИВЯЗАН К ПОЗИЦИИ: он всегда правит k-ю по времени точку, и его шапка всегда
             говорит «Точка k/N» (довод — у `voiceCreateSnapshots`). Поэтому ключ `v-for` — позиция:
             когда правка времени меняет точки местами, экземпляры остаются на своих местах, а
             значения переезжают снимком. Номер в шапке погашен (`canNavigate: false`) — переводить
             приколотый редактор некуда.

             ОБЩИЙ ФОН — карточка на каждую точку: все поля одной точки лежат на одной подложке.
             Раскладка — `measureEditors` ниже. -->
        <template v-if="pointSnapshots.length > 0">
          <q-separator />
          <div
            ref="editorsEl"
            class="voice-create__points"
            :style="editorMinWidthPx === null ? undefined : { '--vc-editor-min': `${editorMinWidthPx}px` }"
          >
            <div
              v-for="(snapshot, index) in pointSnapshots"
              :key="index"
              class="voice-create__point"
              :data-point-editor="index + 1"
            >
              <PointInspectorView :snapshot="snapshot" @action="(aAction) => onPointAction(index, aAction)" />
            </div>
          </div>
        </template>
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
          :label="isDuplicate ? t('audio.voiceDuplicateConfirm') : t('audio.voiceCreateConfirm')"
          @click="onConfirm"
        />
      </div>
    </template>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PanelWindow from '@panel/PanelWindow.vue'

import PointInspectorView from './PointInspectorView.vue'
import {
  applyVoiceCreateAction,
  buildVoiceCreateSpec,
  buildVoiceDuplicateSpec,
  createVoiceCreateState,
  isPcmVoiceType,
  setVoiceCreatePointCount,
  voiceCreateSnapshots,
  type VoiceCreatePointCount,
  type VoiceCreateState,
  type VoiceDuplicateSpec,
} from '../composables/voice-create-model'
import { VOICE_TYPES } from '../composables/voice-types'
import type { PointInspectorAction } from '../composables/point-inspector-model'
import type { GTrackVoiceSpec } from '../composables/gtrack-model'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { useVoiceCreatePanelState } from '../stores/voice-create-panel'

/**
 * NP7.10: `seed` — готовый начальный черновик от хозяина; `null` (умолчание) — создание, черновик
 * сеется умолчаниями Настроек. Режим несёт само состояние (`duplicateOf`), проп только доставляет его.
 */
const props = withDefaults(defineProps<{ seed?: VoiceCreateState | null }>(), { seed: null })

const emit = defineEmits<{ create: [spec: GTrackVoiceSpec]; duplicate: [spec: VoiceDuplicateSpec]; cancel: [] }>()

const { t } = useI18n()
const panel = useVoiceCreatePanelState()
const defaultsStore = useNewProjectDefaultsStore()

// Память «Setup-order TDZ in composables»: сначала состояние, потом производные.
//
// ЧЕРНОВИК СЕЕТСЯ ОДИН РАЗ, ПРИ ОТКРЫТИИ. Умолчания Настроек — это начальные значения разговора, а
// не живая привязка: если владелец правит Настройки, пока диалог открыт, набранные им здесь числа
// перетирать нельзя. `{ ...defaults }` снимает копию с реактивного стора по той же причине.
// Засев хозяина (NP7.10) копируется по той же причине: правки в диалоге — его, а не хозяина.
const state = reactive<VoiceCreateState>(
  props.seed !== null
    ? { ...props.seed, points: props.seed.points.map((aPoint) => ({ ...aPoint })) }
    : createVoiceCreateState({ ...defaultsStore.defaults }),
)

const isPcm = computed<boolean>(() => isPcmVoiceType(state.typeIndex))
/** NP7.10: режим — из объявленного поля черновика. */
const isDuplicate = computed<boolean>(() => state.duplicateOf !== null)

/** Те же подписи и тот же способ их собрать, что у вкладки Настроек (NewProjectSettingsTab.vue). */
const voiceTypeOptions = computed(() =>
  VOICE_TYPES.map((aType) => ({ value: aType.index, label: t(`settings.newProjectVoiceTypes.${aType.name}`) })),
)

const pointCountOptions = computed(() => [
  { value: 0, label: t('audio.voiceCreatePoints0') },
  { value: 1, label: t('audio.voiceCreatePoints1') },
  { value: 2, label: t('audio.voiceCreatePoints2') },
])

/** NP-D35: «Моно / Стерео» — в порядке слов владельца; значение — то же поле `mono`. */
const channelOptions = computed(() => [
  { value: true, label: t('audio.voiceCreateMono') },
  { value: false, label: t('audio.voiceCreateStereo') },
])

/** Снимки для форм точек: снимок k — редактору k. Пустой список = форм нет (ноль точек). */
const pointSnapshots = computed(() => voiceCreateSnapshots(state))

/**
 * ДЕЙСТВИЕ ПАНЕЛИ — наружу, как у всякого её хоста, и с АДРЕСОМ: какой из редакторов его прислал.
 * Черновик берёт из контракта одну ручку — «правка формы»; остальные панель в этом режиме не рисует
 * (снимок несёт `editorOps: false` и `canNavigate: false`), и обработчик о них честно говорит
 * `false`, а не делает вид, что исполнил.
 */
function onPointAction(aPointIndex: number, aAction: PointInspectorAction): void {
  applyVoiceCreateAction(state, aPointIndex, aAction)
}

/**
 * РАСКЛАДКА ДВУХ РЕДАКТОРОВ: бок о бок, пока каждому хватает ширины, иначе — друг под другом.
 *
 * Правило раскладки владельца («не влезло по высоте → вторая колонка; строка только когда совсем
 * нет места», PL-D11) здесь применяется к ТОЧКАМ, а не к полям: две формы друг под другом в окно
 * диалога по высоте не входят, и вторая форма встаёт второй колонкой. Но только пока колонка
 * остаётся формой: владелец запретил ужимать поле уже `--pi-field-min-w` (ниже него пара полей
 * разъезжается в столбик, 2026-08-14), и узкая колонка, в которой пары рассыпались, хуже
 * вертикальной прокрутки. Порог — ширина, при которой в редакторе ещё стоит пара полей
 * минимальной ширины, — ровно та граница, по которой сама форма решает, ставить ли пару в ряд
 * (`fieldWidthPx` в PointInspectorView).
 *
 * ЧИСЛА ЗДЕСЬ НЕТ: минимальная ширина поля и зазор пары читаются из объявленных переменных самой
 * формы, а всё, что карточка кладёт вокруг полей (её рамка и отступы, отступы тела формы), —
 * замером. Раскладку же делает CSS (`flex-wrap` с основой `--vc-editor-min`): порог не зависит от
 * ширины окна, поэтому считается один раз, а ресайз окна перекладывает редакторы сам.
 */
const editorsEl = ref<HTMLElement | null>(null)
const editorMinWidthPx = ref<number | null>(null)

function measureEditors(): void {
  const card = editorsEl.value?.querySelector<HTMLElement>('.voice-create__point') ?? null
  const form = card?.querySelector<HTMLElement>('.point-inspector-panel') ?? null
  const body = form?.querySelector<HTMLElement>('.point-inspector-panel__body') ?? null
  if (card === null || form === null || body === null) return
  const formStyle = getComputedStyle(form)
  const fieldMinPx = Number.parseFloat(formStyle.getPropertyValue('--pi-field-min-w'))
  const pairGapPx = Number.parseFloat(formStyle.getPropertyValue('--pi-pair-gap'))
  if (!Number.isFinite(fieldMinPx) || !Number.isFinite(pairGapPx)) return
  const bodyStyle = getComputedStyle(body)
  const fieldsW = body.clientWidth - (Number.parseFloat(bodyStyle.paddingLeft) || 0) - (Number.parseFloat(bodyStyle.paddingRight) || 0)
  editorMinWidthPx.value = Math.ceil(fieldMinPx * 2 + pairGapPx + (card.offsetWidth - fieldsW))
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
  // NP7.10: дубль уходит СВОИМ событием — копию кладёт модель (`GTrackModel.duplicateVoice`), а не
  // `addVoice`: только так копия встаёт за оригиналом и получает дорожку его вида (NP1.4).
  if (isDuplicate.value) {
    emit('duplicate', buildVoiceDuplicateSpec(state))
    return
  }
  emit('create', buildVoiceCreateSpec(state))
}

// Панель @panel показывает содержимое только пока `open`; решение «диалог нужен» принимает хозяин
// (он монтирует нас), поэтому здесь `open` следует за жизнью компонента — и уходит при
// размонтировании, чтобы персистированное значение не всплыло на старте.
onMounted(() => { panel.open = true })
onBeforeUnmount(() => { panel.open = false })

// Замер — когда контейнер форм появился в DOM, а не в onMounted: PanelWindow рисует содержимое
// только открытым, а `open` ставится в том же onMounted, выше, — к этому моменту разметки ещё нет.
// Контейнер появляется и заново после «Ноль → Одна/Две». Наблюдатель — последним (память
// «Setup-order TDZ in composables»).
watch(editorsEl, (aEl) => { if (aEl !== null) measureEditors() }, { flush: 'post' })
</script>

<style scoped lang="scss">
/* Тело — прокручиваемая середина окна: всё, что не влезло по высоте, уходит в прокрутку ЗДЕСЬ, а
   подвал с «Создать» / «Отмена» остаётся на месте. Без этого окно (у плавающего PanelWindow
   overflow: hidden) молча срезало бы низ содержимого вместе с подвалом. */
.voice-create__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  min-width: 320px;
  overflow: auto;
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

/* Редакторы точек: бок о бок, пока каждому достаётся `--vc-editor-min` (его считает
   measureEditors), иначе перенос — друг под другом. До замера основа нулевая: две колонки. */
.voice-create__points {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* ОБЩИЙ ФОН ТОЧКИ (NP-D36): все поля одной точки — на одной подложке. Цвет подмешан к currentColor,
   как у заголовков панелей (PL7.3): светлее тёмной темы и темнее светлой, без своей палитры.
   Высота — по содержимому: форма (PL7.4) меряет СВОЙ бокс, и бокс по содержимому оставляет её
   одной колонкой; прокрутку при нехватке высоты держит тело диалога. `min-width: 0` — чтобы
   карточка не распирала окно минимальной шириной своих полей: сужаясь, форма ужимает их сама. */
.voice-create__point {
  background: color-mix(in srgb, currentColor 6%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 6px;
  display: flex;
  flex: 1 1 var(--vc-editor-min, 0px);
  min-width: 0;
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
