// graph-dragbars GD1.1 — the ordering model behind the per-graph drag bars (GD-D2).
import { describe, expect, test } from 'bun:test'

import { GTRACK_MODES } from './gtrack-render'
import {
  CANONICAL_LANE_GRAPHS,
  LANE_GRAPH_SPECTRUM,
  LANE_GRAPH_WAVE,
  OVERALL_SCORE_BLOCK,
  OVERALL_SPECTRUM_BLOCK,
  OVERALL_WAVE_BLOCK,
  blockLaneId,
  graphModeOf,
  laneBlockId,
  modeGraphId,
  projectVisibleOrder,
  resolveOrder,
  sanitizeChannelList,
  sanitizeIdList,
  swapInOrder,
} from './graph-order'

describe('ids (GD-D1)', () => {
  test('lane block ids round-trip', () => {
    for (const id of [1, 7, 4096]) expect(blockLaneId(laneBlockId(id))).toBe(id)
  })
  test('the overall stacks are not lanes', () => {
    expect(blockLaneId(OVERALL_WAVE_BLOCK)).toBeNull()
    expect(blockLaneId(OVERALL_SPECTRUM_BLOCK)).toBeNull()
    expect(blockLaneId('lane:')).toBeNull()
    expect(blockLaneId('lane:x')).toBeNull()
    expect(blockLaneId('lane:1.5')).toBeNull()
  })
  test('mode graph ids round-trip; audio sub-lanes are not modes', () => {
    for (const m of GTRACK_MODES) expect(graphModeOf(modeGraphId(m))).toBe(m)
    expect(graphModeOf(LANE_GRAPH_WAVE)).toBeNull()
    expect(graphModeOf(LANE_GRAPH_SPECTRUM)).toBeNull()
    expect(graphModeOf('mode:bogus')).toBeNull()
  })
  test('lane and block namespaces never collide', () => {
    // A lane id is decided by the `lane:` prefix alone, so a graph id can never be read as one.
    for (const g of CANONICAL_LANE_GRAPHS) expect(blockLaneId(g)).toBeNull()
  })
})

describe('CANONICAL_LANE_GRAPHS = the pre-GD2.1 template order', () => {
  test('curves in GTRACK_MODES order, then wave, then spectrum', () => {
    const curves = CANONICAL_LANE_GRAPHS.filter((g) => graphModeOf(g) !== null)
    expect(curves.map((g) => graphModeOf(g))).toEqual([...GTRACK_MODES])
    expect(CANONICAL_LANE_GRAPHS.slice(curves.length)).toEqual([LANE_GRAPH_WAVE, LANE_GRAPH_SPECTRUM])
  })
})

describe('resolveOrder (GD-D2)', () => {
  const canonical = ['a', 'b', 'c', 'd']

  test('no stored order = canonical', () => {
    expect(resolveOrder(canonical, undefined)).toEqual(canonical)
    expect(resolveOrder(canonical, [])).toEqual(canonical)
  })
  test('a stored order covering everything wins outright', () => {
    expect(resolveOrder(canonical, ['d', 'a', 'c', 'b'])).toEqual(['d', 'a', 'c', 'b'])
  })
  test('ids that are gone are dropped, the rest keep their dragged order', () => {
    expect(resolveOrder(['a', 'c'], ['c', 'zz', 'a'])).toEqual(['c', 'a'])
  })
  test('a duplicate in the stored list is collapsed to its first place', () => {
    expect(resolveOrder(canonical, ['c', 'a', 'c', 'b', 'd'])).toEqual(['c', 'a', 'b', 'd'])
  })
  test('a NEW id lands next to its canonical neighbour, not at the end', () => {
    // 'b' was never dragged; canonically it follows 'a', so it appears right after it.
    expect(resolveOrder(canonical, ['d', 'a', 'c'])).toEqual(['d', 'a', 'b', 'c'])
  })
  test('a new id with no visible predecessor goes to the front of its group', () => {
    expect(resolveOrder(canonical, ['b', 'c', 'd'])).toEqual(['a', 'b', 'c', 'd'])
  })
  test('several new ids keep their canonical order among themselves', () => {
    expect(resolveOrder(canonical, ['d'])).toEqual(['a', 'b', 'c', 'd'])
    expect(resolveOrder(canonical, ['c'])).toEqual(['a', 'b', 'c', 'd'])
  })
  test('the common case: a lane whose curves were dragged gains its spectrum sub-lane', () => {
    // Everything the owner ever arranged is in `stored`; only the newly enabled sub-lane is not.
    // PCV-D15: a lane without a PCM voice never shows «Клипы» — the four curve modes are what is on screen.
    // SAM-D13: the same for a lane without a SAM voice and «Глубина».
    const present = [...GTRACK_MODES.filter((m) => m !== 'clips' && m !== 'depth').map(modeGraphId), LANE_GRAPH_WAVE, LANE_GRAPH_SPECTRUM]
    const dragged = [modeGraphId('volume'), modeGraphId('base'), modeGraphId('beat'), modeGraphId('balance'), LANE_GRAPH_WAVE]
    const out = resolveOrder(present, dragged)
    expect(out).toEqual([...dragged, LANE_GRAPH_SPECTRUM]) // lands under the wave, its neighbour
  })
  test('the neighbour rule can insert ahead of stored ids — by design, not by accident', () => {
    // The owner dragged the solo wave to the very top and never had a spectrum sub-lane. When one
    // appears it follows its canonical predecessor (the wave), i.e. it joins the audio pair at the
    // top rather than being exiled to the bottom.
    const present = [...GTRACK_MODES.map(modeGraphId), LANE_GRAPH_WAVE, LANE_GRAPH_SPECTRUM]
    const out = resolveOrder(present, [LANE_GRAPH_WAVE, modeGraphId('base')])
    expect(out.slice(0, 2)).toEqual([LANE_GRAPH_WAVE, LANE_GRAPH_SPECTRUM])
    expect(out.indexOf(LANE_GRAPH_WAVE)).toBeLessThan(out.indexOf(modeGraphId('base'))) // the drag survives
    expect(new Set(out)).toEqual(new Set(present)) // nothing lost, nothing invented
    expect(out.length).toBe(present.length)
  })
  test('does not mutate its inputs', () => {
    const stored = ['d', 'a']
    const canon = canonical.slice()
    resolveOrder(canon, stored)
    expect(stored).toEqual(['d', 'a'])
    expect(canon).toEqual(canonical)
  })
  test('is idempotent — resolving its own output changes nothing', () => {
    const once = resolveOrder(canonical, ['d', 'a'])
    expect(resolveOrder(canonical, once)).toEqual(once)
  })
})

describe('swapInOrder (GD-D6 swap-through)', () => {
  const order = ['a', 'b', 'c']

  test('exchanges the two positions', () => {
    expect(swapInOrder(order, 'a', 'c')).toEqual(['c', 'b', 'a'])
  })
  test('a no-op returns null so the caller skips persisting', () => {
    expect(swapInOrder(order, 'a', 'a')).toBeNull()
    expect(swapInOrder(order, 'a', 'zz')).toBeNull()
    expect(swapInOrder(order, 'zz', 'a')).toBeNull()
  })
  test('does not mutate the input', () => {
    swapInOrder(order, 'a', 'c')
    expect(order).toEqual(['a', 'b', 'c'])
  })
  test('walking an item through the list, one swap per crossing', () => {
    // What a slow drag does: the item meets each neighbour in turn.
    let cur: string[] = ['a', 'b', 'c']
    for (const target of ['b', 'c']) cur = swapInOrder(cur, 'a', target)!
    expect(cur).toEqual(['b', 'c', 'a'])
  })
})

describe('projectVisibleOrder (GD-D10)', () => {
  test('visible lanes are rewritten into their own slots; hidden ones do not move', () => {
    // 20 is hidden (absent from `visible`) and sits between 10 and 30.
    expect(projectVisibleOrder([10, 20, 30], [10, 30], [30, 10])).toEqual([30, 20, 10])
  })
  test('a lane list with nothing hidden is just the new order', () => {
    expect(projectVisibleOrder([1, 2, 3], [1, 2, 3], [3, 1, 2])).toEqual([3, 1, 2])
  })
  test('refuses anything that is not a permutation of the visible subset', () => {
    expect(projectVisibleOrder([1, 2, 3], [1, 2], [1])).toEqual([1, 2, 3]) // too short
    expect(projectVisibleOrder([1, 2, 3], [1, 2], [1, 2, 3])).toEqual([1, 2, 3]) // too long
    expect(projectVisibleOrder([1, 2, 3], [1, 2], [1, 3])).toEqual([1, 2, 3]) // not visible
    expect(projectVisibleOrder([1, 2, 3], [1, 2], [1, 1])).toEqual([1, 2, 3]) // duplicate
  })
  test('does not mutate the input', () => {
    const all = [10, 20, 30]
    projectVisibleOrder(all, [10, 30], [30, 10])
    expect(all).toEqual([10, 20, 30])
  })
})

describe('sanitizers', () => {
  test('id lists survive junk', () => {
    expect(sanitizeIdList(['a', 'b'])).toEqual(['a', 'b'])
    expect(sanitizeIdList(['a', 3, null, 'b'])).toEqual(['a', 'b'])
    expect(sanitizeIdList(undefined)).toBeUndefined()
    expect(sanitizeIdList('a')).toBeUndefined()
    expect(sanitizeIdList([])).toBeUndefined()
    expect(sanitizeIdList([1, 2])).toBeUndefined()
  })
  test('channel lists take non-negative integers only', () => {
    expect(sanitizeChannelList([0, 1])).toEqual([0, 1])
    expect(sanitizeChannelList([1, 'x', 0])).toEqual([1, 0])
    expect(sanitizeChannelList([0.5, -1])).toBeUndefined()
    expect(sanitizeChannelList(undefined)).toBeUndefined()
    expect(sanitizeChannelList({})).toBeUndefined()
  })
})

describe('pcm-viz PCV3.2: a stored block order meets the new «Партитура» block', () => {
  const lanes = [laneBlockId(1), laneBlockId(2)]

  test('an order stored before the score existed gains it next to its canonical predecessor — nothing dropped, nothing moved', () => {
    const stored = [laneBlockId(2), OVERALL_SPECTRUM_BLOCK, laneBlockId(1), OVERALL_WAVE_BLOCK]
    const canonical = [...lanes, OVERALL_WAVE_BLOCK, OVERALL_SPECTRUM_BLOCK, OVERALL_SCORE_BLOCK]
    // The score follows the spectrum (its canonical neighbour), wherever the owner dragged the spectrum.
    expect(resolveOrder(canonical, stored)).toEqual([laneBlockId(2), OVERALL_SPECTRUM_BLOCK, OVERALL_SCORE_BLOCK, laneBlockId(1), OVERALL_WAVE_BLOCK])
    // The common case (the three overall stacks in their canonical places): it comes last.
    const canonicalStored = [...lanes, OVERALL_WAVE_BLOCK, OVERALL_SPECTRUM_BLOCK]
    expect(resolveOrder(canonical, canonicalStored)).toEqual(canonical)
  })
  test('a stored order that names the score while the document has no PCM voice drops it (it is not canonical then)', () => {
    const stored = [OVERALL_SCORE_BLOCK, laneBlockId(1), OVERALL_WAVE_BLOCK, OVERALL_SPECTRUM_BLOCK]
    expect(resolveOrder([laneBlockId(1), OVERALL_WAVE_BLOCK, OVERALL_SPECTRUM_BLOCK], stored)).toEqual([laneBlockId(1), OVERALL_WAVE_BLOCK, OVERALL_SPECTRUM_BLOCK])
  })
  test('the score is not a lane', () => {
    expect(blockLaneId(OVERALL_SCORE_BLOCK)).toBeNull()
  })
})
