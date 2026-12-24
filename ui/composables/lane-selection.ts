// GAF3.2 (gnauralcore-audit-fixes, GAF-D7) — ВЫДЕЛЕНИЕ И ФОКУС СЛОЯ ДОРОЖЕК: выделенная точка, накопленное
// (Ctrl/Shift) выделение, дорожка в фокусе клавиатуры и производный от них текущий голос.
//
// Всё здесь — эфемерное: ни в localStorage, ни в проект, ни в журнал не пишется. Состояние — экземпляра: его
// строит себе каждый слой (вкладка) и сам решает, когда сбросить (новая модель). Модель этот модуль не правит:
// правки точек зовут его, чтобы индексы выделения остались верны.
import { computed, nextTick, ref, type Ref } from 'vue'

import { resolveCurrentVoiceId } from './current-voice'
import type { GTrackPoint, GTrackVoice } from './gtrack-model'
import { clampFocus, focusAfterRemoval, laneFocusStop, laneIdOfFocusStop } from './lane-focus'
import { perfLog, perfNow, visibilityInfo } from './perf-log'
import type { GTrackLane, GTrackPointRef, GTrackSelection, ResolvedGTrackLane } from './use-gtrack-lanes'

/** Ключ точки в накопленном выделении. */
export function multiSelectionKey(voiceId: number, pointIndex: number): string {
  return `${voiceId}:${pointIndex}`
}

export interface LaneSelectionDeps {
  readonly lanes: Readonly<Ref<readonly GTrackLane[]>>
  /** Дорожки стека с разрешёнными голосами. */
  readonly visibleLanes: Readonly<Ref<readonly ResolvedGTrackLane[]>>
  readonly voiceById: (aId: number) => GTrackVoice | undefined
}

export function createLaneSelection({ lanes, visibleLanes, voiceById }: LaneSelectionDeps) {
  // GT3.1/3.2: the selected vertex.
  const selection = ref<GTrackSelection | null>(null)

  // AH2.1/AH2.4 (audacity-hotkeys, AH-D3/AH-D14): the FOCUSED stop — what the keyboard addresses
  // (Up/Down move it; Shift+U/S/M/C act on it). AH2.4 (owner 2026-07-29): the focus also walks the
  // OVERALL wave/spectrum graphs, which are not lanes, so the value is an opaque key —
  // 'lane:<id>' | 'overall:wave' | 'overall:spectrum'. Only the lane form is meaningful here; the
  // overall stops are owned by TracksPanel (it knows their visibility) and merely stored here so the
  // focus survives a tab switch that unmounts the panel. Cleared by buildModel, like the selection.
  const focusedStop = ref<string | null>(null)

  // --- GT3.1: vertex selection ---
  // PM2.1 (owner 2026-07-23): the point-edit mode (GT3.1, made global by GT10.5) is gone together with
  // its per-lane API (isLanePointMode/toggleLanePointMode) — every lane is always interactive.
  /** The selected vertex within a given lane, or null (for passing to that lane's GTrackView). */
  function selectionForLane(id: number): GTrackPointRef | null {
    const sel = selection.value
    return sel !== null && sel.laneId === id ? { voiceId: sel.voiceId, pointIndex: sel.pointIndex } : null
  }
  function selectPoint(laneId: number, point: GTrackPointRef | null): void {
    const perfStart = perfNow()
    selection.value = point === null ? null : { laneId, voiceId: point.voiceId, pointIndex: point.pointIndex }
    // MSR-D1: a single vertex click is the anchor for a subsequent Shift+click range.
    multiAnchor.value = point === null ? null : { voiceId: point.voiceId, pointIndex: point.pointIndex }
    perfLog('selectPoint (sync)', perfStart)
    // Splits "a simple click feels slow" into its 3 possible causes: JS above (sync), Vue
    // reactivity + component re-render (nextTick), or the canvas redraw/browser paint (rAF x2).
    // visibilityInfo is attached because a backgrounded/unfocused tab throttles rAF (and to a
    // lesser extent nextTick) almost to zero — a huge number here can be that, not real cost.
    void nextTick(() => perfLog('selectPoint -> nextTick (Vue re-render done)', perfStart, visibilityInfo()))
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => perfLog('selectPoint -> paint', perfStart, visibilityInfo())))
    }
  }
  function clearSelection(): void {
    selection.value = null
  }

  // --- GT3.15 (owner req. 30): Ctrl/Shift-accumulated multi-selection.
  // Keyed "voiceId:pointIndex" so it can span multiple voices/lanes. Scope decision: multi-select
  // drives the inspector's TABLE mode (view/edit VALUE fields + bulk delete); it does not support
  // group-dragging (each drag still moves exactly the one vertex under the pointer) and the table
  // does not edit time (time edits use crossover reindexing, which would desync these keys — the
  // single-point inspector still edits time for one point at a time).
  const multiSelection = ref<Set<string>>(new Set())
  // MSR-D1 (owner 2026-07-23): the anchor for a Shift+click RANGE select — the last point selected
  // singly (selectPoint) or toggled by a Ctrl+click (toggleMultiSelect). A Shift-range does NOT move
  // it, so repeated Shift+clicks extend from the same origin. Per-voice: a range is only defined
  // within one voice's index order (MSR-D2).
  const multiAnchor = ref<{ voiceId: number; pointIndex: number } | null>(null)
  function isMultiSelected(voiceId: number, pointIndex: number): boolean {
    return multiSelection.value.has(multiSelectionKey(voiceId, pointIndex))
  }
  // JF4.1: a multi-selection used to be refused when it MIXED a captured track's voices with
  // uncaptured ones — one gesture could not land in two journals. There is one journal now, so any
  // selection is commitable and the rule (with its own module) is gone.
  function toggleMultiSelect(voiceId: number, pointIndex: number): void {
    const key = multiSelectionKey(voiceId, pointIndex)
    const next = new Set(multiSelection.value)
    // GT10.42 (owner 2026-07-12): seed the current single selection so the FIRST Ctrl/Shift-click
    // already makes two selected points (opening the table), instead of needing a third click.
    const sel = selection.value
    if (next.size === 0 && sel !== null) {
      const selKey = multiSelectionKey(sel.voiceId, sel.pointIndex)
      if (selKey !== key) next.add(selKey)
    }
    if (next.has(key)) next.delete(key)
    else next.add(key)
    multiSelection.value = next
    // MSR-D1: this is now the "last selected" point — a following Shift+click ranges from here.
    multiAnchor.value = { voiceId, pointIndex }
  }
  /**
   * MSR-D1 (owner 2026-07-23, req 1): Shift+click a vertex selects the inclusive range of points
   * between the anchor (last singly/Ctrl-selected point) and this one, UNION-ed with what is already
   * accumulated. Range is per-voice (MSR-D2): a Shift+click in a different voice than the anchor just
   * adds that one point and re-anchors there. The anchor is NOT moved by a range select, so repeated
   * Shift+clicks extend from the same origin.
   */
  function rangeMultiSelect(voiceId: number, pointIndex: number): void {
    const anchor = multiAnchor.value ?? selection.value
    if (anchor === null || anchor.voiceId !== voiceId) {
      toggleMultiSelect(voiceId, pointIndex) // seeds + re-anchors here (MSR-D2)
      return
    }
    const voice = voiceById(voiceId)
    if (voice === undefined) return
    const lo = Math.min(anchor.pointIndex, pointIndex)
    const hi = Math.max(anchor.pointIndex, pointIndex)
    const next = new Set(multiSelection.value)
    // GT10.42: seed the current single selection so a lone click + Shift-click already opens the table.
    const sel = selection.value
    if (sel !== null) next.add(multiSelectionKey(sel.voiceId, sel.pointIndex))
    for (let i = lo; i <= hi && i < voice.points.length; i++) next.add(multiSelectionKey(voiceId, i))
    multiSelection.value = next
    // anchor intentionally left in place — see the doc comment.
  }
  function clearMultiSelection(): void {
    multiSelection.value = new Set()
    multiAnchor.value = null
  }
  /** The multi-selection resolved to live point data (drops entries whose point no longer exists). */
  const multiSelectionPoints = computed(() => {
    const out: Array<{ voiceId: number; pointIndex: number; point: GTrackPoint }> = []
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const voiceId = Number(voiceIdStr)
      const pointIndex = Number(pointIndexStr)
      const p = voiceById(voiceId)?.points[pointIndex]
      if (p !== undefined) out.push({ voiceId, pointIndex, point: p })
    }
    return out
  })

  /**
   * GT3.15: keep the multi-selection's "voiceId:pointIndex" keys valid across array-shifting edits
   * elsewhere in the SAME voice — a single-point remove/insert shifts every later index by one.
   * (removeMultiSelection's own bulk removals don't need this: they clear the whole set after.)
   */
  function reindexMultiSelectionAfterRemoval(voiceId: number, removedIndex: number): void {
    if (multiSelection.value.size === 0) return
    const next = new Set<string>()
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const vId = Number(voiceIdStr)
      const pIdx = Number(pointIndexStr)
      if (vId !== voiceId || pIdx < removedIndex) { next.add(key); continue }
      if (pIdx === removedIndex) continue // that vertex is gone — drop it
      next.add(multiSelectionKey(vId, pIdx - 1))
    }
    multiSelection.value = next
  }
  function reindexMultiSelectionAfterInsert(voiceId: number, insertedIndex: number): void {
    if (multiSelection.value.size === 0) return
    const next = new Set<string>()
    for (const key of multiSelection.value) {
      const [voiceIdStr, pointIndexStr] = key.split(':')
      const vId = Number(voiceIdStr)
      const pIdx = Number(pointIndexStr)
      next.add(vId === voiceId && pIdx >= insertedIndex ? multiSelectionKey(vId, pIdx + 1) : key)
    }
    multiSelection.value = next
  }
  /**
   * GT3.15: a crossover re-sort (drag or the single-point dialog's time field) can move an
   * ARBITRARY range of points in the same voice — the model only reports the one explicitly-moved
   * point's new index, not how everything else shifted. Rather than risk a table row silently
   * pointing at the wrong vertex, drop that voice's multi-selection entries defensively.
   */
  function dropMultiSelectionForVoice(voiceId: number): void {
    if (multiSelection.value.size === 0) return
    const prefix = `${voiceId}:`
    if (![...multiSelection.value].some((k) => k.startsWith(prefix))) return
    const next = new Set([...multiSelection.value].filter((k) => !k.startsWith(prefix)))
    multiSelection.value = next
  }

  // AH2.1/AH2.4 (AH-D3/AH-D14): keyboard focus over the VISIBLE stack. Reads the lane ids straight
  // off `lanes` rather than off visibleLanes, so navigating does not depend on resolveLane's cache
  // and does not drag the schedule into the dependency (see the perf note below). Navigation itself
  // lives in TracksPanel — only it knows whether the overall graphs are on screen; the pure rules are
  // in lane-focus.ts.
  const visibleLaneIds = computed<number[]>(() =>
    lanes.value.filter((lane) => !lane.hidden && lane.modes.length > 0).map((lane) => lane.id),
  )
  const visibleLaneStops = computed<string[]>(() => visibleLaneIds.value.map(laneFocusStop))
  /** The focused LANE id, or null when the focus is absent, stale, or on an overall graph. */
  const focusedLaneId = computed<number | null>(() => {
    const id = laneIdOfFocusStop(clampFocus(visibleLaneStops.value, focusedStop.value))
    return id === null ? null : id
  })
  /** The focused lane, or null — already clamped, so a stale id never leaks to the UI. */
  const focusedLane = computed<ResolvedGTrackLane | null>(() => {
    const id = focusedLaneId.value
    if (id === null) return null
    return visibleLanes.value.find((lane) => lane.id === id) ?? null
  })
  function setFocusedStop(stop: string | null): void {
    focusedStop.value = stop
  }
  function setFocusedLane(id: number | null): void {
    focusedStop.value = id === null ? null : laneFocusStop(id)
  }
  // new-project NP4.1 (NP-D12): ТЕКУЩИЙ ГОЛОС — тот, к кому относятся разделы меню «Голос» и
  // «Точка» (а дальше — «Свойства», «Дублировать», «Удалить голос» из NP5.x). Само правило —
  // чистая функция в current-voice.ts, здесь только подвод фактов; тонкая обёртка нужна ровно
  // затем, чтобы правило можно было запереть без Vue.
  // Дорожка отдаёт РАЗРЕШЁННЫЕ голоса (`voices`), а не `voiceIds`: id, за которым голоса в
  // расписании нет, сделал бы раздел «Голос» живым с адресатом, которого voiceById не найдёт.
  const currentVoiceId = computed<number | null>(() => resolveCurrentVoiceId({
    focusedLaneVoiceIds: focusedLane.value === null ? null : focusedLane.value.voices.map((v) => v.id),
    selectedVoiceId: selection.value?.voiceId ?? null,
  }))

  /** AH2.1: фокус отдаём соседу ДО того, как список сожмётся — помощнику нужен ПРЕЖНИЙ порядок,
   *  чтобы знать, какая дорожка была «следующей» (то же делает removeLane, GT10.44). */
  function handOffFocus(aGoneLaneIds: readonly number[]): void {
    for (const id of aGoneLaneIds) {
      focusedStop.value = focusAfterRemoval(visibleLaneStops.value, laneFocusStop(id), focusedStop.value)
    }
  }

  /**
   * Эфемерное после того, как голос ИСЧЕЗ.
   *
   * Выделение на исчезнувшем голосе обязано сняться: индекс точки в голосе, которого нет, — ровно
   * тот способ показать не ту точку, из-за которого заведён step-selection (PS7.2).
   *
   * МИКС ЗДЕСЬ БОЛЬШЕ НЕ ЧИСТИТСЯ (NP7.6). До NP-D29 тут жило «решение NP1.4 про микс»: id
   * исчезнувшего голоса вычищался из множества исключённых, возвращённый отменой голос приходил в
   * микс ПО УМОЛЧАНИЮ, и «был исключён» удаления не переживало — осознанная потеря. Владелец выбрал
   * обратное («возвращать всё»), и исключение стало тем, чем уже был цвет с приглушением (NP5.5):
   * записью в lifecycle-дельте, которую переигрывает `applyLifecycleMix`. Уборка id на исчезновении
   * там же и осталась — у правила в voice-state-model.ts, одной строкой с возвратом.
   */
  function forgetDisappearedVoice(aVoiceId: number): void {
    if (selection.value?.voiceId === aVoiceId) selection.value = null
    if (multiAnchor.value?.voiceId === aVoiceId) multiAnchor.value = null
    dropMultiSelectionForVoice(aVoiceId)
  }

  return {
    selection,
    selectionForLane,
    selectPoint,
    clearSelection,
    multiSelection,
    multiAnchor,
    multiSelectionPoints,
    isMultiSelected,
    toggleMultiSelect,
    rangeMultiSelect,
    clearMultiSelection,
    reindexMultiSelectionAfterRemoval,
    reindexMultiSelectionAfterInsert,
    dropMultiSelectionForVoice,
    forgetDisappearedVoice,
    focusedStop,
    focusedLaneId,
    focusedLane,
    visibleLaneIds,
    visibleLaneStops,
    setFocusedStop,
    setFocusedLane,
    handOffFocus,
    currentVoiceId,
  }
}
