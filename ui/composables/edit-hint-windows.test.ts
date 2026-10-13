import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry, GnauralScheduleVoice } from '../protocol'

import { editHintWindows, mergeHintWindows } from './edit-hint-windows'

// The hint drives the BLUR only — the server's windows replace it. So the property that matters is
// "never miss the edited stretch"; being wider than necessary is the harmless direction.

const entry = (aStart: number, aEnd: number, aBase = 200, aVol = 0.5): GnauralScheduleEntry => ({
  startSec: aStart,
  endSec: aEnd,
  durationSec: aEnd - aStart,
  baseFreqStart: aBase,
  baseFreqEnd: aBase,
  beatFreqHalfStart: 5,
  beatFreqHalfEnd: 5,
  volLStart: aVol,
  volLEnd: aVol,
  volRStart: aVol,
  volREnd: aVol,
})

const voice = (aId: number, aEntries: readonly GnauralScheduleEntry[]): GnauralScheduleVoice => ({
  id: aId,
  type: 'binaural',
  typeIndex: 0,
  description: `v${aId}`,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: '',
  totalDurationSec: aEntries.reduce((sum, e) => sum + e.durationSec, 0),
  entryCount: aEntries.length,
  entries: aEntries,
})

const schedule = (aVoices: readonly GnauralScheduleVoice[]): GnauralScheduleData => ({
  title: 'T',
  author: 'A',
  description: 'D',
  totalTimeSec: Math.max(0, ...aVoices.map((v) => v.totalDurationSec)),
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: aVoices.length,
  voices: aVoices,
})

const BASE = [entry(0, 10), entry(10, 20), entry(20, 30), entry(30, 40)]

describe('editHintWindows (IR7.4)', () => {
  test('a changed entry marks it and its predecessor', () => {
    // Entry 2 changed frequency. Entry 1 interpolates TOWARD entry 2's start values, so it sounds
    // different too — the window starts at entry 1, not at entry 2.
    const after = [BASE[0]!, BASE[1]!, entry(20, 30, 333), BASE[3]!]
    const result = editHintWindows(schedule([voice(0, BASE)]), schedule([voice(0, after)]))
    expect(result).toEqual([{ startSec: 10, endSec: 30 }])
  })

  test('the first entry needs no predecessor', () => {
    const after = [entry(0, 10, 333), BASE[1]!, BASE[2]!, BASE[3]!]
    const result = editHintWindows(schedule([voice(0, BASE)]), schedule([voice(0, after)]))
    expect(result).toEqual([{ startSec: 0, endSec: 10 }])
  })

  test('an untouched voice contributes nothing', () => {
    const after = [BASE[0]!, BASE[1]!, entry(20, 30, 333), BASE[3]!]
    const result = editHintWindows(
      schedule([voice(0, BASE), voice(1, BASE)]),
      schedule([voice(0, after), voice(1, BASE)]),
    )
    expect(result).toEqual([{ startSec: 10, endSec: 30 }])
  })

  test('two voices edited in different places give two windows', () => {
    const editedEarly = [entry(0, 10, 333), BASE[1]!, BASE[2]!, BASE[3]!]
    const editedLate = [BASE[0]!, BASE[1]!, BASE[2]!, entry(30, 40, 333)]
    const result = editHintWindows(
      schedule([voice(0, BASE), voice(1, BASE)]),
      schedule([voice(0, editedEarly), voice(1, editedLate)]),
    )
    expect(result).toEqual([
      { startSec: 0, endSec: 10 },
      { startSec: 20, endSec: 40 },
    ])
  })

  test('a voice whose total duration moved marks the whole schedule', () => {
    // Every absolute position after the edit may have shifted; the hint cannot localize that, and
    // guessing narrow would leave the moved part unmarked.
    const longer = [BASE[0]!, BASE[1]!, BASE[2]!, entry(30, 45)]
    const result = editHintWindows(schedule([voice(0, BASE)]), schedule([voice(0, longer)]))
    expect(result).toEqual([{ startSec: 0, endSec: 45 }])
  })

  test('a changed voice set marks the whole schedule', () => {
    const result = editHintWindows(
      schedule([voice(0, BASE)]),
      schedule([voice(0, BASE), voice(1, BASE)]),
    )
    expect(result).toEqual([{ startSec: 0, endSec: 40 }])
  })

  test('nothing to compare against gives no hint at all', () => {
    expect(editHintWindows(null, schedule([voice(0, BASE)]))).toEqual([])
    expect(editHintWindows(schedule([voice(0, BASE)]), null)).toEqual([])
  })

  test('an inserted point stays local as long as the total holds', () => {
    // Splitting one segment in two: the entries around it keep their absolute positions, so only the
    // split stretch (plus its predecessor) is marked.
    const after = [BASE[0]!, BASE[1]!, entry(20, 25), entry(25, 30), BASE[3]!]
    const result = editHintWindows(schedule([voice(0, BASE)]), schedule([voice(0, after)]))
    expect(result).toEqual([{ startSec: 10, endSec: 30 }])
  })
})

describe('mergeHintWindows (IR7.4)', () => {
  test('merges overlapping and touching windows, drops empty ones', () => {
    expect(
      mergeHintWindows([
        { startSec: 20, endSec: 30 },
        { startSec: 5, endSec: 5 },
        { startSec: 0, endSec: 20 },
        { startSec: 50, endSec: 60 },
      ]),
    ).toEqual([
      { startSec: 0, endSec: 30 },
      { startSec: 50, endSec: 60 },
    ])
  })
})
