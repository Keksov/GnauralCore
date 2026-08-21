// project-store PR2.4 (PR-D11, owner req 9): the PURE half of the voiceState section — merge/seed/
// patch logic with no Vue or transport imports, so it unit-tests under `bun test` from the repo
// root (use-project pulls in vue, which the GnauralCore runner cannot resolve). The IO wrappers
// live in use-voice-state.ts.
import type { GnauralScheduleData } from '@protocol'

export const VOICE_STATE_SECTION = 'voiceState'

export interface VoiceStateEntry {
  readonly color?: string | null
  readonly hidden?: boolean
  readonly muted?: boolean
}

export type VoiceStateSection = Record<string, VoiceStateEntry>

export interface VoiceStatePatch {
  readonly voiceId: number
  readonly color?: string
  readonly hidden?: boolean
  readonly muted?: boolean
}

const isEntry = (value: unknown): value is VoiceStateEntry => value !== null && typeof value === 'object'

// voice-state-in-dump VSD2.1 (F-0037, QA-I44, VSD-D6): the OVERLAY used to live here
// (mergeVoiceStateIntoSchedule) and is gone. It never actually ran — the guard that installed its
// result compared the object put into a deep `ref` with the reactive proxy read back out, which is
// false always — so the section was invisible to every reader while its unit tests stayed green.
// The rule now lives ONCE, on the server: MindWaveCore/server/project-voice-state.ts
// (applyVoiceStateToDump), applied by dumpGnauralSchedule to every dump the UI reads. Two agreed
// implementations would be second-best (VSD-D6); a dead one is worse than either.
//
// What stays here is what the server does NOT do: the first-open migration seed below, and the
// patch merge the UI writes back into the section.

/** First-open migration seed: capture the file's current values as the project's own. */
export function seedVoiceStateFromSchedule(data: GnauralScheduleData): VoiceStateSection {
  const section: VoiceStateSection = {}
  for (const voice of data.voices) {
    section[String(voice.id)] = { color: voice.color, hidden: voice.hidden, muted: voice.muted }
  }
  return section
}

/** Merge UI patches into a section value (immutably). */
export function mergeVoiceStatePatchesInto(base: VoiceStateSection, patches: readonly VoiceStatePatch[]): VoiceStateSection {
  const next: VoiceStateSection = { ...base }
  for (const patch of patches) {
    const key = String(patch.voiceId)
    const previous = isEntry(next[key]) ? next[key] : {}
    next[key] = {
      ...previous,
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
      ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
    }
  }
  return next
}
