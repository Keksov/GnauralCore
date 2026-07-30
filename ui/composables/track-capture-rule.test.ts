// track-editor TE4.5: the owner stated the selection rule in words — «групповое выделение нужно
// разрешать либо при всех закрытых редакторах, либо только для тех треков, для которых открыт
// редактор». These pin exactly that, including the two ways it must stay inert.
import { describe, expect, test } from 'bun:test'

import { selectionWouldMixCapture, voiceIdOfSelectionKey } from './track-capture-rule'

const keys = (...pairs: readonly [number, number][]): string[] => pairs.map(([v, i]) => `${v}:${i}`)

describe('voiceIdOfSelectionKey', () => {
  test('reads the voice id out of the lane model\'s key format', () => {
    expect(voiceIdOfSelectionKey('7:3')).toBe(7)
    expect(voiceIdOfSelectionKey('0:0')).toBe(0)
  })
})

describe('selectionWouldMixCapture (TE-D10a)', () => {
  const captured = new Set([7, 8])

  test('inert while nothing is captured — every editor closed', () => {
    expect(selectionWouldMixCapture(7, keys([9, 0], [3, 1]), new Set())).toBe(false)
  })

  test('inert for an empty selection', () => {
    expect(selectionWouldMixCapture(9, [], captured)).toBe(false)
  })

  test('captured + captured is allowed (one editor, or several)', () => {
    expect(selectionWouldMixCapture(8, keys([7, 0], [7, 5]), captured)).toBe(false)
  })

  test('uncaptured + uncaptured is allowed', () => {
    expect(selectionWouldMixCapture(3, keys([9, 0]), captured)).toBe(false)
  })

  test('adding an uncaptured voice to a captured selection mixes', () => {
    expect(selectionWouldMixCapture(9, keys([7, 0]), captured)).toBe(true)
  })

  test('adding a captured voice to an uncaptured selection mixes', () => {
    expect(selectionWouldMixCapture(7, keys([9, 0]), captured)).toBe(true)
  })

  test('one foreign voice anywhere in the selection is enough to mix', () => {
    expect(selectionWouldMixCapture(7, keys([7, 0], [7, 1], [9, 4]), captured)).toBe(true)
  })
})
