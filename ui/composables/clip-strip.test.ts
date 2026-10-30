// pcm-viz PCV2.9 (PCV-D15) — чистая часть полосы клипов: какие голоса получают строку, откуда берётся высота
// строки (из высоты строки текста подписи, не подбирается), раскладка строк и попадание «пиксель -> запуск».
import { describe, expect, test } from 'bun:test'

import { CLIP_SUMMARY_PEAK_STRIDE, type AudioClipSummary } from '../protocol'
import type { ClipSummaryEntry } from './clip-summary-store'
import {
  clipRowHeightPx,
  clipStripHeightPx,
  clipStripHitAt,
  clipStripRowAt,
  clipStripRows,
  clipStripVoices,
  clipTextHeightPx,
} from './clip-strip'
import { CLIP_LABEL_FONT, CLIP_LABEL_PAD_PX } from './pcm-clip-draw'
import { GTRACK_AXIS_MARGIN } from './gtrack-plot-margins'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const tonal = { id: 0, typeIndex: voiceTypeIndexByName('binaural') }
const pcmA = { id: 1, typeIndex: PCM_TYPE_INDEX }
const pcmB = { id: 2, typeIndex: PCM_TYPE_INDEX }

describe('clipStripVoices — one row per PCM voice, in lane order', () => {
  test('tonal voices get no row; the colour index is the place in the FULL lane list', () => {
    const rows = clipStripVoices([tonal, pcmA, pcmB])
    expect(rows.map((r) => r.voice.id)).toEqual([1, 2])
    expect(rows.map((r) => r.colorIndex)).toEqual([1, 2])
  })
  test('no PCM voice -> no rows; PCM-only lane -> a row per voice', () => {
    expect(clipStripVoices([tonal])).toEqual([])
    expect(clipStripVoices([])).toEqual([])
    expect(clipStripVoices([pcmB, pcmA]).map((r) => r.voice.id)).toEqual([2, 1])
  })
})

describe('row height — from the label text\'s line height, nothing tuned', () => {
  test('text line + the label padding above and below, whole pixels', () => {
    expect(clipRowHeightPx(11, 4)).toBe(19)
    expect(clipRowHeightPx(11.2, 4)).toBe(20) // rounded UP: the label always fits
    expect(clipRowHeightPx(0, 4)).toBe(8)
  })
  test('the font box wins; without it the sample\'s box; without that the font size', () => {
    expect(clipTextHeightPx({ fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3, actualBoundingBoxAscent: 7, actualBoundingBoxDescent: 2 }, 10)).toBe(12)
    expect(clipTextHeightPx({ actualBoundingBoxAscent: 7, actualBoundingBoxDescent: 2 }, 10)).toBe(9)
    expect(clipTextHeightPx({}, 10)).toBe(10)
    expect(clipTextHeightPx({ fontBoundingBoxAscent: 9 }, 10)).toBe(10) // half a pair is no measurement
  })
  test('the label font and padding the strip uses are the block label\'s own (shared constants)', () => {
    expect(Number.parseFloat(CLIP_LABEL_FONT)).toBeGreaterThan(0)
    expect(CLIP_LABEL_PAD_PX).toBeGreaterThan(0)
  })
  test('the strip is aligned with the lane graphs through the shared side margins', () => {
    expect(GTRACK_AXIS_MARGIN.left).toBeGreaterThan(0)
    expect(GTRACK_AXIS_MARGIN.right).toBeGreaterThan(0)
  })
})

describe('layout', () => {
  test('rows stack from the top without gaps; the strip is rows x rowHeight', () => {
    const rows = clipStripRows(3, 19)
    expect(rows.map((r) => [r.index, r.top, r.height])).toEqual([[0, 0, 19], [1, 19, 19], [2, 38, 19]])
    expect(clipStripHeightPx(3, 19)).toBe(57)
    expect(clipStripHeightPx(0, 19)).toBe(0)
    expect(clipStripRows(0, 19)).toEqual([])
  })
  test('clipStripRowAt: the row under y; the seam belongs to the lower row; outside -> null', () => {
    const rows = clipStripRows(2, 20)
    expect(clipStripRowAt(rows, 0)?.index).toBe(0)
    expect(clipStripRowAt(rows, 19.9)?.index).toBe(0)
    expect(clipStripRowAt(rows, 20)?.index).toBe(1)
    expect(clipStripRowAt(rows, 39.9)?.index).toBe(1)
    expect(clipStripRowAt(rows, 40)).toBeNull()
    expect(clipStripRowAt(rows, -1)).toBeNull()
  })
})

describe('clipStripHitAt — pixel time -> the launch under it', () => {
  // A clip 4 s long, launched at 10 s (segment 10 s: the clip ends, silence) and at 20 s (segment 3 s: cut off).
  const points = [
    { timeSec: 10, volL: 1, volR: 1 },
    { timeSec: 20, volL: 1, volR: 1 },
    { timeSec: 23, volL: 1, volR: 1 },
  ]
  // One bucket of silence is enough: the HIT model needs the clip's duration, not its peaks (the real decoder runs).
  const peaksB64 = Buffer.from(new Float32Array(CLIP_SUMMARY_PEAK_STRIDE).buffer).toString('base64')
  const summary = { durationSec: 4, bucketSec: 4, peaksB64 } as unknown as AudioClipSummary
  const ready = (aSummary: AudioClipSummary): ClipSummaryEntry => ({ state: 'ready', revision: 'r', summary: aSummary })

  test('no entry / loading / failed -> nothing to hit', () => {
    expect(clipStripHitAt(points, undefined, 11, 30)).toBeNull()
    expect(clipStripHitAt(points, { state: 'loading' }, 11, 30)).toBeNull()
    expect(clipStripHitAt(points, { state: 'failed' }, 11, 30)).toBeNull()
  })

  test('a voice without points has nothing to hit', () => {
    expect(clipStripHitAt([], { state: 'refused', revision: 'r', reason: 'x' }, 11, 30)).toBeNull()
  })

  test('refused file: the whole segment is the (hatched) block, up to the end cap', () => {
    const refused: ClipSummaryEntry = { state: 'refused', revision: 'r', reason: '24-bit' }
    expect(clipStripHitAt(points, refused, 12, 30)).toEqual({ pointIndex: 0, refused: true })
    expect(clipStripHitAt(points, refused, 21, 30)).toEqual({ pointIndex: 1, refused: true })
    expect(clipStripHitAt(points, refused, 9, 30)).toBeNull() // before the first point
    expect(clipStripHitAt(points, refused, 29, 25)).toBeNull() // past the schedule's end
  })

  test('ready clip: only where the clip SOUNDS (playSec), the silent rest of the segment is not a block', () => {
    const entry = ready(summary)
    expect(clipStripHitAt(points, entry, 11, 30)).toEqual({ pointIndex: 0, refused: false })
    expect(clipStripHitAt(points, entry, 13.9, 30)).toEqual({ pointIndex: 0, refused: false })
    expect(clipStripHitAt(points, entry, 14.1, 30)).toBeNull() // clip over, segment goes on
    expect(clipStripHitAt(points, entry, 21, 30)).toEqual({ pointIndex: 1, refused: false })
    expect(clipStripHitAt(points, entry, 22.9, 30)).toEqual({ pointIndex: 1, refused: false }) // cut off by point 3 at 23 s
  })
})
