// PI (point-inspector-panel): reconcileTableRows — the multi-select table buffer must show an undo
// done while the form is open, without clobbering mid-typing. See PointInspectorView table watch.
import { describe, expect, it } from 'bun:test'

import { reconcileTableRows, rowModelSig, type PointTableGroup, type TableRowBuf } from './point-inspector-model'

function group(voiceId: number, rows: Array<{ pointIndex: number; timeSec?: number; baseFreq: number; beatFreq: number; volL: number; volR: number }>): PointTableGroup {
  return {
    voiceId,
    name: `v${voiceId}`,
    rows: rows.map((r) => ({ voiceId, pointIndex: r.pointIndex, timeSec: r.timeSec ?? 0, baseFreq: r.baseFreq, beatFreq: r.beatFreq, volL: r.volL, volR: r.volR })),
  }
}

function seed(groups: readonly PointTableGroup[]): TableRowBuf[] {
  return reconcileTableRows([], groups)
}

describe('reconcileTableRows', () => {
  it('seeds a fresh buffer from the snapshot, all rows checked', () => {
    const g = [group(1, [{ pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]
    const rows = seed(g)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ voiceId: 1, pointIndex: 0, baseFreq: 200, checked: true })
    expect(rows[0].seedSig).toBe(rowModelSig(g[0].rows[0]))
  })

  it('keeps the buffer (mid-typing) when the model is unchanged across a recompute', () => {
    const g = [group(1, [{ pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]
    const rows = seed(g)
    rows[0].baseFreq = 999 // user is typing — buffer diverges from the model
    rows[0].checked = false
    const next = reconcileTableRows(rows, g) // unrelated snapshot recompute, same model values
    expect(next[0]).toBe(rows[0]) // same object — typing + checked preserved
    expect(next[0].baseFreq).toBe(999)
  })

  it('re-seeds a row when its model values change (UNDO shows in the form)', () => {
    const before = [group(1, [{ pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]
    const rows = seed(before)
    rows[0].checked = false // user had unchecked it
    // undo reverts the point to a different base/beat while the form stays open
    const after = [group(1, [{ pointIndex: 0, baseFreq: 150, beatFreq: 8, volL: 0.5, volR: 0.5 }])]
    const next = reconcileTableRows(rows, after)
    expect(next[0].baseFreq).toBe(150)
    expect(next[0].beatFreq).toBe(8)
    expect(next[0].volL).toBe(0.5)
    expect(next[0].checked).toBe(false) // checked state preserved across the re-seed
    expect(next[0].seedSig).toBe(rowModelSig(after[0].rows[0]))
  })

  it('re-seeds only the changed row, keeps mid-typing in an untouched row', () => {
    const g0 = [group(1, [
      { pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 },
      { pointIndex: 1, baseFreq: 300, beatFreq: 6, volL: 1, volR: 1 },
    ])]
    const rows = seed(g0)
    rows[1].baseFreq = 777 // typing in row 1, uncommitted
    // undo changes only row 0
    const g1 = [group(1, [
      { pointIndex: 0, baseFreq: 111, beatFreq: 4, volL: 1, volR: 1 },
      { pointIndex: 1, baseFreq: 300, beatFreq: 6, volL: 1, volR: 1 },
    ])]
    const next = reconcileTableRows(rows, g1)
    expect(next[0].baseFreq).toBe(111) // changed row re-seeded
    expect(next[1].baseFreq).toBe(777) // untouched row keeps mid-typing
    expect(next[1]).toBe(rows[1])
  })

  it('drops deselected keys and seeds newly-selected ones', () => {
    const g0 = [group(1, [{ pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]
    const rows = seed(g0)
    const g1 = [group(1, [{ pointIndex: 1, baseFreq: 300, beatFreq: 6, volL: 1, volR: 1 }])]
    const next = reconcileTableRows(rows, g1)
    expect(next).toHaveLength(1)
    expect(next[0].pointIndex).toBe(1)
    expect(next[0].baseFreq).toBe(300)
  })
})
