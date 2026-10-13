import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData } from '../protocol'

import { GTrackModel, quantizeGnauralValue, type GTrackPoint, type GTrackSchedule, type GTrackVoice } from './gtrack-model'
import { applyEndClickFix, applyLoopClickFix, applyLoopClickFixReverse, applyZeroRunFix, filterIgnored, lintSchedule, type GTrackLintRule } from './gtrack-lint'

// Линтер точки по id не адресует, но тип точки без id не бывает: свой счётчик файла, а не
// newPointId() модели, — чтобы не двигать общий синглтон соседних файлов набора.
let ptSeq = 0
function pt(timeSec: number, volL: number, volR: number, baseFreq = 200, beatFreqHalf = 5): GTrackPoint {
  return { id: `lint-${ptSeq++}`, timeSec, volL, volR, baseFreq, beatFreqHalf }
}

function voice(id: number, points: GTrackPoint[], extra: Partial<GTrackVoice> = {}): GTrackVoice {
  return {
    id, type: 'binaural', typeIndex: 0, description: `v${id}`, mono: false, color: null,
    audioFilePath: '', points, preparse: false, ...extra,
  }
}

function sched(voices: GTrackVoice[], loopCount = 1): GTrackSchedule {
  return { title: '', author: '', description: '', totalTimeSec: 100, loopCount,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, cyclic: true, voices }
}

const rules = (s: GTrackSchedule): GTrackLintRule[] => lintSchedule(s).map((d) => d.rule)

describe('lintSchedule (GT9.1 / GT-D21)', () => {
  test('end-click: a voice ending at non-zero volume is flagged; ending at zero is not', () => {
    const loud = sched([voice(0, [pt(0, 0.5, 0.5), pt(10, 0.73, 0.73)])])
    const diags = lintSchedule(loud)
    expect(diags.some((d) => d.rule === 'end-click')).toBe(true)
    const clickAt = diags.find((d) => d.rule === 'end-click')!
    expect(clickAt.voiceId).toBe(0)
    expect(clickAt.pointIndex).toBe(1) // the last point
    expect(clickAt.timeSec).toBe(10)

    const faded = sched([voice(0, [pt(0, 0.5, 0.5), pt(9.9, 0.5, 0.5), pt(10, 0, 0)])])
    expect(rules(faded)).not.toContain('end-click')
  })

  test('looped schedules (loops!=1) emit NO end-click — the seam rule governs (GT10.26)', () => {
    // subterranean shape: constant loud voice in a 100x-looped file -> end==start -> NO diagnostics.
    const constant = [pt(0, 0.34, 0.17), pt(15, 0.34, 0.17)]
    expect(rules(sched([voice(1, constant)], 100))).toEqual([])
    // loud end + different start in a looped file -> loop-click only, never end-click.
    const uneven = [pt(0, 0.1, 0.1), pt(15, 0.6, 0.6)]
    const rr = rules(sched([voice(1, uneven)], 100))
    expect(rr).toContain('loop-click')
    expect(rr).not.toContain('end-click')
  })

  test('loop-click: only when loopCount>1 and end volume != start volume', () => {
    const pts = [pt(0, 0.2, 0.2), pt(10, 0.8, 0.8)] // start 0.2 != end 0.8
    expect(rules(sched([voice(0, pts)], 57))).toContain('loop-click') // loops -> seam click
    expect(rules(sched([voice(0, pts)], 1))).not.toContain('loop-click') // single pass -> no seam
    const even = [pt(0, 0.3, 0.3), pt(10, 0.3, 0.3)] // start == end
    expect(rules(sched([voice(0, even)], 100))).not.toContain('loop-click')
  })

  test('degenerate-tail: only a genuine collapse; the lone terminal loop-return anchor is structural (GT10.21)', () => {
    // A single terminal anchor (real segment, then a ~zero-duration jump to the wrap value) is
    // NORMAL Gnaural structure -> NOT flagged (this was the mass false positive pre-GT10.21).
    const anchorOnly = sched([voice(0, [pt(0, 0.5, 0.5), pt(50, 0.5, 0.5), pt(50 + 1e-13, 0.5, 0.5)])])
    expect(rules(anchorOnly)).not.toContain('degenerate-tail')
    // >= 2 trailing zero-duration segments = a real collapsed tail.
    const collapsed = sched([voice(0, [pt(0, 0.5, 0.5), pt(50, 0.5, 0.5), pt(50, 0.3, 0.3), pt(50, 0.5, 0.5)])])
    expect(rules(collapsed)).toContain('degenerate-tail')
  })

  test('GT10.21: the loop-return terminal (Gnaural circular wrap) is NOT an end-click / degenerate-tail', () => {
    // ForestMeditation voice 0 shape: audible content fades to 0, then a zero-duration terminal node
    // carrying point[0]'s volume (the circular loop-return). The AUDIBLE end is silent -> no click.
    const forest0 = sched([voice(0, [pt(0, 0.72, 0.72), pt(29.9, 0.72, 0.72), pt(30, 0, 0), pt(30, 0.72, 0.72)])])
    expect(rules(forest0)).not.toContain('end-click')
    expect(rules(forest0)).not.toContain('degenerate-tail')
    // Voice 20 shape: the last real segment ramps back UP to the start level (seam-aligned loop
    // design) -> end == start -> not flagged even though it ends loud (fade-to-zero could not
    // persist anyway: the wrap forces the final value back to point[0]).
    const forest20 = sched([voice(20, [pt(0, 0.206, 0.206), pt(1453, 0, 0), pt(1500, 0.206, 0.206)])])
    expect(rules(forest20)).not.toContain('end-click')
  })

  test('zero-run: >=2 consecutive zero-duration segments (CandyWreck)', () => {
    // 4 points at the same time = 3 consecutive zero-duration segments.
    const s = sched([voice(0, [pt(0, 0.4, 0.4), pt(9, 0.4, 0.4), pt(9, 0.3, 0.3), pt(9, 0.2, 0.2), pt(9, 0, 0)])])
    const zr = lintSchedule(s).filter((d) => d.rule === 'zero-run')
    expect(zr.length).toBe(1)
    expect(zr[0]!.pointIndex).toBe(1)
  })

  test('extreme-value: NaN is an error; denormal + out-of-range are warnings', () => {
    const nan = lintSchedule(sched([voice(0, [pt(0, 0.5, 0.5), pt(10, Number.NaN, 0.5)])]))
    const ev = nan.find((d) => d.rule === 'extreme-value')!
    expect(ev.severity).toBe('error')

    const denorm = lintSchedule(sched([voice(0, [pt(0, 4e-70, 0.5), pt(10, 0, 0)])])) // Penfold 4e-70
    expect(denorm.some((d) => d.rule === 'extreme-value' && d.severity === 'warning')).toBe(true)

    const over = lintSchedule(sched([voice(0, [pt(0, 1.5, 0.5), pt(10, 0, 0)])]))
    expect(over.some((d) => d.rule === 'extreme-value')).toBe(true)
  })

  test('missing-audiofile: a pcm voice with no source path', () => {
    const noFile = sched([voice(1, [pt(0, 0.3, 0.3), pt(10, 0, 0)], { typeIndex: 2, type: 'pcm', audioFilePath: '' })])
    expect(rules(noFile)).toContain('missing-audiofile')
    const withFile = sched([voice(1, [pt(0, 0.3, 0.3), pt(10, 0, 0)], { typeIndex: 2, type: 'pcm', audioFilePath: 'clip.wav' })])
    expect(rules(withFile)).not.toContain('missing-audiofile')
  })

  test('a clean schedule (fade to zero, single pass) yields no diagnostics', () => {
    const clean = sched([
      voice(0, [pt(0, 0.5, 0.5), pt(30, 0.6, 0.6), pt(30.1, 0, 0)]),
      voice(1, [pt(0, 0.2, 0.2), pt(60, 0.2, 0.2), pt(60.1, 0, 0)]),
    ], 1)
    expect(lintSchedule(clean)).toEqual([])
  })

  test('errors sort before warnings', () => {
    const s = sched([voice(0, [pt(0, 0.5, 0.5), pt(10, Number.POSITIVE_INFINITY, 0.9)])]) // error + end-click warning
    const diags = lintSchedule(s)
    expect(diags[0]!.severity).toBe('error')
  })

  // new-project NP-D7 (owner п. 7): a voice of 0 or 1 points became a legal state of the model, and
  // until NP1.1 every rule in this file skipped it in silence — the panel said «Проблем не
  // обнаружено» about exactly the voice that is not in the audio.
  test('NP-D7: no-points — an empty voice is reported, at info level', () => {
    const diags = lintSchedule(sched([voice(0, [])]))
    expect(diags.map((d) => d.rule)).toEqual(['no-points'])
    expect(diags[0]!.severity).toBe('info')
    expect(diags[0]!.voiceId).toBe(0)
    expect(diags[0]!.pointIndex).toBeNull() // voice-level: there is no point to navigate to
    expect(diags[0]!.timeSec).toBeNull()
    expect(diags[0]!.messageKey).toBe('audio.lint_no_points')
    expect(diags[0]!.messageParams).toEqual({ name: 'v0' })
  })

  test('NP-D7: single-point — one point is zero segments, and segments are what sounds', () => {
    const diags = lintSchedule(sched([voice(3, [pt(12, 0.5, 0.5)])]))
    expect(diags.map((d) => d.rule)).toEqual(['single-point'])
    expect(diags[0]!.severity).toBe('info')
    expect(diags[0]!.pointIndex).toBe(0) // navigable — the one point IS the place to look
    expect(diags[0]!.timeSec).toBe(12)
    expect(diags[0]!.messageKey).toBe('audio.lint_single_point')
  })

  test('NP-D7: a short voice is still scanned for bad VALUES — the new rule replaces no other', () => {
    const diags = lintSchedule(sched([voice(0, [pt(0, 1.5, 0.5)])])) // volL out of [0,1]
    expect(diags.map((d) => d.rule).sort()).toEqual(['extreme-value', 'single-point'])
    // ...and an empty voice that is also a pcm without a file reports both of ITS problems.
    const pcm = lintSchedule(sched([voice(1, [], { typeIndex: 2, type: 'pcm', audioFilePath: '' })]))
    expect(pcm.map((d) => d.rule).sort()).toEqual(['missing-audiofile', 'no-points'])
  })

  test('NP-D7: two-point voices are untouched — the new rules add no noise to a healthy file', () => {
    const clean = sched([
      voice(0, [pt(0, 0.5, 0.5), pt(30, 0.6, 0.6), pt(30.1, 0, 0)]),
      voice(1, [pt(0, 0.2, 0.2), pt(60, 0.2, 0.2), pt(60.1, 0, 0)]),
    ], 1)
    expect(lintSchedule(clean)).toEqual([])
  })

  // The severity comparator had to become rank-based: the old binary one ("error or not") answered
  // "after" for BOTH sides of a warning/info pair, which is an inconsistent comparator.
  test('NP-D7: info sorts after error and after warning', () => {
    const s = sched([
      voice(0, []), // info
      voice(1, [pt(0, 0.5, 0.5), pt(10, 0.73, 0.73)]), // warning: end-click
      voice(2, [pt(0, 0.5, 0.5), pt(10, Number.NaN, 0.5)]), // error: extreme-value
    ])
    const sev = lintSchedule(s).map((d) => d.severity)
    expect(sev).toEqual(['error', 'warning', 'info'])
  })
})

// One loud tonal voice (ends at 0.7), as a dump the model can load.
function loudDump(loopCount = 1): GnauralScheduleData {
  return {
    title: '', author: '', description: '', totalTimeSec: 10, loopCount,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{
      id: 0, type: 'binaural', typeIndex: 0, description: 'v', hidden: false, muted: false,
      mono: false, color: null, audioFilePath: '', totalDurationSec: 10, entryCount: 1,
      entries: [{ startSec: 0, endSec: 10, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 200,
        beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 0.2, volLEnd: 0.7, volRStart: 0.2, volREnd: 0.7 }],
    }],
  }
}

describe('GT9.3 auto-fix operations clear the diagnostic (model + lint)', () => {
  test('end-fade: insert a point 0.1s before the end + drive the last point to zero', () => {
    const model = new GTrackModel(loudDump())
    expect(lintSchedule(model.schedule).some((d) => d.rule === 'end-click')).toBe(true)
    model.edit(() => {
      const pts = model.schedule.voices[0]!.points
      const endTime = pts[pts.length - 1]!.timeSec
      model.insertPoint(0, endTime - 0.1)
      const v = model.schedule.voices.find((x) => x.id === 0)!
      model.setPointFields(0, v.points.length - 1, { volL: 0, volR: 0 })
    })
    expect(lintSchedule(model.schedule).some((d) => d.rule === 'end-click')).toBe(false)
  })

  test('loop-align: matching the last point volume to the first clears the loop-click', () => {
    const model = new GTrackModel(loudDump(5)) // loops -> seam click (start 0.2 != end 0.7)
    expect(lintSchedule(model.schedule).some((d) => d.rule === 'loop-click')).toBe(true)
    model.edit(() => {
      const pts = model.schedule.voices[0]!.points
      const first = pts[0]!
      model.setPointFields(0, pts.length - 1, { volL: first.volL, volR: first.volR })
    })
    expect(lintSchedule(model.schedule).some((d) => d.rule === 'loop-click')).toBe(false)
  })
})

// GT10.26: the PURE fix functions on real-world tail shapes (subterranean's Nizy Face = 0.1s tail).
function dumpWith(entries: Array<{ dur: number; v0: number; v1: number }>): GnauralScheduleData {
  let t = 0
  const list = entries.map((e) => {
    const seg = { startSec: t, endSec: t + e.dur, durationSec: e.dur, baseFreqStart: 150, baseFreqEnd: 150,
      beatFreqHalfStart: 2, beatFreqHalfEnd: 2, volLStart: e.v0, volLEnd: e.v1, volRStart: e.v0, volREnd: e.v1 }
    t += e.dur
    return seg
  })
  return { title: '', author: '', description: '', totalTimeSec: t, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{ id: 7, type: 'binaural', typeIndex: 0, description: 'v', hidden: false, muted: false,
      mono: false, color: null, audioFilePath: '', totalDurationSec: t, entryCount: list.length, entries: list }] }
}

describe('applyEndClickFix (GT10.26) — pure, on real tail shapes', () => {
  test('short 0.1s tail (Nizy Face shape): succeeds, dirties the model, clears the diagnostic', () => {
    const m = new GTrackModel(dumpWith([{ dur: 14.925, v0: 0.3, v1: 0.34 }, { dur: 0.1, v0: 0.34, v1: 0.34 }]))
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'end-click')).toBe(true)
    expect(applyEndClickFix(m, 7)).toBe(true)
    expect(m.isDirty).toBe(true)
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'end-click')).toBe(false)
    expect(m.canUndo).toBe(true) // one undo unit recorded
  })

  // JF7.6: the fix inserts its fade point, but the TAIL cannot hold silence — the .gnaural format is
  // cyclic, so the last point's values are the first point's (GnauralSchedule.pas:678-697) and the
  // model now holds that invariant (without it every such edit made the reload differ from the model,
  // which is what emptied the journal). A real fade-out therefore needs the schedule marked
  // non-cyclic — the owner's JF-D16, phase A2. Until then these assert the honest outcome.
  test('long tail: inserts a fade point 0.1s before the end; the tail mirrors the first point', () => {
    const m = new GTrackModel(dumpWith([{ dur: 60, v0: 0.5, v1: 0.5 }]))
    const before = m.schedule.voices[0]!.points.length
    expect(applyEndClickFix(m, 7)).toBe(true)
    const pts = m.schedule.voices[0]!.points
    expect(pts.length).toBe(before + 1)
    expect(pts[pts.length - 1]!.volL).toBe(pts[0]!.volL) // the tail is the cyclic wrap, not free
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'end-click')).toBe(false)
  })

  test('degenerate cluster: borrows the fade from the last real segment, zeroes the cluster', () => {
    const m = new GTrackModel(dumpWith([
      { dur: 30, v0: 0.4, v1: 0.4 }, { dur: 0.001, v0: 0.4, v1: 0.35 }, { dur: 0.0005, v0: 0.35, v1: 0.3 },
    ]))
    expect(applyEndClickFix(m, 7)).toBe(true)
    const pts = m.schedule.voices[0]!.points
    for (const p of pts.slice(-3, -1)) expect(Math.max(p.volL, p.volR)).toBe(0) // the cluster is silenced
    expect(pts[pts.length - 1]!.volL).toBe(pts[0]!.volL) // the tail mirrors (JF7.6)
  })

  test('loop-click fix aligns the seam and dirties the model', () => {
    const m = new GTrackModel({ ...dumpWith([{ dur: 10, v0: 0.2, v1: 0.8 }]), loopCount: 50 })
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'loop-click')).toBe(true)
    expect(applyLoopClickFix(m, 7)).toBe(true)
    expect(m.isDirty).toBe(true)
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'loop-click')).toBe(false)
  })
})


// LP2.1 (lint-problems-panel, LP-D7; бывший BK4): схлопывание кластера «нулевых» сегментов.
// Формы взяты у реального пресета: DrivingTriplets, голос «Manatee's digress» — четыре РАЗНЫЕ точки
// с разным биением (58.9 → 39.3 → 29.5 → 24.5 Гц) внутри 8.5 мс, а не дубликаты.
function dumpRich(entries: Array<{ dur: number; beat: number; vol: number }>): GnauralScheduleData {
  let t = 0
  const list = entries.map((e, i) => {
    const next = entries[i + 1] ?? e
    const seg = { startSec: t, endSec: t + e.dur, durationSec: e.dur,
      baseFreqStart: 200 + e.beat, baseFreqEnd: 200 + next.beat,
      beatFreqHalfStart: e.beat, beatFreqHalfEnd: next.beat,
      volLStart: e.vol, volLEnd: next.vol, volRStart: e.vol, volREnd: next.vol }
    t += e.dur
    return seg
  })
  return { title: '', author: '', description: '', totalTimeSec: t, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{ id: 7, type: 'binaural', typeIndex: 0, description: 'v', hidden: false, muted: false,
      mono: false, color: null, audioFilePath: '', totalDurationSec: t, entryCount: list.length, entries: list }] }
}

/** Форма Manatee: 4 нулевых сегмента у самого начала, затем нормальный голос. */
const MANATEE_START = [
  { dur: 0.00044, beat: 29.5, vol: 0.72 },
  { dur: 0.0022, beat: 19.6, vol: 0.73 },
  { dur: 0.0029, beat: 14.7, vol: 0.73 },
  { dur: 0.0029, beat: 12.3, vol: 0.73 },
  { dur: 10, beat: 10.5, vol: 0.74 },
  { dur: 10, beat: 9, vol: 0.75 },
]

describe('applyZeroRunFix (LP2.1, LP-D7) — кластер нулевых сегментов схлопывается в одну точку', () => {
  test('кластер У НАЧАЛА: одна точка со временем первой и значениями последней; длительность цела', () => {
    const m = new GTrackModel(dumpRich(MANATEE_START))
    const before = m.schedule.voices[0]!.points
    const beforeCount = before.length
    const totalBefore = before[before.length - 1]!.timeSec
    // Размер кластера НЕ пишем руками: его объявляет само правило (count = число нулевых
    // сегментов), а N сегментов — это N+1 точка, из которых остаётся одна.
    const diag = lintSchedule(m.schedule).find((d) => d.rule === 'zero-run' && d.pointIndex === 0)
    expect(diag).toBeDefined()
    const zeroSegments = diag!.messageParams!['count'] as number
    const survivor = before[zeroSegments]! // последняя точка кластера — её значения обязаны выжить

    expect(applyZeroRunFix(m, 7, 0)).toBe(true)

    const pts = m.schedule.voices[0]!.points
    expect(pts.length).toBe(beforeCount - zeroSegments) // N+1 точка кластера стала одной
    expect(pts[0]!.timeSec).toBe(0) // время первой
    // Сравниваем через настоящую quantizeGnauralValue: модель квантует ПРАВЛЕНЫЙ голос до 1e-3 на
    // коммите (JF1.1/JF-D2) — иначе сохранение и перечитывание разошлись бы. Это касается всей
    // правки, включая хвост голоса, поэтому «длительность цела» значит «цела в точности пайплайна».
    expect(pts[0]!.beatFreqHalf).toBe(quantizeGnauralValue(survivor.beatFreqHalf)) // значения последней
    expect(pts[0]!.volL).toBe(quantizeGnauralValue(survivor.volL))
    expect(pts[0]!.baseFreq).toBe(quantizeGnauralValue(survivor.baseFreq))
    expect(pts[pts.length - 1]!.timeSec).toBe(quantizeGnauralValue(totalBefore))
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'zero-run')).toBe(false)
    expect(m.isDirty).toBe(true)

    // Одна единица отмены: Undo возвращает и точки, и диагностику.
    expect(m.canUndo).toBe(true)
    expect(m.undo()).toBe(true)
    expect(m.schedule.voices[0]!.points.length).toBe(beforeCount)
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'zero-run' && d.pointIndex === 0)).toBe(true)
  })

  test('кластер В СЕРЕДИНЕ: соседи по времени не сдвигаются', () => {
    const m = new GTrackModel(dumpRich([
      { dur: 5, beat: 10, vol: 0.5 },
      { dur: 0.001, beat: 11, vol: 0.5 }, { dur: 0.001, beat: 12, vol: 0.5 }, { dur: 0.001, beat: 13, vol: 0.5 },
      { dur: 5, beat: 14, vol: 0.6 },
      { dur: 5, beat: 15, vol: 0.7 },
    ]))
    const run = lintSchedule(m.schedule).find((d) => d.rule === 'zero-run')
    expect(run?.pointIndex).toBe(1)
    const zeroSegments = run!.messageParams!['count'] as number
    const timesBefore = m.schedule.voices[0]!.points.map((p) => p.timeSec)

    expect(applyZeroRunFix(m, 7, 1)).toBe(true)

    const pts = m.schedule.voices[0]!.points
    const q = quantizeGnauralValue // правленый голос квантуется на коммите (JF1.1/JF-D2)
    expect(pts[0]!.timeSec).toBe(q(timesBefore[0]!)) // предшественник на месте
    expect(pts[1]!.timeSec).toBe(q(timesBefore[1]!)) // выживший стоит во времени НАЧАЛА кластера
    // Кластер из N нулевых сегментов занимает точки [1 .. 1+N] (N+1 штука), и ВСЕ они, кроме
    // первой, удаляются — значит следующей уцелевшей идёт точка 1+N+1, а не 1+N.
    expect(pts[2]!.timeSec).toBe(q(timesBefore[2 + zeroSegments]!))
    expect(pts[pts.length - 1]!.timeSec).toBe(q(timesBefore[timesBefore.length - 1]!))
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'zero-run')).toBe(false)
  })

  test('кластер У КОНЦА не трогается: там распоряжаются end-click / degenerate-tail', () => {
    const m = new GTrackModel(dumpRich([
      { dur: 10, beat: 10, vol: 0.5 },
      { dur: 0.001, beat: 11, vol: 0.5 }, { dur: 0.001, beat: 12, vol: 0.5 }, { dur: 0.001, beat: 13, vol: 0.5 },
    ]))
    const run = lintSchedule(m.schedule).find((d) => d.rule === 'zero-run')
    expect(run).toBeDefined()
    const before = m.schedule.voices[0]!.points.length

    expect(applyZeroRunFix(m, 7, run!.pointIndex!)).toBe(false)
    expect(m.schedule.voices[0]!.points.length).toBe(before)
    expect(m.isDirty).toBe(false)
  })

  test('под индексом нет кластера (< 2 нулевых сегментов) — отказ, модель чиста', () => {
    const m = new GTrackModel(dumpRich(MANATEE_START))
    expect(applyZeroRunFix(m, 7, 3)).toBe(false) // от точки 3 идёт только один нулевой сегмент
    expect(applyZeroRunFix(m, 7, 4)).toBe(false) // дальше вообще нормальные сегменты
    expect(m.isDirty).toBe(false)
  })

  test('неправимый (preparse) голос — отказ', () => {
    const dump = dumpRich(MANATEE_START)
    const m = new GTrackModel(dump, [7]) // 7 — id голоса, помечаем как preparse
    expect(m.isVoiceEditable(7)).toBe(false)
    expect(applyZeroRunFix(m, 7, 0)).toBe(false)
    expect(m.isDirty).toBe(false)
  })
})


describe('шов цикла: оба направления и общий эффективный конец (LP3.1, LP-D8)', () => {
  /** Форма «Manatee»: настоящий сегмент, а за ним структурные терминалы нулевой длительности. */
  function seamDump(startVol: number, endVol: number): GnauralScheduleData {
    return { ...dumpRich([
      { dur: 10, beat: 10, vol: startVol },
      { dur: 10, beat: 10, vol: endVol },
      { dur: 0.0004, beat: 10, vol: endVol },
      { dur: 0.0004, beat: 10, vol: startVol },
    ]), loopCount: 0 }
  }

  // ЗАМОК на дефект, найденный замером 2026-09-05: правило судит о шве по ЭФФЕКТИВНОМУ концу, а
  // фикс писал в последнюю точку — на голосе с терминалами это была запись значения point[0]
  // поверх его же зеркала. Функция возвращала true, модель грязнилась, диагностика оставалась.
  test('конец → к началу: диагностика РЕАЛЬНО уходит на голосе со структурными терминалами', () => {
    const m = new GTrackModel(seamDump(0.72, 0.85))
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'loop-click')).toBe(true)
    expect(applyLoopClickFix(m, 7)).toBe(true)
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'loop-click')).toBe(false)
    expect(m.isDirty).toBe(true)
  })

  test('начало → к концу: зеркальный вариант выравнивает тот же шов', () => {
    const m = new GTrackModel(seamDump(0.72, 0.85))
    const pts = m.schedule.voices[0]!.points
    const endVol = pts[2]!.volL // эффективный конец — точка, замыкающая последний настоящий сегмент
    expect(applyLoopClickFixReverse(m, 7)).toBe(true)
    expect(m.schedule.voices[0]!.points[0]!.volL).toBe(quantizeGnauralValue(endVol))
    expect(lintSchedule(m.schedule).some((d) => d.rule === 'loop-click')).toBe(false)
    expect(m.isDirty).toBe(true)
  })

  test('два направления ведут к РАЗНЫМ уровням шва — потому и предлагаются на выбор', () => {
    const a = new GTrackModel(seamDump(0.72, 0.85))
    const b = new GTrackModel(seamDump(0.72, 0.85))
    applyLoopClickFix(a, 7)
    applyLoopClickFixReverse(b, 7)
    expect(a.schedule.voices[0]!.points[0]!.volL).toBe(0.72)
    expect(b.schedule.voices[0]!.points[0]!.volL).toBe(0.85)
  })
})

describe('filterIgnored (LP3.1, LP-D11) — скрытия вычитаются, линт о них не знает', () => {
  const base = sched([voice(1, [pt(0, 0.5, 0.5), pt(10, 0.9, 0.9)]), voice(2, [pt(0, 0.5, 0.5), pt(10, 0.9, 0.9)])], 4)

  test('скрытие адресует ГОЛОС и ПРАВИЛО: соседний голос с тем же правилом остаётся', () => {
    const all = lintSchedule(base)
    expect(all.filter((d) => d.rule === 'loop-click').length).toBe(2)
    const left = filterIgnored(all, [{ voiceId: 1, rule: 'loop-click' }])
    expect(left.some((d) => d.voiceId === 1 && d.rule === 'loop-click')).toBe(false)
    expect(left.some((d) => d.voiceId === 2 && d.rule === 'loop-click')).toBe(true)
  })

  test('пустой список скрытий — тождество; сам lintSchedule о скрытиях не знает', () => {
    const all = lintSchedule(base)
    expect(filterIgnored(all, [])).toEqual(all)
    // Правило по-прежнему возвращает ВСЁ: скрытия живут снаружи, поэтому «вернуть» ничего не пересчитывает.
    expect(lintSchedule(base).length).toBe(all.length)
  })
})
