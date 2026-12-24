// graph-dragbars GD1.2 (GD-D2) — per-file persistence of every order the drag bars can change.
//
// ALL THREE orders live in ONE project section: the vertical sequence of blocks, the per-lane graph
// order, and the L/R channel order of each overall stack. One section = one restore path and one
// place to look when an order comes back wrong. The alternative (lane graph order inside StoredLane,
// riding the lanes section) would have spread the feature's state across two restore paths, one of
// them the delicate journal-bearing restoreFromProject.
//
// Ordering RULES are not here — they are the pure model in graph-order.ts. This module only stores
// and restores, junk-tolerantly: a section written by a newer build, hand-edited, or half-garbage
// degrades to "no stored order", which resolveOrder turns back into the canonical layout.
//
// The channel order used to sit in localStorage (`mindwave-tracks-track-layout`, SF28.3) together
// with the per-channel hidden flags. Only the ORDER moves here (owner: «настройки файла»); hidden
// stays where it was — visibility is not order. Existing localStorage orders are not migrated: that
// gesture never worked (GD-D7), so there is nothing worth carrying over (R5).

import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'

import { sanitizeChannelList, sanitizeIdList } from './graph-order'
import { followProjectSection, writeProjectSectionFor, type SectionFollow } from './use-project'

const SECTION_NAME = 'graphLayout'
const LAYOUT_VERSION = 1

/** The stored orders. `null`/absent everywhere means "never dragged" — the canonical layout. */
export interface GraphLayout {
  /** Vertical order of the tracks stack: `lane:<id>` and the two overall stacks (GD-D10). */
  readonly blocks: readonly string[] | null
  /** L/R order inside each overall stack. */
  readonly channels: {
    readonly waveform: readonly number[] | null
    readonly spectrogram: readonly number[] | null
  }
  /** Graph order inside a lane, keyed by lane id as a string. */
  readonly laneGraphs: Readonly<Record<string, readonly string[]>>
}

export const EMPTY_GRAPH_LAYOUT: GraphLayout = {
  blocks: null,
  channels: { waveform: null, spectrogram: null },
  laneGraphs: {},
}

/** Read a stored section back. Anything unrecognizable degrades to EMPTY_GRAPH_LAYOUT. */
export function deserializeGraphLayout(v: unknown): GraphLayout {
  if (typeof v !== 'object' || v === null) return EMPTY_GRAPH_LAYOUT
  const raw = v as Record<string, unknown>
  const channelsRaw = typeof raw.channels === 'object' && raw.channels !== null
    ? (raw.channels as Record<string, unknown>)
    : {}
  const laneGraphs: Record<string, readonly string[]> = {}
  if (typeof raw.laneGraphs === 'object' && raw.laneGraphs !== null) {
    for (const [key, value] of Object.entries(raw.laneGraphs as Record<string, unknown>)) {
      const ids = sanitizeIdList(value)
      if (ids !== undefined) laneGraphs[key] = ids
    }
  }
  return {
    blocks: sanitizeIdList(raw.blocks) ?? null,
    channels: {
      waveform: sanitizeChannelList(channelsRaw.waveform) ?? null,
      spectrogram: sanitizeChannelList(channelsRaw.spectrogram) ?? null,
    },
    laneGraphs,
  }
}

/** The JSON written into the project section. Empty parts are dropped — PR-D13: never seed defaults. */
export function serializeGraphLayout(layout: GraphLayout): Record<string, unknown> {
  const out: Record<string, unknown> = { v: LAYOUT_VERSION }
  if (layout.blocks !== null && layout.blocks.length > 0) out.blocks = [...layout.blocks]
  const channels: Record<string, number[]> = {}
  if (layout.channels.waveform !== null && layout.channels.waveform.length > 0) {
    channels.waveform = [...layout.channels.waveform]
  }
  if (layout.channels.spectrogram !== null && layout.channels.spectrogram.length > 0) {
    channels.spectrogram = [...layout.channels.spectrogram]
  }
  if (Object.keys(channels).length > 0) out.channels = channels
  const laneGraphs: Record<string, string[]> = {}
  for (const [key, ids] of Object.entries(layout.laneGraphs)) {
    if (ids.length > 0) laneGraphs[key] = [...ids]
  }
  if (Object.keys(laneGraphs).length > 0) out.laneGraphs = laneGraphs
  return out
}

/** Drop remembered graph orders of lanes that no longer exist (a lane removed, a file reopened). */
export function pruneLaneGraphs(layout: GraphLayout, liveLaneIds: ReadonlySet<number>): GraphLayout {
  const kept: Record<string, readonly string[]> = {}
  let dropped = false
  for (const [key, ids] of Object.entries(layout.laneGraphs)) {
    const id = Number(key)
    if (Number.isInteger(id) && liveLaneIds.has(id)) kept[key] = ids
    else dropped = true
  }
  return dropped ? { ...layout, laneGraphs: kept } : layout
}

/**
 * Bind the orders to the open file's project section.
 *
 * Restore is async, so a drag and a late response must not overwrite each other: following the section
 * stops when the owner leaves the file, and when they drag before it was read — the gesture just made
 * outranks what was on disk when the file opened, and the section is written whole (GAF-D4).
 * GAF1.1 (F-0167): a read that FAILED is not «no orders»: the canonical layout stays on screen, nothing
 * is written, and the stored orders land when the project file can be read again.
 */
export function useGraphLayout(filePath: Ref<string | null>) {
  const layout = ref<GraphLayout>(EMPTY_GRAPH_LAYOUT)
  let follow: SectionFollow | null = null

  watch(filePath, (path) => {
    follow?.stop()
    follow = null
    layout.value = EMPTY_GRAPH_LAYOUT
    if (path === null) return
    follow = followProjectSection(path, SECTION_NAME, (read) => {
      if (read.state !== 'value' || path !== filePath.value) return // своих порядков нет или не прочиталось — канонический
      layout.value = deserializeGraphLayout(read.value)
    })
  }, { immediate: true })
  if (getCurrentScope() !== undefined) onScopeDispose(() => follow?.stop())

  function commit(next: GraphLayout): void {
    layout.value = next
    const path = filePath.value
    if (path === null) return
    follow?.stop()
    writeProjectSectionFor(path, SECTION_NAME, serializeGraphLayout(next))
  }

  function setBlocks(blocks: readonly string[]): void {
    commit({ ...layout.value, blocks: [...blocks] })
  }
  function setChannels(kind: 'waveform' | 'spectrogram', order: readonly number[]): void {
    commit({ ...layout.value, channels: { ...layout.value.channels, [kind]: [...order] } })
  }
  function setLaneGraphs(laneId: number, order: readonly string[]): void {
    commit({
      ...layout.value,
      laneGraphs: { ...layout.value.laneGraphs, [String(laneId)]: [...order] },
    })
  }
  /** Called when the lane set changes; writes only when something actually went away. */
  function pruneLanes(liveLaneIds: ReadonlySet<number>): void {
    const next = pruneLaneGraphs(layout.value, liveLaneIds)
    if (next !== layout.value) commit(next)
  }

  return { layout, setBlocks, setChannels, setLaneGraphs, pruneLanes }
}
