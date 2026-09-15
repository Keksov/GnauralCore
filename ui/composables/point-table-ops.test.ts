// track-editor TE3.4: the Excel row operations are pure transforms precisely so their semantics are
// pinned here rather than argued about — in particular the two TAIL MODES of TE-D8 and the invariant
// TE-D7 depends on: an operation never leaves the points out of time order.
import { describe, expect, test } from 'bun:test'

import {
  appendPoint,
  copyPoints,
  deletePoints,
  insertAfter,
  pasteAt,
  type ClipboardPoint,
} from './point-table-ops'
import type { GTrackPoint } from './gtrack-model'

function pts(times: readonly number[]): GTrackPoint[] {
  return times.map((t, i) => ({
    id: `p${i}`,
    timeSec: t,
    baseFreq: 100 + i,
    beatFreqHalf: 2 + i,
    volL: 0.5,
    volR: 0.5,
  }))
}

const times = (points: readonly GTrackPoint[] | null): number[] => (points ?? []).map((p) => p.timeSec)
const sorted = (points: readonly GTrackPoint[] | null): boolean =>
  (points ?? []).every((p, i, a) => i === 0 || a[i - 1]!.timeSec <= p.timeSec)

describe('copyPoints (TE-D9)', () => {
  test('times become offsets from the block start; model units are kept', () => {
    const block = copyPoints(pts([0, 10, 25]), [1, 2])
    expect(block.map((b) => b.dtSec)).toEqual([0, 15])
    expect(block[0]!.beatFreqHalf).toBe(3)
  })

  test('selection order does not matter, duplicates collapse', () => {
    expect(copyPoints(pts([0, 10, 25]), [2, 1, 2]).map((b) => b.dtSec)).toEqual([0, 15])
  })

  test('an empty selection yields an empty block', () => {
    expect(copyPoints(pts([0, 10]), [])).toEqual([])
  })
})

describe('deletePoints tail modes (TE-D8)', () => {
  test('in-place drops the rows and moves nothing else', () => {
    expect(times(deletePoints(pts([0, 10, 20, 30]), [1], 'in-place'))).toEqual([0, 20, 30])
  })

  test('ripple pulls the tail back by the time the deleted point occupied', () => {
    // The point at t=10 is gone, so the 10 s it took (10 → 20) closes up.
    expect(times(deletePoints(pts([0, 10, 20, 30]), [1], 'ripple'))).toEqual([0, 10, 20])
  })

  test('ripple over a contiguous run closes the whole run once', () => {
    // Points at 10 and 20 gone → the span 10 → 30 (20 s) closes.
    expect(times(deletePoints(pts([0, 10, 20, 30, 40]), [1, 2], 'ripple'))).toEqual([0, 10, 20])
  })

  test('ripple over two separate runs closes both, order-independently', () => {
    const out = deletePoints(pts([0, 10, 20, 30, 40, 50]), [1, 4], 'ripple')
    expect(sorted(out)).toBe(true)
    expect(times(out)).toEqual([0, 10, 20, 30])
  })

  test('a run touching an end has nothing to close — it degrades to in-place', () => {
    expect(times(deletePoints(pts([0, 10, 20]), [2], 'ripple'))).toEqual([0, 10])
    expect(times(deletePoints(pts([0, 10, 20]), [0], 'ripple'))).toEqual([10, 20])
  })

  // new-project NP-D7 (owner п. 7): the MIN_POINTS floor is gone — this used to read "refuses to
  // leave fewer than two points". The table may now empty a voice exactly as the model's removePoint
  // has since GT10.33; Undo is the safety net on both surfaces.
  test('NP-D7: no floor — the selection may be taken down to one point or to none', () => {
    expect(times(deletePoints(pts([0, 10, 20]), [0, 1], 'in-place'))).toEqual([20])
    expect(times(deletePoints(pts([0, 10, 20]), [0, 1], 'ripple'))).toEqual([20])
    expect(deletePoints(pts([0, 10]), [0, 1], 'in-place')).toEqual([])
    expect(deletePoints(pts([0, 10]), [0, 1], 'ripple')).toEqual([])
  })

  test('the only null left is "nothing was selected" — a no-op, not a refusal', () => {
    expect(deletePoints(pts([0, 10]), [], 'in-place')).toBeNull()
    expect(deletePoints(pts([0, 10]), [7, -3], 'ripple')).toBeNull() // out-of-range indices drop out
  })

  test('never leaves the list out of order or negative', () => {
    const out = deletePoints(pts([0, 5, 10, 100]), [1, 2], 'ripple')
    expect(sorted(out)).toBe(true)
    expect((out ?? []).every((p) => p.timeSec >= 0)).toBe(true)
  })
})

describe('insertAfter / appendPoint (always in-place, TE-D8)', () => {
  test('insert splits the segment at its midpoint and interpolates', () => {
    const out = insertAfter(pts([0, 10]), 0)
    expect(times(out)).toEqual([0, 5, 10])
    expect(out![1]!.baseFreq).toBe(100.5)
    expect(out![1]!.beatFreqHalf).toBe(2.5)
  })

  test('insert gives the new point a fresh id and leaves the others untouched', () => {
    const before = pts([0, 10])
    const out = insertAfter(before, 0)!
    expect(out[0]!.id).toBe('p0')
    expect(out[2]!.id).toBe('p1')
    expect(out[1]!.id).not.toBe('p0')
  })

  test('insert refuses the last point and a degenerate segment', () => {
    expect(insertAfter(pts([0, 10]), 1)).toBeNull()
    expect(insertAfter(pts([0, 0]), 0)).toBeNull()
  })

  test('append extends the tail by the gap, repeating the last values', () => {
    const out = appendPoint(pts([0, 10]), 5)!
    expect(times(out)).toEqual([0, 10, 15])
    expect(out[2]!.baseFreq).toBe(out[1]!.baseFreq)
  })

  test('append falls back to a 1s gap for a non-positive one', () => {
    expect(times(appendPoint(pts([0, 10]), 0))).toEqual([0, 10, 11])
    expect(times(appendPoint(pts([0, 10]), Number.NaN))).toEqual([0, 10, 11])
  })

  // NP-D7/NP-D16: the ONE case this pure op still refuses, and it is refused for a reason rather
  // than a threshold — the first point of an empty voice has no predecessor to copy its values from,
  // and this module invents no numbers. That case is served by the MODEL's appendPoint, where the
  // caller supplies the values (see gtrack-model.test.ts, "appendPoint into an empty voice").
  test('NP-D7: append on an EMPTY list is still null — values cannot be copied from nowhere', () => {
    expect(appendPoint([], 5)).toBeNull()
    expect(appendPoint([], 1)).toBeNull()
  })

  // A single-point list, on the other hand, has everything it needs: a last point to copy.
  test('NP-D7: append onto a single-point list works — the first segment is born', () => {
    const out = appendPoint(pts([0]), 5)!
    expect(times(out)).toEqual([0, 5])
    expect(out[1]!.baseFreq).toBe(out[0]!.baseFreq)
    expect(out[1]!.id).not.toBe(out[0]!.id)
  })
})

describe('pasteAt tail modes (TE-D8 / TE-D9)', () => {
  const block: ClipboardPoint[] = [
    { dtSec: 0, baseFreq: 500, beatFreqHalf: 9, volL: 1, volR: 1 },
    { dtSec: 4, baseFreq: 600, beatFreqHalf: 8, volL: 1, volR: 1 },
  ]

  test('ripple opens room: the block takes the row time, the row and its tail move later', () => {
    const out = pasteAt(pts([0, 10, 20]), 1, block, 'ripple')
    // block at 10..14; the pushed row lands on 14 too (a zero-length segment, allowed), tail at 24.
    expect(times(out)).toEqual([0, 10, 14, 14, 24])
    expect(sorted(out)).toBe(true)
    expect(out![1]!.baseFreq).toBe(500)
    expect(out![2]!.baseFreq).toBe(600)
  })

  test('in-place keeps the tail and compresses a block that does not fit', () => {
    // Anchor t=10, next point t=12 → 2 s of room for a 4 s block: scaled, never reordered.
    const out = pasteAt(pts([0, 10, 12]), 1, block, 'in-place')
    expect(times(out)).toEqual([0, 10, 10, 12, 12])
    expect(sorted(out)).toBe(true)
  })

  test('in-place keeps the block as-is when it fits', () => {
    expect(times(pasteAt(pts([0, 10, 40]), 1, block, 'in-place'))).toEqual([0, 10, 10, 14, 40])
  })

  test('pasting past the last point has unlimited room in-place', () => {
    expect(times(pasteAt(pts([0, 10]), 1, block, 'in-place'))).toEqual([0, 10, 10, 14])
  })

  test('clone semantics: nothing is overwritten, values come from the block', () => {
    const out = pasteAt(pts([0, 10, 40]), 1, block, 'ripple')!
    expect(out).toHaveLength(5)
    expect(out[1]!.baseFreq).toBe(500)
    expect(out[2]!.baseFreq).toBe(600)
    // the original rows are all still there
    expect(out.filter((p) => p.id.startsWith('p'))).toHaveLength(3)
  })

  test('an empty block or a missing anchor is refused', () => {
    expect(pasteAt(pts([0, 10]), 1, [], 'ripple')).toBeNull()
    expect(pasteAt(pts([0, 10]), 9, block, 'ripple')).toBeNull()
  })
})
