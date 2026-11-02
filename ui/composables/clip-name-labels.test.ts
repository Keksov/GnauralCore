// pcm-viz PCV3.10 (PCV-D23) — имена файлов клипов в левом поле оси: обрезка по ширине с «…», строка имени у
// полосы и партитуры, столбик и «+N» у режима «Клипы», попадание указателя в имя и что показывает подсказка.
import { describe, expect, test } from 'bun:test'

import {
  CLIP_NAME_ELLIPSIS,
  clipLaneNameColumn,
  clipNameLabelAt,
  fitClipName,
  rowClipNameLabels,
  type ClipNameSource,
} from './clip-name-labels'

// Моноширинная мерка: 6 px на символ — числа в проверках выводятся из неё, а не пишутся «на глаз».
const CHAR_PX = 6
const measure = (aText: string): number => aText.length * CHAR_PX

const src = (voiceId: number, name: string, colorIndex = voiceId): ClipNameSource => ({ voiceId, colorIndex, name })

describe('fitClipName — the whole name if it fits, else the longest prefix + «…» that fits', () => {
  test('a name that fits is not cut', () => {
    expect(fitClipName('21.wav', 6 * CHAR_PX, measure)).toEqual({ text: '21.wav', truncated: false })
  })
  test('a name one char too long keeps as many chars as fit with the ellipsis', () => {
    // 12 chars in 7 chars of room: 6 chars + «…»
    expect(fitClipName('26Nature.wav', 7 * CHAR_PX, measure)).toEqual({ text: `26Natu${CLIP_NAME_ELLIPSIS}`, truncated: true })
  })
  test('the result never exceeds the width, for every width', () => {
    for (let w = CHAR_PX; w <= 14 * CHAR_PX; w += 1) {
      const fit = fitClipName('26Nature.wav', w, measure)
      expect(measure(fit.text)).toBeLessThanOrEqual(w)
    }
  })
  test('room for no letter -> the ellipsis alone, still marked cut', () => {
    expect(fitClipName('26Nature.wav', CHAR_PX, measure)).toEqual({ text: CLIP_NAME_ELLIPSIS, truncated: true })
  })
})

describe('rowClipNameLabels — the clip strip and the score: a name in its row\'s field', () => {
  const rows = [{ index: 0, top: 0, height: 18 }, { index: 1, top: 18, height: 18 }]
  test('one label per row, the row\'s own box; a tooltip only on a cut name', () => {
    const labels = rowClipNameLabels(rows, [src(3, 'a.wav'), src(7, '26Nature.wav', 5)], 7 * CHAR_PX, measure)
    expect(labels).toEqual([
      { text: 'a.wav', voiceId: 3, colorIndex: 3, top: 0, bottom: 18, tooltip: null },
      { text: `26Natu${CLIP_NAME_ELLIPSIS}`, voiceId: 7, colorIndex: 5, top: 18, bottom: 36, tooltip: ['26Nature.wav'] },
    ])
  })
})

describe('clipLaneNameColumn — the «Клипы» mode: names in a column instead of the middle volume label', () => {
  const names = [src(1, 'a.wav'), src(2, 'b.wav'), src(3, 'c.wav'), src(4, 'd.wav')]
  test('all fit: the column is centred in the zone, one line each', () => {
    // zone 0..100, 2 lines of 12 -> the column spans 38..62
    const labels = clipLaneNameColumn(names.slice(0, 2), 0, 100, 12, 10 * CHAR_PX, measure)
    expect(labels.map((l) => [l.text, l.top, l.bottom])).toEqual([['a.wav', 38, 50], ['b.wav', 50, 62]])
  })
  test('too many for the height: capacity − 1 names and «+N» with the hidden names in its tooltip', () => {
    // zone of 30 px, lines of 12 -> capacity 2: one name + «+3»
    const labels = clipLaneNameColumn(names, 0, 30, 12, 10 * CHAR_PX, measure)
    expect(labels.map((l) => l.text)).toEqual(['a.wav', '+3'])
    const more = labels[1]!
    expect(more.voiceId).toBeNull()
    expect(more.colorIndex).toBeNull()
    expect(more.tooltip).toEqual(['b.wav', 'c.wav', 'd.wav'])
  })
  test('exactly as many as fit: no «+N»', () => {
    expect(clipLaneNameColumn(names.slice(0, 2), 0, 24, 12, 10 * CHAR_PX, measure).map((l) => l.text)).toEqual(['a.wav', 'b.wav'])
  })
  test('one line of room and several names: «+N» alone', () => {
    const labels = clipLaneNameColumn(names, 0, 12, 12, 10 * CHAR_PX, measure)
    expect(labels.map((l) => [l.text, l.tooltip])).toEqual([['+4', ['a.wav', 'b.wav', 'c.wav', 'd.wav']]])
  })
  test('no room or no names: nothing', () => {
    expect(clipLaneNameColumn(names, 0, 11, 12, 10 * CHAR_PX, measure)).toEqual([])
    expect(clipLaneNameColumn([], 0, 100, 12, 10 * CHAR_PX, measure)).toEqual([])
  })
})

describe('clipNameLabelAt — the pointer over a name in the left field', () => {
  const labels = rowClipNameLabels([{ index: 0, top: 0, height: 18 }, { index: 1, top: 18, height: 18 }],
    [src(1, 'a.wav'), src(2, '26Nature.wav')], 7 * CHAR_PX, measure)
  test('inside the field: the row\'s label; past the field\'s right edge or outside every row: none', () => {
    expect(clipNameLabelAt(labels, 10, 20, 41)?.voiceId).toBe(2)
    expect(clipNameLabelAt(labels, 0, 0, 41)?.voiceId).toBe(1)
    expect(clipNameLabelAt(labels, 41, 20, 41)).toBeNull()
    expect(clipNameLabelAt(labels, -1, 20, 41)).toBeNull()
    expect(clipNameLabelAt(labels, 10, 36, 41)).toBeNull()
  })
})
