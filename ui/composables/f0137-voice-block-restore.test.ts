// ЗАМОК F-0137 (voice-block-restore, VBR1.1; инвариант QA-I113): отмена удаления голоса возвращает в файл его
// ПРЕЖНИЙ блок байт в байт — все теги, их порядок, значения и отступы, в том числе незнакомые модели
// (<voice_state>, <voice_hide>, <entrycount>) и <voice_mute> (VBR-D1, слово владельца 2026-11-27).
//
// Было (триаж 2026-11-27): удалённый голос возвращался проходом 3 patchGnauralXml — блоком serializeVoiceBlock из
// модели: другой порядок тегов, без voice_state/voice_hide/entrycount и с <voice_mute>0 — голос, заглушённый в самом
// файле, после удаления с отменой снова звучал. Текста прежнего блока не было ни в модели, ни в шаге журнала.
//
// Стало: блок едет в шаге (поле fileBlock дельты remove, VBR-D2), его кладёт вызывающий из текста файла, который
// клиент знает как текущий (VBR-D3), отмена отдаёт его записи, и проход 3 вставляет прежний блок через тот же
// пообъектный патч, что проход 1 (VBR-D4).
//
// ДВЕ ЧАСТИ.
//  1. Настоящие части записи (как пробник триажа): разбор — настоящий Gnaural.exe --dump-schedule (createScheduleDumper
//     сервера), модель и журнал — GTrackModel, запись — patchGnauralXml, развилка перезагрузки после записи — та же
//     модель ИЛИ новая модель по файлу с перенесённой историей. Файлы: свой (3 голоса, у среднего voice_state,
//     voice_hide, entrycount, порядок description/id/type и voice_mute=1) и копия посева ForestMeditation (корпус
//     гитигнорен и живёт на машине владельца — без него красная строка, GNAURAL_EXE_LOCKS=skip — громкий пропуск).
//  2. Слой дорожек на настоящем useGtrackLanes (без exe): removeVoice кладёт в шаг блок текущего файла; текст
//     неизвестен — шаг без поля и строка следа; внешняя правка файла — в шаг идёт НОВЫЙ блок, а не устаревший.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'

import { BUILT_EXE_SKIP_VALUE, gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'
import { createScheduleDumper } from '../../server/schedule-dump'
import type { GnauralScheduleData, ProjectUndoLogCommit } from '../protocol'
import {
  GTrackModel,
  createGTrackHistory,
  isGTrackUndoJournal,
  isLifecycleDelta,
  scheduleContentSignature,
  type GTrackHistory,
  type GTrackUndoStep,
} from './gtrack-model'
import { GTrackXmlError, findPreparseVoiceIds, patchGnauralXml, serializeVoiceBlock } from './gtrack-xml'
import { commitToStep, stepToCommitInput } from './undo-log-adoption'
import { flushPendingProjectWritesAwaited } from './use-project'
import { useGtrackLanes } from './use-gtrack-lanes'

const HAS_EXE = gnauralExeLocksEnabled('f0137-voice-block-restore.test.ts')
const EXE_TEST_TIMEOUT_MS = 180_000

// --- общие помощники ------------------------------------------------------------------------------------------

/** Строка блока голоса в файле — от начала его строки (с отступом) до `</voice>`. Своя, не из производства: замок
 *  не должен спрашивать ответ у того же кода, который проверяет. */
const blockLineOf = (aXml: string, aVoiceId: number): string | null => {
  const idAt = aXml.search(new RegExp(`<id>\\s*${aVoiceId}\\s*</id>`))
  if (idAt < 0) return null
  const open = aXml.lastIndexOf('<voice>', idAt)
  const close = aXml.indexOf('</voice>', idAt)
  if (open < 0 || close < 0) return null
  const lineStart = aXml.lastIndexOf('\n', open) + 1
  return aXml.slice(lineStart, close + '</voice>'.length)
}

/** Шапка блока — всё, кроме того, что проход 1 переписывает из модели: записи и их счёт. */
const headerOf = (aBlock: string): string =>
  aBlock.replace(/<entries\b[^>]*>[\s\S]*?<\/entries>/, '<entries/>').replace(/<entrycount>[^<]*<\/entrycount>/, '<entrycount/>')

const sha = (aText: string): string => createHash('sha256').update(aText).digest('hex')

const lifecycleOf = (aStep: GTrackUndoStep | undefined) =>
  (aStep?.voices ?? []).filter(isLifecycleDelta)

// --- 1. настоящие части записи ----------------------------------------------------------------------------------

/** Свой файл: порядок тегов голосов — как у корпуса (description/id/type), у среднего — заглушён в самом файле. */
const OWN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<schedule>
<gnaural_version>1.0.20110606</gnaural_version>
<title>f0137</title>
<schedule_description>d</schedule_description>
<author>a</author>
<totaltime>300</totaltime>
<voicecount>3</voicecount>
<totalentrycount>9</totalentrycount>
<loops>1</loops>
<overallvolume_left>1</overallvolume_left>
<overallvolume_right>1</overallvolume_right>
<stereoswap>0</stereoswap>
<voice>
<description>v0</description>
<id>0</id>
<type>0</type>
<voice_state>1</voice_state>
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
<description>v1 muted in the file</description>
<id>1</id>
<type>0</type>
<voice_state>0</voice_state>
<voice_hide>1</voice_hide>
<voice_mute>1</voice_mute>
<voice_mono>0</voice_mono>
<entrycount>3</entrycount>
<entries>
<entry duration="150" basefreq="300" beatfreq="7" volume_left="0.25" volume_right="0.3"/>
<entry duration="50" basefreq="310" beatfreq="8" volume_left="0.35" volume_right="0.4"/>
<entry duration="100" basefreq="320" beatfreq="9" volume_left="0.45" volume_right="0.5"/>
</entries>
</voice>
<voice>
<description>v2</description>
<id>2</id>
<type>0</type>
<voice_state>1</voice_state>
<voice_hide>0</voice_hide>
<voice_mute>0</voice_mute>
<voice_mono>1</voice_mono>
<entrycount>3</entrycount>
<entries>
<entry duration="60" basefreq="400" beatfreq="2" volume_left="0.8" volume_right="0.8"/>
<entry duration="140" basefreq="410" beatfreq="3" volume_left="0.7" volume_right="0.7"/>
<entry duration="100" basefreq="420" beatfreq="4" volume_left="0.6" volume_right="0.6"/>
</entries>
</voice>
</schedule>
`

/** Посев корпуса ForestMeditation — тот, с которого сеется песочница T-05 (initial-meta.json: sha256 и байты). */
const FOREST_SEED = join(
  import.meta.dir, '..', '..', '..', 'MindWaveCore', 'uitest', 'corpus', 'gnauralcity-forest', 'files', 'ForestMeditation',
  'ForestMeditation.gnaural',
)
const FOREST_SHA256 = '4b9b5c72d516fbeeee78208ce633b888166d6477bd218fee4eff02af7ecd44f0'
const HAS_SEED = existsSync(FOREST_SEED)
const SKIP_MISSING = process.env.GNAURAL_EXE_LOCKS === BUILT_EXE_SKIP_VALUE
if (HAS_EXE && !HAS_SEED) {
  if (SKIP_MISSING) {
    console.warn(`[f0137] ПРОПУСК части ForestMeditation: посева нет (${FOREST_SEED}); GNAURAL_EXE_LOCKS=skip`)
  } else {
    test('F-0137: посев ForestMeditation на месте', () => {
      throw new Error(`посева нет: ${FOREST_SEED} — корпус uitest гитигнорен; на машине без него GNAURAL_EXE_LOCKS=skip`)
    })
  }
}

type Fork = 'same-model' | 'reload'

describe.if(HAS_EXE)('F-0137: отмена удаления голоса — прежний блок байт в байт (настоящий движок)', () => {
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'f0137-')) })
  afterAll(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }) })

  const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
  const dumper = createScheduleDumper({ gnauralExePath, gnauralCwd, projectVoiceStateMap: async () => new Map() })
  let dumpSeq = 0
  const dump = async (aXml: string): Promise<GnauralScheduleData> => {
    // Свой файл на каждый разбор: кэша разбора по пути у дампера нет, но имя-счётчик снимает и сам вопрос.
    const file = join(dir, `f0137-${dumpSeq++}.gnaural`)
    writeFileSync(file, aXml)
    const res = await dumper.dumpGnauralSchedule(file)
    if (!res.ok) throw new Error(`dump ${res.status}: ${await res.text()}`)
    return (await res.json()) as GnauralScheduleData
  }

  const historyOf = (aModel: GTrackModel): GTrackHistory => (aModel as unknown as { history: GTrackHistory }).history

  /** Файл, который держит «диск», и живая модель. */
  interface Session { xml: string; model: GTrackModel }

  const open = async (aXml: string): Promise<Session> => {
    const data = await dump(aXml)
    return { xml: aXml, model: new GTrackModel(data, findPreparseVoiceIds(aXml), createGTrackHistory()) }
  }

  /** Запись-сквозь и перезагрузка после неё — обе ветки развилки buildModel. */
  const write = async (aSession: Session, aFork: Fork): Promise<void> => {
    const m = aSession.model
    aSession.xml = patchGnauralXml(aSession.xml, m.schedule, {
      preserveVoiceIds: findPreparseVoiceIds(aSession.xml),
      restoredVoiceBlocks: m.restoredVoiceBlocks,
    })
    const data = await dump(aSession.xml)
    const sig = scheduleContentSignature(data, findPreparseVoiceIds(aSession.xml))
    if (aFork === 'same-model') {
      if (sig === m.currentSignature) m.markSaved()
      else m.rebaseSavedSignature(sig)
      return
    }
    // «post-save REBASE»: новая модель по файлу, история переносится контейнером, идентичности — позиционно.
    const rebuilt = new GTrackModel(data, findPreparseVoiceIds(aSession.xml), historyOf(m))
    const refusal = rebuilt.adoptPointIdsFrom(m.schedule, m.serialCountersSnapshot())
    expect(refusal).toBeNull()
    aSession.model = rebuilt
  }

  const removeWithBlock = (aSession: Session, aVoiceId: number, aBlock: string | null): void => {
    const m = aSession.model
    m.beginEdit('voice-remove')
    m.removeVoice(aVoiceId, [], aBlock === null ? {} : { fileBlock: aBlock })
    m.commitEdit()
  }

  /** Полный круг VBR1.1 на одном голосе. */
  const roundTrip = async (aBase: string, aVoiceId: number, aFork: Fork): Promise<void> => {
    const block = blockLineOf(aBase, aVoiceId)
    expect(block).not.toBeNull()
    const s = await open(aBase)
    // Предпосылка «места»: порядок голосов модели = порядок блоков файла (проход 3 ставит блок по модели).
    const fileOrder = [...aBase.matchAll(/<voice>[\s\S]*?<id>\s*(-?\d+)\s*<\/id>[\s\S]*?<\/voice>/g)].map((m) => Number(m[1]))
    expect(s.model.schedule.voices.map((v) => v.id)).toEqual(fileOrder)

    // Удалить → запись: блока нет, остальной файл цел.
    removeWithBlock(s, aVoiceId, block)
    const removedStep = s.model.historySteps[s.model.historyCursor - 1]
    expect(lifecycleOf(removedStep).map((d) => [d.op, d.voiceId, d.fileBlock])).toEqual([['remove', aVoiceId, block!]])
    await write(s, aFork)
    expect(blockLineOf(s.xml, aVoiceId)).toBeNull()
    const withoutVoice = s.xml

    // Отмена → запись: файл = исходник байт в байт.
    expect(s.model.undo()).toBe(true)
    await write(s, aFork)
    expect(sha(s.xml)).toBe(sha(aBase))
    expect(s.xml).toBe(aBase)

    // Повтор удаления → блок снова уходит (файл = «без голоса»); и снова отмена — снова исходник: шаг
    // переигрывается сколько угодно раз.
    expect(s.model.redo()).toBe(true)
    expect(s.model.schedule.voices.some((x) => x.id === aVoiceId)).toBe(false)
    await write(s, aFork)
    expect(s.xml).toBe(withoutVoice)
    expect(s.model.undo()).toBe(true)
    await write(s, aFork)
    expect(s.xml).toBe(aBase)

    // Правка точки возвращённого голоса → запись: шапка прежняя, записи новые. (Новый шаг отрезает хвост повтора —
    // шаг удаления уходит из истории, поэтому повтор проверен выше.)
    const v = s.model.schedule.voices.find((x) => x.id === aVoiceId)!
    const before = v.points[1]!.volL
    const target = before === 0.5 ? 0.25 : 0.5
    s.model.edit(() => s.model.setPointField(aVoiceId, 1, 'volL', target), 'point-field')
    await write(s, aFork)
    const edited = blockLineOf(s.xml, aVoiceId)!
    expect(headerOf(edited)).toBe(headerOf(block!))
    expect(edited).not.toBe(block)
    expect(edited).toContain(`volume_left="${target}"`)

    // Ctrl+Z правки → исходник снова.
    expect(s.model.undo()).toBe(true)
    await write(s, aFork)
    expect(s.xml).toBe(aBase)
  }

  test('правка точки возвращённого голоса ДО записи (хвост повтора отрезан) — шапка прежняя, записи новые', async () => {
    const s = await open(OWN_XML)
    const block = blockLineOf(OWN_XML, 1)!
    removeWithBlock(s, 1, block)
    await write(s, 'same-model')
    expect(s.model.undo()).toBe(true)
    // Без записи между отменой и правкой: шаг удаления уходит из истории, а блок обязан дожить до записи.
    s.model.edit(() => s.model.setPointField(1, 1, 'volL', 0.5), 'point-field')
    expect(s.model.historySteps.some((st) => lifecycleOf(st).length > 0)).toBe(false)
    await write(s, 'reload')
    const edited = blockLineOf(s.xml, 1)!
    expect(headerOf(edited)).toBe(headerOf(block))
    expect(edited).toContain('volume_left="0.5"')
    expect(edited).toContain('<voice_mute>1</voice_mute>')
  }, EXE_TEST_TIMEOUT_MS)

  for (const fork of ['same-model', 'reload'] as const) {
    test(`свой файл, голос 1 (voice_mute=1, voice_state/voice_hide/entrycount): ${fork}`, async () => {
      await roundTrip(OWN_XML, 1, fork)
    }, EXE_TEST_TIMEOUT_MS)
  }

  test('шаг без поля (старый журнал) — блок serializeVoiceBlock, как прежде', async () => {
    const s = await open(OWN_XML)
    removeWithBlock(s, 1, null)
    expect(lifecycleOf(s.model.historySteps[0]).map((d) => 'fileBlock' in d)).toEqual([false])
    await write(s, 'same-model')
    expect(s.model.undo()).toBe(true)
    await write(s, 'same-model')
    const voice = s.model.schedule.voices.find((x) => x.id === 1)!
    expect(blockLineOf(s.xml, 1)).toBe(serializeVoiceBlock(voice, s.model.schedule.cyclic, ''))
    expect(blockLineOf(s.xml, 1)).toContain('<voice_mute>0</voice_mute>')
  }, EXE_TEST_TIMEOUT_MS)

  test('блок с чужим <id> или без <entries> — GTrackXmlError, а не молча', async () => {
    const foreign = await open(OWN_XML)
    removeWithBlock(foreign, 1, blockLineOf(OWN_XML, 2))
    await write(foreign, 'same-model')
    expect(foreign.model.undo()).toBe(true)
    expect(() => patchGnauralXml(foreign.xml, foreign.model.schedule, {
      restoredVoiceBlocks: foreign.model.restoredVoiceBlocks,
    })).toThrow(GTrackXmlError)

    const noEntries = await open(OWN_XML)
    removeWithBlock(noEntries, 1, blockLineOf(OWN_XML, 1)!.replace(/<entries>[\s\S]*<\/entries>\n/, ''))
    await write(noEntries, 'same-model')
    expect(noEntries.model.undo()).toBe(true)
    expect(() => patchGnauralXml(noEntries.xml, noEntries.model.schedule, {
      restoredVoiceBlocks: noEntries.model.restoredVoiceBlocks,
    })).toThrow(GTrackXmlError)
  }, EXE_TEST_TIMEOUT_MS)

  test('поле переживает журнал на сервере: сериализация, чтение и отмена ЧУЖОЙ моделью после переоткрытия', async () => {
    const s = await open(OWN_XML)
    const block = blockLineOf(OWN_XML, 1)!
    removeWithBlock(s, 1, block)
    await write(s, 'same-model')
    // Шаг уходит в журнал так, как его шлёт клиент, и читается так, как его читает открытие.
    const step = s.model.historySteps[0]!
    const commit = JSON.parse(JSON.stringify({ ...stepToCommitInput(step, null), seq: 1 })) as ProjectUndoLogCommit
    const read = commitToStep(commit)!
    expect(lifecycleOf(read).map((d) => d.fileBlock)).toEqual([block])
    // Переоткрытие: новая модель по файлу без голоса, журнал усыновлён — отмена в новой сессии.
    const reopened = await open(s.xml)
    const journal = { version: 3 as const, currentSig: reopened.model.currentSignature, cursor: 1, steps: [read] }
    expect(isGTrackUndoJournal(journal)).toBe(true)
    expect(reopened.model.adoptUndoJournal(journal)).toBe(true)
    expect(reopened.model.undo()).toBe(true)
    await write(reopened, 'reload')
    expect(reopened.xml).toBe(OWN_XML)
  }, EXE_TEST_TIMEOUT_MS)

  describe.if(HAS_SEED)('копия посева ForestMeditation', () => {
    let seed = ''
    beforeAll(() => {
      seed = readFileSync(FOREST_SEED, 'utf8')
      expect(sha(seed)).toBe(FOREST_SHA256) // посев не тронут: иначе «исходник» был бы чужим
    })

    for (const voiceId of [10, 0]) {
      for (const fork of ['same-model', 'reload'] as const) {
        test(`голос ${voiceId}: удалить → запись → отмена → запись = посев байт в байт (${fork})`, async () => {
          await roundTrip(seed, voiceId, fork)
        }, EXE_TEST_TIMEOUT_MS)
      }
    }

    test('копия с <voice_mute>1 у голоса 10 — после отмены <voice_mute>1', async () => {
      const block = blockLineOf(seed, 10)!
      expect(block).toContain('<voice_mute>0</voice_mute>')
      const muted = seed.replace(block, block.replace('<voice_mute>0</voice_mute>', '<voice_mute>1</voice_mute>'))
      expect(muted).not.toBe(seed)
      const s = await open(muted)
      removeWithBlock(s, 10, blockLineOf(muted, 10))
      await write(s, 'reload')
      expect(s.model.undo()).toBe(true)
      await write(s, 'reload')
      expect(blockLineOf(s.xml, 10)).toContain('<voice_mute>1</voice_mute>')
      expect(s.xml).toBe(muted)
    }, EXE_TEST_TIMEOUT_MS)
  })
})

// --- 2. слой дорожек: откуда текст блока (VBR-D3) ------------------------------------------------------------
//
// Оснастка — свой экземпляр композабла в своём effectScope (образец np76): pinia только если активной нет, общий
// синглтон дорожек не трогается, стаб отвечает только своему файлу и подтверждает ровно принятое (QA-I66).

const FILE = 'C:/probe/f0137-voice-block-restore.gnaural'
const PROJECT_ID = 'f0137-project'

const V0 = `    <voice>
        <id>0</id>
        <type>0</type>
        <description>voice 0</description>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <entries>
            <entry duration="15" basefreq="400" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="401" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="402" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`
const V1 = `    <voice>
        <description>voice 1</description>
        <id>1</id>
        <type>0</type>
        <voice_state>0</voice_state>
        <voice_hide>1</voice_hide>
        <voice_mute>1</voice_mute>
        <voice_mono>0</voice_mono>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="15" basefreq="410" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="411" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="412" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`
const V2 = V0.replace('<id>0</id>', '<id>2</id>').replace('voice 0', 'voice 2')
  .replace('"400"', '"420"').replace('"401"', '"421"').replace('"402"', '"422"')
const docOf = (aV1: string): string => `<?xml version="1.0"?>
<gnaural>
    <voicecount>3</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${V0}
${aV1}
${V2}
</gnaural>
`
const DOC_XML = docOf(V1)

/** Дамп файла с голосами `aIds` — то, что отдала бы перезагрузка после записи. */
const scheduleFixture = (aIds: readonly number[] = [0, 1, 2]): unknown => ({
  title: 'f0137', author: 'f0137', description: 'voice block restore', totalTimeSec: 30, loopCount: 1,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: aIds.length,
  voices: aIds.map((aVoiceId) => ({
    id: aVoiceId, type: 'binaural', typeIndex: 0, description: `voice ${aVoiceId}`, hidden: false, muted: false,
    mono: false, color: null, audioFilePath: '', totalDurationSec: 30, entryCount: 3,
    entries: [0, 1, 2].map((aIndex) => ({
      startSec: Math.min(aIndex, 2) * 15, endSec: aIndex < 2 ? (aIndex + 1) * 15 : 30, durationSec: aIndex < 2 ? 15 : 0,
      baseFreqStart: 400 + aVoiceId * 10 + aIndex, baseFreqEnd: 400 + aVoiceId * 10 + Math.min(aIndex + 1, 2),
      beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
    })),
  })),
})

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
let mtime = 5000
/** Что лежит «на диске» — меняют запись клиента и «внешняя правка» теста. */
let disk = DOC_XML
/** Чтения документа редактора (GET) — по ним тест знает, что клиент успел прочитать файл. */
let editorGets = 0
/** null — отвечать; иначе GET документа отвечает этим статусом (текст неизвестен клиенту). */
let editorFailStatus: number | null = null
const infoLines: string[] = []

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  if (getActivePinia() === undefined) setActivePinia(createPinia())
  console.info = (...aArgs: unknown[]) => { infoLines.push(aArgs.map(String).join(' ')) }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string, body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const body = JSON.parse(String(aInit?.body ?? '{}')) as { path?: string, content?: string }
      if (body.path === FILE && typeof body.content === 'string') disk = body.content
      mtime += 1
      return json({ filePath: FILE, changed: true, modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/editor?')) {
      if (!decodeURIComponent(url).includes('f0137-voice-block-restore')) return json({ error: 'foreign' }, 404)
      editorGets += 1
      if (editorFailStatus !== null) return json({ error: 'probe: unavailable' }, editorFailStatus)
      return json({ filePath: FILE, content: disk, modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture())
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID, dir: 'C:/probe/projects/f0137',
        source: { path: FILE, name: 'f0137-voice-block-restore.gnaural', bytes: 900, mtimeMs: mtime, hash: 'f0137hash' },
        sourceStatus: 'ok', createdAt: '2026-12-05', updatedAt: '2026-12-05', sections: [], undoJournalBytes: null, projectBytes: 0,
      })
    }
    if (url.includes('/api/projects/shadow')) {
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'f0137hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string, commits?: unknown[] }
      return json({
        id: String(batch.id ?? PROJECT_ID), appended: (batch.commits ?? []).length, skipped: 0, rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      return json({ id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.includes('/api/projects/section')) {
      const u = new URL(url, 'http://x')
      return json({ id: u.searchParams.get('id') ?? '', name: u.searchParams.get('name') ?? '', value: null })
    }
    return json({})
  }) as typeof fetch
})

const scopes: EffectScope[] = []
afterEach(async () => {
  await flushPendingProjectWritesAwaited(2000)
  for (const scope of scopes.splice(0)) scope.stop()
  editorFailStatus = null
})
afterAll(async () => {
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (aCond: () => boolean, aWhat: string, aMs = 3000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}
const settle = (aMs = 60): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

const openHarness = async () => {
  disk = DOC_XML
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  scopes.push(scope)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  const getsBefore = editorGets
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  return { gtracks, scheduleRef, getsBefore }
}

const lastRemoveDelta = (aModel: { historySteps: readonly GTrackUndoStep[], historyCursor: number }) => {
  const d = lifecycleOf(aModel.historySteps[aModel.historyCursor - 1])
  expect(d.map((x) => [x.op, x.voiceId])).toEqual([['remove', 1]])
  return d[0]!
}

describe('F-0137 / VBR-D3: слой дорожек кладёт в шаг блок ТЕКУЩЕГО файла', () => {
  test('удаление → в шаге прежний блок; автозапись стирает его, отмена возвращает файл байт в байт', async () => {
    const h = await openHarness()
    const g = h.gtracks
    await until(() => editorGets > h.getsBefore, 'клиент прочитал документ')
    await settle()

    expect(g.removeVoice(1)).toBe(true)
    expect(lastRemoveDelta(g.model.value!).fileBlock).toBe(V1)
    await until(() => !disk.includes('<id>1</id>'), 'автозапись стёрла блок голоса 1')
    // Перезагрузка после записи: стор грузит СВОЁ расписание, а не scheduleRef оснастки, — отдаём модели дамп диска
    // сами (флаги post-save ещё взведены записью), иначе модель не узнает, что запись легла, и отмена вернёт её в
    // «чистое» состояние без автозаписи.
    await settle(150)
    h.scheduleRef.value = scheduleFixture([0, 2]) as GnauralScheduleData
    await nextTick()
    await until(() => !g.dirty.value, 'модель отметила запись удаления как сохранённую')

    g.undoEdit()
    expect(g.model.value!.restoredVoiceBlocks.get(1)).toBe(V1)
    await until(() => disk === DOC_XML, 'автозапись вернула прежний блок — файл = исходник')
    expect(sha(disk)).toBe(sha(DOC_XML))
  })

  test('текст файла неизвестен (чтение документа отказано) — шаг без поля и строка следа', async () => {
    editorFailStatus = 503
    const h = await openHarness()
    const g = h.gtracks
    await until(() => editorGets > h.getsBefore, 'клиент пытался прочитать документ')
    await settle()
    const linesBefore = infoLines.length

    expect(g.removeVoice(1)).toBe(true)
    expect('fileBlock' in lastRemoveDelta(g.model.value!)).toBe(false)
    const trail = infoLines.slice(linesBefore).filter((l) => l.includes('voice-remove') && l.includes('fileBlock'))
    expect(trail.length).toBe(1)
    expect(trail[0]).toContain('voice=1')
  })

  test('внешняя правка файла — в шаг идёт НОВЫЙ блок, а не устаревший', async () => {
    const h = await openHarness()
    const g = h.gtracks
    await until(() => editorGets > h.getsBefore, 'клиент прочитал документ')
    await settle()

    // Правка снаружи: у голоса 1 меняется только незнакомый модели тег — дамп тот же, стор отдаёт расписание заново
    // (ветка «dump equals the model BASE»). Устаревший блок здесь вернул бы <voice_hide>1 поверх чужой правки.
    const external = V1.replace('<voice_hide>1</voice_hide>', '<voice_hide>0</voice_hide>')
    disk = docOf(external)
    mtime += 1
    const getsBefore = editorGets
    h.scheduleRef.value = scheduleFixture() as GnauralScheduleData
    await nextTick()
    await until(() => editorGets > getsBefore, 'клиент перечитал документ после новой выдачи расписания')
    await settle()

    expect(g.removeVoice(1)).toBe(true)
    expect(lastRemoveDelta(g.model.value!).fileBlock).toBe(external)
  })
})
