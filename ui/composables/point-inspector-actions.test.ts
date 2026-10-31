import { describe, expect, test } from 'bun:test'

import { applyPointInspectorAction, type PointInspectorApi } from './point-inspector-actions'
import type { PointInspectorAction } from './point-inspector-model'

// A recording double: every api method pushes `[method, ...args]` onto `calls`, so a test can assert
// exactly which authoritative call an action produced.
function makeApi(): { api: PointInspectorApi; calls: unknown[][] } {
  const calls: unknown[][] = []
  const rec = (name: string) => (...args: unknown[]): void => { calls.push([name, ...args]) }
  const api: PointInspectorApi = {
    commitForm: rec('commitForm'),
    endLiveEdit: rec('endLiveEdit'),
    selectPointNumber: rec('selectPointNumber'),
    setFollowViewport: rec('setFollowViewport'),
    deleteCurrentPoint: rec('deleteCurrentPoint'),
    addPointRight: rec('addPointRight'),
    undo: rec('undo'),
    redo: rec('redo'),
    commitRow: rec('commitRow'),
    commitRowTime: rec('commitRowTime'),
    commitAllRows: rec('commitAllRows'),
    deleteRows: rec('deleteRows'),
    insertAfter: rec('insertAfter'),
    appendPoint: rec('appendPoint'),
    pasteRows: rec('pasteRows'),
  }
  return { api, calls }
}

describe('applyPointInspectorAction (PI3.1)', () => {
  const form = { timeSec: 1, baseFreq: 200, beatFreq: 8, volL: 0.5, volR: 0.5 }
  const rowVals = { baseFreq: 100, beatFreq: 4, volL: 1, volR: 1 }

  const cases: ReadonlyArray<readonly [PointInspectorAction, unknown[]]> = [
    [{ kind: 'apply', values: form }, ['commitForm', form, false]],
    // pcm-viz PCV-D18: a typed value travels as the same action with `live`, and the end closes the edit.
    [{ kind: 'apply', values: form, live: true }, ['commitForm', form, true]],
    [{ kind: 'live-end' }, ['endLiveEdit']],
    // PN1.1 (point-number-nav): absolute positional number (PN-D10), selection-only (PN-D4).
    [{ kind: 'select-point-number', pointNumber: 7 }, ['selectPointNumber', 7]],
    // VF1.1 (viewport-follow-point, VF-D7): редакторская настройка — SET с явным значением, не тогл.
    [{ kind: 'set-follow-viewport', value: false }, ['setFollowViewport', false]],
    [{ kind: 'set-follow-viewport', value: true }, ['setFollowViewport', true]],
    [{ kind: 'delete-point' }, ['deleteCurrentPoint']],
    [{ kind: 'add-point-right' }, ['addPointRight']],
    [{ kind: 'undo' }, ['undo']],
    [{ kind: 'redo' }, ['redo']],
    [{ kind: 'apply-row', voiceId: 3, pointIndex: 2, values: rowVals }, ['commitRow', 3, 2, rowVals, false]],
    [{ kind: 'apply-row', voiceId: 3, pointIndex: 2, values: rowVals, live: true }, ['commitRow', 3, 2, rowVals, true]],
    [{ kind: 'apply-all-rows', rows: [{ voiceId: 3, pointIndex: 2, values: rowVals }] }, ['commitAllRows', [{ voiceId: 3, pointIndex: 2, values: rowVals }], false]],
    [{ kind: 'apply-all-rows', rows: [{ voiceId: 3, pointIndex: 2, values: rowVals }], live: true }, ['commitAllRows', [{ voiceId: 3, pointIndex: 2, values: rowVals }], true]],
    // TE3.2/TE3.4: the time cell and the Excel row operations reach the host through the same applier.
    [{ kind: 'apply-row-time', voiceId: 3, pointIndex: 2, timeSec: 7 }, ['commitRowTime', 3, 2, 7, false]],
    [{ kind: 'apply-row-time', voiceId: 3, pointIndex: 2, timeSec: 7, live: true }, ['commitRowTime', 3, 2, 7, true]],
    [{ kind: 'delete-rows', refs: [{ voiceId: 3, pointIndex: 2 }], mode: 'ripple' }, ['deleteRows', [{ voiceId: 3, pointIndex: 2 }], 'ripple']],
    [{ kind: 'insert-after', voiceId: 3, pointIndex: 2 }, ['insertAfter', 3, 2]],
    [{ kind: 'append-point', voiceId: 3 }, ['appendPoint', 3]],
    [
      { kind: 'paste-rows', voiceId: 3, pointIndex: 2, mode: 'in-place', block: [{ dtSec: 0, baseFreq: 1, beatFreqHalf: 2, volL: 1, volR: 1 }] },
      ['pasteRows', 3, 2, [{ dtSec: 0, baseFreq: 1, beatFreqHalf: 2, volL: 1, volR: 1 }], 'in-place'],
    ],
  ]

  for (const [action, expected] of cases) {
    test(`${action.kind} -> ${String(expected[0])}`, () => {
      const { api, calls } = makeApi()
      applyPointInspectorAction(action, api)
      expect(calls).toEqual([expected])
    })
  }
})
