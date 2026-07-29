import { describe, expect, test } from 'bun:test'

import { muteSnapshot, restoreMutePatches, soloMutePatches, type LaneVoiceIds } from './lane-solo'

const LANES: LaneVoiceIds[] = [
  { id: 1, voiceIds: [10, 11] },
  { id: 2, voiceIds: [20] },
  { id: 3, voiceIds: [30] },
]

const unmuted = () => false
const byId = (muted: readonly number[]) => (voiceId: number): boolean => muted.includes(voiceId)

const sorted = (patches: { voiceId: number; muted: boolean }[]) =>
  [...patches].sort((a, b) => a.voiceId - b.voiceId)

describe('soloMutePatches (Shift+S, AH-D4)', () => {
  test('mutes every other lane and leaves the focused one audible', () => {
    expect(sorted(soloMutePatches(LANES, 1, unmuted))).toEqual([
      { voiceId: 20, muted: true },
      { voiceId: 30, muted: true },
    ])
  })

  test('a voice already in the wanted state produces no patch — each one costs a round-trip', () => {
    // 20 is muted by hand already, so only 30 has to change.
    expect(sorted(soloMutePatches(LANES, 1, byId([20])))).toEqual([{ voiceId: 30, muted: true }])
  })

  test('unmutes the focused lane if it was muted', () => {
    expect(sorted(soloMutePatches(LANES, 1, byId([10, 11, 20, 30])))).toEqual([
      { voiceId: 10, muted: false },
      { voiceId: 11, muted: false },
    ])
  })

  test('a voice shared with the focused lane stays audible — being heard is the point', () => {
    const shared: LaneVoiceIds[] = [{ id: 1, voiceIds: [10] }, { id: 2, voiceIds: [10, 20] }]
    expect(sorted(soloMutePatches(shared, 1, unmuted))).toEqual([{ voiceId: 20, muted: true }])
  })

  test('soloing the only lane changes nothing', () => {
    expect(soloMutePatches([{ id: 1, voiceIds: [10] }], 1, unmuted)).toEqual([])
  })
})

describe('muteSnapshot / restoreMutePatches', () => {
  test('a snapshot covers every voice the command could touch', () => {
    expect([...muteSnapshot(LANES, byId([20])).entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [10, false], [11, false], [20, true], [30, false],
    ])
  })

  // The reason the snapshot exists: solo is a bulk mute, so switching it off must not erase the
  // mutes the user had set by hand before soloing.
  test('restoring brings back a hand-set mute that solo overwrote', () => {
    const snapshot = muteSnapshot(LANES, byId([20]))
    // After solo on lane 1: 20 and 30 muted, 10/11 audible.
    expect(sorted(restoreMutePatches(snapshot, byId([20, 30])))).toEqual([{ voiceId: 30, muted: false }])
  })

  test('nothing to restore when the state already matches the snapshot', () => {
    expect(restoreMutePatches(muteSnapshot(LANES, unmuted), unmuted)).toEqual([])
  })
})
