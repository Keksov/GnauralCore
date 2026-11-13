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
    <!-- БЛОК 1 — кривые расписания (LS-D14): флажок прячет их, дорожка остаётся на экране; ниже — режимы, у режима
         со своей полосой она стоит под ним (LS6.5). -->
    <div class="lane-view__block lane-view__block--schedule">
      <q-checkbox
        dense size="xs"
        class="lane-view__block-head lane-view__head--schedule"
        :model-value="form.curvesShown"
        :label="t('audio.gtrackScheduleGraphs')"
        @update:model-value="(v: boolean) => emit('action', { kind: 'set-curves-shown', laneId: form.laneId, value: v })"
      />
      <template v-if="!form.audioOnly">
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
      <!-- LNP3.9 (LNP-D22, владелец п. 14: «Для аудио дорожек/клипов должен быть другой набор настроек (точно тут не нужны
           базовая частота и частота биений)»): полоса только из аудиоголосов — своя раскладка по смыслу. Частот у
           аудиофайла нет (PCV-D17); «Клипы» — показ клипов, капсулы на громкости и полоса клипов; «Уровни» — громкость,
           баланс и ОДНА «Полоса баланса» (в обычной форме тот же флаг стоит под двумя режимами). Классы — прежние: на них
           держатся сценарии. Флажок блока выше — тот же: только им возвращаются спрятанные кривые полосы. -->
      <template v-else>
        <div class="lane-form__subhead" data-lane-form-group="clips">{{ t('audio.gtrackAudioClipsGroup') }}</div>
        <div class="lane-view__mode-row">
          <q-checkbox
            dense size="xs"
            class="lane-view__mode-box"
            :model-value="hasMode('clips')"
            :label="t('audio.gtrackShowClips')"
            @update:model-value="(v: boolean) => emit('action', { kind: 'toggle-mode', laneId: form.laneId, mode: 'clips', on: v })"
          />
        </div>
        <q-toggle
          dense size="xs"
          class="lane-view__band lane-view__band--clips"
          :model-value="form.clipBand"
          :label="t('audio.gtrackClipBandOnVolume')"
          :disable="!hasMode('volume')"
          :title="hasMode('volume') ? undefined : t('audio.gtrackMode_volume')"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-clip-band', laneId: form.laneId, value: v })"
        />
        <q-toggle
          dense size="xs"
          class="lane-view__clip-strip"
          :model-value="form.clipStrip"
          :label="t('audio.gtrackClipStrip')"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-clip-strip', laneId: form.laneId, value: v })"
        />
        <div class="lane-form__subhead" data-lane-form-group="levels">{{ t('audio.gtrackAudioLevelsGroup') }}</div>
        <div v-for="mode in AUDIO_LEVEL_MODES" :key="mode" class="lane-view__mode-row">
          <q-checkbox
            dense size="xs"
            class="lane-view__mode-box"
            :model-value="hasMode(mode)"
            :label="t(`audio.gtrackMode_${mode}`)"
            @update:model-value="(v: boolean) => emit('action', { kind: 'toggle-mode', laneId: form.laneId, mode, on: v })"
          />
        </div>
        <q-toggle
          dense size="xs"
          class="lane-view__band lane-view__band--balance"
          :model-value="form.balanceBand"
          :label="t('audio.gtrackBalanceBand')"
          :disable="!balanceBandLive"
          :title="balanceBandLive ? undefined : t('audio.gtrackMode_volume')"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-balance-band', laneId: form.laneId, value: v })"
        />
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
      />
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
        />
      </div>
      <div class="lane-view__hint">{{ t('audio.gtrackSoloHint') }}</div>
      <template v-if="audioActive">
        <div class="lane-view__label">{{ t('audio.gtrackSoloPlacement') }}</div>
        <q-btn-toggle
          :model-value="form.soloInline"
          dense unelevated no-caps spread
          class="lane-view__placement"
          toggle-color="primary"
          :options="placementOptions"
          @update:model-value="(v: boolean) => emit('action', { kind: 'set-solo-inline', laneId: form.laneId, value: v })"
        />
      </template>
    </div>

    <!-- БЛОК 3 — «Голоса» (LNP-D3, LNP-D4): галка = голос в этой дорожке (голос может стоять и в других). Mute и микс —
         свойства ГОЛОСА, а не дорожки: пишутся прежними путями (mute — страницей, микс — setVoiceInMix). -->
    <div v-if="variant === 'panel'" class="lane-view__block lane-form__voices" data-lane-form-voices>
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
          <span class="lane-form__voice-dot" :style="{ background: v.dotColor }" />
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
    <div v-if="variant === 'panel' || form.removableVoiceName !== null" class="lane-view__block lane-view__block--voice">
      <q-btn
        v-if="form.removableVoiceName !== null"
        v-close-popup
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
        v-if="variant === 'panel'"
        v-close-popup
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

import { SOLO_PARTS, soloActive, soloParts, type SoloPart } from '../composables/lane-solo-audio'
import { offeredModes } from '../composables/gtrack-render'
import { laneModeBands, type LaneBand } from '../composables/lane-view-bands'
import type { LaneFormSnapshot, LanePanelAction } from '../composables/lane-panel-model'
import type { GTrackMode } from '../composables/gtrack-render'

const props = defineProps<{
  form: LaneFormSnapshot
  /**
   * Где нарисована форма. 'menu' — меню-глаз трекбара до LNP3.1: прежний состав (два блока отображения и «Удалить
   * голос», если есть кого), его держат probe-lane-solo-eye и сценарии; состав и удаление дорожки там ещё в диалоге
   * «Настройки дорожки». 'panel' — панель «Дорожки»: полная форма с «Голосами» и «Удалить дорожку». Обязательный:
   * у отсутствующего пропа нет безопасного умолчания.
   */
  variant: 'menu' | 'panel'
}>()
const emit = defineEmits<{ action: [action: LanePanelAction] }>()

const { t } = useI18n()

const audioActive = computed(() => soloActive(props.form.soloMode))

// LS-D15: по строке на режим кривых; полосы режима — на его строке (laneModeBands, PCV-D5). PCV-D15: «Клипы» —
// строка только у дорожки с PCM-голосом (или там, где режим включён, — чтобы его можно было снять), offeredModes.
const modeRows = computed(() =>
  offeredModes(props.form.clipBandAvailable, props.form.modes).map((mode) => ({
    mode,
    on: props.form.modes.includes(mode),
    label: t(`audio.gtrackMode_${mode}`),
    bands: laneModeBands(mode, {
      beatBand: props.form.beatBand,
      balanceBand: props.form.balanceBand,
      clipBand: props.form.clipBand,
      clipBandAvailable: props.form.clipBandAvailable,
    }),
  })),
)
// LNP3.9 (LNP-D22): форма полосы только из аудиоголосов.
const AUDIO_LEVEL_MODES: readonly GTrackMode[] = ['volume', 'balance']
const FREQUENCY_MODES: readonly GTrackMode[] = ['base', 'beat']
function hasMode(aMode: GTrackMode): boolean {
  return props.form.modes.includes(aMode)
}
// «Полоса баланса» — полоса режимов «Клипы» и «Громкость» (laneModeBands): инертна, пока ни один из них не отмечен.
const balanceBandLive = computed(() => hasMode('clips') || hasMode('volume'))
const staleFrequencyModes = computed(() => FREQUENCY_MODES.filter((aMode) => hasMode(aMode)))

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
// LS5.3: горит = режим настроен И его график не скрыт своим глазом.
const partOptions = computed(() => {
  const parts = soloParts(props.form.soloMode)
  return SOLO_PARTS.map((part) => ({
    part,
    on: parts[part] && !props.form.hiddenParts.includes(part),
    label: t(PART_LABEL_KEY[part]),
  }))
})

const placementOptions = computed(() => [
  { label: t('audio.gtrackSoloSublane'), value: false },
  { label: t('audio.gtrackSoloUnder'), value: true },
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
/* Каждый блок — своя карточка, чтобы половины формы не сливались. */
.lane-view__block {
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 6px;
  padding: 6px 8px 8px;
}
.lane-view__block-head {
  font-size: 13px;
  font-weight: 600;
}
/* По колонке на режим: галка, под ней с отступом — её полоса (LS6.5). */
.lane-view__mode-row {
  display: flex;
  flex-direction: column;
  padding-left: 14px;
}
.lane-view__mode-box {
  font-size: 12px;
}
/* Отступ 24px — МАРЖИНОМ: паддинг оставил бы рамку контрола вровень с галкой и сдвинул бы только глиф. */
.lane-view__band {
  align-self: flex-start;
  font-size: 11px;
  margin-bottom: 2px;
  margin-left: 24px;
  opacity: 0.9;
}
/* PCV-D15: вне строк режимов — отступ строк, без лишних 24px полосы. */
.lane-view__clip-strip {
  align-self: flex-start;
  font-size: 11px;
  margin-top: 6px;
  margin-left: 14px;
  opacity: 0.9;
}
.lane-view__parts {
  display: flex;
  gap: 4px;
  margin-top: 6px;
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
  line-height: 1.3;
  margin-top: 6px;
  opacity: 0.65;
  padding-left: 14px;
}
.lane-view__label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  margin-top: 8px;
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
.lane-form__voice-dot {
  border-radius: 50%;
  display: inline-block;
  flex: 0 0 auto;
  height: 10px;
  width: 10px;
}
.lane-form__voice-label {
  flex: 1 1 auto;
  font-size: 12px;
  min-width: 0;
}
/* NP5.2: разрушающий блок — красной рамкой, чтобы его не приняли за очередную галочку видимости. */
.lane-view__block--voice {
  border-color: rgba(244, 114, 114, 0.45);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.lane-view__remove-voice,
.lane-form__remove-lane {
  font-size: 12px;
  width: 100%;
}
</style>
