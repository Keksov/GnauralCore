// F-0003: дельта, записанная в чужом пространстве идентификаторов, НЕ ДОЛЖНА склеивать массив.
//
// Диагноз снят с журнала владельца: коммиты kind=checkout несут дельту вида «удалить все 36 точек и
// вставить 37» — id «после» не пересекаются с id «до». Такая дельта верно описывает ПЕРЕХОД, но при
// проигрывании на состоянии с ТРЕТЬИМ набором id applyPointsDeltaSide удаляет только те точки, чьи
// id названы (то есть ни одной), а вставляет ВСЕ — и массив склеивается из двух состояний.
//
// Замок пишется ДО починки и обязан на текущем коде падать (дисциплина PEC-D4).
import { describe, expect, test } from 'bun:test'
import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'

import {
  GTrackModel,
  applyPointsDeltaSide,
  pointsDeltaApplicable,
  isPointsDelta,
} from './gtrack-model'

/** Те же помощники, что в gtrack-model.test.ts — форма расписания у модели своя и строгая. */
const entry = (startSec: number, endSec: number, over: Partial<GnauralScheduleEntry> = {}): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: 200, baseFreqEnd: 200,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
  ...over,
})

const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 10), entry(10, 25), entry(25, 45), entry(45, 60)]
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 60, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{
      id: 7, type: 'tone', typeIndex: 0, description: 'voice',
      hidden: false, muted: false, mono: false, color: '#abcdef', audioFilePath: '',
      totalDurationSec: 60, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData
}
const VOICE_ID = 7

describe('F-0003: проигрывание дельты с чужими идентификаторами', () => {
  test('модели из одного расписания получают РАЗНЫЕ id точек (предпосылка дефекта)', () => {
    const a = new GTrackModel(schedule())
    const b = new GTrackModel(schedule())
    const aIds = new Set(a.schedule.voices[0]!.points.map((p) => p.id))
    const shared = b.schedule.voices[0]!.points.filter((p) => aIds.has(p.id))
    expect(shared).toHaveLength(0)
  })

  test('JPI2.2: смена всего пространства id пишется ЦЕЛЫМ ГОЛОСОМ, а не поточечным диффом', () => {
    const live = new GTrackModel(schedule())
    const reconstructed = new GTrackModel(schedule())
    // Состояние отката ОТЛИЧАЕТСЯ от живого — иначе правка схлопнется как no-op и шага не будет.
    reconstructed.edit(() => reconstructed.movePoint(VOICE_ID, 1, 12))
    live.edit(() => live.replaceVoicePoints(VOICE_ID, reconstructed.schedule.voices[0]!.points), 'checkout')
    const delta = live.historySteps[live.historySteps.length - 1]!.voices[0]!
    // До починки здесь была точечная дельта вида «+N/-N» — ровно форма из журнала владельца
    // («дельт=74 (+37/-36)» на голосе из 36 точек), которая и склеивалась при проигрывании.
    expect(isPointsDelta(delta)).toBe(false)
  })

  test('обычная правка по-прежнему пишется поточечно (форма шага не огрубилась)', () => {
    const m = new GTrackModel(schedule())
    m.edit(() => m.movePoint(VOICE_ID, 1, 12))
    const delta = m.historySteps[m.historySteps.length - 1]!.voices[0]!
    expect(isPointsDelta(delta)).toBe(true)
    if (!isPointsDelta(delta)) return
    expect(delta.points).toHaveLength(1) // одна точка, а не весь голос
  })

  test('шаг целым голосом откатывается и повторяется на ЛЮБОМ состоянии — идентичность не нужна', () => {
    const live = new GTrackModel(schedule())
    const reconstructed = new GTrackModel(schedule())
    reconstructed.edit(() => reconstructed.movePoint(VOICE_ID, 1, 12))
    live.edit(() => live.replaceVoicePoints(VOICE_ID, reconstructed.schedule.voices[0]!.points), 'checkout')

    const n = live.schedule.voices[0]!.points.length
    expect(live.undo()).toBe(true)
    expect(live.schedule.voices[0]!.points).toHaveLength(n) // не сжалось
    expect(live.redo()).toBe(true)
    expect(live.schedule.voices[0]!.points).toHaveLength(n) // и не выросло — QA-I14
    for (const v of live.schedule.voices) {
      for (let i = 1; i < v.points.length; i += 1) {
        expect(v.points[i]!.timeSec).toBeGreaterThanOrEqual(v.points[i - 1]!.timeSec)
      }
    }
  })

  test('JPI2.1: проигрывание поточечной дельты в чужом пространстве id ОТКАЗЫВАЕТ, а не склеивает', () => {
    const m = new GTrackModel(schedule())
    m.edit(() => m.movePoint(VOICE_ID, 1, 12)) // обычный шаг: поточечная дельта
    const delta = m.historySteps[m.historySteps.length - 1]!.voices[0]!
    if (!isPointsDelta(delta)) throw new Error('ожидалась точечная дельта')

    const foreign = new GTrackModel(schedule()) // третье пространство id
    const before = foreign.schedule.voices[0]!.points
    expect(pointsDeltaApplicable(before, delta.points, 'after')).toBe(false)

    // Модель обязана ОТКАЗАТЬСЯ двигать курсор, а не применить дельту наполовину.
    foreign.adoptUndoJournal({
      version: 3,
      currentSig: foreign.currentSignature,
      cursor: 0,
      steps: [m.historySteps[m.historySteps.length - 1]!],
    })
    const pointsBefore = foreign.schedule.voices[0]!.points.length
    const cursorBefore = foreign.historyCursor
    expect(foreign.redo()).toBe(false)
    expect(foreign.historyCursor).toBe(cursorBefore) // курсор не сдвинулся
    expect(foreign.schedule.voices[0]!.points).toHaveLength(pointsBefore) // состояние не тронуто
  })
})
