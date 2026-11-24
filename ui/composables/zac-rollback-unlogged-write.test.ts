// ЗАМОК zero-anchor-chunks ZAC1.3 (F-0132, ZAC-D5): откат до базы — файл базы БАЙТ В БАЙТ, в том числе через
// шаг «правка вне программы» / «запись мимо журнала».
//
// Причина несходящегося отката T-05 (ZAC1.3, проигрывание сохранённого журнала без браузера): состояние
// «первая точка голоса не на 0» записывается голосом, сдвинутым раньше (файл хранит длительности); перезагрузка
// после нашей же записи видит файл ≠ модель и строит модель ПО ФАЙЛУ, перенося историю и идентичности точек
// позиционно (use-gtrack-lanes buildModel, «post-save REBASE» → adoptPointIdsFrom); следующая отмена кладёт
// записанное «до» по идентичности поверх сдвинутых соседей — модель уходит с цепочки журнала, и откат
// приходит не в базу (голос 22: две точки на 0 с вместо 0 и 104.892 с).
//
// Замок проводит путь клиента целиком на настоящих частях: разбор файла — настоящий движок (--dump-schedule
// через createScheduleDumper сервера), модель и журнал — GTrackModel, усыновление журнала при открытии —
// planUndoLogAdoption / planExternalChangeAdoption, запись — patchGnauralXml, перезагрузка после записи — та же
// развилка, что в buildModel (markSaved, иначе перестройка по файлу с переносом истории). Сценарий:
//   база → правки → ВНЕШНЯЯ правка файла, сдвигающая голос (первая запись длиннее на 30 с) → повторное открытие
//   (шаг «правка вне программы») → правки после, в том числе жест F-0132 (форма точки: первой точке голоса
//   вписать время за концом файла) → повторное открытие → Ctrl+Z до базы → файл = база байт в байт.
// Без exe файл красный (одна строка), GNAURAL_EXE_LOCKS=skip — громкий пропуск (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'
import { createScheduleDumper } from '../../server/schedule-dump'
import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import { GTrackModel, SCHEDULE_META_FIELDS, createGTrackHistory, scheduleContentSignature, type GTrackScheduleMeta } from './gtrack-model'
import { findPreparseVoiceIds, patchGnauralXml } from './gtrack-xml'
import { planExternalChangeAdoption, planUndoLogAdoption, stepToCommitInput } from './undo-log-adoption'

const HAS_EXE = gnauralExeLocksEnabled('zac-rollback-unlogged-write.test.ts')
const EXE_TEST_TIMEOUT_MS = 120_000

/** Два голоса (по три записи под замыканием), значения — с точностью файла, так что круг запись → разбор точен. */
const BASE = `<?xml version="1.0" encoding="UTF-8"?>
<schedule>
<gnaural_version>1.0.20110606</gnaural_version>
<title>zac</title>
<schedule_description>d</schedule_description>
<author>a</author>
<totaltime>300</totaltime>
<voicecount>2</voicecount>
<totalentrycount>6</totalentrycount>
<loops>1</loops>
<overallvolume_left>1</overallvolume_left>
<overallvolume_right>1</overallvolume_right>
<stereoswap>0</stereoswap>
<voice>
<description>v0</description>
<id>0</id>
<type>0</type>
<voice_state>0</voice_state>
<voice_hide>0</voice_hide>
<voice_mute>0</voice_mute>
<voice_mono>0</voice_mono>
<entrycount>3</entrycount>
<entries>
<entry duration="100" basefreq="200" beatfreq="4" volume_left="0.5" volume_right="0.5"/>
<entry duration="120" basefreq="210" beatfreq="5" volume_left="0.6" volume_right="0.6"/>
<entry duration="80" basefreq="220" beatfreq="6" volume_left="0.7" volume_right="0.7"/>
</entries>
</voice>
<voice>
<description>v1</description>
<id>1</id>
<type>0</type>
<voice_state>0</voice_state>
<voice_hide>0</voice_hide>
<voice_mute>0</voice_mute>
<voice_mono>0</voice_mono>
<entrycount>3</entrycount>
<entries>
<entry duration="104.892" basefreq="300" beatfreq="7" volume_left="0.073" volume_right="0.088"/>
<entry duration="46.085" basefreq="310" beatfreq="8" volume_left="0.082" volume_right="0.261"/>
<entry duration="148.023" basefreq="320" beatfreq="9" volume_left="0.012" volume_right="0.3"/>
</entries>
</voice>
</schedule>
`

describe.if(HAS_EXE)('ZAC-D5: откат через «правку вне программы» до базы — байт в байт', () => {
  let dir = ''
  let file = ''
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'zac-rollback-'))
    file = join(dir, 'zac.gnaural')
  })
  afterAll(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }) })

  const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
  const dumper = createScheduleDumper({ gnauralExePath, gnauralCwd, projectVoiceStateMap: async () => new Map() })
  const dump = async (xml: string): Promise<GnauralScheduleData> => {
    writeFileSync(file, xml)
    const res = await dumper.dumpGnauralSchedule(file)
    if (!res.ok) throw new Error(`dump ${res.status}: ${await res.text()}`)
    return (await res.json()) as GnauralScheduleData
  }

  /** Сервер журнала. Основная цепочка (новые первыми, как отдаёт GET) — снимок базы и шаги клиента до конца его
   *  истории; голова — коммит позиции курсора. Новая правка после отмены отрезает хвост повтора в модели — так же
   *  он уходит с основной цепочки на сервере (боковая ветка в GET from=main не попадает). */
  let snapshot: ProjectUndoLogCommit | null = null
  let commits: ProjectUndoLogCommit[] = []
  let headCid: string | null = null
  const publish = (m: GTrackModel): void => {
    const chain: ProjectUndoLogCommit[] = [snapshot!]
    for (const step of m.historySteps) chain.push({ ...stepToCommitInput(step, chain[chain.length - 1]!.cid), seq: chain.length + 1 } as ProjectUndoLogCommit)
    commits = chain.reverse()
    headCid = commits[commits.length - 1 - m.historyCursor]!.cid
  }
  const head = (): string | null => headCid

  /** Запись-сквозь (write-through) и перезагрузка после неё — развилка buildModel. Возвращает живую модель. */
  let xml = BASE
  const writeThrough = async (m: GTrackModel): Promise<{ model: GTrackModel; refused: boolean }> => {
    let next: string
    try {
      next = patchGnauralXml(xml, m.schedule, { preserveVoiceIds: findPreparseVoiceIds(xml) })
    } catch {
      return { model: m, refused: true } // запись бросает до отправки: модель та же, перезагрузки нет
    }
    xml = next
    const data = await dump(xml)
    if (scheduleContentSignature(data, findPreparseVoiceIds(xml)) === m.currentSignature) {
      m.markSaved()
      return { model: m, refused: false }
    }
    // «post-save REBASE»: модель по файлу, история переносится, идентичности — позиционно.
    const rebuilt = new GTrackModel(data, findPreparseVoiceIds(xml), (m as unknown as { history: never }).history)
    rebuilt.adoptPointIdsFrom(m.schedule, m.serialCountersSnapshot())
    return { model: rebuilt, refused: false }
  }

  /** Открытие: модель из разбора файла + усыновление журнала (по цепочке, иначе — шагом «правка вне программы»). */
  const open = async (): Promise<{ model: GTrackModel; external: boolean }> => {
    const data = await dump(xml)
    const m = new GTrackModel(data, findPreparseVoiceIds(xml), createGTrackHistory())
    const plan = planUndoLogAdoption(commits, m.currentSignature)
    if (plan !== null) {
      expect(m.rebasePointIdsDetailed(plan.stateWithIds!).signatureMatched).toBe(true)
      expect(m.adoptUndoJournal(plan.journal)).toBe(true)
      publish(m)
      return { model: m, external: false }
    }
    const meta: Partial<GTrackScheduleMeta> = {}
    for (const key of SCHEDULE_META_FIELDS) (meta as Record<string, unknown>)[key] = m.schedule[key]
    const ext = planExternalChangeAdoption(commits, m.schedule.voices, m.currentSignature, head(), 'external', meta)
    if (ext === null) throw new Error('правка вне программы не усыновлена')
    expect(m.rebasePointIdsDetailed(ext.stateWithIds).signatureMatched).toBe(true)
    expect(m.adoptUndoJournal(ext.journal)).toBe(true)
    publish(m) // шаг «правка вне программы» уходит в журнал
    return { model: m, external: true }
  }

  const times = (m: GTrackModel, id: number): number[] => m.schedule.voices.find((v) => v.id === id)!.points.map((p) => p.timeSec)

  test('база → правки → внешний сдвиг голоса → правки (и жест F-0132) → Ctrl+Z до базы = база байт в байт', async () => {
    // Сессия 1: открытие базы (журнала ещё нет), снимок-якорь базы, две правки.
    let m = new GTrackModel(await dump(xml), findPreparseVoiceIds(xml), createGTrackHistory())
    snapshot = { cid: 'base', parent: null, type: 'snapshot', atMs: 1, seq: 1, payload: { sig: m.currentSignature, schedule: m.toScheduleWithIds() } } as ProjectUndoLogCommit
    publish(m)
    m.edit(() => m.setPointFields(0, 1, { baseFreq: 215 }), 'point-edit')
    publish(m)
    ;({ model: m } = await writeThrough(m))
    m.edit(() => { m.insertPoint(1, 120) }, 'point-insert')
    publish(m)
    ;({ model: m } = await writeThrough(m))

    // Внешняя правка: первая запись голоса 1 длиннее на 30 с — весь голос после первой точки сдвинут.
    const before = times(m, 1)
    xml = xml.replace('<entry duration="104.892" basefreq="300"', '<entry duration="134.892" basefreq="300"')
    expect(xml).toContain('duration="134.892"')

    // Сессия 2: файл не на цепочке — шаг «правка вне программы».
    let opened = await open()
    m = opened.model
    expect(opened.external).toBe(true)
    expect(times(m, 1)[1]).toBeCloseTo(before[1]! + 30, 6)
    expect(m.historySteps.at(-1)!.kind).toBe('external')

    // Правки после: значение точки сдвинутого голоса — и жест F-0132 на другом голосе: форма первой точки,
    // время за концом файла (movePointCrossing первой точки).
    m.edit(() => m.setPointFields(1, 2, { volL: 0.5 }), 'point-edit')
    publish(m)
    ;({ model: m } = await writeThrough(m))
    m.edit(() => { m.movePointCrossing(0, 0, 49506) }, 'point-edit')
    publish(m)
    ;({ model: m } = await writeThrough(m))
    // Как сессия s9ot T-05: сразу после записи — откат на шаг в той же сессии и новая правка того же голоса — его
    // точки, которой не касается больше ни один шаг (у T-05 так легла порча голоса 22).
    m.undo()
    publish(m)
    ;({ model: m } = await writeThrough(m))
    m.edit(() => m.setPointFields(0, 2, { volR: 0.4 }), 'point-edit')
    publish(m)
    ;({ model: m } = await writeThrough(m))
    m.edit(() => m.setPointFields(0, 0, { volR: 0.55 }), 'point-edit')
    publish(m)
    ;({ model: m } = await writeThrough(m))

    // Сессия 3: повторное открытие — файл на цепочке (без нового шага).
    opened = await open()
    m = opened.model
    const reopenedAsExternal = opened.external

    // Ctrl+Z до базы, запись-сквозь после каждого нажатия.
    let refusals = 0
    while (m.canUndo) {
      m.undo()
      const r = await writeThrough(m)
      m = r.model
      if (r.refused) refusals += 1
    }
    // Сводно, чтобы красный показывал всю картину: повторное открытие — без «записи мимо журнала», ни одного
    // отказа записи на пути отката, итог — база байт в байт.
    expect({ reopenedAsExternal, refusals, atBaseBytes: xml === BASE }).toEqual({ reopenedAsExternal: false, refusals: 0, atBaseBytes: true })
  }, EXE_TEST_TIMEOUT_MS)
})
