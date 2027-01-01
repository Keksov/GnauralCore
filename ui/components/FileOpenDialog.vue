<template>
  <!-- PW1.2 (PW-D3/PW-D4): the file-open dialog is now a thin composition of the universal
       PanelWindow chrome (@panel, extracted from the FB4.x implementation) and the FileOpenPanel
       content. AudioPage still teleports it to <body> when floating and hosts it as a flex child
       when docked; it renders only while the panel state is open (v-if on the host side).
       NP7.3 (NP-D26): the same dialog also picks a FOLDER for «Сохранить как…» — a declared prop, not
       a second browser. The detached child gets the mode through the bridge snapshot (bridge-state),
       since PanelHostPage has no host props to give it. -->
  <PanelWindow
    :state="panel"
    :title="title"
    icon="folder_open"
    :bridge-state="bridgeState"
    @panel-event="onBridgedEvent"
  >
    <FileOpenPanel
      :column="isColumn"
      :initial-path="initialPath"
      :pick-folder="pickFolder"
      @open="onOpen"
      @folder="onFolder"
      @folder-target="onFolderTarget"
      @folder-cancel="emit('folderCancel')"
      @close="panel.open = false"
    />
  </PanelWindow>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AudioFileKind } from '../protocol'
import PanelWindow from '@panel/PanelWindow.vue'
import { usePanelLayout } from '@panel/use-panel-layout'
import { useFileOpenPanelState } from '../stores/file-open-panel'
import FileOpenPanel from './FileOpenPanel.vue'

const props = defineProps<{
  readonly initialPath?: string
  /** NP7.3: the panel picks a folder instead of opening a file (see FileOpenPanel). */
  readonly pickFolder?: boolean
}>()

const emit = defineEmits<{
  open: [path: string, fileKind: AudioFileKind]
  /** NP7.3: a folder was picked (pickFolder mode). */
  folder: [path: string]
  /** NP7.16-fix: pickFolder mode — the folder «Выбрать эту папку» would take changed (live follow). */
  folderTarget: [path: string]
  /** NP7.16-fix: «Отмена» in pickFolder mode — the pick is abandoned (also from the detached child). */
  folderCancel: []
}>()

const { t } = useI18n()
const panel = useFileOpenPanelState()

// Two static t() calls, not t(cond ? … : …): the key-reference lock (i18n/key-references.test.ts)
// reads only literal keys, and a computed key would slip past it.
const title = computed<string>(() => (props.pickFolder ? t('fsBrowser.pickFolderTitle') : t('fsBrowser.title')))

// NP7.3: what the DETACHED child needs to render the same mode. A fresh plain object every time —
// the bridge clones it with postMessage, and a Vue Proxy would not survive that (memory
// «postMessage can't clone a Vue Proxy»).
const bridgeState = computed(() => ({ pickFolder: props.pickFolder, initialPath: props.initialPath ?? null }))

// FB4.3-refine 2: the narrow dock uses the single-column accordion layout. PL2.2: side-ness is
// no longer a mode — a panel standing in a ROW split is a vertical sidebar (the old left/right).
const layout = usePanelLayout()
const isColumn = computed<boolean>(() => layout.dockAxis(panel.panelId) === 'row')

// Req: keep a DOCKED panel open after opening a file; only the floating window auto-closes.
// A detached panel behaves like a docked one — it stays open. UIP-D13: the CHOSEN mode decides — a docked panel
// that floats only because this file's layout has no cell for it must still be there for the next file.
const onOpen = (path: string, fileKind: AudioFileKind): void => {
  emit('open', path, fileKind)
  if (panel.chosenMode === 'floating') {
    panel.open = false
  }
}

// NP7.3: a picked folder follows the very same window rule as an opened file.
const onFolder = (path: string): void => {
  emit('folder', path)
  if (panel.chosenMode === 'floating') {
    panel.open = false
  }
}

// NP7.16-fix: the live folder target only travels on — the panel stays open, the pick goes on.
const onFolderTarget = (path: string): void => {
  emit('folderTarget', path)
}

// PW3.2 (PW-D5): a file picked in the DETACHED child window arrives over the bridge and takes
// the exact same path as an in-window pick. NP7.3: so does a picked folder. NP7.16-fix: and the
// live folder target.
const onBridgedEvent = (name: string, payload: readonly unknown[]): void => {
  if (name === 'folderTarget') {
    const [path] = payload
    if (typeof path === 'string') {
      onFolderTarget(path)
    }
  }
  if (name === 'folderCancel') {
    emit('folderCancel')
  }
  if (name === 'open') {
    const [path, fileKind] = payload
    if (typeof path === 'string' && typeof fileKind === 'string') {
      onOpen(path, fileKind as AudioFileKind)
    }
  }
  if (name === 'folder') {
    const [path] = payload
    if (typeof path === 'string') {
      onFolder(path)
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
