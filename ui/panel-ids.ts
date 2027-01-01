// ui-profiles UIP1.3 (UIP-D1, UIP-D2): the closed list of the component's panels and what a view profile takes from
// each. A panel's state is asked for through `stores/panel-state.ts`, which accepts only an id listed here.
//
//   'all'    — mode, size, place and whether it is open;
//   'closed' — the same without «open»: a form that asks a person something is not opened by a profile (UIP-D2);
//   'layout' — only its cell in the dock: the tracks area is always open and docked, AudioPage pins it at every start.
import type { PanelWindowField } from '@panel/panel-fields'
import type { ViewKeyName } from './view-keys'

export type PanelProfilePart = 'all' | 'closed' | 'layout'

export const PANEL_PROFILE_PARTS = {
  tracks: 'layout',
  'file-open': 'closed',
  'track-list': 'all',
  'schedule-props': 'all',
  'point-inspector': 'all',
  'lane-spectrum-settings': 'all',
  'track-editor': 'all',
  'track-history': 'all',
  'undo-journal': 'all',
  'lint-problems': 'all',
  'project-name': 'closed',
  'project-new': 'closed',
  'voice-create': 'closed',
} as const satisfies Record<string, PanelProfilePart>

export type GnauralPanelId = keyof typeof PANEL_PROFILE_PARTS

export const GNAURAL_PANEL_IDS = Object.keys(PANEL_PROFILE_PARTS) as readonly GnauralPanelId[]

/**
 * PW1.2 (PW-D3): the file-open panel keeps four fields under the names it had before the panel framework, so values
 * saved then still work. They are classed in view-keys.ts; only its `prev-mode` has a name of the framework's.
 */
export const FILE_OPEN_OWN_KEYS = {
  mode: 'fs-browser-win-mode',
  'dock-size': 'fs-browser-dock-size',
  float: 'fs-browser-float',
  open: 'fs-browser-open',
} as const satisfies Partial<Record<PanelWindowField, ViewKeyName>>
