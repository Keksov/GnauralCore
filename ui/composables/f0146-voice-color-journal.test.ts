// ЗАМОК voice-color-history VCH1.2 (F-0146; инвариант QA-I119, решения VCH-D2/VCH-D4): журнал при открытии и приём
// внешней правки цвет голоса не различают; журнал, записанный кодом ДО исправления, принимается.
//
// Механизм (триаж F-0146): после смены цвета перезагрузка страницы печатала «OPEN: journal REFUSED — no chain state
// matches the file (journal shows empty) … tip vs file: diffAt=642» — состояние, к которому журнал приводит повтором
// своих шагов, отличалось от файла ровно цветом (секция проекта подмешивает его в дамп), и сверка цепочки по подписи
// отказывала. Тот же цвет валил ворота приёма внешней правки («THE GATE»), сверку журнала v3 и пересадку id.
//
// VCH-D2: формула подписи не тронута (подписи на диске не съезжают — фикстура ниже записана СТАРЫМ кодом и сверяется
// побайтно), а сравнения идут через sameScheduleContent — без цветов голосов.
import { describe, expect, test } from 'bun:test'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import { GTrackModel, normalizeScheduleData, type GTrackSchedule } from './gtrack-model'
import { planExternalChangeAdoption, planUndoLogAdoption } from './undo-log-adoption'

const A = 0
const B = 1
const C = 2

const entry = (startSec: number, endSec: number, base: number): unknown => ({
  startSec,
  endSec,
  durationSec: endSec - startSec,
  baseFreqStart: base,
  baseFreqEnd: base,
  beatFreqHalfStart: 5,
  beatFreqHalfEnd: 5,
  volLStart: 0.5,
  volLEnd: 0.5,
  volRStart: 0.5,
  volREnd: 0.5,
})

/** Дамп «файла» — та же форма, из которой записан журнал фикстуры (без id точек, как настоящий дамп). */
function fileDump(aBaseA1: number, aNameC: string, aColorB: string | null): GnauralScheduleData {
  const voice = (id: number, description: string, bases: readonly number[], color: string | null): unknown => ({
    id,
    type: 'binaural',
    typeIndex: 0,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color,
    audioFilePath: '',
    totalDurationSec: 200,
    entryCount: 3,
    entries: [entry(0, 100, bases[0]!), entry(100, 200, bases[1]!), entry(200, 200, bases[2]!)],
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'voice-color-history',
    totalTimeSec: 200,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 3,
    cyclic: false,
    voices: [
      voice(A, 'alpha', [100, aBaseA1, 120], null),
      voice(B, 'beta', [200, 210, 220], aColorB),
      voice(C, aNameC, [300, 310, 320], null),
    ],
  } as unknown as GnauralScheduleData
}

const commit = (c: unknown): ProjectUndoLogCommit => c as ProjectUndoLogCommit
/** Цепочка новейшими вперёд, как её отдаёт сервер: s0 → d1 (A 110→150) → d2 (C переименован) [→ s1]. */
const chainWithoutTipAnchor = (): ProjectUndoLogCommit[] => [OLD_JOURNAL.d2, OLD_JOURNAL.d1, OLD_JOURNAL.s0].map(commit)
const chainWithTipAnchor = (): ProjectUndoLogCommit[] => [OLD_JOURNAL.s1, OLD_JOURNAL.d2, OLD_JOURNAL.d1, OLD_JOURNAL.s0].map(commit)

type HasSchedule = { readonly schedule: GTrackSchedule }
const voiceOf = (m: HasSchedule, id: number) => m.schedule.voices.find((v) => v.id === id)!

describe('VCH-D2: подписи на диске не съехали', () => {
  test('нынешний код считает для состояний фикстуры ту же подпись, что записал код до исправления', () => {
    for (const snap of [OLD_JOURNAL.s0, OLD_JOURNAL.s1]) {
      const m = new GTrackModel(normalizeScheduleData(snap.payload.schedule)!)
      expect(m.currentSignature).toBe(snap.payload.sig)
      expect(snap.payload.sig).toContain('"color":"#111111"')
    }
  })
})

describe('VCH-D2: журнал при открытии — файл с другим цветом голоса', () => {
  test('повтор цепочки (якоря на вершине нет): журнал принят, курсор на вершине, шаги на месте', () => {
    const m = new GTrackModel(fileDump(150, 'gamma2', '#222222'))
    const plan = planUndoLogAdoption(chainWithoutTipAnchor(), m.currentSignature)
    expect(plan).not.toBeNull()
    expect(plan!.journal.cursor).toBe(2)
    expect(plan!.journal.steps.map((s) => s.id)).toEqual(['vch-d1', 'vch-d2'])
  })

  test('якорь на вершине с прежним цветом: журнал принят по нему', () => {
    const m = new GTrackModel(fileDump(150, 'gamma2', '#222222'))
    const plan = planUndoLogAdoption(chainWithTipAnchor(), m.currentSignature)
    expect(plan).not.toBeNull()
    expect(plan!.anchorCid).toBe('vch-s1')
    expect(plan!.journal.cursor).toBe(2)
  })

  test('полный путь открытия: id пересажены, журнал принят, Ctrl+Z/Ctrl+Y ходят по нему, цвет из файла остаётся', () => {
    const m = new GTrackModel(fileDump(150, 'gamma2', '#222222'))
    const plan = planUndoLogAdoption(chainWithoutTipAnchor(), m.currentSignature)!
    const rebase = m.rebasePointIdsDetailed(plan.stateWithIds!)
    expect(rebase.signatureMatched).toBe(true)
    expect(rebase.skippedVoices).toBe(0)
    expect(rebase.rebasedPoints).toBe(rebase.totalPoints)
    expect(m.adoptUndoJournal(plan.journal)).toBe(true)
    expect(m.historySteps).toHaveLength(2)
    expect(m.historyCursor).toBe(2)
    expect(m.isDirty).toBe(false)
    expect(m.undo()).toBe(true) // шаг «голосом целиком» старой записи — с цветом #111111 внутри
    expect(voiceOf(m, C).description).toBe('gamma')
    expect(voiceOf(m, B).color).toBe('#222222')
    expect(voiceOf(m, C).color).toBeNull()
    expect(m.undo()).toBe(true)
    expect(voiceOf(m, A).points[1]!.baseFreq).toBe(110)
    expect(m.redo()).toBe(true)
    expect(m.redo()).toBe(true)
    expect(voiceOf(m, A).points[1]!.baseFreq).toBe(150)
    expect(voiceOf(m, C).description).toBe('gamma2')
    expect(voiceOf(m, B).color).toBe('#222222')
    expect(m.isDirty).toBe(false)
  })

  test('файл, отличный от цепочки ТОЛЬКО цветом, — не «Правка вне программы»', () => {
    const m = new GTrackModel(fileDump(150, 'gamma2', '#222222'))
    const ext = planExternalChangeAdoption(chainWithoutTipAnchor(), m.schedule.voices, m.currentSignature, 'vch-d2')
    expect(ext).toBeNull() // нечего приписывать: состояние журнала и есть файл
  })

  test('внешняя правка точки ВМЕСТЕ с другим цветом: ворота приёма пропускают, шаг несёт только точку', () => {
    const m = new GTrackModel(fileDump(170, 'gamma2', '#222222'))
    expect(planUndoLogAdoption(chainWithoutTipAnchor(), m.currentSignature)).toBeNull() // 170 — не на цепочке
    const ext = planExternalChangeAdoption(chainWithoutTipAnchor(), m.schedule.voices, m.currentSignature, 'vch-d2')
    expect(ext).not.toBeNull()
    expect(ext!.journal.cursor).toBe(3)
    expect(ext!.externalStep.voices.map((d) => d.voiceId)).toEqual([A])
    expect(m.rebasePointIdsDetailed(ext!.stateWithIds).signatureMatched).toBe(true)
    expect(m.adoptUndoJournal(ext!.journal)).toBe(true)
    expect(m.undo()).toBe(true)
    expect(voiceOf(m, A).points[1]!.baseFreq).toBe(150)
    expect(voiceOf(m, B).color).toBe('#222222')
  })

  test('журнал v3, выгруженный до смены цвета: принимается и по currentSig, и через сохранённую базу', () => {
    const old = new GTrackModel(fileDump(110, 'gamma', '#111111'))
    old.edit(() => old.setPointField(A, 1, 'baseFreq', 150), 'point-edit')
    old.markSaved()
    const journal = old.exportUndoJournal()
    const now = new GTrackModel(fileDump(150, 'gamma', '#222222'))
    expect(now.adoptUndoJournal(journal)).toBe(true)
    expect(now.historyCursor).toBe(1)

    // Сеанс кончился с несохранённой правкой: файл — на сохранённой базе, журнал цепляется через baseSig.
    old.edit(() => old.setPointField(A, 1, 'baseFreq', 160), 'point-edit')
    const unsaved = old.exportUndoJournal()
    expect(unsaved.baseSig).toBeDefined()
    const reopened = new GTrackModel(fileDump(150, 'gamma', '#333333'))
    expect(reopened.adoptUndoJournal(unsaved)).toBe(true)
    expect(reopened.historyCursor).toBe(1)
    expect(reopened.canRedo).toBe(true)
  })

  test('настоящая разница содержимого по-прежнему отказывает (слепота только к цвету)', () => {
    const m = new GTrackModel(fileDump(150, 'gamma3', '#222222'))
    expect(planUndoLogAdoption(chainWithoutTipAnchor(), m.currentSignature)).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Записано кодом ДО исправления (GnauralCore 962dfe4: GTrackModel + stepToCommitInput), один раз, и вставлено как
// данные — это и есть «журнал старой записи» (VCH-D2, BM-D3/JF-D16): подписи с цветом голоса B #111111 внутри.
const OLD_JOURNAL = {
  s0: {"cid":"vch-s0","parent":null,"type":"snapshot","atMs":1,"payload":{"sig":"{\"title\":\"probe\",\"author\":\"probe\",\"description\":\"voice-color-history\",\"totalTimeSec\":200,\"loopCount\":1,\"overallVolL\":1,\"overallVolR\":1,\"stereoSwap\":false,\"voices\":[{\"id\":0,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"alpha\",\"mono\":false,\"color\":null,\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":100,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":110,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":120,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false},{\"id\":1,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"beta\",\"mono\":false,\"color\":\"#111111\",\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":200,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":210,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":220,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false},{\"id\":2,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"gamma\",\"mono\":false,\"color\":null,\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":300,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":310,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":320,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false}],\"cyclic\":false}","schedule":{"title":"probe","author":"probe","description":"voice-color-history","totalTimeSec":200,"loopCount":1,"overallVolL":1,"overallVolR":1,"stereoSwap":false,"cyclic":false,"voiceCount":3,"voices":[{"id":0,"type":"binaural","typeIndex":0,"description":"alpha","hidden":false,"muted":false,"mono":false,"color":null,"audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":100,"baseFreqEnd":110,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-0","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":110,"baseFreqEnd":120,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-1","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":120,"baseFreqEnd":120,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-2","pointSerial":3}],"nextPointSerial":4},{"id":1,"type":"binaural","typeIndex":0,"description":"beta","hidden":false,"muted":false,"mono":false,"color":"#111111","audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":200,"baseFreqEnd":210,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-3","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":210,"baseFreqEnd":220,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-4","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":220,"baseFreqEnd":220,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-5","pointSerial":3}],"nextPointSerial":4},{"id":2,"type":"binaural","typeIndex":0,"description":"gamma","hidden":false,"muted":false,"mono":false,"color":null,"audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":300,"baseFreqEnd":310,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-6","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":310,"baseFreqEnd":320,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-7","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":320,"baseFreqEnd":320,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-8","pointSerial":3}],"nextPointSerial":4}]}},"seq":1},
  d1: {"cid":"vch-d1","parent":"vch-s0","type":"delta","atMs":2,"payload":{"kind":"point-edit","label":"alpha","voices":[{"voiceId":0,"description":"alpha","points":[{"id":"qmxp6zwl7-1","before":{"id":"qmxp6zwl7-1","timeSec":100,"baseFreq":110,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":2},"beforeIndex":1,"after":{"id":"qmxp6zwl7-1","timeSec":100,"baseFreq":150,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":2},"afterIndex":1}]}]},"seq":2},
  d2: {"cid":"vch-d2","parent":"vch-d1","type":"delta","atMs":3,"payload":{"kind":"voice-rename","label":"gamma2","voices":[{"voiceId":2,"before":{"id":2,"type":"binaural","typeIndex":0,"description":"gamma","mono":false,"color":null,"audioFilePath":"","points":[{"id":"qmxp6zwl7-6","timeSec":0,"baseFreq":300,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":1},{"id":"qmxp6zwl7-7","timeSec":100,"baseFreq":310,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":2},{"id":"qmxp6zwl7-8","timeSec":200,"baseFreq":320,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":3}],"preparse":false},"after":{"id":2,"type":"binaural","typeIndex":0,"description":"gamma2","mono":false,"color":null,"audioFilePath":"","points":[{"id":"qmxp6zwl7-6","timeSec":0,"baseFreq":300,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":1},{"id":"qmxp6zwl7-7","timeSec":100,"baseFreq":310,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":2},{"id":"qmxp6zwl7-8","timeSec":200,"baseFreq":320,"beatFreqHalf":5,"volL":0.5,"volR":0.5,"serial":3}],"preparse":false}}]},"seq":3},
  s1: {"cid":"vch-s1","parent":"vch-d2","type":"snapshot","atMs":4,"payload":{"sig":"{\"title\":\"probe\",\"author\":\"probe\",\"description\":\"voice-color-history\",\"totalTimeSec\":200,\"loopCount\":1,\"overallVolL\":1,\"overallVolR\":1,\"stereoSwap\":false,\"voices\":[{\"id\":0,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"alpha\",\"mono\":false,\"color\":null,\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":100,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":150,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":120,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false},{\"id\":1,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"beta\",\"mono\":false,\"color\":\"#111111\",\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":200,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":210,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":220,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false},{\"id\":2,\"type\":\"binaural\",\"typeIndex\":0,\"description\":\"gamma2\",\"mono\":false,\"color\":null,\"audioFilePath\":\"\",\"points\":[{\"timeSec\":0,\"baseFreq\":300,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":100,\"baseFreq\":310,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5},{\"timeSec\":200,\"baseFreq\":320,\"beatFreqHalf\":5,\"volL\":0.5,\"volR\":0.5}],\"preparse\":false}],\"cyclic\":false}","schedule":{"title":"probe","author":"probe","description":"voice-color-history","totalTimeSec":200,"loopCount":1,"overallVolL":1,"overallVolR":1,"stereoSwap":false,"cyclic":false,"voiceCount":3,"voices":[{"id":0,"type":"binaural","typeIndex":0,"description":"alpha","hidden":false,"muted":false,"mono":false,"color":null,"audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":100,"baseFreqEnd":150,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-0","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":150,"baseFreqEnd":120,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-1","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":120,"baseFreqEnd":120,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-2","pointSerial":3}],"nextPointSerial":4},{"id":1,"type":"binaural","typeIndex":0,"description":"beta","hidden":false,"muted":false,"mono":false,"color":"#111111","audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":200,"baseFreqEnd":210,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-3","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":210,"baseFreqEnd":220,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-4","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":220,"baseFreqEnd":220,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-5","pointSerial":3}],"nextPointSerial":4},{"id":2,"type":"binaural","typeIndex":0,"description":"gamma2","hidden":false,"muted":false,"mono":false,"color":null,"audioFilePath":"","totalDurationSec":200,"entryCount":3,"entries":[{"startSec":0,"endSec":100,"durationSec":100,"baseFreqStart":300,"baseFreqEnd":310,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-6","pointSerial":1},{"startSec":100,"endSec":200,"durationSec":100,"baseFreqStart":310,"baseFreqEnd":320,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-7","pointSerial":2},{"startSec":200,"endSec":200,"durationSec":0,"baseFreqStart":320,"baseFreqEnd":320,"beatFreqHalfStart":5,"beatFreqHalfEnd":5,"volLStart":0.5,"volLEnd":0.5,"volRStart":0.5,"volREnd":0.5,"pointId":"qmxp6zwl7-8","pointSerial":3}],"nextPointSerial":4}]}},"seq":4},
} as const
