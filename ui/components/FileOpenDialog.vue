<template>
  <!-- PW1.2 (PW-D3/PW-D4): the file-open dialog is now a thin composition of the universal
       PanelWindow chrome (@panel, extracted from the FB4.x implementation) and the FileOpenPanel
       content. AudioPage still teleports it to <body> when floating and hosts it as a flex child
       when docked; it renders only while the panel state is open (v-if on the host side). -->
  <PanelWindow
    :state="panel"
    :title="t('fsBrowser.title')"
    icon="folder_open"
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
import FileOpenPanel from './FileOpenPanel.vue'

const props = defineProps<{
  readonly initialPath?: string
}>()

const emit = defineEmits<{
  open: [path: string, fileKind: AudioFileKind]
}>()

const { t } = useI18n()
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

// F-0051: the Ctrl+S quick-filter hotkey that used to live here is GONE by the owner's word
// (2026-08-29, «Ctrl+S в диалоге открытия файла не требуется, удали его»). It never worked anyway:
// the @keydown listener was fallthrough onto PanelWindow, whose root is a <Teleport> — Vue drops
// such listeners with a warning instead of inheriting them (same trap as F-0039). If a panel ever
// needs keyboard input from its chrome, PanelWindow must expose it as a declared contract
// (emit/prop), not an attrs-fallthrough listener.
</script>
