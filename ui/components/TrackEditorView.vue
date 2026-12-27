<template>
  <!-- track-editor-detach TD1.2 (TD-D1): the PURE «Редактор трека» view — the markup that used to sit
       inside TrackEditorDialog, now driven by a snapshot prop and reporting every gesture as ONE
       serializable action. It owns no singleton, so it renders identically in the main window
       (TrackEditorPanel binds the live composables) and in a detached child window (TrackEditorRemote
       renders whatever the parent pushes over the bridge, PW-D11).
       Local state here is strictly EPHEMERAL UI: which bars are expanded and the XML hatch dialog.
       TD-D4: the SURFACE marker sits on this root as well as on the in-window PanelWindow, so the
       editor's Ctrl+Z/Ctrl+Y/Escape work in whichever window the view happens to be mounted in. -->
  <div class="track-editor-view" data-hotkey-surface="track-editor">
    <div v-if="!snapshot.hasLane" class="track-editor-view__empty text-body2 text-grey-7">
      {{ t('audio.trackEditorNoTrack') }}
    </div>
    <template v-else>
      <!-- TE2.1 is the shell only: identity + duration. The voice bars (TE2.2) and the point tables
           (phase C) mount below. JF3.4 (JF-D11): no parked-draft banner and no «Применить» — the
           editor writes to the live model, so there is nothing to apply and nothing to arbitrate. -->
      <div class="track-editor-view__meta">
        <div class="track-editor-view__meta-row">
          <span class="track-editor-view__meta-label text-caption text-grey-7">
            {{ t('audio.trackEditorVoices') }}
          </span>
          <span class="track-editor-view__meta-value text-body2">{{ snapshot.voiceNames }}</span>
        </div>
        <div class="track-editor-view__meta-row">
          <span class="track-editor-view__meta-label text-caption text-grey-7">
            {{ t('audio.trackEditorDuration') }}
          </span>
          <span class="track-editor-view__meta-value text-body2">{{ snapshot.durationLabel }}</span>
        </div>
      </div>
      <q-separator />
      <div class="track-editor-view__actions">
        <!-- TE4.6 (TE-D13) / JF3.1 (JF-D7): undo/redo of the GLOBAL journal. Shown as buttons because
             a hotkey nobody can see is half a feature; the tooltip names the key. -->
        <q-btn
          dense flat round
          icon="undo"
          :disable="!snapshot.canUndo"
          @click="emit('action', { kind: 'undo' })"
        >
          <app-tooltip>{{ t('audio.trackEditorUndo') }}</app-tooltip>
        </q-btn>
        <q-btn
          dense flat round
          icon="redo"
          :disable="!snapshot.canRedo"
          @click="emit('action', { kind: 'redo' })"
        >
          <app-tooltip>{{ t('audio.trackEditorRedo') }}</app-tooltip>
        </q-btn>
        <!-- TE5.4 (owner): «в редакторе нужна кнопка для открытия/закрытия панели undo». TD-D5: the
             companion always opens in the MAIN window — from a detached editor this action is bridged
             back, and the highlight follows the parent's snapshot. -->
        <q-btn
          dense flat round
          icon="history"
          :color="snapshot.historyOpen ? 'primary' : undefined"
          @click="emit('action', { kind: 'toggle-history' })"
        >
          <app-tooltip>{{ t('audio.trackHistoryTitle') }}</app-tooltip>
        </q-btn>
      </div>
      <q-separator />
      <!-- TE2.2 (owner req. 7): «редактор трека должен отображать список голосов — каждый голос
           сворачиваемый бар; в баре можно отредактировать название голоса, mute, mono».
           JF3.1: название и mono правятся в ЖИВОЙ модели (журнал + файл сразу); mute применяется так
           же сразу, но живёт не в модели, а в voiceState проекта, и общим undo не откатывается
           (TE-D4 / TD-D6). -->
      <div class="track-editor-view__voices">
        <q-expansion-item
          v-for="voice in snapshot.voices"
          :key="voice.id"
          dense
          :default-opened="snapshot.voices.length === 1"
          header-class="track-editor-view__voice-header"
        >
          <template #header>
            <q-item-section>
              <div class="track-editor-view__voice-title">
                <span class="text-body2">{{ voiceDisplayName(voice.id, voice.description) }}</span>
                <q-badge v-if="voice.preparse" color="grey-6" :label="t('audio.trackEditorGenerated')" />
              </div>
              <div class="text-caption text-grey-7">
                {{ t('audio.trackEditorPoints', { count: voice.pointCount }) }}
              </div>
            </q-item-section>
          </template>

          <div class="track-editor-view__voice-body">
            <!-- VNC3.1 (F-0027, QA-I12): поле имени — ЛОКАЛЬНЫЙ буфер, фиксация по Enter/blur и
                 только так; покадровый коммит (шаг журнала на каждую букву) удалён. Слушатели
                 адресуются voice.id — примитив, стабильный между поколениями снапшота, поэтому
                 ловушка устаревшего проваливающегося слушателя Quasar (F-0002/PEC3.1) не кусает:
                 commitVoiceName ищет ТЕКУЩЕЕ состояние по id, а не по захваченному объекту. -->
            <!-- PVF4.2 (F-0036, QA-I43, требование владельца 3 «И то и другое: поле-ссылка +
                 кнопка выбора»): у PCM-голоса это поле — НЕ подпись, а ссылка на wav. Набор пути
                 руками остаётся, но на фиксации значение проверяет ПАРСЕР, и не разрешившийся путь
                 отвергается ВИДИМО (сообщение под полем + уведомление), а поле возвращается к
                 прежней ссылке. Кнопка рядом открывает КАНОНИЧЕСКИЙ выбор файла. -->
            <q-input
              dense
              outlined
              :model-value="nameBufs.display(voice.id)"
              :label="voice.audioFileRef ? t('audio.trackEditorVoiceAudioRef') : t('audio.trackEditorVoiceName')"
              :disable="voice.preparse"
              :error="audioRefError.has(voice.id)"
              :error-message="audioRefError.get(voice.id)?.message"
              @update:model-value="(v) => onNameInput(voice.id, v)"
              @keyup.enter="() => { void commitVoiceName(voice.id) }"
              @blur="() => { void commitVoiceName(voice.id) }"
            >
              <template v-if="voice.audioFileRef" #append>
                <q-btn
                  dense flat round
                  icon="folder_open"
                  :disable="voice.preparse"
                  @click="onPickAudioFile(voice.id)"
                >
                  <app-tooltip>{{ t('audio.trackEditorPickAudioFile') }}</app-tooltip>
                </q-btn>
              </template>
            </q-input>
            <div class="track-editor-view__voice-toggles">
              <q-toggle
                dense
                :model-value="voice.mono"
                :label="t('audio.trackEditorMono')"
                :disable="voice.preparse || (voice.monoRefusal !== null && !voice.mono)"
                :data-mono-refused="voice.monoRefusal === null ? undefined : ''"
                @update:model-value="(v: boolean) => emit('action', { kind: 'set-mono', voiceId: voice.id, mono: v })"
              >
                <!-- sam-voice SAM-D9, noise-voice NV-D18: у SAM и «Шума» моно не включается; включённое в файле выключить можно. -->
                <app-tooltip v-if="voice.monoRefusal !== null">{{ t(voice.monoRefusal) }}</app-tooltip>
              </q-toggle>
              <q-toggle
                dense
                :model-value="voice.muted"
                :label="t('audio.trackEditorMute')"
                @update:model-value="(v: boolean) => emit('action', { kind: 'set-mute', voiceId: voice.id, muted: v })"
              />
            </div>
            <!-- TE-D4: mute обходит модель и общий undo — говорим об этом прямо в UI. -->
            <div class="text-caption text-grey-7">{{ t('audio.trackEditorMuteHint') }}</div>

            <!-- noise-voice NV4.1: свойства своего типа — у «Шума» цвет, вид движения и уши. Правка — один шаг журнала. -->
            <voice-own-fields
              :values="voice.own"
              :disable="voice.preparse"
              @change="(key, value) => emit('action', { kind: 'set-own', voiceId: voice.id, key, value })"
            />

            <!-- TE5.1 (TE-D12, owner req.): аварийный люк — исходный XML ЭТОГО голоса. Показывается
                 так, как его записал бы редактор (документ, пропатченный живой моделью), а вставка
                 проверяется врезкой обратно в документ и запуском Gnaural.exe. TD-D3: детачед-окно
                 ходит за этим через bridge-RPC, вид кода здесь один и тот же. -->
            <div>
              <q-btn
                dense flat no-caps
                size="sm"
                icon="code"
                :label="t('audio.trackEditorVoiceXml')"
                @click="openVoiceXml(voice.id)"
              />
            </div>

            <!-- TE3.3 (TE-D6, квиз-2): таблица точек ЭТОГО голоса — тот же компонент, что в групповой
                 правке; отличается только адресат коммита и спрятанный футер. -->
            <div class="track-editor-view__table">
              <point-table-view
                :groups="voice.groups"
                hide-footer
                :default-checked="false"
                @action="(a: PointTableAction) => emit('action', { kind: 'table', action: a })"
              />
            </div>
          </div>
        </q-expansion-item>
      </div>
    </template>

    <!-- TE5.1: the XML hatch of ONE voice. A dialog rather than an inline area — the block is long,
         and the point tables must not be pushed off screen while it is open. -->
    <q-dialog v-model="xmlOpen">
      <q-card class="track-editor-view__xml-card">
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
          <div v-if="xmlError !== ''" class="text-negative text-caption q-mt-sm track-editor-view__xml-error">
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
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import AppTooltip from '@tooltip/AppTooltip.vue'
import PointTableView from './PointTableView.vue'
import VoiceXmlEditor, { type VoiceXmlMarker } from './VoiceXmlEditor.vue'
import { useCommitBuffers } from '../composables/commit-buffer'
import {
  classifyHotkeyFocus,
  findHotkeyCommand,
  letterKey,
  namedKey,
  type HotkeyCommand,
} from '../composables/editor-hotkeys'
import {
  voiceDisplayName,
  type TrackEditorAction,
  type TrackEditorSnapshot,
  type TrackEditorXmlApi,
} from '../composables/track-editor-model'
import type { PointTableAction } from '../composables/point-inspector-model'
import VoiceOwnFields from './VoiceOwnFields.vue'
import type { VoiceXmlIssue } from '../composables/voice-xml-edit'
import { GNAURAL_MAX_POINT_TIME_SEC } from '../composables/voice-duration-limit'

const props = defineProps<{
  readonly snapshot: TrackEditorSnapshot
  /** TD-D3: the three asynchronous XML calls. In-window they are useTrackEditor's own methods;
   *  detached they are bridge-RPC round trips. The view cannot tell the two apart. */
  readonly xmlApi: TrackEditorXmlApi
}>()

const emit = defineEmits<{ action: [action: TrackEditorAction] }>()

const { t } = useI18n()
const $q = useQuasar()

// VNC3.1 (F-0027, QA-I12/QA-I04): имя голоса набирается в ЛОКАЛЬНЫЙ буфер и фиксируется по
// Enter/blur, и только так — покадрового коммита (шаг журнала на каждую букву) здесь больше нет.
//
// SPC2.1 (SPC-D1): сам буфер — общий модуль `commit-buffer.ts`. Ту же дисциплину держат поля
// «Свойств расписания», и держать её обязан ОДИН код (правило adapter-must-replicate-guarantees):
// инварианты (набор без шагов; повторная фиксация — no-op; Enter затем blur — один коммит; буфер
// переживает перестройку с НЕИЗМЕНИВШИМСЯ именем — ровно она стирала набор в F-0027 — и честно
// пересеивается, когда имя двинулось под ним) живут там и описаны там же.
//
// Здесь остаётся только то, что про ЭТУ поверхность: буфер живёт ВО VIEW и не попадает в снапшот
// (VNC-D6/TD-D7: через postMessage едет только простой JSON), а ключ — `voice.id`, примитив,
// стабильный между поколениями снапшота: ловушка устаревшего проваливающегося слушателя Quasar
// (F-0002/PEC3.1) не кусает, потому что фиксация ищет ТЕКУЩЕЕ состояние по id.
const nameBufs = useCommitBuffers<number>(
  (voiceId) => props.snapshot.voices.find((v) => v.id === voiceId)?.description,
)

/**
 * PVF4.2: отказ по ссылке на аудиофайл — по голосу; живёт во View, в снапшот не едет (TD-D7).
 *
 * Вместе с текстом хранится ССЫЛКА, на которую отказ был показан. Отказ относится к ЗНАЧЕНИЮ, а
 * не к голосу: как только значение под ним сменилось — любым путём, — сообщение обязано погаснуть.
 * Замечено владельцем на приёмке 2026-08-21: указать неправильный файл руками, потом выбрать
 * правильный ДИАЛОГОМ — сообщение оставалось висеть, потому что гасил его только набор в поле.
 */
const audioRefError = reactive(new Map<number, { message: string; ref: string }>())

/** Показать отказ по этому голосу, привязав его к ссылке, которая в нём сейчас. */
function showAudioRefError(voiceId: number, message: string): void {
  const current = props.snapshot.voices.find((v) => v.id === voiceId)?.description ?? ''
  audioRefError.set(voiceId, { message, ref: current })
}

/**
 * PVF4.2 (F-0036, QA-I43): фиксация имени. У обычного голоса это подпись и правка уходит как была;
 * у ГОЛОСА-ССЫЛКИ (vtPCM) набранное — адрес wav, и до модели оно доходит, только если ПАРСЕР этот
 * путь разрешил (PVF-D3: спрашиваем ту сторону, которая превращает файл в звук, и не заводим второй
 * реализации правила). Отказ виден человеку (QA-I37): сообщение под полем и уведомление, а поле
 * возвращается к прежней ссылке — «молча не доехало» здесь запрещено ровно так же, как «молча
 * затёрло».
 */
async function commitVoiceName(voiceId: number): Promise<void> {
  const description = nameBufs.commit(voiceId)
  if (description === null) return
  const voice = props.snapshot.voices.find((v) => v.id === voiceId)
  if (voice?.audioFileRef === true) {
    // Ворота применяют правку САМИ (ссылка и разрешённый путь фиксируются парой) — действия
    // 'rename' здесь не будет: половина пары ниже по течению неотличима от набранной подписи.
    const check = await props.xmlApi.applyAudioFileRef(voiceId, description)
    if (check.kind !== 'resolved') {
      const message = check.kind === 'unresolved'
        ? t('audio.trackEditorAudioRefMissing', { value: description })
        : t('audio.trackEditorAudioRefFailed', { message: check.message })
      // Под полем — КОРОТКАЯ строка (она стоит в потоке и раздвигает бар), а объяснение и совет
      // едут подписью уведомления, где для них есть место.
      showAudioRefError(voiceId, message)
      $q.notify({ type: 'negative', message, caption: t('audio.trackEditorAudioRefHint'), timeout: 6000 })
      // Буфер отработал (commit пометил его pristine) — пересев возвращает поле к модельной ссылке.
      nameBufs.reseed()
      return
    }
    audioRefError.delete(voiceId)
    return
  }
  emit('action', { kind: 'rename', voiceId, description })
}

/** Набирают дальше — прежний отказ снимается: он относился к прежнему значению. */
function onNameInput(voiceId: number, value: string | number | null): void {
  nameBufs.input(voiceId, value)
  audioRefError.delete(voiceId)
}

/** Пошли выбирать файл — прежний отказ снимается по той же причине: он про прежнюю попытку. */
function onPickAudioFile(voiceId: number): void {
  audioRefError.delete(voiceId)
  emit('action', { kind: 'pick-audio-file', voiceId })
}

// Пересев на каждой перестройке снапшота — правило в commit-buffer.ts.
watch(() => props.snapshot.voices, () => {
  nameBufs.reseed()
  // Тем же пересевом гаснет и отказ, под которым СМЕНИЛОСЬ значение: выбор файла диалогом,
  // отмена, внешняя правка файла — все они меняют ссылку мимо этого поля, и висящее сообщение
  // про уже несуществующее значение врёт человеку.
  for (const [voiceId, shown] of [...audioRefError]) {
    const voice = props.snapshot.voices.find((v) => v.id === voiceId)
    if (voice === undefined || voice.description !== shown.ref) audioRefError.delete(voiceId)
  }
})

/**
 * TE4.6 (TE-D13), moved here by TD-D4: the editor's own hotkeys. They live in the same command table
 * shape as the tracks panel's and go through the same matcher — only the surface differs, and that is
 * what keeps the two apart. The listener is on `window` of THIS realm (a keypress anywhere in the panel
 * reaches it, including on a focused button) and refuses everything that did not come from this
 * surface. Because it lives in the view, the detached child window gets the same keys from the same
 * code, and the main window stops answering them while the editor is detached (the view is unmounted
 * there — no listener at all).
 *
 * No capture phase and no stopPropagation: the tracks panel's dispatcher skips its own scoped commands
 * when the key came from here, so there is nothing to outrun.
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
    run: () => { emit('action', { kind: 'undo' }) },
  },
  {
    id: 'trackEditorRedo',
    keys: [letterKey('z', { ctrl: true, shift: true }), letterKey('y', { ctrl: true })],
    guard: 'always',
    surfaces: EDITOR_SURFACE,
    run: () => { emit('action', { kind: 'redo' }) },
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
    // TD-D4: in-window the host closes the panel; the remote adapter turns this into the standard
    // 'close' event, i.e. the child window closes itself and the panel returns in-window (PW-D6).
    run: () => { emit('action', { kind: 'close-panel' }) },
  },
]

function onEditorKeyDown(event: KeyboardEvent): void {
  const command = findHotkeyCommand(event, classifyHotkeyFocus(event.target), EDITOR_HOTKEYS, null)
  if (command === null) return
  event.preventDefault()
  command.run(null, event)
}

onMounted(() => {
  window.addEventListener('keydown', onEditorKeyDown)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEditorKeyDown)
  // VNC3.1, риск QA-I23: закрытие панели/окна (Escape, докинг) размонтирует поле БЕЗ браузерного
  // blur — незафиксированный набор имени иначе умер бы молча. Закрытие поверхности = уход из поля.
  for (const { key, value } of nameBufs.commitAll()) {
    // PVF4.2: набранное у ГОЛОСА-ССЫЛКИ здесь применить нельзя — годность пути знает только парсер,
    // а его ответ придёт уже после размонтирования. Применить вслепую значило бы вернуть F-0036
    // через чёрный ход; незафиксированный набор пути пропадает, и поле снова покажет прежнюю ссылку.
    if (props.snapshot.voices.find((v) => v.id === key)?.audioFileRef === true) continue
    emit('action', { kind: 'rename', voiceId: key, description: value })
  }
})

// TE5.1 (TE-D12): the per-voice XML hatch. Reading shows the block the editor would write; applying
// hands the whole candidate document to Gnaural.exe and only then touches the model. Everything below
// is ephemeral view state — nothing here belongs in the snapshot.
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
    void props.xmlApi.lintVoiceXml(voiceId, text).then((issues) => {
      if (seq !== lintSeq) return
      xmlIssues.value = issues
      if (issues.length > 0) xmlError.value = ''
    // TD-D3: detached, this is a bridge round trip that can TIME OUT — a refusal must read as a
    // message under the editor, never as an unhandled rejection with an empty gutter.
    }).catch((error: unknown) => {
      if (seq !== lintSeq) return
      xmlError.value = error instanceof Error ? error.message : String(error)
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
    xmlText.value = await props.xmlApi.readVoiceXml(voiceId)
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
    case 'unknown-value':
      return t('audio.trackEditorVoiceXmlUnknownValue', { attr: p.attr ?? '', value: p.value ?? '' })
    case 'above-maximum':
      return t('audio.trackEditorVoiceXmlAboveMax', { attr: p.attr ?? '', value: p.value ?? '', max: p.max ?? 0 })
    case 'below-minimum':
      return t('audio.trackEditorVoiceXmlBelowMin', { attr: p.attr ?? '', value: p.value ?? '', min: p.min ?? 0 })
    case 'voice-too-long':
      // PTB-D2: the engine's `max` is the raw capacity (97391.5486…); the words show the same number the
      // point form refuses past, so one limit reads the same everywhere.
      return t('audio.trackEditorVoiceXmlVoiceTooLong', { actual: p.actual ?? p.value ?? '', max: GNAURAL_MAX_POINT_TIME_SEC })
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
    case 'time-not-sorted': return t('audio.trackEditorVoiceXmlTimeOrder')
    // PVF4.3: вставленный блок переуказал PCM-голос на файл, которого нет (или увёл путь за
    // каталог расписания) — отказ виден там же, где остальные отказы люка.
    case 'audio-ref-unresolved': return t('audio.trackEditorVoiceXmlAudioRef')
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
    const result = await props.xmlApi.replaceVoiceXml(voiceId, xmlText.value)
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
  } catch (error) {
    // TD-D3: a bridge-RPC failure (no handlers on the parent, or a timeout) — say so instead of
    // leaving the button spinning forever.
    xmlError.value = error instanceof Error ? error.message : String(error)
  } finally {
    xmlBusy.value = false
  }
}
</script>

<style scoped>
.track-editor-view {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
}

.track-editor-view__empty {
  padding: 16px;
}

.track-editor-view__meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
}

.track-editor-view__meta-row {
  display: flex;
  gap: 8px;
  min-width: 0;
}

.track-editor-view__meta-label {
  flex: 0 0 auto;
}

.track-editor-view__meta-value {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* TE5.1: the XML hatch wants width and a monospace body — a voice block is long and column-aligned. */
.track-editor-view__xml-card {
  max-width: 900px;
  width: 90vw;
}

.track-editor-view__xml-error {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.track-editor-view__actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding: 8px 16px;
}

.track-editor-view__voices {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.track-editor-view__voice-title {
  align-items: center;
  display: flex;
  gap: 6px;
  min-width: 0;
}

.track-editor-view__voice-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 16px 12px;
}

/* PVF4.2-fix (владелец 2026-08-21: «текст ошибки рисуется поверх других контролов»): низ q-field
   позиционирован АБСОЛЮТНО и места под себя не занимает — однострочный хинт в отведённые 20px
   влезает, а сообщение об отказе переносится на три строки и ложится на тумблеры «Моно»/«Без
   звука». Возвращаем низ в поток: сообщение раздвигает бар, а не накрывает его. Скоуп — тело
   голоса, чтобы формы точек с их хинтами не поехали. */
.track-editor-view__voice-body :deep(.q-field--with-bottom) {
  padding-bottom: 0;
}

.track-editor-view__voice-body :deep(.q-field__bottom) {
  position: static;
  transform: none;
  min-height: 0;
  padding: 4px 0 0;
}

.track-editor-view__voice-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}

/* The shared point table is a flex column that wants to fill its host; inside a voice bar it gets a
   bounded height instead, so a long voice scrolls in place rather than stretching the whole panel. */
.track-editor-view__table {
  display: flex;
  max-height: 320px;
  min-height: 120px;
}
</style>
