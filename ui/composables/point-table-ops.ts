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
import { samDepthBetween, samDepthPart } from './sam-depth'

/** What happens to the points AFTER the affected span (TE-D8). */
export type TailMode = 'in-place' | 'ripple'

/** A copied block: values plus each point's offset from the block start (TE-D9). */
export interface ClipboardPoint {
  readonly dtSec: number
  readonly baseFreq: number
  readonly beatFreqHalf: number
  readonly volL: number
  readonly volR: number
  /** sam-voice: present when the copied point had a depth (SAM-D7). */
  readonly samDepth?: number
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
    ...samDepthPart(p.samDepth),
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
 *
 * zero-anchor-chunks ZAC-D2 (owner 2026-11-24): when the FIRST point is among the deleted rows, the
 * first survivor moves to 0 s with its own values — in both modes (a run touching the start has no
 * span to ripple), exactly as the model's removePoint(0) does. The file has no place for a first point
 * anywhere but 0 (see gtrack-model assertFirstPointAtZero).
 */
export function deletePoints(
  points: readonly GTrackPoint[],
  indices: readonly number[],
  mode: TailMode,
): GTrackPoint[] | null {
  const drop = new Set(sortedUnique(indices).filter((i) => i >= 0 && i < points.length))
  if (drop.size === 0) return null
  const result = deletePointsShifted(points, drop, mode)
  if (drop.has(0) && result.length > 0) result[0] = { ...result[0]!, timeSec: 0 }
  return result
}

/** deletePoints' tail-mode transform proper (TE-D8): survivors and their ripple shifts. */
function deletePointsShifted(points: readonly GTrackPoint[], drop: ReadonlySet<number>, mode: TailMode): GTrackPoint[] {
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
    ...samDepthPart(samDepthBetween(a.samDepth, b.samDepth, 0.5)),
  }
  const next = points.map((p) => ({ ...p }))
  next.splice(index + 1, 0, mid)
  return next
}

/**
 * new-project NP-D15/NP-D16 (NP6.1): what the step rule cannot read off the points themselves. The
 * owner's «Новый проект» defaults (`stores/new-project-defaults.ts`, NP3.1) and nothing else — this
 * module still invents no numbers, it is simply handed them now.
 *
 * `durationSec` is not «a gap chosen for the rule»: it is the very field whose declared role is the
 * time of a voice's SECOND point, the first standing at 0 (`noname-template.ts:37-38`) — that is,
 * the interval a voice which has never had two points has never had either.
 *
 * MODEL UNITS, like `ClipboardPoint` above: `beatFreqHalf` is the half-beat the model stores, so
 * the display convention (GT-D6: the full beat) is halved by whoever reads the store and never
 * crosses into here. Second copies of that division are called out where they live.
 */
export interface NewPointDefaults {
  readonly durationSec: number
  readonly baseFreq: number
  readonly beatFreqHalf: number
  readonly volL: number
  readonly volR: number
}

/** The new point set plus WHERE the added point landed, so the caller can move the focus onto it
 *  instead of recomputing the position by a second rule of its own. */
export interface AddedPoint {
  readonly points: GTrackPoint[]
  readonly index: number
}

/**
 * new-project NP-D15 — «Добавить после»: THE step rule, ONE for every entry into that gesture (the
 * inspector's button, the point table's Append, the «Точка» menu command and the track editor's
 * staging copy of the same table). Whoever asks, the time and the values are decided here.
 *
 * `index` names the point to add AFTER. Anything that does not address a point WITH A RIGHT
 * NEIGHBOUR — `null`, a negative index, the last point, an index past the end — means «after the
 * last one». That is exactly what the table's Append asks for, and saying it in one sentence is
 * what keeps it from becoming a second rule.
 *
 *   * INSIDE a segment — the interpolated midpoint, so the curve does not move (`insertAfter`);
 *   * AFTER THE LAST point — `t_last + step`, where `step` is the PREVIOUS interval and the values
 *     are a copy of the last point (past the end there is nothing to interpolate between). A voice
 *     with a single point has no previous interval, and there `step` is `defaults.durationSec`;
 *   * into an EMPTY voice — the first point, at 0 (a .gnaural voice stores DURATIONS, so nothing is
 *     representable before it — see the model's appendPoint), with the defaults' values.
 *
 * The `+1 s` that used to live in this module's `appendPoint` was precisely the constant NP-D15
 * ordered to disappear, and with it went the last number this file chose for itself. A DEGENERATE
 * tail (two points on the same instant) yields no positive interval to step by, and the defaults'
 * duration answers there as well; if even that is not a positive number the rule REFUSES — null,
 * the same silent no-op every transform here returns when it has nothing to do.
 */
export function addPointAfter(
  points: readonly GTrackPoint[],
  index: number | null,
  defaults: NewPointDefaults,
): AddedPoint | null {
  const last = points[points.length - 1]
  if (last === undefined) {
    const first: GTrackPoint = {
      id: newPointId(),
      timeSec: 0,
      baseFreq: defaults.baseFreq,
      beatFreqHalf: defaults.beatFreqHalf,
      volL: defaults.volL,
      volR: defaults.volR,
    }
    return { points: [first], index: 0 }
  }
  if (index !== null && index >= 0 && index < points.length - 1) {
    const inside = insertAfter(points, index)
    return inside === null ? null : { points: inside, index: index + 1 }
  }
  const previous = points[points.length - 2]
  const interval = previous === undefined ? Number.NaN : last.timeSec - previous.timeSec
  const step = Number.isFinite(interval) && interval > 0 ? interval : defaults.durationSec
  if (!Number.isFinite(step) || step <= 0) return null

  return {
    points: [...points.map((p) => ({ ...p })), { ...last, id: newPointId(), timeSec: last.timeSec + step }],
    index: points.length,
  }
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
    ...samDepthPart(b.samDepth),
  }))

  // ripple: the anchor has moved away, so the block takes its place BEFORE it.
  // in-place: the anchor keeps its time, so the block follows it.
  out.splice(mode === 'ripple' ? index : index + 1, 0, ...pasted)
  return out
}
