// F-0003: дельта, записанная в чужом пространстве идентификаторов, НЕ ДОЛЖНА склеивать массив.
//
// Диагноз снят с журнала владельца: коммиты kind=checkout несут дельту вида «удалить все 36 точек и
// вставить 37» — id «после» не пересекаются с id «до». Такая дельта верно описывает ПЕРЕХОД, но при
// проигрывании на состоянии с ТРЕТЬИМ набором id applyPointsDeltaSide удаляет только те точки, чьи
// id названы (то есть ни одной), а вставляет ВСЕ — и массив склеивается из двух состояний.
//
// Замок пишется ДО починки и обязан на текущем коде падать (дисциплина PEC-D4).
import { describe, expect, test } from 'bun:test'

import {
  GTrackModel,
  applyPointsDeltaSide,
  isPointsDelta,
  type GnauralScheduleData,
  type GnauralScheduleEntry,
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

  test('checkout чужими точками даёт дельту «удалить все + вставить все»', () => {
    const live = new GTrackModel(schedule())
    const reconstructed = new GTrackModel(schedule())
    // Состояние отката ОТЛИЧАЕТСЯ от живого — иначе правка схлопнется как no-op и шага не будет.
    reconstructed.edit(() => reconstructed.movePoint(VOICE_ID, 1, 12))
    const n = live.schedule.voices[0]!.points.length
    live.edit(() => live.replaceVoicePoints(VOICE_ID, reconstructed.schedule.voices[0]!.points), 'checkout')
    const delta = live.historySteps[live.historySteps.length - 1]!.voices[0]!
    if (!isPointsDelta(delta)) throw new Error('ожидалась точечная дельта')
    const added = delta.points.filter((d) => d.before === null).length
    const removed = delta.points.filter((d) => d.after === null).length
    // Ровно форма из журнала владельца: «дельт=74 (+37/-36)» на голосе из 36 точек.
    expect(added).toBe(n)
    expect(removed).toBe(n)
  })

  test('такая дельта на состоянии с третьим набором id НЕ должна растить массив', () => {
    const live = new GTrackModel(schedule())
    const reconstructed = new GTrackModel(schedule())
    // Состояние отката ОТЛИЧАЕТСЯ от живого — иначе правка схлопнется как no-op и шага не будет.
    reconstructed.edit(() => reconstructed.movePoint(VOICE_ID, 1, 12))
    live.edit(() => live.replaceVoicePoints(VOICE_ID, reconstructed.schedule.voices[0]!.points), 'checkout')
    const delta = live.historySteps[live.historySteps.length - 1]!.voices[0]!
    if (!isPointsDelta(delta)) throw new Error('ожидалась точечная дельта')

    const other = new GTrackModel(schedule()) // третье пространство id — как после пересборки модели
    const before = other.schedule.voices[0]!.points
    const result = applyPointsDeltaSide(before, delta.points, 'after')

    expect(result).toHaveLength(before.length) // сейчас: 8 вместо 4 — склейка
    for (let i = 1; i < result.length; i += 1) {
      expect(result[i]!.timeSec).toBeGreaterThanOrEqual(result[i - 1]!.timeSec) // QA-I14
    }
  })
})
