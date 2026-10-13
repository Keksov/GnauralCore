// F-0009: клиентская половина «что вообще может изменить картинку». Замок держит ОБА направления:
// неслышимая правка не двигает ключи перезагрузки, слышимая — двигает. Ошибка в первую сторону
// стоит полного пересчёта на ровном месте (264 МБ рендера на файле владельца), во вторую — картинки,
// которая молча отстала от звука.
import { describe, expect, test } from 'bun:test'
import type { GnauralScheduleData, GnauralScheduleVoice } from '../protocol'

import { audiblyChanged, scheduleAudibleParts } from './schedule-audible-parts'

const voice = (aId: number, aBaseFreq: number, aName = `v${aId}`): GnauralScheduleVoice => ({
  id: aId,
  type: 'binaural',
  typeIndex: 0,
  description: aName,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: '',
  totalDurationSec: 60,
  entryCount: 1,
  entries: [
    {
      startSec: 0, endSec: 60, durationSec: 60,
      baseFreqStart: aBaseFreq, baseFreqEnd: aBaseFreq,
      beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
      volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
    },
  ],
})

const schedule = (aPatch: Partial<GnauralScheduleData> = {}): GnauralScheduleData => ({
  title: 'T',
  author: 'A',
  description: 'D',
  totalTimeSec: 60,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [voice(0, 200)],
  ...aPatch,
})

const changed = (aBefore: GnauralScheduleData, aAfter: GnauralScheduleData): boolean =>
  audiblyChanged(scheduleAudibleParts(aBefore), scheduleAudibleParts(aAfter))

describe('scheduleAudibleParts (F-0009)', () => {
  test('название, автор и описание расписания не двигают ключи', () => {
    expect(changed(schedule(), schedule({ title: 'Другое', author: 'Кто-то', description: 'иначе' })))
      .toBe(false)
  })

  test('число повторов не двигает ключи: графики всегда однолуповые', () => {
    expect(changed(schedule(), schedule({ loopCount: 7 }))).toBe(false)
  })

  test('производные поля сами по себе не двигают ключи', () => {
    // totalTimeSec/voiceCount считаются из голосов; настоящее изменение придёт голосом.
    expect(changed(schedule(), schedule({ totalTimeSec: 61, voiceCount: 9 }))).toBe(false)
  })

  test('НЕГАТИВНЫЕ: слышимое двигает ключи', () => {
    expect(changed(schedule(), schedule({ overallVolL: 0.5 }))).toBe(true)
    expect(changed(schedule(), schedule({ overallVolR: 0.5 }))).toBe(true)
    expect(changed(schedule(), schedule({ stereoSwap: true }))).toBe(true)
    expect(changed(schedule(), schedule({ cyclic: false }))).toBe(true)
    expect(changed(schedule(), schedule({ voices: [voice(0, 201)] }))).toBe(true)
    expect(changed(schedule(), schedule({ voices: [voice(0, 200), voice(1, 300)] }))).toBe(true)
    expect(changed(schedule({ voices: [voice(0, 200), voice(1, 300)] }), schedule())).toBe(true)
  })

  test('правка голоса помечает ИМЕННО его — соседние дорожки не перезагружаются', () => {
    const before = scheduleAudibleParts(schedule({ voices: [voice(0, 200), voice(1, 300)] }))
    const after = scheduleAudibleParts(schedule({ voices: [voice(0, 200), voice(1, 301)] }))
    expect(after.structural).toBe(before.structural)
    expect(after.voices.get(0)).toBe(before.voices.get(0))
    expect(after.voices.get(1)).not.toBe(before.voices.get(1))
  })

  test('имя голоса остаётся в его подписи (у PCM-голоса это путь к файлу)', () => {
    expect(changed(schedule(), schedule({ voices: [voice(0, 200, '01Nature.wav')] }))).toBe(true)
  })

  test('null-расписание и одинаковые проекции', () => {
    expect(audiblyChanged(scheduleAudibleParts(null), scheduleAudibleParts(null))).toBe(false)
    expect(changed(schedule(), schedule())).toBe(false)
  })
})
