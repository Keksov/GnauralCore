import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData } from '@protocol'

import {
  liveVoiceMuteItems,
  mergeVoiceStatePatchesInto,
  seedVoiceStateFromSchedule,
} from './voice-state-model'

function schedule(): GnauralScheduleData {
  const voice = (id: number, over: Partial<GnauralScheduleData['voices'][number]> = {}) => ({
    id,
    type: 'tone',
    typeIndex: 0,
    description: `v${id}`,
    hidden: false,
    muted: false,
    mono: false,
    color: '#111111',
    audioFilePath: '',
    totalDurationSec: 10,
    entryCount: 0,
    entries: [],
    ...over,
  })
  return {
    title: 'T',
    author: 'A',
    description: 'D',
    totalTimeSec: 10,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [voice(1), voice(2, { color: '#222222', muted: true })],
  }
}

// VSD2.1 (F-0037, QA-I44): the overlay test that used to open this block is gone with the overlay.
// The rule lives once now, server-side — MindWaveCore/server/project-voice-state.test.ts covers it,
// including that an absent field falls back to the file's value. Keeping a copy of the test here
// would keep a copy of the rule here, which is what VSD-D6 forbids.
describe('voice-state section (project-store PR2.4 / PR-D11)', () => {
  test('seed captures the file values for every voice (one-time migration)', () => {
    const seeded = seedVoiceStateFromSchedule(schedule())
    expect(seeded['1']).toEqual({ color: '#111111', hidden: false, muted: false })
    expect(seeded['2']).toEqual({ color: '#222222', hidden: false, muted: true })
  })

  test('patch merge is immutable, per-field, and stacks over existing entries', () => {
    const base = seedVoiceStateFromSchedule(schedule())
    const next = mergeVoiceStatePatchesInto(base, [
      { voiceId: 1, muted: true },
      { voiceId: 1, color: '#ABCDEF' },
      { voiceId: 3, hidden: true },
    ])
    expect(next['1']).toEqual({ color: '#ABCDEF', hidden: false, muted: true })
    expect(next['3']).toEqual({ hidden: true })
    expect(base['1']).toEqual({ color: '#111111', hidden: false, muted: false })
  })
})

// new-project NP2.7 (NP-D24): the client half — the order the running engine gets carries the voice's
// `<id>` BESIDE the dump index. The index is counted in the dump of the FILE and the engine plays the
// composition it LOADED; once a voice is deleted mid-playback the two part company, and only the id
// still names the voice the owner clicked. The redirection itself is the server's
// (MindWaveCore/server/project-voice-state.ts, resolveVoiceMuteTargets) — locked there.
describe('liveVoiceMuteItems (NP2.7 / NP-D24)', () => {
  const voices = [{ id: 10 }, { id: 20 }, { id: 30 }]

  test('every mute order carries BOTH addresses — the id is not a replacement for the index', () => {
    expect(liveVoiceMuteItems(voices, [{ voiceId: 30, muted: true }])).toEqual([
      { voiceIndex: 2, voiceId: 30, muted: true },
    ])
    // The index is still the dump's own count: that is exactly what makes it a fallback and not a
    // second opinion — an older server reads it and behaves as it did before NP2.7.
    expect(liveVoiceMuteItems(voices, [{ voiceId: 10, muted: false }])).toEqual([
      { voiceIndex: 0, voiceId: 10, muted: false },
    ])
  })

  test('only patches that speak about `muted` become orders', () => {
    expect(liveVoiceMuteItems(voices, [
      { voiceId: 10, color: '#ABCDEF' },
      { voiceId: 20, hidden: true },
      { voiceId: 30, muted: true },
    ])).toEqual([{ voiceIndex: 2, voiceId: 30, muted: true }])
  })

  test('a voice the dump does not know is dropped — not sent with index -1', () => {
    // The server refuses the WHOLE batch on `voiceIndex: int >= 0`, so one unknown voice would take
    // its healthy siblings down with it.
    expect(liveVoiceMuteItems(voices, [
      { voiceId: 77, muted: true },
      { voiceId: 20, muted: true },
    ])).toEqual([{ voiceIndex: 1, voiceId: 20, muted: true }])
    expect(liveVoiceMuteItems([], [{ voiceId: 10, muted: true }])).toEqual([])
  })

  test('voice id 0 — a real address, first voice of the corpus', () => {
    expect(liveVoiceMuteItems([{ id: 0 }, { id: 1 }], [{ voiceId: 0, muted: true }])).toEqual([
      { voiceIndex: 0, voiceId: 0, muted: true },
    ])
  })
})
