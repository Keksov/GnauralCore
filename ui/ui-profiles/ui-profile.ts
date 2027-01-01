// ui-profiles UIP1.4 (UIP-D2, UIP-D3, UIP-D8): a view profile as a document — collect, write, read, and lay out over
// the view in force. Pure: the values come from the caller and go back to the caller; nothing here reads the
// browser's storage or the page.
//
// A value is the string the key holds in the storage, so what the editor reads back is byte for byte what it wrote,
// and every reader's own validation still stands between a hand-edited file and the editor. A key that was never
// written is absent from the file: the program's default is in force.
import { deserializeLayout, listPanelIds, removePanel, serializeLayout } from '../../../HostKitCore/ui/panel/layout-model'
import { PANEL_LAYOUT_NAME } from '../../../HostKitCore/ui/panel/panel-fields'
import {
  mergeStoredUserPresets,
  settingsEqual,
  SPECTROGRAM_PRESETS,
  type SpectrogramUserPreset,
} from '../composables/spectrogram-settings'
import { GNAURAL_PANEL_IDS, PANEL_PROFILE_PARTS } from '../panel-ids'
import type { ViewKeyName } from '../view-keys'
import { PROFILE_KEY_NAMES, profilePanelFieldName } from './profile-keys'

export const UI_PROFILE_KIND = 'gnaural-ui-profile'
export const UI_PROFILE_SCHEMA_VERSION = 1

const PRESETS_NAME = 'spectrogram-user-presets' satisfies ViewKeyName
const ACTIVE_PRESET_NAME = 'spectrogram-active-preset' satisfies ViewKeyName

/** Key name without the host's prefix → the stored string. Only names of PROFILE_KEY_NAMES. */
export type UiProfileValues = Readonly<Record<string, string>>

export interface UiProfile {
  readonly name: string
  /** ISO time of saving. */
  readonly savedAt: string
  readonly values: UiProfileValues
}

export type UiProfileReading =
  | { readonly ok: true, readonly profile: UiProfile }
  | { readonly ok: false, readonly reason: 'not-a-profile' | 'newer-version' }

/** Keep what a profile may hold, in the form in which it makes sense on another computer. */
function cleanValues(aValueOf: (aName: string) => unknown): UiProfileValues {
  const values: Record<string, string> = {}
  for (const name of PROFILE_KEY_NAMES) {
    const value = aValueOf(name)
    if (typeof value === 'string') values[name] = value
  }
  // UIP-D2: a detached panel is written where it stood in the window — a profile opens no windows.
  for (const id of GNAURAL_PANEL_IDS) {
    if (PANEL_PROFILE_PARTS[id] === 'layout') continue
    const mode = profilePanelFieldName(id, 'mode')
    if (values[mode] !== 'detached') continue
    values[mode] = values[profilePanelFieldName(id, 'prev-mode')] === 'docked' ? 'docked' : 'floating'
  }
  const layout = values[PANEL_LAYOUT_NAME]
  if (layout !== undefined) {
    const known: readonly string[] = GNAURAL_PANEL_IDS
    let tree = deserializeLayout(layout)
    if (tree === null) {
      delete values[PANEL_LAYOUT_NAME]
    } else {
      // A cell of a panel this program does not have would stand empty: nobody draws it.
      for (const id of listPanelIds(tree)) if (!known.includes(id)) tree = removePanel(tree, id)
      values[PANEL_LAYOUT_NAME] = serializeLayout(tree)
    }
  }
  return values
}

/** What is in force now, as a profile's values. `aValueOf` answers with the live value where the storage lags (UIP-D3). */
export function collectUiProfileValues(aValueOf: (aName: string) => string | null): UiProfileValues {
  return cleanValues(aValueOf)
}

export function serializeUiProfile(aProfile: UiProfile): string {
  return `${JSON.stringify({
    kind: UI_PROFILE_KIND,
    schemaVersion: UI_PROFILE_SCHEMA_VERSION,
    name: aProfile.name,
    savedAt: aProfile.savedAt,
    values: aProfile.values,
  }, null, 2)}\n`
}

const isRecord = (aValue: unknown): aValue is Record<string, unknown> =>
  typeof aValue === 'object' && aValue !== null && !Array.isArray(aValue)

/** Read a profile file. Names it may not hold are dropped; a file of a newer program is refused, not half-read. */
export function parseUiProfile(aText: string): UiProfileReading {
  let raw: unknown
  try {
    raw = JSON.parse(aText.replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, reason: 'not-a-profile' }
  }
  if (!isRecord(raw) || raw.kind !== UI_PROFILE_KIND) return { ok: false, reason: 'not-a-profile' }
  const version = raw.schemaVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { ok: false, reason: 'not-a-profile' }
  if (version > UI_PROFILE_SCHEMA_VERSION) return { ok: false, reason: 'newer-version' }
  const { name, savedAt, values } = raw
  if (typeof name !== 'string' || typeof savedAt !== 'string' || !isRecord(values)) return { ok: false, reason: 'not-a-profile' }
  return {
    ok: true,
    profile: { name, savedAt, values: cleanValues((aName) => Object.hasOwn(values, aName) ? values[aName] : undefined) },
  }
}

function readPresets(aRaw: string | null | undefined): SpectrogramUserPreset[] {
  if (aRaw === null || aRaw === undefined) return []
  try {
    return mergeStoredUserPresets(JSON.parse(aRaw) as unknown)
  } catch {
    return []
  }
}

/**
 * UIP-D8: the profile's spectrum presets are added to the person's own, none of which is lost or changed. One with the
 * same name and settings is not added twice; one whose id is taken by another preset gets a new id. The active preset
 * follows its preset; an active id that points at nothing becomes none.
 */
export function mergeSpectrogramPresets(
  aOwn: readonly SpectrogramUserPreset[],
  aIncoming: readonly SpectrogramUserPreset[],
  aIncomingActiveId: string | null,
  aNewId: () => string,
): { readonly presets: readonly SpectrogramUserPreset[], readonly activeId: string | null } {
  const presets = [...aOwn]
  const builtin = new Set<string>(SPECTROGRAM_PRESETS.map((aPreset) => aPreset.name))
  const taken = new Set<string>([...builtin, ...aOwn.map((aPreset) => aPreset.id)])
  const idOf = new Map<string, string>()
  for (const preset of aIncoming) {
    const same = presets.find((p) => p.name === preset.name && settingsEqual(p.settings, preset.settings))
    let id = same?.id ?? preset.id
    if (same === undefined) {
      while (taken.has(id)) id = aNewId()
      taken.add(id)
      presets.push({ ...preset, id })
    }
    if (!idOf.has(preset.id)) idOf.set(preset.id, id)
  }
  if (aIncomingActiveId === null) return { presets, activeId: null }
  return { presets, activeId: builtin.has(aIncomingActiveId) ? aIncomingActiveId : idOf.get(aIncomingActiveId) ?? null }
}

/**
 * What to write so that the profile becomes the view in force: every name a profile may hold, with its string, or null
 * — remove the key, the program's default is in force. `aOwnPresets` is the person's stored preset list.
 */
export function layOutUiProfile(
  aValues: UiProfileValues,
  aOwnPresets: string | null,
  aNewId: () => string,
): ReadonlyMap<string, string | null> {
  const plan = new Map<string, string | null>(PROFILE_KEY_NAMES.map((aName) => [aName, aValues[aName] ?? null]))
  const merged = mergeSpectrogramPresets(
    readPresets(aOwnPresets), readPresets(aValues[PRESETS_NAME]), aValues[ACTIVE_PRESET_NAME] ?? null, aNewId,
  )
  plan.set(PRESETS_NAME, merged.presets.length === 0 ? null : JSON.stringify(merged.presets))
  plan.set(ACTIVE_PRESET_NAME, merged.activeId)
  return plan
}
