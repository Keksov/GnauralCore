// Замок на правила NP1.4 (NP-D6): «remove вычищает voiceId из дорожек и удаляет опустевшие; undo
// возвращает голос в те же дорожки на те же позиции, воссоздавая удалённые дорожки по снимку».
//
// Проверяется ЧИСТАЯ половина — та, где правило и живёт. Слой дорожек её только зовёт; его замок
// (np14-voice-lanes.test.ts) стережёт связку с моделью и журналом, а не сами правила: разделение то
// же, что у step-selection (PS7.2), и по той же причине — промах здесь тихий в обе стороны.
import { describe, expect, test } from 'bun:test'

import type { GTrackUndoStep, GTrackVoiceLaneRef, GTrackVoiceLaneSnapshot } from './gtrack-model'
import {
  laneRefsForVoice,
  lanesAfterLifecycleStep,
  lanesAfterVoiceRemoved,
  lanesAfterVoiceRestored,
  stepLifecycleVoices,
} from './voice-lifecycle-lanes'

/** Дорожка стенда: обязательный минимум правила плюс поля, которые оно обязано ПЕРЕНЕСТИ как есть. */
interface TestLane {
  id: number
  voiceIds: number[]
  modes: string[]
  soloMode: string
  curveHeight?: number
}

const lane = (id: number, voiceIds: number[], over: Partial<TestLane> = {}): TestLane => ({
  id,
  voiceIds,
  modes: ['base'],
  soloMode: 'off',
  ...over,
})

/** Снимок стенда — сохранённый вид дорожки БЕЗ снимаемого голоса плюс место в списке. Форма ровно
 *  та, которую кладёт композабл (storedLaneSnapshot + laneIndex). */
const snapshotOf = (aVoiceId: number) => (aLane: TestLane, aIndex: number): GTrackVoiceLaneSnapshot => ({
  ...aLane,
  voiceIds: aLane.voiceIds.filter((id) => id !== aVoiceId),
  laneIndex: aIndex,
} as unknown as GTrackVoiceLaneSnapshot)

/** Разбор снимка обратно в дорожку — роль mapStoredLane в композабле. */
const fromSnapshot = (aSnapshot: GTrackVoiceLaneSnapshot): TestLane => {
  const raw = aSnapshot as unknown as TestLane & { laneIndex: number }
  return lane(raw.id, raw.voiceIds.slice(), { modes: raw.modes.slice(), soloMode: raw.soloMode, curveHeight: raw.curveHeight })
}

const step = (...aDeltas: unknown[]): Pick<GTrackUndoStep, 'voices'> =>
  ({ voices: aDeltas } as unknown as Pick<GTrackUndoStep, 'voices'>)

/** Минимальная lifecycle-дельта: правилу нужны только op, voiceId и lanes. */
const lifecycle = (op: 'add' | 'remove', voiceId: number, lanes: GTrackVoiceLaneRef[]): unknown =>
  ({ voiceId, op, index: 0, voice: { id: voiceId, points: [] }, lanes })

const ids = (aLanes: readonly TestLane[]): number[] => aLanes.map((l) => l.id)

describe('laneRefsForVoice — членство, уезжающее в дельту', () => {
  test('голос из СЕРЕДИНЫ дорожки: позиция записана, снимка нет — дорожка переживёт удаление', () => {
    const lanes = [lane(1, [7, 8, 9])]
    expect(laneRefsForVoice(lanes, 8, snapshotOf(8))).toEqual([{ laneId: 1, position: 1 }])
  })

  test('голос в ДВУХ дорожках: по ссылке на каждую, со своей позицией', () => {
    const lanes = [lane(1, [7, 8, 9]), lane(2, [5]), lane(3, [8, 4])]
    expect(laneRefsForVoice(lanes, 8)).toEqual([
      { laneId: 1, position: 1 },
      { laneId: 3, position: 0 },
    ])
  })

  test('дорожка, которую удаление ОПУСТОШИТ, несёт снимок — и снимок уже без этого голоса', () => {
    const lanes = [lane(1, [7, 8]), lane(2, [8], { soloMode: 'wave', curveHeight: 91 })]
    const refs = laneRefsForVoice(lanes, 8, snapshotOf(8))
    expect(refs[0]).toEqual({ laneId: 1, position: 1 }) // переживёт — воссоздавать нечего
    expect(refs[1]?.laneId).toBe(2)
    expect(refs[1]?.position).toBe(0)
    const snapshot = refs[1]?.lane as unknown as TestLane & { laneIndex: number }
    expect(snapshot.laneIndex).toBe(1)
    expect(snapshot.voiceIds).toEqual([])
    expect(snapshot.soloMode).toBe('wave')
    expect(snapshot.curveHeight).toBe(91)
  })

  test('без снимающей функции снимков нет вовсе — членство остаётся дешёвым', () => {
    expect(laneRefsForVoice([lane(2, [8])], 8)).toEqual([{ laneId: 2, position: 0 }])
  })

  test('повтор голоса в дорожке даёт ссылку на КАЖДОЕ вхождение', () => {
    expect(laneRefsForVoice([lane(1, [8, 7, 8])], 8)).toEqual([
      { laneId: 1, position: 0 },
      { laneId: 1, position: 2 },
    ])
  })
})

describe('lanesAfterVoiceRemoved — голос исчез', () => {
  test('из середины дорожки с тремя голосами: остальные не сдвинулись друг относительно друга', () => {
    const lanes = [lane(1, [7, 8, 9])]
    const out = lanesAfterVoiceRemoved(lanes, 8)
    expect(out.lanes[0]?.voiceIds).toEqual([7, 9])
    expect(out.removed).toEqual([])
  })

  test('опустевшая дорожка УХОДИТ и названа; соседи остаются', () => {
    const lanes = [lane(1, [7]), lane(2, [8]), lane(3, [8, 9])]
    const out = lanesAfterVoiceRemoved(lanes, 8)
    expect(ids(out.lanes)).toEqual([1, 3])
    expect(ids(out.removed)).toEqual([2])
    expect(out.lanes[1]?.voiceIds).toEqual([9])
  })

  test('пустая ИЗНАЧАЛЬНО дорожка («+ дорожка», GT10.14) не трогается', () => {
    const lanes = [lane(1, []), lane(2, [8])]
    const out = lanesAfterVoiceRemoved(lanes, 8)
    expect(ids(out.lanes)).toEqual([1])
    expect(ids(out.removed)).toEqual([2])
  })

  test('нетронутые дорожки возвращаются ТЕМИ ЖЕ ссылками — на них стоит кэш resolveLane', () => {
    const untouched = lane(1, [7])
    const out = lanesAfterVoiceRemoved([untouched, lane(2, [8])], 8)
    expect(out.lanes[0]).toBe(untouched)
  })

  test('голоса в дорожках нет — раскладка не меняется', () => {
    const lanes = [lane(1, [7]), lane(2, [9])]
    const out = lanesAfterVoiceRemoved(lanes, 8)
    expect(out.lanes).toEqual(lanes)
    expect(out.removed).toEqual([])
  })
})

describe('lanesAfterVoiceRestored — голос вернулся', () => {
  test('на ТУ ЖЕ позицию в середине дорожки', () => {
    const refs = laneRefsForVoice([lane(1, [7, 8, 9])], 8, snapshotOf(8))
    const back = lanesAfterVoiceRestored([lane(1, [7, 9])], 8, refs, fromSnapshot)
    expect(back[0]?.voiceIds).toEqual([7, 8, 9])
  })

  test('в ОБЕ дорожки, каждая на свою позицию', () => {
    const before = [lane(1, [7, 8, 9]), lane(3, [4, 5, 8])]
    const refs = laneRefsForVoice(before, 8, snapshotOf(8))
    const after = lanesAfterVoiceRemoved(before, 8).lanes
    const back = lanesAfterVoiceRestored(after, 8, refs, fromSnapshot)
    expect(back[0]?.voiceIds).toEqual([7, 8, 9])
    expect(back[1]?.voiceIds).toEqual([4, 5, 8])
  })

  test('опустевшая дорожка воссоздаётся на ПРЕЖНЕМ индексе списка и с прежней настройкой', () => {
    const before = [lane(1, [7]), lane(2, [8], { modes: ['volume', 'beat'], soloMode: 'wave', curveHeight: 77 }), lane(3, [9])]
    const refs = laneRefsForVoice(before, 8, snapshotOf(8))
    const after = lanesAfterVoiceRemoved(before, 8).lanes
    expect(ids(after)).toEqual([1, 3])

    const back = lanesAfterVoiceRestored(after, 8, refs, fromSnapshot)
    expect(ids(back)).toEqual([1, 2, 3]) // ровно на прежнем месте, а не в хвосте
    expect(back[1]?.voiceIds).toEqual([8])
    expect(back[1]?.modes).toEqual(['volume', 'beat'])
    expect(back[1]?.soloMode).toBe('wave')
    expect(back[1]?.curveHeight).toBe(77)
  })

  test('две опустевшие дорожки возвращаются каждая на своё место', () => {
    const before = [lane(1, [8]), lane(2, [7]), lane(3, [8])]
    const refs = laneRefsForVoice(before, 8, snapshotOf(8))
    const after = lanesAfterVoiceRemoved(before, 8).lanes
    expect(ids(after)).toEqual([2])
    expect(ids(lanesAfterVoiceRestored(after, 8, refs, fromSnapshot))).toEqual([1, 2, 3])
  })

  test('ссылка БЕЗ снимка на дорожку, которой уже нет, молча пропускается', () => {
    const back = lanesAfterVoiceRestored([lane(1, [7])], 8, [{ laneId: 42, position: 0 }], fromSnapshot)
    expect(ids(back)).toEqual([1])
    expect(back[0]?.voiceIds).toEqual([7])
  })

  test('повторное применение не удваивает голос', () => {
    const refs = laneRefsForVoice([lane(1, [7, 8])], 8, snapshotOf(8))
    const once = lanesAfterVoiceRestored([lane(1, [7])], 8, refs, fromSnapshot)
    expect(lanesAfterVoiceRestored(once, 8, refs, fromSnapshot)[0]?.voiceIds).toEqual([7, 8])
  })

  test('повтор голоса восстанавливается обоими вхождениями', () => {
    const before = [lane(1, [8, 7, 8])]
    const refs = laneRefsForVoice(before, 8, snapshotOf(8))
    const after = lanesAfterVoiceRemoved(before, 8).lanes
    expect(after[0]?.voiceIds).toEqual([7])
    expect(lanesAfterVoiceRestored(after, 8, refs, fromSnapshot)[0]?.voiceIds).toEqual([8, 7, 8])
  })
})

describe('stepLifecycleVoices — что шаг убирает и что возвращает', () => {
  const both = step(lifecycle('remove', 1, []), lifecycle('add', 2, []), { voiceId: 3, description: 'x', points: [] })

  test('отмена: add исчезает, remove возвращается; точечная дельта не в счёт', () => {
    const out = stepLifecycleVoices(both, 'undo')
    expect(out.disappearing.map((d) => d.voiceId)).toEqual([2])
    expect(out.appearing.map((d) => d.voiceId)).toEqual([1])
  })

  test('повтор зеркален', () => {
    const out = stepLifecycleVoices(both, 'redo')
    expect(out.disappearing.map((d) => d.voiceId)).toEqual([1])
    expect(out.appearing.map((d) => d.voiceId)).toEqual([2])
  })

  test('шага нет или он без lifecycle-дельт — оба списка пусты', () => {
    expect(stepLifecycleVoices(undefined, 'undo')).toEqual({ disappearing: [], appearing: [] })
    expect(stepLifecycleVoices(step({ voiceId: 3, description: 'x', points: [] }), 'undo'))
      .toEqual({ disappearing: [], appearing: [] })
  })
})

describe('lanesAfterLifecycleStep — шаг целиком', () => {
  test('отмена удаления возвращает голос и воссоздаёт дорожку; повтор зеркален', () => {
    const before = [lane(1, [7]), lane(2, [8], { soloMode: 'both' }), lane(3, [8, 9])]
    const refs = laneRefsForVoice(before, 8, snapshotOf(8))
    const after = lanesAfterVoiceRemoved(before, 8).lanes
    const removeStep = step(lifecycle('remove', 8, refs))

    const undone = lanesAfterLifecycleStep(after, removeStep, 'undo', fromSnapshot)
    expect(ids(undone)).toEqual([1, 2, 3])
    expect(undone[1]?.voiceIds).toEqual([8])
    expect(undone[1]?.soloMode).toBe('both')
    expect(undone[2]?.voiceIds).toEqual([8, 9])

    const redone = lanesAfterLifecycleStep(undone, removeStep, 'redo', fromSnapshot)
    expect(ids(redone)).toEqual([1, 3])
    expect(redone[1]?.voiceIds).toEqual([9])
  })

  test('отмена ДОБАВЛЕНИЯ вычищает голос и убирает заведённую им дорожку; повтор возвращает обе', () => {
    // Так это записывает addVoice: дорожка заведена под новый голос, снимок — она же, но пустая.
    const addRefs: GTrackVoiceLaneRef[] = [{
      laneId: 5,
      position: 0,
      lane: { ...lane(5, [], { modes: ['beat'], soloMode: 'off' }), laneIndex: 1 } as unknown as GTrackVoiceLaneSnapshot,
    }]
    const withVoice = [lane(1, [7]), lane(5, [12], { modes: ['beat'] })]
    const addStep = step(lifecycle('add', 12, addRefs))

    const undone = lanesAfterLifecycleStep(withVoice, addStep, 'undo', fromSnapshot)
    expect(ids(undone)).toEqual([1])

    const redone = lanesAfterLifecycleStep(undone, addStep, 'redo', fromSnapshot)
    expect(ids(redone)).toEqual([1, 5])
    expect(redone[1]?.voiceIds).toEqual([12])
    expect(redone[1]?.modes).toEqual(['beat'])
  })

  test('шаг с ДВУМЯ lifecycle-дельтами (замена голоса): сперва исчезновения, потом возвращения', () => {
    // Один жест: голос 8 убран (его дорожка 2 опустела), голос 12 добавлен в новую дорожку 5.
    const before = [lane(1, [7]), lane(2, [8], { soloMode: 'wave' }), lane(3, [9])]
    const removeRefs = laneRefsForVoice(before, 8, snapshotOf(8))
    const addRefs: GTrackVoiceLaneRef[] = [{
      laneId: 5,
      position: 0,
      lane: { ...lane(5, []), laneIndex: 2 } as unknown as GTrackVoiceLaneSnapshot,
    }]
    const afterGesture = [lane(1, [7]), lane(3, [9]), lane(5, [12])]
    const replaceStep = step(lifecycle('remove', 8, removeRefs), lifecycle('add', 12, addRefs))

    const undone = lanesAfterLifecycleStep(afterGesture, replaceStep, 'undo', fromSnapshot)
    // Дорожка 5 ушла (отмена добавления), дорожка 2 вернулась на индекс 1 — то есть список тот же,
    // что был до жеста. Порядок «сперва все исчезновения» — ровно то, что делает индекс снимка верным.
    expect(ids(undone)).toEqual([1, 2, 3])
    expect(undone[1]?.voiceIds).toEqual([8])
    expect(undone[1]?.soloMode).toBe('wave')

    const redone = lanesAfterLifecycleStep(undone, replaceStep, 'redo', fromSnapshot)
    expect(ids(redone)).toEqual([1, 3, 5])
    expect(redone[2]?.voiceIds).toEqual([12])
  })

  test('шаг без lifecycle-дельт раскладку не меняет', () => {
    const lanes = [lane(1, [7, 8])]
    const out = lanesAfterLifecycleStep(lanes, step({ voiceId: 7, description: 'x', points: [] }), 'undo', fromSnapshot)
    expect(out).toEqual(lanes)
    expect(out[0]).toBe(lanes[0]!)
  })
})
