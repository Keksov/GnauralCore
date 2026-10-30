// pcm-viz PCV2.2 (PCV-D7, owner п. 5) — правило `clip-unloadable` и его слияние с синхронным линтом.
//
// В панель «Проблемы» идёт только «движок не загрузит файл»; обрезки — рваный край на графике. Сводки
// приходят асинхронно: источник находок читает записи стора и НЕ перезапускает синхронный `lintSchedule`.
import { describe, expect, test } from 'bun:test'
import { shallowReactive, shallowRef } from 'vue'

import { GTRACK_LINT_RULES, clipUnloadableDiagnostics, lintSchedule, mergeDiagnostics, type ClipEntryLike, type GTrackDiagnostic } from './gtrack-lint'
import type { GTrackPoint, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { composeScheduleDiagnostics } from './use-gtrack-lanes'
import { PCM_TYPE_INDEX } from './voice-types'

let ptSeq = 0
function pt(timeSec: number, vol: number): GTrackPoint {
  return { id: `clip-lint-${ptSeq++}`, timeSec, volL: vol, volR: vol, baseFreq: 200, beatFreqHalf: 5 }
}

function voice(id: number, extra: Partial<GTrackVoice> = {}): GTrackVoice {
  return {
    id, type: 'pcm', typeIndex: PCM_TYPE_INDEX, description: `v${id}`, mono: false, color: null,
    audioFilePath: `clips/${id}.wav`, points: [pt(0, 0.5), pt(10, 0)], preparse: false, ...extra,
  }
}

function sched(voices: GTrackVoice[]): GTrackSchedule {
  return { title: '', author: '', description: '', totalTimeSec: 100, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, cyclic: true, voices }
}

const REFUSED: ClipEntryLike = { state: 'refused', reason: 'WAV file is not 16-bit (bits=24)' }

describe('clipUnloadableDiagnostics', () => {
  test('the rule is registered (the hide dialog and the sanitizer know it)', () => {
    expect(GTRACK_LINT_RULES).toContain('clip-unloadable')
  })

  test('refused -> exactly one error per voice, voice-level, with the voice name and the engine reason', () => {
    const out = clipUnloadableDiagnostics([voice(3)], () => REFUSED)
    expect(out.length).toBe(1)
    expect(out[0]).toMatchObject({
      rule: 'clip-unloadable',
      severity: 'error',
      voiceId: 3,
      pointIndex: null,
      timeSec: null,
      messageKey: 'audio.lint_clip_unloadable',
      messageParams: { name: 'v3', reason: 'WAV file is not 16-bit (bits=24)' },
    })
  })

  test('a voice without a description is named #id, as the other rules name it', () => {
    const [d] = clipUnloadableDiagnostics([voice(7, { description: '  ' })], () => REFUSED)
    expect(d!.messageParams.name).toBe('#7')
  })

  test('ready / loading / failed / missing entry -> nothing: «we do not know» is not an error', () => {
    for (const entry of [{ state: 'ready' }, { state: 'loading' }, { state: 'failed' }, undefined] as const) {
      expect(clipUnloadableDiagnostics([voice(1)], () => entry)).toEqual([])
    }
  })

  test('non-PCM voices and an empty path are ignored (the empty path is missing-audiofile\'s business)', () => {
    const binaural = voice(1, { type: 'binaural', typeIndex: 0, audioFilePath: 'clips/1.wav' })
    expect(clipUnloadableDiagnostics([binaural], () => REFUSED)).toEqual([])
    expect(clipUnloadableDiagnostics([voice(2, { audioFilePath: '' })], () => REFUSED)).toEqual([])
    expect(clipUnloadableDiagnostics([voice(2, { audioFilePath: '   ' })], () => REFUSED)).toEqual([])
  })

  test('the entry is asked by the voice\'s own path; only the refused voices get a finding', () => {
    const asked: string[] = []
    const out = clipUnloadableDiagnostics([voice(1), voice(2), voice(3)], (path) => {
      asked.push(path)
      return path === 'clips/2.wav' ? REFUSED : { state: 'ready' }
    })
    expect(asked).toEqual(['clips/1.wav', 'clips/2.wav', 'clips/3.wav'])
    expect(out.map((d) => d.voiceId)).toEqual([2])
  })

  test('two voices on one refused file -> one finding each (a finding is per voice)', () => {
    const out = clipUnloadableDiagnostics([voice(1, { audioFilePath: 'a.wav' }), voice(2, { audioFilePath: 'a.wav' })], () => REFUSED)
    expect(out.map((d) => d.voiceId)).toEqual([1, 2])
  })
})

describe('mergeDiagnostics', () => {
  const d = (rule: GTrackDiagnostic['rule'], severity: GTrackDiagnostic['severity'], voiceId: number): GTrackDiagnostic =>
    ({ rule, severity, voiceId, pointIndex: null, timeSec: null, message: '', messageKey: '', messageParams: {} })

  test('errors before warnings before info, stable inside a level', () => {
    const sync = [d('end-click', 'warning', 1), d('single-point', 'info', 2)]
    const extra = [d('clip-unloadable', 'error', 3), d('clip-unloadable', 'error', 4)]
    expect(mergeDiagnostics(sync, extra).map((x) => x.voiceId)).toEqual([3, 4, 1, 2])
  })

  test('nothing extra -> the sync list as it is', () => {
    const sync = [d('end-click', 'warning', 1)]
    expect(mergeDiagnostics(sync, [])).toEqual(sync)
  })
})

describe('composeScheduleDiagnostics — a summary arriving does not re-run lintSchedule', () => {
  test('sync findings + clip findings; a store entry change re-evaluates only the clip source', () => {
    const entries = shallowReactive(new Map<string, ClipEntryLike>())
    const schedule = shallowRef<GTrackSchedule | null>(sched([voice(1), voice(2)]))
    let lintRuns = 0
    const all = composeScheduleDiagnostics(schedule, (path) => entries.get(path), (s) => {
      lintRuns += 1
      return lintSchedule(s)
    })

    const before = all.value
    expect(lintRuns).toBe(1)
    expect(before.some((x) => x.rule === 'clip-unloadable')).toBeFalse()

    // the summary of voice 2's file arrives: refused
    entries.set('clips/2.wav', REFUSED)
    const after = all.value
    expect(after.filter((x) => x.rule === 'clip-unloadable').map((x) => x.voiceId)).toEqual([2])
    expect(after[0]!.rule).toBe('clip-unloadable') // an error leads the list
    expect(lintRuns).toBe(1) // <- the point of the split

    // the sync findings are the SAME objects (the hidden-list filter compares by identity)
    for (const x of before) expect(after).toContain(x)

    // a loading -> ready flip of voice 1 changes nothing in the list and does not lint
    entries.set('clips/1.wav', { state: 'ready' })
    expect(all.value.filter((x) => x.rule === 'clip-unloadable').length).toBe(1)
    expect(lintRuns).toBe(1)

    // an EDIT of the schedule (a new object, as syncSchedule gives) lints again
    schedule.value = sched([voice(1), voice(2)])
    expect(all.value.filter((x) => x.rule === 'clip-unloadable').length).toBe(1)
    expect(lintRuns).toBe(2)

    // the voice is gone from the schedule -> its finding is gone with it
    schedule.value = sched([voice(1)])
    expect(all.value.some((x) => x.rule === 'clip-unloadable')).toBeFalse()
  })

  test('no schedule -> nothing, and no lint', () => {
    let lintRuns = 0
    const all = composeScheduleDiagnostics(shallowRef<GTrackSchedule | null>(null), () => REFUSED, () => {
      lintRuns += 1
      return []
    })
    expect(all.value).toEqual([])
    expect(lintRuns).toBe(0)
  })

  test('the source only READS: it never asks for a summary (the lanes that draw clips do)', () => {
    const asked: string[] = []
    const all = composeScheduleDiagnostics(shallowRef<GTrackSchedule | null>(sched([voice(1)])), (path) => {
      asked.push(path)
      return undefined
    })
    expect(all.value.some((x) => x.rule === 'clip-unloadable')).toBeFalse()
    expect(asked).toEqual(['clips/1.wav']) // an entry() read, the store's request() is not even in reach
  })
})
