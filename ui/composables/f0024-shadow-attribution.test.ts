// Замок F-0024 (владелец 2026-08-20: «делаем (а) + (в)»). Стережёт QA-I22.
//
// Ночной прогон 2026-08-12 показал картину: журнал перестал принимать записи, а write-through
// продолжал писать файл. Следующее открытие честно видело, что файл не на цепочке, и записывало
// «Правку вне программы» — ярлык, утверждающий, что файл правил кто-то СНАРУЖИ. Байты при этом были
// наши собственные, и владелец читал в панели ложную причину вместо истинной («журнал отстал»).
//
// Правило, которое здесь заперто: происхождение решает ТЕНЬ, а не догадка. matchesSource означает,
// что сервер сверил sha256 файла с хешем, снятым сразу после нашей же записи (schedule-shadow.ts).
// Оно жило в двух соседних ветках открытия (F-0022 и догон хвоста F-0006), а третья его не знала —
// поэтому теперь оно записано одной функцией и проверяется здесь.
//
// Красный до починки: `planExternalChangeAdoption` звался с прибитым 'external', и вида
// 'unlogged-write' не существовало ни в коде, ни в словаре панели.
//
// Чего этот файл НЕ доказывает: что развилка в use-gtrack-lanes.ts зовёт правило на живом открытии
// — композабл сюда не смонтировать. Это стережёт сценарий T-53 (uitest/src/scenario-f0024-unlogged-
// attribution.ts), который проходит настоящий путь: глушёный append -> правка -> перезапуск клиента.
import { describe, expect, test } from 'bun:test'
import { createI18n } from 'vue-i18n'

import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import { GTrackModel } from './gtrack-model'
import { planExternalChangeAdoption, stepToCommitInput, unloggedWriteKind } from './undo-log-adoption'
import { KIND_ICONS, kindLabel, type KindLabelI18n } from './undo-journal-kind-label'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'

const fileData = (): GnauralScheduleData => ({
  title: 'T', author: 'A', description: 'D', totalTimeSec: 20, loopCount: 1,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 7, type: 'tone', typeIndex: 0, description: 'v', hidden: false, muted: false, mono: false,
    color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
    entries: [
      { startSec: 0, endSec: 10, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
      { startSec: 10, endSec: 20, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 200, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
    ],
  }],
})

/** Базовый снимок + одна настоящая дельта — так их пишет живой сеанс. */
function chain(): { commits: ProjectUndoLogCommit[]; tipModel: GTrackModel; tipCid: string } {
  const m = new GTrackModel(fileData())
  const base: ProjectUndoLogCommit = {
    cid: 's-base', parent: null, type: 'snapshot', atMs: 1,
    payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() }, seq: 1,
  }
  m.edit(() => m.setPointField(7, 1, 'baseFreq', 250))
  const d1 = { ...stepToCommitInput(m.historySteps[0]!, 's-base'), seq: 2 } as ProjectUndoLogCommit
  return { commits: [base, d1], tipModel: m, tipCid: d1.cid }
}

/** Файл, ушедший ВПЕРЁД журнала: наша же запись, которой журнал не увидел (картина F-0024). */
function fileAheadOfJournal(tip: GTrackModel): GTrackModel {
  const ahead = new GTrackModel(tip.toSchedule())
  ahead.edit(() => ahead.setPointField(7, 1, 'baseFreq', 311.25))
  return new GTrackModel(ahead.toSchedule()) // перезагрузка: идентификаторов точек в файле нет
}

function makeI18n(locale: string): KindLabelI18n {
  const i18n = createI18n({ locale, fallbackLocale: 'en', legacy: false, messages: { en, ru } as Record<string, any> })
  const g = i18n.global as unknown as { t: (key: string) => string; te: (key: string, locale?: string) => boolean }
  return { t: (k) => g.t(k), te: (k, l) => (l === undefined ? g.te(k) : g.te(k, l)) }
}

describe('F-0024: происхождение расхождения решает тень, а не догадка', () => {
  test('тень описывает файл (matchesSource) — расхождение НЕ «правка вне программы»', () => {
    expect(unloggedWriteKind({ shadow: { sourceHash: 'aa' }, matchesSource: true })).toBe('unlogged-write')
  })

  test('тень НЕ описывает файл — байты чужие, прежнее поведение JF7.11 остаётся', () => {
    expect(unloggedWriteKind({ shadow: { sourceHash: 'aa' }, matchesSource: false })).toBe('external')
  })

  test('тени нет вовсе (свежая машина, миграция SM4.1) — судить не по чему, «вне программы»', () => {
    expect(unloggedWriteKind(null)).toBe('external')
    expect(unloggedWriteKind({ shadow: null, matchesSource: false })).toBe('external')
    // matchesSource без самой тени — состояние, которого сервер не отдаёт; правило обязано быть
    // консервативным и здесь: утверждать наше авторство без доказательства нельзя.
    expect(unloggedWriteKind({ shadow: null, matchesSource: true })).toBe('external')
  })

  test('выбранный вид ДОЕЗЖАЕТ до шага журнала, а не теряется по дороге', () => {
    const { commits, tipModel, tipCid } = chain()
    const file = fileAheadOfJournal(tipModel)

    const ext = planExternalChangeAdoption(
      [...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid,
      unloggedWriteKind({ shadow: { sourceHash: 'aa' }, matchesSource: true }),
    )

    expect(ext).not.toBeNull()
    expect(ext!.externalStep.kind).toBe('unlogged-write')
    // Ворота и содержимое шага не тронуты: та же ОДНА изменённая точка, та же история сверху.
    expect(ext!.journal.steps.length).toBe(2)
    const delta = ext!.externalStep.voices[0]!
    expect('points' in delta ? delta.points.length : -1).toBe(1)
  })

  test('чужие байты по-прежнему дают «Правку вне программы» — починка не съела старый случай', () => {
    const { commits, tipModel, tipCid } = chain()
    const file = fileAheadOfJournal(tipModel)

    const ext = planExternalChangeAdoption(
      [...commits].reverse(), file.schedule.voices, file.currentSignature, tipCid,
      unloggedWriteKind({ shadow: { sourceHash: 'aa' }, matchesSource: false }),
    )

    expect(ext!.externalStep.kind).toBe('external')
  })

  test('панель умеет показать новый вид: иконка есть, ярлык — текст, а не ключ (урок F-0034)', () => {
    expect(KIND_ICONS['unlogged-write']).toBeDefined()
    // Намеренно ДРУГАЯ иконка: это не чужой файл, это рассинхрон журнала с файлом.
    expect(KIND_ICONS['unlogged-write']).not.toBe(KIND_ICONS['external'])
    for (const locale of ['ru', 'en']) {
      const label = kindLabel(makeI18n(locale), 'unlogged-write')
      expect(label).not.toContain('undoKind_')
      expect(label).not.toBe(kindLabel(makeI18n(locale), 'external'))
    }
    expect(kindLabel(makeI18n('ru'), 'unlogged-write')).toBe('Правка мимо журнала')
  })
})
