// ui-profiles UIP2.1 (UIP-D3): the file of a view profile — its envelope: what kind of file it is, the version, the
// name and the time. Read by the page and by the server, so it knows nothing of the keys inside; which of them a
// profile may hold is decided by the page (`ui-profile.ts`).
import type { UiProfile, UiProfileRefusal } from '../protocol'

export const UI_PROFILE_KIND = 'gnaural-ui-profile'
export const UI_PROFILE_SCHEMA_VERSION = 1

export type UiProfileReading =
  | { readonly ok: true, readonly profile: UiProfile }
  | { readonly ok: false, readonly reason: UiProfileRefusal }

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

/** The name, the time and the string values; null — not that shape. Values of another type are dropped. */
export function checkUiProfileBody(aRaw: unknown): UiProfile | null {
  if (!isRecord(aRaw) || typeof aRaw.name !== 'string' || typeof aRaw.savedAt !== 'string' || !isRecord(aRaw.values)) return null
  const values = Object.fromEntries(Object.entries(aRaw.values).filter((aEntry): aEntry is [string, string] => typeof aEntry[1] === 'string'))
  return { name: aRaw.name, savedAt: aRaw.savedAt, values }
}

/** Read a profile file; a file of a newer program is refused, not half-read. */
export function parseUiProfileFile(aText: string): UiProfileReading {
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
  const profile = checkUiProfileBody(raw)
  return profile === null ? { ok: false, reason: 'not-a-profile' } : { ok: true, profile }
}
