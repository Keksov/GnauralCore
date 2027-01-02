// ui-profiles UIP1.3 (UIP-D1): the names a view profile may contain — everything of the class 'view', without the
// host's prefix. Collected from the classed lists, never written out: a new name of the look is in the profile as
// soon as it is classed. `profile-keys.test.ts` holds the whole list, so such a change is seen in review.
// The kit is imported by a relative path: `bun test` of this repo knows no host alias.
import { PANEL_FIELD_CLASSES, PANEL_LAYOUT_NAME, panelFieldName, type PanelWindowField } from '../../../HostKitCore/ui/panel/panel-fields'

import { FILE_OPEN_OWN_KEYS, GNAURAL_PANEL_IDS, PANEL_PROFILE_PARTS, type GnauralPanelId } from '../panel-ids'
import {
  MAIN_UNDO_JOURNAL_SOURCE_ID,
  UNDO_JOURNAL_SOURCE_IDS,
  UNDO_JOURNAL_VIEW_SETTINGS,
  VIEW_KEY_CLASSES,
  VIEW_KEY_NAMES,
  type ViewKeyName,
} from '../view-keys'

const FIELDS = (Object.keys(PANEL_FIELD_CLASSES) as (keyof typeof PANEL_FIELD_CLASSES)[])
  .filter((aField): aField is PanelWindowField => PANEL_FIELD_CLASSES[aField] === 'view')

/** The name under which a panel keeps a field of its state, without the host's prefix. */
export function profilePanelFieldName(aId: GnauralPanelId, aField: PanelWindowField): string {
  const own: Partial<Record<PanelWindowField, string>> = aId === 'file-open' ? FILE_OPEN_OWN_KEYS : {}
  return own[aField] ?? panelFieldName(aId, aField)
}

/** The fields of a panel the profile takes, as names; the file-open panel's own names are among VIEW_KEY_NAMES. */
function panelNames(aId: GnauralPanelId): string[] {
  const part = PANEL_PROFILE_PARTS[aId]
  if (part === 'layout') return []
  return FIELDS
    .filter((aField) => part === 'all' || aField !== 'open')
    .filter((aField) => aId !== 'file-open' || !(aField in FILE_OPEN_OWN_KEYS))
    .map((aField) => panelFieldName(aId, aField))
}

const PANEL_NAMES: readonly string[] = GNAURAL_PANEL_IDS.flatMap(panelNames)

export const PROFILE_KEY_NAMES: readonly string[] = [
  ...VIEW_KEY_NAMES.filter((aName) => VIEW_KEY_CLASSES[aName] === 'view'),
  ...UNDO_JOURNAL_SOURCE_IDS.flatMap((aId) =>
    UNDO_JOURNAL_VIEW_SETTINGS.map((aSetting) => aId === MAIN_UNDO_JOURNAL_SOURCE_ID ? aSetting : `${aSetting}-${aId}`)),
  PANEL_LAYOUT_NAME,
  ...PANEL_NAMES,
]

/** UIP-D15: a project's own view is a part of the profile — the editor without the spectrum, the file list and the journals. */
const OWN_EDITOR_NAMES = [
  'tracks-waveform', 'tracks-overall-folded', 'tracks-spectrogram-track-heights', 'tracks-waveform-track-heights',
  'tracks-track-layout', 'tracks-minimap-hidden',
] as const satisfies readonly ViewKeyName[]

/** The names a project may have for itself (`ownView`); every other name is common to all files, whatever is applied to one. */
export const OWN_VIEW_NAMES: ReadonlySet<string> = new Set([
  ...OWN_EDITOR_NAMES,
  PANEL_LAYOUT_NAME,
  ...PANEL_NAMES,
  ...Object.values(FILE_OPEN_OWN_KEYS).filter((aName) => VIEW_KEY_CLASSES[aName] === 'view'),
])

/** The names that hold a panel's mode: «detached» is never kept in a project (UIP-D15). */
export const PANEL_MODE_NAMES: ReadonlySet<string> = new Set(GNAURAL_PANEL_IDS.map((aId) => profilePanelFieldName(aId, 'mode')))
