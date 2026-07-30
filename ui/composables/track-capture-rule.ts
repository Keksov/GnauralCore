// track-editor TE4.5 (TE-D10a): the selection rule of track capture, as a pure predicate.
//
// The owner's rule: a group selection of points is allowed either with every editor closed (it commits
// to the live model, as always) or entirely inside CAPTURED tracks (it commits to their staging). It may
// never mix the two, because one gesture cannot land in two journals at once.
//
// Vue-free so `bun test` can load it — and so the rule is verified rather than remembered.

/** The multi-selection key format used by the lane model: `${voiceId}:${pointIndex}`. */
export function voiceIdOfSelectionKey(key: string): number {
  return Number(key.split(':')[0])
}

/**
 * Would adding `incomingVoiceId` to this selection mix captured and uncaptured voices?
 * An empty selection never mixes, and with nothing captured the rule is inert.
 */
export function selectionWouldMixCapture(
  incomingVoiceId: number,
  currentKeys: Iterable<string>,
  capturedVoiceIds: ReadonlySet<number>,
): boolean {
  if (capturedVoiceIds.size === 0) return false
  const incomingCaptured = capturedVoiceIds.has(incomingVoiceId)
  for (const key of currentKeys) {
    if (capturedVoiceIds.has(voiceIdOfSelectionKey(key)) !== incomingCaptured) return true
  }
  return false
}
