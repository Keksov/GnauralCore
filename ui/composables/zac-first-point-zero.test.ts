// ЗАМОК zero-anchor-chunks ZAC1.1 (F-0132; ZAC-D1–D4): первая точка голоса стоит на 0 с — всегда, когда у
// голоса есть точки.
//
// Формат .gnaural хранит у голоса ДЛИТЕЛЬНОСТИ записей, время первой точки не пишется никуда: модель с первой
// точкой на t > 0 молча записывалась голосом, сдвинутым на −t (файл ≠ редактор), повторное открытие давало шаг
// «запись мимо журнала». Что запирается:
//   * movePoint / movePointCrossing / setPointField(s) первой точки время не меняют — значения правятся (ZAC-D1);
//   * другая точка, уведённая к 0 с или левее, встаёт на 0 с ПОСЛЕ первой (ZAC-D3);
//   * removePoint(0) при оставшихся точках — следующая переезжает на 0 с со своими значениями и своей
//     идентичностью, остальные на месте, один шаг журнала; множественное удаление с первой — то же (ZAC-D2);
//   * групповая правка времени (блок выделения) первую точку по времени не двигает (ZAC-D3);
//   * целые наборы точек (replaceVoicePoints) и новые голоса (addVoice) с первой точкой не на 0 — отказ;
//   * последний рубеж: запись голоса с первой точкой не на 0 — GTrackXmlError (ZAC-D4);
//   * после каждой операции запись = чтение того же файла (кругом через segmentsToPoints).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { GTrackModel, clampPointTime, createGTrackHistory, segmentsToPoints, type GTrackVoice } from './gtrack-model'
import { GTrackXmlError, serializeVoiceEntries } from './gtrack-xml'
import { deletePoints } from './point-table-ops'
import { applyVoiceCreateAction, createVoiceCreateState } from './voice-create-model'
import { useGtrackLanes } from './use-gtrack-lanes'

const V = 7

const entry = (startSec: number, endSec: number, base: number): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: base, baseFreqEnd: base,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
})

/** Один голос без замыкания (каждая точка хранит свои значения): точки 0/100/300/500, база 100/200/300/400. */
const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 100, 100), entry(100, 300, 200), entry(300, 500, 300), { ...entry(500, 500, 400), durationSec: 0 }]
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 500, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1, cyclic: false,
    voices: [{
      id: V, type: 'binaural', typeIndex: 0, description: 'voice',
      hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
      totalDurationSec: 500, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData
}

const model = (): GTrackModel => new GTrackModel(schedule(), [], createGTrackHistory())
const voiceOf = (m: GTrackModel): GTrackVoice => m.schedule.voices.find((v) => v.id === V)!
const times = (m: GTrackModel): number[] => voiceOf(m).points.map((p) => p.timeSec)
const bases = (m: GTrackModel): number[] => voiceOf(m).points.map((p) => p.baseFreq)

/**
 * Запись = чтение: строки <entry> голоса (настоящая запись, voiceEntryLines) разбираются обратно в записи
 * расписания так, как их читает движок (начало каждой — сумма длительностей до неё, первая — с 0), и через
 * segmentsToPoints превращаются в точки. Совпадение времён и значений с моделью — «файл выражает то, что видно».
 */
function fileRoundTrip(m: GTrackModel): Array<[number, number]> {
  const voice = voiceOf(m)
  const xml = serializeVoiceEntries(voice, '', m.schedule.cyclic)
  const rows = [...xml.matchAll(/duration="([^"]+)" basefreq="([^"]+)" beatfreq="([^"]+)" volume_left="([^"]+)" volume_right="([^"]+)"/g)]
    .map((r) => ({ d: Number(r[1]), base: Number(r[2]), beatHalf: Number(r[3]) / 2, l: Number(r[4]), r: Number(r[5]) }))
  let t = 0
  const entries: GnauralScheduleEntry[] = rows.map((row, i) => {
    const next = rows[i + 1] ?? row
    const e: GnauralScheduleEntry = {
      startSec: t, endSec: t + row.d, durationSec: row.d,
      baseFreqStart: row.base, baseFreqEnd: next.base,
      beatFreqHalfStart: row.beatHalf, beatFreqHalfEnd: next.beatHalf,
      volLStart: row.l, volLEnd: next.l, volRStart: row.r, volREnd: next.r,
    }
    t += row.d
    return e
  })
  return segmentsToPoints(entries, m.schedule.cyclic).map((p) => [p.timeSec, p.baseFreq])
}
const expectFileEqualsEditor = (m: GTrackModel): void => {
  expect(fileRoundTrip(m)).toEqual(voiceOf(m).points.map((p) => [p.timeSec, p.baseFreq]))
}

describe('ZAC-D1/D3: первая точка на 0 — модель', () => {
  test('исходный файл: запись = чтение (контроль самой проверки)', () => {
    const m = model()
    expect(times(m)).toEqual([0, 100, 300, 500])
    expectFileEqualsEditor(m)
  })

  test('clampPointTime: у первой точки время приколото к 0', () => {
    const pts = voiceOf(model()).points
    expect(clampPointTime(pts, 0, 50)).toBe(0)
    expect(clampPointTime(pts, 0, -5)).toBe(0)
    expect(clampPointTime(pts, 0, 5000)).toBe(0)
  })

  test('movePoint первой точки: время остаётся 0, значение правится', () => {
    const m = model()
    let applied = -1
    m.edit(() => { applied = m.movePoint(V, 0, 50, 'baseFreq', 150) }, 'point-move')
    expect(applied).toBe(0)
    expect(times(m)).toEqual([0, 100, 300, 500])
    expect(bases(m)[0]).toBe(150)
    expectFileEqualsEditor(m)
    // Ровно проба триажа: ячейка времени строки 0 ← 5000 (сосед 100) — раньше точка вставала на 100.
    m.edit(() => { m.movePoint(V, 0, 5000) }, 'point-move')
    expect(times(m)).toEqual([0, 100, 300, 500])
    expectFileEqualsEditor(m)
  })

  test('movePointCrossing первой точки: время 0, индекс 0, порядок прежний', () => {
    const m = model()
    const firstId = voiceOf(m).points[0]!.id
    let ni = -1
    m.edit(() => { ni = m.movePointCrossing(V, 0, 350, 'baseFreq', 160) }, 'point-move')
    expect(ni).toBe(0)
    expect(times(m)).toEqual([0, 100, 300, 500])
    expect(voiceOf(m).points[0]!.id).toBe(firstId)
    expect(bases(m)[0]).toBe(160)
    expectFileEqualsEditor(m)
  })

  test('другая точка к 0 с или левее встаёт на 0 с ПОСЛЕ первой', () => {
    const m = model()
    const firstId = voiceOf(m).points[0]!.id
    let ni = -1
    m.edit(() => { ni = m.movePointCrossing(V, 2, -40) }, 'point-move') // точка 300 → левее нуля
    expect(ni).toBe(1)
    expect(times(m)).toEqual([0, 0, 100, 500])
    expect(bases(m)).toEqual([100, 300, 200, 400])
    expect(voiceOf(m).points[0]!.id).toBe(firstId)
    expectFileEqualsEditor(m)
    m.edit(() => { ni = m.movePointCrossing(V, 3, 0) }, 'point-move') // точка 500 → ровно 0
    expect(ni).toBe(2) // после обеих точек на 0: равные времена хранят прежний порядок
    expect(times(m)).toEqual([0, 0, 0, 100])
    expect(voiceOf(m).points[0]!.id).toBe(firstId)
    expectFileEqualsEditor(m)
  })

  test('setPointField / setPointFields первой точки: время не меняется, значения правятся', () => {
    const m = model()
    m.edit(() => m.setPointField(V, 0, 'timeSec', 40), 'point-edit')
    expect(times(m)).toEqual([0, 100, 300, 500])
    m.edit(() => m.setPointFields(V, 0, { timeSec: 60, baseFreq: 170 }), 'point-edit')
    expect(times(m)).toEqual([0, 100, 300, 500])
    expect(bases(m)[0]).toBe(170)
    expectFileEqualsEditor(m)
  })
})

describe('ZAC-D2: удаление первой точки — следующая на 0 с', () => {
  test('removePoint(0): следующая на 0 со своими значениями и идентичностью, остальные на месте, один шаг', () => {
    const m = model()
    const nextId = voiceOf(m).points[1]!.id
    m.edit(() => m.removePoint(V, 0), 'point-remove')
    expect(times(m)).toEqual([0, 300, 500])
    expect(bases(m)).toEqual([200, 300, 400])
    expect(voiceOf(m).points[0]!.id).toBe(nextId)
    expect(m.historySteps.length).toBe(1)
    expectFileEqualsEditor(m)
    expect(m.undo()).toBe(true)
    expect(times(m)).toEqual([0, 100, 300, 500])
    expect(bases(m)).toEqual([100, 200, 300, 400])
    expect(m.redo()).toBe(true)
    expect(times(m)).toEqual([0, 300, 500])
  })

  test('множественное удаление (по убыванию индекса, одной транзакцией) с первой — новая первая на 0', () => {
    const m = model()
    m.edit(() => { m.removePoint(V, 2); m.removePoint(V, 0) }, 'point-remove')
    expect(times(m)).toEqual([0, 500])
    expect(bases(m)).toEqual([200, 400])
    expect(m.historySteps.length).toBe(1)
    expectFileEqualsEditor(m)
  })

  test('удаление единственной точки и опустевший голос — как прежде (GT10.33)', () => {
    const m = model()
    m.edit(() => { for (let i = 3; i >= 0; i -= 1) m.removePoint(V, i) }, 'point-remove')
    expect(times(m)).toEqual([])
  })

  for (const mode of ['in-place', 'ripple'] as const) {
    test(`deletePoints (${mode}) с первой: новая первая на 0, остальные на месте, один шаг`, () => {
      const m = model()
      m.edit(() => m.replaceVoicePoints(V, deletePoints(voiceOf(m).points, [0, 1], mode)!), 'point-remove')
      expect(times(m)).toEqual([0, 500])
      expect(bases(m)).toEqual([300, 400])
      expect(m.historySteps.length).toBe(1)
      expectFileEqualsEditor(m)
    })
  }
})

describe('ZAC-D3/D4: целые наборы и запись', () => {
  test('replaceVoicePoints с первой точкой не на 0 — отказ, модель цела', () => {
    const m = model()
    const shifted = voiceOf(m).points.slice(1).map((p) => ({ ...p }))
    expect(() => m.edit(() => m.replaceVoicePoints(V, shifted), 'checkout')).toThrow(/first point/)
    expect(times(m)).toEqual([0, 100, 300, 500])
    expect(m.historySteps.length).toBe(0)
  })

  test('addVoice с первой точкой не на 0 — отказ', () => {
    const m = model()
    const points = [{ id: '', timeSec: 5, baseFreq: 100, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }]
    expect(() => m.edit(() => m.addVoice({ type: 'binaural', typeIndex: 0, description: 'x', mono: false, color: null, audioFilePath: '', points }), 'voice-add')).toThrow(/first point/)
    expect(m.schedule.voices.length).toBe(1)
  })

  test('voiceEntryLines: голос с первой точкой не на 0 не пишется — GTrackXmlError с голосом и временем', () => {
    const voice = voiceOf(model())
    const shifted: GTrackVoice = { ...voice, points: voice.points.slice(1) }
    expect(() => serializeVoiceEntries(shifted, '', false)).toThrow(GTrackXmlError)
    expect(() => serializeVoiceEntries(shifted, '', false)).toThrow(/voice 7.*100/)
    expect(() => serializeVoiceEntries({ ...voice, points: [] }, '', false)).not.toThrow()
  })
})

describe('ZAC-D1/D3: вызовы слоя дорожек и черновика голоса', () => {
  const originalFetch = globalThis.fetch
  const originalInfo = console.info
  const originalWarn = console.warn
  beforeAll(() => {
    console.info = () => { /* синглтоны говорливы */ }
    console.warn = () => { /* без сервера транспорты деградируют — не предмет замка */ }
    globalThis.fetch = (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
    console.info = originalInfo
    console.warn = originalWarn
  })

  const harness = async () => {
    setActivePinia(createPinia())
    const scheduleRef = ref<GnauralScheduleData | null>(null)
    const pathRef = ref<string | null>(null)
    const scope = effectScope(true)
    const g = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
    scheduleRef.value = schedule()
    await nextTick()
    if (g.voices.value.length !== 1) throw new Error('модель не построилась')
    const laneId = g.lanes.value[0]?.id ?? 0
    return { g, laneId, stop: () => scope.stop() }
  }
  type G = Awaited<ReturnType<typeof harness>>['g']
  const pts = (g: G) => g.voices.value[0]!.points.map((p) => [p.timeSec, p.baseFreq])
  const vals = { baseFreq: 100, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }

  test('ячейка времени (setPointTime) и «Применить все» (setMultiplePointValues) первой строки: время 0', async () => {
    const { g, stop } = await harness()
    g.setPointTime({ voiceId: V, pointIndex: 0 }, 5000)
    expect(pts(g)[0]).toEqual([0, 100])
    g.setMultiplePointValues([
      { ref: { voiceId: V, pointIndex: 0 }, patch: { ...vals, baseFreq: 111 }, timeSec: 40 },
      { ref: { voiceId: V, pointIndex: 1 }, patch: { ...vals, baseFreq: 222 }, timeSec: 120 },
    ])
    expect(pts(g).slice(0, 2)).toEqual([[0, 111], [120, 222]])
    stop()
  })

  test('форма «Параметры точки» (applyPointEdit) первой точки: время 0, индекс 0', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 0 })
    g.applyPointEdit({ voiceId: V, pointIndex: 0 }, { timeSec: 350, ...vals, baseFreq: 133 })
    expect(pts(g)).toEqual([[0, 133], [100, 200], [300, 300], [500, 400]])
    stop()
  })

  test('блок выделения с первой точкой: первая по времени стоит, остальные едут; значение — у всех', async () => {
    const { g, stop } = await harness()
    g.toggleMultiSelect(V, 0)
    g.toggleMultiSelect(V, 1)
    const t = g.nudgeTargets()!
    expect(t).toEqual({ anchor: { voiceId: V, pointIndex: 1 }, group: true })
    g.nudgeSelection(t.anchor, t.group, 130, 205, 'base') // Δt +30, Δзначения +5
    expect(pts(g).slice(0, 3)).toEqual([[0, 105], [130, 205], [300, 300]])
    // Влево блок больше не упирается в «пол» первой точки: двигается точка 1, первая стоит.
    g.nudgeSelection(t.anchor, t.group, 60, 200, 'base')
    expect(pts(g).slice(0, 3)).toEqual([[0, 100], [60, 200], [300, 300]])
    g.settleLiveEdit()
    stop()
  })

  test('Delete выделенной первой точки: следующая на 0 с, один шаг, Ctrl+Z — всё назад', async () => {
    const { g, laneId, stop } = await harness()
    g.selectPoint(laneId, { voiceId: V, pointIndex: 0 })
    expect(g.removeSelectedPoint()).toBe(true)
    expect(pts(g)).toEqual([[0, 200], [300, 300], [500, 400]])
    expect(g.undoSteps.value).toHaveLength(1)
    expect(g.undoEdit()).toBe(true)
    expect(pts(g)).toEqual([[0, 100], [100, 200], [300, 300], [500, 400]])
    stop()
  })

  test('удаление множественного выделения с первой: новая первая на 0, один шаг', async () => {
    const { g, stop } = await harness()
    g.toggleMultiSelect(V, 0)
    g.toggleMultiSelect(V, 2)
    g.removeMultiSelection()
    expect(pts(g)).toEqual([[0, 200], [500, 400]])
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('черновик голоса: время первой точки формы не правится, значения — да', () => {
    const state = createVoiceCreateState({
      voiceTypeIndex: 0, durationSec: 60, baseFreq: 100, beatFreq: 10, volL: 0.5, volR: 0.5,
    } as Parameters<typeof createVoiceCreateState>[0])
    expect(applyVoiceCreateAction(state, 0, { kind: 'apply', values: { timeSec: 90, baseFreq: 150, beatFreq: 10, volL: 0.5, volR: 0.5 } })).toBe(true)
    expect(state.points.slice(0, 2).map((p) => [p.timeSec, p.baseFreq])).toEqual([[0, 150], [60, 100]])
    // Вторая точка к нулю — встаёт ПОСЛЕ первой.
    applyVoiceCreateAction(state, 1, { kind: 'apply', values: { timeSec: 0, baseFreq: 170, beatFreq: 10, volL: 0.5, volR: 0.5 } })
    expect(state.points.slice(0, 2).map((p) => [p.timeSec, p.baseFreq])).toEqual([[0, 150], [0, 170]])
  })
})
