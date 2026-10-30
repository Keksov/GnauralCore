<template>
  <!-- lane-solo-eye (LS-D1/LS-D2, owner 2026-08-14): the lane's visibility eye lives in the track's
       header bar, immediately left of the settings gear, and carries a caret that opens this
       sub-form. TWO glued buttons rather than a `split` q-btn-dropdown: QBtnDropdown's default slot
       IS the menu content, so an AppTooltip put there renders inside the popup instead of on the
       button (see ViewModeDropdown.vue) — and every icon-only control here owes a tooltip.
       LS-D15 (owner 2026-08-14): the form is now the track's WHOLE visibility form — two blocks,
       «Gnaural расписание» (the schedule curves, moved here out of the settings dialog) and
       «Аудио-графики» (the solo wave/spectrum) — each headed by its own checkbox. -->
  <span class="lane-view">
    <q-btn
      dense flat size="xs"
      class="lane-view__eye"
      icon="visibility"
      :aria-label="t('audio.trackHide')"
      @click="emit('hide')"
    >
      <app-tooltip>{{ t('audio.trackHide') }}</app-tooltip>
    </q-btn>
    <q-btn
      dense flat size="xs"
      class="lane-view__caret"
      icon="arrow_drop_down"
      :color="audioActive ? 'primary' : undefined"
      :aria-label="t('audio.gtrackViewMenu')"
    >
      <app-tooltip>{{ t('audio.gtrackViewMenu') }}</app-tooltip>
      <q-menu anchor="bottom right" self="top right">
        <div class="lane-view__menu">
          <!-- БЛОК 1 — the schedule curves (LS-D14): the header checkbox hides them while the track
               itself stays on screen; the four rows below are the modes it draws, each with its own
               band toggle on the SAME row (owner). -->
          <div class="lane-view__block lane-view__block--schedule">
            <q-checkbox
              dense size="xs"
              class="lane-view__block-head lane-view__head--schedule"
              :model-value="curvesShown"
              :label="t('audio.gtrackScheduleGraphs')"
              @update:model-value="(v: boolean) => emit('update:curvesShown', v)"
            />
            <!-- LS6.5 (owner 2026-08-15): the band toggle sits UNDER its checkbox, indented — the
                 layout the settings dialog had — not to the right of it. -->
            <div v-for="row in modeRows" :key="row.mode" class="lane-view__mode-row">
              <q-checkbox
                dense size="xs"
                class="lane-view__mode-box"
                :model-value="row.on"
                :label="row.label"
                @update:model-value="(v: boolean) => emit('toggle-mode', row.mode, v)"
              />
              <!-- The band belongs to its mode and is inert while that mode is unchecked — the same
                   rule the settings dialog had. Native `title` for the disabled hint (AGENTS.md
                   exception 2: Quasar's native `disabled` swallows the events a tooltip needs). -->
              <!-- pcm-viz PCV-D5: a row may carry more than one band — «Громкость» has the balance
                   corridor and, on a lane with a PCM voice, «Клипы» under it. -->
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
            <!-- pcm-viz PCV-D15: «Полоса клипов» — NOT a mode row (it works in any mode), so it sits
                 under the rows; only a lane with a PCM voice has it. -->
            <q-toggle
              v-if="clipStripAvailable"
              dense size="xs"
              class="lane-view__clip-strip"
              :model-value="clipStrip"
              :label="t('audio.gtrackClipStrip')"
              @update:model-value="(v: boolean) => emit('update:clipStrip', v)"
            />
          </div>

          <!-- БЛОК 2 — the solo audio graphs. LS5.3: a chip lit = «this graph is on screen»; a graph
               hidden by its own eye simply goes out and lights back up on a click. -->
          <div class="lane-view__block lane-view__block--audio">
            <q-checkbox
              dense size="xs"
              class="lane-view__block-head lane-view__head--audio"
              :model-value="graphsShown"
              :label="t('audio.gtrackAudioGraphs')"
              @update:model-value="(v: boolean) => emit('update:graphsShown', v)"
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
                @click="emit('toggle-part', opt.part, !opt.on)"
              />
            </div>
            <div class="lane-view__hint">{{ t('audio.gtrackSoloHint') }}</div>
            <template v-if="audioActive">
              <div class="lane-view__label">{{ t('audio.gtrackSoloPlacement') }}</div>
              <q-btn-toggle
                :model-value="soloInline"
                dense unelevated no-caps spread
                class="lane-view__placement"
                toggle-color="primary"
                :options="placementOptions"
                @update:model-value="(v: boolean) => emit('update:soloInline', v)"
              />
            </template>
          </div>

          <!-- new-project NP5.2 (NP-D13; владелец п.11: «удаление — в заголовке дорожки и в
               меню»): «Удалить голос» — ТРЕТИЙ блок этой формы, отделённый и красный.
               ЭТО НЕ «УДАЛИТЬ ДОРОЖКУ». Дорожка — это вид (её удаление живёт в диалоге настроек
               дорожки, `gtrackRemoveLane`, и голос при этом цел). Здесь уходит сам ГОЛОС: из
               расписания, из файла и из всех дорожек сразу. Поэтому и значок другой
               (`person_remove` — тот же, которым журнал помечает шаг voice-remove), и цвет
               негативный, и подпись называет голос вслух.
               КОГО именно — решает хозяин (`laneRemovalVoiceId`, NP-D12 применённое к ЭТОЙ
               дорожке) и передаёт сюда ИМЕНЕМ. `null` = удалять нечего (дорожка пуста), и тогда
               пункта нет вовсе: серая строка обещала бы действие, которого у неё не появится.
               Слушатель ОБЪЯВЛЕН emit-ом: у этого компонента корень — `<span>`, но контракт
               панели дорожек всё равно объявленный (F-0039/F-0051). -->
          <div v-if="removableVoiceName !== null" class="lane-view__block lane-view__block--voice">
            <q-btn
              v-close-popup
              dense flat no-caps size="sm"
              class="lane-view__remove-voice"
              color="negative"
              icon="person_remove"
              :label="t('audio.voiceRemove')"
              :aria-label="t('audio.voiceRemove')"
              @click="emit('remove-voice')"
            >
              <app-tooltip>{{ removableVoiceName }}</app-tooltip>
            </q-btn>
          </div>
        </div>
      </q-menu>
    </q-btn>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import { SOLO_PARTS, soloActive, soloParts, type SoloPart } from '../composables/lane-solo-audio'
import { offeredModes, type GTrackMode } from '../composables/gtrack-render'
import { laneModeBands, type LaneBand } from '../composables/lane-view-bands'
import type { GTrackSoloMode } from '../composables/use-gtrack-lanes'

const props = defineProps<{
  /** The lane's persisted solo mode (owned by the host TracksPanel / the lane model). */
  soloMode: GTrackSoloMode
  /** false = a separate graph below the curves, true = drawn under them (VS-D2 wording). */
  soloInline: boolean
  /** LS4.2 (req 3): at least one of the lane's audio graphs is currently shown. */
  graphsShown: boolean
  /** LS5.3: parts whose graph is hidden by its own eye — their chips read as OFF (still clickable). */
  hiddenParts: readonly SoloPart[]
  /** LS-D14: the schedule curves are on screen (the «Gnaural расписание» checkbox). */
  curvesShown: boolean
  /** VS4.1: which curve modes this lane draws. */
  modes: readonly GTrackMode[]
  /** The band overlays that live on their mode's row. */
  beatBand: boolean
  balanceBand: boolean
  /** pcm-viz PCV-D5: the RESOLVED «Клипы» switch (absent field = on for PCM, resolved by the host). */
  clipBand: boolean
  /** PCV-D5: the lane holds a PCM voice — only then does the «Клипы» toggle exist. Required, not `?`:
   *  an absent Boolean prop casts to false and would hide the row silently. */
  clipBandAvailable: boolean
  /** pcm-viz PCV-D15: the RESOLVED «Полоса клипов» switch (absent field = the mixed-lane default, resolved by
   *  the host) and whether the lane has a PCM voice at all. Required, not `?` — same reason as above. */
  clipStrip: boolean
  clipStripAvailable: boolean
  /**
   * new-project NP5.2 (NP-D13): имя голоса, который уберёт «Удалить голос» этой дорожки; `null` —
   * убирать нечего, и пункта нет.
   *
   * ОБЯЗАТЕЛЬНЫЙ, а не `?`: необязательный проп при отсутствии даёт `undefined`, а `undefined
   * !== null` — истина, и пункт показался бы у дорожки, о которой хозяин не сказал ничего
   * (родня памятки «отсутствующий Boolean-проп приводится к false»). Здесь цена такой ошибки —
   * разрушающая команда без адресата.
   */
  removableVoiceName: string | null
}>()

const emit = defineEmits<{
  (event: 'hide'): void
  /** LS5.3: switch one mode chip on/off — «on» means «draw this graph and make sure it is shown». */
  (event: 'toggle-part', part: SoloPart, on: boolean): void
  (event: 'update:soloInline', value: boolean): void
  (event: 'update:graphsShown', value: boolean): void
  (event: 'update:curvesShown', value: boolean): void
  (event: 'toggle-mode', mode: GTrackMode, on: boolean): void
  (event: 'update:beatBand', value: boolean): void
  (event: 'update:balanceBand', value: boolean): void
  (event: 'update:clipBand', value: boolean): void
  (event: 'update:clipStrip', value: boolean): void
  /** NP5.2 (NP-D13): «Удалить голос» нажата. БЕЗ аргумента: кого удалять, знает хозяин — он же и
   *  назвал имя в `removableVoiceName`, и второй экземпляр того же адреса тут разошёлся бы с ним. */
  (event: 'remove-voice'): void
}>()

const { t } = useI18n()

const audioActive = computed(() => soloActive(props.soloMode))

// LS-D15: one row per curve mode; the modes that carry a band show it on the same row (which bands a
// row has is the pure laneModeBands — PCV-D5 locks it by unit). PCV-D15: «Клипы» is a row only on a lane
// with a PCM voice (or where it is on — so it can be switched off) — offeredModes.
const modeRows = computed(() =>
  offeredModes(props.clipBandAvailable, props.modes).map((mode) => ({
    mode,
    on: props.modes.includes(mode),
    label: t(`audio.gtrackMode_${mode}`),
    bands: laneModeBands(mode, {
      beatBand: props.beatBand,
      balanceBand: props.balanceBand,
      clipBand: props.clipBand,
      clipBandAvailable: props.clipBandAvailable,
    }),
  })),
)
/** One handler, one typed emit per band. */
function onBand(band: LaneBand, on: boolean): void {
  if (band === 'beat') emit('update:beatBand', on)
  else if (band === 'balance') emit('update:balanceBand', on)
  else emit('update:clipBand', on)
}
function bandLabel(band: LaneBand): string {
  if (band === 'beat') return t('audio.gtrackBeatBand')
  if (band === 'balance') return t('audio.gtrackBalanceBand')
  return t('audio.gtrackClipBand')
}

const PART_LABEL_KEY: Readonly<Record<SoloPart, string>> = {
  wave: 'audio.gtrackSoloWave',
  spectrum: 'audio.gtrackSoloSpectrum',
  overlay: 'audio.gtrackSoloOverlay',
}
// LS5.3: lit = the mode is configured AND its graph is not hidden by its own eye.
const partOptions = computed(() => {
  const parts = soloParts(props.soloMode)
  return SOLO_PARTS.map((part) => ({
    part,
    on: parts[part] && !props.hiddenParts.includes(part),
    label: t(PART_LABEL_KEY[part]),
  }))
})

const placementOptions = computed(() => [
  { label: t('audio.gtrackSoloSublane'), value: false },
  { label: t('audio.gtrackSoloUnder'), value: true },
])
</script>

<style scoped>
/* The two buttons read as ONE control: no gap, and the caret is a narrow strip beside the eye.
   LS4.3 (owner 2026-08-14, req 2: «стрелочка практически не видима»): the pair is a bordered chip
   with a divider before the caret, and both glyphs are drawn at full contrast instead of inheriting
   the bar's dimmed text colour. */
.lane-view {
  align-items: center;
  background: rgba(148, 163, 184, 0.16);
  border: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 4px;
  display: inline-flex;
  flex: 0 0 auto;
  height: 18px;
}
.lane-view:hover {
  background: rgba(148, 163, 184, 0.28);
  border-color: rgba(203, 213, 225, 0.8);
}
.lane-view__eye {
  border-radius: 3px 0 0 3px;
  color: #e2e8f0;
  min-height: 0;
  padding: 0 3px;
}
.lane-view__caret {
  border-left: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 0;
  color: #e2e8f0;
  min-height: 0;
  min-width: 0;
  padding: 0;
}

/* LS-D15 rev 2 (owner 2026-08-15): the band moved back UNDER its checkbox, so the row no longer has
   to fit two controls side by side — 360px is enough for the longest band label («Полоса баланса
   (L/R громкость)») on one line, and the form goes back to being compact. */
.lane-view__menu {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  width: 360px;
}
/* Each block is visually its own card, so the two halves of the form never blur together. */
.lane-view__block {
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 6px;
  padding: 6px 8px 8px;
}
.lane-view__block-head {
  font-size: 13px;
  font-weight: 600;
}
/* One column per mode: the checkbox, then its band toggle indented beneath it (LS6.5). */
.lane-view__mode-row {
  display: flex;
  flex-direction: column;
  padding-left: 14px;
}
.lane-view__mode-box {
  font-size: 12px;
}
/* The same 24px inset the settings dialog used (.tracks-panel__mode-block-extra), as a MARGIN: a
   padding would leave the control's own box aligned with the checkbox and only shift its glyph. */
.lane-view__band {
  align-self: flex-start;
  font-size: 11px;
  margin-bottom: 2px;
  margin-left: 24px;
  opacity: 0.9;
}
/* PCV-D15: outside the mode rows, so it takes the rows' own inset rather than the band's extra 24px. */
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

/* NP5.2: третий блок формы — разрушающий, поэтому и обведён иначе: красной рамкой, а не серой,
   чтобы его нельзя было принять за очередную галочку видимости. */
.lane-view__block--voice {
  border-color: rgba(244, 114, 114, 0.45);
}
.lane-view__remove-voice {
  font-size: 12px;
  width: 100%;
}
</style>
