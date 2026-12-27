import { describe, expect, test } from 'bun:test'

import { applyTrackEditorAction, type TrackEditorApi } from './track-editor-actions'
import { EMPTY_TRACK_EDITOR_SNAPSHOT, type TrackEditorAction } from './track-editor-model'

// A recording double: every api method pushes `[method, ...args]` onto `calls`, so a test can assert
// exactly which authoritative call an action produced (the point-inspector applier's test shape).
function makeApi(): { api: TrackEditorApi; calls: unknown[][] } {
  const calls: unknown[][] = []
  const rec = (name: string) => (...args: unknown[]): void => { calls.push([name, ...args]) }
  const api: TrackEditorApi = {
    setVoiceDescription: rec('setVoiceDescription'),
    setVoiceMono: rec('setVoiceMono'),
    setVoiceOwnValue: rec('setVoiceOwnValue'),
    setVoiceMuted: rec('setVoiceMuted'),
    applyTableAction: rec('applyTableAction'),
    undo: rec('undo'),
    redo: rec('redo'),
    toggleHistory: rec('toggleHistory'),
    closePanel: rec('closePanel'),
    pickAudioFile: rec('pickAudioFile'),
  }
  return { api, calls }
}

describe('applyTrackEditorAction (TD1.1)', () => {
  const rowVals = { baseFreq: 100, beatFreq: 4, volL: 1, volR: 1 }
  const tableAction = { kind: 'apply-row', voiceId: 3, pointIndex: 2, values: rowVals } as const

  const cases: ReadonlyArray<readonly [TrackEditorAction, unknown[]]> = [
    [{ kind: 'rename', voiceId: 3, description: 'bass' }, ['setVoiceDescription', 3, 'bass']],
    [{ kind: 'set-mono', voiceId: 3, mono: true }, ['setVoiceMono', 3, true]],
    [{ kind: 'set-own', voiceId: 3, key: 'noiseColor', value: 'brown' }, ['setVoiceOwnValue', 3, 'noiseColor', 'brown']],
    // TD-D6: mute leaves the model path entirely — the host turns this into a voice-state patch.
    [{ kind: 'set-mute', voiceId: 3, muted: true }, ['setVoiceMuted', 3, true]],
    // The point table's own action rides inside ONE editor action, unwrapped here.
    [{ kind: 'table', action: tableAction }, ['applyTableAction', tableAction]],
    [{ kind: 'undo' }, ['undo']],
    [{ kind: 'redo' }, ['redo']],
    [{ kind: 'toggle-history' }, ['toggleHistory']],
    [{ kind: 'close-panel' }, ['closePanel']],
    // PVF4.2 (F-0036) добавил ручку в контракт, а в двойник и в таблицу — нет: ветка applier-а ехала
    // без замка, и вскрыла это только проверка типов теста (F-0066).
    [{ kind: 'pick-audio-file', voiceId: 3 }, ['pickAudioFile', 3]],
  ]

  for (const [action, expected] of cases) {
    test(`${action.kind} -> ${String(expected[0])}`, () => {
      const { api, calls } = makeApi()
      applyTrackEditorAction(action, api)
      expect(calls).toEqual([expected])
    })
  }

  // TD-D7: what crosses the bridge must survive structuredClone. A Vue proxy or a function here would
  // throw in the SENDER's catch and kill the panel silently, so the contract is asserted, not assumed.
  test('every action kind is structured-cloneable', () => {
    for (const [action] of cases) {
      expect(structuredClone(action)).toEqual(action)
    }
  })

  test('the empty snapshot is structured-cloneable too', () => {
    expect(structuredClone(EMPTY_TRACK_EDITOR_SNAPSHOT)).toEqual(EMPTY_TRACK_EDITOR_SNAPSHOT)
  })
})
