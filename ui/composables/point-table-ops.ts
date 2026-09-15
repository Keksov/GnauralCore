// track-editor TE3.4 (owner p. 15/16, TE-D8/TE-D9): the Excel-style row operations of the point
// table — Copy / Paste (Clone) / Delete / Insert / Append.
//
// Everything here is a PURE transform of a voice's point list, so both commit adapters can share it:
// the group-edit host applies the result to the live model, the track editor to its staging copy, and
// both do it with the model's own replaceVoicePoints (one transaction → one journal step). Being pure
// also means the semantics below are unit-tested instead of argued about.
//
// TE-D8: Delete and Paste offer a TAIL MODE — keep the following points where they are ('in-place')
// or close/open the gap by shifting the tail ('ripple'). Insert and Append are always in-place.
import { newPointId, type GTrackPoint } from './gtrack-model'

/** What happens to the points AFTER the affected span (TE-D8). */
export type TailMode = 'in-place' | 'ripple'

/** A copied block: values plus each point's offset from the block start (TE-D9). */
export interface ClipboardPoint {
  readonly dtSec: number
  readonly baseFreq: number
  readonly beatFreqHalf: number
  readonly volL: number
  readonly volR: number
}

const sortedUnique = (indices: readonly number[]): number[] => [...new Set(indices)].sort((a, b) => a - b)

/** Contiguous runs of the selection, ascending — ripple closes/opens the gap of each run. */
function runsOf(indices: readonly number[]): number[][] {
  const runs: number[][] = []
  for (const index of sortedUnique(indices)) {
    const last = runs[runs.length - 1]
    if (last !== undefined && index === last[last.length - 1]! + 1) last.push(index)
    else runs.push([index])
  }
  return runs
}

/**
 * TE-D9: copy the selected points as a block whose times are RELATIVE to the block start, so a paste
 * can land it anywhere. Model units (half-beat) — the clipboard never crosses the display convention.
 */
export function copyPoints(points: readonly GTrackPoint[], indices: readonly number[]): ClipboardPoint[] {
  const picked = sortedUnique(indices).map((i) => points[i]).filter((p): p is GTrackPoint => p !== undefined)
  if (picked.length === 0) return []
  const origin = picked[0]!.timeSec
  return picked.map((p) => ({
    dtSec: p.timeSec - origin,
    baseFreq: p.baseFreq,
    beatFreqHalf: p.beatFreqHalf,
    volL: p.volL,
    volR: p.volR,
  }))
}

/**
 * Delete the selected rows.
 *
 * 'in-place' just drops them — every remaining point keeps its time (the model's own removePoint
 * semantics). 'ripple' additionally pulls the tail earlier by the time the deleted run OCCUPIED: from
 * the first deleted point up to the next surviving one. So deleting one point of 0,10,20,30 gives
 * 0,10,20 — the tail slides back by the 10 s that point took. A run touching either end has no such
 * span (nothing brackets it) and degrades to in-place.
 *
 * Shifts are accumulated against the ORIGINAL times and applied once, so the result does not depend
 * on the order the runs are processed in.
 *
 * new-project NP-D7 (owner п. 7): there is no floor on what may survive — the table may empty a voice
 * completely, exactly as the model's own removePoint has since GT10.33 and as replaceVoicePoints now
 * accepts. Undo is the safety net here as it is there. The only null left is "nothing was selected",
 * which is a no-op rather than a refusal (the caller must not commit it).
 */
export function deletePoints(
  points: readonly GTrackPoint[],
  indices: readonly number[],
  mode: TailMode,
): GTrackPoint[] | null {
  const drop = new Set(sortedUnique(indices).filter((i) => i >= 0 && i < points.length))
  if (drop.size === 0) return null

  const keptIndices = points.map((_, i) => i).filter((i) => !drop.has(i))
  if (mode === 'in-place') return keptIndices.map((i) => ({ ...points[i]! }))

  const shiftByIndex = new Map<number, number>(keptIndices.map((i) => [i, 0]))
  for (const run of runsOf([...drop])) {
    const first = points[run[0]!]!
    const before = points[run[0]! - 1]
    const after = points[run[run.length - 1]! + 1]
    if (before === undefined || after === undefined) continue
    const shift = after.timeSec - first.timeSec
    if (shift <= 0) continue
    for (const i of keptIndices) {
      if (points[i]!.timeSec >= after.timeSec) shiftByIndex.set(i, shiftByIndex.get(i)! + shift)
    }
  }
  return keptIndices.map((i) => ({
    ...points[i]!,
    timeSec: Math.max(0, points[i]!.timeSec - shiftByIndex.get(i)!),
  }))
}

/**
 * Insert a point INSIDE the segment that starts at `index` — interpolated at its midpoint, like the
 * model's own insertPoint. Always in-place: the segment is split, no other point moves. Returns null
 * when `index` is the last point (no segment to split).
 */
export function insertAfter(points: readonly GTrackPoint[], index: number): GTrackPoint[] | null {
  const a = points[index]
  const b = points[index + 1]
  if (a === undefined || b === undefined) return null
  if (b.timeSec <= a.timeSec) return null // degenerate segment: nothing strictly inside it
  const mid: GTrackPoint = {
    id: newPointId(),
    timeSec: (a.timeSec + b.timeSec) / 2,
    baseFreq: (a.baseFreq + b.baseFreq) / 2,
    beatFreqHalf: (a.beatFreqHalf + b.beatFreqHalf) / 2,
    volL: (a.volL + b.volL) / 2,
    volR: (a.volR + b.volR) / 2,
  }
  const next = points.map((p) => ({ ...p }))
  next.splice(index + 1, 0, mid)
  return next
}

/**
 * Append a point after the last one, `gapSec` later, repeating the last point's values (nothing to
 * interpolate past the end). Always in-place — it only extends the tail.
 *
 * An EMPTY list still returns null, and deliberately so: the values of a first point cannot be
 * copied from a predecessor that does not exist, and this module invents no numbers of its own
 * (NP-D16 — the owner's defaults land in NP3.1, and NP-D15 replaces `gapSec` with the step rule in
 * NP6.1; both arrive through the caller). The empty-voice case is served by the MODEL's
 * appendPoint(voiceId, 0, values), where the caller supplies them — see NP-D7.
 */
export function appendPoint(points: readonly GTrackPoint[], gapSec: number): GTrackPoint[] | null {
  const last = points[points.length - 1]
  if (last === undefined) return null
  const gap = Number.isFinite(gapSec) && gapSec > 0 ? gapSec : 1
  return [...points.map((p) => ({ ...p })), { ...last, id: newPointId(), timeSec: last.timeSec + gap }]
}

/**
 * TE-D9: paste a copied block so its START lands on the time of the row it is dropped on.
 *
 * 'ripple' opens room: that row and everything after it move later by the block's span, and the block
 * goes in ahead of them — so the block's last point and the pushed row share one instant (a
 * zero-length segment, which the format allows).
 * 'in-place' moves nothing: the block is squeezed into the free time before the next existing point,
 * compressed if it does not fit. Never reordered — TE-D7's ordering invariant holds for pastes too.
 *
 * Clone semantics: nothing is overwritten, the block is inserted. The result is built in order rather
 * than sorted, so it does not lean on sort stability for the coincident instants.
 * Returns null when there is nothing to paste or the anchor row does not exist.
 */
export function pasteAt(
  points: readonly GTrackPoint[],
  index: number,
  block: readonly ClipboardPoint[],
  mode: TailMode,
): GTrackPoint[] | null {
  const anchor = points[index]
  if (anchor === undefined || block.length === 0) return null
  const span = block[block.length - 1]!.dtSec - block[0]!.dtSec
  const startSec = anchor.timeSec

  const out = points.map((p) => ({ ...p }))
  let scale = 1
  if (mode === 'ripple') {
    if (span > 0) {
      for (const p of out) {
        if (p.timeSec >= startSec) p.timeSec += span
      }
    }
  } else if (span > 0) {
    const next = points[index + 1]
    const room = next === undefined ? Number.POSITIVE_INFINITY : next.timeSec - startSec
    if (room <= 0) scale = 0
    else if (span > room) scale = room / span
  }

  const pasted: GTrackPoint[] = block.map((b) => ({
    id: newPointId(),
    timeSec: startSec + (b.dtSec - block[0]!.dtSec) * scale,
    baseFreq: b.baseFreq,
    beatFreqHalf: b.beatFreqHalf,
    volL: b.volL,
    volR: b.volR,
  }))

  // ripple: the anchor has moved away, so the block takes its place BEFORE it.
  // in-place: the anchor keeps its time, so the block follows it.
  out.splice(mode === 'ripple' ? index : index + 1, 0, ...pasted)
  return out
}
