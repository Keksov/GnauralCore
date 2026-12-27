// track-editor TE5.4 (TE-D21): the owner stated these rules in words, so they are checked here rather
// than remembered — what the hatch hides, what it puts back, what it refuses, and where the error is.
import { describe, expect, test } from 'bun:test'

import {
  countEntries,
  documentLineToBlockLine,
  issueLine,
  mergeServiceTags,
  stripServiceTags,
} from './voice-xml-edit'

const ORIGINAL = [
  '<voice>',
  '<description>BinauralBeat Tone Voice</description>',
  '<id>0</id>',
  '<type>0</type>',
  '<voice_state>1</voice_state>',
  '<voice_hide>0</voice_hide>',
  '<voice_mute>0</voice_mute>',
  '<voice_mono>0</voice_mono>',
  '<entrycount>2</entrycount>',
  '<entries>',
  '<entry duration="1" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>',
  '<entry duration="2" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>',
  '</entries>',
  '</voice>',
].join('\n')

describe('stripServiceTags (owner: техническая информация пользователю не нужна)', () => {
  const shown = stripServiceTags(ORIGINAL)

  test('drops exactly id, type, voice_state and entrycount', () => {
    expect(shown).not.toContain('<id>')
    expect(shown).not.toContain('<type>')
    expect(shown).not.toContain('<voice_state>')
    expect(shown).not.toContain('<entrycount>')
  })

  test('keeps everything the owner listed', () => {
    for (const kept of ['<voice>', '<description>', '<voice_hide>', '<voice_mute>', '<voice_mono>', '<entries>', '<entry ']) {
      expect(shown).toContain(kept)
    }
    expect(countEntries(shown)).toBe(2)
  })
})

describe('mergeServiceTags (owner: вставленные пользователем — сохранять)', () => {
  test('restores the tags the view hid, from the original block', () => {
    const { block, injectedLines } = mergeServiceTags(stripServiceTags(ORIGINAL), ORIGINAL)
    expect(block).toContain('<id>0</id>')
    expect(block).toContain('<type>0</type>')
    expect(block).toContain('<voice_state>1</voice_state>')
    expect(block).toContain('<entrycount>2</entrycount>')
    // id + type + voice_state + entrycount
    expect(injectedLines).toBe(4)
  })

  test("a tag the user typed themselves WINS and is not duplicated", () => {
    const typed = stripServiceTags(ORIGINAL).replace('<voice>', '<voice>\n<voice_state>7</voice_state>')
    const { block } = mergeServiceTags(typed, ORIGINAL)
    expect(block).toContain('<voice_state>7</voice_state>')
    expect(block.match(/<voice_state>/gu)?.length).toBe(1)
  })

  test('an absent entrycount is GENERATED from the entries actually present', () => {
    const shown = stripServiceTags(ORIGINAL)
    const withThree = shown.replace(
      '</entries>',
      '<entry duration="3" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>\n</entries>',
    )
    // Not copied from the original (which says 2) — counted from what the user wrote.
    expect(mergeServiceTags(withThree, ORIGINAL).block).toContain('<entrycount>3</entrycount>')
  })

  test('an entrycount the user typed is KEPT — so the strict rule can reject a wrong one', () => {
    const stale = stripServiceTags(ORIGINAL).replace('<voice>', '<voice>\n<entrycount>99</entrycount>')
    const merged = mergeServiceTags(stale, ORIGINAL).block
    expect(merged).toContain('<entrycount>99</entrycount>')
    expect(merged.match(/<entrycount>/gu)?.length).toBe(1)
    // Generating here instead would quietly repair it, and the owner's «entrycount должен
    // соответствовать реальному числу записей entry» could never fire from the editor.
  })
})

describe('issueLine (TE5.5: Gnaural says WHAT, the editor says WHERE)', () => {
  test('an entry issue lands on the line of that entry', () => {
    expect(issueLine(ORIGINAL, { code: 'attr-not-a-number', entryIndex: 0 })).toBe(11)
    expect(issueLine(ORIGINAL, { code: 'below-minimum', entryIndex: 1 })).toBe(12)
  })

  test('an entrycount mismatch lands on the tag the user typed', () => {
    expect(issueLine(ORIGINAL, { code: 'entrycount-mismatch', entryIndex: -1 })).toBe(9)
  })

  test('an unknown value of a voice property lands on its tag (noise-voice NV-D8)', () => {
    const block = ORIGINAL.replace('<type>0</type>', '<type>8</type>\n<mindwave_noise_color>green</mindwave_noise_color>')
    expect(issueLine(block, { code: 'unknown-value', entryIndex: -1, attr: 'mindwave_noise_color' })).toBe(5)
  })

  test('an index out of range, or a voice-level code with no tag, falls back to the first line', () => {
    expect(issueLine(ORIGINAL, { code: 'attr-missing', entryIndex: 99 })).toBe(1)
    expect(issueLine(stripServiceTags(ORIGINAL), { code: 'entrycount-mismatch', entryIndex: -1 })).toBe(1)
  })

  test('«no entries at all» points at the <entries> tag', () => {
    expect(issueLine(ORIGINAL, { code: 'no-entry', entryIndex: -1 })).toBe(10)
  })
})

describe('documentLineToBlockLine (Gnaural counts the whole document)', () => {
  test('subtracts the block offset and the lines the merge injected', () => {
    // The merged block starts on document line 10; 4 service lines were injected at its top.
    // Document line 16 is merged line 7, which is the user's line 3.
    expect(documentLineToBlockLine(16, 10, 4, 20)).toBe(3)
  })

  test('an error outside the block gets no marker rather than a wrong one', () => {
    expect(documentLineToBlockLine(2, 10, 4, 20)).toBeNull()
    expect(documentLineToBlockLine(100, 10, 4, 20)).toBeNull()
  })
})
