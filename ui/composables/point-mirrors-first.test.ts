// QA-I01, ответ владельца 2026-12-27: «добавь подсказку» — ПОСЛЕДНЯЯ ТОЧКА ПОВТОРЯЕТ ПЕРВУЮ, И ФОРМА ОБ ЭТОМ ГОВОРИТ.
//
// Правило подсказки сверяется с самой моделью: подсказка стоит ровно у той точки, чью правку значений модель вернёт.
// Живьём (панель, таблица, отдельное окно, диалог создания) — uitest/src/scenario-play-keeps-noncyclic.ts.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { GTrackModel } from './gtrack-model'
import { pointMirrorsFirst } from './point-inspector-model'
import { createVoiceCreateState, voiceCreateSnapshots } from './voice-create-model'

const entry = (startSec: number, durationSec: number): GnauralScheduleEntry => ({
  startSec, endSec: startSec + durationSec, durationSec,
  baseFreqStart: 100, baseFreqEnd: 100, beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
})
/** Голос из `aSegments` отрезков по 10 с: точек на одну больше. */
const model = (aCyclic: boolean, aSegments: number): GTrackModel => {
  const entries = Array.from({ length: aSegments }, (_, i) => entry(i * 10, 10))
  if (!aCyclic) entries.push(entry(aSegments * 10, 0))
  return new GTrackModel({
    title: '', author: '', description: '', totalTimeSec: aSegments * 10, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false,
    ...(aCyclic ? {} : { cyclic: false }),
    voiceCount: 1,
    voices: [{
      id: 0, type: 'binaural', typeIndex: 0, description: '', hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
      totalDurationSec: aSegments * 10, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData)
}

describe('правило подсказки — то же, что у модели', () => {
  for (const cyclic of [true, false]) for (const segments of [1, 2, 3]) {
    test(`${cyclic ? 'циклическое' : 'не циклическое'}, точек ${segments + 1}`, () => {
      const count = model(cyclic, segments).schedule.voices[0]!.points.length
      expect(count).toBe(segments + 1)
      for (let index = 0; index < count; index += 1) {
        const m = model(cyclic, segments)
        m.edit(() => m.setPointFields(0, index, { baseFreq: 250 }))
        const reverted = m.schedule.voices[0]!.points[index]!.baseFreq !== 250
        expect([index, reverted]).toEqual([index, pointMirrorsFirst(cyclic, count, index)])
      }
    })
  }

  test('одна точка не повторяет никого', () => {
    expect(pointMirrorsFirst(true, 1, 0)).toBe(false)
  })
})

test('диалог создания: подсказка — у второй из двух точек и только на циклическом расписании', () => {
  const state = createVoiceCreateState({ durationSec: 60, baseFreq: 100, beatFreq: 10, volL: 0.5, volR: 0.5, voiceTypeIndex: 0 })
  const marks = (aCyclic: boolean): boolean[] => voiceCreateSnapshots(state, aCyclic).map((aSnapshot) => aSnapshot.mirrorsFirst)
  expect([marks(true), marks(false)]).toEqual([[false, true], [false, false]])
  state.pointCount = 1
  expect(marks(true)).toEqual([false])
})

test('подсказка называет переключатель и диалог теми словами, какие стоят на экране', () => {
  for (const { audio } of [ru, en]) {
    expect(audio.pointMirrorsFirst).toContain(audio.menuCyclicSchedule)
    expect(audio.pointMirrorsFirst).toContain(audio.projectPropsTitle.slice(0, 5))
  }
})
