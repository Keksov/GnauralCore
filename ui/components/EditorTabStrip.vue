<template>
  <!-- editor-tabs ET3.1 (ET-D2, ET-D6; владелец п. 6): полоса вкладок на месте прежней кнопки
       «Текущий файл». Вкладка — имя файла (полный путь в подсказке), пометка играющего, крестик; в конце
       полосы «+» (недавние и «Открыть…»). Порядок вкладок перетаскивается. Правила (что играет, что
       активно, что можно тащить, куда встанет) — чистые функции composables/editor-tab-strip-rules.ts.
       Стабильные data-атрибуты — для сценариев uitest (ET3.3). ET4.2 (ET-D16): вкладка с конфликтом файла
       (внешняя правка при незаписанных правках) несёт значок `data-editor-tab-conflict`. -->
  <div class="editor-tab-strip row items-center no-wrap" data-editor-tab-strip>
    <div class="editor-tab-strip__scroller row items-center no-wrap" role="tablist" :aria-label="t('audio.tabsLabel')">
      <div
        v-for="tab in tabs"
        :key="tab.path"
        class="editor-tab-strip__tab row items-center no-wrap"
        :class="tabClasses(tab.path)"
        role="tab"
        tabindex="0"
        :aria-selected="isActive(tab.path) ? 'true' : 'false'"
        :draggable="isDraggableTab(tab.path, userTabs)"
        data-editor-tab
        :data-tab-path="tab.path"
        :data-tab-active="isActive(tab.path) ? 'true' : 'false'"
        :data-tab-playing="isPlaying(tab.path) ? 'true' : 'false'"
        :data-tab-conflict="hasConflict(tab.path) ? 'true' : 'false'"
        :data-tab-temporary="isDraggableTab(tab.path, userTabs) ? 'false' : 'true'"
        @click="onTabClick(tab)"
        @keydown.enter.self.prevent="onTabClick(tab)"
        @keydown.space.self.prevent="onTabClick(tab)"
        @dragstart="onDragStart($event, tab.path)"
        @dragover="onDragOver($event, tab.path)"
        @dragleave="onDragLeave(tab.path)"
        @drop="onDrop($event, tab.path)"
        @dragend="onDragEnd"
      >
        <q-icon
          v-if="isPlaying(tab.path)"
          name="volume_up"
          size="14px"
          class="editor-tab-strip__playing q-mr-xs"
          data-editor-tab-playing
          :aria-label="t('audio.tabPlaying')"
        />
        <q-icon
          v-if="hasConflict(tab.path)"
          name="warning"
          size="14px"
          class="editor-tab-strip__conflict q-mr-xs"
          data-editor-tab-conflict="true"
          :aria-label="t('audio.tabConflict')"
        >
          <app-tooltip>{{ t('audio.tabConflict') }}</app-tooltip>
        </q-icon>
        <span class="editor-tab-strip__name">{{ tabLabel(tab.path) }}</span>
        <q-btn
          flat
          round
          dense
          size="xs"
          icon="close"
          class="editor-tab-strip__close q-ml-xs"
          data-editor-tab-close
          :aria-label="t('audio.tabClose')"
          @click.stop="emit('close', tab)"
        />
        <app-tooltip>{{ tab.path }}</app-tooltip>
      </div>
    </div>

    <q-btn
      flat
      dense
      round
      size="sm"
      icon="add"
      class="editor-tab-strip__add"
      data-editor-tab-add
      :aria-label="t('audio.tabAdd')"
    >
      <app-tooltip>{{ t('audio.tabAdd') }}</app-tooltip>
      <q-menu>
        <q-list dense class="editor-tab-strip__menu">
          <q-item clickable v-close-popup data-editor-tab-open @click="emit('open-dialog')">
            <q-item-section>{{ t('audio.menuOpen') }}</q-item-section>
          </q-item>
          <q-separator />
          <q-item v-if="recentFiles.length === 0" disable>
            <q-item-section class="text-grey-6">{{ t('audio.recentFilesEmpty') }}</q-item-section>
          </q-item>
          <q-item
            v-for="path in recentFiles"
            :key="path"
            clickable
            v-close-popup
            class="editor-tab-strip__recent"
            data-editor-tab-recent
            :data-recent-path="path"
            :active="isActive(path)"
            @click="emit('select-recent', path)"
          >
            <q-item-section>
              <q-item-label lines="1">{{ tabLabel(path) }}</q-item-label>
              <q-item-label caption lines="1">{{ path }}</q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
      </q-menu>
    </q-btn>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AppTooltip from '@tooltip/AppTooltip.vue'

import type { AudioFileKind } from '../protocol'
import {
  dropIndicatorSide,
  hasConflictTab,
  isActiveTab,
  isDraggableTab,
  isPlayingTab,
  planTabDrop,
  tabLabel,
} from '../composables/editor-tab-strip-rules'

export interface EditorTabStripTab {
  readonly path: string
  readonly fileKind: AudioFileKind
}

const props = withDefaults(defineProps<{
  /** Вкладки полосы по порядку: открытые пользователем и, в конце, временная вкладка играющего файла. */
  tabs: readonly EditorTabStripTab[]
  /** Только открытые пользователем — по ним считаются индексы перетаскивания. */
  userTabs: readonly EditorTabStripTab[]
  /** Путь активной вкладки; `null` — вкладок нет. */
  activePath: string | null
  /** Что звучит сейчас; `null` — ничего. */
  playingPath: string | null
  /** Недавние файлы для «+». */
  recentFiles: readonly string[]
  /** ET4.2 (ET-D16): пути вкладок с конфликтом файла (внешняя правка при незаписанных правках) — им значок. */
  conflictPaths?: readonly string[]
}>(), {
  conflictPaths: () => [],
})

const emit = defineEmits<{
  /** Клик по НЕактивной вкладке — страница открывает её общей точкой выбора файла. */
  (event: 'select', tab: EditorTabStripTab): void
  (event: 'close', tab: EditorTabStripTab): void
  /** Перетащили: индексы `userTabs` для `audio.moveTab`. */
  (event: 'move', from: number, to: number): void
  /** «+» → «Открыть…»: тот же обработчик, что у пункта меню «Файл → Открыть». */
  (event: 'open-dialog'): void
  /** «+» → недавний файл. */
  (event: 'select-recent', path: string): void
}>()

const { t } = useI18n()

const isActive = (aPath: string): boolean => isActiveTab(aPath, props.activePath)
const isPlaying = (aPath: string): boolean => isPlayingTab(aPath, props.playingPath)
const hasConflict = (aPath: string): boolean => hasConflictTab(aPath, props.conflictPaths)

// ── перетаскивание (HTML5 drag-and-drop) ──────────────────────────────────────────────────────────
/** Путь вкладки, которую тащат; `null` — перетаскивания нет. Своё состояние, а не `dataTransfer`: оно недоступно на dragover. */
const dragPath = ref<string | null>(null)
const overPath = ref<string | null>(null)

function tabClasses(aPath: string): Record<string, boolean> {
  const side = overPath.value === aPath ? dropIndicatorSide(dragPath.value, aPath, props.userTabs) : null
  return {
    'editor-tab-strip__tab--active': isActive(aPath),
    'editor-tab-strip__tab--playing': isPlaying(aPath),
    'editor-tab-strip__tab--dragging': dragPath.value !== null && dragPath.value === aPath,
    'editor-tab-strip__tab--drop-before': side === 'before',
    'editor-tab-strip__tab--drop-after': side === 'after',
  }
}

function onTabClick(aTab: EditorTabStripTab): void {
  // Клик по активной вкладке — не выбор: выбор файла останавливает живую сессию (FS-D5), и нажатие на
  // уже открытую вкладку не должно прерывать звук.
  if (isActive(aTab.path)) return
  emit('select', aTab)
}

function onDragStart(aEvent: DragEvent, aPath: string): void {
  if (!isDraggableTab(aPath, props.userTabs)) {
    aEvent.preventDefault()
    return
  }
  dragPath.value = aPath
  if (aEvent.dataTransfer !== null) {
    aEvent.dataTransfer.effectAllowed = 'move'
    // Некоторые браузеры не начинают перетаскивание без данных.
    aEvent.dataTransfer.setData('text/plain', aPath)
  }
}

function onDragOver(aEvent: DragEvent, aPath: string): void {
  if (dragPath.value === null || planTabDrop(dragPath.value, aPath, props.userTabs) === null) return
  aEvent.preventDefault()
  if (aEvent.dataTransfer !== null) aEvent.dataTransfer.dropEffect = 'move'
  overPath.value = aPath
}

function onDragLeave(aPath: string): void {
  if (overPath.value === aPath) overPath.value = null
}

function onDrop(aEvent: DragEvent, aPath: string): void {
  const from = dragPath.value
  dragPath.value = null
  overPath.value = null
  if (from === null) return
  const move = planTabDrop(from, aPath, props.userTabs)
  if (move === null) return
  aEvent.preventDefault()
  emit('move', move.from, move.to)
}

function onDragEnd(): void {
  dragPath.value = null
  overPath.value = null
}
</script>

<style scoped>
.editor-tab-strip {
  min-width: 0;
  flex: 1 1 auto;
}

/* Вкладки прокручиваются по горизонтали, «+» остаётся на виду в конце. */
.editor-tab-strip__scroller {
  min-width: 0;
  flex: 0 1 auto;
  overflow-x: auto;
  scrollbar-width: thin;
}

.editor-tab-strip__tab {
  flex: 0 0 auto;
  max-width: 200px;
  padding: 2px 4px 2px 10px;
  cursor: pointer;
  user-select: none;
  border-bottom: 2px solid transparent;
  border-left: 2px solid transparent;
  border-right: 2px solid transparent;
  opacity: 0.8;
}

.editor-tab-strip__tab:hover {
  opacity: 1;
  background: rgba(128, 128, 128, 0.12);
}

/* editor-tabs ET3.6 (ET-D27, владелец п. 25): активная и играющая выделяются ФОНОМ разного цвета, а не
   только линией. Активная — подложка основного (синего), играющая — зелёного (positive); вкладка и
   активная, и играющая — зелёная подложка плюс признаки активной (линия, жирное имя). Приложение только
   тёмное — подложки полупрозрачные; наведение их усиливает, а не заменяет серым. */
.editor-tab-strip__tab--active {
  opacity: 1;
  border-bottom-color: var(--q-primary);
  font-weight: 600;
  background: color-mix(in srgb, var(--q-primary) 28%, transparent);
}

.editor-tab-strip__tab--active:hover {
  background: color-mix(in srgb, var(--q-primary) 36%, transparent);
}

.editor-tab-strip__tab--playing {
  opacity: 1;
  background: color-mix(in srgb, var(--q-positive) 28%, transparent);
}

.editor-tab-strip__tab--playing:hover {
  background: color-mix(in srgb, var(--q-positive) 36%, transparent);
}

.editor-tab-strip__tab--dragging {
  opacity: 0.4;
}

/* Указатель места вставки: слева (тащим влево) или справа (тащим вправо) от вкладки-цели. */
.editor-tab-strip__tab--drop-before {
  border-left-color: var(--q-primary);
}

.editor-tab-strip__tab--drop-after {
  border-right-color: var(--q-primary);
}

.editor-tab-strip__playing {
  color: var(--q-positive);
  flex: 0 0 auto;
}

.editor-tab-strip__conflict {
  color: var(--q-warning);
  flex: 0 0 auto;
}

.editor-tab-strip__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.editor-tab-strip__close {
  flex: 0 0 auto;
}

.editor-tab-strip__add {
  flex: 0 0 auto;
}

.editor-tab-strip__menu {
  min-width: 240px;
  max-width: 480px;
}
</style>
