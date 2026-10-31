// ЗАМОК pcm-viz PCV2.15 (PCV-D20): сведение о точке клипа для «Свойств точки» — то же, что рисует блок.
//
// Владелец, п. 17: «Сверху — имя файла, длина клипа и сколько он звучит до следующей точки (обрезан ли).»
// Каждое состояние точки проверяется отдельно, а числа сверяются с моделью запусков — источником блоков
// на графике, а не с собственными выкладками замка.
import { describe, expect, test } from 'bun:test'

import type { ClipSummaryEntry } from './clip-summary-store'
import { pcmClipLaunches } from './pcm-clip-events'
import { clipFileName, pcmClipPointInfo } from './pcm-clip-point-info'
import type { AudioClipSummary } from '../protocol'

const point = (timeSec: number, vol = 0.5) => ({ timeSec, volL: vol, volR: vol })
/** Точки 0, 10, 10 (нулевой отрезок), 40, 100; клип 20 с: обрезан на 0, тишина после на 10→40, целиком. */
const voice = {
  audioFilePath: 'D:\\clips\\26Nature.wav',
  points: [point(0), point(10), point(10), point(40), point(100)],
}
/** Сводка с длиной ровно `aSec`: вёдра по 50 мс, пики не нужны сведению. */
const ready = (aSec: number): ClipSummaryEntry => ({
  state: 'ready',
  revision: 'r1',
  summary: {
    ok: true, durationSec: aSec, sampleRate: 44100, bucketFrames: 2205, buckets: Math.ceil(aSec / 0.05),
    peaksB64: '', rmsL: 0.1, rmsR: 0.1, centroidHz: 1000,
  } as unknown as AudioClipSummary,
})

describe('PCV-D20: pcmClipPointInfo', () => {
  test('имя файла — без папки, оба разделителя', () => {
    expect(clipFileName('D:\\a\\b\\x.wav')).toBe('x.wav')
    expect(clipFileName('/a/b/y.wav')).toBe('y.wav')
  })

  test('клип длиннее отрезка — обрезан, звучит длину отрезка (числа — модели запусков)', () => {
    const info = pcmClipPointInfo(voice, 0, ready(20))
    const launch = pcmClipLaunches(voice.points, 20).find((l) => l.pointIndex === 0)!
    expect(info).toEqual({ kind: 'sounds', file: '26Nature.wav', clipSec: 20, playSec: launch.playSec, entrySec: launch.entrySec, truncated: true })
    expect(launch.playSec).toBe(10)
  })

  test('клип короче отрезка — звучит целиком, длина отрезка известна (тишина до следующей точки)', () => {
    const info = pcmClipPointInfo(voice, 2, ready(20))
    expect(info).toEqual({ kind: 'sounds', file: '26Nature.wav', clipSec: 20, playSec: 20, entrySec: 30, truncated: false })
  })

  test('нулевой отрезок — «не запускается», и это видно без сводки', () => {
    expect(pcmClipPointInfo(voice, 1, ready(20))).toEqual({ kind: 'no-launch', file: '26Nature.wav' })
    expect(pcmClipPointInfo(voice, 1, undefined)).toEqual({ kind: 'no-launch', file: '26Nature.wav' })
  })

  test('последняя точка голоса — то, что о ней скажет модель запусков (здесь — без запуска)', () => {
    const viaModel = pcmClipLaunches(voice.points, 20).some((l) => l.pointIndex === 4)
    expect(pcmClipPointInfo(voice, 4, ready(20)).kind).toBe(viaModel ? 'sounds' : 'no-launch')
  })

  test('статичный голос (одна точка) — отрезок до конца: entrySec null, а не Infinity (мост несёт JSON)', () => {
    const info = pcmClipPointInfo({ audioFilePath: 'x.wav', points: [point(0)] }, 0, ready(20))
    expect(info).toEqual({ kind: 'sounds', file: 'x.wav', clipSec: 20, playSec: 20, entrySec: null, truncated: false })
    expect(JSON.parse(JSON.stringify(info))).toEqual(info)
  })

  test('сводки нет (ещё считается, сбой, старый сервер) — длина неизвестна', () => {
    for (const entry of [undefined, { state: 'loading' } as const, { state: 'failed' } as const]) {
      expect(pcmClipPointInfo(voice, 0, entry)).toEqual({ kind: 'unknown', file: '26Nature.wav' })
    }
  })

  test('движок файл не загрузит — причина в сведении', () => {
    expect(pcmClipPointInfo(voice, 0, { state: 'refused', revision: 'r', reason: '24-bit' }))
      .toEqual({ kind: 'refused', file: '26Nature.wav', reason: '24-bit' })
  })

  test('файл не назначен (черновик нового PCM-голоса)', () => {
    expect(pcmClipPointInfo({ audioFilePath: '', points: voice.points }, 0, ready(20))).toEqual({ kind: 'no-file' })
  })
})
