// AH6.1 (audacity-hotkeys, AH-D4): Shift+S — solo the focused lane by muting every other one, as the
// owner defined it ("а кнопка solo должна просто замьютить все остальные треки, оставив текущий").
// Mute is the existing per-voice `muted` flag, so solo is a bulk mute — which is exactly why the
// pre-solo state has to be snapshotted: without it, turning solo off would silently erase mutes the
// user had set by hand.
//
// Pure and Vue-free so the patch arithmetic is unit-tested; TracksPanel owns the snapshot and the
// server round-trip.

export interface LaneVoiceIds {
  readonly id: number
  readonly voiceIds: readonly number[]
}

export interface VoiceMutePatch {
  readonly voiceId: number
  readonly muted: boolean
}

/**
 * Patches that solo `aFocusedLaneId`: its voices unmuted, every other visible lane's muted. Only
 * voices whose state actually changes are returned — the patch goes to the server and reloads the
 * schedule, so a no-op entry costs a real round-trip.
 *
 * A voice that appears in several lanes (lanes may share voices) resolves in favour of the focused
 * lane: being audible is the point of the command.
 */
export function soloMutePatches(
  aLanes: readonly LaneVoiceIds[],
  aFocusedLaneId: number,
  aIsMuted: (aVoiceId: number) => boolean,
): VoiceMutePatch[] {
  const focused = new Set<number>()
  for (const lane of aLanes) {
    if (lane.id === aFocusedLaneId) for (const voiceId of lane.voiceIds) focused.add(voiceId)
  }
  const target = new Map<number, boolean>()
  for (const lane of aLanes) {
    for (const voiceId of lane.voiceIds) {
      target.set(voiceId, focused.has(voiceId) ? false : (target.get(voiceId) ?? true))
    }
  }
  const patches: VoiceMutePatch[] = []
  for (const [voiceId, muted] of target) {
    if (aIsMuted(voiceId) !== muted) patches.push({ voiceId, muted })
  }
  return patches
}

/** Everything solo touched, as it was before — the snapshot taken when solo was switched on. */
export function restoreMutePatches(
  aSnapshot: ReadonlyMap<number, boolean>,
  aIsMuted: (aVoiceId: number) => boolean,
): VoiceMutePatch[] {
  const patches: VoiceMutePatch[] = []
  for (const [voiceId, muted] of aSnapshot) {
    if (aIsMuted(voiceId) !== muted) patches.push({ voiceId, muted })
  }
  return patches
}

/** The state to remember before soloing: every voice the command could touch. */
export function muteSnapshot(
  aLanes: readonly LaneVoiceIds[],
  aIsMuted: (aVoiceId: number) => boolean,
): Map<number, boolean> {
  const snapshot = new Map<number, boolean>()
  for (const lane of aLanes) {
    for (const voiceId of lane.voiceIds) snapshot.set(voiceId, aIsMuted(voiceId))
  }
  return snapshot
}
