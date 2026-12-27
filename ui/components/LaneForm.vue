<template>
  <!-- lane-panel LNP2.2 (LNP-D4): ОДНА форма дорожки — чистый вид «снимок → действие» (PW-D11, LNP-D8). Рисуют её
       два места: меню-глаз трекбара (LaneViewDropdown, до LNP3.1) и панель «Дорожки» (LanePanelView, LNP2.3), в том
       числе отсоединённая. Своего состояния нет: всё приходит снимком `form` (lane-panel-model.ts), каждый жест —
       ровно одно действие `action` (применитель — lane-panel-actions.ts). Корень — div; контракт только объявленный
       (F-0039/F-0051: у телепорт-корня PanelWindow fallthrough теряется).
       Блоки и их классы — те же, что были у меню-глаза (lane-solo-eye LS-D15 и следующие): на них держатся пробы и
       сценарии uitest. Новое — блок «Голоса» (состав дорожки и свойства голоса; был вкладкой диалога «Настройки
       дорожки») и «Удалить дорожку» — в варианте 'panel'; меню-глаз ('menu') до LNP3.1 рисует прежний состав. -->
  <div class="lane-form">
    <!-- LCL1.2 (план lane-color, LCL-D1/LCL-D3; владелец: «Нужно добавить возможность изменить цвет в панель настроек
         полосы»): свой цвет полосы — полоска, подпись, ручки, строка панели; кривые остаются цвета голосов. Свотч без
         своего цвета — пунктиром и цветом «по правилу» (голос у одноголосой, серый у многоголосой); сброс — к нему.
         LCL1.7 (LCL-D9; владелец, п. 3: «Кружок с выбором цвета перенеси влево, а на его месте сделай кнопку-крестик для
         закрыти япанели настроек»): кружок — слева, перед подписью; справа — крестик. LCL1.9 (LCL-D10, п. 4: «Крестик
         должен закрывать только панель натроек полосы/голоса, а не всю большую панель"Параметры полос"»): крестик
         снимает выбор строки (select с null) — форма уходит, список занимает всю панель (LNP-D17), панель остаётся. -->
    <div class="row items-center no-wrap lane-form__color" data-lane-form-color>
      <color-swatch-picker
        class="lane-form__color-picker"
        :model-value="form.color.own"
        :shown-color="form.color.shown"
        :label="t('audio.gtrackLaneColor')"
        :reset-label="t('audio.gtrackLaneColorReset')"
        :tip="t('audio.gtrackLaneColorTip')"
        @update:model-value="(v: string | null) => emit('action', { kind: 'set-lane-color', laneId: form.laneId, color: v })"
      />
      <span class="lane-view__label lane-form__color-label">{{ t('audio.gtrackLaneColor') }}</span>
      <q-btn
        dense flat round size="sm"
        class="lane-form__close"
        icon="close"
        :aria-label="t('audio.gtrackCloseLaneForm')"
        @click="emit('action', { kind: 'select', selection: null })"
      >
        <app-tooltip>{{ t('audio.gtrackCloseLaneForm') }}</app-tooltip>
      </q-btn>
    </div>
    <!-- БЛОК 1 — кривые расписания (LS-D14): флажок прячет их, дорожка остаётся на экране; ниже — режимы, у режима
         со своей полосой она стоит под ним (LS6.5). -->
    <div class="lane-view__block lane-view__block--schedule">
      <template v-if="!form.audioOnly">
      <q-checkbox
        dense size="xs"
        class="lane-view__block-head lane-view__head--schedule"
        :model-value="form.curvesShown"
        :label="t('audio.gtrackScheduleGraphs')"
        @update:model-value="(v: boolean) => emit('action', { kind: 'set-curves-shown', laneId: form.laneId, value: v })"
      />
      <div v-for="row in modeRows" :key="row.mode" class="lane-view__mode-row">
        <q-checkbox
          dense size="xs"
          class="lane-view__mode-box"
          :model-value="row.on"
          :label="row.label"
          @update:model-value="(v: boolean) => emit('action', { kind: 'toggle-mode', laneId: form.laneId, mode: row.mode, on: v })"
        />
        <!-- Полоса принадлежит своему режиму и инертна, пока он снят. Нативный `title` у неактивной — исключение 2
             AGENTS.md (Quasar гасит события на `disabled`). PCV-D5: у «Громкости» полос может быть две. -->
        <q-toggle
          v-for="band in row.bands"
          :key="band.band"
          dense size="xs"
          class="lane-view__band"
          :class="`lane-view__band--${band.band}`"
          :model-value="band.on"
          :label="bandLabel(band.band)"
          :disable="!row.on"
          :title="row.on ? undefined : row.label"
          @update:model-value="(v: boolean) => onBand(band.band, v)"
        />
      </div>
      <!-- PCV-D15: «Полоса клипов» — не строка режима (работает в любом), только у дорожки с PCM-голосом. -->
      <q-toggle
        v-if="form.clipStripAvailable"
        dense size="xs"
        class="lane-view__clip-strip"
        :model-value="form.clipStrip"
        :label="t('audio.gtrackClipStrip')"
        @update:model-value="(v: boolean) => emit('action', { kind: 'set-clip-strip', laneId: form.laneId, value: v })"
      />
      </template>
      <!-- LNP5.3 (LNP-D24, владелец п. 15: «для PCM голосов настройки избыточны … зачем такой дорожке Полоса клипов, когда
           она сам и есть полоса клипов?»): у аудиополосы ОДИН график клипов — шкала громкости с клипами — и три способа
           его показать: «Блоки» (режим «Клипы»), «Капсулы» («Громкость» с капсулами), «Скрыть». Ниже — «Баланс» и одна
           «Полоса баланса». Флажка блока и «Полосы клипов» нет; частот у аудиофайла нет (PCV-D17). Каждый жест несёт ВЕСЬ
           вид (`set-audio-view`), применитель пишет его одной правкой; форма показывает то, что видно (`audioView`). -->
      <template v-else>
        <div class="lane-form__subhead" data-lane-form-group="clips">{{ t('audio.gtrackAudioClipsGroup') }}</div>
        <!-- LNP5.6 (LNP-D26, владелец п. 16.2: «короткие подсказки о том, что это такое прямо на форме настроек и хинты с
             подсказками к каждому контролу»): пояснение блока — текстом, у каждого контрола — AppTooltip. -->
        <div class="lane-view__hint" data-lane-form-about="clips">{{ t('audio.gtrackClipsAbout') }}</div>
        <q-btn-toggle
          :model-value="form.audioView.clipView"
          dense unelevated no-caps spread
          class="lane-form__clip-view"
          toggle-color="primary"
          :options="clipViewOptions"
          @update:model-value="(v: AudioClipView) => emit('action', { kind: 'set-audio-view', laneId: form.laneId, view: { clipView: v, balance: form.audioView.balance } })"
        >
          <template #blocks><app-tooltip>{{ t('audio.gtrackClipViewBlocksTip') }}</app-tooltip></template>
          <template #capsules><app-tooltip>{{ t('audio.gtrackClipViewCapsulesTip') }}</app-tooltip></template>
          <template #hidden><app-tooltip>{{ t('audio.gtrackClipViewHiddenTip') }}</app-tooltip></template>
        </q-btn-toggle>
        <div class="lane-view__mode-row">
          <q-checkbox
            dense size="xs"
            class="lane-view__mode-box"
            :model-value="form.audioView.balance"
            :label="t('audio.gtrackMode_balance')"
            @update:model-value="(v: boolean) => emit('action', { kind: 'set-audio-view', laneId: form.laneId, view: { clipView: form.audioView.keepClipView, balance: v } })"
          >
            <app-tooltip>{{ t('audio.gtrackAudioBalanceTip') }}</app-tooltip>
          </q-checkbox>
        </div>
        <!-- Полоса баланса — подложка графика клипов: инертна, пока он скрыт (у неактивной — нативный title, исключение 2
             AGENTS.md: Quasar гасит события на `disabled`). -->
        <q-toggle
          dense size="xs"
          class="lane-view__band lane-view__band--balance"
          :model-value="form.balanceBand"
          :label="t('audio.gtrackBalanceBand')"
          :disable="!balanceBandLive"
          :title="balanceBandLive ? undefined : t('audio.gtrackBalanceBandOff')"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-balance-band', laneId: form.laneId, value: v })"
        >
          <app-tooltip>{{ t('audio.gtrackBalanceBandTip') }}</app-tooltip>
        </q-toggle>
        <!-- Частотный режим, включённый раньше (в т. ч. до этой формы), остаётся строкой — чтобы его можно было снять. -->
        <template v-if="staleFrequencyModes.length > 0">
          <div v-for="mode in staleFrequencyModes" :key="mode" class="lane-view__mode-row lane-form__stale-mode">
            <q-checkbox
              dense size="xs"
              class="lane-view__mode-box"
              :model-value="true"
              :label="t(`audio.gtrackMode_${mode}`)"
              @update:model-value="(v: boolean) => emit('action', { kind: 'toggle-mode', laneId: form.laneId, mode, on: v })"
            />
          </div>
          <div class="lane-view__hint">{{ t('audio.gtrackAudioNoFrequency') }}</div>
        </template>
      </template>
    </div>

    <!-- БЛОК 2 — соло-графики дорожки. LS5.3: чип горит = «этот график на экране». -->
    <div class="lane-view__block lane-view__block--audio">
      <q-checkbox
        dense size="xs"
        class="lane-view__block-head lane-view__head--audio"
        :model-value="form.graphsShown"
        :label="t('audio.gtrackAudioGraphs')"
        @update:model-value="(v: boolean) => emit('action', { kind: 'set-graphs-shown', laneId: form.laneId, value: v })"
      >
        <app-tooltip>{{ t('audio.gtrackAudioGraphsTip') }}</app-tooltip>
      </q-checkbox>
      <!-- LNP5.6 (LNP-D26): пояснение блока — под флажком, до чипов. -->
      <div class="lane-view__hint" data-lane-form-about="audio">{{ t('audio.gtrackSoloHint') }}</div>
      <div class="lane-view__parts">
        <q-btn
          v-for="opt in partOptions"
          :key="opt.part"
          dense unelevated no-caps size="sm"
          class="lane-view__chip"
          :flat="!opt.on"
          :color="opt.on ? 'primary' : undefined"
          :label="opt.label"
          :aria-pressed="opt.on"
          @click="emit('action', { kind: 'toggle-solo-part', laneId: form.laneId, part: opt.part, on: !opt.on })"
        >
          <app-tooltip>{{ t(opt.tipKey) }}</app-tooltip>
        </q-btn>
      </div>
      <!-- LNP5.5 (LNP-D25, владелец п. 16.1: «Для графика волны нужен переключатель в каких единицах отображать»): шкала
           соло-волны — та же подпись и те же кнопки, что в форме общей волны (WaveformSettingsView); только когда волна
           настроена («Волна», «Волна+Спектр»). -->
      <div v-if="waveConfigured" class="row items-center justify-between no-wrap lane-form__wave-scale-row">
        <span class="lane-view__label">{{ t('audio.waveformScale') }}</span>
        <q-btn-toggle
          :model-value="form.soloWaveScale"
          dense unelevated no-caps
          class="lane-form__wave-scale"
          toggle-color="primary"
          :options="WAVE_SCALE_OPTIONS"
          @update:model-value="(v: WaveformScale) => emit('action', { kind: 'set-solo-wave-scale', laneId: form.laneId, value: v })"
        >
          <template #linear><app-tooltip>{{ t('audio.gtrackWaveScaleLinTip') }}</app-tooltip></template>
          <template #db><app-tooltip>{{ t('audio.gtrackWaveScaleDbTip') }}</app-tooltip></template>
        </q-btn-toggle>
      </div>
      <template v-if="audioActive">
        <div class="lane-view__label">{{ t('audio.gtrackSoloPlacement') }}</div>
        <q-btn-toggle
          :model-value="form.soloInline"
          dense unelevated no-caps spread
          class="lane-view__placement"
          toggle-color="primary"
          :options="placementOptions"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-solo-inline', laneId: form.laneId, value: v })"
        >
          <template #sublane><app-tooltip>{{ t('audio.gtrackSoloSublaneTip') }}</app-tooltip></template>
          <template #under><app-tooltip>{{ t('audio.gtrackSoloUnderTip') }}</app-tooltip></template>
        </q-btn-toggle>
      </template>
    </div>

    <!-- БЛОК 3 — «Голоса» (LNP-D3, LNP-D4): галка = голос в этой дорожке (голос может стоять и в других). Mute и микс —
         свойства ГОЛОСА, а не дорожки: пишутся прежними путями (mute — страницей, микс — setVoiceInMix). -->
    <div class="lane-view__block lane-form__voices" data-lane-form-voices>
      <div class="lane-view__block-head">{{ t('audio.gtrackSectionVoices') }}</div>
      <!-- LNP3.3 (LNP-D15, владелец п. 9: «Список голосов … может быть очень большим, его нужно убрать в listbox со
           скролом»): строки голосов — в списке ограниченной высоты со своей прокруткой; блоки ниже не уезжают. -->
      <div class="lane-form__voice-list" data-lane-form-voice-list>
        <div
          v-for="v in form.voices"
          :key="v.voiceId"
          class="lane-form__voice"
          :data-lane-form-voice="v.voiceId"
        >
          <q-checkbox
            dense size="xs"
            class="lane-form__voice-box"
            :model-value="v.inLane"
            @update:model-value="(on: boolean) => emit('action', { kind: 'set-lane-voice', laneId: form.laneId, voiceId: v.voiceId, inLane: on })"
          />
          <!-- LCL1.3 (LCL-D4; владелец: «Цветная точка у голоса в форме полосы становится кнопкой — тот же пикер, что в
               диалоге создания голоса»): цвет ГОЛОСА — один на весь проект, виден на всех полосах и общих графиках.
               «Сбросить» пишет цвет палитры по текущему индексу голоса, а не null (LCL-D6): null вернул бы сдвиг цвета при
               удалении соседа. -->
          <color-swatch-picker
            size="sm"
            class="lane-form__voice-color"
            :model-value="v.ownColor"
            :shown-color="v.dotColor"
            :label="t('audio.gtrackVoiceColor')"
            :reset-label="t('audio.gtrackVoiceColorReset')"
            :tip="t('audio.gtrackVoiceColorTip')"
            @update:model-value="(c: string | null) => emit('action', { kind: 'set-voice-color', voiceId: v.voiceId, color: c ?? v.paletteColor })"
          />
          <span class="lane-form__voice-label ellipsis" :title="v.label">{{ v.label }}</span>
          <!-- GT3.7: «зафиксировать» развёрнутый генератором голос; подтверждение — у адаптера. -->
          <q-btn
            v-if="v.preparse"
            dense flat round size="xs"
            icon="lock_open"
            color="warning"
            :aria-label="t('audio.gtrackFix')"
            @click="emit('action', { kind: 'fix-preparse', voiceId: v.voiceId })"
          >
            <app-tooltip>{{ t('audio.gtrackFixTooltip') }}</app-tooltip>
          </q-btn>
          <q-btn
            dense flat round size="xs"
            class="lane-form__voice-mute"
            :icon="v.muted ? 'volume_off' : 'volume_up'"
            :color="v.muted ? 'grey-7' : undefined"
            :aria-label="v.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute')"
            @click="emit('action', { kind: 'set-voice-muted', voiceId: v.voiceId, muted: !v.muted })"
          >
            <app-tooltip>{{ v.muted ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute') }}</app-tooltip>
          </q-btn>
          <q-btn
            dense flat round size="xs"
            class="lane-form__voice-mix"
            icon="graphic_eq"
            :color="v.inMix ? undefined : 'grey-7'"
            :aria-label="v.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude')"
            @click="emit('action', { kind: 'set-voice-in-mix', voiceId: v.voiceId, inMix: !v.inMix })"
          >
            <app-tooltip>{{ v.inMix ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude') }}</app-tooltip>
          </q-btn>
        </div>
      </div>
    </div>

    <!-- БЛОК 4 — разрушающие команды, красной рамкой. «Удалить голос» (NP5.2, NP-D13) убирает сам ГОЛОС из
         расписания и всех дорожек — кого, решает хозяин и называет именем; `null` — пункта нет. «Удалить дорожку»
         (GT10.44) убирает только вид; голос цел, отмена — тостом у хозяина. v-close-popup закрывает меню-глаз и
         безвреден в панели. -->
    <div class="lane-view__block lane-view__block--voice">
      <q-btn
        v-if="form.removableVoiceName !== null"
        dense flat no-caps size="sm"
        class="lane-view__remove-voice"
        color="negative"
        icon="person_remove"
        :label="t('audio.voiceRemove')"
        :aria-label="t('audio.voiceRemove')"
        @click="emit('action', { kind: 'remove-voice', laneId: form.laneId })"
      >
        <app-tooltip>{{ form.removableVoiceName }}</app-tooltip>
      </q-btn>
      <q-btn
        dense flat no-caps size="sm"
        class="lane-form__remove-lane"
        color="negative"
        icon="delete"
        :label="t('audio.gtrackRemoveLane')"
        @click="emit('action', { kind: 'remove-lane', laneId: form.laneId })"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'
import ColorSwatchPicker from './ColorSwatchPicker.vue'

import { SOLO_PARTS, soloActive, soloParts, type SoloPart } from '../composables/lane-solo-audio'
import { offeredModes } from '../composables/gtrack-render'
import { isVoicePointMode } from '../composables/voice-point-params'
import { laneModeBands, type LaneBand } from '../composables/lane-view-bands'
import type { LaneFormSnapshot, LanePanelAction } from '../composables/lane-panel-model'
import type { AudioClipView } from '../composables/lane-audio-view'
import type { WaveformScale } from '../composables/waveform-form-model'

const props = defineProps<{
  form: LaneFormSnapshot
}>()
const emit = defineEmits<{ action: [action: LanePanelAction] }>()

const { t } = useI18n()

const audioActive = computed(() => soloActive(props.form.soloMode))
// LNP5.5 (LNP-D25): волна настроена — «Волна» (в т. ч. «Волна + Спектр» обоими чипами) или «Волна+Спектр» (overlay).
const waveConfigured = computed(() => {
  const parts = soloParts(props.form.soloMode)
  return parts.wave || parts.overlay
})
// Те же кнопки, что у шкалы общей волны (WaveformSettingsView.SCALE_OPTIONS).
// LNP5.6: slot = имя слота подсказки кнопки (q-btn-toggle рисует слот опции внутри её кнопки).
const WAVE_SCALE_OPTIONS: { label: string; value: WaveformScale; slot: string }[] = [
  { label: 'lin', value: 'linear', slot: 'linear' },
  { label: 'dB', value: 'db', slot: 'db' },
]

// LS-D15: по строке на режим кривых; полосы режима — на его строке (laneModeBands, PCV-D5). PCV-D15: «Клипы» —
// строка только у дорожки с PCM-голосом (или там, где режим включён, — чтобы его можно было снять), offeredModes. Так же — режимы одного типа
// голоса: «Глубина» у дорожки с SAM (SAM-D13), «Движение», «Скорость движения» и «Ширина» — с «Шумом» (NV-D19).
const modeRows = computed(() =>
  offeredModes({ pcm: props.form.clipBandAvailable, own: props.form.ownModes }, props.form.modes).map((mode) => ({
    mode,
    on: props.form.modes.includes(mode),
    label: t(`audio.gtrackMode_${mode}`),
    bands: laneModeBands(mode, {
      beatBand: props.form.beatBand,
      beatBandAvailable: props.form.beatBandAvailable,
      balanceBand: props.form.balanceBand,
      clipBand: props.form.clipBand,
      clipBandAvailable: props.form.clipBandAvailable,
    }),
  })),
)
// LNP5.3 (LNP-D24): форма аудиополосы. Порядок кнопок — Блоки | Капсулы | Скрыть (список — здесь: импорт типа стирается,
// а значение тянуло бы модуль в сборку SSR-замка формы).
const CLIP_VIEWS: readonly AudioClipView[] = ['blocks', 'capsules', 'hidden']
const CLIP_VIEW_LABEL_KEY: Readonly<Record<AudioClipView, string>> = {
  blocks: 'audio.gtrackClipViewBlocks',
  capsules: 'audio.gtrackClipViewCapsules',
  hidden: 'audio.gtrackClipViewHidden',
}
const clipViewOptions = computed(() => CLIP_VIEWS.map((aView) => ({ label: t(CLIP_VIEW_LABEL_KEY[aView]), value: aView, slot: aView })))
// «Полоса баланса» — подложка «Клипов» и «Громкости» (laneModeBands): инертна, пока график клипов скрыт.
const balanceBandLive = computed(() => props.form.audioView.keepClipView !== 'hidden')
const staleFrequencyModes = computed(() => props.form.modes.filter((aMode) => aMode === 'base' || aMode === 'beat' || isVoicePointMode(aMode)))

function onBand(aBand: LaneBand, aOn: boolean): void {
  const laneId = props.form.laneId
  if (aBand === 'beat') emit('action', { kind: 'set-beat-band', laneId, value: aOn })
  else if (aBand === 'balance') emit('action', { kind: 'set-balance-band', laneId, value: aOn })
  else emit('action', { kind: 'set-clip-band', laneId, value: aOn })
}
function bandLabel(aBand: LaneBand): string {
  if (aBand === 'beat') return t('audio.gtrackBeatBand')
  if (aBand === 'balance') return t('audio.gtrackBalanceBand')
  return t('audio.gtrackClipBand')
}

const PART_LABEL_KEY: Readonly<Record<SoloPart, string>> = {
  wave: 'audio.gtrackSoloWave',
  spectrum: 'audio.gtrackSoloSpectrum',
  overlay: 'audio.gtrackSoloOverlay',
}
// LNP5.6 (LNP-D26): подсказка чипа.
const PART_TIP_KEY: Readonly<Record<SoloPart, string>> = {
  wave: 'audio.gtrackSoloWaveTip',
  spectrum: 'audio.gtrackSoloSpectrumTip',
  overlay: 'audio.gtrackSoloOverlayTip',
}
// LS5.3: горит = режим настроен И его график не скрыт своим глазом.
const partOptions = computed(() => {
  const parts = soloParts(props.form.soloMode)
  return SOLO_PARTS.map((part) => ({
    part,
    on: parts[part] && !props.form.hiddenParts.includes(part),
    label: t(PART_LABEL_KEY[part]),
    tipKey: PART_TIP_KEY[part],
  }))
})

const placementOptions = computed(() => [
  { label: t('audio.gtrackSoloSublane'), value: false, slot: 'sublane' },
  { label: t('audio.gtrackSoloUnder'), value: true, slot: 'under' },
])
</script>

<style scoped>
/* LNP3.9: подзаголовок группы аудиоформы («Клипы», «Уровни»). */
.lane-form__subhead {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  margin-top: 4px;
  opacity: 0.75;
  text-transform: uppercase;
}
.lane-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* Каждый блок — своя карточка, чтобы половины формы не сливались.
   LCL-D8 (план lane-color, п. 3 владельца: «Слишком плотная форма получилась, текст идёт пости с наложением»): элементы
   блока — колонкой с зазором 4px; галки и тумблеры — по своей ширине, не во всю строку. Мера — T-194 [5]: соседи блока не
   ближе 4px, межстрочный интервал пояснений не меньше 1.4 кегля. */
.lane-view__block {
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px 8px;
}
.lane-view__block > .q-checkbox,
.lane-view__block > .q-toggle {
  align-self: flex-start;
}
/* LCL-D9: строка цвета — кружок, подпись (занимает остаток), крестик у правого края. */
.lane-form__color-label {
  flex: 1 1 auto;
  margin-top: 0;
  padding-left: 8px;
}
/* LCL-D8: кнопки вида клипов — отдельной строкой в рамке, как переключатель размещения. */
.lane-form__clip-view {
  border: 1px solid rgba(148, 163, 184, 0.35);
  margin: 2px 0;
}
.lane-view__block-head {
  font-size: 13px;
  font-weight: 600;
}
/* По колонке на режим: галка, под ней с отступом — её полоса (LS6.5). */
.lane-view__mode-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-left: 14px;
}
.lane-view__mode-box {
  font-size: 12px;
}
/* Отступ 24px — МАРЖИНОМ: паддинг оставил бы рамку контрола вровень с галкой и сдвинул бы только глиф. */
.lane-view__band {
  align-self: flex-start;
  font-size: 11px;
  margin-left: 24px;
  opacity: 0.9;
}
/* PCV-D15: вне строк режимов — отступ строк, без лишних 24px полосы. */
.lane-view__clip-strip {
  align-self: flex-start;
  font-size: 11px;
  margin-top: 2px;
  margin-left: 14px;
  opacity: 0.9;
}
.lane-view__parts {
  display: flex;
  gap: 4px;
  margin-top: 2px;
  padding-left: 14px;
}
.lane-view__chip {
  border: 1px solid rgba(148, 163, 184, 0.35);
  flex: 0 1 auto;
  font-size: 11px;
  padding: 1px 7px;
}
.lane-view__hint {
  font-size: 10.5px;
  line-height: 1.45;
  margin: 2px 0;
  opacity: 0.65;
  padding-left: 14px;
}
.lane-view__label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  margin-top: 4px;
  opacity: 0.75;
  padding-left: 14px;
  text-transform: uppercase;
}
.lane-view__placement {
  border: 1px solid rgba(148, 163, 184, 0.35);
  margin-left: 14px;
  margin-top: 4px;
  width: calc(100% - 14px);
}
.lane-view__placement :deep(.q-btn) {
  font-size: 10.5px;
  line-height: 1.2;
  padding: 4px;
}
/* LNP3.3 (LNP-D15): ~9 строк по 24px, дальше — своя прокрутка. */
.lane-form__voice-list {
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 4px;
  max-height: 220px;
  overflow-y: auto;
  padding: 2px 0;
}
.lane-form__voice {
  align-items: center;
  display: flex;
  gap: 4px;
  min-width: 0;
  padding-left: 6px;
}
.lane-form__voice-color {
  flex: 0 0 auto;
}
.lane-form__voice-label {
  flex: 1 1 auto;
  font-size: 12px;
  min-width: 0;
}
/* NP5.2: разрушающий блок — красной рамкой, чтобы его не приняли за очередную галочку видимости. */
.lane-view__block--voice {
  border-color: rgba(244, 114, 114, 0.45);
}
.lane-view__remove-voice,
.lane-form__remove-lane {
  font-size: 12px;
  width: 100%;
}
</style>
