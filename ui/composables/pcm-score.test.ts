// ЗАМОК pcm-viz PCV3.2 (PCV-D10) — чистая часть «Партитуры»: строки, яркость, кривая «сколько клипов звучит»,
// раскладка по вертикали, пиксели → время перетаскивания и жест (клик / тяга / отмена) поверх двух операций слоя
// дорожек. Сами операции на настоящем слое дорожек — pcm-score-drag.test.ts.
import { describe, expect, test } from 'bun:test'

import {
  createScoreDrag,
  scoreAlpha,
  scoreConcurrency,
  scoreDragTime,
  scoreLaunchVolume,
  scoreLayout,
  scoreMaxLaunchVolume,
  scoreSoundingIntervals,
  scoreVoices,
  type ScoreDragApi,
  SCORE_DB_QUANTUM,
  scoreLayerSets,
  scoreLevelColumns,
  scoreLevelRows,
  scoreLevelsFloorDb,
} from './pcm-score'
import { GTRACK_DRAG_THRESHOLD_PX } from './gtrack-plot-margins'
import { PCM_TYPE_INDEX, voiceTypeIndexByName } from './voice-types'

const pt = (timeSec: number, vol = 1) => ({ timeSec, volL: vol, volR: vol })
const tonal = { id: 0, typeIndex: voiceTypeIndexByName('binaural') }
const pcmA = { id: 1, typeIndex: PCM_TYPE_INDEX }
const pcmB = { id: 2, typeIndex: PCM_TYPE_INDEX }

describe('scoreVoices — a row per PCM voice, in schedule order, and only they', () => {
  test('tonal voices get no row; the colour index is the place in the full schedule list', () => {
    const rows = scoreVoices([pcmB, tonal, pcmA])
    expect(rows.map((r) => r.voice.id)).toEqual([2, 1]) // the schedule's order, not sorted by id
    expect(rows.map((r) => r.colorIndex)).toEqual([0, 2])
  })
  test('no PCM voice — no rows', () => {
    expect(scoreVoices([tonal])).toEqual([])
    expect(scoreVoices([])).toEqual([])
  })
})

describe('brightness = the launch volume over the loudest launch of the project', () => {
  test('a launch volume is the mean of L and R of its point', () => {
    const [launch] = [{ volLStart: 0.2, volRStart: 0.6 }]
    expect(scoreLaunchVolume(launch!)).toBeCloseTo(0.4, 12)
  })

  test('the maximum is over every launch of every PCM voice; the closing point launches nothing', () => {
    const quiet = { points: [{ timeSec: 0, volL: 0.2, volR: 0.4 }, pt(10, 0.2)] }
    // The last point (volume 1) has no segment after it — it is a target of the previous segment, not a launch.
    const loud = { points: [{ timeSec: 0, volL: 0.8, volR: 1 }, pt(10, 0.1), pt(20, 1)] }
    expect(scoreMaxLaunchVolume([quiet, loud])).toBeCloseTo(0.9, 12)
    expect(scoreMaxLaunchVolume([])).toBe(0)
  })

  test('the loudest launch is 1, the others are proportional, a silent project is 0', () => {
    expect(scoreAlpha(0.9, 0.9)).toBe(1)
    expect(scoreAlpha(0.45, 0.9)).toBeCloseTo(0.5, 12)
    expect(scoreAlpha(0, 0.9)).toBe(0)
    expect(scoreAlpha(0.3, 0)).toBe(0) // nothing sounds anywhere: no division by zero
    expect(scoreAlpha(1.2, 0.9)).toBe(1) // never brighter than the loudest
    expect(scoreAlpha(-0.1, 0.9)).toBe(0)
  })

  test('clip length does not move the scale (summaries arrive one by one)', () => {
    // A static voice (one point) launches once whatever the clip length is.
    expect(scoreMaxLaunchVolume([{ points: [pt(0, 0.7)] }])).toBeCloseTo(0.7, 12)
  })
})

describe('concurrency — how many clips sound at once', () => {
  const clip = (points: ReturnType<typeof pt>[], clipSec: number | null) => ({ points, clipSec })

  test('one clip shorter than its segment: it sounds for its length, then silence', () => {
    // 0..10 segment, a 4 s clip: sounds [0,4)
    const { steps, maxCount } = scoreConcurrency([clip([pt(0), pt(10)], 4)])
    expect(steps).toEqual([{ startSec: 0, endSec: 4, count: 1 }])
    expect(maxCount).toBe(1)
  })

  test('overlaps add up; the count steps where a clip starts and ends', () => {
    const a = clip([pt(0), pt(10)], 6) // [0,6)
    const b = clip([pt(2), pt(12)], 6) // [2,8)
    const { steps, maxCount } = scoreConcurrency([a, b])
    expect(steps).toEqual([
      { startSec: 0, endSec: 2, count: 1 },
      { startSec: 2, endSec: 6, count: 2 },
      { startSec: 6, endSec: 8, count: 1 },
    ])
    expect(maxCount).toBe(2)
  })

  test('a clip longer than its segment is cut by the NEXT point and the next launch starts at that point', () => {
    // points 0, 5, 12; clip 8: the first launch sounds [0,5) (cut), the second min(8,7)=7 -> [5,12)
    const { steps } = scoreConcurrency([clip([pt(0), pt(5), pt(12)], 8)])
    expect(steps).toEqual([{ startSec: 0, endSec: 12, count: 1 }]) // contiguous equal counts are one step
  })

  test('a point with a zero segment launches nothing', () => {
    // points 0, 0, 10: the first has a zero segment; the second launches [0,3) for a 3 s clip
    const { steps } = scoreConcurrency([clip([pt(0), pt(0), pt(10)], 3)])
    expect(steps).toEqual([{ startSec: 0, endSec: 3, count: 1 }])
  })

  test('a zero-length clip sounds never', () => {
    const { steps, maxCount } = scoreConcurrency([clip([pt(0), pt(10)], 0)])
    expect(steps).toEqual([])
    expect(maxCount).toBe(0)
  })

  test('a voice without a summary (clip length unknown) is left out', () => {
    const known = clip([pt(0), pt(10)], 4)
    const unknown = clip([pt(0), pt(10)], null)
    expect(scoreConcurrency([known, unknown]).steps).toEqual([{ startSec: 0, endSec: 4, count: 1 }])
    expect(scoreSoundingIntervals([unknown])).toEqual([])
    expect(scoreConcurrency([unknown]).maxCount).toBe(0)
  })

  test('the end of one launch at the start of the next is no dip and no double count', () => {
    const { steps, maxCount } = scoreConcurrency([clip([pt(0), pt(4), pt(8)], 10)]) // [0,4) then [4,8)
    expect(steps).toEqual([{ startSec: 0, endSec: 8, count: 1 }])
    expect(maxCount).toBe(1)
  })

  test('a gap between clips is not a step', () => {
    const { steps } = scoreConcurrency([clip([pt(0), pt(2), pt(20), pt(30)], 1)]) // [0,1) and [2,3) and [20,21)
    expect(steps.map((s) => [s.startSec, s.endSec, s.count])).toEqual([[0, 1, 1], [2, 3, 1], [20, 21, 1]])
  })

  test('a static voice (every point at one time) sounds its clip once from 0', () => {
    expect(scoreConcurrency([clip([pt(5)], 3)]).steps).toEqual([{ startSec: 0, endSec: 3, count: 1 }])
  })

  test('no clips at all — no steps', () => {
    expect(scoreConcurrency([])).toEqual({ steps: [], maxCount: 0 })
  })
})

describe('layout — one clip is one row high', () => {
  test('the curve band is (largest number of clips) x (row height), under the rows', () => {
    expect(scoreLayout(30, 6, 20)).toEqual({ rowsHeight: 600, curveTop: 600, curveHeight: 120, levelsTop: 720, levelsHeight: 0, totalHeight: 720 })
  })
  test('no curve, no rows', () => {
    expect(scoreLayout(3, 0, 20)).toEqual({ rowsHeight: 60, curveTop: 60, curveHeight: 0, levelsTop: 60, levelsHeight: 0, totalHeight: 60 })
    expect(scoreLayout(0, 0, 20).totalHeight).toBe(0)
  })
})

describe('drag — pixels to time', () => {
  const win = { startSec: 100, endSec: 200 }
  test('the plot width is the window span: a quarter of the plot is a quarter of the window', () => {
    expect(scoreDragTime(150, 100, 400, win)).toBeCloseTo(175, 12)
    expect(scoreDragTime(150, -200, 400, win)).toBeCloseTo(100, 12)
    expect(scoreDragTime(150, 0, 400, win)).toBe(150)
  })
  test('never below zero; a degenerate plot width does not divide by zero', () => {
    expect(scoreDragTime(5, -1000, 400, win)).toBe(0)
    expect(Number.isFinite(scoreDragTime(5, 10, 0, win))).toBe(true)
  })
})

describe('the gesture — click, drag, cancel', () => {
  const win = { startSec: 0, endSec: 100 }
  const ref = { voiceId: 3, pointIndex: 2 }
  const recorder = () => {
    const calls: string[] = []
    const api: ScoreDragApi = {
      setPointTime: (r, sec, live) => { calls.push(`time ${r.voiceId}:${r.pointIndex} ${sec} ${live === true ? 'live' : 'commit'}`); return true },
      settleLiveEdit: () => { calls.push('settle'); return true },
    }
    return { api, calls }
  }
  const T = GTRACK_DRAG_THRESHOLD_PX

  test('a press that does not pass the threshold is a click: the model is not touched', () => {
    const { api, calls } = recorder()
    const drag = createScoreDrag(api, ref, 40, 100, win)
    expect(drag.move(T - 1, 0)).toBe(false)
    expect(drag.dragging).toBe(false)
    expect(drag.end(T - 1)).toBe('click')
    expect(calls).toEqual([])
  })

  test('past the threshold every move is a LIVE setPointTime from the ORIGINAL time; the release commits', () => {
    const { api, calls } = recorder()
    const drag = createScoreDrag(api, ref, 40, 100, win)
    expect(drag.move(T, 0)).toBe(true)
    expect(drag.move(10, 0)).toBe(true)
    expect(drag.move(20, 5)).toBe(true)
    expect(drag.end(20)).toBe('drag')
    expect(calls).toEqual([
      `time 3:2 ${40 + T} live`,
      'time 3:2 50 live',
      'time 3:2 60 live',
      'time 3:2 60 commit',
    ])
    expect(drag.dragging).toBe(false)
  })

  test('once dragging, moving back inside the threshold keeps dragging (no flip back to a click)', () => {
    const { api } = recorder()
    const drag = createScoreDrag(api, ref, 40, 100, win)
    drag.move(30, 0)
    expect(drag.move(1, 0)).toBe(true)
    expect(drag.end(1)).toBe('drag')
  })

  test('cancel after a drag sends the original time live, then settles; cancel before a drag does nothing', () => {
    const { api, calls } = recorder()
    const drag = createScoreDrag(api, ref, 40, 100, win)
    drag.move(30, 0)
    drag.cancel()
    expect(calls.slice(-2)).toEqual(['time 3:2 40 live', 'settle'])
    const idle = recorder()
    createScoreDrag(idle.api, ref, 40, 100, win).cancel()
    expect(idle.calls).toEqual([])
  })
})

// --- PCV3.3 (PCV-D10, PCV-D21): слои -------------------------------------------------------------------------------
describe('PCV3.3: слои партитуры', () => {
  test('наборы слоёв: PCM микса и прочие микса в порядке расписания; исключённые и приглушённые не входят', () => {
    const tone = voiceTypeIndexByName('binaural')
    const voices = [
      { id: 0, typeIndex: tone }, { id: 1, typeIndex: PCM_TYPE_INDEX }, { id: 2, typeIndex: PCM_TYPE_INDEX },
      { id: 3, typeIndex: tone }, { id: 4, typeIndex: PCM_TYPE_INDEX },
    ]
    const sets = scoreLayerSets(voices, (id) => id !== 2, (id) => id === 3)
    expect(sets).toEqual({ pcm: [1, 4], others: [0] })
    // Все клипы исключены — у слоя клипов набора нет (кривой не будет).
    expect(scoreLayerSets(voices, (id) => ![1, 2, 4].includes(id), () => false).pcm).toEqual([])
  })

  test('нижняя граница оси — из данных: самый тихий звучащий ведро, вниз до 10 дБ; не ниже шага квантования; нет звука — null', () => {
    const db = (aDb: number): number => 10 ** (aDb / 20)
    expect(scoreLevelsFloorDb([new Float32Array([db(-3), db(-27.5), 0]), null])).toBe(-30)
    expect(scoreLevelsFloorDb([new Float32Array([db(-3)]), new Float32Array([db(-41)])])).toBe(-50)
    expect(scoreLevelsFloorDb([new Float32Array([db(-1)])])).toBe(-10) // хотя бы одна строка
    expect(scoreLevelsFloorDb([new Float32Array([1e-9])])).toBe(Math.floor(SCORE_DB_QUANTUM / 10) * 10) // −100: шаг 16 бит
    expect(scoreLevelsFloorDb([new Float32Array([0, 0]), null])).toBeNull()
    expect(scoreLevelRows(-30)).toBe(3)
    expect(scoreLevelRows(null)).toBe(0)
  })

  test('раскладка: полоса уровней под кривой одновременности, строка на 10 дБ', () => {
    expect(scoreLayout(30, 6, 20, 3)).toEqual({ rowsHeight: 600, curveTop: 600, curveHeight: 120, levelsTop: 720, levelsHeight: 60, totalHeight: 780 })
  })

  test('кривая в пикселях: по столбцу — громчайшее ведро; 0 дБ — верх, граница и тишина — низ', () => {
    const rms = new Float32Array([1, 0.1, 0.01, 0]) // 0, −20, −40 дБ, тишина
    const win = { startSec: 0, endSec: 4 }
    const cols = scoreLevelColumns(rms, 1, win, 10, 4, -40)
    expect(cols.map((c) => c.x)).toEqual([10.5, 11.5, 12.5, 13.5])
    expect(cols.map((c) => Math.round(c.unit * 100) / 100)).toEqual([1, 0.5, 0, 0])
    // Сжатие: два ведра на столбец — берётся громкое (пик огибающей не теряется).
    const squeezed = scoreLevelColumns(rms, 1, win, 0, 2, -40)
    expect(squeezed.map((c) => Math.round(c.unit * 100) / 100)).toEqual([1, 0])
    // Окно позже конца данных — столбцов нет.
    expect(scoreLevelColumns(rms, 1, { startSec: 10, endSec: 12 }, 0, 2, -40)).toEqual([])
  })
})
