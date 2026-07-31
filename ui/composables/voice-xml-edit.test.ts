// track-editor TE5.4 (TE-D21): the owner stated these rules in words, so they are checked here rather
// than remembered — what the hatch hides, what it puts back, what it refuses, and where the error is.
import { describe, expect, test } from 'bun:test'

import {
  countEntries,
  documentLineToBlockLine,
  mergeServiceTags,
  stripServiceTags,
  validateVoiceBlock,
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

  test('entrycount is always generated from the real number of entries', () => {
    const shown = stripServiceTags(ORIGINAL)
    const withThree = shown.replace(
      '</entries>',
      '<entry duration="3" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>\n</entries>',
    )
    expect(mergeServiceTags(withThree, ORIGINAL).block).toContain('<entrycount>3</entrycount>')
    // Even when the user pasted a stale one, the written value is the counted one.
    const stale = withThree.replace('<voice>', '<voice>\n<entrycount>99</entrycount>')
    const merged = mergeServiceTags(stale, ORIGINAL).block
    expect(merged).toContain('<entrycount>3</entrycount>')
    expect(merged).not.toContain('<entrycount>99</entrycount>')
  })
})

describe('validateVoiceBlock (owner: валидация должна быть более строгой)', () => {
  const codes = (block: string): string[] => validateVoiceBlock(block).map((i) => i.code)

  test('a well-formed block has nothing to say', () => {
    expect(validateVoiceBlock(ORIGINAL)).toEqual([])
  })

  test('entrycount that disagrees with the entries is refused, with both numbers', () => {
    const wrong = ORIGINAL.replace('<entrycount>2</entrycount>', '<entrycount>36</entrycount>')
    const issue = validateVoiceBlock(wrong).find((i) => i.code === 'entrycount-mismatch')
    expect(issue).toBeDefined()
    expect(issue!.params).toEqual({ declared: 36, actual: 2 })
    // …and it points at the entrycount line, which is what the gutter marks.
    expect(issue!.line).toBe(9)
  })

  test('values follow the point table\'s own rules', () => {
    expect(codes(ORIGINAL.replace('basefreq="220"', 'basefreq="abc"'))).toContain('attr-not-a-number')
    expect(codes(ORIGINAL.replace('duration="1"', 'duration="-5"'))).toContain('negative-duration')
    expect(codes(ORIGINAL.replace('basefreq="220"', 'basefreq="-1"'))).toContain('negative-freq')
    expect(codes(ORIGINAL.replace('beatfreq="10"', 'beatfreq="-1"'))).toContain('negative-freq')
    expect(codes(ORIGINAL.replace('volume_left="0.5"', 'volume_left="1.5"'))).toContain('volume-out-of-range')
    expect(codes(ORIGINAL.replace('volume_right="0.5"', 'volume_right="-0.1"'))).toContain('volume-out-of-range')
  })

  test('an issue names the line of the offending entry, not of the block', () => {
    const bad = ORIGINAL.replace('duration="2"', 'duration="-2"')
    const issue = validateVoiceBlock(bad).find((i) => i.code === 'negative-duration')
    expect(issue!.line).toBe(12)
  })

  test('a block without entries, and text that is not a voice block at all', () => {
    expect(codes(ORIGINAL.replace(/<entries>[\s\S]*<\/entries>/u, ''))).toContain('no-entries')
    expect(codes('<entries></entries>')).toEqual(['not-a-voice-block'])
    expect(codes(ORIGINAL.replace(/<entry[^>]*\/>\n?/gu, ''))).toContain('no-entry')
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
