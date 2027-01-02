// gnauralcity GCY4.3 (GCY-D22, GCY-D19): the names of everything the component keeps in the browser's
// localStorage — its VIEW (editor preferences, panel geometry it owns, per-path seeds of the layout).
//
// WHOSE NAMES. localStorage is shared by everything served from one origin, so a key's name belongs to
// the HOST, not to this module: MindWave's are 'mindwave-…' and stay byte for byte what they were before
// this step (the owner's saved view stays in place, no migration); Gnauralcity writes 'gnauralcity-…'.
// The prefix is ONE host setting — HostKitCore's `configureHostKeys({ keyPrefix })`, which already names
// the panel framework's keys (the component's own panels included) and the language key. The host hands
// the shell's naming function to this module as a plugin option, `createGnauralPlugin({ hostKey })` — the
// same way it hands over the shell's ws transport — and `plugin.ts` passes it here. So a host states its
// prefix once, and the component's panels and the rest of its view can never end up under two prefixes.
// The function comes as an option, not as an import of `@hostkit/app/host-keys`: this file is read by the
// module's own `bun test`, which resolves no host alias.
//
// ONE FUNCTION. Every prefixed name is made by `named` below, reached through three typed fronts:
// `viewKey(name)` for a fixed name (only a name listed in VIEW_KEY_CLASSES compiles), `scheduleViewKey`
// and `undoJournalViewKey` for the two families whose names carry a runtime part. So this file is also
// the complete list of what the component writes — the lock `view-keys.test.ts` compares it, under
// 'mindwave-', with the literals taken from GnauralCore 4bb93a2 before this step, and scans the module's
// code for a literal key that bypasses it.
//
// WHEN. Never at module top level: Quasar evaluates every boot file — and the module graphs they import —
// before the first boot function runs, so a name computed on import would be asked for before the host
// has configured anything. Names are built at the moment of use (component setup, store setup, the first
// call of a composable); asking earlier throws — there is deliberately no default, a forgotten prefix
// would otherwise put one product's view under another's name. The lock also proves no loadable module
// asks on import.
//
// CLASSES (ui-profiles UIP-D1). A name is listed together with what it is for: a view profile takes the names of the
// class 'view' (`ui-profiles/profile-keys.ts`) and no others. A name without a class does not compile.
//
// NOT HERE: tags inside `.gnaural` files (`mindwave_color`, `mindwave_cyclic`, `mindwave_hidden`) are the
// file format, not view keys (GCY-D22); the panel framework's `<prefix>panel-<id>-*` keys are built by
// HostKitCore (`@panel/panel-kit.ts`) from the same host setting.

import type { ViewKeyClass } from '@hostkit/app/view-key-class'

/** The shell's naming function: `rest` → `<host prefix><rest>` (HostKitCore's `hostKey`). */
export type HostKeyFunction = (rest: string) => string

/**
 * Every fixed name the component keeps in localStorage, without the host's prefix. Grouped by owner;
 * the order means nothing. A new view key is added HERE first, with its class — `viewKey` accepts nothing else.
 */
export const VIEW_KEY_CLASSES = {
  // stores/audio.ts — recent files
  'audio-recent-files': 'personal',
  // composables/editor-tabs-persist.ts (written by stores/editor-tabs-restore.ts) — the editor's open tabs:
  // paths, order and the active one (editor-tabs ET3.1, ET-D6). Added after 4bb93a2 — see view-keys.test.ts
  'editor-tabs': 'personal',
  // composables/background-tab-mode.ts — what a background editor tab keeps: unload / model-and-frame /
  // keep-all (editor-tabs ET4.2, ET-D4). Added after 4bb93a2 — see view-keys.test.ts
  'editor-background-mode': 'view',
  // composables/lane-view-settings.ts — «Внешний вид → Дорожки»: the toolbar's hidden-lanes dropdown and what a
  // click on a lane name does (lane-panel LNP1.1, LNP-D6/LNP-D7). Added after 4bb93a2 — see view-keys.test.ts
  'lane-hidden-toolbar-dropdown': 'view',
  'lane-name-click-opens-panel': 'view',
  // stores/spectrogram.ts — spectrum settings and the user's presets
  'spectrogram-settings': 'view',
  'spectrogram-user-presets': 'view',
  'spectrogram-active-preset': 'view',
  // stores/overall-spectrum-overrides.ts
  'spectrogram-channel-overrides': 'view',
  'spectrogram-overrides-link': 'view',
  'overall-spectrum-auto-range': 'view',
  // stores/new-project-defaults.ts
  'new-project-defaults': 'behavior',
  // stores/fs-browser.ts — the file browser's own preferences
  'fs-browser-view': 'view',
  'fs-browser-icon-size': 'view',
  'fs-browser-sort-key': 'view',
  'fs-browser-sort-dir': 'view',
  'fs-browser-show-hidden': 'view',
  'fs-browser-type-filter': 'personal',
  'fs-browser-favorites': 'personal',
  'fs-browser-cols': 'view',
  'fs-browser-last-dir': 'personal',
  // stores/file-open-panel.ts (through panel-ids.ts) + AudioPage's dock migration — the file-open panel's FB4.x-era window keys
  // (kept so the saved values work without migration, PW1.2)
  'fs-browser-win-mode': 'view',
  'fs-browser-dock-size': 'view',
  'fs-browser-float': 'view',
  // a profile does not open the form (UIP-D2), so its «open» is not a part of the look
  'fs-browser-open': 'personal',
  // components/SpectrogramSettingsView.vue — which groups of the form are open
  'panel-spectrum-settings-groups': 'view',
  // composables/gtrack-storage-keys.ts — per-path maps of the track editor (moved on rename, NP-D5)
  'gtrack-lanes': 'file',
  'gtrack-lane-spectrum': 'file',
  'gtrack-lane-spectrum-range': 'file',
  'gtrack-lane-spectrum-window': 'file',
  'gtrack-mix-excluded': 'file',
  // composables/use-gtrack-lanes.ts — editor-wide settings
  'gtrack-point-drag-mode': 'behavior',
  'gtrack-base-scale': 'view',
  // ui-profiles/start-ui-profile.ts — what is remembered of view profiles here: applied, to be offered, declined
  // (ui-profiles UIP3.1, UIP-D10). Added after 4bb93a2 — see view-keys.test.ts
  'ui-profile-mark': 'personal',
  // ui-profiles/pending-view.ts — the view to lay out at the next start of this very page; in sessionStorage
  // (ui-profiles UIP3.3, UIP-D5)
  'ui-profile-switch': 'personal',
  // composables/menu-mru.ts
  'menu-mru': 'personal',
  // composables/use-follow-viewport.ts
  'follow-viewport': 'view',
  // composables/use-undo-journal-settings.ts
  'undo-journal-settings': 'behavior',
  // composables/use-point-table-prefs.ts
  'point-table-tail-mode': 'behavior',
  'point-table-tail-ask': 'behavior',
  // components/TracksPanel.vue (+ per-path-storage.ts for the time format, a per-path map)
  'tracks-timeformat': 'file',
  'tracks-spectrogram-track-heights': 'view',
  'tracks-waveform': 'view',
  'tracks-track-layout': 'view',
  'tracks-waveform-track-heights': 'view',
  'tracks-minimap-hidden': 'view',
  // composables/use-overall-graphs.ts
  'tracks-overall-folded': 'view',
} as const satisfies Record<string, ViewKeyClass>

export type ViewKeyName = keyof typeof VIEW_KEY_CLASSES

export const VIEW_KEY_NAMES = Object.keys(VIEW_KEY_CLASSES) as readonly ViewKeyName[]

/** components/GnauralScheduleView.vue — per-scope settings of the schedule view (`<prefix>audio-<scope>-<setting>`). */
export const SCHEDULE_VIEW_SETTINGS = ['schedule-layout-mode', 'schedule-scale-mode', 'schedule-track-panel-open'] as const
export type ScheduleViewSetting = (typeof SCHEDULE_VIEW_SETTINGS)[number]
/** The schedule view is shown by the EEG and archive pages only, never by the editor. */
export const SCHEDULE_VIEW_CLASS = 'foreign' satisfies ViewKeyClass

/**
 * components/UndoJournalPanel.vue — per-source preferences of a journal view (TE4.3). The MAIN journal
 * keeps the bare name (an existing preference is not reset); any other source gets `<name>-<source id>`.
 */
export const UNDO_JOURNAL_VIEW_SETTINGS = ['undo-journal-sort', 'undo-journal-branches-inline'] as const
export type UndoJournalViewSetting = (typeof UNDO_JOURNAL_VIEW_SETTINGS)[number]
export const UNDO_JOURNAL_VIEW_CLASS = 'view' satisfies ViewKeyClass
/** The journals there are: the editor's own and «История трека». */
export const UNDO_JOURNAL_SOURCE_IDS = ['main', 'track-history'] as const
export type UndoJournalSourceId = (typeof UNDO_JOURNAL_SOURCE_IDS)[number]
/** The source id whose keys carry no suffix (`useMainUndoJournalSource`). */
export const MAIN_UNDO_JOURNAL_SOURCE_ID = 'main' satisfies UndoJournalSourceId

/**
 * composables/track-editor-target-memo.ts — the ONE key without the host's prefix, and on purpose: its
 * name was never MindWave's (it names the component, not a product, so it is neutral as is, GCY-D19), and
 * prefixing it now would move the owner's remembered editor target. Each host's origin keeps its own.
 */
export const TRACK_EDITOR_TARGET_KEY = 'gnaural-track-editor-target'
/** Keys the component writes under the same name in every host. */
export const HOST_INDEPENDENT_VIEW_KEY_CLASSES = { [TRACK_EDITOR_TARGET_KEY]: 'personal' } as const satisfies Record<string, ViewKeyClass>
export const HOST_INDEPENDENT_VIEW_KEYS: readonly string[] = Object.keys(HOST_INDEPENDENT_VIEW_KEY_CLASSES)

let hostKeyFunction: HostKeyFunction | null = null

/**
 * Called by `createGnauralPlugin` with the host's `hostKey` option, first thing in `install`. Returns the
 * function in force before the call (null when none), so a unit that changes it puts it back exactly —
 * `null` included (units only: `bun test` shares this module between files).
 */
export function configureViewKeys(aHostKey: HostKeyFunction | null): HostKeyFunction | null {
  if (aHostKey !== null && typeof aHostKey !== 'function') {
    throw new Error('view keys: hostKey must be the shell\'s naming function (HostKitCore `hostKey`)')
  }
  const previous = hostKeyFunction
  hostKeyFunction = aHostKey
  return previous
}

/** The one place a view key's name is made. */
function named(aRest: string): string {
  if (hostKeyFunction === null) {
    throw new Error(
      `view key "${aRest}" asked for before createGnauralPlugin({ hostKey }) was installed — names are ` +
        'built at the moment of use, never on import, and there is no default prefix',
    )
  }
  return hostKeyFunction(aRest)
}

/** A fixed view key: `<host prefix><name>` — MindWave: viewKey('menu-mru') === 'mindwave-menu-mru'. */
export function viewKey(aName: ViewKeyName): string {
  return named(aName)
}

/** The key of a name a view profile holds (`ui-profiles/profile-keys.ts`, PROFILE_KEY_NAMES) — the panels' fields among them. */
export function profileViewKey(aName: string): string {
  return named(aName)
}

/** A setting of the schedule view in a scope: `<host prefix>audio-<scope>-<setting>`. */
export function scheduleViewKey(aScope: string, aSetting: ScheduleViewSetting): string {
  return named(`audio-${aScope}-${aSetting}`)
}

/** A preference of a journal view: the main source's bare name, `<name>-<source id>` for any other. */
export function undoJournalViewKey(aSetting: UndoJournalViewSetting, aSourceId: UndoJournalSourceId): string {
  return named(aSourceId === MAIN_UNDO_JOURNAL_SOURCE_ID ? aSetting : `${aSetting}-${aSourceId}`)
}
