<template>
  <!-- GT10.45 (owner 2026-07-13): no wrapping card/frame — the dialog's right pane already provides
       the container. The "Audio presets" block was removed.
       Владелец 2026-10-22: бывший раздел «Кеш» разложен по теме на три раздела диалога — «Проекты»,
       «Журнал Undo», «Аудио-кэш» (ET5.4: и «Внешний вид»); какой из них показать, говорит `section`. Вкладка одна: логика и
       её замки (settings-tab-actions.test.ts, project-settings-failure.test.ts) остаются при ней. -->
  <!-- ET5.5 (ET-D29, владелец п. 27): «Проекты» и «Аудио-кэш» занимают ровно высоту панели диалога, а их
       списки прокручиваются ВНУТРИ себя (`--fill`, `__scroll-list`) — заголовки, поле папки и кнопки на месте. -->
  <div class="gnaural-settings-tab" :class="{ 'gnaural-settings-tab--fill': section === 'projects' || section === 'cache' }">
    <template v-if="section === 'projects'">
      <!-- project-store PR3.1 (PR-D6, owner req 3/8): the user-data folder where per-file project
           folders live. Empty = the built-in default (%LOCALAPPDATA%\KKSoundCore). -->
      <div>
        <div class="text-h6">{{ $t('settings.projectsTitle') }}</div>
        <div class="text-caption text-grey-7">{{ $t('settings.projectsSubtitle') }}</div>
      </div>
      <q-input
        v-model="userDataRoot"
        dense
        outlined
        :label="$t('settings.projectsRootLabel')"
        :placeholder="projectSettings?.effectiveUserDataRoot ?? ''"
        :hint="$t('settings.projectsRootHint', { effective: projectSettings?.effectiveUserDataRoot ?? '' })"
        :error="projectsError !== null"
        :error-message="projectsError ?? undefined"
        :loading="projectsSaving"
      >
        <template #after>
          <q-btn
            flat
            dense
            :label="$t('settings.projectsRootSave')"
            :disable="projectsSaving || userDataRoot === (projectSettings?.userDataRoot ?? '')"
            @click="saveProjectSettings"
          />
        </template>
      </q-input>

      <!-- project-store PR4.1-PR4.3 + PR5.1/PR5.2: the projects list — status, re-link, delete,
           orphan GC, one-file export/import, reveal in Explorer. -->
      <div class="row items-center no-wrap">
        <div class="text-subtitle2">{{ $t('settings.projectsListTitle') }}</div>
        <q-space />
        <q-btn flat dense round icon="refresh" :loading="projectsLoading" :aria-label="$t('settings.projectsRefresh')" @click="loadProjects" />
        <q-btn flat dense icon="upload_file" :label="$t('settings.projectsImport')" @click="pickImportFile" />
        <q-btn
          v-if="orphanCount > 0"
          flat
          dense
          color="negative"
          icon="auto_delete"
          :label="`${$t('settings.projectsGc')} (${orphanCount})`"
          @click="gcOrphans"
        />
        <input ref="importInputRef" type="file" accept=".json,.scpexport.json" class="hidden" @change="onImportFilePicked" />
      </div>

      <!-- QF11 (F-0077): отказ загрузки списка — на месте, словами интерфейса (как у аудио-кэша ниже).
           Пока он показан, «Проектов пока нет» не пишется: список не пуст, а не прочитан. -->
      <q-banner v-if="projectsListError !== null" dense rounded class="bg-red-1 text-red-10">{{ projectsListError }}</q-banner>
      <q-list v-if="projects.length > 0" bordered separator class="rounded-borders gnaural-settings-tab__scroll-list" data-settings-scroll-list="projects">
        <q-item v-for="project in projects" :key="project.id" dense>
          <q-item-section>
            <q-item-label>
              {{ sourceBaseName(project) }}
              <q-badge v-if="project.sourceStatus === 'missing'" color="negative" class="q-ml-sm">
                {{ $t('settings.projectsMissing') }}
              </q-badge>
            </q-item-label>
            <q-item-label caption class="gnaural-settings-tab__path">{{ project.source.path }}</q-item-label>
            <!-- UG4.2 (undo-global-journal, req 6): the on-disk undo-journal size, next to the rest
                 of the project's temp-file info. -->
            <q-item-label v-if="(project.undoJournalBytes ?? 0) > 0" caption>
              {{ $t('settings.projectsUndoSize') }}: {{ formatBytes(project.undoJournalBytes ?? 0) }}
            </q-item-label>
            <!-- PTF3.1 (владелец 2026-08-10): одно число «занимает проект» — папка проекта целиком,
                 включая рабочие копии расписания в её tmp/, ПЛЮС кэши того же исходного файла. -->
            <q-item-label caption>
              {{ $t('settings.projectsTotalSize') }}: <b>{{ formatBytes(projectTotalBytes(project)) }}</b>
              <span v-if="projectCacheBytes(project) > 0">
                ({{ $t('settings.projectsSizeOfWhichCache') }} {{ formatBytes(projectCacheBytes(project)) }})
              </span>
            </q-item-label>
          </q-item-section>
          <q-item-section side>
            <div class="row no-wrap items-center">
              <q-btn flat dense round size="sm" icon="link" :aria-label="$t('settings.projectsRelink')" @click="relinkProject(project)" />
              <q-btn flat dense round size="sm" icon="download" :aria-label="$t('settings.projectsExport')" @click="exportProject(project)" />
              <q-btn flat dense round size="sm" icon="folder_open" :aria-label="$t('settings.projectsReveal')" @click="revealProject(project)" />
              <q-btn flat dense round size="sm" icon="delete" color="negative" :aria-label="$t('settings.projectsDelete')" @click="deleteProject(project)" />
            </div>
          </q-item-section>
        </q-item>
      </q-list>
      <div v-else-if="projectsListError === null" class="text-caption text-grey-7">{{ $t('settings.projectsEmpty') }}</div>
    </template>

    <template v-else-if="section === 'appearance'">
      <!-- ui-profiles UIP3.6 (UIP-D14, владелец 2027-01-02): заголовки подразделов — баром, как в «Аудио-кэше». -->
      <div class="gnaural-band-header gnaural-band-header--static" data-settings-subsection="tabs">{{ $t('settings.appearanceTabsTitle') }}</div>
      <!-- editor-tabs ET5.4 (ET-D28, владелец п. 26): раздел «Внешний вид», подраздел «Вкладки» — сюда перенесён
           выбор режима фоновой вкладки (был в «Проектах»).
           ET4.2 (ET-D4, owner req. 4): what a background editor tab keeps. Three modes, the default
           «Модель и картинка»; a change applies at once to every background tab (the layer registry watches
           the ref). Same radio form as the neighbouring settings, a one-line hint per option. -->
      <div class="gnaural-band-body" data-background-mode>
        <div class="text-subtitle2">{{ $t('settings.backgroundModeTitle') }}</div>
        <div class="text-caption text-grey-7">{{ $t('settings.backgroundModeSubtitle') }}</div>
        <div v-for="option in backgroundModeOptions" :key="option.mode" class="gnaural-settings-tab__background-mode-option">
          <q-radio
            v-model="backgroundMode"
            :val="option.mode"
            dense
            :label="$t(option.labelKey)"
            :data-background-mode-option="option.mode"
          />
          <div class="text-caption text-grey-7 gnaural-settings-tab__background-mode-hint">{{ $t(option.hintKey) }}</div>
        </div>
      </div>
      <!-- lane-panel LNP1.1 (LNP-D6, LNP-D7; владелец пп. 5–6): подраздел «Дорожки» — два флага программы,
           модульные синглтоны composables/lane-view-settings.ts (хранение по view key, чтение лениво).
           Потребители: выпадашка «Скрытые» — LNP2.3 (LNP-D13), клик по имени — LNP3.1. -->
      <div class="gnaural-band-header gnaural-band-header--static gnaural-settings-tab__next-band" data-settings-subsection="lanes">{{ $t('settings.appearanceLanesTitle') }}</div>
      <div class="gnaural-settings-tab__lane-flags gnaural-band-body">
        <div data-lane-flag="hidden-toolbar-dropdown">
          <q-toggle v-model="hiddenLanesToolbarDropdown" dense :label="$t('settings.lanesHiddenToolbarDropdown')" />
          <div class="text-caption text-grey-7 gnaural-settings-tab__background-mode-hint">{{ $t('settings.lanesHiddenToolbarDropdownHint') }}</div>
        </div>
        <div data-lane-flag="name-click-opens-panel">
          <q-toggle v-model="laneNameClickOpensPanel" dense :label="$t('settings.lanesNameClickOpensPanel')" />
          <div class="text-caption text-grey-7 gnaural-settings-tab__background-mode-hint">{{ $t('settings.lanesNameClickOpensPanelHint') }}</div>
        </div>
      </div>
    </template>

    <template v-else-if="section === 'undo'">
      <!-- UG4.1 (undo-global-journal, req 5): undo-journal auto-clean. Defaults keep everything;
           0 in a numeric field = no limit. -->
      <div>
        <div class="text-h6">{{ $t('settings.undoTitle') }}</div>
        <div class="text-caption text-grey-7">{{ $t('settings.undoSubtitle') }}</div>
      </div>
      <div class="gnaural-settings-tab__undo-grid">
        <q-input
          :model-value="undoSettings.maxSteps" dense outlined type="number" min="0"
          :label="$t('settings.undoMaxSteps')"
          @update:model-value="(v) => patchUndoSettings({ maxSteps: toLimit(v) })"
        />
        <q-input
          :model-value="undoSettings.maxAgeDays" dense outlined type="number" min="0"
          :label="$t('settings.undoMaxAgeDays')"
          @update:model-value="(v) => patchUndoSettings({ maxAgeDays: toLimit(v) })"
        />
        <q-input
          :model-value="undoSettings.maxSizeKb" dense outlined type="number" min="0"
          :label="$t('settings.undoMaxSizeKb')"
          @update:model-value="(v) => patchUndoSettings({ maxSizeKb: toLimit(v) })"
        />
      </div>
      <q-checkbox
        :model-value="undoSettings.clearOnClose" dense
        :label="$t('settings.undoClearOnClose')"
        @update:model-value="(v) => patchUndoSettings({ clearOnClose: v === true })"
      />
    </template>

    <template v-else-if="section === 'cache'">
      <!-- analysis-memory AMS1.3 (F-0131, AMS-D2, владелец п. 3): память анализов спектра — переключатель «не
           освобождать» (сохраняется сразу) и порог в ГБ (поле + «Сохранить», отказ вне 1..64 на месте). Логика —
           settings/analysis-memory-form.ts; стоит над списком кэша, потому что список забирает остаток высоты. -->
      <!-- Владелец 2026-11-23 (PAUSE AMS1.5): заголовки раздела — баром, как группы «Параметров спектра»
           (общий класс gnaural-band-header, styles/band-header.css). -->
      <div data-analysis-memory>
        <div class="gnaural-band-header gnaural-band-header--static" data-settings-band="analysis-memory">{{ $t('settings.analysisMemoryTitle') }}</div>
        <div class="text-caption text-grey-7 gnaural-settings-tab__band-caption">{{ $t('settings.analysisMemorySubtitle') }}</div>
      </div>
      <q-banner v-if="memoryFailure !== null" dense rounded class="bg-red-1 text-red-10" data-analysis-memory-failure>
        {{ $t(memoryFailure.key, memoryFailure.params ?? {}) }}
      </q-banner>
      <div class="gnaural-settings-tab__lane-flags">
        <div data-analysis-memory-keep-closed>
          <q-toggle
            :model-value="memoryKeepClosed"
            dense
            :disable="memoryBusy"
            :label="$t('settings.analysisMemoryKeepClosed')"
            @update:model-value="(v) => void memoryForm.setKeepClosedShown(v === true)"
          />
          <div class="text-caption text-grey-7 gnaural-settings-tab__background-mode-hint">{{ $t('settings.analysisMemoryKeepClosedHint') }}</div>
        </div>
        <q-input
          :model-value="memoryBudgetText"
          dense
          outlined
          type="number"
          :min="memoryBounds.min"
          :max="memoryBounds.max"
          class="gnaural-settings-tab__memory-budget"
          data-analysis-memory-budget
          :label="$t('settings.analysisMemoryBudget')"
          hide-bottom-space
          :error="memoryBudgetError !== null"
          :error-message="memoryBudgetError === null ? undefined : $t(memoryBudgetError.key, memoryBudgetError.params ?? {})"
          :loading="memoryBusy"
          @update:model-value="(v) => (memoryBudgetText = String(v ?? ''))"
          @keyup.enter="saveMemoryBudget"
        >
          <template #after>
            <q-btn flat dense :label="$t('settings.analysisMemorySave')" :disable="!memoryCanSave" @click="saveMemoryBudget" />
          </template>
        </q-input>
        <!-- Подсказка порога — строкой под полем, а не hint-слотом q-input: слот держит одну строку, а три строки
             узкого поля наезжали на бар «Аудио-кэш» (снимок 2026-11-23). -->
        <div class="text-caption text-grey-7" data-analysis-memory-budget-hint>{{ $t('settings.analysisMemoryBudgetHint', memoryBounds) }}</div>
      </div>

      <!-- GT6.2 (owner req. 13, GT-D11): audio cache management. Заголовок — баром (владелец 2026-11-23), кнопка
           «Обновить» — в его правом краю. -->
      <div>
        <div class="gnaural-band-header gnaural-band-header--row row items-center no-wrap" data-settings-band="cache">
          <span>{{ $t('settings.cacheTitle') }}</span>
          <q-space />
          <q-btn flat dense round size="sm" icon="refresh" :loading="cacheLoading" :aria-label="$t('settings.cacheRefresh')" @click="loadCache" />
        </div>
        <div class="text-caption text-grey-7 gnaural-settings-tab__band-caption">{{ $t('settings.cacheSubtitle') }}</div>
      </div>

      <q-banner v-if="cacheError !== null" dense rounded class="bg-red-1 text-red-10">{{ cacheError }}</q-banner>
      <template v-else-if="cacheSummary !== null">
        <div class="text-body2">{{ $t('settings.cacheTotal') }}: <b>{{ formatBytes(cacheSummary.totalBytes) }}</b></div>

        <q-list v-if="cacheSummary.sources.length > 0" bordered class="rounded-borders gnaural-settings-tab__scroll-list" data-settings-scroll-list="cache">
          <q-expansion-item v-for="src in cacheSummary.sources" :key="src.sourcePath" dense>
            <template #header>
              <q-item-section>
                <q-item-label>{{ src.sourceName }}</q-item-label>
                <q-item-label caption class="gnaural-settings-tab__path">{{ src.sourcePath }}</q-item-label>
              </q-item-section>
              <q-item-section side>{{ formatBytes(src.totalBytes) }}</q-item-section>
              <q-item-section side>
                <q-btn flat dense round icon="delete" color="negative" :aria-label="$t('settings.cacheDeleteSource')" @click.stop="deleteSource(src.sourcePath)" />
              </q-item-section>
            </template>
            <q-list dense>
              <q-item v-for="e in src.entries" :key="e.cacheFile">
                <q-item-section><q-item-label caption>{{ e.discriminator || e.kind }} · {{ e.kind }}</q-item-label></q-item-section>
                <q-item-section side>{{ formatBytes(e.bytes) }}</q-item-section>
                <q-item-section side>
                  <q-btn flat dense round size="sm" icon="close" :aria-label="$t('settings.cacheDeleteEntry')" @click="deleteEntry(e.cacheFile)" />
                </q-item-section>
              </q-item>
            </q-list>
          </q-expansion-item>
        </q-list>
        <div v-else class="text-caption text-grey-7">{{ $t('settings.cacheEmpty') }}</div>

        <div v-if="cacheSummary.orphans.length > 0" class="text-caption text-grey-7">
          {{ $t('settings.cacheOrphans') }} — {{ formatBytes(cacheSummary.orphanBytes) }} ({{ cacheSummary.orphans.length }})
        </div>

        <div class="gnaural-settings-tab__actions">
          <q-btn flat color="negative" icon="delete_sweep" :label="$t('settings.cacheClearAll')" :disable="cacheSummary.totalBytes === 0" @click="clearAllCache" />
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useQuasar } from 'quasar'
import { useI18n } from 'vue-i18n'
import { audioApi, type AudioCacheDeleteResult, type AudioCacheSummary } from '../audio-api'
import { projectApi } from '../project-api'
import {
  audioCacheFailureMessage,
  audioCacheUndeletedMessage,
  isProjectAlreadyGone,
  isProjectImportConflict,
  orphanGcFailureMessage,
  projectExportBuildFailureMessage,
  projectImportFailureMessage,
  projectRowFailureMessage,
  projectSettingsFailureMessage,
  projectsListFailureMessage,
  settingsFailure,
  settingsFailureDetail,
} from './project-settings-failure'
import { ANALYSIS_MEMORY_BOUNDS, useAnalysisMemoryForm } from './analysis-memory-form'
import { useUndoJournalSettings, type UndoJournalSettings } from '../composables/use-undo-journal-settings'
import { gtrackLanesForTab } from '../composables/use-gtrack-lanes'
import { useBackgroundTabMode, type BackgroundTabMode } from '../composables/background-tab-mode'
import { useHiddenLanesToolbarDropdown, useLaneNameClickOpensPanel } from '../composables/lane-view-settings'
import { isSameProjectPath } from '../composables/project-name-rules'
import { pathIdentityKey } from '../composables/server-platform'
import { useAudioStore } from '../stores/audio'
import type { ProjectInfo, ProjectSettingsResponse } from '../protocol'

/** Раздел диалога настроек, который показывает вкладка (владелец 2026-10-22). */
const props = defineProps<{
  section: 'projects' | 'undo' | 'cache' | 'appearance'
  /**
   * editor-tabs ET3.2 (ET-D15): закрыть вкладку файла удалённого проекта — порт страницы (общая точка
   * выбора: остановка звука у играющего, без дописывания). Нет порта — вкладка остаётся (вкладка без
   * проекта переоткроет его при первой записи, F-0013).
   */
  closeTab?: (aPath: string) => Promise<void>
}>()

const { t } = useI18n()
const $q = useQuasar()
/** Переводчик в той форме, в какой его берут правила подписей (settings/project-settings-failure.ts). */
const ui = (aKey: string, aParams?: Record<string, string>): string => t(aKey, aParams ?? {})

// UG4.1 (req 5): undo-journal auto-clean settings — shared singleton with the lanes persist hook.
const { settings: undoSettingsRef } = useUndoJournalSettings()
const undoSettings = computed(() => undoSettingsRef.value)
// editor-tabs ET4.2 (ET-D4): the background-tab mode — the module singleton the layer registry watches, so a
// change here acts at once on every background tab; persisted by the composable (viewKey, read lazily).
const backgroundMode = useBackgroundTabMode()
const backgroundModeOptions: readonly { readonly mode: BackgroundTabMode; readonly labelKey: string; readonly hintKey: string }[] = [
  { mode: 'unload', labelKey: 'settings.backgroundModeUnload', hintKey: 'settings.backgroundModeUnloadHint' },
  { mode: 'model-and-frame', labelKey: 'settings.backgroundModeModelAndFrame', hintKey: 'settings.backgroundModeModelAndFrameHint' },
  { mode: 'keep-all', labelKey: 'settings.backgroundModeKeepAll', hintKey: 'settings.backgroundModeKeepAllHint' },
]
// lane-panel LNP1.1 (LNP-D6, LNP-D7): «Внешний вид → Дорожки» — the module singletons themselves, so a change
// reaches their consumers at once; persisted by the composable (viewKey, read lazily).
const hiddenLanesToolbarDropdown = useHiddenLanesToolbarDropdown()
const laneNameClickOpensPanel = useLaneNameClickOpensPanel()
function toLimit(v: string | number | null): number {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}
function patchUndoSettings(patch: Partial<UndoJournalSettings>): void {
  undoSettingsRef.value = { ...undoSettingsRef.value, ...patch }
}

// project-store PR3.1: the user-data root behind the projects subsystem.
const projectSettings = ref<ProjectSettingsResponse | null>(null)
const userDataRoot = ref('')
const projectsSaving = ref(false)
const projectsError = ref<string | null>(null)

/**
 * QF9 (F-0074): отказ ручки — словами интерфейса на языке интерфейса (разбор и его замок —
 * settings/project-settings-failure.ts). Текст сервера уходит в консоль: для разбора он нужен, а
 * владельцу он — английская фраза с именем поля протокола. `info`, а не `warn`: ворота консоли
 * uitest падают на любом предупреждении, а отказ здесь бывает нарочным (несуществующая папка).
 */
function projectSettingsError(aError: unknown, aOperation: 'load' | 'save'): string {
  console.info(`[settings] отказ project-settings (${aOperation}):`, settingsFailureDetail(aError))
  return projectSettingsFailureMessage(aError, aOperation, ui)
}

async function loadProjectSettings(): Promise<void> {
  try {
    projectSettings.value = await projectApi.fetchProjectSettings()
    userDataRoot.value = projectSettings.value.userDataRoot
    projectsError.value = null
  } catch (error) {
    projectsError.value = projectSettingsError(error, 'load')
  }
}

function saveProjectSettings(): void {
  // PR3.2: changing the folder offers to copy the existing projects tree over (the old folder is
  // never deleted). Dismissing the dialog aborts the save entirely.
  $q.dialog({
    title: t('settings.projectsMigrateTitle'),
    message: t('settings.projectsMigrateMessage'),
    ok: { label: t('settings.projectsMigrateCopy') },
    cancel: { label: t('settings.projectsMigrateSkip'), flat: true },
  })
    .onOk(() => {
      void doSaveProjectSettings(true)
    })
    .onCancel(() => {
      void doSaveProjectSettings(false)
    })
}

async function doSaveProjectSettings(migrate: boolean): Promise<void> {
  projectsSaving.value = true
  projectsError.value = null
  try {
    projectSettings.value = await projectApi.updateProjectSettings({ userDataRoot: userDataRoot.value.trim(), migrate })
    userDataRoot.value = projectSettings.value.userDataRoot
    const migrated = projectSettings.value.migrated
    $q.notify({
      type: 'positive',
      message: migrated !== undefined
        ? t('settings.projectsMigrated', { copied: migrated.copied, skipped: migrated.skipped })
        : t('settings.projectsRootSaved'),
    })
  } catch (error) {
    projectsError.value = projectSettingsError(error, 'save')
  } finally {
    projectsSaving.value = false
  }
}

// analysis-memory AMS1.3 (F-0131, AMS-D2): память анализов спектра — форма (settings/analysis-memory-form.ts) над
// ручкой AMS1.2. Сырой текст отказа — в консоль (`info`, как у прочих отказов вкладки), на месте — слова интерфейса.
// Вызовы — на объекте API, а не переданным объектом: опись мест вызова CALLER_TELLS (request-failure-voice.test.ts)
// находит их по тексту.
const memoryForm = useAnalysisMemoryForm({
  fetchAnalysisMemory: () => audioApi.fetchAnalysisMemory(),
  putAnalysisMemory: (aSettings) => audioApi.putAnalysisMemory(aSettings),
}, (aError) => {
  console.info('[settings] отказ (память анализов):', settingsFailureDetail(aError))
})
const {
  keepClosedShown: memoryKeepClosed,
  budgetText: memoryBudgetText,
  budgetError: memoryBudgetError,
  canSaveBudget: memoryCanSave,
  failure: memoryFailure,
  busy: memoryBusy,
} = memoryForm
const memoryBounds = { ...ANALYSIS_MEMORY_BOUNDS }
async function saveMemoryBudget(): Promise<void> {
  if (!memoryCanSave.value) return
  if (await memoryForm.saveBudget()) $q.notify({ type: 'positive', message: t('settings.analysisMemorySaved') })
}

// GT6.2: audio cache summary + management.
const cacheSummary = ref<AudioCacheSummary | null>(null)
const cacheLoading = ref(false)
const cacheError = ref<string | null>(null)

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${v.toFixed(1)} ${units[i]}`
}
/**
 * QF11 (F-0077): отказ действия вкладки — ОДНО сообщение словами интерфейса (тост свидетеля у этих
 * запросов выключен, `CALLER_TELLS`). Сырой текст сервера или браузера — в консоль, `info` по той же
 * причине, что у `projectSettingsError` выше.
 */
function notifyFailure(aWhat: string, aError: unknown, aMessage: string): void {
  console.info(`[settings] отказ (${aWhat}):`, settingsFailureDetail(aError))
  $q.notify({ type: 'negative', message: aMessage })
}

/** Сервер не ответил вовсе: перечитывать после такого отказа — получить второе сообщение о нём же. */
const serverSilent = (aError: unknown): boolean => settingsFailure(aError).kind === 'network'

async function loadCache(): Promise<void> {
  cacheLoading.value = true
  cacheError.value = null
  try {
    cacheSummary.value = await audioApi.fetchAudioCacheSummary()
  } catch (error) {
    console.info('[settings] отказ (сводка аудио-кэша):', settingsFailureDetail(error))
    cacheError.value = audioCacheFailureMessage(error, 'load', ui)
  } finally {
    cacheLoading.value = false
  }
}

/**
 * QF11 (F-0078): удаление кэша больше не глотает отказ. Сводка перечитывается после ответа сервера —
 * удачного или нет (отказ мог прийти после части работы, и правду о кэше знает только сервер), — но
 * не после молчания: тогда перечитывание дало бы второе сообщение о той же беде.
 */
async function deleteCache(aQuery: Parameters<typeof audioApi.deleteAudioCache>[0]): Promise<void> {
  let result: AudioCacheDeleteResult
  try {
    result = await audioApi.deleteAudioCache(aQuery)
  } catch (error) {
    notifyFailure('удаление аудио-кэша', error, audioCacheFailureMessage(error, 'delete', ui))
    if (!serverSilent(error)) await loadCache()
    return
  }
  // Замечание 1 критика QF11: самый частый отказ — файл держит другая программа — приходит НЕ ошибкой,
  // а ответом: сервер удалил, что смог, и назвал остальное (`failed`, с кодом fs). Раньше он такой файл
  // выдавал за удалённый, и сообщения не было вовсе.
  const undeleted = audioCacheUndeletedMessage(result, ui)
  if (undeleted !== null) {
    console.info('[settings] удалён не весь аудио-кэш:', JSON.stringify(result.failed))
    $q.notify({ type: 'negative', message: undeleted })
  }
  await loadCache()
}
async function deleteEntry(cacheFile: string): Promise<void> {
  await deleteCache({ cacheFile })
}
function deleteSource(sourcePath: string): void {
  $q.dialog({ title: t('settings.cacheDeleteSource'), message: t('settings.cacheConfirmSource'), cancel: { label: t('audio.cancel'), flat: true }, persistent: true })
    .onOk(async () => {
      await deleteCache({ source: sourcePath })
    })
}
function clearAllCache(): void {
  $q.dialog({ title: t('settings.cacheClearAll'), message: t('settings.cacheConfirmAll'), cancel: { label: t('audio.cancel'), flat: true }, persistent: true })
    .onOk(async () => {
      await deleteCache({ all: true })
    })
}

// project-store PR4.1-PR4.3 + PR5.1/PR5.2: the projects list and its actions.
const projects = ref<readonly ProjectInfo[]>([])
const projectsLoading = ref(false)
/** QF11 (F-0077): отказ загрузки списка — строкой на месте списка, а не всплывающим тостом. */
const projectsListError = ref<string | null>(null)
const importInputRef = ref<HTMLInputElement | null>(null)
const orphanCount = computed(() => projects.value.filter((p) => p.sourceStatus === 'missing').length)

function sourceBaseName(project: ProjectInfo): string {
  return project.source.path.split(/[\\/]/u).pop() ?? project.id
}

// PTF3.1 (владелец 2026-08-10: «их размер учитывался при подсчёте места, занимаемого проектом»).
// Место проекта складывается из двух частей, и обе уже есть на этой вкладке: папка проекта целиком
// (с PTF2.1 рабочие копии расписания живут в её tmp/, а не в папке владельца) плюс кэши, привязанные
// к тому же исходному файлу. Сложение живёт здесь, а не на сервере, потому что сводку по кэшу
// вкладка и так загружает — второй источник правды на сервере разошёлся бы с этим числом.
const samePath = (aLeft: string, aRight: string): boolean =>
  pathIdentityKey(aLeft.replace(/[\\/]+/gu, '/')) === pathIdentityKey(aRight.replace(/[\\/]+/gu, '/'))

function projectCacheBytes(project: ProjectInfo): number {
  const sources = cacheSummary.value?.sources ?? []
  return sources
    .filter((aSource) => samePath(aSource.sourcePath, project.source.path))
    .reduce((aSum, aSource) => aSum + aSource.totalBytes, 0)
}

function projectTotalBytes(project: ProjectInfo): number {
  return (project.projectBytes ?? 0) + projectCacheBytes(project)
}

async function loadProjects(): Promise<void> {
  projectsLoading.value = true
  try {
    projects.value = (await projectApi.fetchProjects()).projects
    projectsListError.value = null
  } catch (error) {
    console.info('[settings] отказ (список проектов):', settingsFailureDetail(error))
    projectsListError.value = projectsListFailureMessage(error, ui)
  } finally {
    projectsLoading.value = false
  }
}

function relinkProject(project: ProjectInfo): void {
  $q.dialog({
    title: t('settings.projectsRelink'),
    message: t('settings.projectsRelinkTitle'),
    prompt: { model: project.source.path, type: 'text' },
    cancel: { label: t('audio.cancel'), flat: true },
    persistent: false,
  }).onOk((value: string) => {
    void projectApi
      .relinkProject({ id: project.id, path: value.trim() })
      .then(loadProjects, async (error: unknown) => {
        await rowActionFailed('привязка к файлу', error, 'relink', project)
      })
  })
}

/**
 * JF7.2 (owner 2026-08-02): deleting a project deletes its undo log — but the editor is still
 * showing that log's branches, tags and deep rows, and its position map still points at commits
 * that no longer exist. The file itself did not change, so nothing else would ever notice. Tell the
 * lane model to forget the server side of the journal when the deleted project is the open file's.
 */
/** editor-tabs ET2.3 (ET-D15): открыт ли файл проекта В ЛЮБОЙ вкладке? Сравнение по написанию пути
 *  (регистр, направление слэшей) — правилом `isSameProjectPath`. */
function isOpenProject(project: ProjectInfo): boolean {
  return useAudioStore().editorTabs.some((tab) => tab.path !== '' && isSameProjectPath(tab.path, project.source.path))
}

/**
 * F-0013 (владелец, 2026-08-10): удаление проекта у ОТКРЫТОГО файла уносит и текущую историю —
 * значит спросить об этом надо прямо, а после согласия убрать журнал из памяти и из панели, а не
 * только с диска. Раньше здесь молча оставались строки, за которыми уже ничего не стояло.
 */
function forgetJournalIfOpen(project: ProjectInfo): void {
  // ET2.3: слой ЭТОЙ вкладки, а не активной; у выгруженной вкладки в памяти забывать нечего (null).
  if (isOpenProject(project)) gtrackLanesForTab(project.source.path)?.forgetJournalAfterProjectDelete()
}

function deleteProject(project: ProjectInfo): void {
  const open = isOpenProject(project)
  $q.dialog({
    title: t('settings.projectsDelete'),
    message: t(open ? 'settings.projectsDeleteOpenConfirm' : 'settings.projectsDeleteConfirm', {
      name: sourceBaseName(project),
    }),
    cancel: { label: t('audio.cancel'), flat: true },
    persistent: true,
  }).onOk(() => {
    void removeProject(project)
  })
}

/**
 * QF11 (F-0078): журнал открытого файла забывается ТОЛЬКО после подтверждённого удаления. Отказ —
 * сообщением словами интерфейса; список после ответа сервера перечитывается (папка могла уйти
 * наполовину), после молчания — нет (см. `deleteCache`).
 */
async function removeProject(project: ProjectInfo): Promise<void> {
  try {
    await projectApi.deleteProject(project.id)
  } catch (error) {
    // 404 «Project not found» на удалении — цель достигнута, а не отказ (замечание 2 критика QF11):
    // журнал удалённого проекта забывается так же, как после 204.
    if (!isProjectAlreadyGone(error)) {
      notifyFailure('удаление проекта', error, projectRowFailureMessage(error, 'delete', sourceBaseName(project), ui))
      if (!serverSilent(error)) await loadProjects()
      return
    }
  }
  forgetJournalIfOpen(project)
  // ET3.2 (ET-D15): «удаление проекта закрывает его вкладку (играющий файл — с остановкой)».
  if (isOpenProject(project) && props.closeTab !== undefined) await props.closeTab(project.source.path)
  await loadProjects()
}

function gcOrphans(): void {
  const orphans = projects.value.filter((p) => p.sourceStatus === 'missing')
  if (orphans.length === 0) return
  $q.dialog({
    title: t('settings.projectsGc'),
    message: t('settings.projectsGcConfirm', { count: orphans.length }),
    cancel: { label: t('audio.cancel'), flat: true },
    persistent: true,
  }).onOk(() => {
    void removeOrphans(orphans)
  })
}

/**
 * QF11 (F-0078): сборка сирот. Раньше отказ каждого удаления глотался, а журнал открытого файла
 * забывался при ЛЮБОМ исходе — проект на диске цел, а история из памяти и панели уже стёрта. Теперь:
 * журнал — только за подтверждённым удалением; об отказах — одно сообщение на всю пачку; сервер не
 * ответил — дальше не идём (следующие удаления упрутся в то же самое, каждое ценой своих повторов).
 */
async function removeOrphans(aOrphans: readonly ProjectInfo[]): Promise<void> {
  const removedIds = new Set<string>()
  let failure: { readonly error: unknown } | null = null
  let silent = false
  for (const orphan of aOrphans) {
    try {
      await projectApi.deleteProject(orphan.id)
    } catch (error) {
      // 404 «Project not found» — сироты уже нет: это удаление, а не отказ (как в `removeProject`).
      if (!isProjectAlreadyGone(error)) {
        failure ??= { error }
        if (serverSilent(error)) {
          silent = true
          break
        }
        continue
      }
    }
    removedIds.add(orphan.id)
    forgetJournalIfOpen(orphan)
  }
  if (failure !== null) {
    notifyFailure('сборка сирот', failure.error, orphanGcFailureMessage(removedIds.size, aOrphans.length, failure.error, ui))
  }
  if (silent) {
    // Сервер замолчал посреди пачки (замечание 3 критика QF11): перечитывание ушло бы в ту же тишину
    // и дало второе сообщение о той же беде. Подтверждённо удалённые убираются из списка здесь же.
    projects.value = projects.value.filter((aProject) => !removedIds.has(aProject.id))
    return
  }
  await loadProjects()
}

/**
 * Отказ действия над строкой списка — одно сообщение. «Проекта уже нет» — значит, строка в списке
 * лжёт: список перечитывается (подпись причины так и говорит — «список обновлён»).
 */
async function rowActionFailed(aWhat: string, aError: unknown, aAction: 'relink' | 'export' | 'reveal', aProject: ProjectInfo): Promise<void> {
  notifyFailure(aWhat, aError, projectRowFailureMessage(aError, aAction, sourceBaseName(aProject), ui))
  if (isProjectAlreadyGone(aError)) await loadProjects()
}

async function exportProject(project: ProjectInfo): Promise<void> {
  // Отказ запроса — отдельно от сборки файла: «сервер не ответил» о сбое в браузере было бы неправдой.
  let bundle: unknown
  try {
    bundle = await projectApi.exportProject(project.id)
  } catch (error) {
    await rowActionFailed('экспорт', error, 'export', project)
    return
  }
  try {
    const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `${project.id}.scpexport.json`
    link.click()
    URL.revokeObjectURL(link.href)
  } catch (error) {
    // Ответ получен, а файл в браузере не собрался (замечание 8 критика QF11) — своим сообщением.
    console.info('[settings] файл экспорта не собран:', error instanceof Error ? error.message : String(error))
    $q.notify({ type: 'negative', message: projectExportBuildFailureMessage(sourceBaseName(project), ui) })
  }
}

function revealProject(project: ProjectInfo): void {
  void projectApi.revealProject(project.id).catch(async (error: unknown) => {
    await rowActionFailed('открытие папки', error, 'reveal', project)
  })
}

function pickImportFile(): void {
  importInputRef.value?.click()
}

async function onImportFilePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file === undefined) return

  let bundle: unknown
  try {
    bundle = JSON.parse(await file.text()) as unknown
  } catch {
    $q.notify({ type: 'negative', message: t('settings.projectsImportInvalid') })
    return
  }

  try {
    await projectApi.importProject(bundle, false)
    $q.notify({ type: 'positive', message: t('settings.projectsImported') })
    await loadProjects()
  } catch (error) {
    // 409: a project for this source already exists — the explicit-choice escape hatch (PR-D10).
    if (isProjectImportConflict(error)) {
      $q.dialog({
        title: t('settings.projectsImport'),
        message: t('settings.projectsImportConflict'),
        cancel: { label: t('audio.cancel'), flat: true },
        persistent: true,
      }).onOk(() => {
        void projectApi
          .importProject(bundle, true)
          .then(async () => {
            $q.notify({ type: 'positive', message: t('settings.projectsImported') })
            await loadProjects()
          }, (retryError: unknown) => {
            notifyFailure('импорт с заменой', retryError, projectImportFailureMessage(retryError, ui))
          })
      })
      return
    }

    notifyFailure('импорт', error, projectImportFailureMessage(error, ui))
  }
}

// Загружается только то, что показывает раздел. Сводка кэша нужна и «Проектам»: место проекта в его
// строке считается вместе с кэшем того же файла (PTF3.1, `projectTotalBytes`).
onMounted(() => {
  if (props.section !== 'undo') void loadCache()
  if (props.section === 'cache') void memoryForm.load() // AMS1.3: отказ — строкой на месте, mounted не рвётся
  if (props.section === 'projects') {
    void loadProjectSettings()
    void loadProjects()
  }
})
</script>

<style scoped>
.gnaural-settings-tab {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.gnaural-settings-tab__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.gnaural-settings-tab__path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* UG4.1: the three journal-limit fields side by side, wrapping on narrow panes. */
.gnaural-settings-tab__undo-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
}

/* ET5.5 (ET-D29): раздел со списком — ровно высота панели; список берёт оставшееся место и прокручивается сам.
   min-height у списка задан явно: без него (min-height: auto = высота содержимого) список не сжимается. */
.gnaural-settings-tab--fill {
  flex: 1 1 0;
  min-height: 0;
}

.gnaural-settings-tab--fill .gnaural-settings-tab__scroll-list {
  flex: 1 1 auto;
  min-height: 96px;
  overflow-y: auto;
}

/* ET4.2: режим фоновой вкладки — столбик «переключатель + строка пояснения под ним». */
.gnaural-settings-tab__lane-flags {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gnaural-settings-tab__background-mode-option {
  margin-top: 6px;
}

.gnaural-settings-tab__background-mode-hint {
  margin-left: 28px;
}

/* Второй бар раздела — дальше от содержимого первого, чем строки внутри него. */
.gnaural-settings-tab__next-band {
  margin-top: 12px;
}

/* Пояснение под баром — с отступом от его левого края, как текст внутри. */
.gnaural-settings-tab__band-caption {
  margin-top: 4px;
  padding-left: 15px;
}

/* AMS1.3: поле порога — по ширине числа и кнопки, а не на всю панель. */
.gnaural-settings-tab__memory-budget {
  max-width: 360px;
}
</style>

<style src="../styles/band-header.css"></style>
