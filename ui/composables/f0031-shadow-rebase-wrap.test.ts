// F-0031 (владелец, 2026-08-18): «Добавил точку и вышел из программы, снова вошел. Запись в журнале
// есть, точки на графике нет. При попытке undo получаю сообщение "Журнал не смог применить этот шаг:
// он записан для другого состояния трека. Состояние не изменено — трек цел."».
//
// Тождество точек хранится в РАЗНОЙ раскладке в зависимости от флага `cyclic` (JF-D16):
//   обёртка включена  — N точек живут в N−1 записях, id последней едет в `endPointId` последней;
//   обёртка выключена — у каждой точки своя запись, `endPointId` не пишется вовсе.
// Писатель (pointsToSegmentsWithIds) ветвится по флагу с 2026-08-03 и обе раскладки пишет верно.
// Читатель (rebasePointIds) остался на цикличной: он БЕЗУСЛОВНО приписывает endPointId последней
// записи к опорному списку, то есть всегда ждёт «записей+1». При выключенной обёртке список выходит
// на единицу длиннее числа точек, срабатывает сторож длины — и голос пропускается ЦЕЛИКОМ. Ни один
// id не пересаживается, а функция всё равно отчитывается успехом: её `true` означает «подписи
// сошлись», а не «пересадка состоялась». Дальше вызывающий пере-прикалывает базовый снимок журнала
// в свежем пространстве id, дельты адресуют точки, которых больше нет, — и отмена мертва.
//
// SRW-D5: замок написан ДО починки и обязан быть КРАСНЫМ на форме с выключенной обёрткой.
// SRW-D4: он утверждает НАБЛЮДАЕМОЕ следствие — те же самые id и работающую отмену, — а не отчёт
// функции о себе. Все шесть существовавших проверок утверждали ровно возвращаемое значение
// (`expect(rebasePointIds(...)).toBe(true)`), то есть ту самую величину, которая и лжёт, и ни одна
// не брала форму с выключенной обёрткой: дыра пролежала пятнадцать дней.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import type { GTrackPoint } from './gtrack-model'
import { GTrackModel, createGTrackHistory, pointsToSegments } from './gtrack-model'
import { planUndoLogAdoption, stepToCommitInput } from './undo-log-adoption'

const VOICE_ID = 7

/** Точки файла. Идентификаторы здесь — только чтобы построить записи; в .gnaural они не попадают. */
const POINTS: GTrackPoint[] = [0, 1, 2, 3].map((k) => ({
  id: `file-${k}`, timeSec: k * 10, baseFreq: 200 + k * 10, beatFreqHalf: 5, volL: 1, volR: 1,
}))

/** Файл, каким его видит открытие: записи чеканит ПИСАТЕЛЬ (он верен для обеих раскладок), id нет —
 *  .gnaural их не хранит, каждое открытие чеканит свои. */
const fileData = (aCyclic: boolean): GnauralScheduleData => {
  const entries = pointsToSegments(POINTS, aCyclic)
  return {
    title: 'T', author: 'A', description: 'F-0031', totalTimeSec: 30, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false,
    // JF-D16: поле пишется, только когда обёртка ВЫКЛЮЧЕНА; отсутствие означает цикличность.
    ...(aCyclic ? {} : { cyclic: false }),
    voiceCount: 1,
    voices: [{
      id: VOICE_ID, type: 'tone', typeIndex: 0, description: 'v', hidden: false, muted: false,
      mono: false, color: null, audioFilePath: '', totalDurationSec: 30,
      entryCount: entries.length, entries,
    }],
  }
}

const idsOf = (aModel: GTrackModel): string[] => aModel.schedule.voices[0]!.points.map((p) => p.id)
const serialsOf = (aModel: GTrackModel): (number | undefined)[] =>
  aModel.schedule.voices[0]!.points.map((p) => p.serial)
const pointCount = (aModel: GTrackModel): number =>
  aModel.schedule.voices.reduce((n, v) => n + v.points.length, 0)

for (const cyclic of [true, false]) {
  const label = cyclic ? 'обёртка включена' : 'обёртка выключена'

  describe(`F-0031: пересадка идентификаторов после перезапуска — ${label}`, () => {
    test('предпосылка: обе раскладки описывают одни и те же четыре точки', () => {
      const m = new GTrackModel(fileData(cyclic))
      expect(m.schedule.voices[0]!.points.length).toBe(POINTS.length)
      expect(m.schedule.cyclic).toBe(cyclic)
      // Раскладки РАЗНЫЕ — ровно та асимметрия, о которую разбился читатель.
      expect(m.toSchedule().voices[0]!.entries.length).toBe(cyclic ? POINTS.length - 1 : POINTS.length)
    })

    test('ТЕНЬ: id из тени действительно оказываются в модели, а не «функция вернула true»', () => {
      // Сессия владельца: открыл файл, добавил точку, вышел. Тень помечена хешем БАЙТОВ файла, и
      // сервер этот хеш сверяет — значит она описывает ровно то, что лежит на диске.
      const m = new GTrackModel(fileData(cyclic))
      m.edit(() => m.insertPoint(VOICE_ID, 5))
      const sessionIds = idsOf(m)
      const sessionSerials = serialsOf(m)
      const shadow = m.toScheduleWithIds()
      const file = m.toSchedule() // .gnaural: идентификаторов не хранит

      // Перезапуск: свежая модель из файла чеканит СВОИ идентификаторы.
      const reloaded = new GTrackModel(file, [], createGTrackHistory())
      expect(idsOf(reloaded)).not.toEqual(sessionIds) // предпосылка: пространство id другое

      expect(reloaded.rebasePointIds(shadow)).toBe(true)
      // СУТЬ ЗАМКА: наблюдаемое следствие, а не отчёт функции о себе.
      expect(idsOf(reloaded)).toEqual(sessionIds)
      expect(serialsOf(reloaded)).toEqual(sessionSerials) // PS-D2: серийники едут по той же решётке
    })

    test('ЖУРНАЛ: отмена после настоящего перезапуска убирает добавленную точку', () => {
      const m = new GTrackModel(fileData(cyclic))
      const sigAtBase = m.currentSignature
      const base: ProjectUndoLogCommit = {
        cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
        payload: { sig: sigAtBase, schedule: m.toScheduleWithIds() }, seq: 1,
      }
      m.edit(() => m.insertPoint(VOICE_ID, 5)) // «добавил точку»
      const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
      const sessionIds = idsOf(m)
      const file = m.toSchedule()

      // «вышел из программы, снова вошёл»
      const reloaded = new GTrackModel(file, [], createGTrackHistory())
      const plan = planUndoLogAdoption([d1, base], reloaded.currentSignature)
      expect(plan).not.toBeNull()
      expect(plan!.stateWithIds).not.toBeNull()
      expect(reloaded.rebasePointIds(plan!.stateWithIds!)).toBe(true)
      expect(idsOf(reloaded)).toEqual(sessionIds) // второй путь вызова — та же раскладка, та же цена
      expect(reloaded.adoptUndoJournal(plan!.journal)).toBe(true)

      // «При попытке undo получаю сообщение…» — здесь отмена обязана СРАБОТАТЬ.
      const atTip = pointCount(reloaded)
      expect(reloaded.undo()).toBe(true)
      expect(pointCount(reloaded)).toBe(atTip - 1)
      expect(reloaded.currentSignature).toBe(sigAtBase)
    })
  })
}

// SRW-D2/SRW-D3: отчёт о пересадке. Прежнее `true` означало «подписи сошлись» — ровно ту величину,
// которая и лгала: голоса отбраковывались все до единого, а вызывающий пере-прикалывал корень
// журнала в мёртвом пространстве идентификаторов. Теперь `true` означает то, что вызывающим и
// нужно: МОДЕЛЬ НАХОДИТСЯ В ПРОСТРАНСТВЕ ИДЕНТИФИКАТОРОВ ОПОРЫ.
describe('F-0031: отчёт о пересадке говорит, что произошло', () => {
  const withEdit = (aCyclic: boolean): GTrackModel => {
    const m = new GTrackModel(fileData(aCyclic))
    m.edit(() => m.insertPoint(VOICE_ID, 5))
    return m
  }

  for (const cyclic of [true, false]) {
    const label = cyclic ? 'обёртка включена' : 'обёртка выключена'

    test(`${label}: удавшаяся пересадка отчитывается числами, а не одним словом`, () => {
      const m = withEdit(cyclic)
      const reloaded = new GTrackModel(m.toSchedule(), [], createGTrackHistory())
      const report = reloaded.rebasePointIdsDetailed(m.toScheduleWithIds())
      expect(report.signatureMatched).toBe(true)
      expect(report.skippedVoices).toBe(0)
      expect(report.idlessVoices).toBe(0)
      expect(report.alignedVoices).toBe(report.voices)
      // Каждая точка взяла идентификатор опоры — при выключенной обёртке было 0 из N.
      expect(report.rebasedPoints).toBe(report.totalPoints)
      expect(report.totalPoints).toBe(POINTS.length + 1)
    })

    test(`${label}: чужая опора — отказ по воротам подписи, а не тихий успех`, () => {
      const m = withEdit(cyclic)
      const other = withEdit(cyclic)
      other.edit(() => other.setPointField(VOICE_ID, 1, 'baseFreq', 333))
      const reloaded = new GTrackModel(m.toSchedule(), [], createGTrackHistory())
      const report = reloaded.rebasePointIdsDetailed(other.toScheduleWithIds())
      expect(report.signatureMatched).toBe(false)
      expect(reloaded.rebasePointIds(other.toScheduleWithIds())).toBe(false)
    })

    test(`${label}: опора без идентификаторов — не отказ, а «нечего пересаживать»`, () => {
      // Легаси-снимок (до BM) идентификаторов не несёт. Пересадка невозможна, но и провалом это не
      // является: цельноголосые дельты такого журнала работают, а ответ false УНЁС БЫ журнал целиком
      // — ровно тот вред, что был в F-0021. Выбор сделан по живым вызывающим и закреплён здесь.
      const m = withEdit(cyclic)
      const before = idsOf(m)
      const report = m.rebasePointIdsDetailed(m.toSchedule()) // toSchedule: идентификаторов нет
      expect(report.signatureMatched).toBe(true)
      expect(report.idlessVoices).toBe(report.voices)
      expect(report.rebasedPoints).toBe(0)
      expect(report.skippedVoices).toBe(0)
      expect(m.rebasePointIds(m.toSchedule())).toBe(true)
      expect(idsOf(m)).toEqual(before) // и ничего не испортила
    })
  }
})
