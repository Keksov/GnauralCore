// JF3.3: the derived track-history view — projection, cursor mapping, state reconstruction. The
// steps come from a REAL GTrackModel (not hand-built deltas), so the compact point-delta form and
// the whole-voice form are both the production article.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { GTrackModel, pointFieldsEqual } from './gtrack-model'
import { filteredCursor, filterStepsForVoices, reconstructVoiceStates, type TrackVoiceState } from './track-history-view'

function entry(startSec: number, endSec: number): GnauralScheduleEntry {
  return {
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200,
    baseFreqEnd: 200,
    beatFreqHalfStart: 5,
    beatFreqHalfEnd: 5,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  }
}

function twoVoiceData(): GnauralScheduleData {
  const voice = (id: number, description: string): GnauralScheduleData['voices'][number] => ({
    id,
    type: 'tone',
    typeIndex: 0,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 20,
    entryCount: 2,
    entries: [entry(0, 10), entry(10, 20)],
  })
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 20, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 2,
    voices: [voice(7, 'alpha'), voice(8, 'beta')],
  }
}

function stateOf(m: GTrackModel, voiceId: number): TrackVoiceState {
  const v = m.schedule.voices.find((x) => x.id === voiceId)!
  return { description: v.description, mono: v.mono, points: v.points }
}

function samePoints(a: TrackVoiceState, b: TrackVoiceState): boolean {
  return a.points.length === b.points.length && a.points.every((p, i) => pointFieldsEqual(p, b.points[i]!))
}

/** A model with four steps: v7 point edit, v8 point edit, a GROUP edit touching both, v7 rename. */
function editedModel(): { m: GTrackModel; original7: TrackVoiceState; original8: TrackVoiceState } {
  const m = new GTrackModel(twoVoiceData())
  const original7 = stateOf(m, 7)
  const original8 = stateOf(m, 8)
  m.edit(() => m.setPointField(7, 1, 'baseFreq', 250)) // step 1: v7 only
  m.edit(() => m.setPointField(8, 1, 'volL', 0.5)) // step 2: v8 only
  m.edit(() => { // step 3: group edit across both voices
    m.setPointField(7, 0, 'beatFreqHalf', 6)
    m.setPointField(8, 0, 'beatFreqHalf', 7)
  })
  m.edit(() => m.setVoiceDescription(7, 'alpha renamed')) // step 4: whole-voice delta
  return { m, original7, original8 }
}

describe('filterStepsForVoices (JF-D4: the per-track projection of the main journal)', () => {
  test('drops foreign steps, splits group steps, rebuilds the label', () => {
    const { m } = editedModel()
    const rows = filterStepsForVoices(m.historySteps, new Set([7]))
    expect(rows.length).toBe(3) // v8-only step is invisible to this track
    expect(rows.map((r) => r.globalPosition)).toEqual([1, 3, 4])
    const group = rows[1]!
    expect(group.step.voices.length).toBe(1) // the v8 half of the group edit is gone
    expect(group.step.voices[0]!.voiceId).toBe(7)
    expect(group.step.label).toBe('alpha') // rebuilt: never names the foreign voice
  })
})

describe('filteredCursor', () => {
  test('maps the global cursor into the filtered view', () => {
    const { m } = editedModel()
    const rows = filterStepsForVoices(m.historySteps, new Set([7]))
    expect(filteredCursor(rows, 4)).toBe(3)
    expect(filteredCursor(rows, 3)).toBe(2)
    expect(filteredCursor(rows, 2)).toBe(1) // global step 2 is v8's — not a visible row
    expect(filteredCursor(rows, 1)).toBe(1)
    expect(filteredCursor(rows, 0)).toBe(0)
  })
})

describe('reconstructVoiceStates (JF-D12: the compensating restore source)', () => {
  test('walking down to position 0 restores the original state through both delta forms', () => {
    const { m, original7 } = editedModel()
    const rows = filterStepsForVoices(m.historySteps, new Set([7]))
    const current = new Map([[7, stateOf(m, 7)]])
    const states = reconstructVoiceStates(current, rows, rows.length, 0)
    const restored = states.get(7)!
    expect(restored.description).toBe('alpha') // the rename (whole-voice delta) reversed
    expect(samePoints(restored, original7)).toBe(true) // both point edits (compact deltas) reversed
  })

  test('walking up from 0 into the redo tail reproduces the current state', () => {
    const { m, original7 } = editedModel()
    const rows = filterStepsForVoices(m.historySteps, new Set([7]))
    const atZero = new Map([[7, original7]])
    const states = reconstructVoiceStates(atZero, rows, 0, rows.length)
    const forward = states.get(7)!
    expect(forward.description).toBe('alpha renamed')
    expect(samePoints(forward, stateOf(m, 7))).toBe(true)
  })

  test('a voice untouched by the walked rows is absent from the result', () => {
    const { m } = editedModel()
    const rows = filterStepsForVoices(m.historySteps, new Set([7, 8]))
    // Walk down ONE row (the rename) — it touches only v7.
    const current = new Map([[7, stateOf(m, 7)], [8, stateOf(m, 8)]])
    const states = reconstructVoiceStates(current, rows, rows.length, rows.length - 1)
    expect(states.has(7)).toBe(true)
    expect(states.has(8)).toBe(false)
  })
})

// new-project NP-D6: у голоса появился жизненный цикл, и производный вид журнала обязан его
// пережить. Два вопроса, и оба про ГРАНИЦУ существования голоса, а не про его значения:
//  * вниз, к позиции, где голоса ещё не было, — состояние обязано СКАЗАТЬ об этом (`null`), а не
//    промолчать: молчание здесь уже занято смыслом «строки голос не трогали».
//  * вверх, из позиции, где голоса не было, — строку нельзя пропускать за отсутствием предыдущего
//    состояния: дельта жизненного цикла несёт голос целиком, ей предыдущее и не нужно.
describe('жизненный цикл голоса в производном виде (NP-D6)', () => {
  const addedSpec = {
    type: 'tone', typeIndex: 0, description: 'добавленный', mono: false,
    color: null as string | null, audioFilePath: '',
    points: [
      { timeSec: 0, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
      { timeSec: 5, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
      { timeSec: 10, baseFreq: 300, beatFreqHalf: 3, volL: 0.5, volR: 0.5 },
    ],
  }

  /** Модель с двумя шагами: добавление голоса 9 и правка точки в нём. */
  function modelWithAddedVoice(): { m: GTrackModel; addedId: number } {
    const m = new GTrackModel(twoVoiceData())
    let addedId = -1
    m.edit(() => { addedId = m.addVoice(addedSpec) }, 'voice-add')
    m.edit(() => m.setPointField(addedId, 1, 'baseFreq', 250), 'point-edit')
    return { m, addedId }
  }

  test('вниз до позиции 0: у голоса, которого там не было, состояние — null', () => {
    const { m, addedId } = modelWithAddedVoice()
    const rows = filterStepsForVoices(m.historySteps, new Set([7, 8, addedId]))
    expect(rows.length).toBe(2)

    const states = reconstructVoiceStates(new Map([[addedId, stateOf(m, addedId)]]), rows, rows.length, 0)
    expect(states.has(addedId)).toBe(true) // голос НАЗВАН…
    expect(states.get(addedId)).toBeNull() // …и сказано, что его там не было
  })

  test('вверх из позиции 0: голос собирается из дельты, хотя предыдущего состояния нет', () => {
    const { m, addedId } = modelWithAddedVoice()
    const rows = filterStepsForVoices(m.historySteps, new Set([7, 8, addedId]))

    // В исходном состоянии голоса НЕТ — ровно то, что видит панель, стоя на позиции 0.
    const states = reconstructVoiceStates(new Map<number, TrackVoiceState>(), rows, 0, rows.length)
    const restored = states.get(addedId)
    expect(restored).not.toBeNull()
    expect(restored!.description).toBe('добавленный')
    expect(samePoints(restored!, stateOf(m, addedId))).toBe(true) // включая правку точки поверх
  })

  test('ярлык отфильтрованной строки берёт имя из самого голоса', () => {
    const m = new GTrackModel(twoVoiceData())
    let addedId = -1
    m.edit(() => {
      m.setPointField(7, 1, 'baseFreq', 250) // чужой для трека голос — он отфильтруется
      addedId = m.addVoice(addedSpec)
    }, 'voice-add')

    const rows = filterStepsForVoices(m.historySteps, new Set([addedId]))
    expect(rows.length).toBe(1)
    expect(rows[0]!.step.voices.length).toBe(1)
    expect(rows[0]!.step.label).toBe('добавленный') // перестроен, чужого голоса не называет
  })
})
