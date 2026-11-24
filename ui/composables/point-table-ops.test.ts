// track-editor TE3.4: the Excel row operations are pure transforms precisely so their semantics are
// pinned here rather than argued about — in particular the two TAIL MODES of TE-D8 and the invariant
// TE-D7 depends on: an operation never leaves the points out of time order.
import { describe, expect, test } from 'bun:test'

import {
  addPointAfter,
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
    // zero-anchor-chunks ZAC-D2: with the first point gone the next one moves to 0, the rest stay.
    expect(times(deletePoints(pts([0, 10, 20]), [0], 'ripple'))).toEqual([0, 20])
  })

  // new-project NP-D7 (owner п. 7): the MIN_POINTS floor is gone — this used to read "refuses to
  // leave fewer than two points". The table may now empty a voice exactly as the model's removePoint
  // has since GT10.33; Undo is the safety net on both surfaces.
  test('NP-D7: no floor — the selection may be taken down to one point or to none', () => {
    // ZAC-D2: the lone survivor of a deletion that took the first point stands at 0.
    expect(times(deletePoints(pts([0, 10, 20]), [0, 1], 'in-place'))).toEqual([0])
    expect(times(deletePoints(pts([0, 10, 20]), [0, 1], 'ripple'))).toEqual([0])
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

describe('insertAfter (always in-place, TE-D8)', () => {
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

})

// ЗАМОК NP6.1 (NP-D15) — ПРАВИЛО ШАГА «ДОБАВИТЬ ПОСЛЕ», ВСЕ ТРИ ЧИСЛА ТОЧЕК.
//
// verify шага требует ровно этого: «правило шага при ≥2, 1 и 0 точках». Правило чистое, поэтому все
// три случая проверяются здесь без модели, без Vue и без стора — оснастки у них нет вовсе.
//
// УМОЛЧАНИЯ БЕРУТСЯ РАЗЛИЧИМЫЕ, а не «похожие на настоящие»: длительность 7 не совпадает ни с одним
// интервалом набора, поэтому подмена «шаг = умолчание» там, где он обязан быть предыдущим
// интервалом (и наоборот), красит тест, а не проходит незамеченной. Значения умолчаний тоже не
// равны значениям точек — иначе «скопировал последнюю» и «взял умолчание» были бы неотличимы.
describe('addPointAfter — правило шага NP-D15 (NP6.1)', () => {
  const DEFAULTS = { durationSec: 7, baseFreq: 321, beatFreqHalf: 11, volL: 0.25, volR: 0.75 }

  test('≥2 точек, есть правый сосед — середина сегмента, значения интерполированы (как и было)', () => {
    const out = addPointAfter(pts([0, 10, 30]), 0, DEFAULTS)!
    expect(times(out.points)).toEqual([0, 5, 10, 30])
    expect(out.index).toBe(1)
    expect(out.points[1]!.baseFreq).toBe(100.5)
    expect(out.points[1]!.beatFreqHalf).toBe(2.5)
    // Умолчания в эту ветку не входят вовсе: кривая не двигается.
    expect(out.points[1]!.baseFreq).not.toBe(DEFAULTS.baseFreq)
  })

  test('≥2 точек, ПОСЛЕДНЯЯ — t_last + предыдущий интервал, значения копией последней', () => {
    const out = addPointAfter(pts([0, 10, 30]), 2, DEFAULTS)!
    // Предыдущий интервал — 20, а не 10 (не первый и не средний) и не умолчание 7.
    expect(times(out.points)).toEqual([0, 10, 30, 50])
    expect(out.index).toBe(3)
    expect(out.points[3]!.baseFreq).toBe(out.points[2]!.baseFreq)
    expect(out.points[3]!.beatFreqHalf).toBe(out.points[2]!.beatFreqHalf)
    expect(out.points[3]!.id).not.toBe(out.points[2]!.id)
  })

  test('ОДНА точка — предыдущего интервала нет, шаг берётся из умолчания длительности', () => {
    const out = addPointAfter(pts([4]), 0, DEFAULTS)!
    expect(times(out.points)).toEqual([4, 11])
    expect(out.index).toBe(1)
    // Значения всё равно копия последней (копировать есть с чего), а не умолчания.
    expect(out.points[1]!.baseFreq).toBe(100)
  })

  test('НОЛЬ точек — первая точка в нуле, значения из умолчаний', () => {
    const out = addPointAfter([], null, DEFAULTS)!
    expect(times(out.points)).toEqual([0])
    expect(out.index).toBe(0)
    expect(out.points[0]).toMatchObject({
      baseFreq: DEFAULTS.baseFreq,
      beatFreqHalf: DEFAULTS.beatFreqHalf,
      volL: DEFAULTS.volL,
      volR: DEFAULTS.volR,
    })
    expect(out.points[0]!.id).not.toBe('')
  })

  test('адрес без правого соседа — всегда «после последней»: null, отрицательный, за краем', () => {
    const tail = times(addPointAfter(pts([0, 10]), 1, DEFAULTS)!.points)
    expect(times(addPointAfter(pts([0, 10]), null, DEFAULTS)!.points)).toEqual(tail)
    expect(times(addPointAfter(pts([0, 10]), -1, DEFAULTS)!.points)).toEqual(tail)
    expect(times(addPointAfter(pts([0, 10]), 99, DEFAULTS)!.points)).toEqual(tail)
    expect(tail).toEqual([0, 10, 20])
  })

  test('вырожденный хвост (две точки на одном мгновении) — шага нет, отвечает умолчание', () => {
    expect(times(addPointAfter(pts([0, 0]), null, DEFAULTS)!.points)).toEqual([0, 0, 7])
  })

  test('вырожденный сегмент внутри — по-прежнему отказ, а не выдуманная середина', () => {
    expect(addPointAfter(pts([0, 0, 10]), 0, DEFAULTS)).toBeNull()
  })

  // Своих чисел у правила нет НИ ОДНОГО — отсюда и единственный отказ хвостовой ветки: негодное
  // умолчание нечем заменить, и выдумать замену значило бы вернуть ту самую константу.
  test('умолчание не положительно — правило ОТКАЗЫВАЕТ, а не подставляет число от себя', () => {
    expect(addPointAfter(pts([0]), 0, { ...DEFAULTS, durationSec: 0 })).toBeNull()
    expect(addPointAfter(pts([0]), 0, { ...DEFAULTS, durationSec: Number.NaN })).toBeNull()
    expect(addPointAfter(pts([0, 0]), null, { ...DEFAULTS, durationSec: -1 })).toBeNull()
  })

  test('исходный набор не тронут — оп чистый', () => {
    const before = pts([0, 10])
    const out = addPointAfter(before, 1, DEFAULTS)!
    expect(before.length).toBe(2)
    expect(out.points).not.toBe(before)
    expect(out.points[0]).not.toBe(before[0])
    expect(sorted(out.points)).toBe(true)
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
