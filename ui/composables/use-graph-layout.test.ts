// graph-dragbars GD1.2 — per-file persistence of the drag-bar orders (GD-D2).
// The binder itself needs a project transport; what is unit-tested here is the DATA CONTRACT it
// stores and restores, which is where a wrong order actually comes from.
import { describe, expect, test } from 'bun:test'

import {
  EMPTY_GRAPH_LAYOUT,
  deserializeGraphLayout,
  pruneLaneGraphs,
  serializeGraphLayout,
  type GraphLayout,
} from './use-graph-layout'

const dragged: GraphLayout = {
  blocks: ['overall-wave', 'lane:3', 'lane:1', 'overall-spectrum'],
  channels: { waveform: [1, 0], spectrogram: null },
  laneGraphs: { '1': ['wave', 'mode:base'], '3': ['mode:volume'] },
}

describe('round-trip (GD1.2)', () => {
  test('what was dragged is what comes back', () => {
    expect(deserializeGraphLayout(serializeGraphLayout(dragged))).toEqual(dragged)
  })
  test('survives a trip through real JSON, as the project section does', () => {
    const wire = JSON.parse(JSON.stringify(serializeGraphLayout(dragged))) as unknown
    expect(deserializeGraphLayout(wire)).toEqual(dragged)
  })
  test('is stable — a second trip changes nothing', () => {
    const once = deserializeGraphLayout(serializeGraphLayout(dragged))
    expect(deserializeGraphLayout(serializeGraphLayout(once))).toEqual(once)
  })
})

describe('a file with no stored orders opens canonical (R5)', () => {
  test('an absent or empty section deserializes to "nothing dragged"', () => {
    for (const v of [null, undefined, {}, [], 42, 'x', { v: 1 }]) {
      expect(deserializeGraphLayout(v)).toEqual(EMPTY_GRAPH_LAYOUT)
    }
  })
  test('nothing dragged writes no defaults into the project (PR-D13)', () => {
    expect(serializeGraphLayout(EMPTY_GRAPH_LAYOUT)).toEqual({ v: 1 })
  })
  test('empty lists are dropped rather than stored as empty', () => {
    const empty: GraphLayout = {
      blocks: [],
      channels: { waveform: [], spectrogram: [] },
      laneGraphs: { '1': [] },
    }
    expect(serializeGraphLayout(empty)).toEqual({ v: 1 })
  })
})

describe('junk tolerance', () => {
  test('a half-garbage section keeps the parts that parse', () => {
    const out = deserializeGraphLayout({
      v: 99,
      blocks: ['lane:1', 7, null, 'overall-wave'],
      channels: { waveform: [0, 'x', 1], spectrogram: 'nope' },
      laneGraphs: { '1': ['wave', 5], '2': 'nope', '3': [] },
    })
    expect(out.blocks).toEqual(['lane:1', 'overall-wave'])
    expect(out.channels.waveform).toEqual([0, 1])
    expect(out.channels.spectrogram).toBeNull()
    expect(out.laneGraphs).toEqual({ '1': ['wave'] }) // '2' unparseable, '3' empty
  })
  test('wrongly typed containers degrade to nothing, never throw', () => {
    const out = deserializeGraphLayout({ blocks: 'lane:1', channels: 7, laneGraphs: [] })
    expect(out).toEqual(EMPTY_GRAPH_LAYOUT)
  })
})

describe('pruneLaneGraphs', () => {
  test('drops the orders of lanes that are gone', () => {
    const out = pruneLaneGraphs(dragged, new Set([1]))
    expect(out.laneGraphs).toEqual({ '1': ['wave', 'mode:base'] })
    expect(out.blocks).toEqual(dragged.blocks) // untouched
  })
  test('returns the SAME object when nothing is stale, so no write is queued', () => {
    expect(pruneLaneGraphs(dragged, new Set([1, 3]))).toBe(dragged)
    expect(pruneLaneGraphs(EMPTY_GRAPH_LAYOUT, new Set())).toBe(EMPTY_GRAPH_LAYOUT)
  })
  test('a non-numeric key is stale by definition', () => {
    const junk: GraphLayout = { ...EMPTY_GRAPH_LAYOUT, laneGraphs: { zz: ['wave'] } }
    expect(pruneLaneGraphs(junk, new Set([1])).laneGraphs).toEqual({})
  })
})
