// AH5.1 (audacity-hotkeys, AH-D5): the pure boundary rule for looped / region playback of a LOCAL
// wav/flac. Gnaural playback runs through the FPC cli over the websocket, and the protocol carries
// neither a loop nor a region message, so those two hotkeys stay inert there (AH-D5).

export interface PlayRegion {
  readonly startSec: number
  readonly endSec: number
  readonly loop: boolean
}

export type PlayRegionAction = 'none' | 'wrap' | 'stop'

/**
 * A tolerance, not a fudge: the watcher runs on requestAnimationFrame (~16 ms), and HTMLAudioElement
 * advances currentTime continuously, so the tick that notices the end is already a frame past it.
 * Half a frame of slack keeps a loop from overshooting audibly without ever firing early.
 */
const BOUNDARY_EPSILON_SEC = 0.008

export function playRegionAction(
  aRegion: PlayRegion | null,
  aCurrentSec: number,
): PlayRegionAction {
  if (aRegion === null) return 'none'
  if (aCurrentSec < aRegion.endSec - BOUNDARY_EPSILON_SEC) return 'none'
  return aRegion.loop ? 'wrap' : 'stop'
}

/**
 * A seek OUT of the region abandons it — the user asked to be somewhere else, and silently yanking
 * them back at the next frame would be indistinguishable from a bug. A seek inside keeps it.
 */
export function regionSurvivesSeek(aRegion: PlayRegion | null, aSeekSec: number): boolean {
  if (aRegion === null) return false
  return aSeekSec >= aRegion.startSec - BOUNDARY_EPSILON_SEC
    && aSeekSec <= aRegion.endSec + BOUNDARY_EPSILON_SEC
}
