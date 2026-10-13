// point-serial PS1.1 (QA-I17): серийный номер точки — уникален в голосе, не переиспользуется,
// восстанавливается отменой, переживает перезапуск через структуру тени (nextPointSerial), и НЕ
// входит в подпись содержимого. Сценарий владельца (2026-08-07): «добавлю точку #3, потом её
// удалю и добавлю новую — будет ли у неё номер 3 или 4?» — серийник обязан ответить «4».
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData } from '../protocol'
import { GTrackModel, describeStepChanges, scheduleContentSignature } from './gtrack-model'

/** Два голоса по два сегмента (3 точки на голос, цикличный формат — замыкающая зеркалит первую). */
function fixture(): GnauralScheduleData {
  const segment = (id: number, index: number, startSec: number, endSec: number, over: Record<string, number> = {}): Record<string, unknown> => ({
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200 + id * 10,
    baseFreqEnd: 200 + id * 10,
    beatFreqHalfStart: 5 + index,
    beatFreqHalfEnd: 6 + index,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
    ...over,
  })
  const voice = (id: number, entries: unknown[]): Record<string, unknown> => ({
    id,
    type: 'binaural',
    typeIndex: id,
    description: `voice-${id}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 60,
    entryCount: entries.length,
    entries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'point-serial',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      voice(0, [segment(0, 0, 0, 30), segment(0, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
      voice(1, [segment(1, 0, 0, 30), segment(1, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
    ],
  } as unknown as GnauralScheduleData
}

const serialsOf = (m: GTrackModel, voiceId = 0): (number | undefined)[] =>
  m.schedule.voices.find((v) => v.id === voiceId)!.points.map((p) => p.serial)

describe('point-serial (PS1.1, QA-I17)', () => {
  test('чистый разбор нумерует 1..N по каждому голосу, без дыр и дубликатов', () => {
    const m = new GTrackModel(fixture())
    expect(serialsOf(m, 0)).toEqual([1, 2, 3])
    expect(serialsOf(m, 1)).toEqual([1, 2, 3])
  })

  test('сценарий владельца «3 или 4»: удалённый серийник не переиспользуется', () => {
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(0, 15), 'point-insert')
    const first = m.schedule.voices[0]!.points[1]!
    expect(first.serial).toBe(4) // вставка в голос с 1..3 даёт 4
    m.edit(() => m.removePoint(0, 1), 'point-remove')
    m.edit(() => m.insertPoint(0, 15), 'point-insert')
    const second = m.schedule.voices[0]!.points[1]!
    expect(second.serial).toBe(5) // НЕ 4: серийник удалённой в отставке
    expect(second.id).not.toBe(first.id)
  })

  test('отмена возвращает точку с ЕЁ серийником; счётчик не откатывается', () => {
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(0, 15), 'point-insert')
    const inserted = m.schedule.voices[0]!.points[1]!
    m.edit(() => m.removePoint(0, 1), 'point-remove')
    expect(m.undo()).toBe(true) // отмена удаления
    expect(m.schedule.voices[0]!.points[1]!.serial).toBe(inserted.serial)
    expect(m.schedule.voices[0]!.points[1]!.id).toBe(inserted.id)
    // счётчик уже за пределами восстановленного: следующая вставка не столкнётся
    m.edit(() => m.insertPoint(0, 45), 'point-insert')
    const fresh = m.schedule.voices[0]!.points.find((p) => p.timeSec === 45)!
    expect(fresh.serial).toBe(5)
  })

  test('перезапуск через структуру тени: серийники и счётчик переживают, отставка держится', () => {
    const a = new GTrackModel(fixture())
    a.edit(() => a.insertPoint(0, 15), 'point-insert') // серийник 4
    a.edit(() => a.removePoint(0, 1), 'point-remove') // 4 в отставке
    const snapshot = a.toScheduleWithIds()
    const v0 = snapshot.voices[0]!
    expect(v0.nextPointSerial).toBe(5) // счётчик уехал в снимок
    expect(v0.entries.map((e) => e.pointSerial)).toEqual([1, 2])
    expect(v0.entries[v0.entries.length - 1]!.endPointSerial).toBe(3) // замыкающая — через хвост
    const b = new GTrackModel(snapshot)
    expect(serialsOf(b, 0)).toEqual([1, 2, 3])
    b.edit(() => b.insertPoint(0, 15), 'point-insert')
    expect(b.schedule.voices[0]!.points[1]!.serial).toBe(5) // не 4 — отставка пережила «перезапуск»
  })

  test('rebasePointIds переносит серийники и счётчик тени на свежую модель', () => {
    const a = new GTrackModel(fixture())
    a.edit(() => a.insertPoint(0, 15), 'point-insert')
    a.edit(() => a.removePoint(0, 1), 'point-remove')
    const shadow = a.toScheduleWithIds()
    const fresh = new GTrackModel(a.toSchedule()) // как открытие файла: новые id, серийники 1..N
    expect(fresh.rebasePointIds(shadow)).toBe(true)
    expect(serialsOf(fresh, 0)).toEqual([1, 2, 3])
    fresh.edit(() => fresh.insertPoint(0, 15), 'point-insert')
    expect(fresh.schedule.voices[0]!.points[1]!.serial).toBe(5) // счётчик тени принят
  })

  test('adoptPointIdsFrom со счётчиками прежней модели держит отставку после ребилда', () => {
    const a = new GTrackModel(fixture())
    a.edit(() => a.insertPoint(0, 15), 'point-insert')
    a.edit(() => a.removePoint(0, 1), 'point-remove')
    const rebuilt = new GTrackModel(a.toSchedule())
    rebuilt.adoptPointIdsFrom(a.schedule, a.serialCountersSnapshot())
    expect(serialsOf(rebuilt, 0)).toEqual(serialsOf(a, 0))
    rebuilt.edit(() => rebuilt.insertPoint(0, 15), 'point-insert')
    expect(rebuilt.schedule.voices[0]!.points[1]!.serial).toBe(5)
  })

  test('replaceVoicePoints чеканит недостающие серийники, сохраняя принесённые', () => {
    const m = new GTrackModel(fixture())
    const pts = m.schedule.voices[0]!.points
    m.edit(() => m.replaceVoicePoints(0, [
      pts[0]!, // серийник 1 сохраняется
      { id: 'fresh-a', timeSec: 20, baseFreq: 200, beatFreqHalf: 5, volL: 1, volR: 1 }, // без серийника
      pts[2]!, // серийник 3 сохраняется
    ]), 'point-insert')
    const serials = serialsOf(m, 0)
    expect(serials[0]).toBe(1)
    expect(serials[2]).toBe(3)
    expect(serials[1]).toBe(4) // отчеканен, не дубликат
    expect(new Set(serials).size).toBe(3)
  })

  test('серийники не входят в подпись содержимого', () => {
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(0, 15), 'point-insert')
    m.edit(() => m.removePoint(0, 1), 'point-remove')
    // содержимое вернулось к исходному, счётчики и серийники — нет; подпись обязана сойтись
    expect(m.currentSignature).toBe(scheduleContentSignature(fixture(), []))
  })

  // new-project NP5.5 (побочная находка NP5.3, тот же корень, что у цвета и приглушения):
  // счётчик серийников живёт по id ГОЛОСА, а `nextVoiceId` выдаёт id как «максимум ЖИВЫХ плюс
  // один» — то есть id удалённого голоса достаётся следующему добавленному. До починки копия,
  // занявшая освободившийся id, получала номера точек 5, 6, 7 вместо 1, 2, 3.
  test('новый голос, занявший id удалённого, нумерует точки С НАЧАЛА', () => {
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(1, 15), 'point-insert') // голос 1: серийники 1..4, счётчик 5
    expect(serialsOf(m, 1)).toEqual([1, 4, 2, 3])
    m.edit(() => m.removeVoice(1), 'voice-remove')
    let fresh = -1
    m.edit(() => {
      fresh = m.addVoice({
        type: 'binaural',
        typeIndex: 0,
        description: 'новый',
        mono: false,
        color: null,
        audioFilePath: '',
        points: [
          { timeSec: 0, baseFreq: 300, beatFreqHalf: 4, volL: 1, volR: 1 },
          { timeSec: 30, baseFreq: 320, beatFreqHalf: 4, volL: 1, volR: 1 },
        ],
      })
    }, 'voice-add')
    expect(fresh).toBe(1) // ПРЕДПОСЫЛКА находки: id вправду переиспользован
    expect(serialsOf(m, 1)).toEqual([1, 2]) // не 5, 6
  })

  test('удаление голоса счётчик НЕ обнуляет: отмена возвращает голос в его же отставку', () => {
    // Оборотная сторона правила выше. Отставка серийника (PS-D2) принадлежит голосу и его точкам:
    // сбрасывать счётчик на УДАЛЕНИИ значило бы, что вернувшийся отменой голос начнёт раздавать
    // номера, которые его же точки уже носили.
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(1, 15), 'point-insert') // серийник 4, счётчик 5
    m.edit(() => m.removeVoice(1), 'voice-remove')
    expect(m.undo()).toBe(true)
    expect(serialsOf(m, 1)).toEqual([1, 4, 2, 3])
    m.edit(() => m.insertPoint(1, 45), 'point-insert')
    expect(m.schedule.voices.find((v) => v.id === 1)!.points.find((p) => p.timeSec === 45)!.serial).toBe(5)
  })

  test('describeStepChanges называет старую позицию у перемещения через соседей (fromIndex)', () => {
    const m = new GTrackModel(fixture())
    m.edit(() => m.insertPoint(0, 15), 'point-insert') // точки: 0,15,30,60
    m.edit(() => m.movePointCrossing(0, 1, 45), 'point-move') // 15 -> 45: через точку 30
    const step = m.historySteps[m.historySteps.length - 1]!
    const changes = describeStepChanges(step)
    const moved = changes.find((c) => c.change === 'changed')!
    expect(moved.fromIndex).toBe(1)
    expect(moved.index).toBe(2)
    // а правка БЕЗ переезда старой позиции не несёт
    m.edit(() => m.setPointField(0, 0, 'baseFreq', 210), 'point-edit')
    const still = describeStepChanges(m.historySteps[m.historySteps.length - 1]!)[0]!
    expect(still.fromIndex).toBeUndefined()
  })
})
