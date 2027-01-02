// gnauralcity GCY4.4 (owner's decision 2026-10-16, «Префикс хоста + вход»): the registry of the project
// sections the COMPONENT reads and writes — one place, one line of purpose per name.
//
// WHAT A SECTION IS. Per-file state lives in the file's project (`project.scp.json` under the user-data
// root), one opaque JSON value per subsystem, by name (AGENTS.md, «Per-file data»; the guide with the
// shapes — MindWaveCore/docs/project-store/project-store-api.md, whose table lists exactly these names,
// held by validate-qa.js). The names below ARE the owner's data: every saved project carries them, so a
// name is never renamed — a new shape gets a new name or a version field inside the value.
//
// WHOSE NAMES. These are the component's. A host's own section (MindWave, Gnauralcity) is named
// `<host key prefix><name>` — the same prefix as the host's view keys (`configureHostKeys` / `hostKey`,
// GCY4.3: 'mindwave-…', 'gnauralcity-…'), and it is read and written through an entry of this component
// that puts the prefix on by itself; that entry is added together with the first host section (not
// before). The prefix always ends in '-', and no name here contains one: so the two namespaces can never
// meet, and the store's name pattern (`SECTION_NAME_PATTERN`, server/project-store.ts) admits both.
//
// THE LOCK. `server/project-sections.test.ts` scans the component's code (ui/ and server/, comments
// stripped) for every call that names a section and holds: each name it reads or writes is listed here,
// each name listed here is read or written somewhere (a dead name is red), no name has a '-', and the
// real store accepts these names and host-prefixed ones. The code keeps its own constants and literals
// (`SECTION_LANES = 'gtrackLanes'` …) — the lock compares them with this list.

/** Every section the component reads or writes, with what it holds and who writes it. The order is the guide's table. */
export const PROJECT_SECTIONS = {
  gtrackLanes: 'the track editor\'s lanes, stamped with the journal position (composables/use-gtrack-lanes.ts via composables/lane-settings-store.ts)',
  laneSpectrum: 'per-lane spectrum settings overrides (composables/lane-settings-store.ts)',
  mixExcluded: 'voices excluded from the overall mix, stamped with the journal position (composables/lane-settings-store.ts)',
  waveform: 'the Tracks tab\'s display preferences (components/TracksPanel.vue)',
  viewTracks: 'the Tracks tab\'s spectrogram time/frequency window (components/TracksPanel.vue via composables/use-project-view-state.ts)',
  voiceState: 'voice colour / hidden / muted (composables/use-voice-state.ts; the server render reads it, server/server-module.ts)',
  panelLayout: 'the panel dock layout tree (composables/use-project-panel-layout.ts)',
  lintIgnores: 'lint diagnostics the owner hid (composables/lane-settings-store.ts)',
  laneSpectrumRange: 'per-lane manual spectrum bounds (composables/lane-settings-store.ts)',
  laneSpectrumWindow: 'per-lane seed of the automatic spectrum window (composables/lane-settings-store.ts)',
  graphLayout: 'drag-bar orders of blocks, channels and lane graphs (composables/use-graph-layout.ts)',
  ownView: 'the view keys the project has for itself, after a profile was applied to it alone (composables/file-view.ts)',
  overallGraphs: 'the overall wave/spectrum blocks folded and hidden (composables/use-overall-graphs.ts)',
} as const

export type ProjectSectionName = keyof typeof PROJECT_SECTIONS

/** The registered names, in the table's order. */
export const PROJECT_SECTION_NAMES = Object.keys(PROJECT_SECTIONS) as readonly ProjectSectionName[]

/**
 * The form of a component section's name: lowerCamelCase, and so never a '-' — the hyphen belongs to the
 * host's prefix (owner's decision 2026-10-16). A host-prefixed name never matches it.
 */
export const COMPONENT_SECTION_NAME = /^[a-z][a-zA-Z0-9]*$/
