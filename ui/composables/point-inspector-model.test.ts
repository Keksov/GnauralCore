// PI (point-inspector-panel): reconcileTableRows — the multi-select table buffer must show an undo
// done while the form is open, without clobbering mid-typing. See PointInspectorView table watch.
import { describe, expect, it } from 'bun:test'

import {
  beatFromHalf,
  formBufIsPristine,
  markRowBufCommitted,
  reconcileTableRows,
  rowBufIsPristine,
  rowModelSig,
  tableValuesToPointPatch,
  type PointFormValues,
  type PointTableGroup,
  type TableRowBuf,
} from './point-inspector-model'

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

// track-editor TE3.3: the beat convention (GT-D6) now serves TWO commit adapters — the live-model one
// and the track editor's staging one. A mismatch between the two directions would double the beat on
// every staging round-trip and would NOT show up in any other test, so lock both directions here.
describe('beat convention: full beat <-> model half (TE3.3 / GT-D6)', () => {
  it('doubles the model half for display and halves the displayed value back', () => {
    expect(beatFromHalf(5)).toBe(10)
    expect(tableValuesToPointPatch({ baseFreq: 200, beatFreq: 10, volL: 1, volR: 1 }).beatFreqHalf).toBe(5)
  })

  it('round-trips an untouched row without drift', () => {
    const half = 3.75
    const shown = beatFromHalf(half)
    expect(tableValuesToPointPatch({ baseFreq: 100, beatFreq: shown, volL: 0.5, volR: 0.5 }).beatFreqHalf).toBe(half)
  })

  it('floors negatives and caps volumes at 1', () => {
    const patch = tableValuesToPointPatch({ baseFreq: -50, beatFreq: -4, volL: 2, volR: -1 })
    expect(patch).toEqual({ baseFreq: 0, beatFreqHalf: 0, volL: 1, volR: 0 })
  })

  it('treats non-numeric input as 0 instead of NaN (the model rejects non-finite values)', () => {
    const patch = tableValuesToPointPatch({ baseFreq: NaN, beatFreq: NaN, volL: NaN, volR: NaN })
    expect(patch).toEqual({ baseFreq: 0, beatFreqHalf: 0, volL: 0, volR: 0 })
    expect(beatFromHalf(NaN)).toBe(0)
  })
})

// Owner, live check of phase C: opening the per-track editor must not look like every point of the
// track is selected. The group-edit table keeps seeding checked — there the checkboxes mirror the
// multi-selection the user just made in the graph.
describe('reconcileTableRows initial checked state', () => {
  const g = [group(1, [{ pointIndex: 0, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]

  it('seeds checked by default (group-edit parity)', () => {
    expect(reconcileTableRows([], g)[0]!.checked).toBe(true)
  })

  it('seeds unchecked when the host asks for it (track editor)', () => {
    expect(reconcileTableRows([], g, false)[0]!.checked).toBe(false)
  })

  it('keeps an existing row\'s checked state regardless of the default', () => {
    const seeded = reconcileTableRows([], g, false)
    seeded[0]!.checked = true
    const g2 = [group(1, [{ pointIndex: 0, baseFreq: 999, beatFreq: 4, volL: 1, volR: 1 }])]
    // The model value changed, so the row re-seeds — but the user's tick survives.
    expect(reconcileTableRows(seeded, g2, false)[0]!.checked).toBe(true)
  })
})

// TD3.3 (track-editor-detach): «commit on blur» must mean «commit what the user CHANGED on blur».
// The rule was invisible in one window — a pristine commit carried the model's own values and the
// journal dropped it — and destructive in a detached one, where the click on undo and the blur both
// travel to the main window and the blur re-applied the pre-undo values on top of the undo.
describe('rowBufIsPristine (TD3.3)', () => {
  const g = [group(1, [{ pointIndex: 0, timeSec: 5, baseFreq: 200, beatFreq: 4, volL: 1, volR: 1 }])]

  it('a freshly seeded row is pristine — nothing to commit', () => {
    expect(rowBufIsPristine(seed(g)[0]!)).toBe(true)
  })

  it('typing into any value field makes it dirty', () => {
    for (const field of ['baseFreq', 'beatFreq', 'volL', 'volR'] as const) {
      const row = seed(g)[0]!
      row[field] = row[field] + 1
      expect(rowBufIsPristine(row)).toBe(false)
    }
  })

  it('a changed TIME is dirty too (the time cell commits by the same rule)', () => {
    const row = seed(g)[0]!
    row.timeSec = 7
    expect(rowBufIsPristine(row)).toBe(false)
  })

  it('typing a value and typing it back is pristine again — the model already holds it', () => {
    const row = seed(g)[0]!
    row.baseFreq = 321
    row.baseFreq = 200
    expect(rowBufIsPristine(row)).toBe(true)
  })

  it('ticking the checkbox is not an edit of the point', () => {
    const row = seed(g)[0]!
    row.checked = !row.checked
    expect(rowBufIsPristine(row)).toBe(true)
  })

  it('a row that was just committed stops being dirty (Enter, then leaving the cell = one commit)', () => {
    const row = seed(g)[0]!
    row.baseFreq = 321
    expect(rowBufIsPristine(row)).toBe(false)
    markRowBufCommitted(row)
    expect(rowBufIsPristine(row)).toBe(true)
  })

  it('after the model moves on, the RE-SEEDED buffer is pristine again (undo/redo case)', () => {
    const typed = seed(g)
    typed[0]!.baseFreq = 999
    const moved = [group(1, [{ pointIndex: 0, timeSec: 5, baseFreq: 140, beatFreq: 4, volL: 1, volR: 1 }])]
    const next = reconcileTableRows(typed, moved)
    expect(next[0]!.baseFreq).toBe(140)
    expect(rowBufIsPristine(next[0]!)).toBe(true)
  })
})

// PN1.0 (PN-D9, point-number-nav): the single-point FORM commits by the same rule as a table row —
// «commit what the user CHANGED», not «commit on blur». The composable reads the target at apply
// time, so once point-number navigation makes the target movable, an unconditional blur-commit
// writes the old point's values into the new one (TD3.3, the form's turn). commitForm in the view
// consults this predicate: pristine → no `apply` emitted, dirty → emitted.
describe('formBufIsPristine (PN1.0 / PN-D9)', () => {
  const model: PointFormValues = { timeSec: 5, baseFreq: 200, beatFreq: 4, volL: 1, volR: 0.5 }
  const seedForm = (): { timeSec: number; baseFreq: number; beatFreq: number; volL: number; volR: number } => ({ ...model })

  it('a freshly seeded buffer is pristine — blur/Enter stays silent', () => {
    expect(formBufIsPristine(seedForm(), model)).toBe(true)
  })

  it('a change in any field makes it dirty — that commit must be emitted', () => {
    for (const field of ['timeSec', 'baseFreq', 'beatFreq', 'volL', 'volR'] as const) {
      const buf = seedForm()
      buf[field] = buf[field] + 1
      expect(formBufIsPristine(buf, model)).toBe(false)
    }
  })

  it('typing a value and typing it back is pristine again — the model already holds it', () => {
    const buf = seedForm()
    buf.baseFreq = 321
    buf.baseFreq = 200
    expect(formBufIsPristine(buf, model)).toBe(true)
  })

  it('after the model moves on (Enter committed, formKey re-seeded), the buffer is pristine — no Enter→blur double send', () => {
    const committed: PointFormValues = { ...model, baseFreq: 321 }
    const buf = { ...committed }
    expect(formBufIsPristine(buf, committed)).toBe(true)
  })

  it('a null snapshot form is pristine by definition — nothing to commit to', () => {
    expect(formBufIsPristine(seedForm(), null)).toBe(true)
  })
})
