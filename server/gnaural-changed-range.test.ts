// incremental-resynth IR3.1: which stretch of the timeline an edit can have changed.
//
// Two properties matter, and they are not symmetric. Reporting a range that is too WIDE only costs
// some wasted synthesis; reporting one that is too NARROW leaves stale audio in the cached WAV that
// the player and the exporter then hand out. So every test that pins a boundary also states why the
// boundary sits where it does, and the ambiguous cases are expected to answer 'full'.

import { describe, expect, test } from "bun:test"

import { computeChangedRange } from "./gnaural-changed-range"

interface Point {
  readonly timeSec: number
  readonly base: number
  readonly beat: number
  readonly vol: number
}

// Intervals come back in FRAMES snapped outward to Gnaural's 16-frame control tick — an entry
// boundary that falls mid-tick keeps sounding with the previous entry's values until the tick ends.
// These helpers let the tests keep talking in seconds.
const SAMPLE_RATE = 44100
const UPDATE_TICK = 16
const atSec = (aSec: number): number => Math.round(aSec * SAMPLE_RATE)
const frames = (aStartSec: number, aEndSec: number): { startFrame: number; endFrame: number } => ({
  startFrame: Math.floor(atSec(aStartSec) / UPDATE_TICK) * UPDATE_TICK,
  endFrame: Math.ceil(atSec(aEndSec) / UPDATE_TICK) * UPDATE_TICK,
})

const point = (aTimeSec: number, aBase = 200, aBeat = 10, aVol = 0.5): Point => ({
  timeSec: aTimeSec,
  base: aBase,
  beat: aBeat,
  vol: aVol,
})

/** M+1 points -> M entries, exactly like the editor's serializeVoiceEntries. */
function voice(aId: number, aPoints: readonly Point[], aType = 0, aMute = "0"): string {
  const entries = aPoints.slice(0, -1).map((p, k) => {
    const duration = aPoints[k + 1]!.timeSec - p.timeSec
    return (
      `<entry duration="${duration}" basefreq="${p.base}" beatfreq="${p.beat}"` +
      ` volume_left="${p.vol}" volume_right="${p.vol}"/>`
    )
  })
  // JF8.1: <entrycount> is part of the real format (it is in every .gnaural Gnaural itself writes,
  // and the editor keeps it current — TE5.5). This fixture used to omit it, so the insert/delete
  // tests below ran against a shape that does not exist on disk and passed while the real thing
  // fell back to a full render on every inserted point.
  return (
    `<voice><id>${aId}</id><type>${aType}</type><description>v${aId}</description>` +
    `<voice_mute>${aMute}</voice_mute><voice_mono>0</voice_mono>` +
    `<entrycount>${entries.length}</entrycount>` +
    `<entries>${entries.join("")}</entries></voice>`
  )
}

const schedule = (aVoices: readonly string[], aLoops = 1): string =>
  `<gnaural><title>T</title><loops>${aLoops}</loops>` +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
  `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>`

// A 5-point voice: points at 0/10/20/30/40 s -> four 10 s entries.
const BASE_POINTS = [point(0), point(10), point(20), point(30), point(40)]
const withPointAt = (aIndex: number, aPatch: Partial<Point>): Point[] =>
  BASE_POINTS.map((p, i) => (i === aIndex ? { ...p, ...aPatch } : p))

describe("computeChangedRange (incremental-resynth IR3.1)", () => {
  test("identical schedules change nothing", () => {
    const xml = schedule([voice(0, BASE_POINTS)])
    expect(computeChangedRange(xml, xml)).toEqual({ kind: "none" })
  })

  test("editing a middle point's frequency covers the point, both neighbours and everything after", () => {
    // Point 2 sits at 20 s. Entry 2 ([20,30)) starts from it, and entry 1 ([10,20)) interpolates
    // TOWARD it — so [10, 30) is what the edit touched. But this is a frequency edit on a binaural
    // voice: the phase accumulator comes out of [10,30) offset and stays offset, so the audio — and
    // with it the graph (SST-D11) — differs to the end (IR-D14).
    const before = schedule([voice(0, BASE_POINTS)])
    const after = schedule([voice(0, withPointAt(2, { base: 333 }))])
    expect(computeChangedRange(before, after)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(10, 40)],
    })
  })

  test("dragging a point in TIME is a range, not a full render (the neighbouring durations trade)", () => {
    // 0/10/20/30/40 -> 0/10/24/30/40: entries 1 and 2 change duration, their sum does not, so every
    // entry after them keeps its absolute position. Re-timing WHEN a frequency applies moves the
    // phase just as changing the frequency does, so the audio again runs to the end.
    const moved = BASE_POINTS.map((p, i) => (i === 2 ? { ...p, timeSec: 24 } : p))
    const result = computeChangedRange(schedule([voice(0, BASE_POINTS)]), schedule([voice(0, moved)]))
    expect(result).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(10, 40)],
    })
  })

  test("a VOLUME-only edit is local in the samples too — volume is not accumulated", () => {
    const after = schedule([voice(0, withPointAt(2, { vol: 0.9 }))])
    expect(computeChangedRange(schedule([voice(0, BASE_POINTS)]), after)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(10, 30)],
    })
  })

  test("a PCM voice carries no phase, so even a frequency edit stays local in the samples", () => {
    // Type 2 reads its samples from a file at a position derived from the absolute frame index.
    const before = schedule([voice(0, BASE_POINTS, 2)])
    const after = schedule([voice(0, withPointAt(2, { base: 333 }), 2)])
    expect(computeChangedRange(before, after)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(10, 30)],
    })
  })

  test("editing the FIRST point also reports the tail — the interpolation is cyclic", () => {
    // calibrateVoice wraps the last entry back to the first (`if j + 1 >= n then e := 0`), so the
    // last entry aims at point 0. Missing this would leave a stale patch at the end of the file.
    const after = schedule([voice(0, withPointAt(0, { base: 111 }))])
    expect(computeChangedRange(schedule([voice(0, BASE_POINTS)]), after)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(0, 40)],
    })
    // The same wrap without the phase carry: a volume edit is the head and the tail, two intervals.
    const louder = schedule([voice(0, withPointAt(0, { vol: 0.9 }))])
    expect(computeChangedRange(schedule([voice(0, BASE_POINTS)]), louder)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(0, 10), frames(30, 40)],
    })
  })

  test("editing the last VALUE-carrying point does not wrap forward", () => {
    // The wrap runs last -> first, not the other way, so nothing at the start is affected.
    // Point 3 is the last one whose values reach the file (see the test below).
    const after = schedule([voice(0, withPointAt(3, { base: 111 }))])
    expect(computeChangedRange(schedule([voice(0, BASE_POINTS)]), after)).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(20, 40)],
    })
  })

  test("the trailing point's values never reach the file, so editing them changes nothing", () => {
    // M+1 points serialize to M entries: the last point supplies only the previous entry's
    // duration, never any values (serializeVoiceEntries). Worth pinning — a range computed from a
    // point index would otherwise look one segment too wide here.
    const after = schedule([voice(0, withPointAt(4, { base: 111, vol: 0.9 }))])
    expect(computeChangedRange(schedule([voice(0, BASE_POINTS)]), after)).toEqual({ kind: "none" })
  })

  test("inserting a point reports a range that CONTAINS the split segment", () => {
    const inserted = [...BASE_POINTS.slice(0, 3), point(25, 210), ...BASE_POINTS.slice(3)]
    const result = computeChangedRange(
      schedule([voice(0, BASE_POINTS)]),
      schedule([voice(0, inserted)]),
    )
    expect(result.kind).toBe("range")
    if (result.kind !== "range") return
    // The split segment is [20,30); a wider answer is safe, a narrower one is not.
    expect(result.audioIntervals).toHaveLength(1)
    expect(result.audioIntervals[0]!.startFrame).toBeLessThanOrEqual(atSec(20))
    expect(result.audioIntervals[0]!.endFrame).toBeGreaterThanOrEqual(atSec(30))
  })

  test("JF8.1: a bumped <entrycount> is bookkeeping, not a settings change", () => {
    // MEASURED on the owner's wakeup.gnaural (2026-08-04): every inserted point came back as
    // «voice 0: settings outside the entries changed» — a full re-render with the tile caches
    // dropped, i.e. the hourglass and the whole-graph redraw — because <entrycount> lives OUTSIDE
    // <entries> and moved 48 -> 49. Moving a point left it alone and patched in place, which is
    // exactly the asymmetry the owner described. Stated as its own test so the reason cannot be
    // lost in the insert test above: the count MUST NOT decide the answer.
    const inserted = [...BASE_POINTS.slice(0, 3), point(25, 210), ...BASE_POINTS.slice(3)]
    const before = schedule([voice(0, BASE_POINTS)])
    const after = schedule([voice(0, inserted)])
    expect(before).toContain("<entrycount>4</entrycount>")
    expect(after).toContain("<entrycount>5</entrycount>")
    expect(computeChangedRange(before, after).kind).toBe("range")
    // And the count on its own — with identical entries — is not a change at all.
    expect(computeChangedRange(before, before.replace("<entrycount>4<", "<entrycount>9<")))
      .toEqual({ kind: "none" })
  })

  test("deleting a point reports a range that CONTAINS the merged segment", () => {
    const deleted = BASE_POINTS.filter((_p, i) => i !== 2)
    const result = computeChangedRange(
      schedule([voice(0, BASE_POINTS)]),
      schedule([voice(0, deleted)]),
    )
    expect(result.kind).toBe("range")
    if (result.kind !== "range") return
    expect(result.audioIntervals[0]!.startFrame).toBeLessThanOrEqual(atSec(10))
    expect(result.audioIntervals[0]!.endFrame).toBeGreaterThanOrEqual(atSec(30))
  })

  test("edits in two voices are reported as the union, with both voice ids", () => {
    // Points every 10 s out to 60 s, so the two edits land far enough apart to stay separate.
    const long = [0, 10, 20, 30, 40, 50, 60].map((t) => point(t))
    const editedAt = (aIndex: number, aBase: number): Point[] =>
      long.map((p, i) => (i === aIndex ? { ...p, base: aBase } : p))
    const before = schedule([voice(0, long), voice(1, long)])
    const after = schedule([voice(0, editedAt(1, 150)), voice(1, editedAt(5, 150))])
    expect(computeChangedRange(before, after)).toEqual({
      kind: "range",
      voiceIds: [0, 1],
      // Both are frequency edits on binaural voices, so each carries to the end and they merge.
      audioIntervals: [frames(0, 60)],
    })
    // Volume edits carry nothing: the union keeps the gap between them.
    const louderAt = (aIndex: number): Point[] => long.map((p, i) => (i === aIndex ? { ...p, vol: 0.9 } : p))
    expect(computeChangedRange(before, schedule([voice(0, louderAt(1)), voice(1, louderAt(5))]))).toEqual({
      kind: "range",
      voiceIds: [0, 1],
      audioIntervals: [frames(0, 20), frames(40, 60)],
    })
  })

  test("adjacent intervals from different voices are merged", () => {
    const before = schedule([voice(0, BASE_POINTS), voice(1, BASE_POINTS)])
    const after = schedule([
      voice(0, withPointAt(2, { base: 150 })), // [10,30)
      voice(1, withPointAt(3, { base: 150 })), // [20,40)
    ])
    expect(computeChangedRange(before, after)).toEqual({
      kind: "range",
      voiceIds: [0, 1],
      audioIntervals: [frames(10, 40)],
    })
  })

  test("an untouched voice contributes nothing", () => {
    const before = schedule([voice(0, BASE_POINTS), voice(1, BASE_POINTS)])
    const after = schedule([voice(0, withPointAt(2, { base: 150 })), voice(1, BASE_POINTS)])
    const result = computeChangedRange(before, after)
    expect(result.kind === "range" && result.voiceIds).toEqual([0])
  })

  describe("cases that must fall back to a full render (IR-D11)", () => {
    test("a voice's total duration changed", () => {
      // The schedule's total time is the max over voices, so the render can change length.
      const longer = [...BASE_POINTS.slice(0, 4), point(55)]
      const result = computeChangedRange(
        schedule([voice(0, BASE_POINTS)]),
        schedule([voice(0, longer)]),
      )
      expect(result.kind).toBe("full")
    })

    test("a voice was added or removed", () => {
      const result = computeChangedRange(
        schedule([voice(0, BASE_POINTS)]),
        schedule([voice(0, BASE_POINTS), voice(1, BASE_POINTS)]),
      )
      expect(result.kind).toBe("full")
    })

    test("an AUDIBLE schedule-level tag changed", () => {
      // F-0009: this used to change <loops> 1 -> 3. Every render behind this planner is single-loop,
      // so that edit is now 'none' (see the неслышимые теги suite); the overall volume is the honest
      // example of a schedule-level tag the synth really reads.
      const before = schedule([voice(0, BASE_POINTS)])
      const result = computeChangedRange(before, before.replace("<overallvolume_left>1.0", "<overallvolume_left>0.5"))
      expect(result.kind).toBe("full")
    })

    test("a voice setting outside the entries changed (mute)", () => {
      const result = computeChangedRange(
        schedule([voice(0, BASE_POINTS, 0, "0")]),
        schedule([voice(0, BASE_POINTS, 0, "1")]),
      )
      expect(result.kind).toBe("full")
    })

    test("a preparse voice's generator arguments changed", () => {
      // Its real entries only exist once the generator has run, so their times are unknowable here.
      const gen = (aSteps: number): string =>
        `<voice><id>0</id><type>0</type><description>v0</description><voice_mute>0</voice_mute>` +
        `<voice_mono>0</voice_mono><entries>` +
        `<entry type="preparse" generator="circle.exe" steps="${aSteps}" duration="60"/>` +
        `</entries></voice>`
      const result = computeChangedRange(schedule([gen(60)]), schedule([gen(90)]))
      expect(result.kind).toBe("full")
    })
  })

  test("an untouched preparse voice does not force a full render", () => {
    // Same text -> same generated entries -> nothing to resynthesize for it.
    const gen =
      `<voice><id>1</id><type>0</type><description>v1</description><voice_mute>0</voice_mute>` +
      `<voice_mono>0</voice_mono><entries>` +
      `<entry type="preparse" generator="circle.exe" steps="60" duration="40"/>` +
      `</entries></voice>`
    const result = computeChangedRange(
      schedule([voice(0, BASE_POINTS), gen]),
      schedule([voice(0, withPointAt(2, { base: 150 })), gen]),
    )
    expect(result).toEqual({
      kind: "range",
      voiceIds: [0],
      audioIntervals: [frames(10, 40)],
    })
  })

  test("IR6.2: inserting a point does not read as a length change (float summation noise)", () => {
    // MEASURED on the owner's own save history: a 73-point voice totalling 181.042 s came out as
    // 181.04199999999997 before an insert and 181.04200000000000 after — 2.8e-14 s, i.e. 1.3e-9 of
    // ONE sample, purely because the sum has one more term. A strict !== called that a length change
    // and sent the WHOLE graph through a full rebuild, which is exactly why adding or deleting a
    // point blanked everything while dragging one patched in place. These times reproduce the same
    // rounding (the sum differs by 3.6e-15); the question must be asked in frames.
    const times = [0, 5.627, 13.778, 15.459, 15.837, 18.108]
    const inserted = [...times.slice(0, 5), 16.973, times[5]!]
    const asPoints = (aTimes: readonly number[]): Point[] => aTimes.map((t) => point(t))
    const before = schedule([voice(0, asPoints(times))])
    const after = schedule([voice(0, asPoints(inserted))])
    const result = computeChangedRange(before, after)
    expect(result.kind).toBe("range")
    // The split segment and nothing else: the entries before it keep their absolute positions, and
    // the new point is the last one, so there is no untouched tail after it.
    if (result.kind !== "range") throw new Error("unreachable")
    expect(result.audioIntervals).toEqual([frames(15.837, 18.108)])
  })

  test("a change the synth cannot see (formatting) is not a change", () => {
    const before = schedule([voice(0, BASE_POINTS)])
    const after = before.replace("<entries>", "<entries>\n      ")
    expect(computeChangedRange(before, after)).toEqual({ kind: "none" })
  })
})

// F-0009: планировщик отказывался от локального патча по правке, которой в звуке нет —
// «schedule-level tags changed» на смену описания/названия/повторов. Канонизация общая с
// отпечатком (canonicalizeInaudible), поэтому обе половины отвечают на один вопрос одинаково.
describe("computeChangedRange: неслышимые теги (F-0009)", () => {
  const base = schedule([voice(0, BASE_POINTS)])

  test("правка названия, описания и автора — nothing to do", () => {
    const after = base
      .replace("<title>T</title>", "<title>Другое</title>")
      .replace("<gnaural>", "<gnaural><schedule_description>новое</schedule_description><author>кто-то</author>")
    const before = base.replace("<gnaural>", "<gnaural><schedule_description>старое</schedule_description><author>автор</author>")
    expect(computeChangedRange(before, after)).toEqual({ kind: "none" })
  })

  test("правка <loops> — nothing to do (рендер всегда однолуповый)", () => {
    expect(computeChangedRange(base, schedule([voice(0, BASE_POINTS)], 7))).toEqual({ kind: "none" })
  })

  test("переименование НЕ-PCM голоса — nothing to do", () => {
    const after = base.replace("<description>v0</description>", "<description>Медитативный</description>")
    expect(computeChangedRange(base, after)).toEqual({ kind: "none" })
  })

  test("ЛОВУШКА: переименование PCM-голоса (type=2) — полный пересчёт, это смена файла", () => {
    const pcmBefore = schedule([voice(0, BASE_POINTS, 2)])
    const pcmAfter = pcmBefore.replace("<description>v0</description>", "<description>01Nature.wav</description>")
    expect(computeChangedRange(pcmBefore, pcmAfter)).toEqual({
      kind: "full",
      reason: "voice 0: settings outside the entries changed",
    })
  })

  test("НЕГАТИВНЫЕ: слышимое по-прежнему даёт full", () => {
    expect(computeChangedRange(base, base.replace("<overallvolume_left>1.0", "<overallvolume_left>0.5")).kind).toBe("full")
    expect(computeChangedRange(base, base.replace("<stereoswap>0", "<stereoswap>1")).kind).toBe("full")
    expect(computeChangedRange(base, base.replace("<stereoswap>0</stereoswap>", "<stereoswap>0</stereoswap><mindwave_cyclic>0</mindwave_cyclic>")).kind).toBe("full")
    expect(computeChangedRange(base, base.replace("<voice_mute>0", "<voice_mute>1")).kind).toBe("full")
    expect(computeChangedRange(base, base.replace("<type>0", "<type>2")).kind).toBe("full")
  })
})

// sam-voice SAM2.2 (SAM-D14, SAM-D15): тип 7 несёт фазу (даже две — несущую и качание), а глубина точки —
// такое же «стартовое значение», как громкость: слышна в своих двух отрезках, вперёд не тянется.
describe("computeChangedRange: голос SAM (sam-voice)", () => {
  const SAM = 7
  /** Глубина по точкам; undefined — атрибута нет. */
  const samVoice = (aDepths: readonly (string | undefined)[], aPoints: readonly Point[] = BASE_POINTS): string => {
    let k = -1
    return voice(0, aPoints, SAM).replace(/"\/>/g, () => {
      k += 1
      const depth = aDepths[k]
      return depth === undefined ? '"/>' : `" mindwave_sam_depth="${depth}"/>`
    })
  }
  const base = schedule([samVoice(["90", "90", "90", "90"])])

  test("правка глубины средней точки — свои два отрезка, а не «изменений нет» и не хвост", () => {
    // Точка на 20 с: отрезок [10,20) идёт К ней, отрезок [20,30) начинается с неё.
    expect(computeChangedRange(base, schedule([samVoice(["90", "90", "45", "90"])]))).toEqual({
      kind: "range",
      audioIntervals: [frames(10, 30)],
      voiceIds: [0],
    })
  })

  test("правка глубины ПЕРВОЙ точки затрагивает и хвост цикла", () => {
    expect(computeChangedRange(base, schedule([samVoice(["45", "90", "90", "90"])]))).toEqual({
      kind: "range",
      audioIntervals: [frames(0, 10), frames(30, 40)],
      voiceIds: [0],
    })
  })

  test("появившийся и исчезнувший атрибут — изменение, даже если число равно умолчанию", () => {
    const without = schedule([samVoice(["90", "90", undefined, "90"])])
    const expected = { kind: "range" as const, audioIntervals: [frames(10, 30)], voiceIds: [0] }
    expect(computeChangedRange(base, without)).toEqual(expected)
    expect(computeChangedRange(without, base)).toEqual(expected)
  })

  test("атрибута нет ни там ни там — диапазон тот же, что у прежнего кода", () => {
    const bare = schedule([samVoice([])])
    expect(computeChangedRange(bare, bare)).toEqual({ kind: "none" })
    const quieter = schedule([samVoice([], withPointAt(2, { vol: 0.25 }))])
    expect(computeChangedRange(bare, quieter)).toEqual({ kind: "range", audioIntervals: [frames(10, 30)], voiceIds: [0] })
  })

  test("правка несущей, биения и времени у типа 7 — до конца расписания: фаза накоплена", () => {
    const depths = ["90", "90", "90", "90"]
    for (const patch of [{ base: 210 }, { beat: 4 }, { timeSec: 22 }]) {
      expect(computeChangedRange(base, schedule([samVoice(depths, withPointAt(2, patch))]))).toEqual({
        kind: "range",
        audioIntervals: [frames(10, 40)],
        voiceIds: [0],
      })
    }
  })
})

// noise-voice NV2.3 (NV-D25): громкость, движение и ширина «Шума» действуют только между соседними точками, а скорость
// движения копится: её правка слышна до конца записи. Перенос точки там, где скорость ровная, волну не сдвигает.
describe("computeChangedRange: голос «Шум» (noise-voice)", () => {
  const NOISE = 8
  interface Curves { readonly flow?: string; readonly rate?: string; readonly width?: string }
  const EVEN: Curves = { flow: "50", rate: "7.5", width: "100" }
  /** The attributes of each entry; a field that is absent writes no attribute. */
  const noiseVoice = (aCurves: readonly Curves[], aPoints: readonly Point[] = BASE_POINTS, aTags = ""): string => {
    let k = 0
    return voice(0, aPoints, NOISE).replace(/"\/>/g, () => {
      const c = aCurves[k++] ?? {}
      const one = (aName: string, aValue: string | undefined): string => (aValue === undefined ? "" : ` mindwave_noise_${aName}="${aValue}"`)
      return `"${one("flow", c.flow)}${one("flow_rate", c.rate)}${one("width", c.width)}/>`
    }).replace("<entrycount>", `${aTags}<entrycount>`)
  }
  const all = (aCurves: Curves = EVEN): Curves[] => [aCurves, aCurves, aCurves, aCurves]
  const at = (aIndex: number, aPatch: Curves, aBase: readonly Curves[] = all()): Curves[] => aBase.map((c, i) => (i === aIndex ? { ...c, ...aPatch } : c))
  const between = (aBefore: string, aAfter: string) => computeChangedRange(schedule([aBefore]), schedule([aAfter]))
  const range = (...aIntervals: { startFrame: number; endFrame: number }[]) => ({ kind: "range" as const, voiceIds: [0], audioIntervals: aIntervals })
  const base = noiseVoice(all())
  const SLOPED = [{ ...EVEN, rate: "5" }, { ...EVEN, rate: "10" }, { ...EVEN, rate: "20" }, { ...EVEN, rate: "8" }]

  test.each([["движение", { flow: "80" }], ["ширина", { width: "30" }]] as const)("правка одного поля (%s) — свои отрезки, а не «изменений нет»", (_name, aPatch) => {
    expect(between(base, noiseVoice(at(2, aPatch)))).toEqual(range(frames(10, 30)))
    expect(between(base, noiseVoice(at(0, aPatch)))).toEqual(range(frames(0, 10), frames(30, 40))) // петля целится в первую точку
    // Там, где скорость меняется от точки к точке, — тоже местная: сама кривая скорости стоит на месте.
    expect(between(noiseVoice(SLOPED), noiseVoice(at(2, aPatch, SLOPED)))).toEqual(range(frames(10, 30)))
  })

  test("правка скорости — от точки до конца записи, в том числе за концом голоса", () => {
    expect(between(base, noiseVoice(at(1, { rate: "15" })))).toEqual(range(frames(0, 40)))
    expect(between(base, noiseVoice(at(2, { rate: "15" })))).toEqual(range(frames(10, 40)))
    const longer = voice(1, [point(0), point(60)])
    expect(computeChangedRange(schedule([base, longer]), schedule([noiseVoice(at(2, { rate: "15" })), longer]))).toEqual(range(frames(10, 60)))
  })

  test("перенос, вставка и удаление точки при ровной скорости — местная правка", () => {
    const moved = withPointAt(2, { timeSec: 24 })
    expect(between(base, noiseVoice(all(), moved))).toEqual(range(frames(10, 30)))
    const inserted = [...BASE_POINTS.slice(0, 2), point(15), ...BASE_POINTS.slice(2)]
    const five = noiseVoice([...all(), EVEN], inserted)
    expect(between(base, five)).toEqual(range(frames(10, 20)))
    expect(between(five, base)).toEqual(range(frames(10, 20)))
    // Ровная только вокруг правки — этого достаточно.
    const levelHere = [{ ...EVEN, rate: "3" }, EVEN, EVEN, EVEN]
    expect(between(noiseVoice(levelHere), noiseVoice(levelHere, moved))).toEqual(range(frames(10, 30)))
  })

  test("перенос, вставка и удаление там, где скорость меняется, — до конца записи", () => {
    const moved = withPointAt(2, { timeSec: 24 })
    expect(between(noiseVoice(SLOPED), noiseVoice(SLOPED, moved))).toEqual(range(frames(10, 40)))
    const inserted = [...BASE_POINTS.slice(0, 2), point(15), ...BASE_POINTS.slice(2)]
    const five = noiseVoice([...SLOPED.slice(0, 2), { ...EVEN, rate: "15" }, ...SLOPED.slice(2)], inserted)
    expect(between(noiseVoice(SLOPED), five)).toEqual(range(frames(10, 40)))
    expect(between(five, noiseVoice(SLOPED))).toEqual(range(frames(10, 40)))
  })

  test("появившийся и исчезнувший атрибут — изменение; скорость сравнивается числом движка", () => {
    const without = noiseVoice(at(2, { flow: undefined }))
    expect(between(base, without)).toEqual(range(frames(10, 30)))
    expect(between(without, base)).toEqual(range(frames(10, 30)))
    // 7,5 — умолчание: тег исчез, а волна стоит где стояла. 99 движок прижмёт к 30.
    expect(between(base, noiseVoice(at(2, { rate: undefined })))).toEqual(range(frames(10, 30)))
    expect(between(noiseVoice(all({ ...EVEN, rate: "30" })), noiseVoice(at(2, { rate: "99" }, all({ ...EVEN, rate: "30" }))))).toEqual(range(frames(10, 30)))
  })

  test("смена цвета, вида движения или ушей — полный пересчёт", () => {
    for (const [tag, from, to] of [["color", "pink", "brown"], ["flow_kind", "both", "loudness"], ["flow_ears", "common", "separate"]]) {
      const with_ = (aValue: string): string => noiseVoice(all(), BASE_POINTS, `<mindwave_noise_${tag}>${aValue}</mindwave_noise_${tag}>`)
      expect(between(with_(from!), with_(to!))).toEqual({ kind: "full", reason: "voice 0: settings outside the entries changed" })
    }
  })
})
