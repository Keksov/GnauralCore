// PS7.2 (владелец, 2026-08-11): «Нужно расширить формат журнала, нужно запоминать текущий активный
// узел, если это применимо к операции».
//
// PS7.1 вернул выделение при отмене, но помнил его в карте СЕССИИ: после перезапуска шаг поднимался
// с диска, и отмена вела себя по-старому — ограничение, названное владельцу вслух. Этот замок держит
// снятое ограничение: пометка едет в самом шаге, через полезную нагрузку коммита и JSON, и после
// усыновления журнала в НОВУЮ модель отмена возвращает ту же точку.
//
// Проверять это на живом слое дорожек нечем (перезапуск в юните не сыграть), поэтому сценарий взят
// ровно тем маршрутом, каким данные идут на самом деле: модель → stepToCommitInput → JSON →
// commitToStep → adoptUndoJournal → undo → правило step-selection.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, GnauralScheduleEntry, ProjectUndoLogCommit } from '../protocol'

import { GTrackModel, createGTrackHistory, type GTrackStepSelection, type GTrackUndoStep } from './gtrack-model'
import { commitToStep, stepToCommitInput } from './undo-log-adoption'
import { captureStepSelection, parseStepSelection, resolveStepSelection } from './step-selection'

const VOICE_ID = 7
const LANES = [{ id: 3, voiceIds: [VOICE_ID], hidden: false }]

function entry(startSec: number, endSec: number, baseFreqStart: number, baseFreqEnd: number): GnauralScheduleEntry {
  return {
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart,
    baseFreqEnd,
    beatFreqHalfStart: 5,
    beatFreqHalfEnd: 5,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  }
}

function fixture(): GnauralScheduleData {
  const entries = [entry(0, 10, 200, 210), entry(10, 20, 210, 220), entry(20, 30, 220, 230)]
  return {
    title: 'T',
    author: 'A',
    description: 'PS7.2',
    totalTimeSec: 30,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 1,
    voices: [{
      id: VOICE_ID,
      type: 'tone',
      typeIndex: 0,
      description: 'voice',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 30,
      entryCount: entries.length,
      entries,
    }],
  }
}

/** Модель с зондом, как её собирает слой дорожек: активная точка снимается на beginEdit. */
function modelWithSelection(aSelected: () => number | null): GTrackModel {
  const m = new GTrackModel(fixture(), [], createGTrackHistory())
  m.selectionProbe = () => {
    const index = aSelected()
    return captureStepSelection(index === null ? null : { laneId: 3, voiceId: VOICE_ID, pointIndex: index }, m.schedule.voices)
  }
  return m
}

/** Шаг, доехавший до сервера и обратно: полезная нагрузка проходит через настоящий JSON. */
function throughLog(aStep: GTrackUndoStep): GTrackUndoStep | null {
  const input = stepToCommitInput(aStep, null)
  const commit = JSON.parse(JSON.stringify({ ...input, seq: 1 })) as ProjectUndoLogCommit
  return commitToStep(commit)
}

describe('PS7.2: активная точка живёт в формате журнала', () => {
  test('шаг несёт пометку и она переживает запись в лог и чтение обратно', () => {
    const m = modelWithSelection(() => 1)
    m.edit(() => { m.insertPoint(VOICE_ID, 15) }, 'point-insert')

    const step = m.historySteps[m.historySteps.length - 1]!
    expect(step.selection?.pointIndex).toBe(1)
    expect(step.selection?.voiceId).toBe(VOICE_ID)
    expect(step.selection?.laneId).toBe(3)
    expect(typeof step.selection?.pointId).toBe('string') // id — адрес, переживающий перезапуск

    const back = throughLog(step)
    expect(back).not.toBeNull()
    expect(back!.selection).toEqual(step.selection as GTrackStepSelection)
  })

  test('после перезапуска: журнал усыновлён новой моделью — отмена возвращает ту же точку', () => {
    // Сессия 1: точка #1 активна, владелец добавляет точку.
    const first = modelWithSelection(() => 1)
    const activeId = first.schedule.voices[0]!.points[1]!.id
    first.edit(() => { first.insertPoint(VOICE_ID, 15) }, 'point-insert')
    const steps = first.historySteps.map((s) => throughLog(s)!)
    expect(steps.every((s) => s !== null)).toBe(true)

    // Сессия 2: свежая модель на состоянии файла (с точкой), журнал поднят с «диска».
    const second = new GTrackModel(first.toScheduleWithIds(), [], createGTrackHistory())
    expect(second.adoptUndoJournal({
      version: 3,
      currentSig: second.currentSignature,
      cursor: steps.length,
      steps,
    })).toBe(true)

    const undone = second.historySteps[second.historyCursor - 1]
    expect(second.undo()).toBe(true)
    const restored = resolveStepSelection(undone, second.schedule.voices, LANES)
    expect(restored).not.toBeUndefined()
    expect(restored?.voiceId).toBe(VOICE_ID)
    expect(restored?.laneId).toBe(3)
    // Та же точка, а не соседняя: сверяем по id, потому что именно подмена соседом и была дефектом.
    expect(second.schedule.voices[0]!.points[restored!.pointIndex]!.id).toBe(activeId)
  })

  test('«если она вообще была»: отсутствие активной точки — это записанное null, а не пустота', () => {
    const m = modelWithSelection(() => null)
    m.edit(() => { m.insertPoint(VOICE_ID, 15) }, 'point-insert')
    const step = throughLog(m.historySteps[m.historySteps.length - 1]!)!
    expect(step.selection).toBeNull()
    expect(resolveStepSelection(step, m.schedule.voices, LANES)).toBeNull() // снять, а не «не трогать»
  })

  test('шаг без зонда (реплей, усыновление, всё записанное до PS7.2) пометки не получает', () => {
    const m = new GTrackModel(fixture(), [], createGTrackHistory()) // selectionProbe не поставлен
    m.edit(() => { m.insertPoint(VOICE_ID, 15) }, 'point-insert')
    const step = m.historySteps[m.historySteps.length - 1]!
    expect('selection' in step).toBe(false)
    expect(throughLog(step)!.selection).toBeUndefined()
    expect(resolveStepSelection(step, m.schedule.voices, LANES)).toBeUndefined() // не трогать выделение
  })

  test('отменённая транзакция не оставляет пометку следующему жесту', () => {
    let selected: number | null = 2
    const m = modelWithSelection(() => selected)
    m.beginEdit('point-drag')
    m.cancelEdit()
    selected = null
    m.edit(() => { m.insertPoint(VOICE_ID, 15) }, 'point-insert')
    expect(m.historySteps[m.historySteps.length - 1]!.selection).toBeNull()
  })
})

describe('PS7.2: чтение пометки из чужой или покалеченной записи', () => {
  test('своя форма читается, чужая — как «шаг ничего не знает»', () => {
    expect(parseStepSelection({ voiceId: 7, pointIndex: 2, pointId: 'p-1', laneId: 3 }))
      .toEqual({ voiceId: 7, pointIndex: 2, pointId: 'p-1', laneId: 3 })
    expect(parseStepSelection(null)).toBeNull()
    expect(parseStepSelection(undefined)).toBeUndefined()
    expect(parseStepSelection('#2')).toBeUndefined()
    expect(parseStepSelection({ pointIndex: 2 })).toBeUndefined() // без голоса адреса нет
    expect(parseStepSelection({ voiceId: 7, pointIndex: -1 })).toBeUndefined()
    expect(parseStepSelection({ voiceId: 7, pointIndex: 1.5 })).toBeUndefined()
    // Неполная, но осмысленная запись: точка адресуется индексом, дорожку найдём по голосу.
    expect(parseStepSelection({ voiceId: 7, pointIndex: 2 })).toEqual({ voiceId: 7, pointIndex: 2, pointId: null, laneId: -1 })
  })

  test('восстановление не показывает точку, которой в возвращённом состоянии нет', () => {
    const voices = [{ id: VOICE_ID, points: [{ id: 'a' }, { id: 'b' }] }]
    const mark = (over: Partial<GTrackStepSelection>): { selection: GTrackStepSelection } => ({
      selection: { voiceId: VOICE_ID, pointIndex: 1, pointId: 'b', laneId: 3, ...over },
    })
    expect(resolveStepSelection(mark({}), voices, LANES)?.pointIndex).toBe(1)
    // Id важнее индекса: состояние сдвинулось, но точка та же.
    expect(resolveStepSelection(mark({ pointIndex: 0 }), voices, LANES)?.pointIndex).toBe(1)
    // Id больше нет (идентичность пере-минтили) — работает индекс…
    expect(resolveStepSelection(mark({ pointId: 'gone', pointIndex: 0 }), voices, LANES)?.pointIndex).toBe(0)
    // …но только пока он внутри голоса.
    expect(resolveStepSelection(mark({ pointId: null, pointIndex: 9 }), voices, LANES)).toBeUndefined()
    expect(resolveStepSelection(mark({ voiceId: 99 }), voices, LANES)).toBeUndefined()
    // Дорожка жеста исчезла — берём ту, что показывает голос сейчас.
    expect(resolveStepSelection(mark({ laneId: 404 }), voices, LANES)?.laneId).toBe(3)
    // Голос не показан ни одной дорожкой — выделять негде.
    expect(resolveStepSelection(mark({}), voices, [{ id: 3, voiceIds: [1], hidden: false }])).toBeUndefined()
  })
})
