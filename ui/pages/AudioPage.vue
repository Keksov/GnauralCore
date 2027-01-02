<template>
  <q-page class="audio-page" :style-fn="pageStyle">
    <!-- FB4.1 (owner req. 12, FB-D12): the menu bar spans the whole Audio form — above the side
         panels (Presets, and any future panel) AND the content — like a classic app menu bar. -->
    <div class="audio-page__menubar row items-center no-wrap">
      <!-- MR1.1 (menu-redesign): a single «Меню» dropdown, data-driven from menuModel with sideways
           submenus (owner reqs 1,2,3,5). Replaces the former «Файл»/«Правка» dropdowns. -->
      <q-btn-dropdown ref="menuDropdownRef" flat dense no-caps :label="t('audio.menuRoot')" class="audio-page__menu-file">
        <AppMenuList :nodes="menuModel" @select="onMenuSelect" />
        <!-- MR3.1: last-5 used commands under a divider after «Выход» (owner req. 4). -->
        <template v-if="mruNodes.length > 0">
          <q-separator />
          <AppMenuList :nodes="mruNodes" @select="onMenuSelect" />
        </template>
      </q-btn-dropdown>

      <!-- editor-tabs ET3.1 (ET-D2; owner req. 6): the tab strip takes the place of the former «Текущий файл»
           button (MR5.1). Recent files live under its «+» (and in the menu); a click on a tab, a close
           and a drop go through the page's single file-selection point (FS-D4) — see onTabStrip*. -->
      <EditorTabStrip
        class="q-ml-sm"
        :tabs="audio.editorTabs"
        :user-tabs="audio.userTabs"
        :active-path="audio.activeTab?.path ?? null"
        :playing-path="audio.playingFilePath"
        :recent-files="audio.recentFiles"
        :conflict-paths="conflictTabPaths"
        @select="onTabStripSelect"
        @close="onTabStripClose"
        @move="onTabStripMove"
        @open-dialog="openFileDialog"
        @select-recent="fileSelection.selectPath"
      />
    </div>

    <!-- GT10.29 (owner 2026-07-13): settings dialog at PAGE level so Меню→Настройки can open it
         regardless of which panels are shown (it used to live inside the Presets sidebar, which is
         v-if="filesPanelOpen" — so it wouldn't open with that panel closed). Two-pane: subsystem
         list (left) + the selected subsystem's settings (right). (MR1.1 replaced the Edit menu with
         «Меню»; MR4.1 dropped the Ctrl+P binding — that shortcut belongs to Print.) -->
    <q-dialog v-model="settingsDialogOpen">
      <q-card class="audio-page__settings-dialog">
        <q-card-section class="row items-center q-py-sm">
          <div class="text-h6">{{ t('audio.openSettings') }}</div>
          <q-space />
          <q-btn flat round dense icon="close" v-close-popup :aria-label="t('audio.close')" />
        </q-card-section>
        <q-separator />
        <div class="audio-page__settings-dialog-body row no-wrap">
          <q-list class="audio-page__settings-nav">
            <q-item
              v-for="sub in settingsSubsystems"
              :key="sub.id"
              clickable
              :active="settingsSubsystem === sub.id"
              active-class="audio-page__settings-nav--active"
              @click="settingsSubsystem = sub.id"
            >
              <q-item-section avatar><q-icon :name="sub.icon" /></q-item-section>
              <q-item-section>{{ t(sub.labelKey) }}</q-item-section>
            </q-item>
          </q-list>
          <q-separator vertical />
          <div class="audio-page__settings-content">
            <GnauralSettingsTab v-if="settingsSubsystem === 'projects'" section="projects" :close-tab="closeTabOfDeletedProject" />
            <GnauralSettingsTab v-if="settingsSubsystem === 'undo'" section="undo" />
            <GnauralSettingsTab v-if="settingsSubsystem === 'cache'" section="cache" />
            <SpectrogramSettingsTab v-if="settingsSubsystem === 'spectrogram'" />
            <NewProjectSettingsTab v-if="settingsSubsystem === 'new-project'" />
            <GnauralSettingsTab v-if="settingsSubsystem === 'appearance'" section="appearance" />
            <UiProfilesSection v-if="settingsSubsystem === 'profiles'" />
          </div>
        </div>
        <q-separator />
        <q-card-actions align="right">
          <q-btn flat no-caps :label="t('audio.close')" v-close-popup />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- ui-profiles UIP3.3 (UIP-D5): пока вид заменяется, ввод закрыт; страница затем перезагружается. -->
    <q-dialog :model-value="switchingView" persistent no-shake>
      <q-card data-ui-profiles="switching">
        <q-card-section class="row items-center no-wrap">
          <q-spinner size="sm" class="q-mr-md" />
          <div>{{ t('settings.profilesSwitching') }}</div>
        </q-card-section>
      </q-card>
    </q-dialog>

    <!-- MR2.1 (menu-redesign): export dialog (Меню → Файл → Экспорт) — pick the file type + name. -->
    <q-dialog v-model="exportDialog.open">
      <q-card class="audio-page__export-dialog">
        <q-card-section class="row items-center q-py-sm">
          <div class="text-h6">{{ t('audio.exportDialogTitle') }}</div>
          <q-space />
          <q-btn flat round dense icon="close" v-close-popup :aria-label="t('audio.exportCancel')" />
        </q-card-section>
        <q-separator />
        <q-card-section class="q-gutter-md">
          <div>
            <div class="text-caption text-grey-7 q-mb-xs">{{ t('audio.exportFormat') }}</div>
            <q-option-group
              v-model="exportDialog.format"
              inline
              :options="[
                { label: 'WAV', value: 'wav' },
                { label: 'FLAC', value: 'flac' },
              ]"
            />
          </div>
          <q-input
            v-model="exportDialog.fileName"
            dense
            outlined
            :label="t('audio.exportFileName')"
            @keyup.enter="confirmExport"
          />
        </q-card-section>
        <q-separator />
        <q-card-actions align="right">
          <q-btn flat no-caps :label="t('audio.exportCancel')" v-close-popup />
          <q-btn
            color="primary"
            no-caps
            icon="download"
            :label="t('audio.exportAction')"
            :disable="exportDialog.fileName.trim() === '' || exportingFormat !== null"
            :loading="exportingFormat !== null"
            @click="confirmExport"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- PL2.3 (panel-layout-tree, PL-D5): the flat dock-wrap flexbox is replaced by the recursive
         PanelDock renderer of the layout tree. The dialogs are NOT wrapped in host Teleports any
         more — PanelWindow teleports itself into its dock cell, or to <body> when floating. The
         central tracks area is the 'tracks' cell of the tree (PL-D2): panels docked to its zones
         share its width/height structurally. PanelDock stays BEFORE the content/dialogs so cells
         mount first. -->
    <PanelDock class="audio-page__dock-wrap" :hidden-panel-ids="hiddenPanelIds" />

    <!-- PL7.1 (PL-D10, owner: «регулярная панель, как все остальные»): область дорожек — стандартный
         PanelWindow со своим титлбаром и минимапом. Отличия от обычных панелей: не закрывается,
         не плавает и не детачится — только перемещается по дереву (drag титлбара = чистый move
         без отрыва). Телепорт в ячейку делает сам PanelWindow, как у всех. -->
    <PanelWindow
      :state="tracksAreaPanel"
      :title="t('panel.tracksArea')"
      icon="stacked_line_chart"
      :allow-close="false"
      :allow-float="false"
      :allow-detach="false"
    >
      <div class="audio-page__inner">
      <div class="audio-page__content">
        <q-card flat bordered class="audio-page__card audio-page__content-card">
          <q-card-section v-if="audio.lastError !== null">
            <q-banner dense rounded class="bg-red-1 text-red-10">
              {{ audio.lastError }}
            </q-banner>
          </q-card-section>

          <!-- FSC3.3 (решение FSC-D9 п.4): пока остановка не подтверждена, пользователю ВИДНО, что
               на сервере ещё играет старый файл. Это не ошибка, а состояние окна расхождения:
               источник вычисляемый (audio.unconfirmedRemoteFilePath), поэтому сообщение не может
               ни залипнуть, ни быть затёртым чужой ошибкой из общего поля lastError. -->
          <q-card-section v-if="audio.unconfirmedRemoteFilePath !== null">
            <q-banner dense rounded class="bg-orange-1 text-orange-10 audio-page__still-playing">
              {{ t('audio.stillPlayingOnServer', { file: fileBasename(audio.unconfirmedRemoteFilePath) }) }}
            </q-banner>
          </q-card-section>

          <!-- TE1.1 (track-editor, owner req. 2): the «Редактор» tab is gone together with the
               general XML editor. That left «Плеер» as the only view, so the one-item q-tabs strip
               (and its separator) went with it — the per-track editor opens from a track bar
               instead (TE-D2). The flex chain __panels → __panel--player → __player-body is kept
               as plain divs so the layout is unchanged.
               MR5.1 (owner req. 9): the «Выбранный файл» meta-strip lives in the menubar (right of
               «Меню»); SB2.8 had already moved Position/Duration to the Tracks status bar. -->
          <div class="audio-page__panels">
            <div class="audio-page__panel audio-page__panel--player">
              <div class="audio-page__player-body">
                <!-- AC1.1 (audio-panel-cleanup): the inner player-view tabs were removed — the former
                     `main` tab (Расписание for .gnaural / Воспроизведение for wav/flac) is gone, and
                     «Треки» is now the sole player view, promoted directly here. It already renders the
                     gnaural schedule as gtrack lanes for every file kind (GT2.4), and transport stays
                     in the TracksPanel #toolbar slot (same slot pattern as before). -->
                <!-- new-project NP5.2 (NP-D10: «тулбар-кнопки новых команд читают реестр»):
                     реестр уезжает вниз ОБЪЯВЛЕННЫМ пропом, и кнопка «Добавить голос…» в тулбаре
                     панели зовёт ту же команду, что и пункт меню, — не копию обработчика.
                     `@remove-voice` — обратный ход того же правила: выпадашка дорожки называет
                     голос, а подтверждение и удаление ведёт ЭТА страница, одним жестом с меню. -->
                <!-- editor-tabs ET2.5 (ET-D9): панель дорожек — ВКЛАДКИ. Рамка монтируется по вкладке
                     (ключ — путь файла слоя вкладки) и отдаёт панели слой её вкладки. ET4.1 (ET-D4): в
                     «Модель и картинка» рамки фоновых вкладок KeepAlive держит живыми, но ВНЕ документа
                     (editor-tab-panes.ts); фоновая панель с сервером не говорит (onDeactivated). В
                     «Выгружать» в `include` только активная — уходящая размонтируется. -->
                <keep-alive :include="tabPaneNames">
                <component :is="activeTabPane.component" :key="activeTabPane.key" :lanes="activeTabPane.lanes">
                <tracks-panel
                  :position-sec="displayedPositionSec"
                  :commands="editorCommands"
                  :pending-voice-state="pendingVoiceState"
                  @seek="handleSeek"
                  @toggle-play="handleTracksTogglePlay"
                  @patch-voice-state="handleScheduleVoiceStatePatch"
                  @patch-voice-state-batch="handleScheduleVoiceStateBatch"
                  @remove-voice="handleVoiceRemove"
                  @transport-stop="handleTracksStop"
                  @transport-pause="handleTracksPause"
                  @play-region="handleTracksPlayRegion"
                >
                  <!-- AH7.1 follow-up (owner 2026-07-29): the key that drives these two buttons is
                       declared in TracksPanel's command table; it hands the combo down here so the
                       tooltips cannot drift from the binding. Space appears on BOTH because it
                       drives whichever button applies: it starts playback when stopped and pauses
                       it while playing (see handleTracksTogglePlay). -->
                  <template #toolbar="{ hotkeys }">
                    <gnaural-transport-controls
                      toolbar
                      :start-stop-icon="tabStartStopStops ? 'stop' : 'play_arrow'"
                      :start-stop-label="withHotkey(tabStartStopStops ? t('audio.stop') : t('audio.start'), hotkeys.togglePlay)"
                      :start-stop-color="tabStartStopStops ? 'negative' : 'primary'"
                      :start-stop-flat="tabStartStopStops"
                      :start-stop-disabled="!tabStartStopStops && !canStart"
                      :pause-resume-icon="pauseResumeButtonIcon"
                      :pause-resume-label="withHotkey(pauseResumeButtonLabel, hotkeys.togglePlay)"
                      :pause-resume-disabled="audio.otherTabPlaying || pauseResumeDisabled"
                      @start-stop="handleStartStop"
                      @pause-resume="handlePauseResume"
                    />
                  </template>
                </tracks-panel>
                </component>
                </keep-alive>
              </div>

            </div>
          </div>
        </q-card>
      </div>
      </div>
    </PanelWindow>

    <!-- The nine dockable panels (each is a PanelWindow composition; see the panel table in
         docs/panel-layout-tree). Mounted while open; their PanelWindow places the content. -->
    <FileOpenDialog
      v-if="filePanel.open"
      :initial-path="fileDialogInitialPath"
      :pick-folder="fileDialogPicksFolder"
      @open="handleExternalFileOpen"
      @folder="handleProjectFolderPicked"
      @folder-target="handleProjectFolderFollowed"
      @folder-cancel="cancelProjectFolderPick"
    />
    <!-- lane-panel LNP2.3: панель «Дорожки». Mute голосов из неё идёт через панель активной вкладки (TracksPanel →
         patch-voice-state-batch, как с трекбара), поэтому своих слушателей у неё больше нет. -->
    <TrackListDialog v-if="tracksListPanel.open" />
    <ScheduleSettingsDialog v-if="schedulePropsPanel.open" />
    <PointInspectorDialog v-if="pointInspectorPanel.open" />
    <LaneSpectrumSettingsDialog v-if="laneSpectrumPanel.open" />
    <TrackEditorDialog
      v-if="trackEditorPanel.open"
      @patch-voice-state="handleScheduleVoiceStatePatch"
    />
    <TrackHistoryDialog v-if="trackHistoryPanel.open" />
    <UndoJournalDialog v-if="undoJournalPanel.open" />
    <!-- LP1.1 (lint-problems-panel, LP-D2): «Проблемы расписания» — бывший самодельный флайаут
         внутри TracksPanel, теперь обычная панель этого же дока. -->
    <LintProblemsDialog v-if="lintProblemsPanel.open" />

    <!-- NP3.4 (NP-D4/NP-D5): форма имени проекта. Монтируется по ЗАПРОСУ, а не по `panel.open`, —
         открытость панели персистится, а начатый разговор «как назвать проект» переживать
         перезапуск программы не должен (разбор — в stores/project-name-panel.ts). Оба слушателя
         объявленные: корень формы — PanelWindow, и fallthrough там теряется (F-0039/F-0051). -->
    <ProjectNameDialog
      v-if="projectNameStore.request !== null"
      @confirm="handleProjectNameConfirm"
      @pick-folder="openProjectFolderPicker"
      @cancel="projectNameStore.cancel()"
    />

    <!-- NP3.3 (NP-D3): «Проект→Новый» — что сделать с данными noname. Монтируется по ЗАПРОСУ, а не
         по `panel.open`, ровно по той же причине, что и форма имени: открытость панели персистится,
         а вопрос о данных пережить перезапуск программы не должен. Все три слушателя объявленные:
         корень формы — PanelWindow, и fallthrough там теряется (F-0039/F-0051). -->
    <ProjectNewDialog
      v-if="projectNewStore.request !== null"
      @clear="handleProjectNewClear"
      @save-as="handleProjectNewSaveAs"
      @cancel="projectNewStore.cancel()"
    />

    <!-- NP5.2 (NP-D8): «Диалог создания голоса» (NP5.1). Монтируется по ЗАПРОСУ — тем же приёмом и
         по той же причине, что обе формы выше: `open` панели ПЕРСИСТИТСЯ, а начатый разговор «какой
         голос добавить» пережить перезапуск программы не должен (разбор — в шапке
         stores/voice-create-panel.ts, которая прямо оставила это решение этому шагу). Запрос здесь
         простой `ref`, а не стор: у него нет ни параметров, ни второго входа — команда реестра
         открывает, `create`/`cancel` закрывают. Оба слушателя ОБЪЯВЛЕННЫЕ: корень формы —
         PanelWindow, и fallthrough там теряется (F-0039/F-0051).
         NP7.10 (NP-D37): тот же диалог открывает и «Дублировать» — засеянным оригиналом черновиком
         (`seed`). Ключ — РАЗГОВОР (создание / дубль такого-то голоса): новый запрос посреди открытого
         диалога другого разговора обязан перемонтировать его, иначе черновик, засеянный один раз при
         открытии, показал бы прежний разговор под новым заголовком. Третий слушатель — тоже
         объявленный. -->
    <VoiceCreateDialog
      v-if="voiceCreateOpen"
      :key="voiceCreateKey"
      :seed="voiceCreateSeed"
      :cyclic="gtracks.cyclic.value"
      @create="handleVoiceCreate"
      @duplicate="handleVoiceDuplicateConfirm"
      @cancel="closeVoiceCreate"
    />

    <!-- SF7.1: small non-blocking load-progress dialog over the tracks screen. -->
    <q-dialog :model-value="audio.spectrogramLoading" persistent no-focus>
      <q-card class="audio-page__load-dialog">
        <q-card-section class="row items-center no-wrap q-gutter-md">
          <q-spinner-hourglass color="primary" size="28px" />
          <div class="text-body2">{{ spectrogramLoadingLabel }}</div>
        </q-card-section>
        <q-linear-progress indeterminate color="primary" />
      </q-card>
    </q-dialog>
  </q-page>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, defineComponent, h, inject, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, shallowRef, watch, type AsyncComponentLoader, type Component } from 'vue'
import SpectrogramMinimap from '../components/SpectrogramMinimap.vue'
// SK2.4 (seek-any-graph): SpectrogramView / WaveformView imports dropped — both stacks live in
// TracksPanel, and nothing in this page's template mounts them (checked for the kebab form too).
import {
  fullWindow,
  isFullWindow,
  zoomWindow,
} from '../composables/spectrogram-viewport'
import { QSpinnerHourglass, useQuasar, type QBtnDropdown } from 'quasar'
import type { AudioFileKind, SpectrogramAnalysisParams } from '../protocol'
import { useI18n } from 'vue-i18n'
import { closeHostWindow, exitInBrowser, hasHostWindow } from '@hostkit/shell/browser-exit'
import { setWindowTitle, windowTitle } from '@hostkit/shell/window-title'
import { audioApi } from '../audio-api'
import { useDetailedTrail } from '../composables/use-detailed-trail'
import { activeGtrackLanes, flushAllGtrackLanesBeforeExit, liveGtrackLanes, mountedGtrackLanes, useSharedGtrackLanes, type GtrackLanes } from '../composables/use-gtrack-lanes'
import { isSameProjectPath, projectPathKey } from '../composables/project-name-rules'
import { openRenderStallDialog } from '../composables/render-stall-state'
import { isRenderStoppedError } from '../composables/solo-levels-store'
import { backgroundTabMode, scheduleSubscriptionPaths } from '../composables/background-tab-mode'
import { tabPathsWithConflict } from '../composables/editor-tab-conflict'
import { editorTabPaneFor, forgetEditorTabPanes } from '../components/editor-tab-panes'
import EditorTabStrip, { type EditorTabStripTab } from '../components/EditorTabStrip.vue'
import GnauralSettingsTab from '../settings/GnauralSettingsTab.vue'
import { useAudioTransport } from '../composables/use-audio-transport'
import { useAudioFileSelection } from '../composables/use-audio-file-selection'
import { useWsService } from '../composables/use-ws'
import { GNAURAL_HOST_MENU_ITEMS_KEY } from '../plugin'
import GnauralTransportControls from '../components/GnauralTransportControls.vue'
import FileOpenDialog from '../components/FileOpenDialog.vue'
import { bindProjectPanelLayout } from '../composables/use-project-panel-layout'
import { bindPanelsToFileView } from '../composables/use-panels-file-view'
import { bindOverallGraphsToProject } from '../composables/use-overall-graphs'
import { clearProjectUndoLogFor, discardPendingUndoLogFor, flushPendingProjectWrites, hasUnwrittenProjectChanges, useProject } from '../composables/use-project'
import { useUndoJournalSettings } from '../composables/use-undo-journal-settings'
import { writeVoiceStatePatches } from '../composables/use-voice-state'
import {
  collapseVoiceStatePatches,
  dropForeignVoiceCommands,
  liveVoiceMuteItems,
  pendingVoiceStateOf,
  settleVoiceCommands,
  type PendingVoiceCommand,
} from '../composables/voice-state-model'
import { providePendingVoiceState } from '../composables/pending-voice-state'
import { documentDirectory } from '../composables/audio-file-ref'
import {
  applyPickedAudioFile,
  audioFilePickTarget,
  clearAudioFilePickTarget,
  requestProjectFolderPick,
} from '../composables/use-audio-file-pick'
import { useAudioStore } from '../stores/audio'
import { useNewProjectDefaultsStore } from '../stores/new-project-defaults'
import { useStartupProjectStore } from '../stores/startup-project'
import { useEditorTabsRestoreStore } from '../stores/editor-tabs-restore'
import { useUiProfileSwitchOnPage } from '../ui-profiles/ui-profile-switch-page'
import { describeMissingTabs } from '../composables/editor-tabs-persist'
import { startupFailureMessage } from '../composables/startup-failure-notice'
import PanelDock from '@panel/PanelDock.vue'
import PanelWindow from '@panel/PanelWindow.vue'
import { usePanelLayout } from '@panel/use-panel-layout'
import type { LegacyPanelKeys } from '@panel/use-panel-layout'
import type { GnauralPanelId } from '../panel-ids'
import { gnauralPanelState } from '../stores/panel-state'
import { TRACKS_PANEL_ID } from '@panel/layout-model'
import { useFileOpenPanelState } from '../stores/file-open-panel'
import { useTracksListPanelState } from '../stores/track-list-panel'
import { useSchedulePropsPanelState } from '../stores/schedule-props-panel'
import TrackListDialog from '../components/TrackListDialog.vue'
import ScheduleSettingsDialog from '../components/ScheduleSettingsDialog.vue'
import { usePointInspectorPanelState } from '../stores/point-inspector-panel'
import PointInspectorDialog from '../components/PointInspectorDialog.vue'
import { useLaneSpectrumPanelState } from '../stores/lane-spectrum-panel'
import LaneSpectrumSettingsDialog from '../components/LaneSpectrumSettingsDialog.vue'
import TrackEditorDialog from '../components/TrackEditorDialog.vue'
import { useTrackEditorPanelState, useTrackEditorTarget } from '../stores/track-editor-panel'
import TrackHistoryDialog from '../components/TrackHistoryDialog.vue'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import UndoJournalDialog from '../components/UndoJournalDialog.vue'
import { useUndoJournalPanelState } from '../stores/undo-journal-panel'
import LintProblemsDialog from '../components/LintProblemsDialog.vue'
import { useLintProblemsPanelState } from '../stores/lint-problems-panel'
// new-project NP3.4 (NP-D4/NP-D5): форма имени проекта и стор, который её просит. Стор держит
// ЗАПРОС, а не окно, — поэтому и точка входа для чужого диалога NP3.3 живёт в нём, а не здесь.
import ProjectNameDialog from '../components/ProjectNameDialog.vue'
import { useProjectNamePanelState } from '../stores/project-name-panel'
import { projectNameViewCarriedText, useProjectNameStore } from '../stores/project-name'
import {
  describeProjectClearFailure,
  projectBaseName,
  projectDirectory,
  projectFileName,
  projectNameProblemKey,
} from '../composables/project-name-rules'
// new-project NP3.3 (NP-D3): «Проект→Новый». Решение живёт в чистом правиле, исполнение — в сторе;
// странице остаются порты, монтирование формы и плашки.
import ProjectNewDialog from '../components/ProjectNewDialog.vue'
import { useProjectNewPanelState } from '../stores/project-new-panel'
import { useProjectNewStore } from '../stores/project-new'
// new-project NP5.2 (NP-D8/NP-D9/NP-D13): «Добавить голос» и «Удалить голос». Форма создания
// приехала на NP5.1 и ждала потребителя; правила жеста — чистый модуль с юнитом.
import VoiceCreateDialog from '../components/VoiceCreateDialog.vue'
import { useVoiceCreatePanelState } from '../stores/voice-create-panel'
import { newVoiceLaneFor, planVoiceRemoval } from '../composables/voice-actions'
import type { GTrackVoiceSpec } from '../composables/gtrack-model'
import { createVoiceDuplicateState, type VoiceCreateState, type VoiceDuplicateSpec } from '../composables/voice-create-model'
import AppMenuList from '../components/app-menu/AppMenuList.vue'
import type { MenuNode } from '../components/app-menu/menu-node'
import { menuNodeDisabled } from '../components/app-menu/menu-node'
import { useMenuMru } from '../composables/use-menu-mru'
// new-project NP4.1 (NP-D10): реестр команд и сборка дерева меню — чистый модуль; страница
// поставляет ему только жгут (предикаты и обработчики) и зовёт готовые функции.
import {
  buildMenuModel,
  collectMenuLeaves,
  resolveMruNodes,
  useEditorCommands,
  type EditorPointRef,
} from '../composables/editor-commands'
import { usePointInspector } from '../composables/use-point-inspector'
import { voiceDisplayName } from '../composables/track-editor-model'
import { writeTrackEditorTargetMemo } from '../composables/track-editor-target-memo'
import { useSpectrogramStore } from '../stores/spectrogram'
import { viewKey } from '../view-keys'
import { settledWithin } from '../../../HostKitCore/ui/app/patient-timer'

type ExportAudioFileKind = Exclude<AudioFileKind, 'gnaural'>

interface ScheduleVoiceStatePatch {
  readonly voiceId: number
  readonly hidden?: boolean
  readonly muted?: boolean
  readonly color?: string
}

const AsyncAudioPanelLoading = defineComponent({
  name: 'AsyncAudioPanelLoading',
  setup() {
    return () => h('div', { class: 'audio-page__async-placeholder' }, [
      h(QSpinnerHourglass, { color: 'primary', size: '28px' }),
    ])
  },
})

function createAsyncAudioPanel(loader: AsyncComponentLoader<Component>) {
  return defineAsyncComponent({
    loader,
    delay: 120,
    loadingComponent: AsyncAudioPanelLoading,
  })
}

// GT2.4 (GT-D10): the "Треки" tab content — all new track-stack functionality lives there.
const TracksPanel = createAsyncAudioPanel(() => import('../components/TracksPanel.vue'))

const { t } = useI18n()
const $q = useQuasar()
const audio = useAudioStore()
// NP3.1 (NP-D20): «умолчания нового проекта отправлены серверу ПРИ СТАРТЕ» — вот этот вызов и есть
// старт. Стор шлёт их сам, как только его создают; создаём его здесь, а не во вкладке Настроек,
// потому что владелец может её не открыть никогда, а `--fallback-duration` нужен серверу при первом
// же рендере расписания без собственного конца — и любой такой рендер идёт с ЭТОЙ страницы, то есть
// не может случиться раньше её setup. Значение не используется: важен сам факт создания стора.
useNewProjectDefaultsStore()
// PW5.6 (PW-D10): the shared gtrack model (same instance the Треки tab + «Список треков» panel edit),
// used by the voice-patch save-first guard below. editor-tabs ET2.2 (ET-D9): it is the FACADE of the
// active tab's layer; the tracks panel gets its own tab's layer by inject (рамка вкладки, ET2.5/ET4.1).
const gtracks = useSharedGtrackLanes()
// editor-tabs ET2.5 (ET-D9): the tab frame of the tracks panel. The layer is the ACTIVE tab's (a
// shallowRef — the template unwraps it to the plain layer object, never into a reactive proxy), and
// the key is derived from that same layer, so a tab change swaps both in one tick: the new frame is
// born with its own tab's layer. No tab — the blank layer, key ''.
// ET4.1 (ET-D4): рамки всех вкладок со слоем (реестр держит фоновые в «Модель и картинка»), активная
// первой. Страница рендерит рамку активной; KeepAlive хранит рамки из `tabPaneNames`, остальные выбрасывает.
const tabPaneLanes = activeGtrackLanes()
const mountedLanes = mountedGtrackLanes()
const tabPanes = computed<readonly { readonly key: string; readonly lanes: GtrackLanes; readonly active: boolean }[]>(() => {
  if (mountedLanes.value.some((aPane) => aPane.active)) return mountedLanes.value
  // Активной вкладки нет (пустой редактор) — «пустой» слой; фоновые рамки остаются в KeepAlive.
  const path = tabPaneLanes.value.filePath.value
  return [{ key: path === null ? '' : projectPathKey(path), lanes: tabPaneLanes.value, active: true }, ...mountedLanes.value]
})
const activeTabPane = computed(() => {
  const pane = tabPanes.value.find((aPane) => aPane.active)!
  return { key: pane.key, lanes: pane.lanes, component: editorTabPaneFor(pane.key).component }
})
// editor-tabs ET4.2 (ET-D16): вкладки с конфликтом файла — слои реестра, у которых внешняя правка встретила
// незаписанные правки. Активной диалог открывает её панель; у фоновой это значок на вкладке до активации.
const conflictTabPaths = computed(() => tabPathsWithConflict(mountedLanes.value))
const tabPaneNames = computed<string[]>(() => {
  const keys = new Set(tabPanes.value.map((aPane) => aPane.key))
  forgetEditorTabPanes(keys)
  return [...keys].map((aKey) => editorTabPaneFor(aKey).name)
})
// VCW3.1: «насос очереди команд над голосами идёт» (pumpVoiceCommands ниже) — один насос на страницу.
const trackStateBusy = ref(false)
const exportingFormat = ref<ExportAudioFileKind | null>(null)
// MR2.1 (menu-redesign): export dialog state (type + filename), opened from Меню → Файл → Экспорт.
const exportDialog = reactive({
  open: false,
  format: 'wav' as ExportAudioFileKind,
  fileName: '',
})
const {
  canStart,
  pauseResumeButtonLabel,
  pauseResumeButtonIcon,
  pauseResumeDisabled,
  displayedPositionSec,
  sendAudioMessage,
  pausePlayback,
  resumePlayback,
  stopPlayback,
  handlePauseResume,
  handleSeek,
} = useAudioTransport()

// editor-tabs ET3.4 (ET-D3, пп. 2 и 13 владельца): Пуск/Стоп ВКЛАДКИ. Играет пользовательский файл другой
// вкладки (`otherTabPlaying`) — здесь «Пуск»: он переключает звук на файл этой вкладки (стоп и старт одним
// жестом — перезапуск сервера), а пауза принадлежит играющей вкладке. Стоп из любой вкладки — клавиша X
// (`handleTracksStop`). Общие кнопки транспорта (`useAudioTransport`) остаются правдой о движке: их берёт
// и страница мониторинга MindWave, где показан именно играющий файл.
const tabStartStopStops = computed(() => audio.canStop && !audio.otherTabPlaying)

// LC3.3: объявлен ВЫШЕ точки выбора файла — она берёт отсюда зонд живости канала. Порядок важен
// только для читателя (инициализация `const` до использования), но менять его местами не надо.
const wsService = useWsService()

// FS2.2 (F-0041): ЕДИНСТВЕННАЯ точка выбора файла — все маршруты выбора ходят через неё, чтобы правила
// выбора были записаны один раз, а не по копии на каждый путь (FS-D4). С ET3.4 выбор звук не трогает
// (ET-D3); остановку при закрытии вкладки играющего файла делает та же точка.
//
// LC3.3 (F-0050): туда же подаётся `watchChannelLiveness` — «проверь, жив ли канал». Берётся ПРЯМО
// из сервиса вебсокета, а не из транспорта: транспорт — это команды движку, а зонд живости движку
// не шлёт НИЧЕГО (только служебное эхо). Опция обязательная, поэтому забыть её на новом маршруте
// выбора нельзя — `vue-tsc` не соберёт.
const fileSelection = useAudioFileSelection({
  stopPlayback,
  watchChannelLiveness: () => {
    wsService.watchChannelLiveness()
  },
})

// NP3.2 (NP-D2) — СТАРТ ПРОГРАММЫ ОТКРЫВАЕТ noname. Стоит ЗДЕСЬ, сразу за `fileSelection`, потому
// что открытие обязано идти через неё, а не через стор напрямую (правило F-0041, шапка
// composables/use-audio-file-selection.ts).
//
// ЭТОТ ВЫЗОВ СЛУЧАЕТСЯ НА КАЖДОМ МОНТИРОВАНИИ СТРАНИЦЫ, И ЭТО НАРОЧНО. Вкладки хоста живут без
// `<keep-alive>` (MainLayout.vue:43), поэтому возврат на «Аудио» монтирует AudioPage заново —
// отличить запуск программы от возврата страница не может в принципе. Различает стор: признак
// попытки живёт ровно один экземпляр Pinia, то есть ровно один запуск программы. Правило и его
// обоснование — в composables/startup-default-project.ts, замки — в тестах рядом с ними.
//
// SF20 при этом цел: последний файл по-прежнему не восстанавливается, открывается ВСЕГДА один и тот
// же noname, и только пока редактор свободен. Отказ ручки (старый сервер, сеть) не бросается —
// действие возвращает исход, а мы говорим о нём человеку и продолжаем работать.
//
// ET3.1 (ET-D6, владелец п. 8): ПЕРЕД noname — восстановление вкладок прошлого запуска. Сохранённый список
// есть — открывается активная вкладка (общей точкой выбора), фоновые встают в полосу без загрузки, об
// исчезнувших файлах говорит ОДНА плашка; редактор после этого занят, и noname сам видит это
// (`decideEditorVacancy`). Списка нет — старт как сегодня. Как и noname, восстановление идёт ОДИН РАЗ
// за запуск программы (стор `editor-tabs-restore`): повторное монтирование — не старт.
const startupProject = useStartupProjectStore()
const editorTabsRestore = useEditorTabsRestoreStore()
const programStarted = editorTabsRestore
  .restoreTabsAtStartup({ openPath: fileSelection.selectExternalPath })
  .then((restored) => {
    if (restored.kind === 'restored' && restored.missing.length > 0) {
      $q.notify({
        type: 'warning',
        timeout: 10_000,
        message: t('audio.tabsMissing', { files: describeMissingTabs(restored.missing) }),
      })
    }

    return startupProject.openDefaultProjectAtStartup({ openPath: fileSelection.selectExternalPath }).then((aStarted) => {
      // ET3.2 (ET-D26): редактор заняли восстановленные вкладки — noname не открыт, но его путь нужен
      // «Проект → Новый» и «Сохранить как» noname: узнаём его, ничего не открывая.
      if (restored.kind === 'restored' && aStarted.kind === 'skipped') void startupProject.learnDefaultProjectPath()
      // ET3.4 (ET-D20): сохранённых вкладок нет, а движок играет пользовательский файл — его вкладка
      // открывается и становится активной (с вкладками это делает восстановление). До ET3.4 её держала
      // временная вкладка играющего, показ которой уходил по остановке.
      if (restored.kind !== 'restored' && aStarted.kind === 'skipped' && aStarted.reason === 'playback-busy') {
        audio.adoptPlayingTab()
      }
      return aStarted
    })
  })
  .then((outcome) => {
    if (outcome.kind !== 'failed') return

    // QF9 (F-0075): это ЕДИНСТВЕННОЕ сообщение о сбое старта (тост IW2.4 у create-default выключен,
    // project-api.ts) — и в нём нет ни слова сервера или браузера: что не удалось и почему, решает
    // `startupFailureMessage`, запертое юнитом над обеими локалями.
    $q.notify({
      type: 'negative',
      timeout: 10_000,
      message: startupFailureMessage(outcome.failure, outcome.stage, (aKey, aParams) => t(aKey, aParams ?? {})),
    })
  })

// ── NP3.4 (NP-D4/NP-D5): «Проект→Сохранить как…» и «Проект→Переименовать…» ──────────────────────
//
// Страница здесь — ТОЛЬКО проводка: она поставляет стору два порта, которых у него нет по
// построению (штатная точка открытия файла и доведение записей до диска), монтирует форму и
// показывает плашки. Само правило — какая ручка, в каком порядке и что делается на клиенте после
// успеха — живёт в `stores/project-name` и запертых им чистых функциях.
const projectNameStore = useProjectNameStore()
// Проект ТЕКУЩЕГО документа: по нему обе команды меню и решают, есть ли им к чему обращаться.
const project = useProject()

/** Порты стора. Оба обязательны, и оба берутся ровно там, где они настоящие. */
const projectNamePorts = {
  // F-0041: только через общую точку выбора файла, никогда через `audio.selectExternalPath`.
  openPath: fileSelection.selectExternalPath,
  // F-0014-оснастка: сначала сам документ (write-through идёт дебаунсом), затем очередь журнала и
  // секции. Для копии это условие полноты (копируется ДИСК), для переименования — условие того,
  // что дописка не воссоздаст папку по старому пути.
  // QF1 (F-0070): строгая версия — незаписанная правка (файл занят, сервер молчит) не глотается,
  // а отказывает операцию с причиной: копия без последних правок была бы молчаливой потерей.
  flushBeforeWrite: () => gtracks.flushPendingWritesBeforeOperation(),
}

async function handleProjectNameConfirm(name: string): Promise<void> {
  const outcome = await projectNameStore.commit(name, projectNamePorts)
  if (outcome.kind === 'failed') {
    // Плашка ЗДЕСЬ дублирует ту, что форма показывает в своём теле, — нарочно: форма могла уехать в
    // док или под другое окно, а отказ обязан быть замечен.
    $q.notify({
      type: 'negative',
      timeout: 10_000,
      message: t(outcome.notice.titleKey, { reason: t(outcome.notice.reasonKey, outcome.notice.params) }),
    })
    return
  }
  if (outcome.kind === 'invalid-name') {
    $q.notify({ type: 'negative', message: t(projectNameProblemKey(outcome.problem), { detail: outcome.detail }) })
    return
  }
  if (outcome.kind === 'unavailable') {
    $q.notify({
      type: 'warning',
      message: outcome.reason === 'project-changed'
        ? t('audio.projectNameProjectChanged')
        : t('audio.projectNameNoProject'),
    })
    return
  }
  // NP7.4 (NP-D27): `copied` — копия из формы «Новый», и разговор продолжает стор «Нового»: он очистит
  // и откроет noname, и об ИТОГЕ скажет его обработчик (`runProjectNewSaveAs`). Плашка «работа
  // продолжается в копии» отсюда была бы неправдой.
  if (outcome.kind !== 'done') return

  $q.notify({
    type: 'positive',
    message: outcome.operation === 'copy'
      ? t('audio.projectNameSavedAs', { name: projectFileName(outcome.path) })
      : t('audio.projectNameRenamed', { name: projectFileName(outcome.path) }),
  })
  // Копия состоялась, а noname к заготовке не вернулся: отдельная беда и отдельная подпись —
  // объявлять её отказом операции нельзя, владелец получил то, что просил.
  if (outcome.resetFailure !== null) {
    // NP7.3: причина — тем же общим разбором, что у отказа самой операции, а не сырой текст сервера
    // (владелец дословно: «сообщение на двух языках»). QF12 (F-0080): сервер не ответил на сброс —
    // исход неизвестен, и заголовок свой, без «не удалось» (describeProjectClearFailure).
    const notice = describeProjectClearFailure(outcome.resetFailure, 'copy-reset')
    $q.notify({
      type: 'warning',
      timeout: 10_000,
      message: t(notice.titleKey, { reason: t(notice.reasonKey, notice.params) }),
    })
  }
  // QF13 (F-0084): настройки вида, которые исходный проект не принял, уехали в копию — исходник без них.
  if (outcome.viewCarried !== undefined) {
    $q.notify({
      type: 'warning',
      timeout: 10_000,
      message: projectNameViewCarriedText(outcome.viewCarried, (aKey, aParams) => t(aKey, aParams ?? {})),
    })
  }
}

// ── NP7.3 (NP-D26): выбор папки копии — ШТАТНЫМ обозревателем ────────────────────────────────────
//
// Кнопка формы открывает ту же панель «Открыть файл» в режиме папки — приёмом выбора аудиофайла
// голоса (PVF-D6): меняется АДРЕСАТ выбора (`use-audio-file-pick`), а не форма. Выбранная папка
// уходит в стор формы; дальше её зовёт ручка copy.

/** Панель открыта ради выбора папки — значит, и закрыть её, если разговор кончился без выбора. */
let filePanelOpenedForFolderPick = false

function openProjectFolderPicker(): void {
  requestProjectFolderPick()
  // NP7.16-fix: запомнить папку формы — к ней вернётся отмена выбора (форма теперь следует за
  // обозревателем вживую, см. handleProjectFolderFollowed).
  projectNameStore.beginFolderPick()
  filePanelOpenedForFolderPick = filePanelOpenedForFolderPick || !filePanel.open
  filePanel.open = true
}

function handleProjectFolderPicked(path: string): void {
  const pickTarget = audioFilePickTarget().value
  clearAudioFilePickTarget()
  filePanelOpenedForFolderPick = false
  // Выбор, у которого больше нет адресата (форму успели закрыть), никуда не уходит.
  if (pickTarget.kind !== 'project-folder') return
  projectNameStore.chooseFolder(path)
  projectNameStore.endFolderPick(true)
}

// NP7.16-fix (приёмка владельца 2026-10-02, дословно: «при выборе/создании папки путь к текущему
// gnaural файлу никак не меняется»): пока обозреватель выбирает папку форме, путь формы следует за
// папкой, которую назвал бы его подвал, — переход, клик, «Создать папку», «Назад». У владельца
// обозреватель докнут РЯДОМ с формой, и выбор папки для него — то, где он в ней оказался; отдельная
// кнопка внизу узкой колонки оставалась незамеченной, и «Сохранить» формы клало копию в прежнюю папку.
function handleProjectFolderFollowed(path: string): void {
  if (audioFilePickTarget().value.kind !== 'project-folder') return
  projectNameStore.chooseFolder(path)
}

/** NP7.16-fix: выбор папки кончился БЕЗ «Выбрать эту папку» — форма возвращается к прежней папке. */
function abandonProjectFolderPick(): void {
  if (audioFilePickTarget().value.kind === 'project-folder') projectNameStore.endFolderPick(false)
}

/** NP7.16-fix: «Отмена» обозревателя в режиме папки — в том числе из отсоединённого окна, где
 *  `close` закрывает лишь окно, а панель возвращается в док (PW-D6) и выбор иначе продолжался бы. */
function cancelProjectFolderPick(): void {
  abandonProjectFolderPick()
  clearAudioFilePickTarget()
}

/** Пункт меню «Сохранить как…». Та же точка, которую позовёт диалог NP3.3 — см. стор. */
function openProjectSaveAs(): void {
  void projectNameStore.requestSaveAs()
}

function openProjectRename(): void {
  void projectNameStore.requestRename()
}

// ── NP3.3 (NP-D3): «Проект→Новый» ──────────────────────────────────────────────────────────────
//
// Страница здесь — ТОЛЬКО проводка. Решение («переключить на noname / спросить о данных /
// промолчать / сказать, что не знает, где noname») живёт в чистой функции
// `composables/project-new-rules`, порядок шагов «Очистить» — в `stores/project-new`.
const projectNewStore = useProjectNewStore()

/** Порты стора. Все обязательны, и каждый берётся ровно там, где он настоящий. */
const projectNewPorts = {
  // Критерий «непуст» (NP-D3), ПЕРВАЯ половина: шаги ЖИВОЙ модели редактора — той же, чьи строки
  // рисует панель «Журнал операций»; второго счётчика истории в программе нет.
  journalStepCount: () => gtracks.undoSteps.value.length,
  // ВТОРАЯ половина: подпись содержимого того же расписания. Берётся у МОДЕЛИ, а не у дампа в
  // сторе аудио: модель — это то, что владелец видит и правит, и именно её подпись сравнима с
  // подписью заготовки (обе считает одна функция, gtrack-model.scheduleSignature).
  contentSignature: () => gtracks.model.value?.currentSignature ?? null,
  // F-0041: только через общую точку выбора файла, никогда через `audio.selectExternalPath`.
  openPath: fileSelection.selectExternalPath,
  // ПЕРЕОТКРЫТЬ ПОСЛЕ «ОЧИСТИТЬ» (NP-D3 «переоткрыть»). Два действия, и каждое нужно своё:
  //   * выбор файла останавливает живую сессию движка, которая играла ТОЛЬКО ЧТО подменённый файл
  //     (FS-D5), и заново заводит проект — сервер снёс его папку и создал её заново;
  //   * принудительное перечитывание расписания: путь не изменился, а `loadGnauralSchedule` на
  //     известном пути без `force` возвращается из кэша (stores/audio.ts) — редактор остался бы
  //     показывать содержимое, которого на диске уже нет. Ждать здесь вотчера файлов сервера
  //     значило бы поставить правильность команды в зависимость от чужого срока.
  reloadSchedule: (aPath: string): void => {
    fileSelection.selectExternalPath(aPath, 'gnaural')
    void audio.loadGnauralSchedule(aPath, true, 'np33-project-new')
  },
  // F-0013-оснастка: дописка журнала, поставленная в очередь ДО сноса папки, доехала бы после него
  // и воссоздала бы папку, которую сервер только что удалил.
  // ET2.4: дописываются все вкладки (в фазе 2 она одна), как и при выходе.
  flushBeforeWrite: () => flushAllGtrackLanesBeforeExit(),
  // JF7.2/F-0013: серверный лог снесён вместе с папкой — клиент обязан забыть его зеркало.
  forgetJournal: (): void => { gtracks.forgetJournalAfterProjectDelete() },
}

/** Пункт меню «Проект→Новый». Реестр команд зовёт синхронно — разговор ведём в стороне. */
function openProjectNew(): void {
  void handleProjectNew()
}

async function handleProjectNew(): Promise<void> {
  const outcome = await projectNewStore.start(projectNewPorts)
  if (outcome.kind === 'unknown-noname') {
    // «Решай честно и скажи человеку, а не молчи»: без пути заготовки команда невыполнима.
    $q.notify({ type: 'negative', timeout: 10_000, message: t('audio.projectNewNoNoname') })
    return
  }
  if (outcome.kind === 'already-fresh') {
    // Пункт меню, который молчит, неотличим от сломанного: говорим, что нового проекта уже
    // достаточно. Ни файл, ни журнал при этом не тронуты (NP-D3, первая половина verify).
    $q.notify({ type: 'info', message: t('audio.projectNewAlreadyFresh') })
    return
  }
  if (outcome.kind === 'cleared') {
    $q.notify({ type: 'positive', message: t('audio.projectNewCleared') })
  }
  // «switched» молчит нарочно: имя открытого документа на панели меню сменилось само, и плашка
  // поверх этого была бы шумом. «saved-as» о себе говорит сам обработчик формы имени (NP3.4), а
  // «copied-*» (NP-D27) — обработчик кнопки «Сохранить как» (`runProjectNewSaveAs`) по её возврату.
}

function handleProjectNewClear(): void {
  void runProjectNewClear()
}

async function runProjectNewClear(): Promise<void> {
  const outcome = await projectNewStore.clear(projectNewPorts)
  if (outcome.kind !== 'clear-failed') return

  // Плашка ЗДЕСЬ дублирует ту, что форма показывает в своём теле, — нарочно: форма могла уехать в
  // док или под другое окно, а отказ обязан быть замечен. Причина разбирается ОБЩИМ разбором
  // (NP3.4), заголовок — свой: «не удалось очистить noname» ≠ «не удалось переименовать». QF12: без ответа
  // сервера — «сервер не ответил на «Очистить»», тем же разбором, что и тело формы (ProjectNewDialog).
  const notice = describeProjectClearFailure(outcome.failure)
  $q.notify({
    type: 'negative',
    timeout: 10_000,
    message: t(notice.titleKey, { reason: t(notice.reasonKey, notice.params) }),
  })
}

/** Кнопка «Сохранить как» диалога NP3.3 — та же точка входа, что и у пункта меню (NP-D4), но с
 *  ходом NP-D27: после копии открывается чистый noname. Сброс делает стор «Нового» тем же ходом,
 *  что и «Очистить», — поэтому ему нужны те же порты. */
function handleProjectNewSaveAs(): void {
  void runProjectNewSaveAs()
}

async function runProjectNewSaveAs(): Promise<void> {
  const outcome = await projectNewStore.saveAs(projectNewPorts)
  // Плашка — по ВОЗВРАТУ этого вызова, а не по концу разговора «Нового» (`handleProjectNew`): тот
  // мог закончиться раньше чужим ответом (повторный пункт меню поверх открытой формы имени), а
  // копия при этом всё равно легла, и сказать о ней обязан кто-то.
  if (outcome.kind === 'copied-and-cleared') {
    // Правда целиком (NP-D27): ГДЕ лежит копия и ЧТО теперь открыто.
    $q.notify({
      type: 'positive',
      message: t('audio.projectNewSavedAsCopy', {
        name: projectFileName(outcome.copyPath),
        folder: projectDirectory(outcome.copyPath),
      }),
    })
    return
  }
  if (outcome.kind === 'copied-clear-failed') {
    // Копия СОСТОЯЛАСЬ — это не отказ операции; не вышла только очистка, и открыт прежний noname.
    // QF12: без ответа сервера исход очистки неизвестен — своя фраза, без «не удалось» и без «открыт прежний».
    const notice = describeProjectClearFailure(outcome.failure, 'saved-as-copy')
    $q.notify({
      type: 'warning',
      timeout: 10_000,
      message: t(notice.titleKey, {
        name: projectFileName(outcome.copyPath),
        folder: projectDirectory(outcome.copyPath),
        reason: t(notice.reasonKey, notice.params),
      }),
    })
  }
  // «saved-as» — копии не было (отмена) или она обычная: об этом уже сказал обработчик формы имени.
}

let selectionChangeToken = 0

// FB3.1/FB3.2 (file-browser): the classic File -> Open menu opens the universal dialog; a chosen file
// (which lives outside presetsTree) is fed into the editor's open path via audio.selectExternalPath,
// reusing the unsaved-changes guard + view switching from the tree-selection flow.
// FB5.2 (FB-D19): the open/closed flag lives in the fs-browser store (persisted), so a docked or
// floating panel that was open at shutdown reappears at its saved place on the next launch.
// audio-panel-cleanup AC3.3: presetsRoot was removed, so the open dialog no longer seeds from it —
// it starts at the fs-browser roots (whole machine) like any first open.
// PVF4.2: выбирая аудиофайл ГОЛОСА, открываем обозреватель там, где лежит расписание — wav-ы
// почти всегда рядом с ним (в ForestMeditation все 30). В обычном режиме — как было, без указания.
const fileDialogInitialPath = computed<string | undefined>(() => {
  const pickTarget = audioFilePickTarget().value
  // NP7.3: выбор папки начинается с той папки, которую форма предлагает сейчас.
  if (pickTarget.kind === 'project-folder') return projectNameStore.folder === '' ? undefined : projectNameStore.folder
  if (pickTarget.kind !== 'voice-audio') return undefined
  const dir = documentDirectory(audio.displayFilePath)
  return dir === '' ? undefined : dir
})

/** NP7.3: панель «Открыть файл» сейчас выбирает папку копии, а не файл. */
const fileDialogPicksFolder = computed<boolean>(() => audioFilePickTarget().value.kind === 'project-folder')

// FB4.3 (FB-D13): the open dialog is a dockable panel. When floating it teleports to <body>; when
// docked it is a flex sibling of the page inner, and the form reflows around it.
// PW1.2: the window model lives in the universal panel state (@panel), not the fs-browser store.
const filePanel = useFileOpenPanelState()
// PW5.6c: «Список треков» shares this same AudioPage dock with «Открыть файл» and persists across
// tabs (its toggle button lives in the Треки tab header).
const tracksListPanel = useTracksListPanelState()
// JF6.4: «Свойства расписания» joins the same dock.
const schedulePropsPanel = useSchedulePropsPanelState()
// PI2.3 (point-inspector-panel): «Параметры точки» joins the same dock (survives tab switches —
// TracksPanel, where its toggle lives, is destroyed per switch).
const pointInspectorPanel = usePointInspectorPanelState()
// VS2.7 (VS-D3 rev 3): the per-lane solo-spectrum panel joins the same dock.
const laneSpectrumPanel = useLaneSpectrumPanelState()
// TE2.1 (track-editor): «Редактор трека» joins the same dock.
const trackEditorPanel = useTrackEditorPanelState()
// TE4.4: the editor's history companion joins the same dock.
const trackHistoryPanel = useTrackHistoryPanelState()
// UG3.1 (undo-global-journal): «Журнал операций» joins the same dock.
const undoJournalPanel = useUndoJournalPanelState()
// LP1.1 (lint-problems-panel, LP-D2): «Проблемы расписания» joins the same dock.
const lintProblemsPanel = useLintProblemsPanelState()
// NP3.4 (NP-D4/NP-D5): форма имени проекта — такая же панель дока, как соседи. Открытость ею НЕ
// правится: её монтирует `v-if="projectNameStore.request !== null"`, а `open` ведёт сама форма.
const projectNamePanel = useProjectNamePanelState()
// NP3.3 (NP-D3): форма «Новый проект» — такая же панель дока и на тех же условиях, что соседняя
// форма имени: `open` ею не правится, её монтирует `v-if="projectNewStore.request !== null"`.
const projectNewPanel = useProjectNewPanelState()
// NP5.2 (NP-D8): «Создание голоса» — такая же панель дока и на тех же условиях, что обе формы
// выше: `open` ею не правится, её монтирует `v-if="voiceCreateOpen"`.
const voiceCreatePanel = useVoiceCreatePanelState()

// PL2.3 (panel-layout-tree): the dock is now the layout tree (PL-D1). init() migrates the legacy
// per-panel '-mode'/'-dock-size' keys into the tree ONCE (PL-D4); the defaults mirror what the
// stores' old defaultMode produced for a fresh install (track-editor/track-history at the right).
const layout = usePanelLayout()
layout.init([
  // GCY4.3: file-open's legacy keys are named by the host (MindWave 'mindwave-fs-browser-…', as before).
  { panelId: 'file-open', modeKey: viewKey('fs-browser-win-mode'), dockSizeKey: viewKey('fs-browser-dock-size') },
  { panelId: 'track-list' },
  { panelId: 'schedule-props' },
  { panelId: 'point-inspector' },
  { panelId: 'lane-spectrum-settings' },
  { panelId: 'track-editor', defaultMode: 'right', defaultDockSize: 460 },
  { panelId: 'track-history', defaultMode: 'right', defaultDockSize: 360 },
  { panelId: 'undo-journal' },
  // LP-D2: свежая установка ставит список проблем СПРАВА — рядом с графиком, а не поверх точки,
  // ради чего владелец и выбрал форму панели вместо самописной авто-репозиции флайаута.
  { panelId: 'lint-problems', defaultMode: 'right', defaultDockSize: 340 },
  // NP3.4: форма имени. Плавающая по умолчанию (её `defaultMode`), но место в дереве ей нужно —
  // иначе владелец, притащивший её в док минимапой, получил бы панель, которой негде рендериться
  // (PanelWindow чинит это сбросом в floating, и правка дока пропадала бы каждый раз).
  { panelId: 'project-name' },
  // NP3.3: место в дереве нужно ей по той же причине, что и форме имени, — иначе притащенная в док
  // панель оказалась бы без ячейки (PanelWindow чинит это сбросом в floating, и правка пропадала бы).
  { panelId: 'project-new' },
  // NP5.2: место в дереве нужно форме создания голоса по той же причине — притащенная в док панель
  // без ячейки сбрасывалась бы в floating каждый раз.
  { panelId: 'voice-create' },
] satisfies readonly (LegacyPanelKeys & { readonly panelId: GnauralPanelId })[])
// lane-panel LNP5.1 (LNP-D9): окна «Параметры» общего спектра больше нет (форма — в панели «Параметры полос»). Его
// ячейку из сохранённой раскладки убрать: иначе док держал бы пустое место под панель, которую никто не рисует.
if (layout.isDocked('spectrum-settings')) layout.undockPanel('spectrum-settings')

const allDockablePanels = [
  filePanel, tracksListPanel, schedulePropsPanel, pointInspectorPanel,
  laneSpectrumPanel, trackEditorPanel, trackHistoryPanel, undoJournalPanel, lintProblemsPanel,
  projectNamePanel, projectNewPanel, voiceCreatePanel,
]

// A docked panel that is closed or detached keeps its CELL in the tree but is not rendered —
// PanelDock skips it (reopening restores the panel to its place, PL-D4).
const hiddenPanelIds = computed<string[]>(() =>
  allDockablePanels.filter((p) => !p.open || p.mode !== 'docked').map((p) => p.panelId),
)

// PL7.1 (PL-D10): the tracks area is a regular PanelWindow — one panel state like the others.
// Defensively pinned open+docked: a closed or floating tracks area would blank the editor, so
// stale persisted values are overridden every boot.
// НЕ называть эту переменную tracksPanel: `<tracks-panel>` в шаблоне камелизируется в tracksPanel,
// и компилятор Vue разрезолвит ТЕГ в этот объект состояния вместо async-компонента TracksPanel —
// объект молча монтируется пустым (comment node), а настоящий чанк TracksPanel выпадает из сборки
// как неиспользуемый. Ловится только пробой (probe-panel-dock: «контент дорожек смонтирован»).
const tracksAreaPanel = gnauralPanelState(TRACKS_PANEL_ID, { defaultMode: 'docked', defaultOpen: true })
tracksAreaPanel.open = true
if (tracksAreaPanel.mode !== 'docked') {
  tracksAreaPanel.setMode('docked')
}

function openFileDialog(): void {
  // NP7.3: «Открыть файл» — это ОТКРЫТЬ файл, чем бы панель ни была занята до сих пор. Адресат
  // прошлого разговора (папка копии, файл голоса) новым пунктом меню кончается.
  abandonProjectFolderPick()
  clearAudioFilePickTarget()
  filePanelOpenedForFolderPick = false
  filePanel.open = true
}

// NP7.3: адресат выбора живёт, пока идёт разговор. Панель закрыли без выбора (крестик, «Отмена»,
// Escape) — разговор кончился, и следующее «Открыть файл» обязано открыть файл, а не выбрать папку
// или переуказать голос. Проверено по коду до NP7.3: адресат голоса отмену переживал.
watch(
  () => filePanel.open,
  (open) => {
    if (open) return
    abandonProjectFolderPick()
    clearAudioFilePickTarget()
    filePanelOpenedForFolderPick = false
  },
)

// NP7.3: форма имени закрылась (сохранили, отменили, открылся другой проект), а выбор папки для неё
// ещё открыт — выбирать больше некуда. Адресат снимается; панель, открытую ТОЛЬКО ради этого выбора,
// убираем вместе с ним, а открытую владельцем раньше оставляем — она просто возвращается к файлам.
watch(
  () => projectNameStore.request,
  (pending) => {
    if (pending !== null || audioFilePickTarget().value.kind !== 'project-folder') return
    clearAudioFilePickTarget()
    if (filePanelOpenedForFolderPick) filePanel.open = false
    filePanelOpenedForFolderPick = false
  },
)

// MR1.1 (menu-redesign): the single «Меню» dropdown, its data-driven model, and the leaf-invoke
// wrapper. invokeMenuCommand is the ONE code path for running a leaf; MRU recording (MR3.1) hangs
// off it. exitApp closes the AppCore host window (owner req. 6; in a dev browser window.close()
// only affects script-opened windows -> effectively a no-op there).
const menuDropdownRef = ref<QBtnDropdown | null>(null)

const exiting = ref(false)
// ET3.2 (ET-D22): настройка журнала, которую читает выход («очищать журнал при закрытии»).
const { settings: undoJournalSettingsForExit } = useUndoJournalSettings()

function exitApp(): void {
  // F-0014 (владелец, 2026-08-10): «если в момент закрытия программы не закончилась запись журнала
  // на диск, то надо дождаться окончания записи и только потом выйти из программы». Раньше здесь
  // стоял синхронный flushPendingProjectWrites() и сразу __appcoreExit(): keepalive-запросы
  // «обычно» долетали, но при закрытии сразу после правки не долетало НИЧЕГО — измерено
  // сценарием (scenario-delete-project-journal --close-after=0): ни папки проекта, ни записи в
  // журнале, и даже сам файл оставался со старым значением.
  //
  // Теперь выход ЖДЁТ: дописываем файл (write-through идёт своим дебаунсом), затем очередь
  // журнала и секции проекта, и только потом гасим окно. Ожидание ограничено по времени внутри
  // flushPendingProjectWritesAwaited — недоступный сервер не должен запирать программу.
  if (exiting.value) return
  exiting.value = true
  void (async () => {
    try {
      // ET2.4: выход дописывает ВСЕ вкладки — параллельно, в общем бюджете выхода.
      await flushAllGtrackLanesBeforeExit()
    } catch {
      // Выход не имеет права застрять из-за ошибки записи — но и молчать не будем.
      console.warn('[exit] запись перед выходом не завершилась штатно')
    }
    // ET3.2 (ET-D22): «очищать журнал при закрытии» — выход закрывает все вкладки: их журналы, только что
    // дописанные, стираются (в том же общем сроке выхода). Затем список вкладок помечается «закрыт
    // штатно» — следующий старт не стирает журналов при открытии (это делает только аварийный выход).
    if (undoJournalSettingsForExit.value.clearOnClose) {
      const paths = audio.userTabs.map((aTab) => aTab.path)
      for (const path of paths) discardPendingUndoLogFor(path)
      await settledWithin(Promise.allSettled(paths.map((aPath) => clearProjectUndoLogFor(aPath))), 3000)
    }
    editorTabsRestore.markCleanExit()
    // Страховка на случай путей, которые не проходят через ожидание выше (детач-окна и т. п.).
    flushPendingProjectWrites()
    // AppCore binds window.__appcoreExit() to terminate its run loop — window.close() alone only
    // raises WindowCloseRequested, which the AppCore webview library ignores (so it does nothing).
    if (closeHostWindow()) return
    // LMX6.9 (LMX-D3): в браузере окно не закрыть, а остановленному серверу уже ничего не допишешь. Не записалось —
    // программа остаётся, и правка с ней.
    if (hasUnsavedWork()) {
      exiting.value = false
      $q.notify({ type: 'negative', message: t('audio.exitUnsaved') })
      return
    }
    await exitInBrowser()
  })()
}

/** LMX6.9: правка, которой ещё нет на диске, — в файле любой вкладки, в секции проекта или в журнале. */
function hasUnsavedWork(): boolean {
  return liveGtrackLanes().some((aLanes) => aLanes.dirty.value) || hasUnwrittenProjectChanges()
}

// LMX6.9: крестик вкладки с недописанной правкой — штатный вопрос браузера. У окна AppCore крестик свой.
function warnBeforeUnload(aEvent: BeforeUnloadEvent): void {
  if (!exiting.value && !hasHostWindow() && hasUnsavedWork()) aEvent.preventDefault()
}
onMounted(() => { window.addEventListener('beforeunload', warnBeforeUnload) })
onBeforeUnmount(() => { window.removeEventListener('beforeunload', warnBeforeUnload) })

// ui-profiles UIP3.3 (UIP-D5): профили вида применяются перезагрузкой страницы — всё записано, вкладки закрыты штатно,
// их журналы остаются (в отличие от «Выхода» с «очищать журнал при закрытии»).
const switchingView = useUiProfileSwitchOnPage({
  closeDetachedPanels: async () => {
    const detached = allDockablePanels.filter((aPanel) => aPanel.mode === 'detached' && aPanel.open)
    await Promise.all(detached.map((aPanel) => aPanel.recall()))
    await nextTick()
  },
  reload: () => {
    exiting.value = true
    editorTabsRestore.markCleanExit()
    window.location.reload()
  },
})

// new-project NP4.1 (NP-D10/NP-D12): меню строится из РЕЕСТРА команд, а не из литерального дерева.
// Здесь остаётся только то, что принадлежит странице: панели, предикаты и обработчики. Порядок
// разделов, инверсия enabled()→disabled и судьба пустого раздела живут в editor-commands.ts и
// заперты юнитом — компонентных тестов в репозитории нет, поэтому правило, оставленное в разметке,
// осталось бы непроверяемым.
const pointInspector = usePointInspector()
const trackEditorTargetRef = useTrackEditorTarget()

/** NP-D12: дорожка ТЕКУЩЕГО голоса — адресат «Свойств» (редактор правит дорожку, TE2.1). */
const currentVoiceLaneId = computed<number | null>(() => {
  const voiceId = gtracks.currentVoiceId.value
  if (voiceId === null) return null
  return gtracks.lanes.value.find((lane) => lane.voiceIds.includes(voiceId))?.id ?? null
})
/** NP-D10: заголовок раздела — «Голос: <имя>». Имя по общему правилу TE2.2 (имя, иначе «#id»). */
const currentVoiceName = computed<string>(() => {
  const voiceId = gtracks.currentVoiceId.value
  if (voiceId === null) return ''
  return voiceDisplayName(voiceId, gtracks.getVoice(voiceId)?.description ?? '')
})
/** NP-D10: «Точка: №N». Номер ПОЗИЦИОННЫЙ и 1-based — та же нумерация, что в журнале и в
 *  инспекторе (PN-D2), иначе меню называло бы точку не так, как остальная программа. */
const currentPointNumber = computed<number | null>(() => {
  const selected = gtracks.selection.value
  return selected === null ? null : selected.pointIndex + 1
})

// TE4.8-fix / F-0023: открыть редактор ТАК ЖЕ, как это делает иконка в шапке дорожки — вместе с
// панелью истории и с записью памятки о цели: без памятки перезапуск вернёт открытую панель на
// «Трек не выбран». Отличие от иконки одно и намеренное: пункт меню не переключает, а открывает —
// «Свойства», которые иногда закрывают окно, были бы ловушкой.
function openVoiceProperties(laneId: number): void {
  trackEditorTargetRef.value = laneId
  trackEditorPanel.open = true
  trackHistoryPanel.open = true
  const lane = gtracks.lanes.value.find((l) => l.id === laneId)
  const filePath = audio.displayFilePath
  if (lane !== undefined && filePath !== null) {
    writeTrackEditorTargetMemo({ filePath, voiceIds: [...lane.voiceIds] })
  }
}

// PI-D7: панель точки открывается вместе с наведением цели — сама по себе она показала бы «точка
// не выбрана», потому что цель ставит только setTarget. Ворота на сгенерированный голос (GT3.7)
// стоят в предикате команды: у меню нет своего места под confirm «сделать редактируемым».
function openPointProperties(point: EditorPointRef): void {
  pointInspectorPanel.open = true
  pointInspector.setTarget(point.laneId, { voiceId: point.voiceId, pointIndex: point.pointIndex })
}

// GT10.28: новая дорожка приписывается в КОНЕЦ стопки, поэтому «добавить» без прокрутки к ней в
// длинном документе неотличимо от «ничего не произошло». Подсветку на 1,8 с не переносим — она
// живёт в локальном состоянии TracksPanel; видимость же — часть самой команды.
function addLaneFromMenu(): void {
  const id = gtracks.addLane()
  void nextTick(() => {
    document.querySelector(`[data-gtrack-lane-wrap="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
}

// ── NP5.2 (NP-D8/NP-D9/NP-D13): «Добавить голос» и «Удалить голос» ─────────────────────────────
//
// Оба жеста ведёт СТРАНИЦА, и у обоих по два входа: тулбар панели дорожек и меню — у первого,
// выпадашка дорожки и меню — у второго. Реализация при этом ОДНА на жест: реестр команд уезжает в
// панель пропом, а её выпадашка адресует голос и отдаёт его сюда emit-ом. Две копии подтверждения
// или два места, кладущих голос в модель, разошлись бы молча — и тише всего там, где цена выше
// всего (перестал спрашивать перед удалением кривой).

/** Открыт ли «Диалог создания голоса». Запрос, а не персистируемая открытость панели, — см. разметку. */
const voiceCreateOpen = ref(false)
/**
 * NP7.10 (NP-D37): засев диалога — `null` для создания, черновик из оригинала для дубля. `shallowRef`
 * нарочно: это готовое значение, которое диалог копирует один раз при открытии, и глубокая
 * реактивность здесь дала бы диалогу чужой прокси вместо данных.
 */
const voiceCreateSeed = shallowRef<VoiceCreateState | null>(null)
/** Разговор, который ведёт диалог: сменился — диалог перемонтируется (см. разметку). */
const voiceCreateKey = computed<string>(() => {
  const origin = voiceCreateSeed.value?.duplicateOf ?? null
  return origin === null ? 'create' : `duplicate-${origin}`
})

/** Открыть диалог: создание (`null`) или дубль (засеянный оригиналом черновик). */
function openVoiceCreate(aSeed: VoiceCreateState | null): void {
  voiceCreateSeed.value = aSeed
  voiceCreateOpen.value = true
}

/** Закрыть — и «Отмена», и после подтверждения: засев уходит вместе с разговором. */
function closeVoiceCreate(): void {
  voiceCreateOpen.value = false
  voiceCreateSeed.value = null
}

/**
 * NP5.2: положить набранный голос в модель.
 *
 * `NEW_VOICE_LANE` (NP-D9) приходит из чистого модуля, а не пишется здесь литералом: значение
 * ждало этого шага именно затем, чтобы существовать в ОДНОМ месте и быть запертым юнитом —
 * умолчание, придуманное композаблом дорожек, стало бы тем, которого никто не может поменять.
 *
 * ПОСЛЕ ДОБАВЛЕНИЯ ДОРОЖКА ПОЛУЧАЕТ ФОКУС. Это не украшение: фокус дорожки и есть правило «текущий
 * голос» (NP-D12), то есть только так только что созданный голос становится адресатом раздела
 * «Голос» — иначе владелец, добавив голос, обнаружил бы, что «Свойства»/«Удалить…» всё ещё
 * относятся к прежнему. Прокрутка — как у «+ дорожка» (GT10.28): дорожка приписывается в КОНЕЦ
 * стопки, и без неё в длинном документе жест неотличим от «ничего не произошло».
 */
function handleVoiceCreate(aSpec: GTrackVoiceSpec): void {
  closeVoiceCreate()
  // pcm-viz PCV-D16: a PCM voice's lane opens in «Клипы» — its NP-D9 base+beat would be empty (PCV-D17).
  const voiceId = gtracks.addVoice(aSpec, newVoiceLaneFor(aSpec))
  if (voiceId === null) return
  revealVoiceLane(voiceId)
}

/**
 * NP5.2/NP5.3: показать дорожку ТОЛЬКО ЧТО ПОЯВИВШЕГОСЯ голоса — фокус плюс прокрутка.
 *
 * Одна функция на оба жеста нарочно: «добавить» и «дублировать» приводят голос одинаково, и второй
 * список тех же двух действий разошёлся бы молча — расходятся ровно такие пары (один жест
 * перестал бы отдавать фокус, и разделы «Голос»/«Точка» продолжали бы адресовать прежний голос).
 *
 * Фокус — не украшение: фокус дорожки И ЕСТЬ правило «текущий голос» (NP-D12), то есть только так
 * новый голос становится адресатом раздела «Голос». Без него владелец, дублировав голос, обнаружил
 * бы, что «Свойства»/«Удалить…» всё ещё относятся к ОРИГИНАЛУ — а у дубликата это опаснее, чем у
 * пустого нового голоса: два голоса выглядят одинаково, и перепутать их нечем.
 *
 * Прокрутка — как у «+ дорожка» (GT10.28): в длинном документе жест иначе неотличим от «ничего не
 * произошло».
 */
function revealVoiceLane(aVoiceId: number): void {
  const laneId = gtracks.lanes.value.find((aLane) => aLane.voiceIds.includes(aVoiceId))?.id ?? null
  if (laneId === null) return
  gtracks.setFocusedLane(laneId)
  void nextTick(() => {
    document.querySelector(`[data-gtrack-lane-wrap="${laneId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
}

/**
 * NP5.3 (NP-D6: «voice-duplicate = voice-add с копией»): дублировать голос.
 *
 * СВОЕЙ КОПИИ ГОЛОСА ЗДЕСЬ НЕТ. Копию делает модель (`GTrackModel.duplicateVoice` через композабл
 * дорожек), и это принципиально: она одна знает, что у копии обязана быть новая идентичность —
 * свой id голоса, свежие id точек (BM-D2) и свежие серийники из СОБСТВЕННОГО счётчика копии
 * (PS-D2). Вторая реализация копирования в разметке отдала бы дубликату чужие идентификаторы, и
 * дельта одного голоса начала бы адресовать точки другого.
 *
 * СТРАНИЦЕ ПРИНАДЛЕЖИТ ТОЛЬКО СЛОВО — имя копии: правило в `duplicateVoiceDescription` (чистое, с
 * юнитом), подпись в локалях. Модель слов не придумывает (NP-D6).
 *
 * NP7.10 (NP-D37, владелец дословно: «При дублировании нужно показать диалог со свойствами голоса
 * чтобы пользователь мог выбрать цвет, название и все остальные свойства, если потребуется»):
 * жест больше не мгновенный. Он открывает ТОТ ЖЕ диалог создания, засеянный оригиналом
 * (`createVoiceDuplicateState`: имя с пометкой по тому же правилу, цвет, Моно/Стерео, тип
 * оригинала), а копию кладёт `handleVoiceDuplicateConfirm` — по «Дублировать» в диалоге. Слово
 * пометки по-прежнему приходит отсюда, форматировщиком.
 *
 * ДОРОЖКА КОПИИ НЕ ЗАДАЁТСЯ — и это НЕ забытый аргумент. Её выбрал ещё NP1.4: копия повторяет
 * дорожку оригинала (её режимы и соло) и встаёт сразу за ней, а голос, не показанный нигде,
 * копируется тоже никуда. Передать сюда `NEW_VOICE_LANE` (NP-D9) значило бы отнять у копии вид
 * оригинала: NP-D9 названо «раскладкой НОВОГО ПРОЕКТА» и ограничено собой же — «только шаблон
 * noname/„Очистить“ и „Добавить голос“», — а дубликат в этом списке не значится.
 *
 * ПОДТВЕРЖДЕНИЯ УДАЛЕНИЯ ЗДЕСЬ НЕТ, в отличие от удаления (NP-D13): дублирование ничего не теряет,
 * и отмена у него есть — шаг `voice-add` в журнале (NP-D6). Диалог NP7.10 — не вопрос «точно ли»,
 * а форма свойств копии; его «Отмена» не делает ничего.
 */
function handleVoiceDuplicate(aVoiceId: number): void {
  // Голос спрашивается у модели ЗАНОВО: id мог прийти из устаревшего снимка (отмена, чужая правка),
  // а имени несуществующего голоса взять неоткуда.
  const source = gtracks.getVoice(aVoiceId)
  if (source === undefined) return
  openVoiceCreate(createVoiceDuplicateState(
    source,
    (aName) => t('audio.voiceDuplicateSuffix', { name: aName }),
  ))
}

/**
 * NP7.10: «Дублировать» в диалоге — сама копия. Оригинал модель берёт ЗАНОВО, в момент
 * подтверждения: пока диалог был открыт, голос мог уйти (отмена, удаление) — тогда `duplicateVoice`
 * вернёт null, и жест не состоится. Выбранное в диалоге (`aSpec.overrides`) едет в ТОТ ЖЕ единственный
 * шаг `voice-add`: одна копия — один Ctrl+Z.
 */
function handleVoiceDuplicateConfirm(aSpec: VoiceDuplicateSpec): void {
  closeVoiceCreate()
  const copyId = gtracks.duplicateVoice(aSpec.voiceId, aSpec.overrides)
  if (copyId === null) return
  revealVoiceLane(copyId)
}

/**
 * NP-D13: удалить голос. ЕДИНСТВЕННОЕ место, где задаётся вопрос, — и у пункта меню «Удалить…», и
 * у «Удалить голос» в выпадашке дорожки путь сюда.
 *
 * ГРАНИЦА ВОПРОСА — `planVoiceRemoval` (чистая, с юнитом): спрашиваем ТОЛЬКО при наличии точек. У
 * голоса с нулём точек (NP5.1 создаёт и такой) терять нечего, и вопрос был бы обрядом.
 *
 * ТОСТА С «ОТМЕНИТЬ» ЗДЕСЬ НЕТ — в отличие от удаления ДОРОЖКИ (GT10.44), у которого пути назад
 * больше нет нигде. Отмена удаления голоса живёт в журнале (шаг voice-remove, NP-D6), и решение
 * называет её прямо: «отмена через журнал». Второй способ вернуть голос означал бы вторую
 * реализацию возврата.
 */
function handleVoiceRemove(aVoiceId: number): void {
  const plan = planVoiceRemoval(gtracks.getVoice(aVoiceId))
  if (plan === null) return
  if (!plan.needsConfirm) {
    gtracks.removeVoice(plan.voiceId)
    return
  }
  $q.dialog({
    title: t('audio.voiceRemove'),
    message: t('audio.voiceRemoveConfirm', { name: plan.name, count: plan.pointCount }),
    ok: { label: t('audio.voiceRemove'), color: 'negative', noCaps: true },
    cancel: { label: t('audio.cancel'), flat: true, noCaps: true },
    persistent: true,
  }).onOk(() => {
    // Голос спрашивается у модели ЗАНОВО: между вопросом и ответом он мог уйти (отмена, чужая
    // правка), и removeVoice на несуществующем id просто вернёт false — но и звать его незачем.
    gtracks.removeVoice(plan.voiceId)
  })
}

const editorCommands = useEditorCommands({
  hasSchedule: () => gtracks.liveSchedule.value !== null,
  // NP3.4: у обеих новых команд адресат — ПРОЕКТ (обе ручки берут его id), и без него они серые.
  hasProject: () => project.currentProject.value !== null,
  canExport: () => canExportCurrentFile.value,
  currentVoiceLaneId: () => currentVoiceLaneId.value,
  // NP5.2 (NP-D12): сам текущий голос — адресат «Удалить…». Тот же computed, что и у заголовка
  // раздела «Голос»; правило живёт в current-voice.ts и запирается юнитом.
  currentVoiceId: () => gtracks.currentVoiceId.value,
  selectedPoint: () => {
    const selected = gtracks.selection.value
    if (selected === null) return null
    return { laneId: selected.laneId, voiceId: selected.voiceId, pointIndex: selected.pointIndex }
  },
  isVoiceLocked: (voiceId) => gtracks.isVoicePreparse(voiceId),
  openFile: openFileDialog,
  openExport: openExportDialog,
  // JF6.4 (owner 2026-08-03): the document's properties — including the cyclic flag, which briefly
  // lived here as a bare menu item until the owner asked for a proper dialog: «Т.к. у нас ещё нет
  // диалога с общими свойствами расписания… нужно создать этот диалог, там и будет этот флажок».
  // The toolbar button right of «Список треков» is the primary way in; this menu entry is the same
  // panel, reachable from the document's own menu.
  // NP3.5: the command it feeds is now «Свойства проекта» in the «Проект» section. The dep keeps
  // its name — it names the PANEL (schedule-props-panel / ScheduleSettingsDialog), whose identity
  // NP-D10 deliberately left alone; only the menu wording changed.
  openScheduleProps: () => { schedulePropsPanel.open = true },
  // NP3.3 (NP-D3): «Новый» — первый пункт раздела «Проект».
  newProject: openProjectNew,
  // NP3.4: обе команды — один вход в стор, и он же вход для диалога NP3.3.
  saveProjectAs: openProjectSaveAs,
  renameProject: openProjectRename,
  // NP5.2: «Добавить голос…» ОТКРЫВАЕТ форму — тот же вход, что у кнопки тулбара (она зовёт эту
  // же команду реестра). «Удалить…» ведёт в общий жест, второй вход в который — выпадашка дорожки.
  addVoice: () => { openVoiceCreate(null) },
  removeVoice: handleVoiceRemove,
  // NP5.3: «Дублировать» — единственный вход в жест (NP-D10 называет его только в меню). С NP7.10
  // он открывает диалог, а копию кладёт `handleVoiceDuplicateConfirm`.
  duplicateVoice: handleVoiceDuplicate,
  openVoiceProps: openVoiceProperties,
  addLane: addLaneFromMenu,
  openPointProps: openPointProperties,
  // NP6.1 (NP-D15): «Добавить после» — третий вход в ОДИН жест (кнопка панели точки и Append
  // таблицы — два других), и все трое зовут один оп слоя дорожек. Своего правила у пункта меню
  // нет: он только называет адрес, который реестр выдал ему из выбранной точки.
  addPointAfter: (aPoint) => { gtracks.addPointAfter(aPoint.voiceId, aPoint.pointIndex, aPoint.laneId) },
  removeSelectedPoint: () => { gtracks.removeSelectedPoint() },
})

// gnauralcity GCY2.2 (GCY-D18, GCY-D7): пункты меню от хоста — форма расширения «пункты меню»
// (`GNAURAL_HOST_MENU_ITEMS_KEY` в `../plugin.ts`). Встают перед «Настройками» и «Выходом»; у MindWave
// их нет, и меню прежнее. Список хоста задан при установке плагина и не меняется.
const hostMenuItems = inject(GNAURAL_HOST_MENU_ITEMS_KEY, [])

// GRL2.4: an installed program writes the detailed trail only when asked to.
const detailedTrail = useDetailedTrail({
  fetchDetailedTrail: () => audioApi.fetchDetailedTrail(),
  putDetailedTrail: (recording) => audioApi.putDetailedTrail(recording),
}, (type, key, path) => {
  $q.notify({ type, message: t(key, { path }), timeout: 15_000, actions: [{ icon: 'close', color: 'white', round: true, dense: true }] })
})
onMounted(() => { void detailedTrail.load() })

// Заголовок окна программы называет проект активной вкладки (владелец 2027-01-02). Играющий в фоне файл его не меняет.
// Ушли со страницы (в MindWave есть другие) — в заголовке снова одно имя продукта.
watch(
  () => windowTitle(audio.activeTab === null ? null : projectBaseName(audio.activeTab.path), t('app.title')),
  setWindowTitle,
  { immediate: true },
)
onBeforeUnmount(() => { setWindowTitle(t('app.title')) })

const menuModel = computed<MenuNode[]>(() => buildMenuModel(
  editorCommands.value,
  {
    file: { labelKey: 'audio.menuFile', icon: 'insert_drive_file' },
    // NP-D10: раздел «Проект». Команды приезжают в РЕЕСТР, а не сюда: заголовок раздела уже на
    // месте, и раздел рендерится, пока у него есть хоть один ребёнок (buildMenuModel). Сегодня их
    // пять — «Новый» (NP3.3), «Сохранить как…»/«Переименовать…» (NP3.4), «Свойства проекта»
    // (NP3.5) и «Добавить голос…» (NP5.2).
    project: { labelKey: 'audio.menuProject', icon: 'folder_special' },
    // NP-D12: без текущего голоса/выбранной точки раздел серый целиком.
    voice: {
      labelKey: currentVoiceName.value === '' ? 'audio.menuVoiceNone' : 'audio.menuVoice',
      icon: 'graphic_eq',
      labelParams: { name: currentVoiceName.value },
      enabled: () => gtracks.currentVoiceId.value !== null,
    },
    point: {
      labelKey: currentPointNumber.value === null ? 'audio.menuPointNone' : 'audio.menuPoint',
      icon: 'scatter_plot',
      labelParams: { number: currentPointNumber.value ?? 0 },
      enabled: () => gtracks.selection.value !== null,
    },
  },
  [
    // MR4.1 (owner 2026-07-15): no Ctrl+P shortcut — that combination belongs to the print dialog.
    { id: 'settings', labelKey: 'audio.openSettings', icon: 'settings', run: goToSettings },
    { id: 'exit', labelKey: 'audio.menuExit', icon: 'logout', run: exitApp, noMru: true },
  ],
  [...hostMenuItems, ...detailedTrail.menuNodes.value],
))

const menuMru = useMenuMru()

// MR3.1: the last-5 used commands, resolved back to their leaf nodes (dropping any stale id).
const menuLeafById = computed(() => collectMenuLeaves(menuModel.value))
const mruNodes = computed<MenuNode[]>(() => resolveMruNodes(menuMru.ids.value, menuLeafById.value))

function invokeMenuCommand(node: MenuNode): void {
  if (node.run === undefined || menuNodeDisabled(node)) {
    return
  }
  node.run()
  if (node.noMru !== true) {
    menuMru.record(node.id)
  }
}

function onMenuSelect(node: MenuNode): void {
  invokeMenuCommand(node)
  menuDropdownRef.value?.hide()
}

async function handleExternalFileOpen(path: string, fileKind: AudioFileKind): Promise<void> {
  // PVF4.2 (F-0036, требование владельца 3): тот же канонический диалог, но АДРЕСАТ выбора может
  // быть другим — ссылка на аудиофайл конкретного голоса. Своей формы под это не заводится
  // (PVF-D6): меняется только куда уходит выбранное. Годность пути решает парсер, отказ виден.
  const pickTarget = audioFilePickTarget().value
  if (pickTarget.kind === 'voice-audio') {
    clearAudioFilePickTarget()
    const { reference, check } = await applyPickedAudioFile(pickTarget.voiceId, path, audio.displayFilePath)
    if (check.kind !== 'resolved') {
      $q.notify({
        type: 'negative',
        timeout: 6000,
        message: check.kind === 'unresolved'
          ? t('audio.trackEditorAudioRefMissing', { value: reference })
          : t('audio.trackEditorAudioRefFailed', { message: check.message }),
      })
    }
    return
  }

  const selectionToken = selectionChangeToken + 1
  selectionChangeToken = selectionToken

  // TE1.1: the XML editor's unsaved-changes gate is gone with the editor itself; the visual
  // editor keeps its own guard (gtracks dirty state), so nothing to ask here before switching.
  // FS2.2 (F-0041): остановка перед переключением была ЗДЕСЬ своей копией — теперь она внутри
  // fileSelection, общей для этого пути и для списка «Текущий файл» (FS-D4).
  fileSelection.selectExternalPath(path, fileKind)

  if (isLocalAudioFileKind(fileKind)) {
    void audio.ensureLocalAudioReady(path, fileKind)
  }
}

function isLocalAudioFileKind(fileKind: AudioFileKind | null): fileKind is Exclude<AudioFileKind, 'gnaural'> {
  return fileKind === 'wav' || fileKind === 'flac'
}

// Opening the Spectrogram view for a selected local audio file that isn't decoded
// yet prepares it (same non-playback decode as selecting from the tree), instead of
// leaving the stale "start playback" message with nothing happening.
// GT2.4: the Треки tab shows the same stack, so it needs the same preparation.
function ensureSpectrogramPrepared(): void {
  // A gnaural needs nothing decoded here: the tab's waveform/spectrum come from the SpectrumCore
  // backend analysis, which TracksPanel opens itself. (GT2.6 used to fetch + decode a single-loop
  // WAV render on every tab open for a client-side buffer nothing displayed; removed 2026-07-15
  // together with that buffer.) Only the schedule is needed, for the gtrack curves.
  if (audio.displayMode === 'gnaural' && audio.displayFilePath !== null) {
    // GT2.2 fix: the gtrack lanes come from the schedule DUMP, which is loaded on file selection —
    // not on tab activation. Ensure it's loaded here too so an already-selected gnaural shows its
    // gtrack curves when the Треки tab is opened (idempotent — no-op if already cached).
    void audio.loadGnauralSchedule(audio.displayFilePath)
    return
  }

  const path = audio.selectedPath
  const kind = audio.selectedFileKind
  if (path === null || !isLocalAudioFileKind(kind)) {
    return
  }

  // GT7.4: рядом стояла ещё проверка `audio.spectrogramBuffer !== null` — она ушла вместе с самим
  // буфером. Повторную загрузку отсекает сам стор: `ensureLocalAudioReady` возвращает true, если
  // этот файл уже загружен. И делает это ТОЧНЕЕ: буфер был привязан к `displayFilePath`, а готовим
  // мы `selectedPath`, — при активном воспроизведении это разные файлы, и старая проверка могла
  // отменить подготовку только что выбранного. Здесь остаётся только защита от гонки: повторный
  // вызов во время загрузки прервал бы её и начал заново.
  if (audio.spectrogramLoading) {
    return
  }

  void audio.ensureLocalAudioReady(path, kind)
}

function fileBasename(aPath: string): string {
  return aPath.split(/[\\/]/u).pop() ?? aPath
}

// editor-tabs ET3.1 (ET-D2): the tab strip's events. Opening goes ONLY through the single file-selection
// point (FS-D4: selecting a file stops the live session and switches); the store's `selectExternalPath`
// is never called from here.
function onTabStripSelect(aTab: EditorTabStripTab): void {
  fileSelection.selectExternalPath(aTab.path, aTab.fileKind)
}

function onTabStripClose(aTab: EditorTabStripTab): void {
  void fileSelection.closeTab(aTab.path)
}

function onTabStripMove(aFrom: number, aTo: number): void {
  audio.moveTab(aFrom, aTo)
}

/**
 * ET3.2 (ET-D15): удаление проекта из Настроек закрывает его вкладку (играющий файл — с остановкой) —
 * общей точкой выбора, но без дописывания и стирания: и то и другое воссоздало бы удалённый проект.
 */
function closeTabOfDeletedProject(aPath: string): Promise<void> {
  return fileSelection.closeTab(aPath, { projectDeleted: true })
}

function buildExportFileName(filePath: string, format: ExportAudioFileKind): string {
  const sourceName = filePath.split(/[\\/]/).pop() ?? filePath
  const sourceExt = sourceName.match(/\.[^.]+$/u)?.[0] ?? ''
  return `${sourceName.slice(0, Math.max(0, sourceName.length - sourceExt.length))}.${format}`
}

const canExportCurrentFile = computed(() => {
  return audio.selectedPath !== null && audio.selectedFileKind === 'gnaural'
})

const spectrogramLoadingLabel = computed(() => {
  // Only local wav/flac decode through the store, so only they can raise this overlay — a gnaural
  // has no client-side buffer (its spectrum is the backend analysis, opened by TracksPanel).
  return t('audio.spectrogramLoading')
})

// PL6.1 (PL-D6, owner: «Автоматически»): раскладка панелей — тоже per-file секция проекта;
// файл без своей раскладки наследует текущую (глобальную).
// UIP-D15: чьи режимы, места и «открыта ли» показывают панели — общие или проекта активной вкладки.
bindPanelsToFileView({ filePath: () => audio.activeTab?.path ?? null, started: programStarted })
bindProjectPanelLayout({ filePath: () => audio.activeTab?.path ?? null })
// new-project NP5.4 (NP-D9): свёрнутость общих блоков — тоже per-file секция проекта
// (`overallGraphs`), а общий ключ localStorage остался умолчанием редактора. Правило «какое из
// трёх значений показать» живёт в `composables/overall-graphs-state.ts`; сюда приходит только
// путь — тем же геттером и рядом с теми же двумя привязками, чтобы источник пути был один.
bindOverallGraphsToProject({ filePath: () => audio.displayFilePath })

function pageStyle(offset: number, height: number) {
  const pageHeight = Math.max(0, height - offset)

  return {
    height: `${pageHeight}px`,
    minHeight: `${pageHeight}px`,
  }
}

// AH7.1 follow-up: append a keyboard combination to a button label, for its tooltip.
function withHotkey(aLabel: string, aCombo: string): string {
  return aCombo === '' ? aLabel : `${aLabel} (${aCombo})`
}

// AH5.2 (audacity-hotkeys, AH-D1/AH-D5): the transport hotkeys of the Треки tab. X stops outright
// where Space only pauses; P is pause/resume only, never a start.
function handleTracksStop(): void {
  // FSC3.2: возврат stopPlayback выброшен НАМЕРЕННО и видимо. Это прямой жест пользователя по
  // кнопке/хоткею: неудачу отправки ему уже показал sendAudioMessage, откатывать здесь нечего, и
  // ничего отложенного этот путь не планирует (в отличие от выбора файла — там F-0043).
  if (audio.canStop) void stopPlayback()
}
function handleTracksPause(): void {
  // ET3.4: пауза принадлежит вкладке играющего файла (кнопка в другой вкладке недоступна).
  if (audio.otherTabPlaying) return
  // То же самое: прямой жест, сообщение об отказе уже выставлено, откатывать нечего.
  if (audio.canPause || audio.canResume) void handlePauseResume()
}
/**
 * Shift+Space / B. The region is armed BEFORE playback starts, so the frame watcher in the store
 * sees it the moment the state turns 'playing'. Playback always begins at the region's start —
 * pressing B is a request to hear that span, not to continue from wherever the playhead sat.
 */
function handleTracksPlayRegion(region: { startSec: number; endSec: number; loop: boolean }): void {
  if (!isLocalAudioFileKind(audio.selectedFileKind)) return
  audio.setPlayRegion(region)
  audio.seekLocalPlayback(region.startSec)
  if (audio.canPause) return // already playing: the new region simply takes over
  startPlayback()
}

// GT2.4: Space from the Треки tab (TracksPanel owns its hotkeys; transport lives here).
// ET3.4 (ET-D3): в вкладке, чей файл не играет, пока играет другая, Пробел — это Пуск (переключение звука).
function handleTracksTogglePlay(): void {
  if (audio.otherTabPlaying) {
    if (canStart.value) startPlayback()
  } else if (audio.canPause || audio.canResume) {
    // FSC3.6 (пропущено при разборе FSC-D4, найдено рецензентом): возврат выброшен видимо. Тот же
    // довод, что и у handleTracksPause — прямой жест пользователя (пробел), отказ отправки уже
    // показан sendAudioMessage, откатывать нечего.
    void handlePauseResume()
  } else if (canStart.value) {
    startPlayback()
  }
}

/**
 * Команды над голосами — ОДНА упорядоченная очередь (voice-command-write-wait VCW3.1, VCW-D5/VCW-D6; F-0143, QA-I117).
 *
 * Команда («Без звука», цвет, соло, «Редактор трека») встаёт в очередь в МОМЕНТ щелчка и уходит из неё, только когда
 * применена (секция проекта записана, дамп обновлён) или снята (файл сменился — плашка VCW-D4; запись секции отказала —
 * плашка ошибки). Пока она в очереди, она — «ждущее» состояние: страница отдаёт его панели (`pendingVoiceState`), и
 * переключатели считаются от «дамп + ждущее» — второй щелчок за время ожидания отменяет первый (владелец 2026-12-15:
 * «Двойной = туда и обратно»).
 *
 * Почему одна очередь, а не прежняя пара «флаг занятости + отложенные» (QF13, VCW1.1). В той паре команда, ждущая сброс
 * хвоста правок (`await saveEdits`), не была нигде записана — ни в очереди, ни во флаге: показать её «ждущей» было не из
 * чего. И порядок не держался: две команды, ждущие один сброс, вставали в очередь в порядке ответов `saveEdits` («занято»
 * отвечает сразу, а запустивший запись — по её концу), то есть второй щелчок мог лечь РАНЬШЕ первого. Здесь порядок —
 * порядок щелчков, и он никогда не переставляется.
 *
 * QF13 (замечание 2 критика QF13), прежний смысл сохранён: команды, пришедшие, пока предыдущая ещё пишется, не
 * выбрасываются, а уходят следом — для того же файла.
 */
const voiceCommandQueue = shallowRef<readonly PendingVoiceCommand[]>([])
/** VCW-D6: ждущее состояние показанного файла — его читает панель дорожек (проп) и снимок «Редактора трека»
 *  (инъекция, TMW-D2/F-0147) поверх дампа. */
const pendingVoiceState = computed(() => pendingVoiceStateOf(voiceCommandQueue.value, audio.displayFilePath))
providePendingVoiceState(pendingVoiceState)

/**
 * VCW-D4 (F-0143, QA-I117): команда над голосом, которую применить уже нельзя — её файл сменился, пока она
 * ждала запись, — к другому файлу не применяется (QF13), но и не пропадает молча: плашка.
 */
function notifyVoiceCommandNotApplied(): void {
  $q.notify({ type: 'warning', message: t('audio.voiceCommandFileChanged') })
}

/** Снять команды чужого файла (VCW-D4): ждущее возвращается к дампу, о снятом говорит плашка. */
function dropForeignVoiceCommandsWithNotice(): void {
  const { kept, dropped } = dropForeignVoiceCommands(voiceCommandQueue.value, audio.displayFilePath)
  if (dropped === 0) return
  voiceCommandQueue.value = kept
  notifyVoiceCommandNotApplied()
}

async function applyScheduleVoiceStatePatches(aPatches: readonly ScheduleVoiceStatePatch[]): Promise<void> {
  const filePath = audio.displayFilePath
  if (audio.displayMode !== 'gnaural' || filePath === null) {
    return
  }
  const normalizedPatches = aPatches.filter((patch) => {
    return patch.hidden !== undefined || patch.muted !== undefined || patch.color !== undefined
  })
  if (normalizedPatches.length === 0) {
    return
  }
  voiceCommandQueue.value = [...voiceCommandQueue.value, { filePath, patches: normalizedPatches }]
  await pumpVoiceCommands()
}

/**
 * Насос очереди: один на страницу (`trackStateBusy` — «насос идёт»; команда, пришедшая в это время, просто встаёт в
 * очередь — её возьмёт следующий круг). Круг: снять чужие (VCW-D4) → дописать хвост правок → записать ВСЁ, что в очереди
 * своего файла, одной схлопнутой пачкой (`collapseVoiceStatePatches`: последнее по голосу и полю — «туда и обратно»
 * не двигает движок и не пишет секцию дважды) → снять записанное → следующий круг.
 */
async function pumpVoiceCommands(): Promise<void> {
  if (trackStateBusy.value) return
  trackStateBusy.value = true
  try {
    for (;;) {
      dropForeignVoiceCommandsWithNotice()
      const batch = voiceCommandQueue.value
      const filePath = audio.displayFilePath
      if (batch.length === 0 || filePath === null) return

      // PW5.6: updating the cached schedule rebuilds the gtrack editor model and would drop unsaved
      // curve edits. Persist them first — the extracted «Список треков» panel no longer saves before
      // muting, so this central guard covers every voice-patch caller.
      //
      // VCW-D2 (F-0143, владелец 2026-12-10: «Команда дожидается конца идущей записи и применяется»): исход
      // сброса решает не его код возврата, а то, что стало ПОСЛЕ него. Код возврата устаревает за время
      // await: 'skip' «занято» (запись идёт — её начал таймер автозаписи) мог смениться легшей записью, а
      // 'deferred' (LWW-D2, F-0136: правка поля открылась, пока запись ждала документ) — тем, что правку уже
      // записали. Поэтому:
      //   • файл сменился — следующий круг снимет команды чужого файла с плашкой (VCW-D4);
      //   • модель всё ещё грязная — правка файла не досталась ('skip' занято, 'deferred', 'conflict', отказ
      //     сети): команды не выбрасываются (QF13) и не идут дальше на устаревшем файле (перестройка модели
      //     уронила бы правку — HELD, ложный конфликт JF1.2, потеря PW5.6), а ждут в очереди — насос снова
      //     заведёт watch(gtracks.dirty) ниже, когда запись легла. Без опроса и бюджета: конец ожидания задаёт
      //     сама запись (её сроки — resilient-request и серия повторов QF1). Об отказе записи говорит плашка
      //     серии повторов — вторая плашка здесь не нужна (VCW-D4);
      //   • иначе — дальше; если сброс при этом бросил (запись легла, отказал шаг после неё — серии повторов
      //     нет), об этом говорит прежнее сообщение, а команды, которым больше ничто не мешает, применяются.
      if (gtracks.dirty.value) {
        let failure: unknown = null
        try {
          await gtracks.saveEdits()
        } catch (error) {
          failure = error
        }
        if (audio.displayFilePath !== filePath) continue
        if (gtracks.dirty.value) return
        if (failure !== null) {
          $q.notify({ type: 'negative', message: failure instanceof Error ? failure.message : t('audio.gtrackSaveFailed') })
        }
        // Пока ждали сброс, в очередь могли встать новые команды — берём очередь заново, со всеми.
        continue
      }

      const patches = collapseVoiceStatePatches(batch.flatMap((command) => command.patches))
      try {
        // project-store PR2.4 (owner req 9): colour/hidden/muted go to the project's voiceState
        // section — the .gnaural file itself is no longer rewritten for view state, so there is no
        // editor-panel mutation guard and no reload-from-disk here anymore.
        const currentSchedule = audio.gnauralSchedule
        await writeVoiceStatePatches(filePath, patches, currentSchedule)
        audio.applyVoiceStateLocally(filePath, patches)

        // Live playback: mute changes are pushed into the running engine. NP2.7 (NP-D24): the order now
        // carries the voice's `<id>` beside the dump index, because the engine plays the composition it
        // LOADED — see liveVoiceMuteItems, where that rule and its lock live.
        const muteItems = liveVoiceMuteItems(currentSchedule?.voices ?? [], patches)
        if (muteItems.length > 0) {
          await audioApi.applyLiveVoiceMute(filePath, muteItems).catch(() => undefined)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : t('audio.scheduleTrackPatchFailed')
        audio.setClientError(message)
        $q.notify({ type: 'negative', message })
      } finally {
        // Записанные — уже в дампе; отказанные — снимаются, и иконка возвращается к дампу (VCW-D6), а не остаётся
        // «оптимистичной». Вставшие за время записи — остаются: их возьмёт следующий круг.
        voiceCommandQueue.value = settleVoiceCommands(voiceCommandQueue.value, batch)
      }
    }
  } finally {
    trackStateBusy.value = false
  }
}

// LWW-D2 (F-0136), VCW-D2 (F-0143): команды, ждущие запись правки (выше), уходят, как только файл догнал модель.
watch(() => gtracks.dirty.value, (aDirty) => {
  if (!aDirty) void pumpVoiceCommands()
})
// VCW-D4: сменился файл (или вкладка) — `dirty` слоя новой вкладки может так и не смениться, и очередь чужого файла
// ждала бы следующей правки, чтобы сказать о себе. Говорит сразу (идёт насос — скажет он, на своём следующем круге).
watch(() => audio.displayFilePath, () => {
  if (!trackStateBusy.value) dropForeignVoiceCommandsWithNotice()
})

async function downloadSelectedAudio(format: ExportAudioFileKind, fileName?: string): Promise<void> {
  const filePath = audio.selectedPath
  if (filePath === null || audio.selectedFileKind !== 'gnaural' || exportingFormat.value !== null) {
    return
  }

  // TE1.1: no XML-editor buffer to flush before export any more (see handleExternalFileOpen).
  exportingFormat.value = format

  try {
    const blob = await audioApi.fetchAudioFileBlob(filePath, undefined, { format })
    const objectUrl = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = fileName !== undefined && fileName.trim() !== '' ? fileName.trim() : buildExportFileName(filePath, format)
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl)
    }, 0)
  } catch (error) {
    // score-levels-wait SLW-D13 (SLW1.6): рендер экспорта остановлен «Остановить всё» — словами интерфейса, кнопка
    // открывает единый диалог. По `cleared` экспорт не повторяется (разовый жест, SLW-D15): владелец повторит сам.
    if (isRenderStoppedError(error)) {
      const message = t('audio.renderStoppedExport')
      audio.setClientError(message)
      $q.notify({
        type: 'negative',
        message,
        actions: [{ label: t('audio.renderStallOpen'), color: 'white', handler: openRenderStallDialog }],
      })
      return
    }
    const message = error instanceof Error ? error.message : t('audio.exportFailed')
    audio.setClientError(message)
    $q.notify({ type: 'negative', message })
  } finally {
    exportingFormat.value = null
  }
}

// MR2.1 (menu-redesign): open the export dialog (Меню → Файл → Экспорт). Prefills the filename from
// the source, gnaural-only (same gate as the old toolbar button).
function openExportDialog(): void {
  const filePath = audio.selectedPath
  if (filePath === null || !canExportCurrentFile.value) {
    return
  }
  exportDialog.format = 'wav'
  exportDialog.fileName = buildExportFileName(filePath, 'wav')
  exportDialog.open = true
}

// Swap the trailing extension of the (possibly user-edited) name when the export type changes.
function swapExportExtension(name: string, format: ExportAudioFileKind): string {
  const ext = name.match(/\.[^.\\/]+$/u)?.[0] ?? ''
  return `${name.slice(0, Math.max(0, name.length - ext.length))}.${format}`
}

watch(() => exportDialog.format, (format) => {
  exportDialog.fileName = swapExportExtension(exportDialog.fileName, format)
})

async function confirmExport(): Promise<void> {
  const fileName = exportDialog.fileName.trim()
  if (fileName === '') {
    return
  }
  const format = exportDialog.format
  exportDialog.open = false
  await downloadSelectedAudio(format, fileName)
}

async function handleScheduleVoiceStatePatch(aPatch: ScheduleVoiceStatePatch): Promise<void> {
  await applyScheduleVoiceStatePatches([aPatch])
}

async function handleScheduleVoiceStateBatch(aPatches: readonly ScheduleVoiceStatePatch[]): Promise<void> {
  await applyScheduleVoiceStatePatches(aPatches)
}

function handleStartStop() {
  if (tabStartStopStops.value) {
    // FSC3.2: выброшено видимо — прямой жест по кнопке «Стоп», отказ уже показан пользователю.
    void stopPlayback()
    return
  }

  startPlayback()
}

function startPlayback() {
  if (audio.selectedPath === null) {
    return
  }

  if (isLocalAudioFileKind(audio.selectedFileKind)) {
    if (audio.remoteTransportState !== 'idle') {
      audio.queueLocalStartAfterRemoteStop(audio.selectedPath)
      // FSC3.2: выброшено видимо, НО ЗДЕСЬ ВОЗВРАТ ОСМЫСЛЕН, и это записано в отчёт как находка
      // проводки. Мы только что поставили локальный запуск в очередь; он ждёт статуса `idle` от
      // движка (audio.ts, maybeStartQueuedLocalPlayback). Если стоп не ушёл, `idle` не придёт
      // никогда, и очередь зависнет молча: пользователь нажал «Пуск», а не случилось ничего.
      // Обработка (снять очередь при неудаче) МЕНЯЕТ наблюдаемое поведение, поэтому вынесена в
      // FSC3.3 — на шаге FSC3.2 поведение не меняется по условию.
      void sendAudioMessage({ type: 'audio_stop' }, t('audio.wsSendFailed'))
      return
    }

    void audio.startLocalPlayback(audio.selectedPath, audio.selectedFileKind)
    return
  }

  audio.cancelPendingLocalStart()
  audio.stopLocalPlayback()
  // ET3.4 (ET-D3, пп. 13 и 14 владельца): старт — с локального плейхеда вкладки, если его ставили (клик по
  // графику, пока транспорт шёл по другому файлу или стоял). Играет другой файл — сервер сам остановит его и
  // запустит этот одним жестом (перезапуск `GnauralSession.start`); Стоп в это окно отменяет перезапуск
  // (F-0042, путь 3).
  const startSec = audio.tabPlayheadFor(audio.selectedPath)
  // FSC3.2: выброшено видимо. Откатывать нечего — оптимистичного состояния этот путь не заводит
  // (в отличие от перемотки, где возврат обрабатывается), а отказ отправки sendAudioMessage уже
  // показал пользователю.
  void sendAudioMessage(
    { type: 'audio_start', filePath: audio.selectedPath, ...(startSec !== null ? { startSec } : {}) },
    t('audio.wsSendFailed'),
  )
}

// GT10.17 (owner req. 66): audio settings open right here (a dialog on the Audio tab) instead of
// navigating to the general Settings page (the audio tab was removed from there).
const settingsDialogOpen = ref(false)
// GT10.45 (owner 2026-07-13): settings dialog is two-pane — a subsystem list on the left drives the
// content on the right. Subsystems: «Кеш» and «Спектрограмма» (SG1.1); the list is set up to grow.
// Владелец 2026-10-22: «Кеш» сваливал в кучу разнородное — разложен по теме на «Проекты», «Журнал
// Undo» и «Аудио-кэш» (одна вкладка GnauralSettingsTab, раздел — её проп `section`).
const settingsSubsystems = [
  { id: 'projects' as const, icon: 'folder', labelKey: 'audio.settingsSubsystemProjects' },
  { id: 'undo' as const, icon: 'history', labelKey: 'audio.settingsSubsystemUndo' },
  { id: 'cache' as const, icon: 'storage', labelKey: 'audio.settingsSubsystemCache' },
  { id: 'spectrogram' as const, icon: 'tune', labelKey: 'audio.settingsSubsystemSpectrogram' },
  // NP3.1 (NP-D16): «Новый проект» — умолчания, из которых собирается новый проект (NP-D23).
  { id: 'new-project' as const, icon: 'note_add', labelKey: 'audio.settingsSubsystemNewProject' },
  // editor-tabs ET5.4 (ET-D28, владелец п. 26): «Внешний вид», подраздел «Вкладки» — режим фоновых вкладок.
  { id: 'appearance' as const, icon: 'palette', labelKey: 'audio.settingsSubsystemAppearance' },
  // ui-profiles UIP3.6 (UIP-D14, владелец 2027-01-02): «Профили» — свой раздел, по-английски Layouts.
  { id: 'profiles' as const, icon: 'dashboard', labelKey: 'audio.settingsSubsystemProfiles' },
]
const settingsSubsystem = ref<(typeof settingsSubsystems)[number]['id']>('projects')
// SG1.1 (SG-D1 rev): the spectrogram subsystem pane, lazy so the 18-field form + preset manager
// stay out of AudioPage's eager chunk until Меню→Настройки opens it.
const SpectrogramSettingsTab = defineAsyncComponent(() => import('../components/SpectrogramSettingsTab.vue'))
// NP3.1: та же причина, что у соседа выше — форма из шести полей не нужна в жадном чанке страницы.
const NewProjectSettingsTab = defineAsyncComponent(() => import('../settings/NewProjectSettingsTab.vue'))
const UiProfilesSection = defineAsyncComponent(() => import('../settings/UiProfilesSection.vue'))
function goToSettings() {
  settingsDialogOpen.value = true
}

onMounted(async () => {
  await nextTick()
  // F-0014 (владелец 2026-08-10: «крестик это самое главное»): нативный крестик, Alt+F4 и системное
  // меню приходят в AppCore как WM_CLOSE, и он теперь НЕ гасит окно сам, а спрашивает страницу этим
  // хуком. Наше дело — дописать незаконченное и ответить вызовом __appcoreExit(). Если хука нет
  // (эта страница не смонтирована — значит и правок нет), AppCore закрывается сразу; если мы не
  // ответим, у него есть свой предохранитель по времени.
  ;(window as unknown as { __appcoreRequestExit?: () => void }).__appcoreRequestExit = () => {
    exitApp()
  }
})

// FSC3.2 (FSC-D4) — ВЫЗОВЫ `audio_subscribe_schedule` / `audio_unsubscribe_schedule` НИЖЕ (три места).
// Они идут ПРЯМО через `wsService.send`, мимо `sendAudioMessage`, то есть у них нет даже
// `setClientError`. Разобраны поимённо; общее для всех — ЧТО ТЕРЯЕТСЯ ПРИ НЕУДАЧЕ и ПОЧЕМУ ЭТО САМО
// ЧИНИТСЯ.
//
// ET1.1 (ET-D23): подписки сокета на сервере НАКАПЛИВАЮТСЯ — путь добавляется `audio_subscribe_schedule`,
// снимается `audio_unsubscribe_schedule`, а `audio_subscribe_schedule` с `filePath: null` снимает ВСЕ.
// editor-tabs ET4.2 (ET-D16): подписок у страницы — столько, за сколькими файлами надо следить:
// за показанным (как раньше) и, пока вкладки держат слой (режимы, кроме «Выгружать»), за файлами ФОНОВЫХ
// вкладок — иначе внешняя правка фонового файла не дошла бы до его слоя: ни молчаливой перезагрузки без
// правок, ни значка конфликта с правками (`scheduleSubscriptionPaths`). Смена режима на «Выгружать» снимает
// подписки фоновых, возврат режима — ставит.
//
// Подписка говорит серверу, за каким .gnaural следить, чтобы прислать `audio_schedule_changed`,
// когда файл поменяли снаружи (JF8.1). Потеря подписки не портит ни расписание, ни звук: теряются
// только уведомления о ВНЕШНЕЙ правке файла. И она восстанавливается сама — наблюдатель за
// `connectionState` ниже подписывается на текущий файл на КАЖДОМ переходе в `connected` (у нового
// сокета подписок нет, отписывать нечего).
//
// ОГОВОРКА, КОТОРУЮ НАДО ЗНАТЬ: самолечение работает, только пока переход в `connected`
// действительно случается. На полуоткрытом сокете (F-0043) `connectionState` навсегда остаётся
// `connected`, `send` возвращает `true`, и подписка теряется молча и навсегда. Чинит это не
// обработка возврата, а признак живости канала — шаг FSC3.2a.
onBeforeUnmount(() => {
  // (1) Отписка при уходе со страницы. ПУТЬ ОЧИСТКИ — ровно случай, для которого в
  // ui/stores/replay.ts заведена пометка `void` (:649, :665, :720): говорить некому, страница
  // уходит, а сервер снимает подписку и сам, когда сокет закроется. `null` = «снять все подписки сокета».
  void wsService.send({ type: 'audio_subscribe_schedule', filePath: null })
  delete (window as unknown as { __appcoreRequestExit?: () => void }).__appcoreRequestExit
})

// Фоновые — только вкладки СО СЛОЕМ (их уже открывали): восстановленная, но не открытая вкладка слоя не
// держит (ET-D6), следить за её файлом незачем — откроется, тогда и подпишется.
const layeredTabs = computed(() => audio.editorTabs.filter((aTab) => mountedLanes.value.some((aLayer) => {
  const path = aLayer.lanes.filePath.value
  return path !== null && isSameProjectPath(path, aTab.path)
})))
const wantedSchedulePaths = computed(() => scheduleSubscriptionPaths(
  audio.selectedFileKind === 'gnaural' ? audio.selectedPath : null,
  layeredTabs.value,
  backgroundTabMode.value,
  isSameProjectPath,
))
watch(wantedSchedulePaths, (wantedNow, wantedBefore) => {
  // (2) Смена подписок при смене файла, вкладок или режима: снять ушедшие пути, добавить новые (ET1.1 —
  // подписка больше не заменяет прежнюю сама). Выброшено видимо: при неудаче сервер продолжит следить за
  // прежним файлом (лишнее уведомление о нём клиенту безвредно), а наблюдатель (3) подпишется заново на
  // следующем подключении. Своего сообщения пользователю здесь нет намеренно — «не доехало уведомление о
  // внешней правке» не тот повод, ради которого стоит закрывать экран красной плашкой поверх работы.
  for (const path of wantedBefore) {
    if (!wantedNow.includes(path)) void wsService.send({ type: 'audio_unsubscribe_schedule', filePath: path })
  }
  for (const path of wantedNow) {
    if (!wantedBefore.includes(path)) void wsService.send({ type: 'audio_subscribe_schedule', filePath: path })
  }
})

watch(() => wsService.connectionState.value, (state) => {
  if (state !== 'connected') return
  // (3) Восстановление подписок после каждого подключения — это и есть тот самый самолечащий путь.
  // Выброшено видимо: сокет только что перешёл в `connected`, отказ здесь возможен лишь в гонке, а
  // следующий переход в `connected` повторит попытку. ET1.1: у свежего сокета подписок нет, поэтому
  // без файла слать нечего (раньше `null` здесь означал «ничего не наблюдать»). ET4.2: подписываемся на
  // все нужные пути — показанный и файлы фоновых вкладок.
  for (const path of wantedSchedulePaths.value) {
    void wsService.send({ type: 'audio_subscribe_schedule', filePath: path })
  }
}, { immediate: true })

// SF8.3: build the spectrum only on an explicit user action -- selecting a file -- NOT on mount
// for a restored selection (no `immediate`, so opening the Audio tab with a pre-selected file
// won't auto-build). TE1.1: the content-tab half of this watch is gone with the «Редактор» tab —
// the player is now the only view, so a file selection is the sole trigger left.
watch(() => audio.selectedPath, () => {
  ensureSpectrogramPrepared()
})
</script>

<style scoped>
/* GT10.17: the audio-settings dialog wrapper (hosts the settings card). The height is FIXED, like
   the width (owner 2026-10-22: the window must not resize when another section is picked on the
   left) — a max-height alone let the card follow each section's own height. */
.audio-page__settings-dialog {
  display: flex;
  flex-direction: column;
  height: 85vh;
  max-height: 85vh;
  max-width: 820px;
  width: 92vw;
}
/* GT10.29/GT10.45: the body (two panes) takes the rest of the fixed height and scrolls inside;
   header (X) and footer (Close) stay visible. */
.audio-page__settings-dialog-body {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}
.audio-page__settings-nav {
  flex: 0 0 200px;
  overflow: auto;
  padding: 4px 0;
}
.audio-page__settings-nav--active {
  background: rgba(25, 118, 210, 0.12);
  color: var(--q-primary);
  font-weight: 600;
}
/* ET5.5 (ET-D29): колонка — раздел со списком (`gnaural-settings-tab--fill`) занимает ровно её высоту и
   прокручивает список сам; прочие разделы, выше панели, прокручиваются панелью, как было. */
.audio-page__settings-content {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  overflow: auto;
  padding: 4px 8px;
}

.audio-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

/* FB4.1 (FB-D12): form-wide classic menu bar above the sidebar + content. */
.audio-page__menubar {
  flex: 0 0 auto;
  padding: 2px 6px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.25);
}

/* PL2.3 (panel-layout-tree): the PanelDock root — row/column direction now lives inside the
   recursive tree renderer, not on this wrapper. */
.audio-page__dock-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.audio-page__inner {
  box-sizing: border-box;
  display: flex;
  flex: 1 1 auto;
  gap: 5px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 0;
}

.audio-page__load-dialog {
  border-radius: 8px;
  min-width: 320px;
  overflow: hidden;
}

/* SF10.1: common header above the whole spectrogram stack (all control buttons here). */
.audio-page__spectrogram-header {
  align-items: center;
  color: #94a3b8;
  display: flex;
  gap: 4px;
  padding: 0 4px 4px;
}

/* SF26: minimap gear (settings) overlaid in the top-right corner. */
.audio-page__minimap-wrap {
  position: relative;
}

.audio-page__minimap-gear {
  color: #cbd5e1;
  opacity: 0.7;
  position: absolute;
  right: 4px;
  top: 2px;
  z-index: 3;
}

.audio-page__minimap-gear:hover {
  opacity: 1;
}

.audio-page__minimap-dialog {
  min-width: 300px;
}

/* SF22: waveform tracks above the spectrogram. */
.audio-page__waveform-stack {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-bottom: 2px;
}

/* SF23.2: waveform style popover (colour + overlay opacity). */
/* SF28.3: the track currently being dragged for reorder. */
.audio-page__track--dragging {
  opacity: 0.6;
  outline: 2px dashed rgba(103, 232, 249, 0.7);
  outline-offset: -2px;
}

.audio-page__wf-color {
  background: none;
  border: none;
  cursor: pointer;
  height: 26px;
  padding: 0;
  width: 40px;
}

/* SF9.2: 2px mutual-resize divider between adjacent spectrogram tracks (SF-D19). */
.audio-page__spectrogram-divider {
  background: rgba(148, 163, 184, 0.35);
  cursor: ns-resize;
  flex: 0 0 auto;
  height: 2px;
  touch-action: none;
  width: 100%;
}

.audio-page__spectrogram-divider:hover {
  background: rgba(148, 163, 184, 0.7);
}

/* SF9.3: bottom handle below the last track — uniform resize of all tracks (SF-D20). */
/* SF26: the bottom resize handle matches the between-tracks divider (same 2px thickness + look). */
.audio-page__spectrogram-bottom-handle {
  background: rgba(148, 163, 184, 0.35);
  cursor: ns-resize;
  flex: 0 0 auto;
  height: 2px;
  touch-action: none;
  width: 100%;
}

.audio-page__spectrogram-bottom-handle:hover {
  background: rgba(148, 163, 184, 0.4);
}

.audio-page__content {
  flex: 1 1 auto;
  min-width: 0;
}

.audio-page__card {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.audio-page__content-card {
  min-height: 0;
}

.audio-page__output-section {
  flex: 1 1 auto;
  min-height: 0;
}

.audio-page__output-section {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 16px;
}

.audio-page__output-section--spectrogram {
  overflow: auto;
  position: relative;
}

.audio-page__meta-strip {
  align-items: center;
  display: flex;
  flex: 1 1 auto;
  gap: 12px;
  margin-left: auto;
  min-width: 0;
  overflow: hidden;
  justify-content: flex-end;
}

.audio-page__meta-cell {
  min-width: 0;
}

.audio-page__meta-cell--file {
  flex: 1 1 min(42vw, 560px);
  max-width: min(42vw, 560px);
}

.audio-page__meta-cell--metric {
  flex: 0 0 84px;
  overflow: hidden;
}

.audio-page__meta-cell--right {
  text-align: right;
}

.audio-page__meta-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.audio-page__meta-value {
  white-space: nowrap;
}

.audio-page__meta-value--file {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* SF20: recent-files quick-pick dropdown in the meta strip. */
.audio-page__file-dropdown {
  margin-left: -8px;
  max-width: 100%;
}

.audio-page__recent-list {
  max-width: 520px;
  min-width: 240px;
}

.audio-page__panels {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
}

.audio-page__panel {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}

.audio-page__panel--player {
  overflow: hidden;
}

.audio-page__player-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}

.audio-page__empty {
  align-items: center;
  display: flex;
  height: 100%;
  justify-content: center;
  min-height: 120px;
  text-align: center;
}

.audio-page__async-placeholder {
  align-items: center;
  display: flex;
  height: 100%;
  justify-content: center;
  min-height: 160px;
}

.audio-page__output {
  background: #111827;
  border-radius: 8px;
  color: #e5e7eb;
  font-family: Consolas, 'Courier New', monospace;
  font-size: 12px;
  margin: 0;
  min-height: 100%;
  overflow: auto;
  padding: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

@media (max-width: 960px) {
  .audio-page__inner {
    flex-direction: column;
    padding: 0;
  }

  .audio-page__meta-strip {
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .audio-page__meta-cell--metric {
    flex-basis: 78px;
  }
}

@media (max-width: 1180px) {
  .audio-page__meta-strip {
    justify-content: flex-end;
    padding: 0 16px 8px;
    width: 100%;
  }

  .audio-page__meta-cell--file {
    flex-basis: min(100%, 440px);
    max-width: min(100%, 440px);
  }
}
</style>