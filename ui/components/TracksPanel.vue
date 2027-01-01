<template>
  <!-- VF1.2: стабильный хук пробы для ВРЕМЕННÓГО ОКНА панели. Окно живёт в объекте
       spectrogramShared (свой у этой панели, GT-D10), рисуется на канве и в DOM не
       отражается никак — иначе замок на «вьюпорт доехал / вьюпорт не дёрнулся» пришлось бы
       писать по пикселям канвы. Формат: «full» (окно не зумировано) либо «start:end» в
       секундах с тремя знаками.
       NP7.7: рядом — длина ЗВУКА, секунды с тремя знаками. До NP-D31 проба читала её из поля
       длительности строки состояния, а теперь там длина расписания; окно после выхода из Free Hand
       встаёт на большую из двух (drawnEndSec), и без этого хука её верхнюю границу мерить нечем. -->
  <div
    ref="rootEl"
    class="audio-page__output-section audio-page__output-section--spectrogram"
    :data-tab-panel-active="active ? 'true' : 'false'"
    :data-time-view="timeViewHook"
    :data-audio-sec="spectrogramDuration.toFixed(3)"
  >
    <!-- GT2.6 fix: a spectrum error (e.g. a huge WAV that won't decode) is a non-blocking notice —
         the gtrack lanes still render from the schedule below it. -->
    <q-banner v-if="audio.spectrogramError !== null" dense rounded class="bg-orange-1 text-orange-10 q-mb-md">
      {{ audio.spectrogramError }}
    </q-banner>
    <!-- GT2.7: schedule (dump) problems were previously invisible here — the gtrack lanes silently
         didn't appear. Surface them so a failed/slow dump is obvious. -->
    <q-banner
      v-if="panelMode === 'gnaural' && audio.gnauralScheduleError !== null"
      dense rounded class="bg-orange-1 text-orange-10 q-mb-md"
    >
      {{ audio.gnauralScheduleError }}
    </q-banner>
    <!-- SF10.1: common header above the whole stack; all buttons here (once).
         SB2.6 (feedback #1): the header lives ABOVE the scroll region as its own flex row, so the
         tracks scrollbar runs only alongside the lanes and never past the header (no longer sticky). -->
    <div v-if="showGtracks || hasSpectrogramData" class="audio-page__spectrogram-header">
          <!-- GT2.4: transport controls come from AudioPage (same pattern as GnauralScheduleView).
               Owner 2026-07-15: they render as icon buttons here, inline to the left of the zoom
               controls, in the style of the other toolbar icons. -->
          <!-- AH7.1 follow-up: the transport buttons live in AudioPage, but the key that drives them
               is declared in THIS component's command table — hand the combo down as a slot prop so
               their tooltips cannot drift from the binding. -->
          <!-- PW5.3: «Список треков» toggle — always visible (incl. wav/flac).
               Owner 2026-11-05: «Она должна быть самой левой в этом ряду — перед иконкой стоп» —
               the FIRST button of the toolbar, before the transport slot (start/stop, pause). -->
          <q-btn
            dense flat round size="sm"
            icon="queue_music"
            :color="tracksListPanel.open ? 'primary' : undefined"
            :aria-label="t('audio.tracksListPanel')"
            :aria-expanded="tracksListPanel.open"
            @click="tracksListPanel.open = !tracksListPanel.open"
          >
            <app-tooltip>{{ t('audio.tracksListPanel') }}</app-tooltip>
          </q-btn>
          <slot name="toolbar" :hotkeys="toolbarHotkeys" />
          <!-- Owner 2026-07-15: the zoom/fit trio had aria-labels but no visible hint. Same i18n keys
               so the two can't drift apart. Note they are :disable-gated, and a tooltip cannot show on
               a disabled button (Quasar sets the native disabled attribute, which suppresses the hover
               events) — fine here, since the hint names the action rather than explaining the block. -->
          <q-btn dense flat round size="sm" icon="zoom_in" :disable="!spectrogramHasView" :aria-label="t('audio.spectrogramZoomIn')" @click="spectrogramZoomIn">
            <app-tooltip>{{ withHotkey(t('audio.spectrogramZoomIn'), 'zoomIn') }}</app-tooltip>
          </q-btn>
          <q-btn dense flat round size="sm" icon="zoom_out" :disable="!spectrogramHasView" :aria-label="t('audio.spectrogramZoomOut')" @click="spectrogramZoomOut">
            <app-tooltip>{{ withHotkey(t('audio.spectrogramZoomOut'), 'zoomOut') }}</app-tooltip>
          </q-btn>
          <q-btn dense flat round size="sm" icon="fit_screen" :disable="!spectrogramHasView || spectrogramIsFull" :aria-label="t('audio.spectrogramFit')" @click="spectrogramFit">
            <app-tooltip>{{ withHotkey(t('audio.spectrogramFit'), 'fitToWidth') }}</app-tooltip>
          </q-btn>
          <q-space />
          <!-- SF28.5: hidden-tracks dropdown, just left of the view-mode dropdown.
               lane-panel LNP2.3 (LNP-D6, LNP-D13; владелец п. 5.1 «по умолчанию off», п. 8 «вместе с панелью»): рисуется
               только при настройке «Внешний вид → Дорожки → Выпадашка «Скрытые» в тулбаре»; скрытые дорожки и общие
               графики всегда возвращаются из строк панели «Дорожки». -->
          <q-btn-dropdown
            v-if="hiddenLanesToolbarDropdown && hiddenTrackList.length > 0"
            dense flat no-caps size="sm"
            icon="visibility_off"
            :label="`${t('audio.hiddenTracks')} (${hiddenTrackList.length})`"
            :aria-label="t('audio.hiddenTracks')"
          >
            <q-list dense style="min-width: 190px">
              <q-item
                v-for="h in hiddenTrackList"
                :key="h.key"
                clickable
                v-close-popup
                @click="h.restore()"
              >
                <q-item-section avatar style="min-width: 26px">
                  <q-icon name="visibility" size="18px" />
                </q-item-section>
                <q-item-section>{{ h.label }}</q-item-section>
                <app-tooltip>{{ t('audio.trackShow') }}</app-tooltip>
              </q-item>
            </q-list>
          </q-btn-dropdown>
          <!-- viewmode-graph-header (VH-D1): the Audacity-style view-mode dropdown was REMOVED from
               this toolbar; it now lives icon-only in each overall graph header, before the gear
               (see <view-mode-dropdown> in the waveform / spectrogram headers below). -->
          <!-- GT9.2 (owner req. 42): schedule problems (lint) badge — count + severity colour. -->
          <q-btn
            v-if="panelMode === 'gnaural' && diagnosticsBadgeCount > 0"
            dense flat round size="sm"
            icon="report_problem"
            :color="diagnosticsBadgeColor"
            :aria-label="t('audio.gtrackProblems')"
            @click="lintProblemsPanel.open = !lintProblemsPanel.open"
          >
            <q-badge floating rounded :color="diagnosticsBadgeColor" text-color="dark">
              {{ diagnosticsBadgeCount }}
            </q-badge>
            <app-tooltip>{{ t('audio.gtrackProblems') }}</app-tooltip>
          </q-btn>
          <!-- new-project NP5.2 (владелец п.11: «Кнопка "Добавить голос" в тулбаре»; NP-D10:
               «тулбар-кнопки НОВЫХ команд читают реестр»). Стоит ЛЕВЕЕ «+ дорожка» — в том же
               порядке, в каком идут разделы меню: сперва голос, потом его дорожка.
               ЧИТАЕТ РЕЕСТР ПО-НАСТОЯЩЕМУ: и годность (`enabled()`), и действие (`run()`) берутся
               у команды `project.addVoice`, которую страница подаёт сюда объявленным пропом
               `commands`. Своего обработчика у кнопки нет — иначе «тот же пункт меню» держался бы
               на совпадении двух реализаций (ровно то, за что заплатил VSF4.1).
               ПОДПИСЬ — ТОТ ЖЕ КЛЮЧ, что у пункта меню (приём NP3.5): три надписи (label,
               aria-label и подсказка) и все три из него, чтобы кнопка и меню не могли разойтись
               в словах. Многоточие в подписи честное: кнопка открывает диалог, а не создаёт голос.
               `v-if` по типу документа — как у соседей (у wav/flac расписания нет вовсе), а
               `:disable` — слово самого реестра о том же. -->
          <q-btn
            v-if="panelMode === 'gnaural' && addVoiceCommand !== null"
            dense flat no-caps size="sm"
            icon="person_add"
            :label="t('audio.menuProjectAddVoice')"
            :aria-label="t('audio.menuProjectAddVoice')"
            :disable="!addVoiceCommand.enabled()"
            @click="addVoiceCommand.run()"
          >
            <app-tooltip>{{ t('audio.menuProjectAddVoice') }}</app-tooltip>
          </q-btn>
          <!-- GT2.2: add a gtrack editor lane (only for a gnaural file). -->
          <q-btn
            v-if="panelMode === 'gnaural'"
            dense flat no-caps size="sm"
            icon="add"
            :label="t('audio.gtrackAddLane')"
            :aria-label="t('audio.gtrackAddLane')"
            @click="onAddLane"
          >
            <app-tooltip>{{ t('audio.gtrackAddLane') }}</app-tooltip>
          </q-btn>
          <!-- new-project NP6.2 (NP-D14; владелец п.4: «нужна соответствующая кнопка в тулбаре»,
               п.12: «кнопка-тоггл в тулбаре + хоткей, Esc выключает»): режим Free Hand.
               ТОГГЛ, А НЕ КОМАНДА РЕЕСТРА, и потому не через `commands`: реестр строит МЕНЮ
               (buildMenuModel разносит команды по разделам Файл/Проект/Голос/Точка), а раздела для
               режима рисования там нет — и `run()` реестра нажимается один раз, тогда как эта
               кнопка обязана и включать, и выключать. `:color` + `aria-expanded` — те же, что у
               соседних тоггл-кнопок панелей, чтобы состояние читалось одинаково везде.
               ПОДСКАЗКА НЕСЁТ ДВЕ ВЕЩИ: имя с клавишей (`withHotkey` читает саму таблицу хоткеев,
               так что переназначение переподпишет кнопку) и уточнение про подавленный `seek` —
               открытый вопрос плана, ответ на который обязан звучать и здесь, и в статус-строке.
               Строка уточнения ОДНА на оба места: две разошлись бы. -->
          <q-btn
            v-if="panelMode === 'gnaural'"
            dense flat round size="sm"
            icon="draw"
            :color="freeHand ? 'primary' : undefined"
            :aria-label="t('audio.freeHand')"
            :aria-expanded="freeHand"
            @click="setFreeHand(!freeHand)"
          >
            <app-tooltip>
              {{ withHotkey(t('audio.freeHand'), 'freeHand') }}<br>{{ t('audio.freeHandHint') }}
            </app-tooltip>
          </q-btn>
          <!-- JF1.3 (JF-D3): the Save button and its dirty highlight are GONE — the file follows the
               journal (write-through, JF1.1), so there is nothing for the user to persist by hand. -->
          <!-- GT11.14 (owner 2026-07-15): the Select/Add/Delete tool switcher was REMOVED — it
               duplicated gestures already available: Select = the default (plain drag moves a vertex),
               Add = Ctrl+click a curve, Delete = the Delete/Backspace hotkey on the selection. -->
          <!-- SF27: waveform colour/scale moved to a per-track gear (see each track). -->
          <!-- PI2.3 (point-inspector-panel): «Параметры точки» toggle — the AudioPage-hosted @panel.
               PI-D7: user-controlled open, decoupled from the selection; only in the gnaural editor. -->
          <q-btn
            v-if="panelMode === 'gnaural'"
            dense flat round size="sm"
            icon="adjust"
            :color="pointInspectorPanel.open ? 'primary' : undefined"
            :aria-label="t('audio.gtrackPointDialog')"
            :aria-expanded="pointInspectorPanel.open"
            @click="pointInspectorPanel.open = !pointInspectorPanel.open"
          >
            <app-tooltip>{{ t('audio.gtrackPointDialog') }}</app-tooltip>
          </q-btn>
          <!-- UG3.1 (undo-global-journal): «Журнал операций» toggle — the AudioPage-hosted @panel
               with the undo action log (two-step rollback). Only meaningful for a gnaural editor. -->
          <q-btn
            v-if="panelMode === 'gnaural'"
            dense flat round size="sm"
            icon="history"
            :color="undoJournalPanel.open ? 'primary' : undefined"
            :aria-label="t('audio.undoJournalPanel')"
            :aria-expanded="undoJournalPanel.open"
            @click="undoJournalPanel.open = !undoJournalPanel.open"
          >
            <app-tooltip>{{ t('audio.undoJournalPanel') }}</app-tooltip>
          </q-btn>
          <!-- JF6.4 (owner 2026-08-03): the document's properties — RIGHT of «Список треков», by the
               owner's placement (owner 2026-11-05 moved «Список треков» to the left, next to the
               transport; this button stays on the right, so «правее» still holds). Only meaningful for a gnaural schedule, like the journal toggle.
               NP3.5 (NP-D10 «кнопка тулбара — та же команда»): the LABEL now comes from the same
               key as the menu item («Свойства проекта»), but the click stays a TOGGLE rather than
               becoming a call into the command registry. Two reasons, both load-bearing: the
               command OPENS (`open = true`), while this button opens AND closes — routing it
               through the registry would silently take away the second click, which `:color` and
               `aria-expanded` here promise. And the registry is assembled in AudioPage out of
               page-level deps (openFile/canExport/selectedPoint/…) that this component does not
               have and cannot be handed through the panel teleport without a declared prop
               contract (F-0039/F-0051). «Та же команда» still holds where it matters: both entry
               points address the ONE module singleton useSchedulePropsPanelState() — one panel,
               one state, one label. -->
          <q-btn
            v-if="panelMode === 'gnaural'"
            dense flat round size="sm"
            icon="tune"
            :color="schedulePropsPanel.open ? 'primary' : undefined"
            :aria-label="t('audio.projectPropsTitle')"
            :aria-expanded="schedulePropsPanel.open"
            @click="schedulePropsPanel.open = !schedulePropsPanel.open"
          >
            <app-tooltip>{{ t('audio.projectPropsTitle') }}</app-tooltip>
          </q-btn>
          <!-- AH7.1 (audacity-hotkeys, AH-D12, owner 2026-07-29): keyboard-shortcut help — RIGHTMOST
               in the toolbar. The list is GENERATED from the command table, so a binding can never be
               in the editor but missing from the help. Ctrl+/ opens the same menu. -->
          <q-btn
            dense flat round size="sm"
            icon="help_outline"
            :color="hotkeyHelpOpen ? 'primary' : undefined"
            :aria-label="t('audio.hotkeyHelpTitle')"
            :aria-expanded="hotkeyHelpOpen"
            @click="hotkeyHelpOpen = !hotkeyHelpOpen"
          >
            <app-tooltip>{{ withHotkey(t('audio.hotkeyHelpTitle'), 'showHotkeyHelp') }}</app-tooltip>
            <!-- owner 2026-07-29: centre the help over the TRACK STACK rather than hanging it off
                 the toolbar button — the list is tall enough that a corner-anchored popup covered
                 the editor lopsidedly. `target` moves only the POSITIONING to the scroll area;
                 `no-parent-event` keeps that area from opening the menu itself, so the button (and
                 Ctrl+/) stay the only way in, both through hotkeyHelpOpen. -->
            <q-menu
              v-model="hotkeyHelpOpen"
              target=".tracks-panel__scroll"
              no-parent-event
              anchor="center middle"
              self="center middle"
            >
              <div class="tracks-panel__hotkey-help">
                <!-- owner 2026-07-29: a toolbar with a close button, same shape as the settings
                     dialogs' header in this file (caption + q-space + close). It sits OUTSIDE the
                     scrolling body, so it stays put once the list outgrows the panel. -->
                <div class="tracks-panel__hotkey-help-toolbar row items-center no-wrap">
                  <div class="tracks-panel__hotkey-help-title">{{ t('audio.hotkeyHelpTitle') }}</div>
                  <q-space />
                  <q-btn icon="close" flat round dense size="sm" v-close-popup :aria-label="t('audio.close')">
                    <app-tooltip>{{ t('audio.close') }}</app-tooltip>
                  </q-btn>
                </div>
                <div class="tracks-panel__hotkey-help-body">
                  <div v-for="section in hotkeyHelp" :key="section.group" class="tracks-panel__hotkey-help-group">
                    <div class="tracks-panel__hotkey-help-group-title">{{ section.title }}</div>
                    <div v-for="row in section.rows" :key="row.id" class="tracks-panel__hotkey-help-row">
                      <kbd class="tracks-panel__hotkey-help-combo">{{ row.combo }}</kbd>
                      <span class="tracks-panel__hotkey-help-text">
                        {{ row.title }}<span v-if="row.alwaysActive" class="tracks-panel__hotkey-help-mark">*</span>
                      </span>
                    </div>
                  </div>
                  <div class="tracks-panel__hotkey-help-note">
                    <div>{{ t('audio.hotkeyHelpNoteFields') }}</div>
                    <div>{{ t('audio.hotkeyHelpNoteLayout') }}</div>
                  </div>
                </div>
              </div>
            </q-menu>
          </q-btn>
    </div>

    <!-- SB2.1 (status-bar plan, req 1): the tracks stack scrolls INSIDE this region; the status bar
         below it stays pinned (always visible). Root is overflow:hidden; this div is the scroller. -->
    <div class="tracks-panel__scroll">
    <div v-if="showGtracks || hasSpectrogramData || scoreVisible || voiceLevelsVisible || stereoMapVisible" class="row no-wrap items-start" style="gap: 16px;">
      <div class="col column" style="min-width: 0;">
        <!-- graph-dragbars GD2.1 (GD-D3): ONE loop over the BLOCKS of the stack — the gtrack lanes
             and the two overall stacks — in whatever order the model resolves. The template used to
             spell that order out (all lanes, then the wave group, then the spectrum group); now it
             only says what each kind of block looks like. Order is DOM order on purpose: the
             keyboard traversal (focusStops), the uitest probes and a screen reader all read the DOM,
             and a CSS `order` would have moved the pixels out from under all three.
             Each lane keeps its own .audio-page__gtrack-stack wrapper — see the --lane-block rule
             for the 1px seam that used to come from the single shared stack's `gap`. -->
        <!-- GT2.2: gtrack editor lanes (schedule curves) above the waveform + spectrum.
             NOTE: MUST be PascalCase. Kebab <gtrack-view> resolves to "GtrackView" (lowercase t)
             and silently fails against the GTrackView import (kebab of GTrackView is g-track-view)
             — the lanes never rendered because of exactly this. -->
        <template v-for="block in renderBlocks" :key="block.id">
          <div
            v-if="block.kind === 'lane'"
            class="audio-page__gtrack-stack tracks-panel__lane-block"
            :data-block-id="block.id"
          >
            <!-- GT11.5 (owner 2026-07-14): per-track header bar — track-colour stripe on the left,
                 a Fold/Unfold toggle, and the wave name(s). Folding collapses this track's graphs
                 (curve + solo wave/spectrum sub-lanes) to just this bar. -->
            <!-- AH2.1 (audacity-hotkeys, AH-D3): the FOCUSED stop is what the keyboard addresses.
                 Clicking the header (or any of the lane's graphs, below) moves the focus there, so
                 the keys never act on a lane the user isn't looking at. -->
            <!-- SI1.1 (SI-D4, owner 2026-09-04): the bar is a DROP target for the reorder drag under
                 its own attribute, not `data-gtrack-lane`. That one stays 1:1 with the graphs — the
                 uitest probes count it to count lanes and reach for the canvas inside it, so a second
                 element per lane carrying it would double their counts and hand them a bar with no
                 canvas. Needed because the bar is visible while the lane is FOLDED, where there is no
                 graph to drop on at all. -->
            <div
              class="tracks-panel__gtrack-header"
              :class="{
                'tracks-panel__gtrack-header--focused': focusedStop === laneFocusStop(block.lane.id),
                'audio-page__track--dragging': blockDragging === block.id,
              }"
              :data-focus-stop="laneFocusStop(block.lane.id)"
              :data-gtrack-lane-bar="block.lane.id"
              @pointerdown="gtracks.setFocusedLane(block.lane.id)"
            >
              <!-- SI1.1 (SI-D4): the track-colour stripe IS the reorder grip now — wider, with three
                   raised dots; the six-dot `drag_indicator` icon left the graph's side column. NO
                   `.stop` on the pointerdown: the event must keep bubbling to the bar's own handler
                   so grabbing the stripe focuses the lane like any other click on the bar (AH2.1).
                   onGtrackGripDown does the preventDefault itself. -->
              <span
                class="tracks-panel__gtrack-header-stripe tracks-panel__gtrack-header-stripe--grip"
                :style="{ background: laneHeaderColor(block.lane) }"
                :aria-label="t('audio.gtrackReorder')"
                @pointerdown="onGtrackGripDown(block.lane.id, $event)"
              >
                <app-tooltip>{{ t('audio.gtrackReorder') }}</app-tooltip>
              </span>
              <!-- SI2.1 (SI-D3/SI-D6, owner 2026-09-04 req 3.2: «Mute переезжает в трекбар левее от
                   тоггл кнопки трека»): mute moved here from the graph's left column (BK8a). It reads
                   and writes the lane's OWN laneMuted/onToggleLaneMuted — the very pair the column
                   used through the props — so there is no second copy of the state to drift (R4).
                   Same chip as the bars' other actions (LS4.3), not the plain chevron look: this is a
                   button, the chevron is a disclosure triangle. -->
              <q-btn
                dense flat size="xs"
                class="tracks-panel__gtrack-header-act"
                :icon="laneMuted(block.lane) ? 'volume_off' : 'volume_up'"
                :color="laneMuted(block.lane) ? 'grey-7' : undefined"
                :aria-label="laneMuted(block.lane) ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute')"
                @click="onToggleLaneMuted(block.lane)"
              >
                <app-tooltip>{{ laneMuted(block.lane) ? t('audio.scheduleTrackUnmute') : t('audio.scheduleTrackMute') }}</app-tooltip>
              </q-btn>
              <q-btn
                dense flat round size="xs"
                class="tracks-panel__gtrack-fold"
                :icon="block.lane.folded ? 'chevron_right' : 'expand_more'"
                :aria-label="block.lane.folded ? t('audio.gtrackUnfold') : t('audio.gtrackFold')"
                @click="gtracks.toggleLaneFolded(block.lane.id)"
              >
                <app-tooltip>{{ block.lane.folded ? t('audio.gtrackUnfold') : t('audio.gtrackFold') }}</app-tooltip>
              </q-btn>
              <!-- lane-solo-eye LS4.2 (owner 2026-08-14, req 1): the GT11.8/GT11.11 hidden-graphs
                   eye that used to sit here is GONE. Its job — bringing a hidden solo sub-graph
                   back — belongs to the «Отображать графики» checkbox in the eye's dropdown now. -->
              <!-- JF3.4 (JF-D11): the TE4.5 warning icon is gone — with capture removed (JF3.1)
                   there are no unapplied editor changes to warn about. -->
              <!-- Now that the bar can no longer stretch to fit (see .audio-page__gtrack-stack), a
                   long voice list really is cut off, so the full one has to stay reachable. Native
                   `title`, not <app-tooltip>: this is a reveal of TRUNCATED text, the third standing
                   exception in AGENTS.md — the browser shows it only when the text is actually
                   clipped, whereas a tooltip would pop up on every pass over the bar. Same pattern as
                   the track cards in GnauralScheduleView. -->
              <!-- lane-panel LNP3.1 (LNP-D7, владелец пп. 5.2, 6): клик по имени выбирает дорожку в панели «Дорожки» и, по
                   настройке «Клик по имени дорожки открывает панель» (умолчание вкл), открывает закрытую панель; выключено —
                   только выбор (открытая панель переключается). Тяга — за цветную полосу слева (SI1.1), имя её не задевает. -->
              <span
                class="tracks-panel__gtrack-header-title tracks-panel__gtrack-header-title--lane"
                :style="laneTitleStyle(block.lane)"
                :title="gtrackLaneLabel(block.lane)"
                @click="onLaneNameClick(block.lane.id)"
              >{{ gtrackLaneLabel(block.lane) }}</span>
              <!-- VS1.1 (owner req. 1): the settings gear moved here from the graph overlay
                   (GTrackView) — the title's flex:1 pushes it to the right edge, matching the
                   wave/spectrum group-header gears (WS1.2/SG3.2a). PM2.1 (owner 2026-07-23): the
                   point-edit-mode toggle that used to sit next to it is gone — the graph is always
                   editable (Ctrl-drag a vertex, Ctrl/Shift-click to multi-select). -->
              <!-- TE2.1 (track-editor, owner req. 3): the per-track source editor opens from the
                   track's own bar, next to the gear (TE-D2). One panel instance, retargeted here. -->
              <q-btn
                dense flat size="xs"
                class="tracks-panel__gtrack-header-gear"
                icon="edit_note"
                :color="trackEditorPanel.open && trackEditorTarget === block.lane.id ? 'primary' : undefined"
                :aria-label="t('audio.trackEditorTitle')"
                @click="openTrackEditor(block.lane.id)"
              >
                <app-tooltip>{{ t('audio.trackEditorTitle') }}</app-tooltip>
              </q-btn>
              <!-- lane-panel LNP3.1 (LNP-D1): меню-глаз с формой вида ушло — форма дорожки одна, в панели «Дорожки» (клик по
                   имени). На трекбаре остаётся простая кнопка «Скрыть»; вернуть дорожку — глазом её строки в панели. Класс
                   lane-view__eye сохранён: по нему пробы прячут дорожку. -->
              <q-btn
                dense flat size="xs"
                class="tracks-panel__gtrack-header-act lane-view__eye"
                icon="visibility"
                :aria-label="t('audio.trackHide')"
                @click="gtracks.setLaneHidden(block.lane.id, true)"
              >
                <app-tooltip>{{ t('audio.trackHide') }}</app-tooltip>
              </q-btn>
              <!-- SI3.1 (SI-D3, owner 2026-09-04 req 3.1: «иконка "отображать в общем спектре/волне"
                   должна переехать в трекбар и располагаться левее шестерёнки настроек трека»): moved
                   here from the graph's left column (owner 2026-07-13), immediately left of the gear.
                   It is a bar ACTION chip (--act), not a --gear one: probe-lane-solo-eye reaches the
                   settings dialog through the LAST .tracks-panel__gtrack-header-gear of the bar, and a
                   third element in that class would hand it this button instead. -->
              <q-btn
                dense flat size="xs"
                class="tracks-panel__gtrack-header-act"
                icon="graphic_eq"
                :color="laneInMix(block.lane) ? undefined : 'grey-7'"
                :aria-label="laneInMix(block.lane) ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude')"
                @click="onToggleLaneInMix(block.lane)"
              >
                <app-tooltip>{{ laneInMix(block.lane) ? t('audio.gtrackMixExclude') : t('audio.gtrackMixInclude') }}</app-tooltip>
              </q-btn>
              <!-- lane-panel LNP3.1 (LNP-D1): шестерёнка «Настройки дорожки» удалена — состав дорожки и её удаление живут в
                   форме дорожки панели «Дорожки». -->
            </div>
            <!-- GT4.2 (GT-D17) → VS4.3 (VS-D5): ONE curve graph per CHECKED display mode, stacked in
                 canonical order. The inline solo underlay and the top time axis belong to the FIRST
                 graph of the stack; each mode graph keeps its own height + resize handle (GT11.7). A
                 multi-mode stack labels each graph with its mode name. SI4.1: the side-actions column
                 was the third thing keyed to the first graph — it is gone, every lane action is in the
                 bar above. -->
            <!-- LS-D14 (owner 2026-08-14): the «Gnaural расписание» checkbox hides the curves while
                 the track itself (its bar and its audio sub-lanes) stays on screen. `modes` is left
                 untouched, so the configuration comes back with the checkbox. -->
            <!-- pcm-viz PCV2.9 (PCV-D15, «Полоса клипов»): the strip of clip blocks, one row per PCM voice,
                 above the graph stack in any mode. It is part of the schedule curves' picture, so it goes
                 with them — folded with the lane (v-show, like the curve graphs: unmounting would drop its
                 canvas) and gone with `curvesHidden`. Read-only: a click on a block only selects the point,
                 as a click on a vertex does. -->
            <ClipStripView
              v-if="block.lane.clipStrip && !block.lane.curvesHidden"
              v-show="!block.lane.folded"
              :voices="block.lane.voices"
              :duration-sec="gtracks.durationSec.value"
              :lane-id="block.lane.id"
              :clip-timbre="clipTimbre"
              :selection="gtracks.selectionForLane(block.lane.id)"
              :drag-api="gtracks"
              @pointerdown.capture="() => { gtracks.setFocusedLane(block.lane.id); nudgeGraph = null }"
              @select-point="(p: GTrackPointRef) => { gtracks.clearMultiSelection(); openPointDialog(block.lane.id, p) }"
              @toggle-multi-select="(p: GTrackPointRef) => gtracks.toggleMultiSelect(p.voiceId, p.pointIndex)"
            />
            <template v-for="g in block.graphs" :key="g.id">
            <div
              v-if="g.kind === 'curve'"
              v-show="!block.lane.folded"
              class="tracks-panel__gtrack-inline"
              :class="{
                'tracks-panel__gtrack-inline--new': block.lane.id === newLaneId && g.firstCurve,
                'audio-page__track--dragging': graphDragging === g.id,
              }"
              :data-gtrack-lane-wrap="g.firstCurve ? block.lane.id : undefined"
              :data-graph-id="g.id"
              :data-graph-lane="block.lane.id"
              :style="{ height: `${g.height}px` }"
            >
              <waveform-view
                v-if="g.firstCurve && laneInlineKind(block.lane) === 'wave'"
                class="tracks-panel__gtrack-underlay"
                :style="{ opacity: block.lane.soloWaveOpacity }"
                :scale="block.lane.soloWaveScale"
                :file-path="panelFilePath"
                :reload-key="reloadKeyFor(block.lane.voiceIds)"
                :solo-voice-ids="block.lane.voiceIds"
                :analysis="laneSpectrogramAnalysis(block.lane.id)"
                :color="block.lane.soloWaveColor"
                :seekable="false"
                :height="g.height"
                :show-time-axis-top="block.firstUnfolded"
                :show-time-axis-bottom="false"
              />
              <spectrogram-view
                v-else-if="g.firstCurve && (laneInlineKind(block.lane) === 'spectrum' || laneInlineKind(block.lane) === 'overlay')"
                class="tracks-panel__gtrack-underlay"
                :file-path="panelFilePath"
                :reload-key="reloadKeyFor(block.lane.voiceIds)"
                :solo-voice-ids="block.lane.voiceIds"
                :analysis="laneSpectrogramAnalysis(block.lane.id)"
                :render="laneSpectrogramRender(block.lane.id)"
                :waveform-overlay="laneInlineKind(block.lane) === 'overlay'"
                :waveform-scale="block.lane.soloWaveScale"
                :waveform-color="block.lane.soloWaveColor"
                :waveform-opacity="block.lane.soloWaveOpacity"
                :seekable="false"
                :primary="false"
                :height="g.height"
                :show-time-axis-top="block.firstUnfolded"
                :show-time-axis-bottom="false"
              />
              <GTrackView
                class="tracks-panel__gtrack-over"
                :inline-underlay="g.firstCurve && laneInlineKind(block.lane) !== null"
                :data-gtrack-lane="block.lane.id"
                :voices="block.lane.voices"
                :mode="g.mode"
                :duration-sec="gtracks.durationSec.value"
                :label="block.lane.modes.length > 1 ? t(`audio.gtrackMode_${g.mode}`) : ''"
                :height="g.height"
                data-graph-row="1"
                :playhead-sec="gtrackPlayheadSec"
                :seekable="true"
                :show-time-axis-top="block.firstUnfolded && g.firstCurve"
                :show-time-axis-bottom="false"
                :selection="gtracks.selectionForLane(block.lane.id)"
                :multi-selected="gtracks.multiSelection.value"
                :accent-color="laneAccentColor(block.lane)"
                :show-beat-band="block.lane.beatBand"
                :show-balance-band="block.lane.balanceBand"
                :show-clip-band="block.lane.clipBand"
                :clip-timbre="clipTimbre"
                :base-scale-mode="gtracks.baseScaleMode.value"
                :free-hand="freeHand"
                :class="{ 'audio-page__track--dragging': blockDragging === block.id }"
                :ref="(el) => registerNudgeView(block.lane.id, g.mode, el)"
                @pointerdown.capture="() => { gtracks.setFocusedLane(block.lane.id); nudgeGraph = { laneId: block.lane.id, mode: g.mode } }"
                @seek="handleSeek"
                @hide="gtracks.toggleLaneMode(block.lane.id, g.mode, false)"
                @select-point="(p: GTrackPointRef | null) => { gtracks.selectPoint(block.lane.id, p); gtracks.clearMultiSelection() }"
                @drag-start="(p: GTrackPointRef) => gtracks.beginPointDrag(p)"
                @drag-move="(e: GTrackDragMove) => gtracks.dragPoint(e.point, e.timeSec, e.value, g.mode)"
                @drag-beat-move="(e: GTrackBeatDragMove) => gtracks.dragPointBeat(e.point, e.beatFreqHalf)"
                @drag-balance-move="(e: GTrackBalanceDragMove) => gtracks.dragPointBalance(e.point, e.balance)"
                @drag-end="gtracks.endPointDrag()"
                @drag-cancel="gtracks.cancelPointDrag()"
                @edit-point="(p: GTrackPointRef) => { gtracks.clearMultiSelection(); openPointDialog(block.lane.id, p) }"
                @add-point="(e: GTrackAddPoint) => onAddPoint(block.lane.id, e)"
                @free-hand-point="(e: GTrackFreeHandPoint) => onFreeHandPoint(block.lane.id, g.mode, e)"
                @toggle-multi-select="(p: GTrackPointRef) => gtracks.toggleMultiSelect(p.voiceId, p.pointIndex)"
                @range-multi-select="(p: GTrackPointRef) => gtracks.rangeMultiSelect(p.voiceId, p.pointIndex)"
              />
              <!-- GD3.1 (GD-D4/GD-D5): the graph's own drag bar. Last child so it paints over the
                   curve and the inline underlay; it replaces GTrackView's GT3.18 accent stripe,
                   which was the same stripe without dots and without a grip. -->
              <graph-drag-bar
                :color="laneHeaderColor(block.lane)"
                :label="t('audio.graphReorder')"
                @grip-down="onGraphGripDown(block.lane.id, g.id, $event)"
              />
            </div>
            <!-- GT4.3/GT4.1: solo audio shown as sub-lane(s) below (when not inline).
                 GD2.1 (GD-D3): the sub-lanes are branches of the SAME loop as the curves now — that
                 is what lets one be dragged in among them (owner: «Всё свободно»). Their mount
                 semantics are unchanged: `v-else-if` still UNMOUNTS a sub-lane when the track folds,
                 while the curve above stays on `v-show` — unmounting a curve would throw away its
                 render cache. Whether a sub-lane exists at all is decided in laneGraphsOf, by the
                 same laneWaveSublane/soloWaveHidden pair that used to sit in these `v-if`s. -->
            <div
              v-else-if="g.kind === 'wave' && !block.lane.folded"
              class="tracks-panel__sublane"
              :class="{ 'audio-page__track--dragging': graphDragging === g.id }"
              :data-graph-id="g.id"
              :data-graph-lane="block.lane.id"
            >
              <waveform-view
                :file-path="panelFilePath"
                :reload-key="reloadKeyFor(block.lane.voiceIds)"
                :solo-voice-ids="block.lane.voiceIds"
                :analysis="laneSpectrogramAnalysis(block.lane.id)"
                :color="block.lane.soloWaveColor"
                :scale="block.lane.soloWaveScale"
                :playhead-sec="gtrackPlayheadSec"
                :seekable="true"
                :label="''"
                :height="g.height"
                data-graph-row="1"
                :show-time-axis-top="false"
                :show-time-axis-bottom="false"
                @seek="handleSeek"
                @open-settings="openLaneWaveSettings(block.lane.id)"
                @hide="gtracks.setLaneSoloGraphHidden(block.lane.id, 'wave', true)"
              />
              <graph-drag-bar
                :color="laneHeaderColor(block.lane)"
                :label="t('audio.graphReorder')"
                @grip-down="onGraphGripDown(block.lane.id, g.id, $event)"
              />
            </div>
            <div
              v-else-if="g.kind === 'spectrum' && !block.lane.folded"
              class="tracks-panel__sublane"
              :class="{ 'audio-page__track--dragging': graphDragging === g.id }"
              :data-graph-id="g.id"
              :data-graph-lane="block.lane.id"
            >
              <spectrogram-view
                :file-path="panelFilePath"
                :reload-key="reloadKeyFor(block.lane.voiceIds)"
                :solo-voice-ids="block.lane.voiceIds"
                :analysis="laneSpectrogramAnalysis(block.lane.id)"
                :render="laneSpectrogramRender(block.lane.id)"
                :waveform-overlay="block.lane.soloMode === 'overlay'"
                :waveform-scale="block.lane.soloWaveScale"
                :waveform-color="block.lane.soloWaveColor"
                :waveform-opacity="block.lane.soloWaveOpacity"
                :playhead-sec="gtrackPlayheadSec"
                :seekable="true"
                :primary="false"
                :show-settings-gear="true"
                :label="''"
                :height="g.height"
                data-graph-row="1"
                :show-time-axis-top="false"
                :show-time-axis-bottom="false"
                @seek="handleSeek"
                @open-settings="openLaneSpectrumSettings(block.lane.id)"
                @hide="gtracks.setLaneSoloGraphHidden(block.lane.id, 'spectrum', true)"
              />
              <graph-drag-bar
                :color="laneHeaderColor(block.lane)"
                :label="t('audio.graphReorder')"
                @grip-down="onGraphGripDown(block.lane.id, g.id, $event)"
              />
            </div>
            <!-- GT11.7 (owner 2026-07-14): each gtrack graph has its OWN resize handle + height.
                 GD2.1: ONE handle now serves all three kinds — which graph to resize and its start
                 height come from the descriptor, instead of three near-identical copies whose only
                 difference was those two arguments. -->
            <div
              v-if="!block.lane.folded"
              class="audio-page__spectrogram-bottom-handle"
              role="separator"
              aria-orientation="horizontal"
              :aria-label="t('audio.spectrogramResizeHandle')"
              @pointerdown="onGraphResizeDown(block.lane.id, g.kind, g.height, $event, g.mode ?? undefined)"
              @pointermove="onGraphResizeMove"
              @pointerup="onGraphResizeUp"
              @pointercancel="onGraphResizeUp"
            />
            </template>
          </div>
          <!-- ===== the OVERALL WAVEFORM block. Its loading placeholder and its «all voices excluded»
               sibling are parts of the SAME block and ride with it, so dragging the stack among the
               lanes cannot leave its own placeholder behind (R7). ===== -->
          <template v-else-if="block.kind === 'wave'">
        <!-- Render-loading placeholders (owner req.: a placeholder for EACH graph that will render).
             The overall wave + spectrum stacks below are BOTH gated on hasSpectrogramData — they need
             the backend analysis (channel count + duration) before a real view can mount, which for a
             big plan (e.g. ForestMeditation) is 20-30s after open. While that render is in flight
             (renderPending) each visible graph gets a track-styled hourglass + message in its own slot,
             mirroring the real group's show/hidden gating so the layout matches what will appear. -->
        <div
          v-if="(renderPending || metaStallVisible || metaRefusalText !== null) && showWaveform && overallMixActive && !overallWaveHidden"
          class="tracks-panel__graphs-loading"
          :class="{ 'tracks-panel__graphs-loading--stopped': metaStallVisible && metaStallState === 'stopped', 'tracks-panel__graphs-loading--refused': metaRefusalText !== null }"
          role="status"
          aria-live="polite"
          :aria-label="`${t('audio.tracksOverallWave')}: ${metaStallVisible ? metaStallText : metaRefusalText ?? t('audio.stageRender')}`"
          :data-render-stall-place="metaStallVisible ? metaStallState : undefined"
          :data-graph-refusal="metaRefusalText !== null ? '' : undefined"
          :style="{ height: `${waveformTrackHeights[0] ?? WAVEFORM_TRACK_HEIGHT_DEFAULT}px` }"
          @click="metaStallVisible && openMetaStall()"
        >
          <!-- score-levels-wait SLW1.6: рендер общих стопок завис или остановлен — текст на месте песочных часов
               (решение владельца 2026-12-17), щелчок открывает единый диалог. -->
          <span v-if="metaStallVisible" class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallWave') }} — {{ metaStallText }}</span>
          <!-- F-0169 (SST-D5): файл отказался открыться — причина там же, в рамке своего графика. -->
          <span v-else-if="metaRefusalText !== null" class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallWave') }} — {{ metaRefusalText }}</span>
          <template v-else>
            <q-spinner-hourglass color="cyan-4" size="32px" />
            <span class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallWave') }} — {{ t('audio.stageRender') }}</span>
          </template>
        </div>
        <!-- SF22: waveform tracks above the spectrogram (Audacity-style), sharing the view.
             SF25: same resizers as the spectrogram (mutual divider + uniform bottom handle). -->
        <template v-if="showWaveform && hasSpectrogramData && overallMixActive && !overallWaveHidden">
          <!-- GT11.10 (owner 2026-07-14): fold header bar for the OVERALL waveform stack. -->
          <!-- AH2.4 (owner 2026-07-29): the overall graphs are focus stops too — one per GROUP
               header, not per L/R channel, since the header is the row that carries the gear. -->
          <div
            class="tracks-panel__gtrack-header tracks-panel__overall-header"
            :class="{
              'tracks-panel__gtrack-header--focused': focusedStop === OVERALL_WAVE_STOP,
              'audio-page__track--dragging': blockDragging === OVERALL_WAVE_BLOCK,
            }"
            :data-focus-stop="OVERALL_WAVE_STOP"
            :data-block-id="OVERALL_WAVE_BLOCK"
            @pointerdown="setFocusedStop(OVERALL_WAVE_STOP)"
          >
            <!-- GD3.1/GD4.2 (GD-D1): the overall stacks move among the tracks now (owner: «свободно
                 среди треков»), so their header stripe became the same grip a track bar carries,
                 driving the same block gesture. -->
            <span
              class="tracks-panel__gtrack-header-stripe tracks-panel__gtrack-header-stripe--grip"
              :style="{ background: wfColor(0) }"
              :aria-label="t('audio.gtrackReorder')"
              @pointerdown="onBlockGripDown(OVERALL_WAVE_BLOCK, $event)"
            >
              <app-tooltip>{{ t('audio.gtrackReorder') }}</app-tooltip>
            </span>
            <q-btn
              dense flat round size="xs"
              class="tracks-panel__gtrack-fold"
              :icon="overallWaveFolded ? 'chevron_right' : 'expand_more'"
              :aria-label="overallWaveFolded ? t('audio.gtrackUnfold') : t('audio.gtrackFold')"
              @click="toggleOverallWaveFolded"
            >
              <app-tooltip>{{ overallWaveFolded ? t('audio.gtrackUnfold') : t('audio.gtrackFold') }}</app-tooltip>
            </q-btn>
            <!-- lane-solo-eye LS4.1 (owner 2026-08-14, req 4): the channel eye moved OUT of the
                 graph into this title bar, before the icons. One per channel (L/R badge when
                 stereo), and it now toggles both ways — a crossed eye brings its channel back, so
                 the GT11.11 hidden-graphs eye that used to sit left of the title is gone. Plain
                 click hides the channel, Ctrl/⌘-click hides the whole graph (PW5.8, unchanged). -->
            <span class="tracks-panel__gtrack-header-title">{{ t('audio.tracksOverallWave') }}</span>
            <!-- SA3.1 (F-0032, SA-D5): тихий индикатор подготовки звука. НЕ тост — штатная фоновая
                 работа; гаснет сам, когда все наборы «соло» дошли до ГОТОВ. Проба ищет его по
                 классу .tracks-panel__sound-prep — приёмка меряет DOM, а не веру на слово. -->
            <span
              v-if="soundPrep.preparing"
              class="tracks-panel__sound-prep"
              role="status"
              aria-live="polite"
            >
              <q-spinner size="11px" />
              {{ t('audio.soundPrepIndicator', { n: soundPrep.current, m: soundPrep.total }) }}
            </span>
            <q-btn
              v-for="ch in headerChannels('waveform')"
              :key="`wave-eye-${ch.channel}`"
              dense flat size="xs"
              class="tracks-panel__gtrack-header-act"
              :icon="ch.hidden ? 'visibility_off' : 'visibility'"
              :color="ch.hidden ? 'grey-6' : undefined"
              :aria-label="channelEyeLabel('waveform', ch)"
              @click="onOverallChannelEye('waveform', ch, $event)"
            >
              <span v-if="ch.label !== ''" class="tracks-panel__gtrack-header-ch">{{ ch.label }}</span>
              <app-tooltip>{{ channelEyeLabel('waveform', ch) }}</app-tooltip>
            </q-btn>
            <!-- viewmode-graph-header (VH-D2): the view-mode picker, before the gear. -->
            <view-mode-dropdown v-model="viewMode" />
            <!-- WS1.2 (WS-D1, owner req 1): the group's settings gear, moved here OUT of the track
                 graphics area (where SF27 had one per channel). The title's flex:1 pushes it to the
                 right edge. It covers the whole group, so it opens the «Оба канала» scope. -->
            <q-btn
              dense flat size="xs"
              class="tracks-panel__gtrack-header-gear"
              icon="settings"
              :color="overallOpenInPanel('wave') ? 'primary' : undefined"
              :aria-label="t('audio.waveformSettingsTitle')"
              @click="toggleOverallInPanel('wave')"
            >
              <app-tooltip>{{ t('audio.waveformSettingsTitle') }}</app-tooltip>
            </q-btn>
          </div>
          <!-- GD4.2: the stack is a drop target for the block gesture too, so dragging a lane over
               the overall wave GRAPHS (not just its header) lands it there. -->
          <div v-show="!overallWaveFolded" class="audio-page__waveform-stack" :data-block-id="OVERALL_WAVE_BLOCK">
          <!-- SK2.2 (seek-any-graph, F-0040; владелец 2026-08-22: «клик должен срабатывать в любом
               состоянии, в том числе и сразу после открытия файла»): здесь стоял :seekable="canSeek",
               и клик по общей волне глотался молча, пока кривые дорожки (:seekable="true")
               перематывали — canSeek для .gnaural требует, чтобы движок УЖЕ загрузил этот файл, то
               есть ложен до первого «пуска» в сессии. Кликабельность графика не зависит от состояния
               транспорта: seek в простое штатный (сервер записывает его и проигрывает после load), а
               видимый курсор в простое и так локальный. Гейт ДАННЫХ остаётся в самом обработчике
               (hasAudio) — по ненарисованному графику мотать некуда (SK-D8). -->
          <template v-for="(wtrack, wIndex) in waveformTracks" :key="wtrack.key">
            <!-- GD3.1: the channel graph gets a positioning context so its drag bar can lie on top
                 of it. The colour is the STACK's (GD-D5, wfColor(0)) — the same stripe as the group
                 header above, so the pair reads as one block the way a track's graphs do. -->
            <div class="tracks-panel__graph-wrap">
            <waveform-view
              :ref="(el) => setPrimaryWaveformRef(el, wIndex)"
              :file-path="panelFilePath"
              :reload-key="reloadKeyFor(gtracks.mixVoiceIds.value)"
              :solo-voice-ids="gtracks.mixVoiceIds.value"
              :analysis="spectrogramAnalysisForChannel(wtrack.channel)"
              :channel="wtrack.channel"
              :label="''"
              :scale="wfScale(wtrack.channel)"
              :color="wfColor(wtrack.channel)"
              :playhead-sec="gtrackPlayheadSec"
              :seekable="true"
              :show-time-axis-top="wIndex === 0"
              :show-time-axis-bottom="wIndex === waveformTracks.length - 1 && !showSpectrogram"
              :height="waveformTrackHeights[wtrack.channel]"
              data-graph-row="1"
              data-track-kind="waveform"
              :data-track-channel="wtrack.channel"
              :show-settings-gear="false"
              :show-hide-eye="false"
              :class="{ 'audio-page__track--dragging': channelDragging === trackKey('waveform', wtrack.channel) }"
              @pointerdown.capture="setFocusedStop(OVERALL_WAVE_STOP)"
              @seek="handleSeek"
              @hide="onOverallChannelHide('waveform', wtrack.channel, $event)"
            />
            <graph-drag-bar
              :color="wfColor(0)"
              :label="t('audio.trackReorder')"
              @grip-down="onTrackGripDown('waveform', wtrack.channel, $event)"
            />
            </div>
            <div
              v-if="wIndex < waveformTracks.length - 1"
              class="audio-page__spectrogram-divider"
              role="separator"
              aria-orientation="horizontal"
              :aria-label="t('audio.spectrogramResizeHandle')"
              @pointerdown="onOverallResizeDown('waveform', wtrack.channel, $event)"
              @pointermove="onOverallResizeMove"
              @pointerup="onOverallResizeUp"
              @pointercancel="onOverallResizeUp"
            />
          </template>
          <div
            class="audio-page__spectrogram-bottom-handle"
            role="separator"
            aria-orientation="horizontal"
            :aria-label="t('audio.spectrogramResizeHandle')"
            @pointerdown="onOverallResizeDown('waveform', lastVisibleChannel('waveform'), $event)"
            @pointermove="onOverallResizeMove"
            @pointerup="onOverallResizeUp"
            @pointercancel="onOverallResizeUp"
          />
          </div>
        </template>
        <!-- owner 2026-07-13: all voices excluded from the overall mix -> nothing to render. -->
        <div v-if="hasSpectrogramData && !overallMixActive" class="audio-page__empty text-grey-7">
          {{ t('audio.gtrackMixAllExcluded') }}
        </div>
          </template>
          <!-- ===== the OVERALL SPECTRUM block ===== -->
          <template v-else-if="block.kind === 'spectrum'">
        <!-- Render-loading placeholder for the spectrum graph (peer of the waveform one above). -->
        <div
          v-if="(renderPending || metaStallVisible || metaRefusalText !== null) && showSpectrogram && overallMixActive && !overallSpectrumHidden"
          class="tracks-panel__graphs-loading"
          :class="{ 'tracks-panel__graphs-loading--stopped': metaStallVisible && metaStallState === 'stopped', 'tracks-panel__graphs-loading--refused': metaRefusalText !== null }"
          role="status"
          aria-live="polite"
          :aria-label="`${t('audio.tracksOverallSpectrum')}: ${metaStallVisible ? metaStallText : metaRefusalText ?? t('audio.stageRender')}`"
          :data-render-stall-place="metaStallVisible ? metaStallState : undefined"
          :data-graph-refusal="metaRefusalText !== null ? '' : undefined"
          :style="{ height: `${spectrogramTrackHeights[0] ?? SPECTROGRAM_TRACK_HEIGHT_DEFAULT}px` }"
          @click="metaStallVisible && openMetaStall()"
        >
          <!-- score-levels-wait SLW1.6: рендер общих стопок завис или остановлен — текст на месте песочных часов
               (решение владельца 2026-12-17), щелчок открывает единый диалог. -->
          <span v-if="metaStallVisible" class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallSpectrum') }} — {{ metaStallText }}</span>
          <!-- F-0169 (SST-D5): файл отказался открыться — причина там же, в рамке своего графика. -->
          <span v-else-if="metaRefusalText !== null" class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallSpectrum') }} — {{ metaRefusalText }}</span>
          <template v-else>
            <q-spinner-hourglass color="cyan-4" size="32px" />
            <span class="tracks-panel__graphs-loading-label">{{ t('audio.tracksOverallSpectrum') }} — {{ t('audio.stageRender') }}</span>
          </template>
        </div>
        <template v-if="showSpectrogram && hasSpectrogramData && overallMixActive && !overallSpectrumHidden">
          <!-- GT11.10 (owner 2026-07-14): fold header bar for the OVERALL spectrogram stack. -->
          <div
            class="tracks-panel__gtrack-header tracks-panel__overall-header"
            :class="{
              'tracks-panel__gtrack-header--focused': focusedStop === OVERALL_SPECTRUM_STOP,
              'audio-page__track--dragging': blockDragging === OVERALL_SPECTRUM_BLOCK,
            }"
            :data-focus-stop="OVERALL_SPECTRUM_STOP"
            :data-block-id="OVERALL_SPECTRUM_BLOCK"
            @pointerdown="setFocusedStop(OVERALL_SPECTRUM_STOP)"
          >
            <span
              class="tracks-panel__gtrack-header-stripe tracks-panel__gtrack-header-stripe--grip"
              :style="{ background: NEUTRAL_STRIPE }"
              :aria-label="t('audio.gtrackReorder')"
              @pointerdown="onBlockGripDown(OVERALL_SPECTRUM_BLOCK, $event)"
            >
              <app-tooltip>{{ t('audio.gtrackReorder') }}</app-tooltip>
            </span>
            <q-btn
              dense flat round size="xs"
              class="tracks-panel__gtrack-fold"
              :icon="overallSpectrumFolded ? 'chevron_right' : 'expand_more'"
              :aria-label="overallSpectrumFolded ? t('audio.gtrackUnfold') : t('audio.gtrackFold')"
              @click="toggleOverallSpectrumFolded"
            >
              <app-tooltip>{{ overallSpectrumFolded ? t('audio.gtrackUnfold') : t('audio.gtrackFold') }}</app-tooltip>
            </q-btn>
            <!-- lane-solo-eye LS4.1 (req 4): same per-channel eye as the wave group above. -->
            <span class="tracks-panel__gtrack-header-title">{{ t('audio.tracksOverallSpectrum') }}</span>
            <q-btn
              v-for="ch in headerChannels('spectrogram')"
              :key="`spectrum-eye-${ch.channel}`"
              dense flat size="xs"
              class="tracks-panel__gtrack-header-act"
              :icon="ch.hidden ? 'visibility_off' : 'visibility'"
              :color="ch.hidden ? 'grey-6' : undefined"
              :aria-label="channelEyeLabel('spectrogram', ch)"
              @click="onOverallChannelEye('spectrogram', ch, $event)"
            >
              <span v-if="ch.label !== ''" class="tracks-panel__gtrack-header-ch">{{ ch.label }}</span>
              <app-tooltip>{{ channelEyeLabel('spectrogram', ch) }}</app-tooltip>
            </q-btn>
            <!-- viewmode-graph-header (VH-D2): the view-mode picker, before the gear. -->
            <view-mode-dropdown v-model="viewMode" />
            <!-- SG3.2 (SG-D7): per-graph settings gear -> the «Параметры» @panel bound to this
                 overall spectrogram L/R channel overrides (mirrors the waveform group gear). -->
            <q-btn
              dense flat size="xs"
              class="tracks-panel__gtrack-header-gear"
              icon="settings"
              :color="overallOpenInPanel('spectrum') ? 'primary' : undefined"
              :aria-label="t('audio.spectrogramSettingsTitle')"
              @click="toggleOverallInPanel('spectrum')"
            >
              <app-tooltip>{{ t('audio.spectrogramSettingsTitle') }}</app-tooltip>
            </q-btn>
          </div>
          <div v-show="!overallSpectrumFolded" class="audio-page__spectrogram-stack" :data-block-id="OVERALL_SPECTRUM_BLOCK">
        <!-- SK2.2 (seek-any-graph, F-0040): та же правка, что у общей волны выше — :seekable="canSeek"
             делал клик по общему спектру мёртвым до первого запуска проигрывателя. Здесь гейт данных
             в обработчике — hasAnalysis: пока анализ не готов (спиннер подготовки), кликать
             по-прежнему некуда, и это НЕ та дыра (SK-D8). -->
        <template v-for="(track, index) in spectrogramTracks" :key="track.key">
          <div class="tracks-panel__graph-wrap">
          <spectrogram-view
            :ref="(el) => setPrimarySpectrogramRef(el, index)"
            :file-path="panelFilePath"
            :reload-key="reloadKeyFor(gtracks.mixVoiceIds.value)"
            :solo-voice-ids="gtracks.mixVoiceIds.value"
            :analysis="track.analysis"
            :render="overallSpectrumRender(track.channel)"
            :window-override="spectrogramWindowOverride"
            :waveform-overlay="waveformOverlay"
            :waveform-scale="wfScale(track.channel)"
            :waveform-color="wfColor(track.channel)"
            :waveform-opacity="wfOpacity(track.channel)"
            :waveform-channel="track.channel"
            :playhead-sec="gtrackPlayheadSec"
            :seekable="true"
            :label="''"
            :primary="track.primary"
            :show-time-axis-top="index === 0 && (!showWaveform || overallWaveFolded)"
            :show-time-axis-bottom="index === spectrogramTracks.length - 1"
            :height="spectrogramTrackHeights[track.channel]"
            data-graph-row="1"
            data-track-kind="spectrogram"
            :data-track-channel="track.channel"
            :show-hide-eye="false"
            :class="{ 'audio-page__track--dragging': channelDragging === trackKey('spectrogram', track.channel) }"
            @pointerdown.capture="setFocusedStop(OVERALL_SPECTRUM_STOP)"
            @seek="handleSeek"
            @open-settings="toggleOverallInPanel('wave')"
            @hide="onOverallChannelHide('spectrogram', track.channel, $event)"
          />
          <graph-drag-bar
            :color="NEUTRAL_STRIPE"
            :label="t('audio.trackReorder')"
            @grip-down="onTrackGripDown('spectrogram', track.channel, $event)"
          />
          </div>
          <!-- SF9.2: 2px mutual-resize divider between adjacent tracks -->
          <div
            v-if="index < spectrogramTracks.length - 1"
            class="audio-page__spectrogram-divider"
            role="separator"
            aria-orientation="horizontal"
            :aria-label="t('audio.spectrogramResizeHandle')"
            @pointerdown="onOverallResizeDown('spectrogram', track.channel, $event)"
            @pointermove="onOverallResizeMove"
            @pointerup="onOverallResizeUp"
            @pointercancel="onOverallResizeUp"
          />
        </template>
          <!-- SF9.3: bottom handle resizes ALL tracks uniformly (SF-D20) -->
          <div
            class="audio-page__spectrogram-bottom-handle"
            role="separator"
            aria-orientation="horizontal"
            :aria-label="t('audio.spectrogramResizeHandle')"
            @pointerdown="onOverallResizeDown('spectrogram', lastVisibleChannel('spectrogram'), $event)"
            @pointermove="onOverallResizeMove"
            @pointerup="onOverallResizeUp"
            @pointercancel="onOverallResizeUp"
          />
          </div>
        </template>
          </template>
          <!-- ===== the OVERALL SCORE block (pcm-viz PCV3.2, PCV-D10): a row per PCM voice + the «how many clips
               sound at once» curve; a graph of the registry — hidden by default, restored from the hidden-tracks
               dropdown, present only when the schedule has a PCM voice (scoreVisible). The header is the overall
               wave's: block grip, fold, title, an eye that hides the graph (the wave hides with Ctrl-click on a
               channel eye; the score has no channels, so its eye hides it with a plain click). ===== -->
          <template v-else-if="block.kind === 'score' && scoreVisible">
          <overall-graph-header
            :graph="OVERALL_SCORE_GRAPH"
            :focused="focusedStop === OVERALL_SCORE_STOP"
            :dragging="blockDragging === OVERALL_SCORE_BLOCK"
            :folded="overallGraphs.isFolded(OVERALL_SCORE_GRAPH.id)"
            :stripe-color="NEUTRAL_STRIPE"
            hide-attr="data-score-hide"
            @focus-stop="setFocusedStop(OVERALL_SCORE_STOP)"
            @grip-down="onBlockGripDown(OVERALL_SCORE_BLOCK, $event)"
            @toggle-fold="overallGraphs.setFolded(OVERALL_SCORE_GRAPH.id, !overallGraphs.isFolded(OVERALL_SCORE_GRAPH.id))"
            @hide="overallGraphs.setHidden(OVERALL_SCORE_GRAPH.id, true)"
          />
          <div v-show="!overallGraphs.isFolded(OVERALL_SCORE_GRAPH.id)" class="tracks-panel__score-stack" :data-block-id="OVERALL_SCORE_BLOCK">
            <overall-score-view
              :voices="gtracks.voices.value"
              :duration-sec="gtracks.durationSec.value"
              :clip-timbre="clipTimbre"
              :selection="gtracks.selection.value"
              :drag-api="gtracks"
              :layer-levels="scoreLayerLevels"
              :levels-notice="scoreLevelsNotices"
              @pointerdown.capture="() => { setFocusedStop(OVERALL_SCORE_STOP); nudgeGraph = null }"
              @select-point="onScoreSelectPoint"
              @seek="handleSeek"
            />
          </div>
          </template>
          <!-- ===== the OVERALL VOICE LEVELS block (pcm-viz PCV3.4, PCV-D11): the stream of the PCM voices' levels in
               dBFS; a graph of the registry with the score's rules (hidden by default, restored from the hidden-tracks
               dropdown, present only when the schedule has a PCM voice). The header is the score's. ===== -->
          <template v-else-if="block.kind === 'voice-levels' && voiceLevelsVisible">
          <overall-graph-header
            :graph="OVERALL_VOICE_LEVELS_GRAPH"
            :focused="focusedStop === OVERALL_VOICE_LEVELS_STOP"
            :dragging="blockDragging === OVERALL_VOICE_LEVELS_BLOCK"
            :folded="overallGraphs.isFolded(OVERALL_VOICE_LEVELS_GRAPH.id)"
            :stripe-color="NEUTRAL_STRIPE"
            hide-attr="data-voice-levels-hide"
            @focus-stop="setFocusedStop(OVERALL_VOICE_LEVELS_STOP)"
            @grip-down="onBlockGripDown(OVERALL_VOICE_LEVELS_BLOCK, $event)"
            @toggle-fold="overallGraphs.setFolded(OVERALL_VOICE_LEVELS_GRAPH.id, !overallGraphs.isFolded(OVERALL_VOICE_LEVELS_GRAPH.id))"
            @hide="overallGraphs.setHidden(OVERALL_VOICE_LEVELS_GRAPH.id, true)"
          />
          <div v-show="!overallGraphs.isFolded(OVERALL_VOICE_LEVELS_GRAPH.id)" class="tracks-panel__voice-levels-stack" :data-block-id="OVERALL_VOICE_LEVELS_BLOCK">
            <overall-voice-levels-view
              :voices="gtracks.voices.value"
              :audible-voice-ids="scoreLayerVoiceSets.pcm"
              :duration-sec="gtracks.durationSec.value"
              :master="voiceLevelsMaster"
              @pointerdown.capture="setFocusedStop(OVERALL_VOICE_LEVELS_STOP)"
              @select-point="onScoreSelectPoint"
              @seek="handleSeek"
            />
          </div>
          </template>
          <!-- ===== the OVERALL STEREO MAP block (pcm-viz PCV3.5, PCV-D12): time × the launch's actual balance, a circle
               per launch; a graph of the registry with the score's rules (hidden by default, restored from the
               hidden-tracks dropdown, present only when the schedule has a PCM voice). The header is the score's
               (OverallGraphHeader); a click on a circle opens «Свойства точки» the way a click on a score block does. ===== -->
          <template v-else-if="block.kind === 'stereo-map' && stereoMapVisible">
          <overall-graph-header
            :graph="OVERALL_STEREO_MAP_GRAPH"
            :focused="focusedStop === OVERALL_STEREO_MAP_STOP"
            :dragging="blockDragging === OVERALL_STEREO_MAP_BLOCK"
            :folded="overallGraphs.isFolded(OVERALL_STEREO_MAP_GRAPH.id)"
            :stripe-color="NEUTRAL_STRIPE"
            hide-attr="data-stereo-map-hide"
            @focus-stop="setFocusedStop(OVERALL_STEREO_MAP_STOP)"
            @grip-down="onBlockGripDown(OVERALL_STEREO_MAP_BLOCK, $event)"
            @toggle-fold="overallGraphs.setFolded(OVERALL_STEREO_MAP_GRAPH.id, !overallGraphs.isFolded(OVERALL_STEREO_MAP_GRAPH.id))"
            @hide="overallGraphs.setHidden(OVERALL_STEREO_MAP_GRAPH.id, true)"
          />
          <div v-show="!overallGraphs.isFolded(OVERALL_STEREO_MAP_GRAPH.id)" class="tracks-panel__stereo-map-stack" :data-block-id="OVERALL_STEREO_MAP_BLOCK">
            <overall-stereo-map-view
              :voices="gtracks.voices.value"
              :audible-voice-ids="scoreLayerVoiceSets.pcm"
              :duration-sec="gtracks.durationSec.value"
              :clip-timbre="clipTimbre"
              :selection="gtracks.selection.value"
              @pointerdown.capture="setFocusedStop(OVERALL_STEREO_MAP_STOP)"
              @select-point="onScoreSelectPoint"
              @seek="handleSeek"
            />
          </div>
          </template>
        </template>
        <!-- SB2.1: the minimap moved OUT of the scroll flow into the bottom status bar (see below). -->

        <!-- SF26: minimap settings dialog (thumbnail content). -->
        <q-dialog v-model="minimapSettingsOpen">
          <q-card class="audio-page__minimap-dialog">
            <q-card-section class="row items-center q-pb-sm">
              <div class="text-subtitle1">{{ t('audio.minimapMode') }}</div>
              <q-space />
              <q-btn icon="close" flat round dense v-close-popup :aria-label="t('audio.spectrogramZoomClose')" />
            </q-card-section>
            <q-separator />
            <q-list>
              <q-item
                v-for="m in MINIMAP_MODES"
                :key="m"
                clickable
                v-close-popup
                :active="m === minimapMode"
                active-class="text-primary"
                @click="minimapMode = m"
              >
                <q-item-section avatar style="min-width: 30px">
                  <q-icon v-if="m === minimapMode" name="check" size="20px" />
                </q-item-section>
                <q-item-section>{{ t(`audio.minimapMode_${m}`) }}</q-item-section>
              </q-item>
            </q-list>
          </q-card>
        </q-dialog>

        <!-- lane-panel LNP3.1 (LNP-D1): q-dialog «Настройки дорожки» удалён — его последняя вкладка «Голоса» и «Удалить
             дорожку» стали блоками формы дорожки (LaneForm, панель «Дорожки»). -->

        <!-- VS2.7 (VS-D3 rev 3): the solo-spectrum gear opens the standard dock/float/detach panel
             (LaneSpectrumSettingsDialog, hosted in AudioPage's dock-wrap) — no q-dialog here. -->

        <!-- WS1.1 (WS-D2): waveform display settings — two-pane, built like the GT10.29 settings
             dialog (AudioPage.vue): a narrow channel-SCOPE list on the left, the settings for the
             active scope on the right. Replaces SF27's single-column per-channel dialog. -->
        <q-dialog v-model="waveformSettingsOpen">
          <q-card class="tracks-panel__wf-settings">
            <q-card-section class="row items-center q-py-sm">
              <!-- VS2.8 (owner): the caption names the edited entity — «Параметры: Общая волна» or
                   «Параметры: <имя голоса>: Волна» for a lane target. -->
              <div class="text-subtitle1">{{ waveformDialogTitle }}</div>
              <q-space />
              <q-btn icon="close" flat round dense v-close-popup :aria-label="t('audio.close')" />
            </q-card-section>
            <q-separator />
            <!-- lane-panel LNP4.1 (LNP-D8): тело — чистый вид WaveformSettingsView; область — та, что задала
                 шестерёнка соло-волны полосы (openLaneWaveSettings), значения пишет onWaveformFormAction. -->
            <waveform-settings-view
              v-model:scope="waveformSettingsTab"
              :snapshot="waveformDialogSnapshot"
              @action="onWaveformFormAction"
            />
            <q-separator />
            <q-card-actions align="right">
              <q-btn flat no-caps :label="t('audio.close')" v-close-popup />
            </q-card-actions>
          </q-card>
        </q-dialog>
      </div>
    </div>
    <div v-else-if="audio.spectrogramError === null" class="audio-page__empty text-grey-7">
      <!-- GT10.16 (owner req. 65): staged open progress (thin-client wording) instead of a vague
           "loading the file" phrase; especially relevant for gnaural (server render is a stage). -->
      <div v-if="openStages.length > 0" class="tracks-panel__stages">
        <div v-for="st in openStages" :key="st.key" class="tracks-panel__stage">
          <q-spinner v-if="st.active" size="14px" class="q-mr-sm" />
          <q-icon v-else name="check" size="14px" color="positive" class="q-mr-sm" />
          <span>{{ st.label }}</span>
        </div>
      </div>
      <!-- F-0169 (SST-D5): файл выбран, но графиков у него не будет — причина вместо «Выберите аудиофайл…». -->
      <div v-else-if="metaRefusalText !== null" class="tracks-panel__refusal" role="status" data-graph-refusal>{{ metaRefusalText }}</div>
      <template v-else>{{ noSpectrogramLabel }}</template>
    </div>
    </div><!-- /tracks-panel__scroll (SB2.1) -->

    <!-- SB2.1 (status-bar plan): always-visible bottom status bar, OUTSIDE the scroll flow (req 1).
         Top row = the minimap, its start aligned with the graphs' vertical axis (SB-D2: left 46 /
         right 8 = GTrackView AXIS_MARGIN). The position/format/duration fields row is added in SB2.2.
         SB2.9 (owner req.): the bar is rendered UNCONDITIONALLY — it must be present the moment the
         Tracks tab is shown, not gated on spectrogram data (a large file can take a while to render,
         and the bar should never appear with a delay). The minimap row inside is what depends on
         data (see #minimap). -->
    <track-status-bar
      :position-sec="gtrackPlayheadSec ?? 0"
      :duration-sec="statusBarDurationSec"
      :format="timeFormat"
      :current-loop="audio.currentLoop"
      :loop-count="gtracks.loopCount.value"
      :minimap-visible="minimapVisible"
      :hint="statusHint"
      :hint-alert="freeHandNotice !== null"
      @update:position-sec="handleSeek"
      @update:format="setTimeFormat"
      @update:minimap-visible="(v: boolean) => (minimapVisible = v)"
    >
      <template #minimap>
        <!-- SF10.4: whole-clip minimap-overview / timespan selector (SF-D24); B7 spectrogram thumbnail.
             SB-D2 (req 3): inset by AXIS_MARGIN (46/8) so the minimap start aligns with the graph axis.
             SB2.9: the minimap needs real data (duration + analysis) to draw — while nothing is open
             (or a big file is still rendering) we omit it, so the bar shows just the fields row. -->
        <div v-if="hasSpectrogramData" class="tracks-panel__statusbar-minimap">
          <div class="audio-page__minimap-wrap">
            <spectrogram-minimap
              :duration-sec="viewAxisSec"
              :file-path="panelFilePath"
              :reload-key="reloadKeyFor()"
              :analysis="spectrogramTracks[0]?.analysis"
              :render="overallSpectrumRender(spectrogramTracks[0]?.channel ?? 0)"
              :mode="minimapMode"
              :waveform-color="wfColor(0)"
              v-model:view="spectrogramView"
            />
            <!-- SF26: gear opens the minimap settings dialog. -->
            <q-btn
              dense flat round size="xs"
              icon="settings"
              class="audio-page__minimap-gear"
              :aria-label="t('audio.minimapMode')"
              @click="minimapSettingsOpen = true"
            >
              <app-tooltip>{{ t('audio.minimapMode') }}</app-tooltip>
            </q-btn>
          </div>
        </div>
      </template>
    </track-status-bar>

    <!-- LP1.2 (lint-problems-panel, LP-D2/LP-D4): здесь жил самодельный фиксированный флайаут со
         списком проблем (GT9.2), закрывавшийся кликом по строке — дефект BK3. Теперь это
         AudioPage-хостируемая PanelWindow (LintProblemsDialog): докуется/плавает, переживает
         вкладку, и закрыть её может только пользователь. Бейдж в шапке выше переключает её
         общее состояние; вместе с флайаутом ушла и привязка к рамке редактора (--tp-*),
         последним потребителем которой он был. -->

    <!-- PI2.4 (point-inspector-panel, PI-D4): the bespoke non-modal <aside> point inspector was
         removed — «Параметры точки» is now the AudioPage-hosted PanelWindow (PointInspectorDialog),
         dockable/floating with the standard chrome; its toolbar toggle sits in the header above. -->

    <!-- SS1.1 (SS-D1): the "Параметры" fixed flyout that used to live here is now a PanelWindow
         (@panel) hosted by AudioPage — dockable/floating, and it survives tab switches. Its toolbar
         button above toggles the shared panel state; the chrome (title, close, dock menu) is the
         control's. -->
  </div>
</template>

<script setup lang="ts">
// GT2.4 (GT-D10a): the "Треки" tab — the ENTIRE new track stack, moved verbatim out of
// AudioPage.vue (which was then restored to its pre-GT2.2 frozen state, GT2.5). This panel is the
// single surface for all new editor functionality (gtracks + waveform + spectrum on one form).
// Deliberate duplication of the frozen Spectrogram tab (risk R7): fixes land HERE only.
// Isolation per GT-D10: OWN spectrogramShared (zoom/selection) + OWN localStorage keys
// ('<host prefix>tracks-*' — MindWave 'mindwave-tracks-*', GCY4.3), so the frozen tab and this one never
// influence each other.

import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, provide, ref, watch, type Ref } from 'vue'
import { Dialog, useQuasar } from 'quasar'
import { useI18n } from 'vue-i18n'
import { useGraphRefusal } from '../composables/graph-refusal'
import { useRenderStallPlace } from '../composables/render-stall-state'

import type { GnauralScheduleData, SpectrogramAnalysisParams } from '../protocol'

import SpectrogramMinimap from './SpectrogramMinimap.vue'
import SpectrogramView from './SpectrogramView.vue'
import WaveformView from './WaveformView.vue'
import WaveformSettingsView from './WaveformSettingsView.vue'
import ViewModeDropdown from './ViewModeDropdown.vue'
import { AUDIO_VIEW_MODES, type AudioViewMode } from '../composables/audio-view-mode'
import { syncChannelHeights } from '../composables/channel-heights'
import { LANE_NEUTRAL_STRIPE, laneAccentColor as laneAccentRule, laneStripeColor as laneStripeRule, voiceDotColor, voiceOwnColor, voicePaletteColor } from '../composables/gtrack-voice-color'
import GTrackView from './GTrackView.vue'
import ClipStripView from './ClipStripView.vue'
import OverallScoreView from './OverallScoreView.vue'
import OverallVoiceLevelsView from './OverallVoiceLevelsView.vue'
import OverallStereoMapView from './OverallStereoMapView.vue'
import OverallGraphHeader from './OverallGraphHeader.vue'
import GraphDragBar from './GraphDragBar.vue'
import TrackStatusBar from './TrackStatusBar.vue'
import { autoPickFormat, statusDurationSec, TIME_FORMATS, type TimeFormat } from '../composables/time-format'
import { useTracksListPanelState } from '../stores/track-list-panel'
import { useSchedulePropsPanelState } from '../stores/schedule-props-panel'
import { useUndoJournalPanelState } from '../stores/undo-journal-panel'
import { usePointInspectorPanelState } from '../stores/point-inspector-panel'
import { useLintProblemsPanelState } from '../stores/lint-problems-panel'
import { useOverallSpectrumOverridesStore } from '../stores/overall-spectrum-overrides'
import { OVERALL_GRAPHS, OVERALL_SCORE_GRAPH, OVERALL_SPECTRUM_GRAPH, OVERALL_STEREO_MAP_GRAPH, OVERALL_VOICE_LEVELS_GRAPH, OVERALL_WAVE_GRAPH, overallGraphByBlock } from '../composables/overall-graph-registry'
import { voiceLevelMaster } from '../composables/pcm-voice-levels'
import { useOverallGraphs } from '../composables/use-overall-graphs'
// VS2.7 (VS-D3 rev 3): the lane solo-spectrum gear opens the standard dock/detach panel hosted in
// AudioPage — this file only sets the target lane and flips the shared panel state open.
import { useLaneSpectrumPanelState, useLaneSpectrumTarget } from '../stores/lane-spectrum-panel'
import { useTrackEditorPanelState, useTrackEditorTarget } from '../stores/track-editor-panel'
import {
  readTrackEditorTargetMemo,
  resolveTrackEditorTargetLane,
  writeTrackEditorTargetMemo,
} from '../composables/track-editor-target-memo'
import { useTrackHistoryPanelState } from '../stores/track-history-panel'
import { toAnalysisParams, toRenderOptions } from '../composables/spectrogram-settings'
import { useSoundPrep } from '../composables/sound-prep'
import { useSpectrogram } from '../composables/use-spectrogram'
import { resynthDiag, resynthDiagMark } from '../composables/resynth-diag'
import { editHintWindows, type EditHintWindow } from '../composables/edit-hint-windows'
import { audiblyChanged, scheduleAudibleParts } from '../composables/schedule-audible-parts'
import { bindProjectViewState } from '../composables/use-project-view-state'
import { bindProjectWaveformPrefs } from '../composables/waveform-prefs-binding'
import { provideViewInForce } from '../ui-profiles/view-in-force'
import { isSameProjectPath } from '../composables/project-name-rules'
import { provideTabPanelActive } from '../composables/tab-panel-activity'
import { backgroundTabMode } from '../composables/background-tab-mode'
import { useWsService } from '../composables/use-ws'
import { injectGtrackLanes, isLaneSpectrumAutoRangeOn, laneFocusStop, type GTrackAddPoint, type GTrackBalanceDragMove, type GTrackBeatDragMove, type GTrackDragMove, type GTrackFreeHandPoint, type GTrackPointDragMode, type GTrackPointRef, type GTrackSoloMode, type ResolvedGTrackLane } from '../composables/use-gtrack-lanes'
import { watchFileConflictPrompt } from '../composables/editor-tab-conflict'
// pcm-viz PCV2.3 (PCV-D8, owner п. 11): the clip summaries of the WHOLE project give the timbre scale.
import { getClipSummaryStore } from '../composables/clip-summary-store'
import { getSoloLevelsStore, soloLevelsSetKey } from '../composables/solo-levels-store'
import { scoreLevelsLayerNotice, type ScoreLevelsLayerNotice } from '../composables/score-levels-notice'
import { scoreLayerSets } from '../composables/pcm-score'
import { pcmTimbreScale } from '../composables/pcm-timbre'
import { PCM_TYPE_INDEX } from '../composables/voice-types'
// new-project NP7.11 (NP-D39): Free Hand's time axis and what the view does when it changes length.
// NP7.7 (NP-D32): whether a click's value is lost to the cyclic tail — the status bar says so.
import { clickValueWrapsToFirst, freeHandAxisSec, freeHandToggleView } from '../composables/free-hand-point'
import {
  LANE_GRAPH_SPECTRUM,
  LANE_GRAPH_WAVE,
  OVERALL_SCORE_BLOCK,
  OVERALL_SPECTRUM_BLOCK,
  OVERALL_STEREO_MAP_BLOCK,
  OVERALL_VOICE_LEVELS_BLOCK,
  OVERALL_WAVE_BLOCK,
  blockLaneId,
  graphModeOf,
  laneBlockId,
  modeGraphId,
  projectVisibleOrder,
  resolveOrder,
  swapInOrder,
} from '../composables/graph-order'
// new-project NP5.2: реестр команд (NP-D10) приходит пропом — здесь нужен только ТИП; правила
// жестов «добавить/удалить голос» (NP-D9/NP-D13) живут чистым модулем и запираются юнитом.
import type { EditorCommand } from '../composables/editor-commands'
import { laneRemovalVoiceId, planVoiceRemoval } from '../composables/voice-actions'
import { useGraphLayout } from '../composables/use-graph-layout'
import { useReorderDrag } from '../composables/use-reorder-drag'
import { autoSpectrumRange, autoWindowSeed, resolveRangeFields, voicesFreqRange, type AutoSpectrumRange } from '../composables/schedule-freq-range'
import type { GTrackDiagnostic } from '../composables/gtrack-lint'
import { GTRACK_MODES, pointValue, type GTrackMode } from '../composables/gtrack-render'
import { usePointInspector } from '../composables/use-point-inspector'
import { useFollowViewport } from '../composables/use-follow-viewport'
import { selectionRevealPlan } from '../composables/selection-reveal'
import { buildHotkeyHelp, classifyHotkeyFocus, codeKey, findHotkeyCommand, formatHotkey, letterKey, namedKey, type HotkeyCommand } from '../composables/editor-hotkeys'
import { clampFocus, focusByDelta, focusEdge } from '../composables/lane-focus'
import { muteSnapshot, restoreMutePatches, soloMutePatches, type VoiceMutePatch } from '../composables/lane-solo'
import { voiceColorWithPending, voiceMutedWithPending, type PendingVoiceState } from '../composables/voice-state-model'
import type { GTrackVoice } from '../composables/gtrack-model'
import type { LanePanelActionContext } from '../composables/lane-panel-actions'
import type { LanePanelBuildInput, LanePanelVoiceInput } from '../composables/lane-panel-model'
import { resolvedLanePanelSelection, selectLanePanelRow, type LanePanelSelectionScope } from '../composables/lane-panel-selection'
import { useApplyOverridesAction, useOverridesSnapshot } from '../composables/use-overrides-snapshot'
import { registerLanePanelHost } from '../composables/lane-panel-host'
import { registerWaveformFormHost } from '../composables/waveform-form-host'
import {
  applyWaveformFormAction,
  type WaveformFormAction,
  type WaveformFormContext,
  type WaveformFormSnapshot,
  type WaveformScope,
  type WaveformStyle,
} from '../composables/waveform-form-model'
import { useHiddenLanesToolbarDropdown, useLaneNameClickOpensPanel } from '../composables/lane-view-settings'
import {
  LONG_JUMP_SEC,
  nextPointTime,
  prevPointTime,
  SEEK_STEP_SEC,
  seekTarget,
  selectionContract,
  selectionContractToPoint,
  selectionExtend,
  selectionExtendToPoint,
  selectionToTarget,
  type TimeSpan,
} from '../composables/time-selection'
import {
  clampWindow,
  fullWindow,
  isFullWindow,
  windowAroundSec,
  zoomTogglePlan,
  zoomWindow,
  type SpectrogramSelection,
  type TimeWindow,
} from '../composables/spectrogram-viewport'
import { useAudioStore } from '../stores/audio'
import { useSpectrogramStore } from '../stores/spectrogram'
import { viewKey } from '../view-keys'
import AppTooltip from '@tooltip/AppTooltip.vue'
import { holdsModifier } from '../../../HostKitCore/ui/app/client-modifier'

interface Props {
  /** Displayed playback position (drives the playheads). */
  positionSec: number | null
  /**
   * new-project NP5.2 (NP-D10: «тулбар-кнопки новых команд читают реестр»): РЕЕСТР КОМАНД
   * редактора, собранный страницей.
   *
   * Объявленным пропом, а не через provide/inject и не второй сборкой на месте: реестру нужны
   * предикаты и обработчики уровня СТРАНИЦЫ (openFile/canExport/selectedPoint/…), которых у панели
   * нет и быть не должно, а вторая сборка была бы второй правдой о годности команд. NP3.5 назвал
   * этот проп недостающим звеном — вот оно.
   *
   * Необязательный и с умолчанием `[]`: панель обязана рисоваться и без реестра (кнопки новых
   * команд тогда просто нет). Умолчание НЕ `undefined` — иначе каждый потребитель ниже завёл бы
   * свою ветку «а был ли реестр».
   */
  commands?: readonly EditorCommand[]
  /**
   * editor-tabs ET2.5 (ET-D9): панель — ВКЛАДКИ; хоткеи окна слушает только панель активной вкладки
   * (слушатели снимаются, пока она не активна). В фазе 2 и в режиме «Выгружать» смонтирована одна
   * панель — активной вкладки; фоновые смонтированные панели появятся в «Модель и картинка» (ET4.1).
   * Умолчание `true`: отсутствующий boolean-проп Vue приводит к `false`, а панель без вкладок обязана
   * слышать клавиши, как сегодня.
   */
  active?: boolean
  /**
   * voice-command-write-wait VCW-D6 (F-0143, QA-I117): команды над голосами, поданные и ещё не применённые, — очередь
   * страницы (AudioPage), схлопнутая по голосу и полю. Переключатели панели («Без звука», галка формы дорожки, соло
   * Shift+S) считаются от «дамп + ждущее»: второй щелчок за время ожидания записи отменяет первый (VCW-D5). Ждущее
   * другого файла панель не читает. Умолчание `null` — ждущего нет, всё от дампа, как прежде.
   */
  pendingVoiceState?: PendingVoiceState | null
}
const props = withDefaults(defineProps<Props>(), { commands: () => [], active: true, pendingVoiceState: null })
const emit = defineEmits<{
  (event: 'seek', sec: number): void
  /** Space hotkey — AudioPage owns the transport, so toggling play is delegated up. */
  (event: 'toggle-play'): void
  /** AH5.2 (AH-D1): X — a full STOP, as opposed to Space's pause. Transport lives in AudioPage. */
  (event: 'transport-stop'): void
  /** AH5.2: P — pause / resume only, never a start. */
  (event: 'transport-pause'): void
  /** AH5.2 (AH-D5): Shift+Space / B — play a region, optionally looped. Local wav/flac only. */
  (event: 'play-region', region: { startSec: number; endSec: number; loop: boolean }): void
  /** BK8a: per-voice playback mute (persisted voice_mute). AudioPage owns the schedule patch+reload. */
  (event: 'patch-voice-state', patch: { voiceId: number; muted?: boolean; hidden?: boolean; color?: string }): void
  /** BK8a: batch mute for a multi-voice lane — one server round-trip + reload. */
  (event: 'patch-voice-state-batch', patches: readonly { voiceId: number; muted?: boolean; hidden?: boolean; color?: string }[]): void
  /**
   * new-project NP5.2 (NP-D13): «Удалить голос» из выпадашки дорожки. Наверх, потому что ВОПРОС
   * («точки есть — подтверди») и само удаление обязаны быть ОДНИМ жестом с пунктом меню «Удалить…»:
   * две реализации подтверждения разошлись бы молча, и одна из них однажды перестала бы спрашивать.
   * Панель отвечает только за адрес — какой голос этой дорожки (`laneRemovalVoiceId`).
   */
  (event: 'remove-voice', voiceId: number): void
}>()

// Aliases keep the moved template byte-identical to the frozen original.
const displayedPositionSec = computed(() => props.positionSec)
// SK2.4 (seek-any-graph, SK-D3): the `canSeek` prop and its alias are GONE from HERE. They fed
// exactly one thing — :seekable on the two overall stacks — and SK2.2 made that unconditionally
// true, because clickability must not depend on the transport (owner 2026-08-22). Whether a click
// has anywhere to go is decided inside the graph by its own data gate, not by a transport flag
// threaded down from the page. The flag itself still exists one layer up (use-audio-transport ->
// stores/audio): BodyMonitorCore's MonitoringPage gates the classic schedule editor on it.
// GT10.32 (owner 2026-07-12): the Tracks editor keeps a PERSISTENT local playhead so clicking a
// curve (or arrow-key seek) places a visible position cursor even when the transport is STOPPED —
// the shared optimistic seek reverts to 0 once the transport is idle, which made the cursor snap
// back to 0. (gtrackPlayheadSec + the reactivity live after the audio store is created below.)
// editor-tabs ET3.4 (ET-D3, п. 14): the cursor lives in the audio store per TAB (`tabPlayheadFor`) —
// Play in a non-playing tab starts from it, and it survives the tab's panel being unloaded. Declared
// below, after `audio`.
// GT10.28 (owner req. 77): after "+ lane" adds an (empty) lane, scroll the editor to it and flash a
// highlight so the user sees where the new lane landed.
const newLaneId = ref<number | null>(null)
let newLaneTimer: ReturnType<typeof setTimeout> | null = null
function onAddLane(): void {
  const id = gtracks.addLane()
  newLaneId.value = id
  if (newLaneTimer !== null) clearTimeout(newLaneTimer)
  newLaneTimer = setTimeout(() => { newLaneId.value = null; newLaneTimer = null }, 1800)
  void nextTick(() => {
    document.querySelector(`[data-gtrack-lane-wrap="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
}
// GT10.44 (owner 2026-07-13): the trash icon fully removes the lane (no confirm) but offers an
// immediate Undo via the notification, restoring it at its previous position.
// owner 2026-07-29: the header's trash icon is gone, so the lane settings dialog is the only way to
// delete a lane — and it now goes through here rather than calling removeLane directly, so the undo
// toast does not disappear together with the icon. It is the only way back: a removed lane leaves
// `lanes` entirely, so it shows up in neither the visible nor the hidden list.
function onRemoveLane(id: number): void {
  const removed = gtracks.removeLane(id)
  if (removed === null) return
  $q.notify({
    type: 'info',
    message: t('audio.gtrackLaneRemoved'),
    timeout: 6000,
    actions: [{ label: t('audio.gtrackUndo'), color: 'white', handler: () => gtracks.restoreLane(removed.lane, removed.index) }],
  })
}

// ── new-project NP5.2 (NP-D9/NP-D13): голос в тулбаре и в выпадашке дорожки ─────────────────────
//
// Здесь только проводка. Правила — в `composables/voice-actions.ts` (чистые, с юнитом), реестр
// команд собирает страница, а подтверждение удаления ведёт она же: вопрос обязан быть ОДИН на оба
// входа — пункт меню «Удалить…» и этот.

/** NP-D10: команда «Добавить голос…» из реестра; `null` — реестра панели не дали (кнопки нет). */
const addVoiceCommand = computed<EditorCommand | null>(
  () => props.commands.find((aCommand) => aCommand.id === 'project.addVoice') ?? null,
)

/**
 * NP-D13: какой голос уберёт «Удалить голос» ЭТОЙ дорожки, и как его зовут.
 *
 * Берутся РАЗРЕШЁННЫЕ голоса дорожки (`voices`), а не `voiceIds`: id, за которым в расписании
 * голоса нет, — не голос, и предлагать удалить его значило бы обещать несбыточное (та же оговорка,
 * с которой NP4.1 подаёт голоса в правило текущего голоса).
 */
function laneRemovableVoice(aLane: ResolvedGTrackLane): { voiceId: number; name: string } | null {
  const voiceId = laneRemovalVoiceId(aLane.voices.map((v) => v.id), gtracks.selection.value?.voiceId ?? null)
  if (voiceId === null) return null
  const plan = planVoiceRemoval(gtracks.getVoice(voiceId))
  return plan === null ? null : { voiceId: plan.voiceId, name: plan.name }
}
function laneRemovableVoiceName(aLane: ResolvedGTrackLane): string | null {
  return laneRemovableVoice(aLane)?.name ?? null
}
function onRemoveVoiceOfLane(aLane: ResolvedGTrackLane): void {
  const target = laneRemovableVoice(aLane)
  if (target === null) return
  emit('remove-voice', target.voiceId)
}

function handleSeek(aSec: number): void {
  localPlayheadSec.value = aSec // persistent local cursor (survives an idle transport)
  // editor-tabs ET2.5 (ET-D3, п. 14 владельца): клик по графику в НЕиграющей вкладке ставит только её
  // локальный плейхед — играющий файл (другая вкладка, файл хоста ЭЭГ/replay) не перематывается.
  if (!transportIsOurs.value) return
  // GT10.32 (owner 2026-07-12) gated the REAL seek to a live session, because seeking an idle
  // gnaural raised "Gnaural session is not active". That made the cursor purely cosmetic while
  // stopped: the session never learned where it was, so Play rewound to 0 and the playhead
  // snapped back the moment transportState turned 'playing' (see gtrackPlayheadSec below).
  // Owner 2026-07-15: the server now records an idle seek instead of erroring, and replays it
  // right after `load`, so the seek must always go through.
  emit('seek', aSec)
}

// GT-D10: OWN storage keys — never shared with the frozen Spectrogram tab.
// GCY4.3: every key of this panel is named by the host (view-keys.ts), here in setup.
const STORAGE_TRACKS_SPECTROGRAM_TRACK_HEIGHTS = viewKey('tracks-spectrogram-track-heights')
// Audacity-like default spectrogram track height (per channel), in px (SF5.1).
const SPECTROGRAM_TRACK_HEIGHT_DEFAULT = 260
const SPECTROGRAM_TRACK_HEIGHT_MIN = 120
const SPECTROGRAM_TRACK_HEIGHT_MAX = 1200

// SS1.1: the async-panel machinery (AsyncPanelLoading + createAsyncPanel) went with the
// «Параметры» flyout — SpectrogramSettingsPanel was its only user. The panel stays lazily loaded,
// now by SpectrumSettingsDialog, so nothing about its loading behaviour changed.

function clampTrackHeight(aValue: number): number {
  return Math.max(SPECTROGRAM_TRACK_HEIGHT_MIN, Math.min(SPECTROGRAM_TRACK_HEIGHT_MAX, Math.round(aValue)))
}

function loadStoredSpectrogramTrackHeights(): number[] {
  try {
    const raw = localStorage.getItem(STORAGE_TRACKS_SPECTROGRAM_TRACK_HEIGHTS)
    if (raw === null) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map(clampTrackHeight)
  } catch {
    return []
  }
}

function persistSpectrogramTrackHeights(aHeights: readonly number[]): void {
  try {
    localStorage.setItem(STORAGE_TRACKS_SPECTROGRAM_TRACK_HEIGHTS, JSON.stringify(aHeights))
  } catch {
    // Ignore storage failures and keep the in-memory heights working.
  }
}

const { t } = useI18n()
const $q = useQuasar()
const audio = useAudioStore()
const localPlayheadSec = computed<number | null>({
  get: () => audio.tabPlayheadFor(gtracks.filePath.value),
  set: (aSec) => audio.setTabPlayhead(gtracks.filePath.value, aSec),
})
// GT10.32 (owner 2026-07-12): the Tracks playhead shows the real position while playing, else the
// persistent local cursor (handleSeek above). Declared here — the immediate watch getters need the
// audio store, so this must come AFTER `audio` is created (else a TDZ ReferenceError at setup).
//
// editor-tabs ET2.5 (ET-D3): «показан» и «играет» — два значения. Транспорт принадлежит этой панели, если
// играет файл её вкладки (путь её слоя) или не играет ничего; иначе (играет другая вкладка, файл хоста
// ЭЭГ/replay — ET-D21) плейхед транспорта здесь не рисуется — только свой локальный, поставленный кликом.
// Сброс локального плейхеда при смене файла (прежний наблюдатель `displayFilePath`) не нужен: панель
// монтируется по вкладке (`:key` — путь), и у файла своя панель со своим плейхедом.
const transportIsOurs = computed(() => {
  const playing = audio.playingFilePath
  return playing === null || isSameProjectPath(playing, gtracks.filePath.value)
})
const gtrackPlayheadSec = computed(() => {
  if (!transportIsOurs.value) return localPlayheadSec.value
  return audio.transportState === 'playing' ? displayedPositionSec.value : (localPlayheadSec.value ?? displayedPositionSec.value)
})
watch(() => audio.transportState, (st) => { if (st === 'playing' && transportIsOurs.value) localPlayheadSec.value = null })
const spectrogramStore = useSpectrogramStore()
// SG3.1 (SG-D7): per-channel individual overrides for the overall spectrogram (else the program level).
const spectrumOverrides = useOverallSpectrumOverridesStore()
// SA3.1 (F-0032): тихий индикатор «готовлю звук N из M» в шапке общей волны — пока он горит,
// выход из программы теряет подготовку звука, и следующее открытие платит полным синтезом.
const soundPrep = useSoundPrep()
// GT2.2: gtrack editor lanes for the open .gnaural, shown in the spectrogram stack alongside the
// waveform + spectrum (GT-D2). Lanes appear only for a gnaural file with a loaded schedule.
// PW5.6 (PW-D10): the AudioPage-hosted «Список треков» panel and this tab edit the SAME gtrack state.
// editor-tabs ET2.2 (ET-D9): the layer of THIS panel's tab, from whoever mounts the panel
// (provideGtrackLanes); the page hands the active tab's facade until ET2.5 mounts a panel per tab.
const gtracks = injectGtrackLanes()
// editor-tabs ET4.1 (ET-D4, «Модель и картинка»): панель ФОНОВОЙ вкладки смонтирована, но скрыта, и
// показывает СВОЙ файл, а не «показанный» стором (`audio.displayFilePath` — файл активной вкладки). У
// активной панели всё буква в букву как раньше (в том числе прикол показа к запасному wav у flac, пока он
// играет); у фоновой — путь, вид и расписание её вкладки, неизменные, пока она в фоне: ни один
// наблюдатель пути в скрытой панели от переключения вкладок не срабатывает.
// Фоновая панель живёт в KeepAlive страницы (её разметки в документе нет, экземпляр цел): «активна» —
// это и проп, и то, что KeepAlive её не убрал (onDeactivated/onActivated — неотрендеренному экземпляру
// новые пропсы не приходят).
const keptAliveActive = ref(true)
onActivated(() => { keptAliveActive.value = true })
onDeactivated(() => { keptAliveActive.value = false })
// И главное — активна только панель вкладки, которая сейчас АКТИВНА В СТОРЕ. Стор меняет показанный файл
// сразу, а KeepAlive сообщает уходящей панели о деактивации в конце того же цикла отрисовки: без этого
// условия уходящая панель в этом промежутке взяла бы `audio.displayFilePath` — файл НОВОЙ вкладки — и её
// графики открыли бы чужой файл, стерев свой кадр (замерено пробой ET4.1: часы на обоих каналах при возврате).
const ownTabShown = computed(() => {
  const own = gtracks.filePath.value
  const tab = audio.activeTab
  return own === null ? tab === null : tab !== null && isSameProjectPath(tab.path, own)
})
const panelActive = computed(() => props.active && keptAliveActive.value && ownTabShown.value)
provideTabPanelActive(panelActive)
const panelFilePath = computed<string | null>(() => (panelActive.value ? audio.displayFilePath : gtracks.filePath.value))
const panelMode = computed(() => {
  if (panelActive.value) return audio.displayMode
  const path = gtracks.filePath.value
  return path === null ? null : (audio.editorTabs.find((aTab) => isSameProjectPath(aTab.path, path))?.fileKind ?? null)
})
const panelSchedule = computed(() => {
  if (panelActive.value) return audio.gnauralSchedule
  const path = gtracks.filePath.value
  return panelMode.value === 'gnaural' && path !== null ? audio.gnauralScheduleFor(path) : null
})
// VCW-D6 (F-0143): ждущее состояние голосов — только своего файла. Объявлено здесь, рядом с дампом, а не у
// isVoiceMuted ниже: читающие его computed могут вычисляться ещё в setup, и const ниже был бы в TDZ.
const panelPendingVoiceState = computed<PendingVoiceState | null>(() => {
  const pending = props.pendingVoiceState
  const path = panelFilePath.value
  return pending !== null && path !== null && isSameProjectPath(pending.filePath, path) ? pending : null
})
// graph-dragbars GD1.2/GD4.2 (GD-D2): every order the drag bars can change, per open file — the
// vertical sequence of blocks, the graphs inside a lane, and the L/R channels of an overall stack.
// Created HERE, with the stores, rather than beside the render model that consumes it: the channel
// order below is derived from it, and anything watching that order evaluates its source during
// setup — a `const` declared further down would be in its temporal dead zone, which is a crash that
// vue-tsc and the build both call clean.
const graphLayout = useGraphLayout(computed(() => panelFilePath.value))
const showGtracks = computed(() => panelMode.value === 'gnaural' && gtracks.visibleLanes.value.length > 0)
// PW5.6c: «Список треков» is hosted at the AudioPage level (dockable full editor height, cross-tab);
// this shared store is toggled by the header button below.
const tracksListPanel = useTracksListPanelState()
// JF6.4: �!2>9AB20 @0A?8A0=8O�  the toolbar toggle right of �!?8A>: B@5:>2�.
const schedulePropsPanel = useSchedulePropsPanelState()
// UG3.1: «Журнал операций» — the same AudioPage-hosted pattern; the toolbar button only toggles.
const undoJournalPanel = useUndoJournalPanelState()
// PI2.3 (point-inspector-panel): the «Параметры точки» panel is AudioPage-hosted; this toggle
// (PI-D7: user-controlled, decoupled from the selection) flips its shared open state.
const pointInspectorPanel = usePointInspectorPanelState()

// GT9.2 (owner req. 42, GT-D21): schedule-problems (lint). Диагностики живые (релинт на каждую
// правку); сам список — в LintProblemsPanel, здесь остался только бейдж со счётчиком.
// LP1.1 (lint-problems-panel, LP-D2): бейдж теперь переключает СТАНДАРТНОЕ окно @panel,
// захостенное в AudioPage. usePanelWindowState — модульный синглтон, поэтому тулбар здесь и
// хост там видят один объект без пропов (как кнопка `tune` у панели спектра, SS-D1).
const lintProblemsPanel = useLintProblemsPanelState()
// new-project NP-D7: уровней у диагностики теперь три, и бейдж обязан различать все три.
// Файл, где есть только `info` (голос без точек, голос из одной точки), светил жёлтым
// «warning» — предупреждением о том, чего нет.
const diagnosticsSeverity = computed<'error' | 'warning' | 'info' | null>(() => {
  const ds = gtracks.diagnostics.value
  if (ds.some((d) => d.severity === 'error')) return 'error'
  if (ds.some((d) => d.severity === 'warning')) return 'warning'
  return ds.length > 0 ? 'info' : null
})
// LP3.4 (LP-D12): бейдж живёт, пока есть ХОТЬ ЧТО-ТО — видимое или скрытое. Иначе, спрятав
// последнюю проблему, пользователь теряет единственную дорогу назад: панель открывается только
// отсюда. Когда видимых не осталось, бейдж серый и показывает, сколько скрыто.
const diagnosticsBadgeCount = computed<number>(() =>
  gtracks.diagnostics.value.length > 0 ? gtracks.diagnostics.value.length : gtracks.ignoredDiagnostics.value.length,
)
const diagnosticsBadgeColor = computed<string>(() =>
  diagnosticsSeverity.value === 'error' ? 'negative'
    : diagnosticsSeverity.value === 'warning' ? 'warning'
      : diagnosticsSeverity.value === 'info' ? 'info' : 'grey',
)

// JPI2.1 (JPI-D2): the journal refused to apply a step whose points this state does not have — the
// state is untouched, but «I pressed undo and nothing happened» is exactly the complaint F-0003
// started from, so it must not be silent. The composable stays Quasar-free; the notice lives here.
watch(() => gtracks.journalReplayRefused.value, (refused) => {
  if (refused === null) return
  $q.notify({ type: 'warning', message: t('audio.journalReplayRefused'), timeout: 6000 })
})

// pcm-viz PCV2.3 (PCV-D8, owner п. 11 — «Запросить все клипы»): the timbre colour of a clip is its centroid
// on the log scale of the whole project's centroid range, so the colour must not depend on which lanes are
// open. As soon as ANY visible lane shows clips on its volume graph, the summaries of ALL the project's PCM
// voices are asked for (the store runs three at a time; a path already held costs nothing). No lane shows
// clips — nothing is asked and no scale is built.
const clipSummaryStore = getClipSummaryStore()
const projectClipPaths = computed<readonly string[]>(() => [
  ...new Set(
    gtracks.voices.value
      .filter((v) => v.typeIndex === PCM_TYPE_INDEX && v.audioFilePath !== '')
      .map((v) => v.audioFilePath),
  ),
])
// PCV-D15: the clip lane ('clips') shows clips whatever the «Капсулы» switch says; the clip strip shows them in any mode.
const anyLaneShowsClips = computed(() => gtracks.visibleLanes.value.some((l) => (l.clipBand && l.modes.includes('volume')) || (l.clipBandAvailable && l.modes.includes('clips')) || (l.clipStrip && !l.curvesHidden)))
// pcm-viz PCV3.2 (PCV-D9, PCV-D13): the «Партитура» overall graph exists only when the schedule has a PCM voice and
// the server knows the clip-summary route; it is shown when it is not hidden (hidden by default, PCV-D9). These
// are declared HERE, before the watch below that reads them at setup (a later const would be a TDZ crash).
// `overallGraphs` moved up from the overall-graphs section for the same reason. The boolean `scoreAvailable`
// recomputes on every point drag but wakes its readers (the block order, the focus stops) only when it flips.
const overallGraphs = useOverallGraphs()
const scoreAvailable = computed(() =>
  panelMode.value === 'gnaural'
  && !clipSummaryStore.routeMissing
  && gtracks.voices.value.some((v) => v.typeIndex === PCM_TYPE_INDEX),
)
const scoreVisible = computed(() => scoreAvailable.value && !overallGraphs.isHidden(OVERALL_SCORE_GRAPH.id))
// pcm-viz PCV3.4 (PCV-D9, PCV-D11, PCV-D13): «Громкость по голосам» exists under exactly the score's conditions (a PCM voice,
// gnaural mode, the clip-summary route known) — it reads the same summaries — and is hidden by default likewise.
const voiceLevelsAvailable = computed(() => scoreAvailable.value)
const voiceLevelsVisible = computed(() => voiceLevelsAvailable.value && !overallGraphs.isHidden(OVERALL_VOICE_LEVELS_GRAPH.id))
/** The schedule's overall volume as the engine applies it — the stream's dBFS are the output's. */
const voiceLevelsMaster = computed(() => voiceLevelMaster(gtracks.scheduleMeta.value))
// pcm-viz PCV3.5 (PCV-D9, PCV-D12, PCV-D13): «Стерео-карта» — the same conditions as the score and the voice levels (a PCM
// voice, gnaural mode, the clip-summary route known; hidden by default). Declared here for the same reason: TDZ.
const stereoMapAvailable = computed(() => scoreAvailable.value)
const stereoMapVisible = computed(() => stereoMapAvailable.value && !overallGraphs.isHidden(OVERALL_STEREO_MAP_GRAPH.id))
/** Does a registry graph exist in this document at all? The wave and the spectrum always do (their own gates are
 *  `overallGraphVisible`); the hidden list and fold-all must not touch a graph that is absent. */
const overallGraphAvailable = computed<ReadonlyMap<string, boolean>>(() => new Map([
  [OVERALL_WAVE_GRAPH.id, true],
  [OVERALL_SPECTRUM_GRAPH.id, true],
  [OVERALL_SCORE_GRAPH.id, scoreAvailable.value],
  [OVERALL_VOICE_LEVELS_GRAPH.id, voiceLevelsAvailable.value],
  [OVERALL_STEREO_MAP_GRAPH.id, stereoMapAvailable.value],
]))
/** Something on screen needs the clips' summaries (the lanes' clip views, the score, the voice levels or the stereo map) — the timbre scale is the project's. */
const clipsWanted = computed(() => anyLaneShowsClips.value || scoreVisible.value || voiceLevelsVisible.value || stereoMapVisible.value)
/** The project's timbre scale (null: nothing shows clips, or no centroid is known yet) — to every GTrackView and the score. */
const clipTimbre = computed(() => {
  if (!clipsWanted.value) return null
  return pcmTimbreScale(projectClipPaths.value.map((path) => {
    const entry = clipSummaryStore.entry(path)
    return entry?.state === 'ready' ? entry.summary.centroidHz : null
  }))
})
watch([clipsWanted, () => projectClipPaths.value.join('\n')], () => {
  if (!clipsWanted.value) return
  for (const path of projectClipPaths.value) clipSummaryStore.request(path)
}, { immediate: true })
// LP1.2 (LP-D4): navigateToDiagnostic / isDiagFixable / fixDiagnostic переехали в
// LintProblemsPanel.vue вместе со списком — они трогают только общий синглтон gtracks,
// и держать их здесь значило бы кормить панель через хост, которого больше нет.

// PI1.1 (point-inspector-panel): the inspector's model/form state + logic now lives in a shared
// singleton composable (use-point-inspector.ts) so the AudioPage-hosted PanelWindow and this tab share
// ONE instance (PI-D5). We re-expose its members under the same names the template/handlers already use.
// What stays HERE: the $q/i18n preparse confirm and the thin open/add-point event wrappers. PI2.4
// removed the bespoke <aside> + its title-bar drag; the panel chrome is PanelWindow's now, so we keep
// only the inspector members the window key handlers + open wrappers still touch.
const {
  inspectorMode,
  setTarget,
  closeInspector,
  undoWithFocus,
  redoWithFocus,
} = usePointInspector()

// pcm-viz PCV3.2 (PCV-D10, PCV-D19): a click on a block of the score selects the voice's launch point on the NEAREST
// visible lane that holds the voice — the way a click on a problem in the «Проблемы» panel finds its point
// (LintProblemsPanel.navigateToDiagnostic) — and opens «Свойства точки» there, as a click on a vertex does. A voice
// no lane shows: the same hint as the problems panel gives.
function onScoreSelectPoint(p: GTrackPointRef): void {
  const lane = gtracks.visibleLanes.value.find((l) => l.voiceIds.includes(p.voiceId))
  if (lane === undefined) {
    $q.notify({ type: 'info', message: t('audio.gtrackProblemVoiceHidden') })
    return
  }
  gtracks.clearMultiSelection()
  openPointDialog(lane.id, p)
}
// GT3.7: a generated (preparse) voice is locked — offer to fix it instead of opening the editor (its
// points can't be edited until baked into concrete entries). The confirm needs Quasar+i18n, so the gate
// stays in the component; the editable case delegates to the shared inspector.
function openPointDialog(laneId: number, p: GTrackPointRef): void {
  if (gtracks.isVoicePreparse(p.voiceId)) {
    promptFixPreparse(p.voiceId)
    return
  }
  // PI-D7: a point click (or a just-inserted node) auto-opens the panel if the user had it closed.
  pointInspectorPanel.open = true
  setTarget(laneId, p)
}
// GT3.7 (owner req. 11 / R6): fixing bakes the generator's expansion into concrete points and loses the
// generator node on Save — irreversible, so confirm first.
function promptFixPreparse(voiceId: number): void {
  $q.dialog({
    title: t('audio.gtrackFixTitle'),
    message: t('audio.gtrackFixWarning'),
    ok: { label: t('audio.gtrackFix'), color: 'primary' },
    cancel: { label: t('audio.cancel'), flat: true }, // GT10.1 (owner req. 60): localized Cancel
    persistent: true,
  }).onOk(() => {
    if (gtracks.fixPreparseVoice(voiceId)) {
      $q.notify({ type: 'positive', message: t('audio.gtrackFixed') })
    }
  })
}
// GT10.31 (owner req. 80): adding a point (Ctrl-click on a curve) opens its dialog immediately.
// insertPointAt selects the new point on success, so the dialog targets it from the selection.
function onAddPoint(laneId: number, e: GTrackAddPoint): void {
  if (!gtracks.insertPointAt(laneId, e.voiceId, e.timeSec)) return
  const sel = gtracks.selection.value
  if (sel !== null) openPointDialog(laneId, { voiceId: sel.voiceId, pointIndex: sel.pointIndex })
}

// --- new-project NP6.2 (NP-D14): режим Free Hand ------------------------------------------------
//
// СОСТОЯНИЕ ЛОКАЛЬНОЕ И НЕ ПЕРСИСТИТСЯ (NP-D14 дословно). Это не упущение: режим меняет смысл
// ОДИНОЧНОГО КЛИКА по любому графику — пережив перезапуск, он встретил бы владельца молчащим
// плейхедом и точками, которых тот не просил. Прецедент рядом — `hotkeyHelpOpen`.
const freeHand = ref(false)

// Отказ правила живёт СЕКУНДЫ и гаснет сам: статус-строка — не журнал, а последняя реплика. Сроком
// взят тот же, что у самого длинного notify этой панели (journalReplayRefused), чтобы «сколько
// висит сообщение» не стало третьим числом в файле.
const FREE_HAND_NOTICE_MS = 6000
const freeHandNotice = ref<string | null>(null)
let freeHandNoticeTimer: ReturnType<typeof setTimeout> | null = null
function clearFreeHandNotice(): void {
  if (freeHandNoticeTimer !== null) clearTimeout(freeHandNoticeTimer)
  freeHandNoticeTimer = null
  freeHandNotice.value = null
}
function showFreeHandNotice(aMessage: string): void {
  clearFreeHandNotice()
  freeHandNotice.value = aMessage
  freeHandNoticeTimer = setTimeout(() => { freeHandNotice.value = null }, FREE_HAND_NOTICE_MS)
}

/** ЕДИНСТВЕННЫЙ вход в переключение режима: кнопка тулбара, хоткей `A` и Escape зовут его, а не
 *  трогают `freeHand` каждый по-своему — иначе «гасить отказ при выходе» пришлось бы помнить трижды. */
function setFreeHand(aOn: boolean): void {
  // NP7.11 (NP-D39): with the mode the time axis changes length (spectrogramShared.axisSec), and the
  // view moves onto the new one by freeHandToggleView — the whole view stays whole, anything else is
  // clamped. What counted as «the whole» of the OLD axis is read before the switch: on the way in it
  // is the shorter of the schedule and its audio (a whole view set by either counts — the rule's
  // header says why), on the way out it is the mode's own axis. The way out lands on everything
  // drawn (drawnEndSec) — the curves' own full window when the file opens is the schedule's — and
  // not on the panel's audio-length axis: where the audio stops short of the schedule, that one
  // would crop curves that were on screen before the mode was entered.
  const switches = freeHand.value !== aOn
  const wholeSec = aOn
    ? Math.min(spectrogramDuration.value, gtracks.durationSec.value || spectrogramDuration.value)
    : viewAxisSec.value
  freeHand.value = aOn
  clearFreeHandNotice()
  if (switches) {
    const toSec = aOn ? viewAxisSec.value : drawnEndSec.value
    spectrogramShared.view.value = freeHandToggleView(spectrogramShared.view.value, wholeSec, toSec)
  }
}

// Режим живёт только у расписания: у wav/flac кривых нет, кнопка тулбара и хоткей там выключены
// (`v-if` / `when` по displayMode). Без этого владелец, открывший wav из включённого режима, унёс бы
// в новый документ и подавленный `seek`, и строку состояния, обещающую точку по клику, — при том что
// выключить режим стало бы нечем: кнопки на месте нет.
watch(() => panelMode.value, (aMode) => { if (aMode !== 'gnaural') setFreeHand(false) })

/**
 * NP-D14: что показывает статус-строка. Отказ правила сильнее пояснения режима — он и новее, и
 * относится к только что сделанному жесту; вне режима строка пуста. NP7.7 (NP-D32): тем же каналом
 * идёт ответ на клик, чьё значение забрал цикличный хвост, — это тоже реплика про последний жест, и
 * цветом отказа она выделена по праву: владелец просил одно значение, а получил другое.
 *
 * Пояснение про подавленный `seek` — ответ на открытый вопрос плана («клики по пустому месту
 * перестают двигать плейхед в режиме — уточнить в статус-баре и подсказке кнопки»), и подпись у
 * него ОДНА на оба места: подсказка кнопки берёт тот же ключ.
 */
const statusHint = computed(() => {
  if (freeHandNotice.value !== null) return freeHandNotice.value
  return freeHand.value ? t('audio.freeHandHint') : ''
})

/**
 * Клик в режиме. Вся арифметика (какая кривая, вставка или дописывание в конец, какие значения)
 * живёт в опе слоя дорожек и в чистом правиле за ним; здесь только то, чего там быть не может, —
 * СЛОВА. `openPointDialog` отсюда не зовётся вовсе: NP-D14 требует, чтобы панель точки в режиме не
 * открывалась, и это видно прямо в тексте, а не выводится из поведения опа.
 *
 * `blocked` молчит намеренно: это не «здесь нельзя», а «не с этим голосом» (генератор GT3.7 заперт,
 * и у него свой разговор — «сделать редактируемым» по Ctrl-жесту). Сказать про место графика тут
 * нечего, а сообщение не по адресу хуже молчания.
 */
function onFreeHandPoint(laneId: number, mode: GTrackMode, e: GTrackFreeHandPoint): void {
  // NP7.7 (NP-D32): asked BEFORE the gesture — after it the new point is already the last one, and
  // the set no longer tells an appended tail from one that was there.
  const valueWrapsToFirst = clickValueWrapsToFirst(gtracks.getVoice(e.voiceId)?.points ?? [], e.timeSec, gtracks.cyclic.value)
  const outcome = gtracks.addFreeHandPoint(laneId, e.voiceId, e.timeSec, e.value, mode)
  if (outcome === 'added' && valueWrapsToFirst) showFreeHandNotice(t('audio.freeHandCyclicTail'))
  else if (outcome === 'added') clearFreeHandNotice()
  else if (outcome === 'before-first') showFreeHandNotice(t('audio.freeHandRefusedBeforeFirst'))
  else if (outcome === 'on-point') showFreeHandNotice(t('audio.freeHandRefusedOnPoint'))
}

// VSF4.1: цвет голоса — из общего модуля (см. его шапку). Своя копия жила здесь до 2026-08-22 и
// совпадала с ним побайтово; «точка панели совпадает с кривой дорожки» держалось на этом совпадении.
// GT2.6 fix: gtracks come from the schedule, not the rendered WAV — show them even when the
// spectrogram buffer is missing (e.g. AndromedaHell renders a 868 MB WAV from 4900 loops that the
// GT7.2/GT7.4 (thin client): spectrogram metadata (channel count, duration, ready gate) comes from
// the BACKEND analysis — the client WAV decode is gone (GT7.3 moved the wave overlay to getPeaks).
const metaSpec = useSpectrogram({ refetchDebounceMs: 400, diagLabel: 'meta', active: panelActive })
const backendAnalysis = computed(() => metaSpec.analysis.value)
// GT7.4-R2 (owner 2026-07-13): bumped after a Save to force the spectrogram/waveform tracks to
// re-open (fresh render) so they reflect the just-saved edit.
// incremental-resynth IR1.2 (IR-D3): the bump is no longer global. A view's reload key is now
// reloadKeyFor(its voice set) — it only advances when a voice that view actually renders has
// changed, so editing one voice stops re-opening (re-rendering, re-decoding, re-STFT-ing) the solo
// lanes of every other voice. The counters below are the state behind that function.
const scheduleChangeSeq = ref(0)
// Seq of the last change to each voice's own content, and of the last change that affects EVERY view
// (a non-voice field like loops/overall volume, or a change in the set of voices).
const voiceChangeSeq = ref<ReadonlyMap<number, number>>(new Map())
const structuralChangeSeq = ref(0)
// ET4.1: возвратов этой панели из фона. Анализы фоновой вкладки освобождены — возврат обязан открыть их
// заново, и делает это тем же ключом перезагрузки, что «Сохранить»: каждый график переоткрывается, СОХРАНЯЯ
// кадр (IR5.2), и свежие тайлы заменяют его. Входит в ключ каждого графика.
const activationSeq = ref(0)
/**
 * The reload key for a view rendering `aVoiceIds`. An empty/absent set means the full mix (see
 * mixVoiceIds), which every content change affects; otherwise only the voices in the set count.
 */
function reloadKeyFor(aVoiceIds?: readonly number[]): number {
  // ET4.1: ключ — пара (возвраты, правки), сложенная в число: правки растут на 1, возвраты сдвигают на 1e6.
  const activation = activationSeq.value * 1_000_000
  if (aVoiceIds === undefined || aVoiceIds.length === 0) return activation + scheduleChangeSeq.value
  let seq = structuralChangeSeq.value
  const seqByVoice = voiceChangeSeq.value
  for (const voiceId of aVoiceIds) seq = Math.max(seq, seqByVoice.get(voiceId) ?? 0)
  return activation + seq
}
// The backend render+analysis that gates the overall graphs (hasSpectrogramData) is in flight. True
// for exactly the metaSpec.open() span and cleared on BOTH success and failure (finally) so it can
// never spin forever. Drives the loading-placeholder track shown under the curve lanes while a big
// plan renders (the overall stacks below can't mount until backendAnalysis gives channel count +
// duration; SpectrogramView's own isPreparing hourglass is unreachable until then).
// SWR1.1 (F-0106): the flag belongs to the LATEST openMetaAnalysis call — a superseded call neither
// opens nor clears it, else it blanks the placeholders while the shown file is still rendering.
const metaRendering = ref(false)
let metaOpenSeq = 0
/**
 * IR5.4: `aKeepFrame` for a RELOAD of the same path (a Save). This analysis is headless — it exists
 * only to publish channel count + duration — but `hasSpectrogramData` gates the overall wave and
 * spectrum stacks and the minimap with `v-if`, so nulling it here UNMOUNTED all of them for the
 * whole render+decode+STFT span and destroyed every tile cache with them. That is what made the
 * graphs go blank on Save regardless of everything IR4.2/IR4.3/IR5.2 do further down: those caches
 * no longer existed. Keeping the frame keeps the stacks mounted; each view still re-opens itself on
 * its own reloadKey. A file switch must NOT keep it — that metadata belongs to a different file.
 */
async function openMetaAnalysis(path: string | null, aKeepFrame = false): Promise<void> {
  const mySeq = ++metaOpenSeq
  metaRendering.value = path !== null && path !== ''
  const keep = aKeepFrame && path !== null && path !== ''
  await metaSpec.close(keep ? { keepFrame: true } : undefined)
  if (mySeq !== metaOpenSeq) return // SWR1.1: a newer call owns the open and the flag
  if (path === null || path === '') return
  try {
    await metaSpec.open({ filePath: path, ...spectrogramStore.analysisParams, channel: 0 })
  } catch {
    // WS/analysis error -> no spectrogram (backend is the only source now); the reason is shown from
    // metaSpec.error in the graphs' place (metaRefusalText below, F-0169)
  } finally {
    if (mySeq === metaOpenSeq) metaRendering.value = false
  }
}
// score-levels-wait SLW1.6 (SLW-D13, D15): рендер общего микса (мета-анализ гейтит стопки волны и спектра и миникарту)
// завис или остановлен — его отказ раньше уходил молча (catch выше), стопки просто не появлялись. Теперь — текст на месте
// песочных часов, пока кадра нет; `cleared` своего ключа или «Перерисовать всё» файла — одно повторное открытие с
// сохранением кадра (IR5.2: обнулённый кадр размонтировал бы стопки вместе с их кэшами).
const metaStall = useRenderStallPlace({
  filePath: () => panelFilePath.value,
  soloVoiceIds: () => null,
  failure: () => metaSpec.errorFailure.value,
  loading: () => metaRendering.value,
  reopen: () => { void openMetaAnalysis(panelFilePath.value, true) },
})
const metaStallState = metaStall.state
const openMetaStall = metaStall.open
const metaStallVisible = computed(() => metaStallState.value !== null && !hasSpectrogramData.value)
const metaStallText = computed(() => (metaStallState.value === 'stopped'
  ? t('audio.renderStallPlaceStopped')
  : t('audio.renderStallPlaceRetrying')))
// F-0169 (SST-D5…D7): файл отказался открыться — причина на месте графиков, пока кадра нет.
const metaRefusal = useGraphRefusal({
  filePath: () => panelFilePath.value,
  error: () => metaSpec.error.value,
  failure: () => metaSpec.errorFailure.value,
  loading: () => metaRendering.value,
})
const metaRefusalText = computed(() => (metaRefusal.value === null || hasSpectrogramData.value
  ? null
  : t('audio.graphsRefused', { reason: metaRefusal.value })))
// GT7.4-R2 + owner 2026-07-13: a Save or a voice mute edits the CURRENT .gnaural in place — the
// schedule reloads but the path is unchanged, so the backend wave/spectrum (render cache is
// mtime-keyed) would stay stale. Bump the reload key + re-open the meta analysis on same-path
// schedule changes to force a fresh render (muted voices drop out of the mix). A file switch changes
// the path and is handled by the displayFilePath watch + each view's own filePath watch, so guard on
// the path to avoid a redundant double render on open.
let lastSchedulePath: string | null = panelFilePath.value
// Owner 2026-07-15: compare the schedule's CONTENT, not the object identity. Gnaural re-emits the
// schedule on every `load` — i.e. on every first Play of a file — with identical data, which used
// to bump the key and re-run the whole STFT for nothing (visible as the graphs redrawing on Play).
// The two cases this watch exists for (a Save, a voice mute) both change the content, so they still
// fire; a replay does not.
const scheduleSignature = (aSchedule: unknown): string => (aSchedule == null ? '' : JSON.stringify(aSchedule))
// IR1.2: the same content comparison, split per voice. `voices` holds each voice's own signature;
// `structural` holds everything else (overall volume/stereo swap/cyclic/... plus the ORDER and SET
// of voice ids) — a change there can move any view's audio, so it bumps them all.
// F-0009: the projection itself now lives in composables/schedule-audible-parts.ts, where it can be
// unit-tested, and it drops what CANNOT be heard (title/author/description/loops and the derived
// totals). Those used to bump `structural` and re-open every view for a schedule that sounds
// identical — measured on the owner's ForestMeditation: `voicesChanged=none` followed by a full
// re-render of a 264 MB mix.
const scheduleParts = scheduleAudibleParts
let lastScheduleSignature = scheduleSignature(panelSchedule.value)
let lastScheduleParts = scheduleParts(panelSchedule.value)
// IR7.4: the previous schedule OBJECT (not just its signature) — the optimistic edit hint needs the
// entries' absolute times, which a signature has thrown away.
let lastScheduleData: GnauralScheduleData | null = panelSchedule.value ?? null
watch(() => panelSchedule.value, (schedule) => {
  const path = panelFilePath.value
  const signature = scheduleSignature(schedule)
  const contentChanged = signature !== lastScheduleSignature
  lastScheduleSignature = signature
  const parts = scheduleParts(schedule)
  const previousParts = lastScheduleParts
  lastScheduleParts = parts
  const previousData = lastScheduleData
  lastScheduleData = schedule ?? null

  // F-0009: a content change is not automatically an AUDIBLE change. The schedule's own metadata
  // (title/author/description) and the repeat count leave every rendered sample where it was, and
  // re-opening the meta analysis for them is what put the hourglass over an untouched picture.
  const audibleEdit = audiblyChanged(previousParts, parts)
  // ET4.1: в фоне ничего не переоткрываем — анализы освобождены; возврат переоткроет всё по своему ключу.
  if (!panelActive.value) {
    lastSchedulePath = path
    return
  }
  if (contentChanged && !audibleEdit && path !== null && path === lastSchedulePath) {
    resynthDiag('panel', 'schedule changed, but NOTHING AUDIBLE (no reload keys, no re-open)')
    lastSchedulePath = path
    return
  }

  if (contentChanged && path !== null && path === lastSchedulePath) {
    const seq = scheduleChangeSeq.value + 1
    scheduleChangeSeq.value = seq
    if (parts.structural !== previousParts.structural) {
      structuralChangeSeq.value = seq
    }
    const nextByVoice = new Map(voiceChangeSeq.value)
    for (const [voiceId, voiceSignature] of parts.voices) {
      if (voiceSignature !== previousParts.voices.get(voiceId)) nextByVoice.set(voiceId, seq)
    }
    voiceChangeSeq.value = nextByVoice
    // The meta analysis is the full mix — every content change moves it. Same path, so the stacks
    // stay mounted while it re-opens (IR5.4).
    // IR6.1: this is the start of a Save-triggered reload — everything after it in the trail, up to
    // the last `refetch`, is one repro.
    resynthDiagMark(`===== SAVE / schedule change (seq ${seq}) =====`)
    // IR7.4: publish the estimate BEFORE the reload keys bump, so every view already has it when its
    // own watcher fires and can blur the edited stretch in the same tick as the Save.
    spectrogramShared.editWindows.value = editHintWindows(previousData, schedule ?? null)
    resynthDiag('panel', 'edit hint', {
      windows: spectrogramShared.editWindows.value.length,
      span:
        spectrogramShared.editWindows.value
          .map((w) => `${w.startSec.toFixed(1)}..${w.endSec.toFixed(1)}`)
          .join(';') || '-',
    })
    resynthDiag('panel', 'reload keys', {
      schedule: seq,
      structural: structuralChangeSeq.value,
      voicesChanged: [...parts.voices.keys()]
        .filter((id) => parts.voices.get(id) !== previousParts.voices.get(id))
        .join(',') || 'none',
    })
    void openMetaAnalysis(path, true)
  } else if (path !== null && path === lastSchedulePath) {
    // JF8.1: a reload that brought the SAME content bumps nothing — no reload key, no re-render.
    // Since write-through the server's watcher answers our own save with exactly such a reload, so
    // this line is what separates «the second wave did nothing» from «the second wave redrew
    // everything»: if the graphs still blank after it, the cause is not the schedule content.
    resynthDiag('panel', 'schedule reloaded, content IDENTICAL (no reload keys bumped)')
  }
  lastSchedulePath = path
})
// ET4.1 (ET-D4, «Модель и картинка»): уход в фон — анализы файла на сервере освобождаются ОДНИМ сообщением
// (`spectrogram:release-file`, ET1.2): воркер отпускает и общую копию звука (F-0107). Графики закрывают
// свои анализы сами, оставляя кадр (use-spectrogram). Возврат — ключ перезагрузки и мета-анализ заново,
// оба с кадром. Подсказка правки прошлого «Сохранить» к возврату отношения не имеет — снимается, иначе
// графики размыли бы её участок как пересчитываемый.
const ws = useWsService()
let releaseSeq = 0
watch(panelActive, (aActive) => {
  const path = panelFilePath.value
  if (!aActive) {
    if (path === null || path === '') return
    // ET4.4 (ET-D4, «Держит всё»): анализы фоновой вкладки остаются открытыми — сервер сам поймёт, что файл
    // в фоне, по открытию другого файла (жертва бюджета — давняя фоновая, ET-D24). Возврат всё равно
    // переоткрывает (ниже): тёплое попадание, а если анализ вытеснили — честное повторное открытие, как в
    // «Модель и картинка».
    if (backgroundTabMode.value === 'keep-all') return
    releaseSeq += 1
    resynthDiag('panel', 'tab -> background: release-file', { file: path.split(/[\\/]/).pop() ?? path })
    ws.sendSpectrogram({ type: 'spectrogram:release-file', requestId: `tab-release-${releaseSeq}-${Date.now()}`, filePath: path, reason: 'background' })
    return
  }
  resynthDiag('panel', 'tab -> active: reopen keeping frame')
  spectrogramShared.editWindows.value = []
  activationSeq.value += 1
  void openMetaAnalysis(path, true)
})
// Backend analysis is available -> render the stack.
const hasSpectrogramData = computed(() => backendAnalysis.value !== null)
// IR6.1: THE gate that decides whether the overall stacks and the minimap exist at all. A `false`
// here is a mass unmount — every UNMOUNT line that follows is its consequence, not an independent
// event, and every tile cache under it is gone (IR-D20).
watch(hasSpectrogramData, (has) => {
  resynthDiag('panel', has ? 'gate hasSpectrogramData -> TRUE (stacks mount)' : 'gate hasSpectrogramData -> FALSE (stacks UNMOUNT)')
})
// The backend render/analysis that gates the overall stacks is in flight and nothing is on screen yet
// (no analysis, no error): show the per-graph loading placeholders. Uses metaRendering (cleared in a
// finally on success AND failure) rather than metaSpec.preparing, which stays true forever because
// the headless metaSpec never fetches tiles.
const renderPending = computed(
  () => metaRendering.value && !hasSpectrogramData.value && audio.spectrogramError === null,
)
// JF8.1: THIS is «песочные часы» — the owner's second symptom names it directly. It can only be true
// when the headless meta analysis lost its frame (hasSpectrogramData went false), which openMetaAnalysis
// is supposed to prevent on a same-path reload via keepFrame (IR5.4). Logging the transition, with the
// two inputs that produce it, turns «the hourglass appeared» into a locatable moment in the trail.
watch(renderPending, (pending) => {
  resynthDiag('panel', pending ? 'HOURGLASS on (renderPending)' : 'hourglass off', {
    metaRendering: metaRendering.value,
    hasData: hasSpectrogramData.value,
  })
})
// SF9.2: independent per-track heights; length is kept in sync with the track count
// (1 mono / 2 stereo) by a watch below. Resized by the divider + bottom handle.
const spectrogramTrackHeights = ref<number[]>(loadStoredSpectrogramTrackHeights())
// SF10.1: the shared time window (provide/inject) is driven from the common header above
// the stack. Duration comes from the decoded buffer (~ worker durationSec); good enough
// for zoom/fit view math (SpectrogramView clamps to the analysis anyway).
// Effective time span for the header zoom/fit math: the decoded WAV duration, or (when there is no
// WAV yet, e.g. gtracks-only) the schedule's single-loop duration so the shared view still works.
// GT7.2/GT7.4: duration from the backend analysis, then the gnaural schedule length (gtracks-only).
// NP7.11: declared HERE, above spectrogramShared, because the shared state derives Free Hand's axis
// from it — a computed reading a `const` declared further down is a setup-order trap.
const spectrogramDuration = computed(
  () => backendAnalysis.value?.durationSec || gtracks.durationSec.value,
)
/**
 * new-project NP7.11 (NP-D39): where everything DRAWN on the time axis ends — the schedule (its
 * longest voice, NP-D25) or its audio, whichever is longer. Usually the audio runs a fraction of a
 * second longer (measured on NP7.11: 60.09 s of audio for the 60-s points.gnaural); it fell short
 * while the engine ended the loop on the SHORTEST voice (24.056 s for a 60-s schedule with a 24-s
 * voice — fixed by NP7.12), it lags the schedule until the server re-renders after an edit, and a
 * schedule with no duration at all is rendered for the Settings' fallback length (NP-D20).
 * Free Hand's axis continues from HERE: NP-D39 asks for room past the end of the SCHEDULE, and the
 * audio alone would put the «margin» in the middle of the curves.
 *
 * NP7.13 (NP-D41): the schedule's end is read from the LIVE model (liveSchedule — its totalTimeSec is
 * derived from the points on every commit, NP-D25/syncDerivedDuration), not from gtracks.durationSec:
 * that one is the server's dump and catches up only after write-through + re-dump — measured on the
 * first NP7.13 probe run, where the axis grew a click late and the margin after a click into the
 * rightmost pixel came back at half its width. The curves themselves are drawn from the live model.
 */
const drawnEndSec = computed(() => Math.max(spectrogramDuration.value, gtracks.liveSchedule.value?.totalTimeSec ?? 0))
/**
 * new-project NP7.7 (NP-D31: «Поле "длительность" в строке состояния показывает длину расписания, а
 * не отрендеренного звука») — the status bar's one number for the end of the document: its read-only
 * field, the clamp of the position typed or stepped into it, and its auto-picked format. The rule
 * (and why the render is not it) is `statusDurationSec`; here only its inputs. The schedule is the
 * LIVE model's, like `drawnEndSec` above (NP-D41): an edit that lengthens it shows at once, not after
 * write-through and re-dump. `liveSchedule` is null exactly when the document has no schedule (the
 * lanes rebuild their model from `audio.gnauralSchedule`, which is null outside .gnaural) — then the
 * bar shows the sound.
 *
 * The clamp follows the SHOWN number, not the render: for a .gnaural what plays is the live engine
 * running the schedule, the render only feeds the graphs and lags an edit — clamping by it would
 * refuse a position in a stretch just added and already audible. What the engine itself can reach
 * is clamped once more by the transport (`clampSeekValue`, by the length the engine reported).
 */
const statusBarDurationSec = computed(() =>
  statusDurationSec(gtracks.liveSchedule.value?.totalTimeSec ?? null, spectrogramDuration.value))
// SF8.1: stacked spectrogram tracks (stereo L/R) share one time window + area
// selection so they zoom/pan/select together; reset per file so a new file starts full.
// GT-D10: this is the Tracks tab's OWN shared state (provided to ITS subtree only).
const spectrogramShared = {
  /**
   * new-project NP7.11 (NP-D39): the length of the time axis while it DIFFERS from the graphs' own
   * durations — in Free Hand it continues past `drawnEndSec` by the rule in `freeHandAxisSec`.
   * null outside the mode: every graph then bounds its view by its own duration,
   * exactly as before. It lives HERE, in the one state all graphs of the stack share, so the curves,
   * the overall wave and spectrum, the solo sub-lanes and the minimap all move over one and the same
   * axis — a per-graph copy is how their pictures would drift apart in time.
   */
  axisSec: computed<number | null>(() =>
    freeHand.value && drawnEndSec.value > 0 ? freeHandAxisSec(drawnEndSec.value) : null),
  view: ref<TimeWindow | null>(null),
  selection: ref<SpectrogramSelection | null>(null),
  commitSeq: ref(0),
  /**
   * IR7.4: the stretches the LAST schedule change touched, as the client's own optimistic estimate.
   * Every graph blurs these the moment Save happens instead of waiting ~6 s for the server's
   * authoritative windows, which arrive with the open response — practically together with the fresh
   * tiles they were supposed to announce.
   */
  editWindows: ref<readonly EditHintWindow[]>([]),
  // SF15.1: shared frequency window (bin-axis fractions) so stacked tracks freq-zoom together.
  freqView: ref<{ lo: number; hi: number } | null>(null),
}
provide('spectrogramShared', spectrogramShared)
/** NP7.11 (NP-D39): the axis the panel's OWN view commands work on (zoom buttons, fit, Zoom
 *  Normal/Toggle/to-selection, reveal, the minimap) — Free Hand's axis in the mode, the usual one
 *  outside it. Seeking and the selection commands keep `spectrogramDuration`, the status bar shows
 *  `statusBarDurationSec` (NP7.7): the margin is room to draw in, not playback time. */
const viewAxisSec = computed(() => spectrogramShared.axisSec.value ?? spectrogramDuration.value)
/**
 * new-project NP7.13 (NP-D41, владелец: «При добавлении очередной точки правее от текущей последней
 * нужно автоматически добавлять новое пустое место справа»). Клик в запасе удлиняет расписание, и
 * ось режима вырастает вслед (drawnEndSec → freeHandAxisSec) — но окно до NP7.13 оставалось на
 * старой правой границе, и после клика в крайнее правое положение места правее не было.
 *
 * Окно переезжает на выросшую ось ТЕМ ЖЕ правилом, что при входе и выходе (freeHandToggleView), —
 * второй формулы запаса здесь нет. Вход и выход (одна из сторон null) делает setFreeHand сам и
 * раньше: этот watch срабатывает только на изменение длины оси ВНУТРИ режима — удлинение, отмену
 * удлинения, перерисовку звука сервером.
 *
 * Во время перетаскивания вершины — не трогать (тот же запрет, что у «Показывать выбранную точку»,
 * VF1.2): Ctrl-драг последней точки вправо удлиняет расписание на каждом движении, и окно,
 * растущее следом, переводило бы тот же пиксель курсора во всё большее время — точка убегала бы
 * из-под руки.
 */
watch(() => spectrogramShared.axisSec.value, (aNext, aPrev) => {
  if (aNext === null || aPrev === null || aNext === aPrev || gtracks.isPointDragOpen()) return
  spectrogramShared.view.value = freeHandToggleView(spectrogramShared.view.value, aPrev, aNext)
})

watch(spectrogramTrackHeights, (value) => {
  persistSpectrogramTrackHeights(value)
}, { deep: true })

// GT2.6: the Треки tab auto-renders a gnaural for its spectrum (no playback), so it never shows
// the "press play to render" hint — a tracks-neutral message is used for every kind.
const noSpectrogramLabel = computed(() => t('audio.tracksNoData'))

// GT10.16 (owner req. 65): the stages of opening a file, shown as an event list while any is
// active. Wording is thin-client-correct: the browser doesn't "download the file" — the server
// renders/analyzes and the client only fetches views.
const openStages = computed<{ key: string; label: string; active: boolean }[]>(() => {
  const stages: { key: string; label: string; active: boolean }[] = []
  if (panelFilePath.value === null) return stages
  if (panelMode.value === 'gnaural') {
    stages.push({ key: 'schedule', label: t('audio.stageSchedule'), active: audio.gnauralScheduleLoading })
    stages.push({ key: 'render', label: t('audio.stageRender'), active: audio.spectrogramLoading })
  }
  stages.push({ key: 'analysis', label: t('audio.stageAnalysis'), active: metaSpec.preparing.value || metaSpec.loading.value })
  return stages.some((st) => st.active) ? stages : []
})

// GT7.2/GT7.4: channelCount from the backend analysis (client buffer decode removed).
const isSpectrogramStereo = computed(
  () => (backendAnalysis.value?.channelCount ?? 1) >= 2,
)
// LS5.4: how many channels EXIST (not how many are on screen) — the per-channel height arrays are
// sized by this, so hiding a channel no longer drops its remembered height.
const overallChannelCount = computed(() => (isSpectrogramStereo.value ? 2 : 1))

// SF22 + SF23: audio view prefs — Audacity-style view mode + waveform scale/colour/opacity.
// VH-D5: AudioViewMode + AUDIO_VIEW_MODES moved to ../composables/audio-view-mode (shared with
// ViewModeDropdown.vue).
const STORAGE_TRACKS_WAVEFORM = viewKey('tracks-waveform')
function loadWaveformPrefs(): {
  mode?: string
  scale?: string // legacy scalar (pre-SF27) — migrated to scales[0]
  color?: string // legacy
  opacity?: number // legacy
  scales?: unknown
  colors?: unknown
  opacities?: unknown
  minimap?: string
  link?: unknown // WS1.1 (WS-D7): the «apply to both channels» toggle; absent -> default
  both?: unknown // WS1.4 (WS-D9): the «Оба канала» group's OWN settings; absent -> seeded from ch 0
} {
  try {
    const raw = localStorage.getItem(STORAGE_TRACKS_WAVEFORM)
    const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, never>) : {}
  } catch {
    return {}
  }
}
// SF26: minimap thumbnail content.
type MinimapMode = 'spectrogram' | 'waveform' | 'overlay'
const MINIMAP_MODES: readonly MinimapMode[] = ['spectrogram', 'waveform', 'overlay']
const wfPrefs = loadWaveformPrefs()
const viewMode = ref<AudioViewMode>(
  AUDIO_VIEW_MODES.includes(wfPrefs.mode as AudioViewMode) ? (wfPrefs.mode as AudioViewMode) : 'both',
)
// SF27: waveform colour / scale / overlay-opacity are now PER TRACK (per channel), so L and R
// can differ. Arrays are indexed by channel; legacy scalar prefs seed channel 0 on migration.
type WaveformScale = 'linear' | 'db'
const WAVEFORM_DEFAULT_COLORS = ['#67e8f9', '#fbbf24'] // L cyan, R amber
function seedArray<T>(saved: unknown, legacy: T, fallback: (ch: number) => T): T[] {
  if (Array.isArray(saved) && saved.length > 0) return saved.slice(0, 2) as T[]
  return [legacy ?? fallback(0), fallback(1)]
}
const waveformScales = ref<WaveformScale[]>(
  seedArray<WaveformScale>(wfPrefs.scales, wfPrefs.scale === 'db' ? 'db' : 'linear', () => 'linear'),
)
const waveformColors = ref<string[]>(
  seedArray<string>(
    wfPrefs.colors,
    typeof wfPrefs.color === 'string' ? wfPrefs.color : WAVEFORM_DEFAULT_COLORS[0],
    (ch) => WAVEFORM_DEFAULT_COLORS[ch] ?? WAVEFORM_DEFAULT_COLORS[0],
  ),
)
const waveformOpacities = ref<number[]>(
  seedArray<number>(wfPrefs.opacities, typeof wfPrefs.opacity === 'number' ? wfPrefs.opacity : 0.55, () => 0.55),
)
// WS1.4 (WS-D9, owner req 12): «Оба канала» is a THIRD, independent group — not a bulk write over
// L and R. Editing it never touches the per-channel groups (and vice versa); the toggle only picks
// which group the tracks DRAW. That is also why linking applies instantly (owner req 11): nothing
// is copied — the source changes — and unlinking brings each channel's own settings back untouched.
// Seeded from channel 0 on migration: that is what the «Оба канала» tab used to show (WS1.1).
interface WaveformBothPrefs { scale?: unknown; color?: unknown; opacity?: unknown }
const bothPrefs: WaveformBothPrefs =
  typeof wfPrefs.both === 'object' && wfPrefs.both !== null ? (wfPrefs.both as WaveformBothPrefs) : {}
const waveformBothScale = ref<WaveformScale>(
  bothPrefs.scale === 'db' || bothPrefs.scale === 'linear' ? bothPrefs.scale : (waveformScales.value[0] ?? 'linear'),
)
const waveformBothColor = ref<string>(
  typeof bothPrefs.color === 'string' ? bothPrefs.color : (waveformColors.value[0] ?? WAVEFORM_DEFAULT_COLORS[0]!),
)
const waveformBothOpacity = ref<number>(
  typeof bothPrefs.opacity === 'number' ? bothPrefs.opacity : (waveformOpacities.value[0] ?? 0.55),
)
// Mono ignores the toggle entirely: with one channel there is nothing to unify, so its «Моно» tab
// IS the channel-0 group (WS-D4) — otherwise one graph would answer to two different groups.
const waveformLinked = computed(() => waveformLinkChannels.value && isSpectrogramStereo.value)
// What a TRACK draws (owner req 11): the «Оба канала» group while linked, its own otherwise.
function wfScale(ch: number): WaveformScale {
  if (waveformLinked.value) return waveformBothScale.value
  return waveformScales.value[ch] ?? waveformScales.value[0] ?? 'linear'
}
function wfColor(ch: number): string {
  if (waveformLinked.value) return waveformBothColor.value
  return waveformColors.value[ch] ?? WAVEFORM_DEFAULT_COLORS[ch] ?? WAVEFORM_DEFAULT_COLORS[0]!
}
function wfOpacity(ch: number): number {
  if (waveformLinked.value) return waveformBothOpacity.value
  return waveformOpacities.value[ch] ?? waveformOpacities.value[0] ?? 0.55
}
// WS1.1 (WS-D2/WS-D3): waveform settings are a two-pane dialog — a channel-SCOPE list on the left,
// the settings for the active scope on the right. The scope is `waveformSettingsTab`: 'both' writes
// every channel, 0/1 write just that one. `waveformLinkChannels` (owner req 6) is the toggle on the
// «Оба канала» form: while it is ON the per-channel tabs are locked, so the channels cannot diverge.
// (Replaces SF27's channel|null open-flag, where the open channel WAS the scope.)
type WaveformSettingsTab = 'both' | 0 | 1
const waveformSettingsOpen = ref(false)
const waveformSettingsTab = ref<WaveformSettingsTab>('both')
const waveformLinkChannels = ref<boolean>(typeof wfPrefs.link === 'boolean' ? wfPrefs.link : true)
// VS2.5 (VS-D4 rev 2, owner): a lane's solo-wave gear opens THIS SAME dialog in its mono mode —
// non-null = the dialog edits that lane's solo-wave style (colour/scale/opacity) instead of the
// overall channels. Cleared on close so the next overall open is untainted.
const waveformSettingsLaneId = ref<number | null>(null)
const wfDlgLane = computed(() => gtracks.lanes.value.find((l) => l.id === waveformSettingsLaneId.value) ?? null)
function openLaneWaveSettings(laneId: number): void {
  waveformSettingsLaneId.value = laneId
  waveformSettingsTab.value = 'both'
  waveformSettingsOpen.value = true
}
watch(waveformSettingsOpen, (open) => {
  if (!open) waveformSettingsLaneId.value = null
})
// VS2.8 (owner): «Параметры: <сущность>» — the dialog names what it edits.
const waveformDialogTitle = computed<string>(() => {
  const lane = wfDlgLane.value
  const entity = lane === null
    ? t('audio.entityOverallWave')
    : t('audio.entityLaneWave', { name: laneVoiceNamesById(lane.voiceIds) })
  return t('audio.paramsTitle', { entity })
})
function laneVoiceNamesById(voiceIds: readonly number[]): string {
  const names = voiceIds.map((vid) => {
    const v = gtracks.voices.value.find((x) => x.id === vid)
    return v !== undefined && v.description.trim() !== '' ? v.description : `#${vid}`
  })
  return names.length === 0 ? t('audio.gtrackNoVoices') : names.join(', ')
}
// lane-panel LNP5.1 (LNP-D9): шестерёнка канала в режиме наложения (WS-D5) ведёт, как и шестерёнка заголовка, в панель
// «Параметры полос» на строку «Общая волна»; диалог ниже — только для соло-волны полосы (LNP-D11).
// lane-panel LNP4.1 (LNP-D8): правила формы (пункты области, запертые каналы, инертное «Оба» при выключенной связи,
// какая группа пишется) — в waveform-form-model.ts, форма — WaveformSettingsView. Здесь — только значения этой вкладки:
// снимок и контекст применителя. ГЕТТЕРЫ — прежние геттеры диалога: форма показывает СВОЁ значение группы, не то, что
// рисует график при связи (wfScale/wfColor/wfOpacity).
function overallWaveformStyle(aCh: number): WaveformStyle {
  return {
    scale: waveformScales.value[aCh] ?? waveformScales.value[0] ?? 'linear',
    color: waveformColors.value[aCh] ?? WAVEFORM_DEFAULT_COLORS[aCh] ?? WAVEFORM_DEFAULT_COLORS[0]!,
    opacity: waveformOpacities.value[aCh] ?? waveformOpacities.value[0] ?? 0.55,
  }
}
/** Снимок формы ОБЩЕЙ волны этой вкладки (диалог и регистратор для панели). */
const overallWaveformFormSnapshot = computed<WaveformFormSnapshot>(() => ({
  stereo: isSpectrogramStereo.value,
  linkChannels: waveformLinkChannels.value,
  both: { scale: waveformBothScale.value, color: waveformBothColor.value, opacity: waveformBothOpacity.value },
  channel0: overallWaveformStyle(0),
  channel1: overallWaveformStyle(1),
  opacityShown: viewMode.value === 'overlay',
}))
// WS1.4 (WS-D9): «Оба канала» — своя группа; канал пишется копией массива (реактивная замена, как раньше).
function writeOverallWaveformGroup(aGroup: WaveformScope, aPatch: Partial<WaveformStyle>): void {
  if (aGroup === 'both') {
    if (aPatch.scale !== undefined) waveformBothScale.value = aPatch.scale
    if (aPatch.color !== undefined) waveformBothColor.value = aPatch.color
    if (aPatch.opacity !== undefined) waveformBothOpacity.value = aPatch.opacity
    return
  }
  const write = <T>(aList: Ref<T[]>, aValue: T | undefined): void => {
    if (aValue === undefined) return
    const next = aList.value.slice()
    next[aGroup] = aValue
    aList.value = next
  }
  write(waveformScales, aPatch.scale)
  write(waveformColors, aPatch.color)
  write(waveformOpacities, aPatch.opacity)
}
const overallWaveformCtx = (): WaveformFormContext => ({
  stereo: isSpectrogramStereo.value,
  writeGroup: writeOverallWaveformGroup,
  setLinkChannels: (aValue) => { waveformLinkChannels.value = aValue },
})
// VS2.5: соло-волна полосы — та же форма в моно-режиме; все три поля — стиль ЭТОЙ полосы (в конфиге полосы),
// общие группы не трогаются.
function laneWaveformStyle(aLane: { soloWaveScale?: WaveformScale; soloWaveColor?: string; soloWaveOpacity?: number }): WaveformStyle {
  return { scale: aLane.soloWaveScale ?? 'linear', color: aLane.soloWaveColor ?? '#f59e0b', opacity: aLane.soloWaveOpacity ?? 0.6 }
}
const waveformDialogSnapshot = computed<WaveformFormSnapshot>(() => {
  const lane = wfDlgLane.value
  if (lane === null) return overallWaveformFormSnapshot.value
  const style = laneWaveformStyle(lane)
  return { stereo: false, linkChannels: false, both: style, channel0: style, channel1: style, opacityShown: true }
})
function onWaveformFormAction(aAction: WaveformFormAction): void {
  const lane = wfDlgLane.value
  if (lane === null) {
    applyWaveformFormAction(aAction, overallWaveformCtx())
    return
  }
  applyWaveformFormAction(aAction, {
    stereo: false,
    writeGroup: (_aGroup, aPatch) => {
      const current = laneWaveformStyle(lane)
      if (aPatch.scale !== undefined) gtracks.setLaneSoloWaveScale(lane.id, aPatch.scale)
      if (aPatch.color !== undefined || aPatch.opacity !== undefined) {
        gtracks.setLaneSoloWaveStyle(lane.id, aPatch.color ?? current.color, aPatch.opacity ?? current.opacity)
      }
    },
  })
}
const minimapMode = ref<MinimapMode>(
  MINIMAP_MODES.includes(wfPrefs.minimap as MinimapMode) ? (wfPrefs.minimap as MinimapMode) : 'spectrogram',
)
const minimapSettingsOpen = ref(false)

// SF28 (SF-D66): per-kind track ORDER + independent HIDE set, so L/R can be reordered and hidden
// independently for the waveform and the spectrogram. `viewMode` stays a coarse visibility preset
// (which KINDS show); this layer decides order + which channels are hidden within a shown kind.
type TrackKind = 'waveform' | 'spectrogram'
const STORAGE_TRACKS_TRACK_LAYOUT = viewKey('tracks-track-layout')
function loadTrackLayout(): { order?: Record<string, unknown>; hidden?: unknown } {
  try {
    const raw = localStorage.getItem(STORAGE_TRACKS_TRACK_LAYOUT)
    const parsed = raw === null ? null : (JSON.parse(raw) as unknown)
    return typeof parsed === 'object' && parsed !== null ? (parsed as { order?: Record<string, unknown>; hidden?: unknown }) : {}
  } catch {
    return {}
  }
}
function numArr(v: unknown, fallback: number[]): number[] {
  return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : fallback
}
const savedLayout = loadTrackLayout()
// graph-dragbars GD4.2 (GD-D2, owner: «настройки файла»): the L/R order is per FILE now, in the
// graphLayout project section — it is a layout choice about one project, like every other order the
// drag bars set. The `hidden` flags stay in localStorage below: visibility is not order.
// Nothing is migrated out of the old localStorage `order` (R5): the gesture that used to write it
// never worked (GD-D7), so there is no arrangement of anyone's worth carrying over.
const trackOrder = computed<Record<TrackKind, number[]>>(() => ({
  waveform: graphLayout.layout.value.channels.waveform?.slice() ?? [0, 1],
  spectrogram: graphLayout.layout.value.channels.spectrogram?.slice() ?? [0, 1],
}))
const hiddenTracks = ref<Set<string>>(
  new Set(Array.isArray(savedLayout.hidden) ? savedLayout.hidden.filter((x): x is string => typeof x === 'string') : []),
)
function trackKey(kind: TrackKind, ch: number): string {
  return `${kind}:${ch}`
}
function isTrackHidden(kind: TrackKind, ch: number): boolean {
  return hiddenTracks.value.has(trackKey(kind, ch))
}
// Ordered, non-hidden channel list for a kind, given the available channel count. Unknown/new
// channels are appended so a mono→stereo file transition still surfaces the new channel.
function orderedChannels(kind: TrackKind, count: number): number[] {
  const ord = trackOrder.value[kind].filter((c) => c >= 0 && c < count)
  for (let c = 0; c < count; c++) if (!ord.includes(c)) ord.push(c)
  return ord.filter((c) => !isTrackHidden(kind, c))
}
// GD4.2: only `hidden` is written here now — the order moved into the file. The stored `order` key
// of older installs is left untouched and simply ignored on read.
watch(hiddenTracks, () => {
  try {
    localStorage.setItem(
      STORAGE_TRACKS_TRACK_LAYOUT,
      JSON.stringify({ order: savedLayout.order, hidden: Array.from(hiddenTracks.value) }),
    )
  } catch {
    // ignore
  }
}, { deep: true })
// SF28.2: hide/show a single track (independent per kind + channel). Reassign the Set so the
// persistence watch + computeds react.
function hideTrack(kind: TrackKind, ch: number): void {
  const s = new Set(hiddenTracks.value)
  s.add(trackKey(kind, ch))
  hiddenTracks.value = s
}
function showTrack(kind: TrackKind, ch: number): void {
  const s = new Set(hiddenTracks.value)
  s.delete(trackKey(kind, ch))
  hiddenTracks.value = s
}

// SF28.3: drag-and-drop reorder within a kind (swap L↔R). The drag bar of a channel graph starts it;
// we hit-test the track under the pointer (same kind) and swap their positions in trackOrder.
// GD4.1 (GD-D6): the window listeners this used to hand-roll now come from useReorderDrag, which is
// where the start threshold, Esc and the edge auto-scroll live — the same three for every drag bar.
// The id is the `kind:channel` string trackKey already builds: the composable compares ids with
// ===, and the object this used to carry would never equal another object with the same fields.
function swapTrackOrder(kind: TrackKind, a: number, b: number): void {
  const ord = trackOrder.value[kind].slice()
  for (const c of [a, b]) if (!ord.includes(c)) ord.push(c)
  const next = swapInOrder(ord, a, b)
  if (next === null) return
  graphLayout.setChannels(kind, next)
}
/** GD-D8: only a graph of the SAME stack is a target — the kind must match the dragged one. */
function channelTargetAt(kind: TrackKind, x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y)
  const trackEl = el === null ? null : (el.closest('[data-track-kind]') as HTMLElement | null)
  if (trackEl === null || trackEl.dataset.trackKind !== kind) return null
  const ch = Number(trackEl.dataset.trackChannel)
  return Number.isInteger(ch) ? trackKey(kind, ch) : null
}
function channelOfKey(key: string): number | null {
  const ch = Number(key.slice(key.lastIndexOf(':') + 1))
  return Number.isInteger(ch) ? ch : null
}
/** The scroller the drag auto-scrolls near the edges of — the tracks stack, not the window. */
function tracksScroller(): HTMLElement | null {
  return rootEl.value?.querySelector('.tracks-panel__scroll') ?? null
}
// Which stack the gesture started in. Kept beside the composable rather than parsed back out of the
// id on every hit-test, and it is what enforces "only within this stack" (GD-D8).
let channelDragFrom: { kind: TrackKind; channel: number } | null = null
let channelOrderSnapshot: Record<TrackKind, number[]> | null = null
const channelDrag = useReorderDrag<string>({
  targetAt: (x, y) => (channelDragFrom === null ? null : channelTargetAt(channelDragFrom.kind, x, y)),
  swap: (_dragKey, targetKey) => {
    const to = channelOfKey(targetKey)
    if (channelDragFrom !== null && to !== null) swapTrackOrder(channelDragFrom.kind, channelDragFrom.channel, to)
  },
  begin: () => {
    channelOrderSnapshot = {
      waveform: trackOrder.value.waveform.slice(),
      spectrogram: trackOrder.value.spectrogram.slice(),
    }
  },
  cancel: () => {
    if (channelOrderSnapshot === null || channelDragFrom === null) return
    graphLayout.setChannels(channelDragFrom.kind, channelOrderSnapshot[channelDragFrom.kind])
  },
  finish: () => {
    channelOrderSnapshot = null
    channelDragFrom = null
  },
  scroller: tracksScroller,
})
const channelDragging = channelDrag.dragging
function onTrackGripDown(kind: TrackKind, channel: number, ev: PointerEvent): void {
  channelDragFrom = { kind, channel }
  channelDrag.start(trackKey(kind, channel), ev)
}

// --- GT2.2: gtrack lane chrome (label, settings dialog, drag reorder) ---
function gtrackModeLabel(mode: GTrackMode): string {
  return t(`audio.gtrackMode_${mode}`)
}
function gtrackLaneLabel(lane: { modes: readonly GTrackMode[]; voices: readonly { id: number; description: string }[] }): string {
  const names = lane.voices.map((v) => (v.description.trim() !== '' ? v.description : `#${v.id}`))
  const voicePart = names.length === 0 ? t('audio.gtrackNoVoices') : names.join(', ')
  // VS4.3: a multi-mode lane lists every checked mode in its header.
  const modePart = lane.modes.map((m) => gtrackModeLabel(m)).join(' + ')
  return `${modePart} · ${voicePart}`
}
// LCL-D1/LCL-D2 (план lane-color; было GT3.18/GT11.5): цвет полосы — её СВОЙ цвет, а не заданный — заимствованный:
// одноголосая берёт цвет голоса (полоска + подпись), многоголосая — без акцента, нейтральная полоска. Правило одно —
// gtrack-voice-color.ts (его же зовёт строка панели «Параметры дорожек»); здесь только цвета голосов полосы по индексу
// в модели, как их красит voiceDotColor. Кривые голосов правило не трогает.
type LaneColorSource = { readonly color: string | null; readonly voices: readonly { id: number }[] }
function laneVoiceColors(lane: LaneColorSource): string[] {
  return lane.voices.flatMap((aVoice) => {
    const vi = gtracks.voices.value.findIndex((x) => x.id === aVoice.id)
    const v = gtracks.voices.value[vi]
    return v === undefined ? [] : [voiceDotColor(v, vi)]
  })
}
function laneAccentColor(lane: LaneColorSource): string | null {
  return laneAccentRule(lane.color, laneVoiceColors(lane))
}
/** The stripe of a bar whose colour is ambiguous: a multi-voice lane without its own colour, and the overall spectrum
 *  stack. GD-D5 gave it a second job — the drag bars of those blocks' graphs take the same colour. */
const NEUTRAL_STRIPE = LANE_NEUTRAL_STRIPE
function laneHeaderColor(lane: LaneColorSource): string {
  return laneStripeRule(lane.color, laneVoiceColors(lane))
}
function laneTitleStyle(lane: LaneColorSource): { color: string } | undefined {
  const c = laneAccentColor(lane)
  return c === null ? undefined : { color: c }
}
// GT11.5: the top time-axis rides the first UNFOLDED lane (folding the first lane hides its curve).
// GD2.1 (GD-D9): that used to be an INDEX into visibleLanes, compared against the v-for's own index.
// With the lanes no longer rendered in visibleLanes order the index means nothing — the flag now
// rides the block itself (RenderBlock.firstUnfolded), decided while walking the render order.

// GT10.2 (owner req. 44): the solo sub-lanes carried the lane's voice accent as a 3px left BORDER.
// GD3.1 (GD-D5) replaced it with the drag bar, which is the same colour in the same place and is
// also a handle — two stripes down one edge would have been one too many. The border took layout
// (it pushed the graph 3px right); the drag bar does not, so a sub-lane's canvas is now as wide as
// every other graph's.

// GT4.2 (GT-D17): solo-audio placement per lane. soloMode = what (wave/spectrum/both); soloInline =
// where (under the curves vs a sub-lane below). Inline shows ONE underlay (spectrum wins for 'both');
// for 'both' inline, the wave still appears as a sub-lane so nothing is lost.
interface LaneSoloShape { soloMode: GTrackSoloMode; soloInline: boolean; voiceIds: readonly number[] }
/** LS-D16: the same lane plus its per-graph hide flags (what the inline underlay has to respect). */
type LaneSoloHiddenShape = LaneSoloShape & { soloWaveHidden: boolean; soloSpectrumHidden: boolean }
function laneSoloActive(lane: LaneSoloShape): boolean {
  return lane.soloMode !== 'off' && panelMode.value === 'gnaural' && lane.voiceIds.length > 0
}
// LS-D16 (owner 2026-08-14): the «Аудио-графики» checkbox governs the lane's audio graphs whatever
// their placement, so the INLINE underlay obeys the same hidden flags the sub-lanes do — otherwise
// unchecking the box would leave the inline graph on screen with no way to hide it.
function laneInlineKind(lane: LaneSoloHiddenShape): 'wave' | 'spectrum' | 'overlay' | null {
  if (!laneSoloActive(lane) || !lane.soloInline) return null
  if (lane.soloMode === 'overlay') return lane.soloSpectrumHidden ? null : 'overlay'
  const kind = lane.soloMode === 'spectrum' || lane.soloMode === 'both' ? 'spectrum' : 'wave'
  if (kind === 'spectrum' && lane.soloSpectrumHidden) return null
  if (kind === 'wave' && lane.soloWaveHidden) return null
  return kind
}
function laneWaveSublane(lane: LaneSoloShape): boolean {
  if (!laneSoloActive(lane)) return false
  if (lane.soloMode === 'both') return true // spectrum takes the inline/own slot; wave is always a sub-lane
  return lane.soloMode === 'wave' && !lane.soloInline
}
// VS4.6: 'overlay' renders through the SPECTRUM sub-lane slot (one combined graph — the spectrogram
// view draws the wave on top itself), so it shares the spectrum height/hide/gear plumbing.
function laneSpectrumSublane(lane: LaneSoloShape): boolean {
  if (!laneSoloActive(lane)) return false
  return (lane.soloMode === 'spectrum' || lane.soloMode === 'both' || lane.soloMode === 'overlay') && !lane.soloInline
}

// GT8.1 (GT-D19): a lane's solo spectrum/waveform uses its per-lane settings OVERRIDE if present,
// otherwise the global settings — so each spectrogram can be configured independently.
// SA2.1 (SA-D2 rev): with the lane's auto Y-range ON, the auto start/stop overrides the INHERITED
// bounds per field; a bound the owner actually entered (laneSpectrumRange) beats auto. Resolved
// through cached computed Maps (laneAutoRanges / laneAnalysisParams below) — this function runs
// from the template at playhead frequency, so it must not walk voice points itself.
function laneSpectrogramAnalysis(laneId: number): SpectrogramAnalysisParams {
  return laneAnalysisParams.value.get(laneId) ?? spectrogramLeftAnalysis.value
}
function laneSpectrogramRender(laneId: number): ReturnType<typeof toRenderOptions> {
  const o = gtracks.getLaneSpectrum(laneId)
  return o !== null ? toRenderOptions(o) : spectrogramStore.renderOptions
}

// VS2.7 (VS-D3 rev 3, owner): the solo-spectrum gear opens the standard dockable/detachable panel
// (LaneSpectrumSettingsDialog in AudioPage), retargeted to this lane — the same singleton pattern as
// the overall spectrum's «Параметры» gear. The panel content is the standard mono spectrum form.
const laneSpectrumPanel = useLaneSpectrumPanelState()
const laneSpectrumTarget = useLaneSpectrumTarget()
function openLaneSpectrumSettings(laneId: number): void {
  laneSpectrumTarget.value = laneId
  laneSpectrumPanel.open = true
}
// TE2.1 (TE-D2): the track-editor icon in a track bar. ONE panel instance — clicking another
// track's icon retargets it; clicking the icon of the track it already shows toggles it shut.
// TE-D10 (draft handover on retarget with a dirty staging) lands in phase D — there is no staging
// to hand over yet.
const trackEditorPanel = useTrackEditorPanelState()
const trackEditorTargetRef = useTrackEditorTarget()
const trackEditorTarget = computed<number | null>(() => trackEditorTargetRef.value)
// TE4.4 (TE-D3, owner p. 19): the history companion opens and closes WITH the editor — «дополнительная
// панель, которую всегда видно, пока открыт редактор». Reopening the editor brings it back even if the
// user closed it by hand meanwhile.
const trackHistoryPanel = useTrackHistoryPanelState()
// JF4.1: Ctrl+Z used to consult the track editor's own staging history first — an edit made in a
// captured track never reached the project journal, so undoing the journal would have taken back some
// older, unrelated step while the change on screen stayed. One journal, one undo: the key goes
// straight to it.

// JF1.3 (JF-D3): the TE-D10a(4) «применить и сохранить» dialog died with the manual Save — the
// auto-write persists the LIVE model only, staged voices stay a draft, which is exactly what its
// «сохранить без них» option did.

// JF1.2 (JF-D9): the write-through save met an externally-changed file — the one situation that
// must not resolve silently: either choice is destructive for somebody. Persistent, so an explicit
// decision is required; transitions only (a pendingData refresh replaces the value, no new dialog).
// editor-tabs ET4.2 (ET-D16): the panel of a BACKGROUND tab is alive in KeepAlive and sees its own layer's
// conflict, but a dialog over the ACTIVE tab would interrupt it — the dialog opens only while this panel is
// active; a conflict that arose in the background waits for activation (the tab strip shows a badge meanwhile).
watchFileConflictPrompt(() => gtracks.fileConflict.value, panelActive, (conflict) => {
  const file = conflict.path.split(/[\\/]/).pop() ?? conflict.path
  Dialog.create({
    title: t('audio.fileConflictTitle'),
    message: t('audio.fileConflictMessage', { file }),
    persistent: true,
    ok: { label: t('audio.fileConflictReload'), color: 'primary', noCaps: true },
    cancel: { label: t('audio.fileConflictKeepMine'), flat: true, noCaps: true },
  })
    .onOk(() => gtracks.resolveFileConflict('reload'))
    .onCancel(() => gtracks.resolveFileConflict('keepMine'))
})

function openTrackEditor(laneId: number): void {
  if (trackEditorPanel.open && trackEditorTargetRef.value === laneId) {
    trackEditorPanel.open = false
    trackHistoryPanel.open = false
    return
  }
  trackEditorTargetRef.value = laneId
  trackEditorPanel.open = true
  trackHistoryPanel.open = true
  rememberTrackEditorTarget(laneId)
}

// TE4.8-fix (owner 2026-07-31): the panel comes back on ITS track after a restart. The panel system
// persists the window; the target lane was session-only, so a restored-open editor came up empty and
// the icon then looked broken. Remembered as voice ids + file (lane ids are not stable across
// sessions), resolved here because this is where the lanes are.
function rememberTrackEditorTarget(laneId: number): void {
  const lane = gtracks.lanes.value.find((l) => l.id === laneId)
  const filePath = panelFilePath.value
  if (lane === undefined || filePath === null) return
  writeTrackEditorTargetMemo({ filePath, voiceIds: [...lane.voiceIds] })
}

// Restore once the document's lanes exist — they arrive after the panel state does. Only ever fills an
// EMPTY target: a user click always wins, and reopening another file must not inherit this track.
watch(
  () => [panelFilePath.value, gtracks.lanes.value] as const,
  ([filePath, lanes]) => {
    if (lanes.length === 0) return
    // F-0023 (владелец 2026-08-12: «перезаписал файл из бекапа — программа этого не заметила»).
    // Заметила: наблюдатель сработал, расписание перечиталось, правка записана в журнал. Но полная
    // пересборка модели чеканит дорожкам НОВЫЕ id, а цель редактора — session-ref со старым: панель
    // оставалась открытой и пустой, и со стороны это неотличимо от «ничего не произошло».
    // Прежнее условие лечило только ПУСТУЮ цель, поэтому протухшая не чинилась никогда.
    const current = trackEditorTargetRef.value
    if (current !== null && lanes.some((aLane) => aLane.id === current)) return
    const laneId = resolveTrackEditorTargetLane(readTrackEditorTargetMemo(), filePath, lanes)
    if (laneId !== null) trackEditorTargetRef.value = laneId
  },
  { immediate: true },
)
// lane-panel LNP3.1: состояние диалога «Настройки дорожки» (gtrackSettingsId / -Open / -Lane / -Tab) ушло вместе с ним.
// lane-solo-eye LS-D5: the soloMode ↔ «Волна»/«Спектр»/«Волна+Спектр» mapping (five computeds and
// two handlers that used to live here) moved to composables/lane-solo-audio.ts, where it is unit
// tested; the lane form (LaneForm, panel «Дорожки», lane-panel LNP3.1) owns the form and emits what to persist.

// gtrack reorder: mirror the SF-D66 grip drag, but swap lanes in the composable via a hit-test.
// SI1.1 (SI-D4): the drag now starts from the bar's colour stripe, so the BAR has to be a drop
// target too — it is the only part of a folded lane on screen. Two attributes rather than one:
// `data-gtrack-lane` belongs to the graph and must stay one-per-lane for the uitest probes.
// GD4.1/GD4.2 (GD-D1/GD-D6/GD-D10): the header-stripe gesture moves a whole BLOCK, and a block is
// a lane OR one of the two overall stacks — the owner asked for the stacks to travel among the
// tracks («свободно среди треков»), so all three are one list and one gesture. It is the same grab
// the track bar always had; what widened is the set of places it can be dropped.
//
// blockOrder is the authority for what is rendered; `lanes` stays the authority for lane identity
// (hidden lanes, the "which is next" hand-off after a removal). One function writes both, so they
// cannot drift: projectVisibleOrder rewrites the visible lanes into the slots they already occupy
// and leaves the hidden ones exactly where they are.
function applyBlockOrder(next: readonly string[]): void {
  graphLayout.setBlocks(next)
  const laneIds = next.map(blockLaneId).filter((n): n is number => n !== null)
  gtracks.reorderLanes(projectVisibleOrder(gtracks.lanes.value.map((l) => l.id), gtracks.visibleLaneIds.value, laneIds))
}
let blockOrderSnapshot: string[] | null = null
const blockDragCtl = useReorderDrag<string>({
  targetAt: (x, y) => {
    const el = document.elementFromPoint(x, y)
    const blockEl = el === null ? null : (el.closest('[data-block-id]') as HTMLElement | null)
    return blockEl?.dataset.blockId ?? null
  },
  swap: (dragId, targetId) => {
    const next = swapInOrder(blockOrderIds.value, dragId, targetId)
    if (next !== null) applyBlockOrder(next)
  },
  begin: () => {
    blockOrderSnapshot = blockOrderIds.value.slice()
  },
  cancel: () => {
    if (blockOrderSnapshot !== null) applyBlockOrder(blockOrderSnapshot)
  },
  finish: () => {
    blockOrderSnapshot = null
  },
  scroller: tracksScroller,
})
const blockDragging = blockDragCtl.dragging
function onBlockGripDown(blockId: string, ev: PointerEvent): void {
  blockDragCtl.start(blockId, ev)
}
function onGtrackGripDown(laneId: number, ev: PointerEvent): void {
  onBlockGripDown(laneBlockId(laneId), ev)
}

// GD4.2 (GD-D8): reorder the graphs INSIDE one lane. The lane is captured at the start and every
// hit-test is filtered by it — a graph dragged onto another track finds no target at all, which is
// the "silent no-op" the owner's requirement 2 asks for, with no warning and no animation.
let graphDragFrom: { laneId: number; graphId: string } | null = null
let graphOrderSnapshot: string[] | null = null
function laneGraphIds(laneId: number): string[] {
  const block = renderBlocks.value.find((b) => b.kind === 'lane' && b.lane.id === laneId)
  return block !== undefined && block.kind === 'lane' ? block.graphs.map((g) => g.id) : []
}
const graphDragCtl = useReorderDrag<string>({
  targetAt: (x, y) => {
    const from = graphDragFrom
    if (from === null) return null
    const el = document.elementFromPoint(x, y)
    const graphEl = el === null ? null : (el.closest('[data-graph-id]') as HTMLElement | null)
    if (graphEl === null || Number(graphEl.dataset.graphLane) !== from.laneId) return null
    return graphEl.dataset.graphId ?? null
  },
  swap: (dragId, targetId) => {
    if (graphDragFrom === null) return
    const next = swapInOrder(laneGraphIds(graphDragFrom.laneId), dragId, targetId)
    if (next !== null) graphLayout.setLaneGraphs(graphDragFrom.laneId, next)
  },
  begin: () => {
    graphOrderSnapshot = graphDragFrom === null ? null : laneGraphIds(graphDragFrom.laneId)
  },
  cancel: () => {
    if (graphOrderSnapshot !== null && graphDragFrom !== null) {
      graphLayout.setLaneGraphs(graphDragFrom.laneId, graphOrderSnapshot)
    }
  },
  finish: () => {
    graphOrderSnapshot = null
    graphDragFrom = null
  },
  scroller: tracksScroller,
})
const graphDragging = graphDragCtl.dragging
function onGraphGripDown(laneId: number, graphId: string, ev: PointerEvent): void {
  graphDragFrom = { laneId, graphId }
  graphDragCtl.start(graphId, ev)
}

// GT11.7 (owner 2026-07-14): per-graph resize — each gtrack graph (curve / solo wave / solo
// spectrum) has its OWN handle that resizes just that graph's height (clamped + persisted per file).
let graphResizeStartY = 0
let graphResizeStartH = 0
let graphResizeTarget: { laneId: number; which: 'curve' | 'wave' | 'spectrum'; mode?: GTrackMode } | null = null
// GT11.7 (owner 2026-07-14): the modifier captured at drag start decides the SCOPE — plain = just
// this graph; Ctrl/⌘ = the voice's graphs (its group); Shift = ALL graphs everywhere. resizeModeOf +
// setAllGraphsHeight are shared with the overall wave/spectrum handles for uniform behaviour.
let graphResizeMode: ResizeMode = 'one'
function onGraphResizeDown(laneId: number, which: 'curve' | 'wave' | 'spectrum', startH: number, ev: PointerEvent, mode?: GTrackMode): void {
  graphResizeStartY = ev.clientY
  graphResizeStartH = startH
  // VS4.3: a curve handle names WHICH mode graph of the lane's stack it resizes.
  graphResizeTarget = { laneId, which, mode }
  graphResizeMode = resizeModeOf(ev)
  ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
  ev.preventDefault()
}
function onGraphResizeMove(ev: PointerEvent): void {
  if (graphResizeTarget === null) return
  const h = graphResizeStartH + (ev.clientY - graphResizeStartY)
  if (graphResizeMode === 'all') setAllGraphsHeight(h)
  else if (graphResizeMode === 'group') gtracks.setVoiceGraphsHeight(graphResizeTarget.laneId, h)
  else gtracks.setLaneGraphHeight(graphResizeTarget.laneId, graphResizeTarget.which, h, graphResizeTarget.mode)
}
function onGraphResizeUp(): void {
  graphResizeTarget = null
}
// The restore list carries a restore callback so waveform/spectrogram channels (SF-D66) and gtrack
// lanes (GT2.2) share one "hidden tracks" dropdown. Channels are listed only when their KIND is
// shown by the view-mode preset (restoring under a preset-hidden kind wouldn't surface it).
interface HiddenTrackEntry { readonly key: string; readonly label: string; readonly restore: () => void }
// SF-D66: the hidden CHANNELS of one kind (waveform/spectrogram), each with a restore callback.
// Shared by the global hidden-tracks dropdown and the per-group header eyes (GT11.11).
function hiddenChannelEntries(kind: TrackKind): HiddenTrackEntry[] {
  const count = isSpectrogramStereo.value ? 2 : 1
  const name = kind === 'waveform' ? t('audio.trackKindWaveform') : t('audio.trackKindSpectrogram')
  const out: HiddenTrackEntry[] = []
  for (let ch = 0; ch < count; ch++) {
    if (!isTrackHidden(kind, ch)) continue
    const chLabel = count > 1 ? (ch === 0 ? 'L' : 'R') : ''
    out.push({ key: trackKey(kind, ch), label: chLabel ? `${name} ${chLabel}` : name, restore: () => showTrack(kind, ch) })
  }
  return out
}
// lane-panel LNP2.3 (LNP-D6): показывать ли выпадашку «Скрытые» — настройка программы, умолчание выкл (LNP1.1).
const hiddenLanesToolbarDropdown = useHiddenLanesToolbarDropdown()
const hiddenTrackList = computed<HiddenTrackEntry[]>(() => {
  const out: HiddenTrackEntry[] = []
  // PW5.8: fully-hidden overall graphs (Ctrl-click on the fold header, or the list eye) restore
  // here, exactly like hidden gtrack lanes. PCV-D9: one row per registry entry, in registry order.
  // PCV3.2: only graphs that EXIST in this document (a project without a PCM voice has no «Партитура» to restore).
  for (const graph of OVERALL_GRAPHS) {
    if (overallGraphAvailable.value.get(graph.id) !== true || !overallGraphs.isHidden(graph.id)) continue
    out.push({ key: graph.focusStop, label: t(graph.labelKey), restore: () => overallGraphs.setHidden(graph.id, false) })
  }
  // Channels are listed only when their KIND is shown by the view-mode preset (restoring under a
  // preset-hidden kind wouldn't surface it).
  if (showWaveform.value) out.push(...hiddenChannelEntries('waveform'))
  if (showSpectrogram.value) out.push(...hiddenChannelEntries('spectrogram'))
  // GT2.2: hidden gtrack lanes (only relevant while a gnaural is open).
  if (panelMode.value === 'gnaural') {
    for (const lane of gtracks.hiddenLanes.value) {
      out.push({ key: `gtrack:${lane.id}`, label: gtrackLaneLabel(lane), restore: () => gtracks.setLaneHidden(lane.id, false) })
    }
  }
  return out
})
// lane-solo-eye LS4.1 (owner 2026-08-14, req 4): the per-channel eye of the overall wave/spectrum
// moved from the graph into the group's title bar, so the bar has to list EVERY channel — including
// the hidden ones, which are exactly the ones you click to bring back (that is what made the
// GT11.11 restore-menu eye redundant). orderedChannels() filters hidden channels out, hence the
// separate walk over the same order.
interface HeaderChannel { readonly channel: number; readonly label: string; readonly hidden: boolean }
function headerChannels(kind: TrackKind): HeaderChannel[] {
  const count = isSpectrogramStereo.value ? 2 : 1
  const ord = trackOrder.value[kind].filter((c) => c >= 0 && c < count)
  for (let c = 0; c < count; c++) if (!ord.includes(c)) ord.push(c)
  return ord.map((c) => ({
    channel: c,
    label: count > 1 ? (c === 0 ? 'L' : 'R') : '',
    hidden: isTrackHidden(kind, c),
  }))
}
function channelEyeLabel(kind: TrackKind, ch: HeaderChannel): string {
  const action = ch.hidden ? t('audio.trackShow') : t('audio.trackHide')
  return ch.label === '' ? action : `${action} ${ch.label}`
}
function onOverallChannelEye(kind: TrackKind, ch: HeaderChannel, ev: Event): void {
  if (ch.hidden) {
    showTrack(kind, ch.channel)
    return
  }
  // Unchanged behaviour, including PW5.8's Ctrl/⌘-click = hide the whole graph.
  onOverallChannelHide(kind, ch.channel, ev)
}
// lane-panel LNP2.2: правила «Аудио-графиков» дорожки (LS4.2, LS5.3, LS-D16 — laneSoloSlots / laneSoloGraphsShown /
// laneSoloHiddenParts / onLaneSoloPart / setLaneSoloGraphsShown) переехали в composables/lane-solo-graphs.ts: форма
// дорожки одна на меню-глаз и панель «Дорожки», и считает её снимок сборщик модели, а жесты исполняет применитель.
// SA3.1 (SA-D7, §7б.8): seed the auto FFT window ONCE, when a spectrum sub-lane appears. Narrow
// slot only (laneSpectrumWindow) — never a whole-object laneSpectrum copy (PR-D13). Guards: an
// occupied slot is never re-seeded; a lane with a full laneSpectrum override keeps its owner-chosen
// window; auto only ever RAISES the window (autoWindowSeed returns null otherwise); a lane without
// tonal content has no fMin and seeds nothing. sampleRate comes from the live backend analysis
// when present, else the .gnaural synth truth (44100, GnauralVoiceSynth BB_AUDIOSAMPLERATE).
function maybeSeedLaneAutoWindow(laneId: number): void {
  if (gtracks.getLaneSpectrumWindow(laneId) !== null) return
  if (gtracks.getLaneSpectrum(laneId) !== null) return
  const lane = gtracks.lanes.value.find((l) => l.id === laneId)
  if (lane === undefined) return
  const byId = new Map(gtracks.voices.value.map((v) => [v.id, v]))
  const laneVoices = lane.voiceIds.flatMap((vid) => {
    const v = byId.get(vid)
    return v !== undefined ? [v] : []
  })
  const range = voicesFreqRange(laneVoices, (v) => isVoiceMutedInDump(v.id))
  if (range === null) return
  const sampleRate = backendAnalysis.value?.sampleRate ?? 44100
  const globalWindow = spectrogramStore.settings.window
  const seed = autoWindowSeed(range.minHz, sampleRate, globalWindow)
  if (seed !== null) gtracks.setLaneSpectrumWindow(laneId, seed)
}

// SF23.3: the view mode drives which layers are shown.
const showWaveform = computed(() => viewMode.value === 'waveform' || viewMode.value === 'both')
const showSpectrogram = computed(() => viewMode.value !== 'waveform')
// GT11.2 fix (owner 2026-07-14): the mix-exclusion gate ("all voices excluded from the overall
// wave/spectrum") only applies to GNAURAL schedules, which have voices. A plain audio file
// (flac/wav/mp3/…) has NO voices, so hasMixVoices would be false and wrongly hide its wave+spectrum
// (leaving only the minimap + the "all excluded" message). Non-gnaural files always render.
const overallMixActive = computed(() => panelMode.value !== 'gnaural' || gtracks.hasMixVoices.value)
const waveformOverlay = computed(() => viewMode.value === 'overlay')

// GT11.10 (owner 2026-07-14) / PW5.4: fold the OVERALL waveform / spectrogram stacks from a header bar
// (like the per-track fold GT11.5). State moved into a shared singleton (useOverallGraphs) so the
// AudioPage-hosted «Список треков» panel toggles the SAME source; still persisted globally to
// 'mindwave-tracks-overall-folded'. The template refs/handlers below keep their names.
// (`overallGraphs` itself is declared further up, next to the clip summaries — PCV3.2.)
const overallWaveFolded = overallGraphs.waveFolded
const overallSpectrumFolded = overallGraphs.spectrumFolded
const overallWaveHidden = overallGraphs.waveHidden
const overallSpectrumHidden = overallGraphs.spectrumHidden
const toggleOverallWaveFolded = overallGraphs.toggleWaveFolded
const toggleOverallSpectrumFolded = overallGraphs.toggleSpectrumFolded
// PW5.8 (owner-corrected 2026-07-14): Ctrl/Cmd-click on ANY channel eye (L/R) of the overall wave /
// spectrum fully HIDES the whole graph incl. its header bar (restore from the hidden-tracks dropdown)
// — exactly like the gtrack lane hide. A plain click still hides just that one channel.
function onOverallChannelHide(kind: TrackKind, channel: number, ev: Event): void {
  const me = ev as MouseEvent
  if (holdsModifier(me)) {
    if (kind === 'waveform') overallGraphs.setWaveHidden(true)
    else overallGraphs.setSpectrumHidden(true)
    return
  }
  hideTrack(kind, channel)
}
// project-store PR2.3 (PR-D13, owner req 12): waveform view settings are project property. The
// localStorage value stays the EDITOR DEFAULT (a user edit updates both, keeping today's
// behaviour for files without a project section); on file open the project's own 'waveform'
// section is applied over it, and a file WITHOUT a section falls back to the defaults.
function currentWaveformPrefsObject(): Record<string, unknown> {
  return {
    mode: viewMode.value,
    scales: waveformScales.value,
    colors: waveformColors.value,
    opacities: waveformOpacities.value,
    minimap: minimapMode.value,
    link: waveformLinkChannels.value, // WS1.1 (WS-D7)
    // WS1.4 (WS-D9): the «Оба канала» group persists beside the per-channel ones — it is a
    // third independent setting, so it must survive a reload like they do.
    both: { scale: waveformBothScale.value, color: waveformBothColor.value, opacity: waveformBothOpacity.value },
  }
}
function applyWaveformPrefsObject(prefs: ReturnType<typeof loadWaveformPrefs>): void {
  viewMode.value = AUDIO_VIEW_MODES.includes(prefs.mode as AudioViewMode) ? (prefs.mode as AudioViewMode) : 'both'
  waveformScales.value = seedArray<WaveformScale>(prefs.scales, prefs.scale === 'db' ? 'db' : 'linear', () => 'linear')
  waveformColors.value = seedArray<string>(
    prefs.colors,
    typeof prefs.color === 'string' ? prefs.color : WAVEFORM_DEFAULT_COLORS[0],
    (ch) => WAVEFORM_DEFAULT_COLORS[ch] ?? WAVEFORM_DEFAULT_COLORS[0]!,
  )
  waveformOpacities.value = seedArray<number>(prefs.opacities, typeof prefs.opacity === 'number' ? prefs.opacity : 0.55, () => 0.55)
  minimapMode.value = MINIMAP_MODES.includes(prefs.minimap as MinimapMode) ? (prefs.minimap as MinimapMode) : 'spectrogram'
  waveformLinkChannels.value = typeof prefs.link === 'boolean' ? prefs.link : true
  const both: WaveformBothPrefs = typeof prefs.both === 'object' && prefs.both !== null ? (prefs.both as WaveformBothPrefs) : {}
  waveformBothScale.value = both.scale === 'db' || both.scale === 'linear' ? both.scale : (waveformScales.value[0] ?? 'linear')
  waveformBothColor.value = typeof both.color === 'string' ? both.color : (waveformColors.value[0] ?? WAVEFORM_DEFAULT_COLORS[0]!)
  waveformBothOpacity.value = typeof both.opacity === 'number' ? both.opacity : (waveformOpacities.value[0] ?? 0.55)
}
// GAF1.1 (F-0167): the reading and writing rule lives in waveform-prefs-binding.ts — a section that could
// not be read is not «no section», and the defaults shown meanwhile are never written over it.
bindProjectWaveformPrefs({
  filePath: () => panelFilePath.value,
  sources: [viewMode, waveformScales, waveformColors, waveformOpacities, minimapMode, waveformLinkChannels,
    waveformBothScale, waveformBothColor, waveformBothOpacity],
  snapshot: currentWaveformPrefsObject,
  apply: (stored) => applyWaveformPrefsObject((stored as ReturnType<typeof loadWaveformPrefs> | null) ?? loadWaveformPrefs()),
  saveEditorDefault: (prefs) => {
    try {
      localStorage.setItem(STORAGE_TRACKS_WAVEFORM, JSON.stringify(prefs))
    } catch {
      // ignore
    }
  },
})
// ui-profiles UIP3.2: сохраняемый профиль берёт волну, которую видно, — активной вкладки.
watch(panelActive, (aActive) => {
  if (aActive) provideViewInForce('tracks-waveform', () => JSON.stringify(currentWaveformPrefsObject()))
}, { immediate: true })
interface WaveformTrack {
  readonly key: string
  readonly channel: number
  readonly label?: string
}
// SF28.1: driven by the unified layout model — ordered + hidden-filtered per channel. Kept LIGHT
// (no analysis) so this getter — evaluated eagerly by the height watch during setup — does not call
// applyHighZoom() before its deps (spectrogramHighZoomActive) are initialised (TDZ). The template
// resolves the per-channel analysis at render time via spectrogramAnalysisForChannel().
const waveformTracks = computed<WaveformTrack[]>(() => {
  const stereo = isSpectrogramStereo.value
  return orderedChannels('waveform', stereo ? 2 : 1).map((ch) => ({
    key: stereo ? (ch === 0 ? 'wL' : 'wR') : 'wMono',
    channel: ch,
    label: stereo ? (ch === 0 ? 'L' : 'R') : undefined,
  }))
})

// SF25: waveform track heights — same mutual-divider + uniform-bottom resize as the spectrogram.
const WAVEFORM_TRACK_HEIGHT_DEFAULT = 110
const WAVEFORM_TRACK_HEIGHT_MIN = 48
const WAVEFORM_TRACK_HEIGHT_MAX = 800
const STORAGE_TRACKS_WAVEFORM_TRACK_HEIGHTS = viewKey('tracks-waveform-track-heights')
function clampWaveformHeight(aValue: number): number {
  return Math.max(WAVEFORM_TRACK_HEIGHT_MIN, Math.min(WAVEFORM_TRACK_HEIGHT_MAX, Math.round(aValue)))
}
function loadStoredWaveformTrackHeights(): number[] {
  try {
    const raw = localStorage.getItem(STORAGE_TRACKS_WAVEFORM_TRACK_HEIGHTS)
    if (raw === null) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map(clampWaveformHeight)
  } catch {
    return []
  }
}
const waveformTrackHeights = ref<number[]>(loadStoredWaveformTrackHeights())
watch(waveformTrackHeights, (v) => {
  try { localStorage.setItem(STORAGE_TRACKS_WAVEFORM_TRACK_HEIGHTS, JSON.stringify(v)) } catch { /* ignore */ }
}, { deep: true })
// LS5.4 (owner 2026-08-14: «после hide/show высота графика становится дефолтной»). The array is
// keyed by CHANNEL, never by visible position. It used to follow waveformTracks — the list with
// hidden channels filtered OUT — so hiding L truncated the array to one entry: R started rendering
// with L's height, and restoring L found nothing at [1] and fell back to `base`. Both channels ended
// up the same, which is exactly what the owner saw. Channel count only changes on mono↔stereo.
// F-0028: …and on the START transient — overallChannelCount is 1 until the backend analysis
// arrives, so this immediate watch used to TRIM the stored [170,110] to [170] before topping it
// back up to [170,170]. syncChannelHeights never shortens the array and returns the SAME reference
// when there is nothing to add, so the deep-watch above writes nothing during startup.
watch(overallChannelCount, (aCount) => {
  waveformTrackHeights.value = syncChannelHeights(
    waveformTrackHeights.value, aCount, WAVEFORM_TRACK_HEIGHT_DEFAULT, clampWaveformHeight,
  )
}, { immediate: true })

// Waveform resize handlers (mirror the spectrogram: mutual divider + uniform bottom handle).
// GT11.7 unified resize (owner 2026-07-14): every resize bar behaves the same — gtrack graphs AND the
// overall wave/spectrum channels. Plain drag = just that graph; Ctrl/⌘ = every graph in the same
// GROUP (a voice / the overall wave / the overall spectrum) to one height; Shift = ALL graphs
// everywhere to one height. Overall channels keep per-channel heights — the divider below a channel
// and the bottom handle below the last channel each resize the channel ABOVE them.
type ResizeMode = 'one' | 'group' | 'all'
function resizeModeOf(ev: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): ResizeMode {
  return ev.shiftKey ? 'all' : holdsModifier(ev) ? 'group' : 'one'
}
// Shift scope: set EVERY graph (all gtrack lanes + all overall wave/spectrum channels) to one height.
function setAllGraphsHeight(target: number): void {
  gtracks.setAllLanesGraphsHeight(target)
  if (waveformTrackHeights.value.length > 0) {
    const h = clampWaveformHeight(target)
    waveformTrackHeights.value = waveformTrackHeights.value.map(() => h)
  }
  if (spectrogramTrackHeights.value.length > 0) {
    const h = clampTrackHeight(target)
    spectrogramTrackHeights.value = spectrogramTrackHeights.value.map(() => h)
  }
}
// AH3.2 (audacity-hotkeys, AH-D10): Ctrl+Shift+F — fit every graph into the visible editor height,
// on top of the Shift-resize primitive above.
//
// The split between "graphs" and "chrome" (row headers, time axes, gaps) is MEASURED rather than
// modelled: chrome = scrollHeight - sum(graph heights). Counting headers and axes by hand would be a
// second, drifting description of the layout — every new row type would silently break the fit. Each
// graph row carries data-graph-row so the two halves of the sum are read off the same DOM.
//
// setAllGraphsHeight clamps per graph kind, so a target below a minimum leaves the stack scrolling —
// honest: with enough rows the editor genuinely cannot show them all.
function fitGraphsToHeight(): void {
  const scroller = rootEl.value?.querySelector('.tracks-panel__scroll')
  if (!(scroller instanceof HTMLElement)) return
  const rows = Array.from(scroller.querySelectorAll('[data-graph-row]'))
    .filter((el): el is HTMLElement => el instanceof HTMLElement)
  if (rows.length === 0) return
  const rowsHeight = rows.reduce((sum, el) => sum + el.offsetHeight, 0)
  const chrome = scroller.scrollHeight - rowsHeight
  setAllGraphsHeight(Math.floor((scroller.clientHeight - chrome) / rows.length))
}

let overallResize: { kind: 'waveform' | 'spectrogram'; channel: number; startH: number; startY: number; mode: ResizeMode } | null = null
// LS5.4: `channel`, not the position in the visible stack — see the height arrays above. The bottom
// handle addresses the LAST VISIBLE channel, which is the graph it actually sits under.
function lastVisibleChannel(kind: TrackKind): number {
  const visible = kind === 'waveform' ? waveformTracks.value : spectrogramTracks.value
  return visible[visible.length - 1]?.channel ?? 0
}
function onOverallResizeDown(kind: 'waveform' | 'spectrogram', channel: number, ev: PointerEvent): void {
  const heights = kind === 'waveform' ? waveformTrackHeights.value : spectrogramTrackHeights.value
  const startH = heights[channel]
  if (startH === undefined) return
  overallResize = { kind, channel, startH, startY: ev.clientY, mode: resizeModeOf(ev) }
  ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
  ev.preventDefault()
}
function onOverallResizeMove(ev: PointerEvent): void {
  if (overallResize === null) return
  const target = overallResize.startH + (ev.clientY - overallResize.startY)
  if (overallResize.mode === 'all') { setAllGraphsHeight(target); return }
  const { kind, channel, mode } = overallResize
  if (kind === 'waveform') {
    const h = clampWaveformHeight(target)
    waveformTrackHeights.value = waveformTrackHeights.value.map((v, ch) => (mode === 'group' || ch === channel ? h : v))
  } else {
    const h = clampTrackHeight(target)
    spectrogramTrackHeights.value = spectrogramTrackHeights.value.map((v, ch) => (mode === 'group' || ch === channel ? h : v))
  }
}
function onOverallResizeUp(ev: PointerEvent): void {
  overallResize = null
  try { (ev.currentTarget as HTMLElement).releasePointerCapture(ev.pointerId) } catch { /* ignore */ }
}

// Reset the shared spectrogram view/selection when the file changes (fresh full view).
watch(() => panelFilePath.value, () => {
  spectrogramShared.view.value = null
  spectrogramShared.selection.value = null
  spectrogramShared.freqView.value = null
  zoomToggleMemory.value = null // AH3.1: the Shift+Z pair is per file
})
// project-store PR2.3 (PR-D13): the Tracks tab's time/freq windows are per-file project state —
// restored on open, written back debounced. Registered right after the reset watch (ordering).
bindProjectViewState({
  sectionName: 'viewTracks',
  filePath: () => panelFilePath.value,
  view: spectrogramShared.view,
  freqView: spectrogramShared.freqView,
})

// VF1.2 (viewport-follow-point, VF-D5): «Показывать выбранную точку». Здесь — ЕДИНСТВЕННОЕ место,
// где сходятся селекция (gtracks) и временнóе окно (spectrogramShared, свой у этой панели по
// GT-D10): из инспектора точки до окна не дотянуться. Поэтому охват получается сам собой —
// счётчик номера точки, клик в журнале, перенос фокуса на undo (GT10.36), удаление, диагностики,
// и отсоединённые окна тоже (их действия применяются к авторитетным синглтонам здесь).
//
// Следим за ИДЕНТИЧНОСТЬЮ селекции, а не за временем выбранной точки: иначе при перетаскивании
// вершины вьюпорт бежал бы за курсором каждый кадр. Разбор случаев — в чистом selectionRevealPlan,
// здесь только ПРИМЕНЕНИЕ плана.
const { followViewport } = useFollowViewport()
/** VF1.2: см. комментарий у корня — окно панели в виде строки, чтобы проба читала состояние,
 *  а не пиксели канвы. */
const timeViewHook = computed<string>(() => {
  const v = spectrogramShared.view.value
  return v === null ? 'full' : `${v.startSec.toFixed(3)}:${v.endSec.toFixed(3)}`
})
watch(gtracks.selection, (sel, prevSel) => {
  const plan = selectionRevealPlan({
    sel,
    prevSel: prevSel ?? null,
    // Время точки разрешает вызывающий: планировщик Vue-free и до модели не дотягивается. null =
    // точки под этим индексом уже нет (отмена унесла её), и это определённый случай, а не NaN.
    pointSec: sel === null ? null : gtracks.getVoice(sel.voiceId)?.points[sel.pointIndex]?.timeSec ?? null,
    lanes: gtracks.lanes.value,
    view: spectrogramShared.view.value,
    durationSec: viewAxisSec.value,
    // Читается В МОМЕНТ срабатывания: в дефолтном crossover селекция меняется ПОСРЕДИ жеста.
    suppressed: gtracks.isPointDragOpen(),
    enabled: followViewport.value,
  })
  if (plan === null) return
  if (plan.view !== undefined) spectrogramShared.view.value = plan.view
  if (plan.scrollLaneId !== undefined) {
    const laneId = plan.scrollLaneId
    void nextTick(() => {
      document.querySelector(`[data-gtrack-lane-wrap="${laneId}"]`)?.scrollIntoView({ block: 'nearest' })
    })
  }
  // VF-D8: только при ВХОДЕ селекции в голос без видимых кривых — иначе серия Ctrl+Z по такому
  // голосу выдала бы тост на каждый шаг с наслаивающимися таймаутами.
  if (plan.notice !== undefined) $q.notify({ type: 'info', message: t('audio.gtrackFollowVoiceHidden') })
})

// SB2.2 (status-bar plan, req 2b): the position/duration display format. Persisted PER FILE
// (SB-D5) as a {[filePath]: format} map; with no saved pick the format is auto-chosen from the
// clip duration (autoPickFormat). An explicit pick via the gear persists and wins.
const STORAGE_TIME_FORMAT = viewKey('tracks-timeformat')
function loadTimeFormatMap(): Record<string, TimeFormat> {
  try {
    const raw = localStorage.getItem(STORAGE_TIME_FORMAT)
    const parsed = raw !== null ? (JSON.parse(raw) as Record<string, string>) : {}
    const out: Record<string, TimeFormat> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if ((TIME_FORMATS as readonly string[]).includes(v)) out[k] = v as TimeFormat
    }
    return out
  } catch {
    return {}
  }
}
const timeFormatMap = ref<Record<string, TimeFormat>>(loadTimeFormatMap())
// The saved pick for the current file, if any; otherwise auto-pick from the duration.
const timeFormat = computed<TimeFormat>(() => {
  const path = panelFilePath.value
  const saved = path !== null ? timeFormatMap.value[path] : undefined
  // NP7.7: picked from the number the bar SHOWS — a format fitted to another length would print it
  // with the wrong precision.
  return saved ?? autoPickFormat(statusBarDurationSec.value)
})
function setTimeFormat(fmt: TimeFormat): void {
  const path = panelFilePath.value
  if (path === null) return
  timeFormatMap.value = { ...timeFormatMap.value, [path]: fmt }
  try {
    localStorage.setItem(STORAGE_TIME_FORMAT, JSON.stringify(timeFormatMap.value))
  } catch {
    // Ignore storage failures; the in-memory choice still applies for this session.
  }
}

// SB2.7 (feedback): show/hide the status-bar minimap (global UI pref, like the fold states). Hiding
// drops the minimap row so the status bar shrinks by its height.
const STORAGE_MINIMAP_HIDDEN = viewKey('tracks-minimap-hidden')
const minimapVisible = ref<boolean>(localStorage.getItem(STORAGE_MINIMAP_HIDDEN) !== 'true')
watch(minimapVisible, (v) => {
  try {
    localStorage.setItem(STORAGE_MINIMAP_HIDDEN, v ? 'false' : 'true')
  } catch {
    // Ignore storage failures; the in-memory toggle still applies for this session.
  }
})

// SF17.3: high-zoom analysis profile. Above `highZoomThreshold` (with hysteresis to avoid
// re-analysis thrash at the boundary) switch to a smaller FFT window or the reassign data
// mode for sharper time detail; changing these params re-analyses via the composable.
const spectrogramZoomFactor = computed(() => {
  const v = spectrogramShared.view.value
  const dur = spectrogramDuration.value
  if (v === null || dur <= 0) return 1
  const span = v.endSec - v.startSec
  return span > 0 ? dur / span : 1
})
const spectrogramHighZoomActive = ref(false)
watch(
  () => [
    spectrogramZoomFactor.value,
    spectrogramStore.settings.highZoomMode,
    spectrogramStore.settings.highZoomThreshold,
  ] as const,
  ([zoom, mode, threshold]) => {
    if (mode === 'off') {
      spectrogramHighZoomActive.value = false
      return
    }
    if (!spectrogramHighZoomActive.value && zoom >= threshold) spectrogramHighZoomActive.value = true
    else if (spectrogramHighZoomActive.value && zoom < threshold * 0.75) spectrogramHighZoomActive.value = false
  },
  { immediate: true },
)
// SF17.4 (variant C): `smallWindow` no longer reconfigures the whole-track analysis; it is
// applied per-tile via `spectrogramWindowOverride` (the worker serves sharper tiles for the
// visible window only). Only `reassign` still overrides the analysis params (it is inherently
// whole-track — reassignment scatter-writes the whole file).
function applyHighZoom(aBase: SpectrogramAnalysisParams): SpectrogramAnalysisParams {
  const s = spectrogramStore.settings
  if (!spectrogramHighZoomActive.value || s.highZoomMode !== 'reassign') return aBase
  return { ...aBase, data: 'reassign' }
}

// The per-tile FFT window override for the `smallWindow` mode (0 = none / not active).
const spectrogramWindowOverride = computed(() =>
  spectrogramHighZoomActive.value && spectrogramStore.settings.highZoomMode === 'smallWindow'
    ? spectrogramStore.settings.highZoomWindow
    : 0,
)

const spectrogramLeftAnalysis = computed(() => ({ ...applyHighZoom(spectrogramStore.analysisParams), channel: 0 }))
const spectrogramRightAnalysis = computed(() => ({ ...applyHighZoom(spectrogramStore.analysisParams), channel: 1 }))

// SA2.1: the analytic auto Y-range per lane (SA-D3: union of the lane's tonal, non-muted voices;
// SA-D4: padded ×0.5/×2 and quantized on the R10 grid). A cached computed Map, NOT a function —
// the stack re-renders at playhead frequency, and walking every point of every voice per tick is
// the exact cost this Map amortises: it recomputes only when the model / lanes / mute state change.
// null = auto off for the lane (toggle off, or no tonal content — SA-D3 "авто гаснет").
const laneAutoRanges = computed<Map<number, AutoSpectrumRange | null>>(() => {
  const out = new Map<number, AutoSpectrumRange | null>()
  const byId = new Map(gtracks.voices.value.map((v) => [v.id, v]))
  for (const lane of gtracks.lanes.value) {
    if (!isLaneSpectrumAutoRangeOn(lane)) {
      out.set(lane.id, null)
      continue
    }
    const laneVoices = lane.voiceIds.flatMap((id) => {
      const v = byId.get(id)
      return v !== undefined ? [v] : []
    })
    out.set(lane.id, autoSpectrumRange(laneVoices, (v) => isVoiceMutedInDump(v.id)))
  }
  return out
})

// SA2.1 (SA-D2 rev): the EFFECTIVE per-lane analysis params, field-priority resolved —
// owner-entered bound (laneSpectrumRange) > auto range > inherited (lane override / global).
// One Map so the template gets stable objects between dependency changes.
const laneAnalysisParams = computed<Map<number, SpectrogramAnalysisParams>>(() => {
  const out = new Map<number, SpectrogramAnalysisParams>()
  for (const lane of gtracks.lanes.value) {
    const o = gtracks.getLaneSpectrum(lane.id)
    const base = o !== null ? { ...toAnalysisParams(o), channel: 0 } : spectrogramLeftAnalysis.value
    const auto = laneAutoRanges.value.get(lane.id) ?? null
    const manual = gtracks.getLaneSpectrumRange(lane.id)
    // SA3.1 (SA-D7): the seeded auto window applies only while the lane INHERITS its settings —
    // a whole-object laneSpectrum override carries the owner's own window. The hop re-derives
    // from the seeded window with the base overlap (same formula as toAnalysisParams).
    const seededWindow = o === null ? gtracks.getLaneSpectrumWindow(lane.id) : null
    if (auto === null && manual === null && seededWindow === null) {
      out.set(lane.id, base)
      continue
    }
    let params: SpectrogramAnalysisParams = base
    if (auto !== null || manual !== null) {
      // start/stop are optional in the protocol; absent == the 0 sentinels (DC / Nyquist).
      const r = resolveRangeFields({ start: base.start ?? 0, stop: base.stop ?? 0 }, auto, manual)
      params = { ...params, start: r.start, stop: r.stop }
    }
    if (seededWindow !== null) {
      params = { ...params, window: seededWindow, hop: Math.max(1, Math.round(seededWindow * (1 - (base.overlap ?? 0.75)))) }
    }
    out.set(lane.id, params)
  }
  return out
})
// SF28.1: analysis params for a given channel (used by both the spectrogram and waveform tracks so
// each track fetches its own channel regardless of display order). Mono uses the base params.
function spectrogramAnalysisForChannel(ch: number): SpectrogramAnalysisParams {
  if (!isSpectrogramStereo.value) return applyHighZoom(spectrogramStore.analysisParams)
  return ch === 0 ? spectrogramLeftAnalysis.value : spectrogramRightAnalysis.value
}

// SG3.1 (SG-D7) + SG3.5: the OVERALL spectrogram tracks resolve each channel to the override IN
// EFFECT — the «Оба канала» group while the link toggle is ON, else the channel's own override —
// falling back to the program-level store (WS-D9 mirror: peer groups, link decides which renders).
// Kept SEPARATE from spectrogramAnalysisForChannel above, which the WAVEFORM tracks (and the gtrack
// lane fallback) also use — a spectrum override must not leak into the waveform analysis.
// SA4.1 (SA-D8 rev): the overall stack's auto Y-range — union over ALL tonal, non-muted voices of
// the file. One cached computed (not per-channel): the union is file-global; null while the flag
// is off or the file has no tonal content.
const overallAutoRange = computed<AutoSpectrumRange | null>(() => {
  // owner на приёмке SA4.2 (2026-09-03): авто-диапазон общего стека действует ТОЛЬКО при
  // включённом «Применить к обоим каналам» — раздельные каналы принадлежат своим настройкам
  // (пер-канальный оверрайд бьёт авто), поэтому при выключенной связке авто не применяется
  // вовсе, а его тумблер в форме гаснет (SpectrogramOverridesView).
  if (!spectrumOverrides.autoRange || !spectrumOverrides.linkChannels) return null
  return autoSpectrumRange(gtracks.voices.value, (v) => isVoiceMutedInDump(v.id))
})

function overallSpectrumAnalysis(ch: number): SpectrogramAnalysisParams {
  const o = spectrumOverrides.effective(ch)
  // SA4.2: a channel WITH its own override keeps it entirely — per-channel overrides beat auto.
  if (o !== null) return { ...applyHighZoom(toAnalysisParams(o)), channel: ch }
  const base = spectrogramAnalysisForChannel(ch)
  const auto = overallAutoRange.value
  if (auto === null) return base
  return { ...base, start: auto.startHz, stop: auto.stopHz }
}
function overallSpectrumRender(ch: number) {
  const o = spectrumOverrides.effective(ch)
  return o !== null ? toRenderOptions(o) : spectrogramStore.renderOptions
}

const spectrogramHasView = computed(() => spectrogramShared.view.value !== null)
// v-model bridge for the bottom minimap (SF10.4) onto the shared time window.
const spectrogramView = computed<TimeWindow | null>({
  get: () => spectrogramShared.view.value,
  set: (v) => {
    if (v !== null) spectrogramShared.view.value = v
  },
})
const spectrogramIsFull = computed(() =>
  spectrogramShared.view.value !== null &&
  isFullWindow(spectrogramShared.view.value, viewAxisSec.value),
)
function spectrogramZoomIn(): void {
  const v = spectrogramShared.view.value
  if (v === null) return
  spectrogramShared.view.value = zoomWindow(v, 0.5, 0.5, viewAxisSec.value)
}
function spectrogramZoomOut(): void {
  const v = spectrogramShared.view.value
  if (v === null) return
  spectrogramShared.view.value = zoomWindow(v, 2, 0.5, viewAxisSec.value)
}
function spectrogramFit(): void {
  spectrogramShared.view.value = fullWindow(viewAxisSec.value)
}

// AH3.1 (audacity-hotkeys, AH-D10): the zoom commands. Ctrl+1/Ctrl+3/Ctrl+F reuse the toolbar's own
// zoom actions, so keyboard and buttons can never drift apart.
/** Ctrl+2 (Zoom Normal) — in Audacity a FIXED scale around the cursor, not "fit the clip". */
const ZOOM_NORMAL_SPAN_SEC = 1
/** Shift+Z flips between the whole clip and the last window you were zoomed to (AH-D10). */
const zoomToggleMemory = ref<TimeWindow | null>(null)
function spectrogramZoomNormal(): void {
  if (spectrogramShared.view.value === null) return
  spectrogramShared.view.value = windowAroundSec(
    gtrackPlayheadSec.value ?? 0,
    ZOOM_NORMAL_SPAN_SEC,
    viewAxisSec.value,
  )
}
function spectrogramZoomToSelection(): void {
  const sel = spectrogramShared.selection.value
  if (sel === null) return
  spectrogramShared.view.value = clampWindow(
    { startSec: sel.timeStartSec, endSec: sel.timeEndSec },
    viewAxisSec.value,
  )
}
function spectrogramZoomToggle(): void {
  const view = spectrogramShared.view.value
  if (view === null) return
  const plan = zoomTogglePlan(view, zoomToggleMemory.value, viewAxisSec.value)
  spectrogramShared.view.value = plan.view
  zoomToggleMemory.value = plan.remember
}

// SF9.2: the ordered list of spectrogram tracks (mono = 1, stereo L/R = 2). Drives the
// stack render (each track + a divider between adjacent tracks + a bottom handle).
interface SpectrogramTrack {
  readonly key: string
  readonly channel: number
  readonly analysis: SpectrogramAnalysisParams
  readonly label?: string
  readonly primary: boolean
}
// SF28.1: ordered + hidden-filtered per the unified layout model. The first VISIBLE track is
// primary (drives the shared view/keyboard focus).
const spectrogramTracks = computed<SpectrogramTrack[]>(() => {
  if (!isSpectrogramStereo.value) {
    return [{ key: 'mono', channel: 0, analysis: overallSpectrumAnalysis(0), primary: true }]
  }
  return orderedChannels('spectrogram', 2).map((ch, i) => ({
    key: ch === 0 ? 'L' : 'R',
    channel: ch,
    analysis: overallSpectrumAnalysis(ch),
    label: ch === 0 ? 'L' : 'R',
    primary: i === 0,
  }))
})

// Keep the per-track heights array length in sync with the track count; new tracks get
// the first track's height (or the Audacity default), preserving existing sizes.
// LS5.4: keyed by CHANNEL, exactly like the waveform heights above — same defect, same fix.
// F-0028: same start-transient trim as the waveform watch above — syncChannelHeights never
// shortens the array and keeps the reference when there is nothing to add.
watch(overallChannelCount, (aCount) => {
  spectrogramTrackHeights.value = syncChannelHeights(
    spectrogramTrackHeights.value, aCount, SPECTROGRAM_TRACK_HEIGHT_DEFAULT, clampTrackHeight,
  )
}, { immediate: true })

// GT11.7: the waveform + spectrogram channel resize bars are handled by the unified onOverallResize*
// above (per-channel drag; Ctrl = the whole stack; Shift = every graph). The old mutual divider +
// uniform bottom handle were removed so all resize bars behave like the gtrack graph handles.

// --- Keyboard: the Tracks tab owns the player hotkeys while it is mounted (AudioPage's frozen
// handler early-returns when this tab is active). Escape closes the settings overlay; nav keys
// go to the primary track editor; Space toggles playback via the parent (transport lives there).
// AH1.2 (audacity-hotkeys, AH-D9): the old shouldIgnoreHotkey lumped BUTTONS in with text fields, so
// a single click on a lane gear (or the eye, or any toolbar button) left focus on a button and
// silently killed every editor hotkey until focus moved elsewhere. Classification now separates the
// two: a typing target blocks everything, a focused button blocks only the keys the browser uses to
// ACTIVATE that button (Space/Enter — 'editor-strict'). See composables/editor-hotkeys.ts.

// SF21: the primary spectrogram track editor. Global keydown delegates navigation keys to it
// when focus isn't in another control, so arrows/Home/End work anywhere in the window.
interface SpectrogramNavHandle { handleNavKey: (event: KeyboardEvent) => void }
const spectrogramNavRef = ref<SpectrogramNavHandle | null>(null)
function setPrimarySpectrogramRef(el: unknown, index: number): void {
  if (index === 0) spectrogramNavRef.value = (el as SpectrogramNavHandle | null) ?? null
}
// SF23 follow-up: the waveform primary is the nav target when the spectrogram is hidden.
const waveformNavRef = ref<SpectrogramNavHandle | null>(null)
function setPrimaryWaveformRef(el: unknown, index: number): void {
  if (index === 0) waveformNavRef.value = (el as SpectrogramNavHandle | null) ?? null
}
const trackEditorNav = computed(() => spectrogramNavRef.value ?? waveformNavRef.value)
// AH1.3: the nav keys moved into TRACKS_HOTKEYS (the 'trackEditorNav' command) — the old
// SPECTROGRAM_NAV_KEYS set matched by event.key alone, ignoring modifiers.

// JF1.3 (JF-D3): the manual Save flow (button, Ctrl+S, toasts, and the TE-D10a(4) «применить и
// сохранить» dialog) is GONE — writes happen through the write-through scheduler (JF1.1), and the
// dirty/undo bookkeeping that Save used to reset is handled by the post-save buildModel guards.
// gtracks.saveEdits() itself remains the write engine; the direct calls left below only FLUSH the
// debounce tail before a voice-state patch reloads the schedule with changed content — without the
// flush that reload would race the pending write and raise a false JF1.2 conflict.

// BK8a (owner 2026-07-13): per-voice playback mute, migrated from the removed "Воспроизведение"
// tab's GnauralScheduleView. AudioPage owns the patch via patch-voice-state. Mute state is read from
// the dump — the editor model does not carry it (editableToSchedule drops mute/hidden).
//
// It is NOT persisted in the .gnaural: since PR2.4 it lives in the project's voiceState section, and
// the file's <voice_mute> tag is stale (nothing writes it). That section is merged into the dump
// SERVER-side — server.ts::dumpGnauralSchedule via project-voice-state.ts::applyVoiceStateToDump
// (VSD2.1, F-0037/QA-I44). Two names to grep, so this line can be checked instead of believed.
//
// VCW-D5/VCW-D6 (F-0143, владелец 2026-12-15: «Двойной = туда и обратно»): ДВА чтения.
//   • isVoiceMuted — для ПЕРЕКЛЮЧАТЕЛЕЙ (иконка дорожки и Shift+U через laneMuted, галка формы дорожки, снимок и
//     восстановление соло Shift+S): «дамп + ждущее». Команда, ждущая идущую запись, уже видна, и второй щелчок даёт
//     обратную команду, а не повтор первой.
//   • isVoiceMutedInDump — для ОТРИСОВКИ (авто-диапазон спектра, наборы слоёв партитуры): только записанное. Рисуется
//     то, что слышно и лежит в проекте; двойной щелчок за время ожидания не гоняет пересчётов туда и обратно.
function isVoiceMutedInDump(aVoiceId: number): boolean {
  return panelSchedule.value?.voices.find((v) => v.id === aVoiceId)?.muted ?? false
}
function isVoiceMuted(aVoiceId: number): boolean {
  return voiceMutedWithPending(panelPendingVoiceState.value, aVoiceId, isVoiceMutedInDump(aVoiceId))
}

// BK8a (owner 2026-07-13): the same mute mirrored on each lane (button above the eye). A lane groups
// one or more voices; it counts as muted only when ALL are muted, and toggling flips them together in
// one batch patch (one server round-trip + reload).
function laneMuted(aLane: { voices: readonly { id: number }[] }): boolean {
  return aLane.voices.length > 0 && aLane.voices.every((v) => isVoiceMuted(v.id))
}
function onToggleLaneMuted(aLane: { voices: readonly { id: number }[] }): void {
  muteVoices(aLane.voices.map((v) => v.id), !laneMuted(aLane))
}
/**
 * BK8a + LNP2.2: заглушить/вернуть голоса одной пачкой — кнопка дорожки и форма дорожки (свойство ГОЛОСА, LNP-D4).
 *
 * VCW-D3 (F-0143): команда уходит странице сразу. Сброс хвоста правок (JF1.3) и ожидание идущей записи — её
 * центральная защита (AudioPage.applyScheduleVoiceStatePatches, PW5.6 / VCW-D2). Своя копия этого правила
 * здесь («сбросил — всё ещё грязно — выйти») бросала щелчок молча, когда сброс отвечал «занято»: запись
 * уже шла по таймеру автозаписи, а дождаться её панель не умела.
 */
function muteVoices(aVoiceIds: readonly number[], aMuted: boolean): void {
  if (aVoiceIds.length === 0) return
  // AH6.1: a mute set by hand is a new intent — solo stops being "in effect", and its snapshot is
  // dropped rather than restored (restoring would undo the very mute just requested).
  forgetSolo()
  emit('patch-voice-state-batch', aVoiceIds.map((voiceId) => ({ voiceId, muted: aMuted })))
}

// LCL1.3 (LCL-D4): цвет голоса из формы полосы — тем же путём, что mute: патч voiceState страницей (секция проекта;
// журнал правок его не ведёт — как и mute, LCL-D7); хвост правок и идущую запись дожидается страница (VCW-D3).
function colorVoice(aVoiceId: number, aColor: string): void {
  emit('patch-voice-state', { voiceId: aVoiceId, color: aColor })
}

// lane-panel LNP2.2/LNP3.1 (LNP-D4): голоса для формы дорожки — общим списком (форма показывает каждый с галкой состава).
// Меню-глаза больше нет (LNP3.1): форму строит сборщик панели «Дорожки» из lanePanelInput ниже.
// VCW-D6: форма показывает и ждущий цвет голоса (поданный, пока идёт запись) — тем же чтением «дамп + ждущее», что и
// галка «Без звука»; правило цвета — одно, voiceDotColor/voiceOwnColor, ему просто отдают ждущий цвет.
function laneFormVoiceWithPendingColor(aVoice: GTrackVoice): GTrackVoice {
  const color = voiceColorWithPending(panelPendingVoiceState.value, aVoice.id, aVoice.color)
  return color === aVoice.color ? aVoice : { ...aVoice, color }
}
const laneFormVoices = computed<LanePanelVoiceInput[]>(() => gtracks.voices.value.map((v, vi) => ({
  id: v.id,
  label: v.description.trim() !== '' ? v.description : `#${v.id}`,
  type: v.type,
  typeIndex: v.typeIndex,
  dotColor: voiceDotColor(laneFormVoiceWithPendingColor(v), vi),
  ownColor: voiceOwnColor(laneFormVoiceWithPendingColor(v).color),
  paletteColor: voicePaletteColor(vi),
  muted: isVoiceMuted(v.id),
  inMix: gtracks.isVoiceInMix(v.id),
  preparse: gtracks.isVoicePreparse(v.id),
})))
/** LNP2.2: контекст применителя действий формы — gtracks, общие графики и то, что умеет только эта панель. */
// lane-panel LNP4.2 (LNP-D9): форма общего спектра в панели — те же снимок и применитель, что у «Параметров» спектра.
const overallSpectrumFormSnapshot = useOverridesSnapshot()
const applyOverallSpectrumFormAction = useApplyOverridesAction()
const laneActionCtx: LanePanelActionContext = {
  gtracks,
  overall: overallGraphs,
  get isGnaural() { return panelMode.value === 'gnaural' },
  laneState: (aLaneId) => {
    const lane = gtracks.lanes.value.find((l) => l.id === aLaneId)
    if (lane === undefined) return null
    return {
      voiceIds: lane.voiceIds,
      folded: lane.folded ?? false,
      soloMode: lane.soloMode ?? 'off',
      soloWaveHidden: lane.soloWaveHidden ?? false,
      soloSpectrumHidden: lane.soloSpectrumHidden ?? false,
    }
  },
  setVoicesMuted: (aVoiceIds, aMuted) => { muteVoices(aVoiceIds, aMuted) },
  setVoiceColor: (aVoiceId, aColor) => { colorVoice(aVoiceId, aColor) },
  removeLane: (aLaneId) => onRemoveLane(aLaneId),
  removeVoiceOfLane: (aLaneId) => {
    const lane = [...gtracks.visibleLanes.value, ...gtracks.hiddenLanes.value].find((l) => l.id === aLaneId)
    if (lane !== undefined) onRemoveVoiceOfLane(lane)
  },
  seedLaneAutoWindow: (aLaneId) => maybeSeedLaneAutoWindow(aLaneId),
  select: (aSelection) => selectLanePanelRow(aSelection, lanePanelScope()),
  applyWaveformForm: (aAction) => applyWaveformFormAction(aAction, overallWaveformCtx()),
  applySpectrumForm: (aAction) => applyOverallSpectrumFormAction(aAction),
}
// lane-panel LNP2.3 (LNP-D8): панель «Дорожки» (одна на страницу) берёт снимок и отдаёт действия ПАНЕЛИ АКТИВНОЙ
// вкладки — этой, пока она показана (lane-panel-host.ts). Вход сборщика — то же, что видит этот трекбар: слой gtracks
// вкладки, разрешённые дорожки (клипы — как их получает канва; hidden — с сырой дорожки), доступность общих графиков
// (PCV3.2), сохранённый порядок блоков вкладки; контекст — тот же laneActionCtx, что у меню-глаза.
function lanePanelScope(): LanePanelSelectionScope {
  return {
    filePath: panelFilePath.value,
    lanes: gtracks.lanes.value,
    overallIds: OVERALL_GRAPHS.filter((g) => overallGraphAvailable.value.get(g.id) === true).map((g) => g.id),
    samePath: isSameProjectPath,
  }
}
const resolvedLaneById = computed(() => new Map([...gtracks.visibleLanes.value, ...gtracks.hiddenLanes.value].map((l) => [l.id, l])))
function lanePanelInput(): Omit<LanePanelBuildInput, 'selection'> {
  const resolved = resolvedLaneById.value
  return {
    isGnaural: panelMode.value === 'gnaural',
    lanes: gtracks.lanes.value.flatMap((raw) => {
      const lane = resolved.get(raw.id)
      return lane === undefined ? [] : [{ ...lane, hidden: raw.hidden }]
    }),
    voices: laneFormVoices.value,
    overall: OVERALL_GRAPHS.map((g) => ({
      graphId: g.id,
      blockId: g.blockId,
      labelKey: g.labelKey,
      available: overallGraphAvailable.value.get(g.id) === true,
      hidden: overallGraphs.isHidden(g.id),
      folded: overallGraphs.isFolded(g.id),
    })),
    storedBlockOrder: graphLayout.layout.value.blocks ?? undefined,
    removableVoiceName: (aLaneId) => {
      const lane = resolved.get(aLaneId)
      return lane === undefined ? null : laneRemovableVoiceName(lane)
    },
    overallForms: { wave: overallWaveformFormSnapshot.value, spectrum: overallSpectrumFormSnapshot.value },
  }
}
onBeforeUnmount(registerLanePanelHost({ input: lanePanelInput, scope: lanePanelScope, ctx: laneActionCtx }, () => panelActive.value))
// lane-panel LNP4.1 (LNP-D8): форма общей волны этой вкладки — для панели «Параметры полос» (LNP4.2) и отсоединённого окна.
onBeforeUnmount(registerWaveformFormHost({ snapshot: () => overallWaveformFormSnapshot.value, ctx: overallWaveformCtx }, () => panelActive.value))
// lane-panel LNP3.1 (LNP-D7): выбрать дорожку в панели «Дорожки»; открыть закрытую панель — по aOpen.
const laneNameClickOpensPanel = useLaneNameClickOpensPanel()
function openLaneInPanel(aLaneId: number, aOpen: boolean): void {
  laneActionCtx.select({ kind: 'lane', laneId: aLaneId })
  if (aOpen) tracksListPanel.open = true
  // Открытая панель показывает форму поверх других плавающих панелей (PL4.1: иначе её закрывали бы, например,
  // «Свойства точки»). Свёрнутую настройкой панель клик не открывает — и не трогает.
  if (tracksListPanel.open) tracksListPanel.bringToFront()
}
// lane-panel LNP4.2 (LNP-D9): шестерёнка заголовка общей волны / общего спектра (и Shift+M) открывает панель на своей
// строке; повторное нажатие, когда панель уже показывает эту строку, панель закрывает — как раньше закрывала окно
// «Параметры» спектра та же шестерёнка.
function overallOpenInPanel(aGraphId: 'wave' | 'spectrum'): boolean {
  if (!tracksListPanel.open) return false
  const selection = resolvedLanePanelSelection(lanePanelScope())
  return selection !== null && selection.kind === 'overall' && selection.graphId === aGraphId
}
function toggleOverallInPanel(aGraphId: 'wave' | 'spectrum'): void {
  if (overallOpenInPanel(aGraphId)) {
    tracksListPanel.open = false
    return
  }
  laneActionCtx.select({ kind: 'overall', graphId: aGraphId })
  tracksListPanel.open = true
  tracksListPanel.bringToFront()
}
function onLaneNameClick(aLaneId: number): void {
  openLaneInPanel(aLaneId, laneNameClickOpensPanel.value)
}

// AH6.1 (audacity-hotkeys, AH-D4): Shift+S — solo the focused lane by muting every other one, which
// is how the owner defined it. Since mute is the real per-voice flag, solo is a BULK MUTE, so the
// pre-solo state is snapshotted: without it, switching solo off would silently erase mutes the user
// had set by hand. The snapshot survives soloing a different lane (it still describes the state
// before ANY solo) and dies with the file or with a manual mute.
const soloLaneId = ref<number | null>(null)
let soloSnapshot: Map<number, boolean> | null = null

function forgetSolo(): void {
  soloLaneId.value = null
  soloSnapshot = null
}
watch(() => panelFilePath.value, forgetSolo)

// VCW-D3 (F-0143): команда подаётся всегда — её не бросают. Прежде здесь был свой сброс хвоста правок (JF1.3) с
// отказом «после сброса всё ещё грязно» (риск R4 «отказ вместо половины»): он бросал Shift+S молча и тогда, когда
// сброс отвечал «занято» — запись уже шла. Хвост, ожидание записи и «не применять половину» на отказе записи —
// центральная защита страницы (AudioPage.applyScheduleVoiceStatePatches, VCW-D2): патч ждёт там целиком.
function applyMutePatches(aPatches: readonly VoiceMutePatch[]): void {
  if (aPatches.length === 0) return
  emit('patch-voice-state-batch', aPatches.map((p) => ({ voiceId: p.voiceId, muted: p.muted })))
}

function toggleFocusedLaneSolo(): void {
  const lane = gtracks.focusedLane.value
  if (lane === null) return
  const lanes = gtracks.visibleLanes.value.map((l) => ({ id: l.id, voiceIds: l.voiceIds }))
  if (soloLaneId.value === lane.id && soloSnapshot !== null) {
    applyMutePatches(restoreMutePatches(soloSnapshot, isVoiceMuted))
    forgetSolo()
    return
  }
  // Снимок соло — по экрану в момент нажатия (VCW-D3), как и прежде.
  const snapshot = soloSnapshot ?? muteSnapshot(lanes, isVoiceMuted)
  applyMutePatches(soloMutePatches(lanes, lane.id, isVoiceMuted))
  soloSnapshot = snapshot
  soloLaneId.value = lane.id
}

// owner 2026-07-13: overall-mix inclusion, mirrored on the lane (button under the eye). Purely a
// client display filter (no schedule patch/reload) — the overall wave/spectrum re-render because their
// soloVoiceIds (mixVoiceIds) change. A lane is "in mix" only when ALL its voices are.
function laneInMix(aLane: { voices: readonly { id: number }[] }): boolean {
  return aLane.voices.length === 0 || aLane.voices.every((v) => gtracks.isVoiceInMix(v.id))
}
function onToggleLaneInMix(aLane: { voices: readonly { id: number }[] }): void {
  const next = !laneInMix(aLane)
  for (const v of aLane.voices) gtracks.setVoiceInMix(v.id, next)
}

// AH4 (audacity-hotkeys, AH-D1/AH-D6/AH-D13): position and selection over the time axis. The rules
// are pure and tested in time-selection.ts; this binds them to the playhead, the shared selection
// and the focused lane.
//
// AH-D1: there is no separate edit cursor — every "cursor" command is a seek. The axis is ONE loop
// (spectrogramDuration), so "the end of the project" means the end of the axis, not of a multi-loop
// playback session.
/** gtrackPlayheadSec is null until a position is known; for these commands that is the start. */
function playheadSec(): number {
  return gtrackPlayheadSec.value ?? 0
}
function seekBySec(aDeltaSec: number): void {
  handleSeek(seekTarget(playheadSec(), aDeltaSec, spectrogramDuration.value))
}
/** Every point time of the focused lane's voices — a lane may group several (AH-D6). */
function focusedLanePointTimes(): number[] {
  const lane = gtracks.focusedLane.value
  if (lane === null) return []
  return lane.voices.flatMap((voice) => voice.points.map((point) => point.timeSec))
}
function seekToPoint(aSide: 'prev' | 'next'): void {
  const times = focusedLanePointTimes()
  const target = aSide === 'prev'
    ? prevPointTime(times, playheadSec())
    : nextPointTime(times, playheadSec())
  if (target === null) return // outer point, or no focused lane — no wrap-around (AH-D6)
  handleSeek(target)
}
/**
 * Write a keyboard-made selection. The frequency band is NOT a keyboard concept: an existing
 * selection keeps the band the mouse gave it, and a fresh one spans the full height — otherwise
 * Shift+← would silently produce an invisible zero-height rectangle.
 */
function applyTimeSelection(aSpan: TimeSpan | null): void {
  if (aSpan === null) {
    spectrogramShared.selection.value = null
    return
  }
  const previous = spectrogramShared.selection.value
  spectrogramShared.selection.value = {
    timeStartSec: aSpan.startSec,
    timeEndSec: aSpan.endSec,
    topLo: previous?.topLo ?? 0,
    topHi: previous?.topHi ?? 1,
  }
}
function currentTimeSelection(): TimeSpan | null {
  const sel = spectrogramShared.selection.value
  return sel === null ? null : { startSec: sel.timeStartSec, endSec: sel.timeEndSec }
}
function extendSelection(aSide: 'left' | 'right'): void {
  applyTimeSelection(selectionExtend(
    currentTimeSelection(), playheadSec(), aSide, SEEK_STEP_SEC, spectrogramDuration.value,
  ))
}
function contractSelection(aSide: 'left' | 'right'): void {
  applyTimeSelection(selectionContract(currentTimeSelection(), aSide, SEEK_STEP_SEC))
}
function selectToTime(aTargetSec: number): void {
  applyTimeSelection(selectionToTarget(playheadSec(), aTargetSec, spectrogramDuration.value))
}
// owner 2026-07-29: Shift+J/K walk the selection outward by points and Ctrl+Shift+J/K walk it back
// in, so holding a key keeps moving. The first version measured from the playhead, which made
// repeated presses idempotent — the playhead does not move, so the same point kept being selected.
function extendSelectionToPoint(aSide: 'left' | 'right'): void {
  const next = selectionExtendToPoint(
    currentTimeSelection(), playheadSec(), focusedLanePointTimes(), aSide, spectrogramDuration.value,
  )
  if (next === null) return // no point left on that side — leave the selection as it is
  applyTimeSelection(next)
}
function contractSelectionToPoint(aSide: 'left' | 'right'): void {
  applyTimeSelection(selectionContractToPoint(currentTimeSelection(), focusedLanePointTimes(), aSide))
}

// AH5.2 (AH-D5): Shift+Space / B play a region. Only the LOCAL player can do it — the gnaural cli's
// protocol carries neither a loop nor a region message — so both keys are gated on a wav/flac being
// the thing that plays (or that is on display and would start playing).
function localPlaybackAvailable(): boolean {
  const kind = audio.activePlaybackMode ?? panelMode.value
  return kind === 'wav' || kind === 'flac'
}
function playRegionFromSelection(aLoop: boolean): void {
  const sel = spectrogramShared.selection.value
  // No selection: looping the whole file is still a sensible Shift+Space; playing "the region" is
  // not, so the command's `when` already kept B out of here.
  const region = sel === null
    ? { startSec: 0, endSec: spectrogramDuration.value, loop: aLoop }
    : { startSec: sel.timeStartSec, endSec: sel.timeEndSec, loop: aLoop }
  if (region.endSec - region.startSec <= 0) return
  emit('play-region', region)
}

// AH2.2/AH2.4 (audacity-hotkeys, AH-D3/AH-D14): move the focus and keep the focused stop on screen.
// The ORDER here must match the DOM order of the stack — lanes first, then the overall wave group,
// then the overall spectrum group — because Up/Down are read as "the row above / below".
// A group header is one stop, not one per L/R channel: the header is what carries the fold, the eye
// and the gear, so it is the row the user sees and the row Shift+M acts on.
const OVERALL_WAVE_STOP = OVERALL_WAVE_GRAPH.focusStop
const OVERALL_SPECTRUM_STOP = OVERALL_SPECTRUM_GRAPH.focusStop
const OVERALL_SCORE_STOP = OVERALL_SCORE_GRAPH.focusStop
const OVERALL_VOICE_LEVELS_STOP = OVERALL_VOICE_LEVELS_GRAPH.focusStop
const OVERALL_STEREO_MAP_STOP = OVERALL_STEREO_MAP_GRAPH.focusStop
const overallWaveVisible = computed(() =>
  showWaveform.value && hasSpectrogramData.value && overallMixActive.value && !overallWaveHidden.value,
)
const overallSpectrumVisible = computed(() =>
  showSpectrogram.value && hasSpectrogramData.value && overallMixActive.value && !overallSpectrumHidden.value,
)
/** PCV-D9: is a registry graph on screen right now (its block renders and is a focus stop)? Each graph
 *  has its own gate — the wave and the spectrum follow the view preset and the analysis. */
const overallGraphVisible = computed<ReadonlyMap<string, boolean>>(() => new Map([
  [OVERALL_WAVE_GRAPH.id, overallWaveVisible.value],
  [OVERALL_SPECTRUM_GRAPH.id, overallSpectrumVisible.value],
  [OVERALL_SCORE_GRAPH.id, scoreVisible.value],
  [OVERALL_VOICE_LEVELS_GRAPH.id, voiceLevelsVisible.value],
  [OVERALL_STEREO_MAP_GRAPH.id, stereoMapVisible.value],
]))
// --- graph-dragbars GD2.1 (GD-D3): the stack renders from the ORDER MODEL, not from the template --
//
// Two v-fors replace the hard-coded sequence: one over BLOCKS (the lanes and the two overall stacks,
// which the owner may interleave freely) and, inside a lane, one over its GRAPHS. DOM order is the
// model's order — CSS `order` would have moved only the pixels while the keyboard traversal below,
// the uitest probes and a screen reader all kept reading the old sequence.
//
// `graphLayout` itself is created much earlier, right after the stores: the channel order reads it
// (GD4.2), and a `watch` over that order would evaluate its source during setup and hit the
// temporal dead zone of a const declared down here — the crash that typechecks and builds fine.

/** The block sequence as plain ids. Deliberately built from lane IDS (not from `visibleLanes`, whose
 *  resolveLane depends on the schedule): focusStops below reads this, and the AH2.4 note in
 *  use-gtrack-lanes asks that keyboard navigation not recompute on every point drag. */
const blockOrderIds = computed<string[]>(() => resolveOrder(
  // PCV3.2: a graph that does not exist in this document (the score without a PCM voice) is not a block — a stored
  // order that names it keeps its place only until it exists again (resolveOrder drops what is not canonical).
  [
    ...gtracks.visibleLaneIds.value.map(laneBlockId),
    ...OVERALL_GRAPHS.filter((g) => overallGraphAvailable.value.get(g.id) === true).map((g) => g.blockId),
  ],
  graphLayout.layout.value.blocks ?? undefined,
))

/** One graph inside a lane: a schedule curve, or a solo-audio sub-lane. A discriminated union, so
 *  the template's `v-if="g.kind === 'curve'"` also proves to vue-tsc that `g.mode` is a real mode.
 *  `firstCurve` (GD-D9) marks the graph that carries the inline solo underlay and the top time axis
 *  — the two things the old template keyed to `mi === 0`. */
type LaneGraph =
  | { readonly kind: 'curve'; readonly id: string; readonly mode: GTrackMode; readonly height: number; readonly firstCurve: boolean }
  | { readonly kind: 'wave' | 'spectrum'; readonly id: string; readonly mode: null; readonly height: number; readonly firstCurve: false }
type RenderBlock =
  | {
      readonly kind: 'lane'
      readonly id: string
      readonly lane: ResolvedGTrackLane
      readonly graphs: readonly LaneGraph[]
      /** The old `gIndex === firstUnfoldedGIndex`: the top time axis rides this lane. */
      readonly firstUnfolded: boolean
    }
  | { readonly kind: 'wave'; readonly id: string }
  | { readonly kind: 'spectrum'; readonly id: string }
  | { readonly kind: 'score'; readonly id: string }
  | { readonly kind: 'voice-levels'; readonly id: string }
  | { readonly kind: 'stereo-map'; readonly id: string }

/** A lane's graphs in render order. The canonical list is what the lane HAS on screen right now —
 *  curves (unless curvesHidden), then the solo sub-lanes — i.e. exactly the conditions the template
 *  used to carry; the stored order then permutes it. */
function laneGraphsOf(lane: ResolvedGTrackLane): LaneGraph[] {
  const canonical: string[] = []
  if (!lane.curvesHidden) for (const m of lane.modes) canonical.push(modeGraphId(m))
  if (laneWaveSublane(lane) && !lane.soloWaveHidden) canonical.push(LANE_GRAPH_WAVE)
  if (laneSpectrumSublane(lane) && !lane.soloSpectrumHidden) canonical.push(LANE_GRAPH_SPECTRUM)
  let seenCurve = false
  return resolveOrder(canonical, graphLayout.layout.value.laneGraphs[String(lane.id)]).map((id): LaneGraph => {
    const mode = graphModeOf(id)
    if (mode !== null) {
      const firstCurve = !seenCurve
      seenCurve = true
      return { kind: 'curve', id, mode, height: lane.modeHeights[mode]!, firstCurve }
    }
    return id === LANE_GRAPH_WAVE
      ? { kind: 'wave', id, mode: null, height: lane.soloWaveHeight, firstCurve: false }
      : { kind: 'spectrum', id, mode: null, height: lane.soloSpectrumHeight, firstCurve: false }
  })
}

const renderBlocks = computed<RenderBlock[]>(() => {
  // The lane blocks materialize only while the gtrack stack is on screen; the ids stay in
  // blockOrderIds either way, so the focus list keeps the membership it has always had.
  const lanes = showGtracks.value ? gtracks.visibleLanes.value : []
  const byBlock = new Map(lanes.map((l) => [laneBlockId(l.id), l]))
  const out: RenderBlock[] = []
  let firstUnfoldedTaken = false
  for (const id of blockOrderIds.value) {
    const lane = byBlock.get(id)
    if (lane !== undefined) {
      const firstUnfolded = !lane.folded && !firstUnfoldedTaken
      if (firstUnfolded) firstUnfoldedTaken = true
      out.push({ kind: 'lane', id, lane, graphs: laneGraphsOf(lane), firstUnfolded })
    } else if (id === OVERALL_WAVE_BLOCK) {
      out.push({ kind: 'wave', id })
    } else if (id === OVERALL_SPECTRUM_BLOCK) {
      out.push({ kind: 'spectrum', id })
    } else if (id === OVERALL_SCORE_BLOCK) {
      out.push({ kind: 'score', id })
    } else if (id === OVERALL_VOICE_LEVELS_BLOCK) {
      out.push({ kind: 'voice-levels', id })
    } else if (id === OVERALL_STEREO_MAP_BLOCK) {
      out.push({ kind: 'stereo-map', id })
    }
  }
  return out
})

const focusStops = computed<string[]>(() => blockOrderIds.value.flatMap((id) => {
  const graph = overallGraphByBlock(id)
  if (graph !== undefined) return overallGraphVisible.value.get(graph.id) === true ? [graph.focusStop] : []
  const laneId = blockLaneId(id)
  return laneId === null ? [] : [laneFocusStop(laneId)]
}))
/** The focus as the UI should read it: a stop that has since disappeared reads as "no focus". */
const focusedStop = computed<string | null>(() => clampFocus(focusStops.value, gtracks.focusedStop.value))
function setFocusedStop(aStop: string): void {
  gtracks.setFocusedStop(aStop)
}
function revealFocusedStop(): void {
  const stop = gtracks.focusedStop.value
  if (stop === null) return
  void nextTick(() => {
    const el = rootEl.value?.querySelector(`[data-focus-stop="${stop}"]`)
    if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' })
  })
}
function moveLaneFocus(aDelta: number): void {
  gtracks.setFocusedStop(focusByDelta(focusStops.value, focusedStop.value, aDelta))
  revealFocusedStop()
}
function focusLaneEdge(aEdge: 'first' | 'last'): void {
  gtracks.setFocusedStop(focusEdge(focusStops.value, aEdge))
  revealFocusedStop()
}
const hasFocusableLanes = (): boolean => focusStops.value.length > 0

// AH6.2 (AH-D14, AH-Q2): Shift+M opens whatever the focused row's gear opens — the lane settings
// overlay for a track, the group settings for either overall graph. This is the one track command
// that means something on an overall row, since every row has a gear.
function openFocusedRowSettings(): void {
  const stop = focusedStop.value
  // lane-panel LNP4.2 (LNP-D9): общая волна и общий спектр — их формы в панели «Параметры полос», на своей строке.
  if (stop === OVERALL_WAVE_STOP) {
    toggleOverallInPanel('wave')
    return
  }
  if (stop === OVERALL_SPECTRUM_STOP) {
    toggleOverallInPanel('spectrum')
    return
  }
  // lane-panel LNP3.1: настройки дорожки — её форма в панели «Дорожки» (диалога больше нет); панель открывается всегда —
  // это явная команда «открыть настройки», а не клик по имени.
  const lane = gtracks.focusedLane.value
  if (lane !== null) openLaneInPanel(lane.id, true)
}

// AH3.3 (AH-D10): Ctrl+Shift+C / Ctrl+Shift+X fold every row of the stack — the gtrack lanes and,
// per AH-D14, the overall graph groups as well (PCV-D9: every registry entry).
// pcm-viz PCV3.3 (PCV-D10, PCV-D21, владелец п. 18): the score's two layers — all the PCM voices of the mix against
// all the other voices of the mix (excluded and muted ones are not in the sound) — measured on the engine's render
// through the solo-levels route, which holds no spectrogram analysis: the per-file analysis limit is untouched.
// Requested only while the score is visible; each layer is refreshed by the reload key the overall wave uses for a
// voice set (reloadKeyFor), so an edit re-measures only the layer whose voice changed. Declared at the end of setup:
// the immediate watch reads refs declared all over this file.
// score-levels-wait SLW-D3 (F-0144): on a long schedule the server answers "still rendering" and the store asks again;
// it stops when the layer is no longer wanted here — the score hidden, the panel's file changed, the layer's voice set
// changed or the panel unmounted (a new reload key of the same set the store sees by itself).
const soloLevelsStore = getSoloLevelsStore()
const scoreLayerVoiceSets = computed(() => scoreLayerSets(gtracks.voices.value, gtracks.isVoiceInMix, isVoiceMutedInDump))
let scoreLayersUnmounted = false
onBeforeUnmount(() => {
  scoreLayersUnmounted = true
})
const scoreLayerStillWanted = (aPath: string, aIds: readonly number[]) => (): boolean => {
  if (scoreLayersUnmounted || !scoreVisible.value || panelFilePath.value !== aPath) return false
  const key = soloLevelsSetKey(aPath, aIds)
  const sets = scoreLayerVoiceSets.value
  return [sets.pcm, sets.others].some((aSet) => aSet.length > 0 && soloLevelsSetKey(aPath, aSet) === key)
}
watch(
  () => {
    const sets = scoreLayerVoiceSets.value
    return `${scoreVisible.value}|${panelFilePath.value ?? ''}|${sets.pcm.join(',')}:${reloadKeyFor(sets.pcm)}|${sets.others.join(',')}:${reloadKeyFor(sets.others)}`
  },
  () => {
    const path = panelFilePath.value
    if (!scoreVisible.value || path === null) return
    const sets = scoreLayerVoiceSets.value
    for (const ids of [sets.pcm, sets.others]) {
      if (ids.length > 0) soloLevelsStore.request(path, ids, reloadKeyFor(ids), scoreLayerStillWanted(path, ids))
    }
  },
  { immediate: true },
)
const scoreLayerLevels = computed(() => {
  const path = panelFilePath.value
  const sets = scoreLayerVoiceSets.value
  const read = (aIds: readonly number[]) => {
    if (path === null || aIds.length === 0) return null
    const entry = soloLevelsStore.entry(path, aIds)
    return entry?.state === 'ready' ? entry : null
  }
  const pcm = read(sets.pcm)
  const others = read(sets.others)
  const any = pcm ?? others
  return {
    pcm: pcm?.rms ?? null,
    others: others?.rms ?? null,
    bucketSec: any === null ? 0 : any.levels.bucketFrames / any.levels.sampleRate,
  }
})
// score-levels-wait SLW-D8 (F-0144): the line under the score — per layer, the progress of the first load, a stalled
// render being retried, or «stopped by the user» (the rules: scoreLevelsLayerNotice).
const scoreLevelsNotices = computed<readonly ScoreLevelsLayerNotice[]>(() => {
  const path = panelFilePath.value
  if (path === null || !scoreVisible.value) return []
  const sets = scoreLayerVoiceSets.value
  const notices: ScoreLevelsLayerNotice[] = []
  for (const [layer, ids] of [['pcm', sets.pcm], ['others', sets.others]] as const) {
    if (ids.length === 0) continue
    const notice = scoreLevelsLayerNotice(layer, soloLevelsStore.entry(path, ids), soloLevelsStore.work(path, ids))
    if (notice !== null) notices.push(notice)
  }
  return notices
})

// --- pcm-viz PCV-D22 (владелец пп. 19–20): Ctrl+стрелки --------------------------------------------------------------
// The graph the user last pressed in decides the axes: its time window and its value axis (GTrackView.nudgeTo, the
// inverse of its own drawing). null — the last press was in a clip strip or the score: those have no value axis, so
// ↑↓ do nothing and ←→ use any lane graph's time mapping (every graph shares the window and the side margins).
const nudgeGraph = ref<{ readonly laneId: number; readonly mode: GTrackMode } | null>(null)
type NudgeView = { nudgeTo: (aTimeSec: number, aValue: number, aDxPx: number, aDyPx: number) => { timeSec: number; value: number } | null }
const nudgeViews = new Map<string, NudgeView>()
function registerNudgeView(aLaneId: number, aMode: GTrackMode, aEl: unknown): void {
  const key = `${aLaneId}:${aMode}`
  if (aEl !== null && typeof (aEl as Partial<NudgeView>).nudgeTo === 'function') nudgeViews.set(key, aEl as NudgeView)
  else nudgeViews.delete(key)
}
/** The held-Ctrl session: where the anchor started and how many pixels it has travelled (the live edit is applied to
 *  the state BEFORE it, so every key press sends the whole offset — PCV-D18). */
let nudgeSession: { anchorKey: string; originTime: number; originValue: number; dx: number; dy: number } | null = null
function nudgeByKey(aEvent: KeyboardEvent): void {
  const targets = gtracks.nudgeTargets()
  if (targets === null) return
  const graph = nudgeGraph.value
  const view = (graph === null ? undefined : nudgeViews.get(`${graph.laneId}:${graph.mode}`)) ?? nudgeViews.values().next().value
  if (view === undefined) return
  const mode: GTrackMode = graph?.mode ?? 'volume'
  const anchorKey = `${targets.anchor.voiceId}:${targets.anchor.pointIndex}`
  if (nudgeSession === null || gtracks.liveEditKey() !== 'nudge' || nudgeSession.anchorKey !== anchorKey) {
    const point = gtracks.getPoint(targets.anchor)
    if (point === null) return
    nudgeSession = { anchorKey, originTime: point.timeSec, originValue: pointValue(point, mode), dx: 0, dy: 0 }
  }
  const step = aEvent.altKey ? 10 : 1
  if (aEvent.key === 'ArrowLeft') nudgeSession.dx -= step
  else if (aEvent.key === 'ArrowRight') nudgeSession.dx += step
  else if (aEvent.key === 'ArrowUp') nudgeSession.dy += step
  else if (aEvent.key === 'ArrowDown') nudgeSession.dy -= step
  const to = view.nudgeTo(nudgeSession.originTime, nudgeSession.originValue, nudgeSession.dx, graph === null ? 0 : nudgeSession.dy)
  if (to === null) return
  gtracks.nudgeSelection(targets.anchor, targets.group, to.timeSec, graph === null ? null : to.value, mode)
  // While the live edit is open the anchor's index may change (a crossover) — keep the session on the moved point.
  const now = gtracks.nudgeTargets()
  if (now !== null) nudgeSession.anchorKey = `${now.anchor.voiceId}:${now.anchor.pointIndex}`
}
/** Ctrl released (or the window lost focus): the held-Ctrl nudge is ONE journal step. */
function settleNudge(aEvent?: KeyboardEvent): void {
  if (aEvent !== undefined && aEvent.key !== 'Control' && aEvent.key !== 'Meta') return
  nudgeSession = null
  if (gtracks.liveEditKey() === 'nudge') gtracks.settleLiveEdit()
}

function setAllRowsFolded(aFolded: boolean): void {
  gtracks.setAllLanesFolded(aFolded)
  for (const graph of OVERALL_GRAPHS) {
    if (overallGraphAvailable.value.get(graph.id) === true) overallGraphs.setFolded(graph.id, aFolded) // PCV3.2: an absent graph has no state to write
  }
}

// AH1.3 (audacity-hotkeys, AH-D7): the editor's hotkeys as a TABLE instead of a chain of ifs. Order
// is priority order; the first command whose guard survives the focus target, whose keys match and
// whose `when` holds, runs. Matching, guards and layout-independence live in editor-hotkeys.ts —
// including UG2.2b's rule (with the russian layout the Z key yields event.key='я', so letters are
// matched by PHYSICAL code as well). The Ctrl+/ help panel (AH-D12) will read this same table.
// TE4.6 (TE-D13): the commands THIS panel owns — they must not fire from inside the per-track editor,
// which has its own undo/redo/Escape. A guard cannot express that ('always' short-circuits before the
// target is examined), so they declare their surface instead.
const MAIN_SURFACE = ['main'] as const

const TRACKS_HOTKEYS: readonly HotkeyCommand<null>[] = [
  // new-project NP6.2 (NP-D14 дословно: «Escape выключает — запись ставится ПЕРВОЙ в Escape-цепочке
  // под `when: freeHand`»). Первенство здесь — не вкус: Free Hand меняет смысл клика по всему
  // редактору, и выход из него — то, чего Escape ждут в первую очередь. Порядок ОСТАЛЬНЫХ четырёх
  // записей не тронут — каждая из них оплачена своим шагом (см. комментарий у closeScheduleProps).
  //
  // guard 'always' — как у трёх соседей ниже: без него запись была бы «первой» лишь на словах,
  // потому что в поле ввода она бы вовсе не сработала, а закрытие панели ('always') сработало бы.
  // Undocumented (без titleKey/group) по тому же правилу AH7.1, по какому не документированы
  // соседние Escape: строка про выход из режима стоит в описании самого режима, у клавиши `A`.
  {
    id: 'exitFreeHand',
    keys: [namedKey('Escape')],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    when: () => freeHand.value,
    run: () => setFreeHand(false),
  },
  // GT3.9 / GT9.2 / GT3.16: Escape closes the overlays, voice panel first, then problems, then the
  // point inspector. Distinct commands so the priority stays visible.
  {
    id: 'closeTracksListPanel',
    keys: [namedKey('Escape')],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    // AH7.1: of the Escape commands only THIS one is documented — several identical "Escape" rows
    // would be noise, and one description covers all three overlays. NP6.2 put exitFreeHand above it
    // in the table (NP-D14) without documenting it, so this stays the only Escape row in the help.
    titleKey: 'audio.hotkey_closePanel',
    group: 'panels',
    when: () => tracksListPanel.open,
    run: () => { tracksListPanel.open = false },
  },
  {
    id: 'closeDiagnostics',
    keys: [namedKey('Escape')],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    when: () => lintProblemsPanel.open,
    run: () => { lintProblemsPanel.open = false },
  },
  {
    id: 'closeInspector',
    keys: [namedKey('Escape')],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    when: () => inspectorMode.value !== 'none',
    run: () => closeInspector(),
  },
  // SPC2.3 (owner 2026-08-20: «Диалог свойств расписания должен закрываться по Esc»): the same
  // chain as the three surfaces above, and LAST in it — their priorities are paid for by their own
  // steps and this feature does not move them.
  //
  // guard 'panel' rather than 'always' (TE4.8-fix): Escape must close the panel from its own FIELDS
  // — the owner types the schedule's name and presses Esc — yet stay dead under a q-menu/q-dialog
  // opened on top of it, which 'always' cannot express. Unfinished typing is not lost: unmounting
  // the dialog commits it (SPC-D3).
  {
    id: 'closeScheduleProps',
    keys: [namedKey('Escape')],
    guard: 'panel',
    surfaces: MAIN_SURFACE,
    when: () => schedulePropsPanel.open,
    run: () => { schedulePropsPanel.open = false },
  },
  // JF1.3 (JF-D3): the manual Save is gone, but the Ctrl+S BINDING stays — matched keys are
  // preventDefault'ed, which is what keeps the browser's own Save-page dialog suppressed. The run
  // is now a silent flush of the write-through debounce tail: harmless for the muscle memory, no
  // button, no toasts.
  {
    id: 'saveEdits',
    keys: [letterKey('s', { ctrl: true })],
    guard: 'always',
    titleKey: 'audio.hotkey_saveEdits',
    group: 'edit',
    run: () => { void gtracks.saveEdits().catch(() => undefined) },
  },
  // GT3.2/GT10.24 (owner req. 73): undo/redo the gtrack edits. 'always' so Ctrl+Z undoes a
  // just-added node even when focus landed on a button (a lane gear, the eye) or an inspector field.
  // Model undo is the editor's primary undo (field edits autosave into the same history).
  {
    id: 'undo',
    keys: [letterKey('z', { ctrl: true })],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    titleKey: 'audio.hotkey_undo',
    group: 'edit',
    run: () => { undoWithFocus() },
  },
  {
    id: 'redo',
    keys: [letterKey('z', { ctrl: true, shift: true }), letterKey('y', { ctrl: true })],
    guard: 'always',
    surfaces: MAIN_SURFACE,
    titleKey: 'audio.hotkey_redo',
    group: 'edit',
    run: () => { redoWithFocus() },
  },
  // new-project NP6.2 (NP-D14: «хоткей `A` (свободная буква; guard `editor`, surface `main`)»).
  //
  // `A` СВОБОДНА: голыми буквами в этой таблице заняты j k x p b (и Space/Escape/Delete/стрелки/
  // Home/End) — ни одна из них не `A`, а модификаторные сочетания голой букве не мешают: модификаторы
  // сверяются ТОЧНО (matchHotkey), так что Shift+A и Ctrl+A сюда не попадут.
  //
  // guard 'editor' — это УМОЛЧАНИЕ диспетчера (`command.guard ?? 'editor'` в findHotkeyCommand),
  // поэтому его не пишет ни одна команда таблицы, и писать здесь значило бы завести второе
  // начертание одного и того же. Нужное свойство — «мертва в поле ввода, жива на сфокусированной
  // кнопке» — именно оно и есть, и без него `A` печаталась бы в имя проекта как команда.
  //
  // Клавишу у нас не отбирает и сама тоггл-кнопка: QBtn глотает только коды 13 и 32 (Enter/Space,
  // QBtn.js:191) — ради Space и заведён отдельный перехват в фазе захвата, а букве он не нужен.
  {
    id: 'freeHand',
    keys: [letterKey('a')],
    surfaces: MAIN_SURFACE,
    titleKey: 'audio.hotkey_freeHand',
    group: 'edit',
    // Режим осмыслен только там, где есть кривые: у wav/flac расписания нет вовсе, и кнопки тулбара
    // там тоже нет (`v-if` по displayMode) — иначе `A` включала бы невидимый режим.
    when: () => panelMode.value === 'gnaural',
    run: () => setFreeHand(!freeHand.value),
  },
  // GT10.22: Alt+Arrow big-step lives in PointInspectorView (its own window listener) so it works in
  // the detached child too (PI3.2); the host does not handle inspector-field steps.

  // GT3.6/GT3.16 (review #3): Delete removes the multi-selection when the table is active, otherwise
  // the single selected vertex (the min-2-points guard lives in the model). With neither, `when`
  // fails and the key falls through — same as the old chain, which did not return in that case.
  {
    id: 'removePoints',
    keys: [namedKey('Delete'), namedKey('Backspace')],
    // TE4.6: the GRAPH's selection. Pressed inside the per-track editor it used to delete a vertex the
    // user was not looking at, so it stays on this surface.
    surfaces: MAIN_SURFACE,
    titleKey: 'audio.hotkey_removePoints',
    group: 'edit',
    when: () => inspectorMode.value === 'table' || gtracks.selection.value !== null,
    run: () => {
      if (inspectorMode.value === 'table') gtracks.removeMultiSelection()
      else gtracks.removeSelectedPoint()
    },
  },
  // AH3.1 (AH-D10/AH-D11): zoom. Ctrl+1/2/3, Ctrl+E and Ctrl+F are Audacity's own bindings, but
  // Chrome/Edge eat Ctrl+1..3 (tab switching) and Ctrl+E (omnibox) BEFORE the page sees them —
  // preventDefault cannot take them back. In AppCore's WebView2 there are no tabs and no omnibox, so
  // there they work; the Alt duplicates exist so the same commands are reachable in a dev browser.
  {
    id: 'zoomIn',
    keys: [codeKey('Digit1', { ctrl: true }), codeKey('Equal', { alt: true })],
    titleKey: 'audio.hotkey_zoomIn',
    group: 'view',
    when: () => spectrogramHasView.value,
    run: () => spectrogramZoomIn(),
  },
  {
    id: 'zoomNormal',
    keys: [codeKey('Digit2', { ctrl: true }), codeKey('Digit0', { alt: true })],
    titleKey: 'audio.hotkey_zoomNormal',
    group: 'view',
    when: () => spectrogramHasView.value,
    run: () => spectrogramZoomNormal(),
  },
  {
    id: 'zoomOut',
    keys: [codeKey('Digit3', { ctrl: true }), codeKey('Minus', { alt: true })],
    titleKey: 'audio.hotkey_zoomOut',
    group: 'view',
    when: () => spectrogramHasView.value,
    run: () => spectrogramZoomOut(),
  },
  {
    id: 'zoomToSelection',
    keys: [letterKey('e', { ctrl: true }), letterKey('e', { alt: true, shift: true })],
    titleKey: 'audio.hotkey_zoomToSelection',
    group: 'view',
    when: () => spectrogramHasView.value && spectrogramShared.selection.value !== null,
    run: () => spectrogramZoomToSelection(),
  },
  {
    id: 'zoomToggle',
    keys: [letterKey('z', { shift: true })],
    titleKey: 'audio.hotkey_zoomToggle',
    group: 'view',
    when: () => spectrogramHasView.value,
    run: () => spectrogramZoomToggle(),
  },
  {
    id: 'fitToWidth',
    keys: [letterKey('f', { ctrl: true })],
    titleKey: 'audio.hotkey_fitToWidth',
    group: 'view',
    when: () => spectrogramHasView.value,
    run: () => spectrogramFit(),
  },
  {
    id: 'fitToHeight',
    keys: [letterKey('f', { ctrl: true, shift: true })],
    titleKey: 'audio.hotkey_fitToHeight',
    group: 'view',
    run: () => fitGraphsToHeight(),
  },
  // AH3.3 (AH-D10): collapse / expand EVERY row. Since AH-D14 made the overall wave and spectrum
  // rows of the same stack, "all tracks" folds them too — folding only the gtrack lanes would leave
  // the stack half-collapsed and read as a bug.
  //
  // The Alt duplicates are AH-D11 again, and measured rather than guessed: a keydown diagnostic on
  // the owner's machine (2026-07-29) printed ControlLeft + KeyC for Ctrl+Shift+C but ONLY ShiftLeft
  // for Ctrl+Shift+X — the KeyX keydown never reaches the page at all, so something outside the app
  // swallows it. Ctrl+Shift+C has the same exposure in a dev browser, where it is DevTools'
  // inspect-element. Audacity's bindings stay canonical; the duplicates make the commands reachable
  // when a layer above the page has taken them.
  {
    id: 'collapseAllTracks',
    keys: [letterKey('c', { ctrl: true, shift: true }), letterKey('c', { alt: true })],
    titleKey: 'audio.hotkey_collapseAllTracks',
    group: 'view',
    run: () => setAllRowsFolded(true),
  },
  {
    id: 'expandAllTracks',
    keys: [letterKey('x', { ctrl: true, shift: true }), letterKey('x', { alt: true })],
    titleKey: 'audio.hotkey_expandAllTracks',
    group: 'view',
    run: () => setAllRowsFolded(false),
  },
  // AH2.2 (AH-D3): lane focus — Up/Down step one lane (no wrap), Ctrl+Home/Ctrl+End jump to the
  // ends. Gated on there BEING lanes so Up/Down keep their native page-scroll behaviour on a plain
  // wav/flac, where the stack has no tracks to address.
  // AH6 (AH-D4/AH-D14): commands on the FOCUSED row. Mute, solo and delete need a real track, so
  // they stay inert while the focus sits on an overall graph — where there is nothing to mute or
  // delete (owner 2026-07-29). Shift+M is the exception: every row has settings behind its gear.
  {
    id: 'toggleTrackMute',
    keys: [letterKey('u', { shift: true })],
    titleKey: 'audio.hotkey_toggleTrackMute',
    group: 'tracks',
    when: () => gtracks.focusedLane.value !== null,
    run: () => { onToggleLaneMuted(gtracks.focusedLane.value!) },
  },
  {
    id: 'toggleTrackSolo',
    keys: [letterKey('s', { shift: true })],
    titleKey: 'audio.hotkey_toggleTrackSolo',
    group: 'tracks',
    when: () => gtracks.focusedLane.value !== null,
    run: () => { toggleFocusedLaneSolo() },
  },
  {
    id: 'openTrackMenu',
    keys: [letterKey('m', { shift: true })],
    titleKey: 'audio.hotkey_openTrackMenu',
    group: 'tracks',
    when: () => focusedStop.value !== null,
    run: () => openFocusedRowSettings(),
  },
  // owner 2026-07-29: Shift+C HIDES the focused lane rather than deleting it, so it lands in the
  // «скрытые дорожки» list and comes back from there — exactly what the eye in the lane header does.
  // Audacity's own Shift+C deletes, but a reversible hide is what the owner wants here, and it needs
  // no undo affordance of its own.
  {
    id: 'hideTrack',
    keys: [letterKey('c', { shift: true })],
    titleKey: 'audio.hotkey_hideTrack',
    group: 'tracks',
    when: () => gtracks.focusedLane.value !== null,
    run: () => gtracks.setLaneHidden(gtracks.focusedLane.value!.id, true),
  },
  {
    id: 'focusPrevTrack',
    keys: [namedKey('ArrowUp')],
    titleKey: 'audio.hotkey_focusPrevTrack',
    group: 'tracks',
    when: hasFocusableLanes,
    run: () => moveLaneFocus(-1),
  },
  {
    id: 'focusNextTrack',
    keys: [namedKey('ArrowDown')],
    titleKey: 'audio.hotkey_focusNextTrack',
    group: 'tracks',
    when: hasFocusableLanes,
    run: () => moveLaneFocus(1),
  },
  {
    id: 'focusFirstTrack',
    keys: [namedKey('Home', { ctrl: true })],
    titleKey: 'audio.hotkey_focusFirstTrack',
    group: 'tracks',
    when: hasFocusableLanes,
    run: () => focusLaneEdge('first'),
  },
  {
    id: 'focusLastTrack',
    keys: [namedKey('End', { ctrl: true })],
    titleKey: 'audio.hotkey_focusLastTrack',
    group: 'tracks',
    when: hasFocusableLanes,
    run: () => focusLaneEdge('last'),
  },
  // SF21: route navigation keys to the primary track editor even if the canvas isn't focused.
  // SF23.1: preventDefault runs FIRST (see the caller) so Alt+Left/Right don't trigger the browser's
  // history back/forward (hash router) before the pan runs.
  // AH7.1: one command per BEHAVIOUR rather than one catch-all nav command — handleNavKey reads the
  // modifiers off the event anyway, and the help panel needs a description per behaviour, not one
  // row listing eight combinations. Phase 4 re-cuts these keys anyway (AH-D2/AH-D13).
  {
    id: 'seekStep',
    keys: [namedKey('ArrowLeft'), namedKey('ArrowRight')],
    titleKey: 'audio.hotkey_seekStep',
    group: 'navigation',
    when: () => trackEditorNav.value !== null,
    run: (_ctx, event) => trackEditorNav.value?.handleNavKey(event),
  },
  {
    id: 'panView',
    keys: [namedKey('ArrowLeft', { alt: true }), namedKey('ArrowRight', { alt: true })],
    titleKey: 'audio.hotkey_panView',
    group: 'navigation',
    when: () => trackEditorNav.value !== null,
    run: (_ctx, event) => trackEditorNav.value?.handleNavKey(event),
  },
  // AH4.1 (AH-D2): Home/End now move the POSITION, as ordered. The view panning they used to do
  // moves to Alt+Home / Alt+End, symmetrical with the Alt+←/Alt+→ pan — handleNavKey ignores Alt for
  // Home/End, so the same call still pans.
  {
    id: 'viewToEdge',
    keys: [namedKey('Home', { alt: true }), namedKey('End', { alt: true })],
    titleKey: 'audio.hotkey_viewToEdge',
    group: 'navigation',
    when: () => trackEditorNav.value !== null,
    run: (_ctx, event) => trackEditorNav.value?.handleNavKey(event),
  },
  {
    id: 'cursorProjectStart',
    keys: [namedKey('Home')],
    titleKey: 'audio.hotkey_cursorProjectStart',
    group: 'navigation',
    run: () => handleSeek(0),
  },
  {
    id: 'cursorProjectEnd',
    keys: [namedKey('End')],
    titleKey: 'audio.hotkey_cursorProjectEnd',
    group: 'navigation',
    run: () => handleSeek(spectrogramDuration.value),
  },
  // AH4.1 (AH-D13): the long jump takes over from the old Shift+←/→ seek, whose keys now extend the
  // selection. Punctuation is matched physically — event.key under Shift is '<' / '>' (AH-D8).
  {
    id: 'cursorLongJumpLeft',
    keys: [codeKey('Comma', { shift: true })],
    titleKey: 'audio.hotkey_cursorLongJumpLeft',
    group: 'navigation',
    run: () => seekBySec(-LONG_JUMP_SEC),
  },
  {
    id: 'cursorLongJumpRight',
    keys: [codeKey('Period', { shift: true })],
    titleKey: 'audio.hotkey_cursorLongJumpRight',
    group: 'navigation',
    run: () => seekBySec(LONG_JUMP_SEC),
  },
  // AH4.1 (AH-D6): J/K walk the focused lane's points. Gated on the lane HAVING points, so on a
  // plain wav (no lanes) the keys stay free.
  {
    id: 'cursorPrevPoint',
    keys: [letterKey('j')],
    titleKey: 'audio.hotkey_cursorPrevPoint',
    group: 'navigation',
    when: () => gtracks.focusedLane.value !== null,
    run: () => seekToPoint('prev'),
  },
  {
    id: 'cursorNextPoint',
    keys: [letterKey('k')],
    titleKey: 'audio.hotkey_cursorNextPoint',
    group: 'navigation',
    when: () => gtracks.focusedLane.value !== null,
    run: () => seekToPoint('next'),
  },
  // pcm-viz PCV-D22 (владелец пп. 19–20): Ctrl+стрелки двигают выделенные точки на пиксель экрана, Ctrl+Alt — на
  // десять; одна правка журнала на удержание Ctrl (nudgeByKey). Не в поле ввода ('editor'): там Ctrl+стрелки —
  // переход по словам. Ctrl+Shift+стрелки — выделение области (ниже), они не задеты: модификаторы сверяются точно.
  {
    id: 'nudgeSelection',
    keys: [
      namedKey('ArrowLeft', { ctrl: true }), namedKey('ArrowRight', { ctrl: true }),
      namedKey('ArrowUp', { ctrl: true }), namedKey('ArrowDown', { ctrl: true }),
      namedKey('ArrowLeft', { ctrl: true, alt: true }), namedKey('ArrowRight', { ctrl: true, alt: true }),
      namedKey('ArrowUp', { ctrl: true, alt: true }), namedKey('ArrowDown', { ctrl: true, alt: true }),
    ],
    titleKey: 'audio.hotkey_nudgeSelection',
    group: 'tracks',
    when: () => gtracks.nudgeTargets() !== null,
    run: (_ctx, event) => nudgeByKey(event),
  },
  // AH4.2 (AH-D13): selection. Shift+←/→ grow it, Ctrl+Shift+←/→ shrink it — note the crossed
  // pairing, which is Audacity's: contracting from the LEFT moves the left edge RIGHT.
  {
    id: 'selectionExtendLeft',
    keys: [namedKey('ArrowLeft', { shift: true })],
    titleKey: 'audio.hotkey_selectionExtendLeft',
    group: 'selection',
    run: () => extendSelection('left'),
  },
  {
    id: 'selectionExtendRight',
    keys: [namedKey('ArrowRight', { shift: true })],
    titleKey: 'audio.hotkey_selectionExtendRight',
    group: 'selection',
    run: () => extendSelection('right'),
  },
  {
    id: 'selectionContractLeft',
    keys: [namedKey('ArrowRight', { ctrl: true, shift: true })],
    titleKey: 'audio.hotkey_selectionContractLeft',
    group: 'selection',
    run: () => contractSelection('left'),
  },
  {
    id: 'selectionContractRight',
    keys: [namedKey('ArrowLeft', { ctrl: true, shift: true })],
    titleKey: 'audio.hotkey_selectionContractRight',
    group: 'selection',
    run: () => contractSelection('right'),
  },
  {
    id: 'selectToProjectStart',
    keys: [namedKey('Home', { shift: true })],
    titleKey: 'audio.hotkey_selectToProjectStart',
    group: 'selection',
    run: () => selectToTime(0),
  },
  {
    id: 'selectToProjectEnd',
    keys: [namedKey('End', { shift: true })],
    titleKey: 'audio.hotkey_selectToProjectEnd',
    group: 'selection',
    run: () => selectToTime(spectrogramDuration.value),
  },
  // owner 2026-07-29: by-point selection. Shift+J/K grow it outward, Ctrl+Shift+J/K shrink it, and
  // both keep walking on repeated presses.
  //
  // The contract side is MIRRORED, not crossed (owner 2026-07-29, second pass): Ctrl+Shift+J undoes
  // what Shift+J did — same letter, same edge, opposite direction. This deliberately differs from
  // the arrow pair, where Ctrl+Shift+→ contracts from the LEFT because Audacity's arrows name the
  // direction the boundary travels. The letters name the edge instead, which is the reading that
  // survives "I overshot, let me take one back".
  //
  // Alt+J / Alt+K are AH-D11 duplicates, added pre-emptively: Ctrl+Shift+J is Chromium's DevTools
  // console, so in a dev browser (and in any WebView2 with DevTools enabled) the canonical binding
  // may never reach the page — exactly what measurement showed for Ctrl+Shift+X.
  {
    id: 'selectionExtendLeftByPoint',
    keys: [letterKey('j', { shift: true })],
    titleKey: 'audio.hotkey_selectionExtendLeftByPoint',
    group: 'selection',
    when: () => gtracks.focusedLane.value !== null,
    run: () => extendSelectionToPoint('left'),
  },
  {
    id: 'selectionExtendRightByPoint',
    keys: [letterKey('k', { shift: true })],
    titleKey: 'audio.hotkey_selectionExtendRightByPoint',
    group: 'selection',
    when: () => gtracks.focusedLane.value !== null,
    run: () => extendSelectionToPoint('right'),
  },
  {
    id: 'selectionContractLeftByPoint',
    keys: [letterKey('j', { ctrl: true, shift: true }), letterKey('j', { alt: true })],
    titleKey: 'audio.hotkey_selectionContractLeftByPoint',
    group: 'selection',
    when: () => gtracks.focusedLane.value !== null,
    run: () => contractSelectionToPoint('left'),
  },
  {
    id: 'selectionContractRightByPoint',
    keys: [letterKey('k', { ctrl: true, shift: true }), letterKey('k', { alt: true })],
    titleKey: 'audio.hotkey_selectionContractRightByPoint',
    group: 'selection',
    when: () => gtracks.focusedLane.value !== null,
    run: () => contractSelectionToPoint('right'),
  },
  // Space toggles playback via the parent (transport lives there). AH1.5 (owner 2026-07-29): Space
  // belongs to the transport unconditionally outside text fields. It used to yield to a focused
  // button (the browser presses buttons with Space), which in a mouse-driven editor read as a bug —
  // click Mute, press Space to resume, and Mute fired again instead of the player. preventDefault on
  // keydown is what stops the button from being pressed.
  {
    id: 'togglePlay',
    keys: [{ code: 'Space', key: ' ' }],
    titleKey: 'audio.hotkey_togglePlay',
    group: 'transport',
    run: () => emit('toggle-play'),
  },
  // AH5.2: X stops outright where Space only pauses (AH-D1 collapsed Audacity's "and set cursor"
  // into a plain stop — our playhead already stays where playback ended). P is pause/resume only.
  {
    id: 'transportStop',
    keys: [letterKey('x')],
    titleKey: 'audio.hotkey_transportStop',
    group: 'transport',
    run: () => emit('transport-stop'),
  },
  {
    id: 'transportPause',
    keys: [letterKey('p')],
    titleKey: 'audio.hotkey_transportPause',
    group: 'transport',
    run: () => emit('transport-pause'),
  },
  // AH5.2 (AH-D5): Shift+Space loops, B plays once. Both need the LOCAL player — the gnaural cli's
  // protocol has neither message — so they are gated on a wav/flac being what plays. Without a
  // selection Shift+Space loops the whole file, while B has no region to play and stays silent.
  {
    id: 'loopPlay',
    keys: [{ code: 'Space', key: ' ', shift: true }],
    titleKey: 'audio.hotkey_loopPlay',
    group: 'transport',
    when: () => localPlaybackAvailable(),
    run: () => playRegionFromSelection(true),
  },
  {
    id: 'playRegion',
    keys: [letterKey('b')],
    titleKey: 'audio.hotkey_playRegion',
    group: 'transport',
    when: () => localPlaybackAvailable() && spectrogramShared.selection.value !== null,
    run: () => playRegionFromSelection(false),
  },
  // AH7.1 (AH-D12): the help itself, on Audacity's own key for it (ExtraMenus.cpp:57). 'always' so
  // it answers from anywhere, including a focused inspector field.
  {
    id: 'showHotkeyHelp',
    keys: [codeKey('Slash', { ctrl: true })],
    guard: 'always',
    titleKey: 'audio.hotkey_showHelp',
    group: 'panels',
    run: () => { hotkeyHelpOpen.value = !hotkeyHelpOpen.value },
  },
]

// AH7.1 (AH-D12): the help panel's contents come from the table above, so a binding can never be in
// the editor but missing from the list. Re-evaluates on a locale switch (t is reactive).
const hotkeyHelpOpen = ref(false)
const hotkeyHelp = computed(() => buildHotkeyHelp(TRACKS_HOTKEYS, t))

// AH7.1 follow-up (owner 2026-07-29): a toolbar button's tooltip names the key that does the same
// thing. Read from the command table, so rebinding a command relabels its button too.
//
// Only the FIRST combination is shown: several commands carry an Alt duplicate that exists purely
// because a dev browser eats the Audacity binding (AH-D11), and naming it on a button the owner uses
// in AppCore would be noise. The help panel still lists every combination.
function hotkeyComboFor(aCommandId: string): string {
  const spec = TRACKS_HOTKEYS.find((command) => command.id === aCommandId)?.keys[0]
  return spec === undefined ? '' : formatHotkey(spec)
}
function withHotkey(aLabel: string, aCommandId: string): string {
  const combo = hotkeyComboFor(aCommandId)
  return combo === '' ? aLabel : `${aLabel} (${combo})`
}
/** Passed down to the transport controls, which live in AudioPage's #toolbar slot. */
const toolbarHotkeys = computed(() => ({ togglePlay: hotkeyComboFor('togglePlay') }))

// One dispatch, reachable from either listening phase. The WeakSet keeps a key from running twice
// when an event survives capture AND bubble (nothing focused swallows it).
const handledHotkeyEvents = new WeakSet<KeyboardEvent>()
function dispatchTracksHotkey(event: KeyboardEvent): void {
  if (handledHotkeyEvents.has(event)) return
  // TE4.6: classifyHotkeyFocus adds WHICH SURFACE the key came from, so the commands this panel owns
  // (undo/redo and the overlay Escapes) stay out of the per-track editor — 'always' alone could not.
  const command = findHotkeyCommand(event, classifyHotkeyFocus(event.target), TRACKS_HOTKEYS, null)
  if (command === null) return
  handledHotkeyEvents.add(event)
  event.preventDefault()
  command.run(null, event)
}

function handleTracksKeyDown(event: KeyboardEvent): void {
  dispatchTracksHotkey(event)
}

// AH1.5/AH1.6 (owner 2026-07-29): claim Space for the transport BEFORE any widget can consume it.
//
// The main dispatcher listens on `window` in the BUBBLE phase, so a focused control sees the keydown
// first — and QBtn.onKeydown does two things with Space/Enter. It arms itself and fires the click on
// keyup, but only `if (e.defaultPrevented !== true)`; and then, OUTSIDE that check, it calls
// stopAndPrevent(e) unconditionally (quasar/src/components/btn/QBtn.js:196).
//
// AH1.5 only pre-empted the first half here, which is why the owner then saw the other half: after
// clicking Mute, Space no longer re-fired Mute, but stopPropagation kept the event from ever
// reaching the bubble dispatcher, so playback did not pause either — and clicking anywhere in the
// track "fixed" it merely by moving focus off the button. So this listener must RUN the command,
// not just suppress the default.
//
// Scoped to Space alone: it is the one key a focused control in this editor swallows (QBtn, and the
// checkbox-like widgets that behave the same). Dispatching everything from capture would also let
// our Escape commands beat an open q-menu's own Escape handler — a regression for one bug's sake.
function handleTracksKeyDownCapture(event: KeyboardEvent): void {
  if (event.code !== 'Space' && event.key !== ' ') return
  if (holdsModifier(event) || event.shiftKey || event.altKey) return
  dispatchTracksHotkey(event)
}

// GT7.2: keep the backend metadata analysis open for the current display file. channelCount +
// durationSec don't depend on the FFT params, so it's opened once per file (no reconfigure needed).
watch(() => panelFilePath.value, (path) => { void openMetaAnalysis(path) })

// LP1.2 (LP-D6): здесь жила привязка выплывающих панелей к рамке редактора (GT10.27,
// --tp-top/left/right/bottom + слушатели resize/scroll): фиксированные флайауты уезжали со
// скроллом и открывались за экраном. Последний такой флайаут — список проблем — стал
// PanelWindow, который позиционирует себя сам, поэтому переменные больше некому читать
// (сверено grep-ом по --tp-/overlayFrame: потребителей не осталось). rootEl остаётся —
// по нему ищут скроллер и фокус-стопы.
const rootEl = ref<HTMLElement | null>(null)

// editor-tabs ET2.5 (ET-D9): хоткеи окна — только у панели активной вкладки.
let windowHotkeysOn = false
let panelMounted = false
function onWindowBlurSettleNudge(): void {
  settleNudge()
}
function setWindowHotkeys(aOn: boolean): void {
  if (aOn === windowHotkeysOn) return
  windowHotkeysOn = aOn
  if (aOn) {
    window.addEventListener('keydown', handleTracksKeyDownCapture, true) // AH1.5: must beat QBtn
    window.addEventListener('keydown', handleTracksKeyDown)
    window.addEventListener('keyup', settleNudge, true) // PCV-D22: Ctrl released — the nudge is one step
    window.addEventListener('blur', onWindowBlurSettleNudge)
  } else {
    window.removeEventListener('keydown', handleTracksKeyDownCapture, true)
    window.removeEventListener('keydown', handleTracksKeyDown)
    window.removeEventListener('keyup', settleNudge, true)
    window.removeEventListener('blur', onWindowBlurSettleNudge)
    settleNudge()
  }
}
// ET4.1: хоткеи окна — только у АКТИВНОЙ панели (фоновая в KeepAlive снимает их, иначе Пробел ушёл бы
// дважды).
watch(panelActive, (aActive) => {
  if (panelMounted) setWindowHotkeys(aActive)
})

onMounted(() => {
  panelMounted = true
  setWindowHotkeys(panelActive.value)
  void openMetaAnalysis(panelFilePath.value)
})

onBeforeUnmount(() => {
  // ET4.3 (ET-D8, SWR-D4): вкладку ЗАКРЫЛИ — её рендер на сервере брошен. Панель, снятая при ещё открытой
  // вкладке (режим «Выгружать», переход со страницы), ничего нового не шлёт: спрос вкладки жив, а файл
  // освобождён при уходе в фон, если он был.
  const ownPath = gtracks.filePath.value
  if (ownPath !== null && ownPath !== '' && !audio.editorTabs.some((aTab) => isSameProjectPath(aTab.path, ownPath))) {
    releaseSeq += 1
    resynthDiag('panel', 'tab closed: release-file', { file: ownPath.split(/[\\/]/).pop() ?? ownPath })
    ws.sendSpectrogram({ type: 'spectrogram:release-file', requestId: `tab-close-${releaseSeq}-${Date.now()}`, filePath: ownPath, reason: 'closed' })
  }
  panelMounted = false
  setWindowHotkeys(false)
  if (newLaneTimer !== null) clearTimeout(newLaneTimer)
  if (freeHandNoticeTimer !== null) clearTimeout(freeHandNoticeTimer) // NP6.2: срок отказа режима
  metaSpec.dispose()
})
</script>

<style scoped>
.audio-page__output-section {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 16px;
}

/* SB2.1 (req 1): the root no longer scrolls — the inner .tracks-panel__scroll does, so the status
   bar below it can stay pinned. flex/min-height let the root fill the tab panel and bound the scroller.
   SB2.3 (owner req. 4, SB-D7): left/right gap to the editor border trimmed to 2px.
   PL7.2 (owner 2026-08-14): the top gap is gone too — the tracks area now carries its own
   PanelWindow titlebar (PL-D10), and the 16px inset read as an empty band between that titlebar
   and the graphs toolbar. (The old sticky-header offset reason died with SB2.6: the header is a
   plain flex row above the scroller, not sticky.) Bottom stays 16px. */
.audio-page__output-section--spectrogram {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  padding-left: 2px;
  padding-right: 2px;
  padding-top: 0;
  position: relative;
}

/* SB2.1: the scrolling tracks region (everything above the status bar). position:relative so the
   lane stack's absolutely-positioned descendants anchor here and scroll with the content as before. */
.tracks-panel__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  position: relative;
}

/* SB2.1 (req 1): the status bar (TrackStatusBar.vue) is pinned at the bottom, outside the scroll
   flow — see the component's own .track-status-bar rule for flex:0 0 auto. */

/* SB-D2 (req 3): the minimap starts at the graphs' vertical axis — inset by the same AXIS_MARGIN
   (left 46 / right 8) the views use — so its t=0 lines up with the plot area and free space remains
   on the right (where the mode gear sits). */
.tracks-panel__statusbar-minimap {
  padding-left: 46px;
  padding-right: 8px;
}


/* GT10.16: staged open-progress list. */
.tracks-panel__stages {
  align-items: flex-start;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tracks-panel__stage {
  align-items: center;
  display: flex;
}

/* Render-loading placeholder track: styled like a spectrogram track (dark plot bg) with a centred
   hourglass + message, shown while the backend render/analysis is in flight (see the template). */
.tracks-panel__graphs-loading {
  align-items: center;
  background: #0f172a;
  color: #e2e8f0;
  display: flex;
  gap: 12px;
  justify-content: center;
  width: 100%;
}

.tracks-panel__graphs-loading-label {
  font-size: 13px;
}

.tracks-panel__graphs-loading--stopped {
  color: #fca5a5;
  cursor: pointer;
}

/* F-0169: текст движка бывает длинным (вывод отказавшего рендера) — переносится и прокручивается в своей рамке. */
.tracks-panel__graphs-loading--refused {
  color: #fca5a5;
  overflow: auto;
  padding: 8px 12px;
}

.tracks-panel__graphs-loading--refused .tracks-panel__graphs-loading-label,
.tracks-panel__refusal {
  max-width: 100%;
  overflow-wrap: anywhere;
  user-select: text;
  white-space: pre-line;
}

.tracks-panel__graphs-loading--refused .tracks-panel__graphs-loading-label {
  margin: auto;
}

.audio-page__empty {
  align-items: center;
  display: flex;
  height: 100%;
  justify-content: center;
  min-height: 120px;
  text-align: center;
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

/* WS1.1 (WS-D2): the two-pane waveform settings dialog — same shape as the GT10.29 settings dialog
   (AudioPage.vue:1948-1975), sized for its three short scope items: body scrolls, header (X) and
   footer (Close) stay put. */
.tracks-panel__wf-settings {
  display: flex;
  flex-direction: column;
  max-height: 85vh;
  max-width: 560px;
  width: 92vw;
}
/* VS4.2: one always-visible block per display mode in the track dialog's «График» section. */
.tracks-panel__mode-block {
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 4px;
  padding: 6px 10px;
}
.tracks-panel__mode-block-extra {
  margin-left: 24px;
}

/* SF22: waveform tracks above the spectrogram. */
.audio-page__waveform-stack {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-bottom: 2px;
}

/* GT2.2: gtrack editor lanes stack (above the waveform + spectrum). */
/* Owner 2026-08-14: «в заголовке трека список голосов полностью вытесняет иконки справа». The icons
   were never hidden — the whole stack was. This is a stretched item of the `.col.column` flex box,
   and a long lane label (many voices, `white-space: nowrap`) makes its max-content width the label's
   width: measured on the real app, one 758-character label blew the stack from 1494px to 4188px. The
   header rides along (`width: 100%`), so the gear kept sitting honestly at ITS right edge — 2694px
   past the right edge of `.tracks-panel__scroll`, reachable only by horizontal scrolling.
   `max-width: 100%` caps the stack at the column it lives in, which is what finally lets the title's
   own ellipsis do its job. Note it is NOT `min-width: 0`, the usual flex remedy: in a COLUMN flex
   container width is the cross axis, where `min-width: auto` is already 0 — measured, it changes
   nothing here. Nothing else wants the horizontal scroll: the graphs are viewport-width canvases and
   the scroller measures zero horizontal overflow both before and after. */
.audio-page__gtrack-stack {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-bottom: 2px;
  max-width: 100%;
}
/* graph-dragbars GD2.1: every lane now has its OWN .audio-page__gtrack-stack, because a lane and an
   overall stack can be interleaved and there is no single container left to hold "all the lanes".
   That changes exactly one distance: two adjacent lanes used to be separated by the shared stack's
   `gap` (1px) and are now separated by its `margin-bottom` (2px). -1px restores it, so the seams are
   what they were: 1px lane-to-lane, 2px from a lane to an overall stack. A `:has()` rule would read
   better but is younger than some of the WebView2 runtimes this ships to. */
.tracks-panel__lane-block + .tracks-panel__lane-block {
  margin-top: -1px;
}

/* GT4.2 (GT-D17): inline solo underlay — the solo wave/spectrum sits BEHIND the curve lane, which
   punches a transparent hole in its plot so the underlay shows through under the curves. */
/* GT11.5 (owner 2026-07-14): per-track header bar above each lane's graphs
   (track-colour stripe + Fold/Unfold + wave name). */
.tracks-panel__gtrack-header {
  align-items: center;
  background: rgba(148, 163, 184, 0.08);
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  display: flex;
  gap: 2px;
  height: 22px;
  overflow: hidden;
  position: relative;
  width: 100%;
}
/* AH7.1 (AH-D12): the keyboard-shortcut help. A two-column list — combination, then description —
   with the combos in a fixed-width column so the eye can scan them. Capped in height because the
   list keeps growing as the remaining phases land. */
/* The cap lives on the ROOT and the body does the scrolling, so the toolbar stays put once the list
   outgrows the panel (owner 2026-07-29). AH7.1 follow-up: 560px cut the list off by a single row —
   15 rows plus five section titles and the footnotes come to ~545px, so the old cap landed right on
   top of the content. The remaining phases will push the list past any cap and scroll for real, but
   a list that ALMOST fits must not. */
.tracks-panel__hotkey-help {
  display: flex;
  flex-direction: column;
  font-size: 12px;
  max-height: min(85vh, 760px);
  min-width: 340px;
}
.tracks-panel__hotkey-help-toolbar {
  border-bottom: 1px solid rgba(148, 163, 184, 0.2);
  flex: 0 0 auto;
  gap: 8px;
  padding: 4px 6px 4px 14px;
}
.tracks-panel__hotkey-help-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 10px 14px 12px;
}
.tracks-panel__hotkey-help-title {
  font-size: 13px;
  font-weight: 600;
}
.tracks-panel__hotkey-help-group + .tracks-panel__hotkey-help-group {
  margin-top: 10px;
}
.tracks-panel__hotkey-help-group-title {
  color: rgba(148, 163, 184, 0.95);
  font-size: 11px;
  letter-spacing: 0.04em;
  margin-bottom: 3px;
  text-transform: uppercase;
}
.tracks-panel__hotkey-help-row {
  align-items: baseline;
  display: flex;
  gap: 10px;
  padding: 2px 0;
}
.tracks-panel__hotkey-help-combo {
  background: rgba(148, 163, 184, 0.14);
  border-radius: 4px;
  flex: 0 0 auto;
  font-family: inherit;
  font-size: 11px;
  min-width: 132px;
  padding: 1px 6px;
  white-space: nowrap;
}
.tracks-panel__hotkey-help-text {
  flex: 1 1 auto;
}
.tracks-panel__hotkey-help-mark {
  color: rgba(56, 189, 248, 0.95);
  font-weight: 700;
  padding-left: 2px;
}
.tracks-panel__hotkey-help-note {
  border-top: 1px solid rgba(148, 163, 184, 0.2);
  color: rgba(148, 163, 184, 0.9);
  margin-top: 10px;
  padding-top: 8px;
}

/* AH2.1 (AH-D3): the keyboard-focused lane. The header is only 22px tall and already carries a
   colour stripe, so the marker is a brightened bar plus an inset accent line on the left — visible
   at a glance without competing with the per-track colour. */
.tracks-panel__gtrack-header--focused {
  background: rgba(56, 189, 248, 0.18);
  box-shadow: inset 2px 0 0 rgba(56, 189, 248, 0.9);
}
/* PCV3.5: the bar's inner parts below (stripe, grip, fold, action chips, title) are `:deep` — the overall graphs' bar is the
   OverallGraphHeader component, whose inner elements carry ITS scope id, not this one's; a plain scoped rule would style
   only its root. `[data-v-this] .x` has the specificity of `.x[data-v-this]`, so no cascade between these rules moved. */
:deep(.tracks-panel__gtrack-header-stripe) {
  align-self: stretch;
  flex: 0 0 4px;
  width: 4px;
}
/* SI1.1 (SI-D4, owner 2026-09-04): only a LANE's stripe is a grip. The two overall bars (wave,
   spectrum) share the base class and are not reorderable by this gesture — they keep the 4px strip.
   The geometry is derived from the bar, not tuned by eye: three dots of diameter d, each sitting in
   a tile of 2d (dot plus a gap of d), make a column of 6d, which must fit the bar's 22px — d = 3px
   gives 18px and leaves 2px of stripe above and below. The same d sets the width: the dot plus 3.5px
   of stripe either side reads as inset rather than as a stripe cut in half, hence 10px. */
:deep(.tracks-panel__gtrack-header-stripe--grip) {
  cursor: grab;
  flex-basis: 10px;
  position: relative;
  touch-action: none;
  width: 10px;
}
:deep(.tracks-panel__gtrack-header-stripe--grip:active) {
  cursor: grabbing;
}
/* The dots are a pseudo-element, not children: the stripe's colour arrives as an INLINE `background`
   (the track colour), which would win over any background-image declared here. One tile per dot,
   background-size = 2d, so the column is exactly three tiles tall and needs no per-dot markup.
   `filter: drop-shadow` follows the painted alpha — the gaps are transparent, so each dot gets its
   own shadow and reads as raised («выпуклые») over any track colour, light or dark. */
:deep(.tracks-panel__gtrack-header-stripe--grip)::after {
  background-image: radial-gradient(circle at 50% 50%, rgba(255, 255, 255, 0.95) 0 1.5px, transparent 1.5px);
  background-repeat: repeat-y;
  background-size: 3px 6px;
  content: '';
  filter: drop-shadow(0 1px 0.5px rgba(0, 0, 0, 0.6));
  height: 18px;
  left: 50%;
  pointer-events: none;
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 3px;
}
:deep(.tracks-panel__gtrack-fold),
:deep(.tracks-panel__gtrack-header-act),
:deep(.tracks-panel__gtrack-header-solo),
:deep(.tracks-panel__gtrack-header-gear) {
  flex: 0 0 auto;
}
/* LS4.3 (owner 2026-08-14, req 2: «стрелочка практически не видима, тоже самое относится к иконке
   редактора точек»). The bar's action icons inherited the panel's dimmed text colour on a 22px strip
   that is itself only a shade lighter than the background — flat glyphs with no edge. Every action
   on the right of a bar is now a bordered chip at full contrast (the same box as the eye+caret pair
   in LaneSoloDropdown), so the cluster reads as a toolbar. The ACTIVE state (a panel open for this
   lane) still wins via Quasar's `color`. The fold chevron on the LEFT stays plain — it is a
   disclosure triangle, not a button — but gets the same contrast. */
:deep(.tracks-panel__gtrack-header-gear),
:deep(.tracks-panel__gtrack-header-act),
:deep(.tracks-panel__gtrack-header-viewmode) {
  background: rgba(148, 163, 184, 0.16);
  border: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 4px;
  color: #e2e8f0;
  min-height: 0;
  padding: 0 3px;
}
:deep(.tracks-panel__gtrack-header-gear:hover),
:deep(.tracks-panel__gtrack-header-act:hover),
:deep(.tracks-panel__gtrack-header-viewmode:hover) {
  background: rgba(148, 163, 184, 0.3);
  border-color: rgba(203, 213, 225, 0.8);
}
:deep(.tracks-panel__gtrack-fold) {
  color: #e2e8f0;
}
/* The channel a title-bar eye belongs to (L/R), drawn as a small badge beside the glyph. */
.tracks-panel__gtrack-header-ch {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0;
  line-height: 1;
  padding-left: 1px;
}
/* WS1.4 (owner req 9): keep the gear the same distance from the right edge as it had on the graph,
   where .waveform-view__actions sat at right: 4px. The header has no padding, so the button would
   otherwise sit flush against the edge. Same element width, same 4px -> same gap. */
.tracks-panel__gtrack-header-gear {
  margin-right: 4px;
}
/* LS4.1/LS4.2 (req 1+4): the GT11.11 hidden-graphs eye (a yellow accent left of the title) is gone
   from all three bars — the lane's sub-graphs are restored from the «Отображать графики» checkbox,
   an overall channel from its own title-bar eye, which now shows crossed while hidden. */
/* The ellipsis here needs no `min-width: 0`: `overflow: hidden` already zeroes this flex item's
   automatic minimum size, so the title shrinks on its own. What used to defeat it was the STACK
   growing instead — see .audio-page__gtrack-stack above. */
/* SA3.1: тихий индикатор подготовки звука — рядом с заголовком, приглушённый, без анимаций краёв. */
.tracks-panel__sound-prep {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  font-size: 10px;
  color: #7dd3fc;
  white-space: nowrap;
  margin-right: 6px;
}

:deep(.tracks-panel__gtrack-header-title) {
  flex: 1 1 auto;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* lane-panel LNP3.1 (LNP-D7): имя дорожки — кнопка выбора в панели «Дорожки». */
.tracks-panel__gtrack-header-title--lane {
  cursor: pointer;
}
.tracks-panel__gtrack-header-title--lane:hover {
  text-decoration: underline;
}

.tracks-panel__gtrack-inline {
  position: relative;
  width: 100%;
}

/* GT10.28 (owner req. 77): flash a highlight on a freshly added lane. */
.tracks-panel__gtrack-inline--new {
  animation: tracks-panel-new-lane 1.8s ease-out;
  outline: 2px solid rgba(103, 232, 249, 0.9);
  outline-offset: -2px;
  z-index: 2;
}
@keyframes tracks-panel-new-lane {
  0% { outline-color: rgba(103, 232, 249, 0.95); box-shadow: 0 0 0 3px rgba(103, 232, 249, 0.35); }
  100% { outline-color: rgba(103, 232, 249, 0); box-shadow: 0 0 0 3px rgba(103, 232, 249, 0); }
}

.tracks-panel__gtrack-underlay {
  inset: 0;
  position: absolute;
  z-index: 0;
}

.tracks-panel__gtrack-over {
  position: relative;
  z-index: 1;
}

/* GT10.2 (owner req. 44): solo sub-lanes carry the lane's accent stripe. */
.tracks-panel__sublane {
  position: relative;
  width: 100%;
}

/* GD3.1: positioning context for the drag bar of an OVERALL stack's channel graph. The lane graphs
   already had one (.tracks-panel__gtrack-inline / .tracks-panel__sublane); these did not, because
   nothing used to be drawn over them. Layout-neutral: the wrapper is a plain flex item that takes
   the height its graph was given. */
.tracks-panel__graph-wrap {
  position: relative;
  width: 100%;
}

/* GT10.13 (owner req. 62): the header stays above the lane stack while it scrolls.
   SB2.6 (feedback #1): the header is now a real flex row ABOVE .tracks-panel__scroll (not sticky
   inside it), so the tracks scrollbar runs only alongside the lanes, not past the header. */
.audio-page__output-section--spectrogram .audio-page__spectrogram-header {
  background: #0f172a;
  flex: 0 0 auto;
  padding-bottom: 4px;
  padding-top: 4px;
}

/* GT9.2: lint diagnostic messages wrap instead of truncating. */
/* SF28.3: the track currently being dragged for reorder. */
.audio-page__track--dragging {
  opacity: 0.6;
  outline: 2px dashed rgba(103, 232, 249, 0.7);
  outline-offset: -2px;
}

/* WS1.4: .audio-page__wf-color removed with its only user — the <input type="color"> that the
   owner's own picker (swatch + q-color + X, owner req 10) replaced. */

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

/* LP1.2 (LP-D6): бэкдроп, шапка/заголовок/тело и переходы выплывающих панелей ушли вместе с
   последним флайаутом (список проблем стал PanelWindow) — свой хром рисует @panel. */



.tracks-panel__voices-bulk {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tracks-panel__voices-mode-all {
  flex: 1 1 auto;
  min-width: 140px;
}

.tracks-panel__voice-row {
  padding-left: 4px;
  padding-right: 4px;
}

.tracks-panel__voice-dot {
  border-radius: 50%;
  display: inline-block;
  height: 12px;
  width: 12px;
}

.tracks-panel__voice-mode {
  min-width: 96px;
}

</style>
