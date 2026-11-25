// zero-anchor-chunks ZAC1.5 (ZAC-D10; находка F-0134). Владелец 2026-11-25: «Заводи находкой, защиту записи добавь сейчас».
//
// T-05 на корпусе mindwave (R-2026-11-25-01): после отката у PCM-голоса 30 точки в модели стояли не по порядку времени
// (3↔4 переставлены, 13→14→15 по кругу), и запись положила в файл отрицательные длительности (-122.303, -113.011) —
// рубеж ZAC-D4 проверял только «первая точка на 0». Здесь — тот же рубеж для ПОРЯДКА: голос, где точка раньше
// предыдущей, не пишется (GTrackXmlError с голосом, номерами и временами); равные времена — законны (entry нулевой
// длительности). Проверяются обе двери записи: serializeVoiceEntries и patchGnauralXml (автозапись).
import { describe, expect, test } from 'bun:test'

import type { GTrackPoint, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { GTrackXmlError, patchGnauralXml, serializeVoiceEntries } from './gtrack-xml'

const pt = (id: string, timeSec: number, volL: number): GTrackPoint => ({ id, timeSec, baseFreq: 0, beatFreqHalf: 0, volL, volR: volL })

/** Времена голоса 30 «29Nature.wav» посева корпуса (17 точек), громкости — номер точки. */
const SEED_TIMES = [0, 19.81, 86.566, 213.705, 336.008, 397.852, 455.639, 510.863, 677.391, 837.977, 896.686, 965.116, 1087.419, 1149.262, 1207.049, 1262.273, 1428.801]
const voiceOf = (aTimes: readonly number[]): GTrackVoice => ({
  id: 30, type: 'pcm', typeIndex: 2, description: '29Nature.wav', mono: false, color: null, audioFilePath: '29Nature.wav',
  points: aTimes.map((t, i) => pt(`p${i}`, t, i / 100)),
} as GTrackVoice)
/** Порядок точек после отката T-05: 3↔4 и 13→14→15 по кругу (времена — свои у каждой точки). */
const T05_ORDER = [0, 1, 2, 4, 3, 5, 6, 7, 8, 9, 10, 11, 12, 15, 13, 14, 16]
const scrambled = (): GTrackVoice => voiceOf(T05_ORDER.map((i) => SEED_TIMES[i]!))

const scheduleOf = (aVoice: GTrackVoice): GTrackSchedule => ({
  title: 'T', author: 'A', description: 'D', totalTimeSec: 1500, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false,
  cyclic: false, voices: [aVoice],
} as GTrackSchedule)
const DOC = '<?xml version="1.0" encoding="UTF-8"?>\n<schedule>\n<voice>\n<id>30</id>\n<type>2</type>\n<description>29Nature.wav</description>\n<entries>\n<entry duration="1500" basefreq="0" beatfreq="0" volume_left="0.1" volume_right="0.1"/>\n</entries>\n</voice>\n</schedule>\n'

describe('ZAC-D10: запись голоса с точками не по порядку времени', () => {
  test('контроль: голос посева пишется, длительности неотрицательны', () => {
    const lines = serializeVoiceEntries(voiceOf(SEED_TIMES), '', false).split('\n')
    expect(lines.length).toBe(SEED_TIMES.length)
    const durations = lines.map((l) => Number(/duration="([^"]+)"/.exec(l)![1]))
    expect(durations.every((d) => d >= 0)).toBe(true)
  })

  test('порядок после отката T-05 — GTrackXmlError с голосом, номерами точек и временами', () => {
    expect(() => serializeVoiceEntries(scrambled(), '', false)).toThrow(GTrackXmlError)
    expect(() => serializeVoiceEntries(scrambled(), '', false)).toThrow(/voice 30 .*point 5 at 213\.705 s is earlier than point 4 at 336\.008 s/)
  })

  test('одна перестановка в конце голоса — тоже отказ (не только первая пара)', () => {
    const times = [...SEED_TIMES]
    ;[times[15], times[16]] = [times[16]!, times[15]!]
    expect(() => serializeVoiceEntries(voiceOf(times), '', true)).toThrow(/point 17 at 1262\.273 s is earlier than point 16 at 1428\.801 s/)
  })

  test('равные времена законны: entry нулевой длительности пишется', () => {
    const times = [0, 100, 100, 200]
    const lines = serializeVoiceEntries(voiceOf(times), '', false).split('\n')
    expect(lines.map((l) => /duration="([^"]+)"/.exec(l)![1])).toEqual(['100', '0', '100', '0'])
  })

  test('автозапись (patchGnauralXml) голос не по порядку не пишет — документ не испорчен', () => {
    expect(() => patchGnauralXml(DOC, scheduleOf(scrambled()))).toThrow(GTrackXmlError)
    const ok = patchGnauralXml(DOC, scheduleOf(voiceOf(SEED_TIMES)))
    expect(ok.match(/<entry /g)?.length).toBe(SEED_TIMES.length)
    expect(/duration="-/.test(ok)).toBe(false)
  })
})
