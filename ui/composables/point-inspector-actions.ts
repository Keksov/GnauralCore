// PI3.1 (point-inspector-panel): the authoritative PointInspectorAction -> state mapping, shared by the
// in-window adapter (PointInspectorPanel) and the detached-window parent (PointInspectorDialog). It is a
// total, side-effect-only function: no dialogs, no notifications. The dependencies are typed structurally
// (not via the composable return types) so the applier stays trivially unit-testable with fakes and free
// of Vue/Pinia imports.
import type {
  PointClipboardEntry,
  PointFormValues,
  PointInspectorAction,
  PointRowValues,
  PointTailMode,
} from './point-inspector-model'

export interface PointInspectorApi {
  /** Commit the single-point form to the current target (one undo unit). PCV-D18: `live` — the
   *  value typed so far, shown at once inside the form's open edit (the commit closes it). */
  readonly commitForm: (values: PointFormValues, live?: boolean) => void
  /** PCV-D18: close the open live field edit as one journal step (no-op without one). */
  readonly endLiveEdit: () => void
  /** PN1.1: navigate to the point with this 1-based positional number (clamped by the composable). */
  readonly selectPointNumber: (pointNumber: number) => void
  /** VF1.1 (VF-D7): set the «Показывать выбранную точку» editor setting to an explicit value. */
  readonly setFollowViewport: (value: boolean) => void
  readonly deleteCurrentPoint: () => void
  readonly addPointRight: () => void
  readonly undo: () => void
  readonly redo: () => void
  readonly commitRow: (voiceId: number, pointIndex: number, values: PointRowValues, live?: boolean) => void
  /** TE3.2 (TE-D7): a row's clamped TIME. Separate from commitRow, whose patch is value-only. */
  readonly commitRowTime: (voiceId: number, pointIndex: number, timeSec: number, live?: boolean) => void
  readonly commitAllRows: (rows: readonly { readonly voiceId: number; readonly pointIndex: number; readonly values: PointRowValues; readonly timeSec?: number }[], live?: boolean) => void
  // TE3.4: the Excel row operations. The tail mode arrives already resolved (the table owns the
  // dialog), so these are plain state changes like everything else here.
  readonly deleteRows: (refs: readonly { readonly voiceId: number; readonly pointIndex: number }[], mode: PointTailMode) => void
  readonly insertAfter: (voiceId: number, pointIndex: number) => void
  readonly appendPoint: (voiceId: number) => void
  readonly pasteRows: (voiceId: number, pointIndex: number, block: readonly PointClipboardEntry[], mode: PointTailMode) => void
}

export function applyPointInspectorAction(action: PointInspectorAction, api: PointInspectorApi): void {
  switch (action.kind) {
    case 'apply':
      api.commitForm(action.values, action.live === true)
      break
    case 'live-end':
      api.endLiveEdit()
      break
    case 'select-point-number':
      api.selectPointNumber(action.pointNumber)
      break
    case 'set-follow-viewport':
      api.setFollowViewport(action.value)
      break
    case 'delete-point':
      api.deleteCurrentPoint()
      break
    case 'add-point-right':
      api.addPointRight()
      break
    case 'undo':
      api.undo()
      break
    case 'redo':
      api.redo()
      break
    case 'apply-row':
      api.commitRow(action.voiceId, action.pointIndex, action.values, action.live === true)
      break
    case 'apply-row-time':
      api.commitRowTime(action.voiceId, action.pointIndex, action.timeSec, action.live === true)
      break
    case 'apply-all-rows':
      api.commitAllRows(action.rows, action.live === true)
      break
    case 'delete-rows':
      api.deleteRows(action.refs, action.mode)
      break
    case 'insert-after':
      api.insertAfter(action.voiceId, action.pointIndex)
      break
    case 'append-point':
      api.appendPoint(action.voiceId)
      break
    case 'paste-rows':
      api.pasteRows(action.voiceId, action.pointIndex, action.block, action.mode)
      break
  }
}
