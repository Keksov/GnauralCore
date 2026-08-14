<template>
  <!-- PW1.2 (PW-D3/PW-D4): the file-open dialog is now a thin composition of the universal
       PanelWindow chrome (@panel, extracted from the FB4.x implementation) and the FileOpenPanel
       content. AudioPage still teleports it to <body> when floating and hosts it as a flex child
       when docked; it renders only while the panel state is open (v-if on the host side). -->
  <PanelWindow
    :state="panel"
    :title="t('fsBrowser.title')"
    icon="folder_open"
    @keydown="onKeydown"
    @panel-event="onBridgedEvent"
  >
    <FileOpenPanel
      :column="isColumn"
      :initial-path="initialPath"
      @open="onOpen"
      @close="panel.open = false"
    />
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AudioFileKind } from '@protocol'
import PanelWindow from '@panel/PanelWindow.vue'
import { usePanelLayout } from '@panel/use-panel-layout'
import { useFileOpenPanelState } from '../stores/file-open-panel'
import { useFsBrowserStore } from '../stores/fs-browser'
import FileOpenPanel from './FileOpenPanel.vue'

const props = defineProps<{
  readonly initialPath?: string
}>()

const emit = defineEmits<{
  open: [path: string, fileKind: AudioFileKind]
}>()

const { t } = useI18n()
const store = useFsBrowserStore()
const panel = useFileOpenPanelState()

// FB4.3-refine 2: the narrow dock uses the single-column accordion layout. PL2.2: side-ness is
// no longer a mode — a panel standing in a ROW split is a vertical sidebar (the old left/right).
const layout = usePanelLayout()
const isColumn = computed<boolean>(() => layout.dockAxis(panel.panelId) === 'row')

// Req: keep a DOCKED panel open after opening a file; only the floating window auto-closes.
// A detached panel behaves like a docked one — it stays open.
const onOpen = (path: string, fileKind: AudioFileKind): void => {
  emit('open', path, fileKind)
  if (panel.mode === 'floating') {
    panel.open = false
  }
}

// PW3.2 (PW-D5): a file picked in the DETACHED child window arrives over the bridge and takes
// the exact same path as an in-window pick.
const onBridgedEvent = (name: string, payload: readonly unknown[]): void => {
  if (name === 'open') {
    const [path, fileKind] = payload
    if (typeof path === 'string' && typeof fileKind === 'string') {
      onOpen(path, fileKind as AudioFileKind)
    }
  }
}

// Ctrl-S summons the quick filter (TC habit); FsEntryList focuses it when it appears. Never lets
// the browser's Save dialog through. Lands on PanelWindow's root via attrs fallthrough.
// UG2.2b: event.code makes the hotkey layout-independent (russian layout: key='ы').
const onKeydown = (event: KeyboardEvent): void => {
  if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === 's' || event.code === 'KeyS')) {
    event.preventDefault()
    store.setFilterVisible(true)
  }
}
</script>
