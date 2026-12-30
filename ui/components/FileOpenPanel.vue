<template>
  <!-- PW1.2 (PW-D4): the file-open panel CONTENT — everything between the window chrome's
       titlebar and its resizers. Hosted by FileOpenDialog (inside PanelWindow) in the main
       window, and by PanelHostPage in a detached child window (PW2.x). No window logic here:
       opening/closing decisions are the host's (emits open/close). -->
  <div class="file-open-panel">
    <!-- Not on the local host: the loopback file service is unreachable (FB-D2). -->
    <div v-if="!store.available" class="file-open-panel__unavailable">
      <q-banner dense rounded class="bg-orange-1 text-orange-10">
        {{ store.error ?? t('fsBrowser.unavailable') }}
      </q-banner>
    </div>

    <template v-else>
      <!-- FB4.3-refine 2: narrow (left/right dock) -> single-column accordion (File list /
           Locations / Favorites); wide -> two-pane sidebar + list. The host picks via :column. -->
      <div v-if="column" class="file-open-panel__body file-open-panel__body--column">
        <q-expansion-item
          default-opened
          dense
          :label="t('fsBrowser.sectionFiles')"
          class="file-open-panel__acc file-open-panel__acc--grow"
        >
          <FsEntryList
            :selected-path="selectedPath"
            @select="select"
            @activate="activate"
          />
        </q-expansion-item>

        <!-- In tree mode the roots are already the top of the tree, so this list is redundant. -->
        <q-expansion-item v-if="store.viewMode !== 'tree'" dense :label="t('fsBrowser.roots')" class="file-open-panel__acc">
          <div class="file-open-panel__acc-body">
            <q-list dense>
              <q-item v-for="root in store.roots" :key="root.id" clickable dense @click="navigateToDir(root.path)">
                <q-item-section avatar><q-icon :name="rootIcon(root.kind)" size="20px" /></q-item-section>
                <q-item-section>{{ root.label }}</q-item-section>
              </q-item>
            </q-list>
          </div>
        </q-expansion-item>

        <q-expansion-item dense class="file-open-panel__acc">
          <template #header>
            <q-item-section>{{ t('fsBrowser.favorites') }}</q-item-section>
            <q-item-section side>
              <q-btn flat dense round size="sm" icon="star" :aria-label="t('fsBrowser.addFavorite')" @click.stop="addCurrentToFavorites">
                <app-tooltip>{{ t('fsBrowser.addFavorite') }}</app-tooltip>
              </q-btn>
            </q-item-section>
          </template>
          <div class="file-open-panel__acc-body">
            <q-list dense>
              <q-item v-if="store.favorites.length === 0" dense>
                <q-item-section class="text-grey-6 text-caption">{{ t('fsBrowser.noFavorites') }}</q-item-section>
              </q-item>
              <q-item
                v-for="fav in store.favorites"
                :key="fav.providerId + '::' + fav.path"
                clickable
                dense
                @click="activateFavorite(fav)"
              >
                <q-item-section avatar><q-icon :name="fav.kind === 'dir' ? 'folder' : 'insert_drive_file'" size="18px" /></q-item-section>
                <q-item-section class="file-open-panel__fav-label">{{ fav.label }}</q-item-section>
                <q-item-section side>
                  <q-btn flat dense round size="sm" icon="close" :aria-label="t('fsBrowser.removeFavorite')" @click.stop="store.removeFavorite(fav.path, fav.providerId)" />
                </q-item-section>
              </q-item>
            </q-list>
          </div>
        </q-expansion-item>
      </div>

      <div v-else class="file-open-panel__body row no-wrap">
        <div class="file-open-panel__sidebar">
          <q-list dense>
            <!-- In tree mode the roots are already the top of the tree, so this list is redundant. -->
            <template v-if="store.viewMode !== 'tree'">
              <q-item-label header class="file-open-panel__sidebar-header">{{ t('fsBrowser.roots') }}</q-item-label>
              <q-item v-for="root in store.roots" :key="root.id" clickable dense @click="navigateToDir(root.path)">
                <q-item-section avatar><q-icon :name="rootIcon(root.kind)" size="20px" /></q-item-section>
                <q-item-section>{{ root.label }}</q-item-section>
              </q-item>

              <q-separator spaced />
            </template>
            <q-item-label header class="file-open-panel__sidebar-header row items-center no-wrap">
              <span>{{ t('fsBrowser.favorites') }}</span>
              <q-space />
              <q-btn flat dense round size="sm" icon="star" :aria-label="t('fsBrowser.addFavorite')" @click="addCurrentToFavorites">
                <app-tooltip>{{ t('fsBrowser.addFavorite') }}</app-tooltip>
              </q-btn>
            </q-item-label>
            <q-item v-if="store.favorites.length === 0" dense>
              <q-item-section class="text-grey-6 text-caption">{{ t('fsBrowser.noFavorites') }}</q-item-section>
            </q-item>
            <q-item
              v-for="fav in store.favorites"
              :key="fav.providerId + '::' + fav.path"
              clickable
              dense
              @click="activateFavorite(fav)"
            >
              <q-item-section avatar><q-icon :name="fav.kind === 'dir' ? 'folder' : 'insert_drive_file'" size="18px" /></q-item-section>
              <q-item-section class="file-open-panel__fav-label">{{ fav.label }}</q-item-section>
              <q-item-section side>
                <q-btn flat dense round size="sm" icon="close" :aria-label="t('fsBrowser.removeFavorite')" @click.stop="store.removeFavorite(fav.path, fav.providerId)" />
              </q-item-section>
            </q-item>
          </q-list>
        </div>

        <q-separator vertical />

        <FsEntryList
          :selected-path="selectedPath"
          @select="select"
          @activate="activate"
        />
      </div>

      <q-separator />

      <!-- NP7.3 (NP-D26): в режиме папки подвал говорит, КАКАЯ папка будет выбрана, — выделенная в
           списке или, если не выделено ничего, открытая. Без этой строки «Выбрать эту папку» была бы
           угадайкой: одиночный клик по папке её выделяет, а двойной — входит в неё. -->
      <!-- NP7.16-fix: в узкой колонке (докнут сбоку) строка с папкой — СВОЕЙ строкой над кнопками
           («столбик, а не строка»): в одну строку с тремя кнопками от неё оставалось «C:…» — у
           владельца 2026-10-02 подвал не называл, какая папка будет выбрана. -->
      <div class="file-open-panel__footer row items-center" :class="column && folderMode ? 'wrap justify-end' : 'no-wrap'">
        <div
          v-if="folderMode"
          class="file-open-panel__folder-target text-caption"
          :class="{ 'file-open-panel__folder-target--line': column }"
          data-testid="file-open-folder-target"
          :title="folderTarget ?? ''"
        >{{ folderTarget ?? '' }}</div>
        <q-space v-else />
        <!-- NP7.16 (NP-D47, owner: «В диалоге выбора папки нужно добавить кнопку "Создать папку"»):
             only in the folder picker; the folder appears on disk AT ONCE, inside the folder shown
             left of it — the one «Выбрать эту папку» would pick. Icon-only in the narrow (column)
             dock, where three labelled buttons do not fit one footer row. -->
        <q-btn
          v-if="folderMode"
          flat
          no-wrap
          icon="create_new_folder"
          data-testid="file-open-new-folder"
          :label="column ? undefined : t('fsBrowser.newFolder')"
          :aria-label="t('fsBrowser.newFolder')"
          :disable="folderTarget === null"
          @click="promptNewFolder()"
        >
          <app-tooltip v-if="column">{{ t('fsBrowser.newFolder') }}</app-tooltip>
        </q-btn>
        <q-btn flat :label="t('fsBrowser.cancel')" @click="onCancel" />
        <q-btn
          v-if="folderMode"
          color="primary"
          no-wrap
          data-testid="file-open-pick-folder"
          :label="t('fsBrowser.pickFolder')"
          :disable="folderTarget === null"
          @click="confirmFolder"
        />
        <q-btn v-else color="primary" :label="t('fsBrowser.open')" :disable="!canOpen" @click="confirmOpen" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useQuasar } from 'quasar'
import type { AudioFileKind, FsEntry, FsRootKind } from '../protocol'
import { checkFolderName, createFolderFailureKey, folderNameProblemKey } from '../composables/project-name-rules'
import { createFolderPickFollow } from '../composables/folder-pick-follow'
import { pathIdentityKey } from '../composables/server-platform'
import { audioFileKindForExt, sameFsPath, useFsBrowserStore, type FsFavorite } from '../stores/fs-browser'
import FsEntryList from './FsEntryList.vue'
import AppTooltip from '@tooltip/AppTooltip.vue'

const props = defineProps<{
  /** Narrow single-column (accordion) layout — the host sets it for left/right docks. */
  readonly column?: boolean
  readonly initialPath?: string
  /**
   * NP7.3 (NP-D26): режим ВЫБОРА ПАПКИ — «Сохранить как…» выбирает, куда лечь копии. Тот же
   * обозреватель, та же навигация, те же избранное и расположения; меняется только исход: вместо
   * «Открыть» — «Выбрать эту папку», и наружу уходит `folder(path)`, а не `open`. Файлы видны как
   * ориентир (чтобы было видно, что имя занято), но не выбираются и не открываются.
   */
  readonly pickFolder?: boolean
  /**
   * То же для ОТСОЕДИНЁННОГО окна (PW2.x): там панель монтирует PanelHostPage, и пропов хоста у неё
   * нет — есть только снимок, который шлёт PanelWindow главного окна (`{ pickFolder, initialPath }`,
   * его собирает FileOpenDialog). Без этого отсоединённый обозреватель показывал бы «Открыть» там,
   * где владелец выбирает папку.
   */
  readonly bridgeState?: unknown
}>()

const emit = defineEmits<{
  open: [path: string, fileKind: AudioFileKind]
  /** NP7.3: выбрана папка (режим `pickFolder`). */
  folder: [path: string]
  /**
   * NP7.16-fix: в режиме папки сменилась папка, которую взяла бы «Выбрать эту папку», — переход,
   * клик, «Создать папку», «Назад». Форма следует за ней вживую (composables/folder-pick-follow.ts);
   * `folder` по-прежнему заканчивает выбор. Объявленный emit — и в отсоединённом окне едет по мосту
   * (module.ts, `events`), потому что у teleport-корня fallthrough теряется.
   */
  folderTarget: [path: string]
  /**
   * NP7.16-fix: «Отмена» в режиме папки — выбор отменён, форма возвращается к своей папке. Своим
   * событием, а не одним `close`: в отсоединённом окне `close` закрывает только ОКНО (PW-D6 возвращает
   * панель в док), и без этого прогулка по папкам осталась бы в форме после «Отмены».
   */
  folderCancel: []
  close: []
}>()

const { t } = useI18n()
const $q = useQuasar()
const store = useFsBrowserStore()

/** Снимок отсоединённого окна — только если он того вида, который шлёт FileOpenDialog. */
const bridged = computed<{ readonly pickFolder: boolean; readonly initialPath: string | null }>(() => {
  const state = props.bridgeState
  if (typeof state !== 'object' || state === null) return { pickFolder: false, initialPath: null }
  const record = state as Record<string, unknown>
  return {
    pickFolder: record.pickFolder === true,
    initialPath: typeof record.initialPath === 'string' && record.initialPath !== '' ? record.initialPath : null,
  }
})

// Память «Vue absent Boolean prop → false»: отсутствующий проп здесь false, и именно это нужно.
const folderMode = computed<boolean>(() => props.pickFolder || bridged.value.pickFolder)
const startPath = computed<string | undefined>(() => props.initialPath ?? bridged.value.initialPath ?? undefined)

const selectedPath = ref<string | null>(null)
// FB5.1: the tree view can select a file outside the current dir, so the entry may not be in
// store.visibleEntries — remember the emitted entry directly (flat views still fall back to lookup).
const selectedEntryRef = ref<FsEntry | null>(null)

/** Папка, в которой лежит путь, — по той же разбивке на крошки, что у строки навигации. */
const parentFolder = (path: string): string | null => store.pathCrumbs(path).at(-2)?.path ?? null

// FB5.1 fix: in tree mode a folder click must reveal that branch in the tree — request it via the
// store (FsEntryList watches revealSignal). In the flat views it's a normal openDir.
// NP7.16 (NP-D46): `history: 'start'` — the dialog's own start folder begins a fresh «Back» history.
const navigateToDir = async (path: string, history: 'push' | 'start' = 'push'): Promise<void> => {
  if (store.viewMode === 'tree') {
    store.requestReveal(path)
  } else {
    await store.openDir(path, { history })
  }
}

const selectedEntry = computed<FsEntry | null>(() => {
  if (selectedEntryRef.value !== null && selectedEntryRef.value.path === selectedPath.value) {
    return selectedEntryRef.value
  }
  return store.visibleEntries.find((e) => e.path === selectedPath.value) ?? null
})

const canOpen = computed<boolean>(() => {
  const entry = selectedEntry.value
  return entry !== null && !entry.isDir && audioFileKindForExt(entry.ext) !== null
})

/**
 * NP7.3: какую папку выберет «Выбрать эту папку». Выделенная папка — она сама (так выбирает и
 * проводник Windows); выделенный файл — его папка (в дереве файл бывает выделен вне открытой
 * папки); ничего не выделено — открытая папка.
 */
const folderTarget = computed<string | null>(() => {
  const entry = selectedEntry.value
  if (entry !== null) return entry.isDir ? entry.path : parentFolder(entry.path)
  return store.currentPath
})

const rootIcon = (kind: FsRootKind): string => {
  switch (kind) {
    case 'drive': return 'storage'
    case 'home': return 'home'
    case 'known': return 'folder_special'
    case 'volume': return 'usb'
    case 'root': return 'dns'
  }
}

const select = (entry: FsEntry): void => {
  selectedPath.value = entry.path
  selectedEntryRef.value = entry
}

const activate = (entry: FsEntry): void => {
  if (entry.isDir) {
    selectedPath.value = null
    selectedEntryRef.value = null
    void store.openDir(entry.path)
    return
  }
  // NP7.3: в режиме папки файл — только ориентир; двойной клик по нему не открывает документ.
  if (folderMode.value) return
  const kind = audioFileKindForExt(entry.ext)
  if (kind !== null) {
    emit('open', entry.path, kind)
  }
}

const confirmOpen = (): void => {
  const entry = selectedEntry.value
  if (entry !== null) {
    activate(entry)
  }
}

const onCancel = (): void => {
  if (folderMode.value) emit('folderCancel')
  emit('close')
}

const confirmFolder = (): void => {
  const path = folderTarget.value
  if (path !== null) {
    emit('folder', path)
  }
}

const addCurrentToFavorites = (): void => {
  const entry = selectedEntry.value
  if (entry !== null) {
    store.addFavorite({ path: entry.path, label: entry.name, kind: entry.isDir ? 'dir' : 'file' })
    return
  }
  if (store.currentPath !== null) {
    const label = store.breadcrumbs.at(-1)?.label ?? store.currentPath
    store.addFavorite({ path: store.currentPath, label, kind: 'dir' })
  }
}

const activateFavorite = (fav: FsFavorite): void => {
  if (fav.kind === 'dir') {
    navigateToDir(fav.path)
    return
  }
  // NP7.3: в режиме папки избранный ФАЙЛ ведёт в свою папку, а не открывается документом.
  if (folderMode.value) {
    const folder = parentFolder(fav.path)
    if (folder !== null) navigateToDir(folder)
    return
  }
  const kind = audioFileKindForExt(fav.path.split('.').pop() ?? '')
  if (kind !== null) {
    emit('open', fav.path, kind)
  }
}

// --- NP7.16 (NP-D47): «Создать папку» ---------------------------------------------------------
//
// The form is the STANDARD name prompt of this editor — Quasar's dialog prompt, the very one behind
// «Сохранить пресет как…» and «Переуказать проект» — not a dialog of its own. The rule is the one
// the «Сохранить как» path already judges folder names with (checkFolderName): OK stays grey while
// the name is not a legal Windows folder name, and the field says why.
//
// WHERE: into the folder «Выбрать эту папку» would pick (folderTarget) — the open folder, or the one
// selected in it. That is what Windows' own folder picker does with «Создать папку», and the footer
// already shows that very path, so the owner sees in advance where the folder will appear.
//
// AFTER: the new folder is OPENED (in the tree: revealed and selected) — it is now the folder on
// screen, the footer names it, and one press of «Выбрать эту папку» takes it; «Back» returns to the
// folder it was created in. A refusal reopens the same prompt with the typed name and the cause in
// the interface language — the server's text goes to the console only (memory: no raw server text).

/** The prompt's field rule: a message for every illegal name, true for a legal one. */
const folderNameRule = (aValue: string): true | string => {
  const check = checkFolderName(aValue)
  return check.ok ? true : t(folderNameProblemKey(check.problem), { detail: check.detail })
}

function promptNewFolder(aTyped = '', aFailure: string | null = null): void {
  const parent = folderTarget.value
  if (parent === null) return
  $q.dialog({
    title: t('fsBrowser.newFolderTitle'),
    message: aFailure ?? t('fsBrowser.newFolderIn', { path: parent }),
    prompt: {
      model: aTyped,
      type: 'text',
      label: t('fsBrowser.newFolderName'),
      isValid: (aValue: string) => checkFolderName(aValue).ok,
      rules: [folderNameRule],
      // QInput passes a non-prop attribute down to the NATIVE <input> (measured on NP3.4), so the
      // probes address it as input[data-testid=…].
      'data-testid': 'file-open-new-folder-name',
    },
    ok: { label: t('fsBrowser.newFolderCreate'), flat: true, 'data-testid': 'file-open-new-folder-ok' },
    cancel: { label: t('fsBrowser.cancel'), flat: true },
    persistent: false,
  }).onOk((aName: string) => {
    void createFolderIn(parent, aName)
  })
}

async function createFolderIn(aParent: string, aTyped: string): Promise<void> {
  const check = checkFolderName(aTyped)
  if (!check.ok) return // OK is grey for such a name; nothing else can submit it
  const result = await store.createFolder(aParent, check.name)
  if (!result.ok) {
    const reason = t(createFolderFailureKey(result.failure))
    promptNewFolder(aTyped, t('fsBrowser.newFolderFailed', { name: check.name, path: aParent, reason }))
    return
  }
  selectedPath.value = null
  selectedEntryRef.value = null
  if (store.viewMode === 'tree') {
    // The tree caches the parent's children from before the folder existed — reload them on the way.
    store.requestReveal(result.entry.path, aParent)
  } else {
    await store.openDir(result.entry.path)
  }
}

// Init (discover the loopback server + open a start dir) on mount: hosts render the panel only
// while it is open (v-if), so every show is a fresh mount.
onMounted(() => {
  selectedPath.value = null
  selectedEntryRef.value = null
  void store.init(startPath.value).then(async () => {
    if (folderMode.value) await beginFollowing()
  })
})

/**
 * NP7.3: выбор папки начинается с ТЕКУЩЕЙ папки копии, а не с запомненной (FB5.3). Запомненная
 * побеждает у открытия файла — «после обновления окна вернуться туда, где был», — а здесь вопрос
 * другой: «куда лечь копии», и ответ на него уже стоит в форме. Начать с него — значит показать
 * владельцу его же выбор, от которого он и отталкивается.
 */
async function goToStartFolder(): Promise<void> {
  const start = startPath.value
  if (store.available && start !== undefined && (store.currentPath === null || pathIdentityKey(store.currentPath) !== pathIdentityKey(start))) {
    // NP7.16 (NP-D46): папка, с которой диалог НАЧИНАЕТ, — не шаг владельца: «Back» после неё серый,
    // как у каждого свежего показа диалога, а не ведёт в папку, где обозреватель был до этого.
    await navigateToDir(start, 'start')
  }
}

// NP7.16-fix: форма следует за подвалом вживую — но только С папки формы, куда выбор и начинается:
// запомненная папка, которую init показывает раньше, выбором владельца не была.
const follow = createFolderPickFollow(sameFsPath)

async function beginFollowing(): Promise<void> {
  follow.stop()
  await goToStartFolder()
  if (folderMode.value) follow.start(startPath.value ?? folderTarget.value)
}

// Режим сменился под ЖИВОЙ панелью (она уже была открыта, в доке или в отдельном окне, когда
// владелец нажал кнопку выбора папки, — повторного монтирования тогда нет): выделение прежнего
// режима к новому не относится, и начинать надо с папки копии.
watch(folderMode, (on) => {
  selectedPath.value = null
  selectedEntryRef.value = null
  if (on) void beginFollowing()
  else follow.stop()
})

// NP7.16-fix: цель подвала сменилась — отдать её форме, если правило следования так решит.
watch(folderTarget, (target) => {
  if (!folderMode.value) return
  const path = follow.offer(target)
  if (path !== null) emit('folderTarget', path)
})

// NP7.16 (NP-D46): папка на экране СМЕНИЛАСЬ — «Back», «Вверх», крошка, расположение: выделение
// осталось от прежней папки и к новой не относится. Без этого подвал после «Back» называл бы папку,
// выделенную ДО шага назад, и «Выбрать эту папку» взяла бы её, а не ту, что на экране. В дереве
// текущей папки нет — там выделение и есть место, и его не трогаем.
watch(() => store.currentPath, () => {
  if (store.viewMode === 'tree') return
  selectedPath.value = null
  selectedEntryRef.value = null
})
</script>

<style scoped lang="scss">
.file-open-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;

  &__unavailable { padding: 12px; }

  &__footer {
    flex: 0 0 auto;
    padding: 6px 8px;
    gap: 8px;
  }

  // NP7.3: выбираемая папка занимает всё место левее кнопок и режется многоточием, а не толкает их.
  &__folder-target {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;

    // NP7.16-fix: в узкой колонке — вся строка подвала и перенос по разделителям: путь виден целиком.
    &--line {
      flex: 0 0 100%;
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }

  &__body {
    flex: 1 1 auto;
    min-height: 0;
  }

  // Single-column accordion for the left/right dock (FB4.3-refine 2).
  &__body--column {
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }

  &__acc {
    border-bottom: 1px solid rgba(128, 128, 128, 0.2);

    &--grow {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;

      :deep(.q-expansion-item__container) { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
      :deep(.q-expansion-item__content) { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
    }
  }

  &__acc-body {
    max-height: 30vh;
    overflow-y: auto;
  }

  &__sidebar {
    width: 200px;
    flex: 0 0 auto;
    overflow-y: auto;
  }

  &__sidebar-header { font-weight: 600; }

  &__fav-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
</style>
