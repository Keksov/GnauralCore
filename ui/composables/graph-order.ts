// graph-dragbars GD1.1 (GD-D2) — the pure ordering model behind the per-graph drag bars.
//
// Three lists share ONE primitive (resolveOrder + swapInOrder), so the reorder gesture behaves
// identically wherever it is used:
//   * blocks   — the vertical sequence of the tracks stack: gtrack lanes and the two overall
//                stacks («Общая волна», «Общий спектр»), which the owner may interleave freely;
//   * graphs   — inside one gtrack lane: its schedule curves and its solo wave/spectrum sub-lanes,
//                also freely mixable (owner 2026-09-04, «Всё свободно»);
//   * channels — inside an overall stack: the L/R graphs (the old SF28.3 trackOrder).
//
// Kept out of the .vue components so the ordering rules are unit-testable — the components only
// map the resolved ids back to markup.

import { GTRACK_MODES, type GTrackMode } from './gtrack-render'

// --- ids -------------------------------------------------------------------

/** A top-level block of the tracks stack. */
export type BlockId = string
export const OVERALL_WAVE_BLOCK = 'overall-wave'
export const OVERALL_SPECTRUM_BLOCK = 'overall-spectrum'
/** pcm-viz PCV3.2 (PCV-D10): the third overall stack, the PCM «Партитура» — present only when the schedule has a PCM voice. */
export const OVERALL_SCORE_BLOCK = 'overall-score'
/** pcm-viz PCV3.4 (PCV-D11): the fourth overall stack, «Громкость по голосам» — same presence rule as the score. */
export const OVERALL_VOICE_LEVELS_BLOCK = 'overall-voice-levels'
/** pcm-viz PCV3.5 (PCV-D12): the fifth overall stack, «Стерео-карта» — same presence rule as the score. */
export const OVERALL_STEREO_MAP_BLOCK = 'overall-stereo-map'

export function laneBlockId(laneId: number): BlockId {
  return `lane:${laneId}`
}
/** The lane id inside a `lane:<id>` block id, or null for the two overall stacks.
 *  Digits are matched explicitly: `Number('')` is 0 and `Number('0x10')` is 16, so a bare `lane:`
 *  or a junk suffix would otherwise resolve to a real lane. */
const LANE_BLOCK_RE = /^lane:(\d+)$/
export function blockLaneId(id: BlockId): number | null {
  const m = LANE_BLOCK_RE.exec(id)
  return m === null ? null : Number(m[1])
}

/** A graph inside a gtrack lane: one schedule curve per mode, plus the solo audio sub-lanes. */
export type LaneGraphId = string
export const LANE_GRAPH_WAVE = 'wave'
export const LANE_GRAPH_SPECTRUM = 'spectrum'

export function modeGraphId(mode: GTrackMode): LaneGraphId {
  return `mode:${mode}`
}
/** The display mode inside a `mode:<mode>` graph id, or null for the audio sub-lanes. */
export function graphModeOf(id: LaneGraphId): GTrackMode | null {
  if (!id.startsWith('mode:')) return null
  const m = id.slice(5)
  return (GTRACK_MODES as readonly string[]).includes(m) ? (m as GTrackMode) : null
}

/** The canonical (pre-drag) order of a lane's graphs: curves in GTRACK_MODES order, then the solo
 *  wave, then the solo spectrum — exactly what the template rendered before GD2.1. */
export const CANONICAL_LANE_GRAPHS: readonly LaneGraphId[] = [
  ...GTRACK_MODES.map(modeGraphId),
  LANE_GRAPH_WAVE,
  LANE_GRAPH_SPECTRUM,
]

// --- the primitive ---------------------------------------------------------

/**
 * Project a STORED order onto the ids actually on screen right now.
 *
 * `canonical` is the default order of what exists (its own order matters only for ids the stored
 * list has never seen); `stored` is what the owner dragged into place, possibly stale — it may name
 * ids that are gone (a removed lane, an unchecked mode, a mono file with no R channel) and may miss
 * ids that appeared since (a newly ticked mode). Rules:
 *
 *   * ids present in BOTH keep the stored relative order — the drag is what the owner sees;
 *   * ids only in `stored` are dropped (nothing to render);
 *   * ids only in `canonical` are inserted next to their canonical neighbour rather than appended,
 *     so ticking «Громкость» on a lane whose graphs were never dragged puts the curve where it
 *     always was, not at the bottom under the spectrum;
 *   * duplicates in `stored` are collapsed to their first occurrence.
 *
 * A swap writes back the RESOLVED order (see swapInOrder's callers), so a stored list never keeps
 * remembered positions for ids that are currently hidden — an id that comes back is placed by the
 * canonical-neighbour rule above.
 */
export function resolveOrder<T>(canonical: readonly T[], stored: readonly T[] | undefined): T[] {
  const present = new Set(canonical)
  const out: T[] = []
  const kept = new Set<T>()
  for (const id of stored ?? []) {
    if (present.has(id) && !kept.has(id)) {
      kept.add(id)
      out.push(id)
    }
  }
  // Walk the canonical list carrying an insertion cursor: a missing id lands right after the
  // canonical predecessor that IS on screen, which is what "next to its neighbour" means.
  let cursor = 0
  for (const id of canonical) {
    if (kept.has(id)) {
      cursor = out.indexOf(id) + 1
    } else {
      out.splice(cursor, 0, id)
      cursor += 1
    }
  }
  return out
}

/**
 * Swap two ids — the swap-through step of a reorder drag (SI1.1's gesture, generalized): as the
 * pointer crosses another element the two exchange places, so a slow drag walks the item through
 * the list. Returns null when nothing moves (unknown id, or the same id twice), which is how the
 * caller knows not to persist a no-op.
 */
export function swapInOrder<T>(order: readonly T[], dragId: T, targetId: T): T[] | null {
  const i = order.indexOf(dragId)
  const j = order.indexOf(targetId)
  if (i < 0 || j < 0 || i === j) return null
  const out = order.slice()
  out[i] = order[j]!
  out[j] = order[i]!
  return out
}

/**
 * Write a new VISIBLE order back onto the full lane list (GD-D10).
 *
 * The block list covers only what is on screen, but `lanes` also holds hidden lanes, and its order
 * still drives everything that is not rendering (the hidden-lanes list, the "which lane is next"
 * hand-off after a removal). Visible lanes are rewritten into the slots they already occupy, so a
 * hidden lane keeps its absolute position and never gets dragged along by a reorder it was not part
 * of. Ids in `nextVisible` that are not in `all` are ignored; a `nextVisible` that is not a
 * permutation of the visible subset leaves the list untouched.
 */
export function projectVisibleOrder(
  all: readonly number[],
  visible: readonly number[],
  nextVisible: readonly number[],
): number[] {
  const visibleSet = new Set(visible)
  const slots: number[] = []
  for (let i = 0; i < all.length; i += 1) if (visibleSet.has(all[i]!)) slots.push(i)
  if (nextVisible.length !== slots.length) return all.slice()
  for (const id of nextVisible) if (!visibleSet.has(id)) return all.slice()
  if (new Set(nextVisible).size !== nextVisible.length) return all.slice()
  const out = all.slice()
  for (let k = 0; k < slots.length; k += 1) out[slots[k]!] = nextVisible[k]!
  return out
}

// --- sanitizers (stored JSON is junk-tolerant, like every other restored section) --------------

/** A stored list of string ids; undefined when the value is absent or not a list of strings. */
export function sanitizeIdList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v.filter((x): x is string => typeof x === 'string')
  return out.length > 0 ? out : undefined
}

/** A stored list of channel numbers (0/1); undefined when absent or not a list of integers. */
export function sanitizeChannelList(v: unknown): number[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0)
  return out.length > 0 ? out : undefined
}
