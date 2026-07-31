<template>
  <!-- track-editor TE2.1 (TE-D2, owner req. 3): the per-track source editor in the standard
       dockable @panel chrome, opened by the icon in a track's bar and retargeted to the last
       clicked track (the LaneSpectrumSettingsDialog pattern).
       Detach is OFF for now (TE-D17): a detached window runs its own gtracks singleton, so the
       staging copy of phase B would simply not exist there. Every detachable panel here solves that
       with a *Remote adapter (parent pushes a snapshot, child bridges gestures back as one
       'action') — that adapter can only be written once the editor HAS content, so the decision is
       revisited when staging and the point tables land (phases B/C). -->
  <!-- TE4.6 (TE-D13): the SURFACE marker. Everything inside this panel belongs to the track editor, so
       Ctrl+Z/Ctrl+Y here walk its staging history and the project's undo stays out — a guard could not
       express that, since 'always' short-circuits before the target is examined. -->
  <PanelWindow
    :state="panel"
    :title="panelTitle"
    icon="edit_note"
    :allow-detach="false"
    data-hotkey-surface="track-editor"
  >
    <div class="track-editor-dialog__body">
      <div v-if="lane === null" class="track-editor-dialog__empty text-body2 text-grey-7">
        {{ t('audio.trackEditorNoTrack') }}
      </div>
      <template v-else>
        <!-- TE4.5b (TE-D10a, ветка «редактор закрыт»): пока редактор был закрыт, трек правили в
             графике — правки ушли в главный журнал, а отложенный черновик остался. Две истины, выбрать
             может только владелец, поэтому баннер ПОСТОЯННЫЙ: он не закрывается сам и не имеет крестика,
             а исчезает только по одной из двух кнопок. -->
        <q-banner
          v-if="conflictCount > 0"
          dense
          class="track-editor-dialog__banner bg-warning text-black"
        >
          <template #avatar>
            <q-icon name="warning" />
          </template>
          {{ t('audio.trackEditorDraftConflict', { count: conflictCount }) }}
          <template #action>
            <!-- The primary action of this state: with the banner up nothing is staged yet, so
                 «Применить» is necessarily disabled until the draft comes back (owner 2026-07-31). -->
            <q-btn
              dense unelevated no-caps
              color="primary"
              :label="t('audio.trackEditorDraftReturn')"
              @click="onReturnToDraft"
            />
            <q-btn
              dense flat no-caps
              :label="t('audio.trackEditorDraftDismiss')"
              @click="onDismissDraft"
            />
          </template>
        </q-banner>
        <!-- TE2.1 is the shell only: identity + duration. The voice bars (TE2.2), the point tables
             (phase C) and «Применить» (TE2.3) mount inside this body. -->
        <div class="track-editor-dialog__meta">
          <div class="track-editor-dialog__meta-row">
            <span class="track-editor-dialog__meta-label text-caption text-grey-7">
              {{ t('audio.trackEditorVoices') }}
            </span>
            <span class="track-editor-dialog__meta-value text-body2">{{ voiceNames }}</span>
          </div>
          <div class="track-editor-dialog__meta-row">
            <span class="track-editor-dialog__meta-label text-caption text-grey-7">
              {{ t('audio.trackEditorDuration') }}
            </span>
            <span class="track-editor-dialog__meta-value text-body2">{{ durationLabel }}</span>
          </div>
        </div>
        <q-separator />
        <!-- TE2.3 (TE-D4, owner req. 13): «Применить» переносит все локальные правки в главный
             журнал ОДНОЙ записью, а не набором индивидуальных. Счётчик — число изменённых полей
             относительно живой модели прямо сейчас (TE-D11), поэтому он честен, даже если трек
             успели поправить в графике. mute в счётчик не входит: он уже применён. -->
        <div class="track-editor-dialog__actions">
          <!-- TE4.6 (TE-D13): the editor's OWN undo/redo — the staging model's cursor, not the project
               journal. Shown as buttons because a hotkey nobody can see is half a feature; the tooltip
               names the key. -->
          <q-btn
            dense flat round
            icon="undo"
            :disable="!staging.canUndo.value"
            @click="staging.undo()"
          >
            <app-tooltip>{{ t('audio.trackEditorUndo') }}</app-tooltip>
          </q-btn>
          <q-btn
            dense flat round
            icon="redo"
            :disable="!staging.canRedo.value"
            @click="staging.redo()"
          >
            <app-tooltip>{{ t('audio.trackEditorRedo') }}</app-tooltip>
          </q-btn>
          <!-- TE5.4 (owner): «в редакторе нужна кнопка для открытия/закрытия панели undo». The
               companion still opens with the editor; this makes closing and reopening it possible
               without closing the editor itself. -->
          <q-btn
            dense flat round
            icon="history"
            :color="historyPanel.open ? 'primary' : undefined"
            @click="historyPanel.open = !historyPanel.open"
          >
            <app-tooltip>{{ t('audio.trackHistoryTitle') }}</app-tooltip>
          </q-btn>
          <q-space />
          <q-btn
            dense
            no-caps
            color="primary"
            icon="check"
            :label="applyLabel"
            :disable="!staging.hasPending.value"
            @click="onApply"
          />
        </div>
        <q-separator />
        <!-- TE2.2 (owner req. 7): «редактор трека должен отображать список голосов — каждый голос
             сворачиваемый бар; в баре можно отредактировать название голоса, mute, mono».
             Название и mono идут в staging (видны только здесь до «Применить»); mute применяется
             сразу — он живёт не в модели, а в voiceState проекта, и общим undo не откатывается
             (TE-D4). Изменённые поля помечены точкой. -->
        <div class="track-editor-dialog__voices">
          <q-expansion-item
            v-for="voice in staging.voices.value"
            :key="voice.id"
            dense
            :default-opened="staging.voices.value.length === 1"
            header-class="track-editor-dialog__voice-header"
          >
            <template #header>
              <q-item-section>
                <div class="track-editor-dialog__voice-title">
                  <span class="text-body2">{{ voiceLabel(voice) }}</span>
                  <q-badge v-if="voice.descriptionChanged || voice.monoChanged || voice.pointsChanged > 0" color="primary" rounded />
                  <q-badge v-if="voice.preparse" color="grey-6" :label="t('audio.trackEditorGenerated')" />
                </div>
                <div class="text-caption text-grey-7">
                  {{ t('audio.trackEditorPoints', { count: voice.pointCount }) }}
                  <span v-if="voice.pointsChanged > 0" class="text-primary">
                    · {{ t('audio.trackEditorPointsChanged', { count: voice.pointsChanged }) }}
                  </span>
                </div>
              </q-item-section>
            </template>

            <div class="track-editor-dialog__voice-body">
              <q-input
                dense
                outlined
                :model-value="voice.description"
                :label="t('audio.trackEditorVoiceName')"
                :disable="voice.preparse"
                @update:model-value="(v) => onRename(voice.id, v)"
              />
              <div class="track-editor-dialog__voice-toggles">
                <q-toggle
                  dense
                  :model-value="voice.mono"
                  :label="t('audio.trackEditorMono')"
                  :disable="voice.preparse"
                  @update:model-value="(v: boolean) => staging.setVoiceMono(voice.id, v)"
                />
                <q-toggle
                  dense
                  :model-value="isVoiceMuted(voice.id)"
                  :label="t('audio.trackEditorMute')"
                  @update:model-value="(v: boolean) => emit('patch-voice-state', { voiceId: voice.id, muted: v })"
                />
              </div>
              <!-- TE-D4: mute обходит staging и «Применить» — говорим об этом прямо в UI. -->
              <div class="text-caption text-grey-7">{{ t('audio.trackEditorMuteHint') }}</div>

              <!-- TE5.1 (TE-D12, owner req.): аварийный люк — исходный XML ЭТОГО голоса. Показывается
                   так, как его записал бы редактор (документ, пропатченный staged-точками), а вставка
                   проверяется врезкой обратно в документ и запуском Gnaural.exe. -->
              <div>
                <q-btn
                  dense flat no-caps
                  size="sm"
                  icon="code"
                  :label="t('audio.trackEditorVoiceXml')"
                  @click="openVoiceXml(voice.id)"
                />
              </div>

              <!-- TE3.3 (TE-D6, квиз-2): таблица точек ЭТОГО голоса — тот же компонент, что в
                   групповой правке; отличается только адресат коммита (staging вместо живой модели)
                   и спрятанный футер: «Применить» у редактора один на весь трек. -->
              <div class="track-editor-dialog__table">
                <point-table-view
                  :groups="staging.voiceGroups(voice.id)"
                  :autosave="true"
                  hide-footer
                  :default-checked="false"
                  @action="staging.applyTableAction"
                />
              </div>
            </div>
          </q-expansion-item>
        </div>
      </template>
    </div>

    <!-- TE5.1: the XML hatch of ONE voice. A dialog rather than an inline area — the block is long,
         and the point tables must not be pushed off screen while it is open. -->
    <q-dialog v-model="xmlOpen">
      <q-card class="track-editor-dialog__xml-card">
        <q-card-section class="row items-center q-pb-none">
          <div class="text-subtitle2">{{ t('audio.trackEditorVoiceXmlTitle', { id: xmlVoiceId ?? 0 }) }}</div>
          <q-space />
          <q-btn dense flat round icon="close" v-close-popup />
        </q-card-section>
        <q-card-section>
          <div class="text-caption text-grey-7 q-mb-sm">{{ t('audio.trackEditorVoiceXmlHint') }}</div>
          <voice-xml-editor
            v-model="xmlText"
            :markers="xmlMarkers"
          />
          <div v-if="xmlError !== ''" class="text-negative text-caption q-mt-sm track-editor-dialog__xml-error">
            {{ xmlError }}
          </div>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat no-caps :label="t('audio.exportCancel')" v-close-popup />
          <q-btn
            unelevated no-caps
            color="primary"
            :label="t('audio.trackEditorVoiceXmlApply')"
            :disable="xmlBusy || xmlText.trim() === ''"
            @click="onApplyVoiceXml"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PanelWindow from '@panel/PanelWindow.vue'
import PointTableView from './PointTableView.vue'
import VoiceXmlEditor, { type VoiceXmlMarker } from './VoiceXmlEditor.vue'
import {
  classifyHotkeyFocus,
  findHotkeyCommand,
  letterKey,
  namedKey,
  type HotkeyCommand,
} from '../composables/editor-hotkeys'
import { useTrackEditorPanelState, useTrackEditorTarget } from '../stores/track-editor-panel'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import { useSharedGtrackLanes } from '../composables/use-gtrack-lanes'
import { useTrackEditorStaging, type TrackEditorVoiceRow } from '../composables/use-track-editor-staging'
import type { VoiceXmlIssue } from '../composables/voice-xml-edit'
import { useAudioStore } from '../stores/audio'

// TE2.2: mute is not a model field — it round-trips through AudioPage's voice-state patch, the same
// path the track list uses (TrackListPanel emits the identical event).
const emit = defineEmits<{
  'patch-voice-state': [patch: { voiceId: number; muted?: boolean; hidden?: boolean; color?: string }]
}>()

const { t } = useI18n()
const $q = useQuasar()
const panel = useTrackEditorPanelState()
const historyPanel = useTrackHistoryPanelState()
const targetLaneId = useTrackEditorTarget()
const gtracks = useSharedGtrackLanes()
const staging = useTrackEditorStaging()
const audio = useAudioStore()

const lane = computed(() => {
  const id = targetLaneId.value
  return id === null ? null : (gtracks.lanes.value.find((l) => l.id === id) ?? null)
})

const voiceNames = computed<string>(() => {
  const l = lane.value
  if (l === null) return ''
  const names = l.voiceIds.map((vid) => {
    const v = gtracks.voices.value.find((x) => x.id === vid)
    return v !== undefined && v.description.trim() !== '' ? v.description : `#${vid}`
  })
  return names.length === 0 ? t('audio.gtrackNoVoices') : names.join(', ')
})

const panelTitle = computed<string>(() =>
  lane.value === null
    ? t('audio.trackEditorTitle')
    : `${t('audio.trackEditorTitle')}: ${voiceNames.value}`,
)

// The lane's own span: the last point of its voices. Falls back to the schedule's one-loop duration
// when the lane has no points yet, so the row never reads 0 for a real track.
const durationSec = computed<number>(() => {
  const l = lane.value
  if (l === null) return 0
  let last = 0
  for (const vid of l.voiceIds) {
    const v = gtracks.voices.value.find((x) => x.id === vid)
    const point = v?.points[v.points.length - 1]
    if (point !== undefined && point.timeSec > last) last = point.timeSec
  }
  return last > 0 ? last : gtracks.durationSec.value
})

const durationLabel = computed<string>(() => {
  const total = Math.max(0, Math.round(durationSec.value))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
})

// The staging follows the panel's target lane. Rebuilt on retarget (and when the panel first opens
// on a lane); TE-D10 turns the dirty-staging case into a draft handover in phase D.
watch(targetLaneId, (id) => staging.retarget(id), { immediate: true })

// TE4.5 (TE-D10a): while this panel is mounted its track is CAPTURED — the graph renders and edits the
// staging copy. Capture ends with the panel, which is what switches TE-D10a to its «редактор закрыт»
// branch (правки из графика снова идут в главный журнал).
onMounted(() => {
  staging.setEditorOpen(true)
  window.addEventListener('keydown', onEditorKeyDown)
})
onBeforeUnmount(() => {
  staging.setEditorOpen(false)
  window.removeEventListener('keydown', onEditorKeyDown)
  // TE4.4 (TE-D3): «панель, которую всегда видно, пока открыт редактор» — so it closes with the editor
  // however the editor was closed. TracksPanel only covered its own toggle; the panel's X button and
  // TE4.6's Escape land here instead, and the companion used to stay behind, pointing at nothing.
  historyPanel.open = false
})

/**
 * TE4.6 (TE-D13): the editor's own hotkeys. They live in the same command table shape as the tracks
 * panel's and go through the same matcher — only the surface differs, and that is what keeps the two
 * apart. The listener is on `window` (a keypress anywhere in the panel reaches it, including on a
 * focused button) and refuses everything that did not come from this surface.
 *
 * No capture phase and no stopPropagation: the tracks panel's dispatcher now skips its own scoped
 * commands when the key came from here, so there is nothing to outrun.
 */
const EDITOR_SURFACE = ['track-editor'] as const
const EDITOR_HOTKEYS: readonly HotkeyCommand<null>[] = [
  {
    id: 'trackEditorUndo',
    keys: [letterKey('z', { ctrl: true })],
    // 'always', like the main undo: Ctrl+Z in a point field undoes the EDIT, not the typing — the same
    // bargain the point inspector has always made.
    guard: 'always',
    surfaces: EDITOR_SURFACE,
    run: () => { staging.undo() },
  },
  {
    id: 'trackEditorRedo',
    keys: [letterKey('z', { ctrl: true, shift: true }), letterKey('y', { ctrl: true })],
    guard: 'always',
    surfaces: EDITOR_SURFACE,
    run: () => { staging.redo() },
  },
  {
    id: 'trackEditorClose',
    keys: [namedKey('Escape')],
    // 'panel' (TE4.8-fix, owner: «находясь в редакторе параметров панель по Esc не закрывается»):
    // alive in the editor's own fields, dead under a dialog or menu opened on top of it. 'editor' was
    // too strict — a point field is 'typing' — and 'always' too loose: it would beat an overlay's own
    // Escape and close the panel from under it.
    guard: 'panel',
    surfaces: EDITOR_SURFACE,
    run: () => { panel.open = false },
  },
]

function onEditorKeyDown(event: KeyboardEvent): void {
  const command = findHotkeyCommand(event, classifyHotkeyFocus(event.target), EDITOR_HOTKEYS, null)
  if (command === null) return
  event.preventDefault()
  command.run(null, event)
}

function voiceLabel(voice: TrackEditorVoiceRow): string {
  return voice.description.trim() !== '' ? voice.description : `#${voice.id}`
}

function onRename(voiceId: number, value: string | number | null): void {
  staging.setVoiceDescription(voiceId, value === null ? '' : String(value))
}

// Mute is read from the raw schedule (voiceState is merged into it server-side), like TrackListPanel.
function isVoiceMuted(voiceId: number): boolean {
  return audio.gnauralSchedule?.voices.find((v) => v.id === voiceId)?.muted ?? false
}

const applyLabel = computed<string>(() =>
  staging.hasPending.value
    ? t('audio.trackEditorApplyN', { count: staging.pendingCount.value })
    : t('audio.trackEditorApply'),
)

function onApply(): void {
  if (!staging.apply()) return
  $q.notify({ type: 'positive', message: t('audio.trackEditorApplied'), timeout: 1500 })
}

// TE4.5b: the parked-draft banner. Its two buttons are the only way out of the conflict — nothing here
// decides for the user, and nothing times out.
const conflictCount = computed<number>(() => staging.conflictVoiceIds.value.length)

function onReturnToDraft(): void {
  const restored = staging.returnToParkedDraft()
  if (restored === 0) return
  $q.notify({ type: 'info', message: t('audio.trackEditorDraftReturned', { count: restored }), timeout: 2000 })
}

function onDismissDraft(): void {
  staging.dismissParkedDraft()
}

// TE5.1 (TE-D12): the per-voice XML hatch. Reading shows the block the editor would write; applying
// hands the whole candidate document to Gnaural.exe and only then touches staging.
const xmlOpen = ref(false)
const xmlVoiceId = ref<number | null>(null)
const xmlText = ref('')
const xmlError = ref('')
const xmlBusy = ref(false)
/** TE5.4: what the gutter marks — our own checks live, plus Gnaural's line after an attempt. */
const xmlIssues = ref<readonly VoiceXmlIssue[]>([])

const xmlMarkers = computed<readonly VoiceXmlMarker[]>(() =>
  xmlIssues.value.map((issue) => ({ line: issue.line, message: voiceXmlIssueText(issue) })),
)

// TE5.5: the marks are Gnaural's own verdict, asked for on a pause in typing rather than on every
// keystroke. `gnaural --validate-strict` costs ~12 ms measured, so a short debounce keeps the gutter
// feeling live while the rules stay in ONE place (the FPC source) instead of being mirrored here.
// A generation counter drops answers that arrive after the text has moved on.
let lintTimer: ReturnType<typeof setTimeout> | null = null
let lintSeq = 0

watch(xmlText, (text) => {
  if (lintTimer !== null) clearTimeout(lintTimer)
  const voiceId = xmlVoiceId.value
  if (voiceId === null) return
  const seq = ++lintSeq
  lintTimer = setTimeout(() => {
    void staging.lintVoiceXml(voiceId, text).then((issues) => {
      if (seq !== lintSeq) return
      xmlIssues.value = issues
      if (issues.length > 0) xmlError.value = ''
    })
  }, 300)
})

onBeforeUnmount(() => {
  if (lintTimer !== null) clearTimeout(lintTimer)
})

async function openVoiceXml(voiceId: number): Promise<void> {
  xmlVoiceId.value = voiceId
  xmlText.value = ''
  xmlError.value = ''
  xmlIssues.value = []
  xmlOpen.value = true
  xmlBusy.value = true
  try {
    xmlText.value = await staging.readVoiceXml(voiceId)
  } catch (error) {
    xmlError.value = error instanceof Error ? error.message : String(error)
  } finally {
    xmlBusy.value = false
  }
}

/** TE5.4: one issue as a line of text — the same words in the gutter tooltip and under the editor. */
function voiceXmlIssueText(issue: VoiceXmlIssue): string {
  const p = issue.params ?? {}
  switch (issue.code) {
    case 'entrycount-mismatch':
      return t('audio.trackEditorVoiceXmlEntryCount', { declared: p.declared ?? 0, actual: p.actual ?? 0 })
    case 'attr-not-a-number':
      return t('audio.trackEditorVoiceXmlNotANumber', { attr: p.attr ?? '', value: p.value ?? '' })
    case 'above-maximum':
      return t('audio.trackEditorVoiceXmlAboveMax', { attr: p.attr ?? '', value: p.value ?? '', max: p.max ?? 0 })
    case 'below-minimum':
      return t('audio.trackEditorVoiceXmlBelowMin', { attr: p.attr ?? '', value: p.value ?? '', min: p.min ?? 0 })
    case 'attr-missing':
      return t('audio.trackEditorVoiceXmlAttrMissing', { attr: p.attr ?? '' })
    case 'no-entries':
      return t('audio.trackEditorVoiceXmlNoEntries')
    case 'no-entry':
      return t('audio.trackEditorVoiceXmlNoEntry')
    case 'gnaural':
      return String(p.text ?? '')
    default:
      return voiceXmlErrorText(issue.code)
  }
}

/** The refusals this hatch can produce have their own words; anything else is Gnaural's own message. */
function voiceXmlErrorText(code: string): string {
  switch (code) {
    case 'not-a-voice-block': return t('audio.trackEditorVoiceXmlNotVoice')
    case 'wrong-voice': return t('audio.trackEditorVoiceXmlWrongVoice')
    case 'voice-missing':
    case 'voice-missing-after-parse': return t('audio.trackEditorVoiceXmlMissing')
    case 'too-few-points': return t('audio.trackEditorVoiceXmlTooFewPoints')
    case 'time-not-sorted': return t('audio.trackEditorVoiceXmlTimeOrder')
    case 'no-file': return t('audio.trackEditorNoTrack')
    default: return code
  }
}

async function onApplyVoiceXml(): Promise<void> {
  const voiceId = xmlVoiceId.value
  if (voiceId === null) return
  xmlBusy.value = true
  xmlError.value = ''
  try {
    const result = await staging.replaceVoiceXml(voiceId, xmlText.value)
    if (!result.ok) {
      // Issues carry lines, so they go to the gutter; a bare refusal has only words.
      if (result.issues !== undefined && result.issues.length > 0) {
        xmlIssues.value = result.issues
        xmlError.value = result.issues.map(voiceXmlIssueText).join('\n')
      } else {
        xmlError.value = voiceXmlErrorText(result.message)
      }
      return
    }
    xmlOpen.value = false
    $q.notify({ type: 'positive', message: t('audio.trackEditorVoiceXmlApplied'), timeout: 1500 })
  } finally {
    xmlBusy.value = false
  }
}
</script>

<style scoped>
.track-editor-dialog__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
}

.track-editor-dialog__empty,
.track-editor-dialog__placeholder {
  padding: 16px;
}

.track-editor-dialog__meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
}

.track-editor-dialog__meta-row {
  display: flex;
  gap: 8px;
  min-width: 0;
}

.track-editor-dialog__meta-label {
  flex: 0 0 auto;
}

.track-editor-dialog__meta-value {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* TE4.5b: the banner is not sticky — it scrolls with the panel body, but it is also never dismissed by
   anything other than its two buttons, so it cannot be scrolled away permanently. */
.track-editor-dialog__banner {
  flex: 0 0 auto;
}

/* TE5.1: the XML hatch wants width and a monospace body — a voice block is long and column-aligned. */
.track-editor-dialog__xml-card {
  max-width: 900px;
  width: 90vw;
}

.track-editor-dialog__xml-card :deep(.track-editor-dialog__xml-input) {
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  font-size: 12px;
  white-space: pre;
}

.track-editor-dialog__xml-error {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.track-editor-dialog__actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding: 8px 16px;
}

.track-editor-dialog__voices {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.track-editor-dialog__voice-title {
  align-items: center;
  display: flex;
  gap: 6px;
  min-width: 0;
}

.track-editor-dialog__voice-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 16px 12px;
}

.track-editor-dialog__voice-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}

/* The shared point table is a flex column that wants to fill its host; inside a voice bar it gets a
   bounded height instead, so a long voice scrolls in place rather than stretching the whole panel. */
.track-editor-dialog__table {
  display: flex;
  max-height: 320px;
  min-height: 120px;
}
</style>
