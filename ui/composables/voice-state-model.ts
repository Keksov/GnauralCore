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

/** new-project NP2.7 (NP-D24): one live-mute order for the RUNNING engine — the voice addressed
 *  BOTH ways. Same shape as `AudioVoiceMuteItem` in protocol.ts, which the server parses. */
export interface LiveVoiceMuteItem {
  readonly voiceIndex: number
  readonly voiceId: number
  readonly muted: boolean
}

/**
 * new-project NP2.7 (NP-D24): the mute orders a batch of voice-state patches owes the RUNNING engine.
 *
 * WHY BOTH ADDRESSES. The index is counted here, in the dump of the FILE — and the engine plays the
 * schedule it LOADED. Saving while it plays does not reload it, so after a voice is deleted
 * mid-playback (NP5.2) the two compositions differ and the same index means different voices on the
 * two sides. `voiceId` is therefore what the server resolves against the loaded composition;
 * `voiceIndex` rides along as the fallback for a server that predates NP2.7 and for the case where
 * the engine has loaded nothing to resolve against.
 *
 * WHY A PURE FUNCTION rather than three lines inside AudioPage. The component cannot be booted under
 * `bun test` (GnauralCore's devDependencies carry vue and pinia, not Quasar), so a rule left there is
 * a rule with no lock — and this one is precisely an ADDRESSING rule, the kind that fails silently:
 * a wrong index mutes the wrong voice and nothing reports an error. The IO (the POST itself) stays in
 * the component.
 *
 * Semantics carried over verbatim from the block this replaces: only patches that speak about `muted`
 * produce an order, and a voice the dump does not know is dropped — an index of -1 would be refused
 * by the server for the WHOLE batch (`voiceIndex: int >= 0`), taking its healthy siblings with it.
 */
export function liveVoiceMuteItems(
  voices: readonly { readonly id: number }[],
  patches: readonly VoiceStatePatch[],
): LiveVoiceMuteItem[] {
  const items: LiveVoiceMuteItem[] = []
  for (const patch of patches) {
    if (patch.muted === undefined) {
      continue
    }
    const voiceIndex = voices.findIndex((voice) => voice.id === patch.voiceId)
    if (voiceIndex < 0) {
      continue
    }
    items.push({ voiceIndex, voiceId: patch.voiceId, muted: patch.muted === true })
  }
  return items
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
