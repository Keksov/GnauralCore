// graph-dragbars GD4.1 (GD-D6) — the one reorder gesture behind every drag bar in the tracks stack.
//
// Before this there were two hand-rolled copies of the same twelve lines (lane grips SI1.1, channel
// grips SF28.3): pointerdown → three window listeners → elementFromPoint → swap → remove listeners.
// GD4.2 needed a third and a fourth (a graph inside a track, a whole block among the tracks), so the
// gesture became a composable instead. Everything the copies lacked is here once:
//
//   * a start THRESHOLD, so a click on a stripe stays a click — grabbing a lane's stripe also
//     focuses that lane (AH2.1), and without a threshold every such click began a drag;
//   * ESC cancels, restoring whatever snapshot the caller took when the gesture began;
//   * AUTO-SCROLL near the scroller's edges — the stack is routinely taller than the window, and a
//     drag that cannot reach past the fold cannot move a graph where the owner wants it.
//
// What to swap with what stays with the caller (`targetAt` + `swap`): only it knows which list an id
// belongs to and where the boundary of "within one track" runs (GD-D8).

import { onBeforeUnmount, ref, type Ref } from 'vue'

/** Pointer travel that turns a press into a drag. Four pixels is the usual "not a click" distance
 *  and is small enough that a deliberate drag never feels stuck. */
export const DRAG_THRESHOLD_PX = 4
/** How close to an edge of the scroller the pointer must come before the stack starts moving. */
export const AUTOSCROLL_EDGE_PX = 32
/** Fastest auto-scroll, in pixels per animation frame (~14px at 60fps ≈ 840px/s). */
export const AUTOSCROLL_MAX_PX = 14

/** Has the pointer travelled far enough for this to be a drag rather than a click? */
export function passedThreshold(aDx: number, aDy: number, aThreshold: number = DRAG_THRESHOLD_PX): boolean {
  return aDx * aDx + aDy * aDy >= aThreshold * aThreshold
}

/**
 * How far to scroll this frame, given where the pointer is and where the scroller's edges are.
 * Negative = up. Ramps from 0 at the edge of the zone to the full speed at the very edge of the
 * scroller, so a pointer that only just enters the zone crawls instead of jumping. A scroller
 * shorter than two zones gets no auto-scroll at all: its two zones would overlap and every position
 * inside it would scroll somewhere.
 */
export function autoScrollStep(
  aPointerY: number,
  aTop: number,
  aBottom: number,
  aEdge: number = AUTOSCROLL_EDGE_PX,
  aMax: number = AUTOSCROLL_MAX_PX,
): number {
  if (aBottom - aTop <= 2 * aEdge) return 0
  if (aPointerY < aTop + aEdge) {
    const depth = Math.min(1, (aTop + aEdge - aPointerY) / aEdge)
    // Negated only when there is something to negate: `-Math.round(0.4)` is -0, which is not the
    // same value as 0 to Object.is (and so not to a test, nor to a `=== 0` guard written later).
    const step = Math.round(aMax * depth)
    return step === 0 ? 0 : -step
  }
  if (aPointerY > aBottom - aEdge) {
    const depth = Math.min(1, (aPointerY - (aBottom - aEdge)) / aEdge)
    return Math.round(aMax * depth)
  }
  return 0
}

/**
 * The decision of one hit-test: what to swap with (null = nothing), and the target to remember as
 * spent. A target is swapped with AT MOST ONCE until the pointer returns to the dragged item, and
 * that guard is required rather than cautious, for two reasons that both bite in practice.
 *
 * The DOM lags the model by a frame. A fast pointer produces several mousemoves over one target
 * before Vue has re-rendered the swap, and elementFromPoint keeps naming the target that has already
 * moved — swapping with it again puts the list straight back, so a quick drag reorders nothing at
 * all. Measured, not feared: the same drag reordered when the probe paused between moves and did
 * nothing when it did not.
 *
 * And when two items differ a lot in height, the item that just moved may not reach the pointer,
 * which lands on the target again and oscillates for as long as the button is held.
 *
 * Both stop once a spent target is ignored until the pointer is back over the dragged item — which
 * is also exactly the motion of dragging back the other way, so no legitimate swap is lost.
 */
export function resolveHit<T>(
  aDragId: T,
  aTarget: T | null,
  aSpent: T | null,
): { readonly swap: T | null; readonly spent: T | null } {
  if (aTarget === null) return { swap: null, spent: aSpent } // over nothing droppable: no news
  if (aTarget === aDragId) return { swap: null, spent: null } // back over ourselves: clear the guard
  if (aTarget === aSpent) return { swap: null, spent: aSpent }
  return { swap: aTarget, spent: aTarget }
}

export interface ReorderDragHooks<T> {
  /** The id under the pointer, or null when it is over nothing droppable. */
  readonly targetAt: (aX: number, aY: number) => T | null
  /** Move `aDragId` onto `aTargetId`. Called only for a target that differs from the dragged id. */
  readonly swap: (aDragId: T, aTargetId: T) => void
  /** The gesture really started (past the threshold) — take the snapshot Esc will restore. */
  readonly begin?: (aId: T) => void
  /** Esc, a pointercancel, or a lost pointer: put the snapshot back. */
  readonly cancel?: (aId: T) => void
  /** The gesture is over either way; `aCommitted` is false when it was cancelled. */
  readonly finish?: (aId: T, aCommitted: boolean) => void
  /** The element to auto-scroll while dragging near its edges. */
  readonly scroller?: () => HTMLElement | null
}

/**
 * One live reorder gesture. `dragging` is the id being moved, and it is set only once the threshold
 * is passed — bind highlighting to it and a plain click will not flash.
 */
export function useReorderDrag<T>(aHooks: ReorderDragHooks<T>): {
  readonly dragging: Ref<T | null>
  readonly start: (aId: T, aEvent: PointerEvent) => void
} {
  const dragging = ref<T | null>(null) as Ref<T | null>
  let pending: T | null = null
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  let rafId = 0
  /** The target already swapped with, ignored until the pointer is back over the dragged item. */
  let spentTarget: T | null = null

  function scrollFrame(): void {
    rafId = 0
    if (dragging.value === null) return
    const el = aHooks.scroller?.() ?? null
    if (el !== null) {
      const box = el.getBoundingClientRect()
      const step = autoScrollStep(lastY, box.top, box.bottom)
      if (step !== 0) {
        el.scrollTop += step
        // The stack moved under a pointer that did not: re-test, or a held-still pointer would
        // scroll past target after target without ever swapping.
        hitTest(lastX, lastY)
      }
    }
    rafId = requestAnimationFrame(scrollFrame)
  }

  function hitTest(aX: number, aY: number): void {
    const id = dragging.value
    if (id === null) return
    const decision = resolveHit(id, aHooks.targetAt(aX, aY), spentTarget)
    spentTarget = decision.spent
    if (decision.swap !== null) aHooks.swap(id, decision.swap)
  }

  function onMove(aEvent: PointerEvent): void {
    lastX = aEvent.clientX
    lastY = aEvent.clientY
    if (dragging.value === null) {
      const id = pending
      if (id === null) return
      if (!passedThreshold(aEvent.clientX - startX, aEvent.clientY - startY)) return
      pending = null
      dragging.value = id
      aHooks.begin?.(id)
      if (aHooks.scroller !== undefined && rafId === 0) rafId = requestAnimationFrame(scrollFrame)
    }
    hitTest(aEvent.clientX, aEvent.clientY)
  }

  function stop(aCancelled: boolean): void {
    const id = dragging.value
    if (rafId !== 0) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    window.removeEventListener('keydown', onKey, true)
    pending = null
    spentTarget = null
    dragging.value = null
    if (id === null) return // released before the threshold: it was a click, nothing to report
    if (aCancelled) aHooks.cancel?.(id)
    aHooks.finish?.(id, !aCancelled)
  }

  function onUp(): void {
    stop(false)
  }
  function onCancel(): void {
    stop(true)
  }
  function onKey(aEvent: KeyboardEvent): void {
    if (aEvent.key !== 'Escape') return
    // Capture phase and stopped here: mid-gesture Escape belongs to the gesture, not to whatever
    // dialog or selection the editor would otherwise close with it.
    aEvent.preventDefault()
    aEvent.stopPropagation()
    stop(true)
  }

  function start(aId: T, aEvent: PointerEvent): void {
    // preventDefault, not stopPropagation: the press must keep bubbling so grabbing a lane's stripe
    // still focuses that lane (AH2.1) — the very reason the threshold above exists.
    aEvent.preventDefault()
    stop(true) // a stray previous gesture (a pointerup we never saw) must not outlive this one
    pending = aId
    startX = aEvent.clientX
    startY = aEvent.clientY
    lastX = aEvent.clientX
    lastY = aEvent.clientY
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }

  onBeforeUnmount(() => stop(true))

  return { dragging, start }
}
