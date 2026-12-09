// ЗАМОК live-edit-write-wait LWW1.1 (F-0136, LWW-D1..D3; инвариант QA-I114): файл получает только законченные
// значения — запись, заставшая к моменту сборки файла (после ожидания документа) открытый жест, файл не собирает.
//
// Механизм (триаж F-0136, проба zz-f0136-probe): правка A → через 250 мс автозапись, saveEdits закрыл (пустую)
// живую правку и ждёт GET документа. В это время в форме «Параметры точки» у точки 100 с голоса B набирают «150»
// по пути к «125» — живая правка (PCV-D18) держит открытую транзакцию. GET вернулся, и патч строился из модели с
// недонабранным 150: в POST уходил голос B [0,150,200,300,400] (5 из 5), Enter довозил 125 второй записью.
// Закрыть программу между ними — в файле 150, которого нет в журнале.
//
// LWW-D1 (владелец 2026-12-06, «Баг: ждать конца правки»): после ожидания документа — та же проверка «середина
// жеста», что у автозаписи до старта (LWW-D3, одна функция); запись откладывается до конца жеста, строка следа
// называет причину. LWW-D2: новую правку запись не закрывает; явный сброс закрывает лишь правку, начатую ДО него;
// операция над файлом отказывает с причиной, а не идёт на устаревшем файле.
//
// Обвязка — как у f0134-live-edit-reload: СВОЙ экземпляр слоя (useGtrackLanes в своём effectScope) поверх стора
// активной пинии; стаб записи ведёт себя как файл (дамп после записи — состояние модели, из которого собран
// отправленный документ). Гонка детерминирована парковкой GET документа (holdGet).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, type EffectScope } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useGtrackLanes } from './use-gtrack-lanes'
import { isUnwrittenEditsError } from './write-retry'

type Lanes = ReturnType<typeof useGtrackLanes>
let scope: EffectScope | null = null
let gtracks: Lanes

const FILE = 'C:/probe/f0136-live-edit-write-wait.gnaural'
const A = 0 // голос правки, которая запускает запись
const B = 1 // голос жеста, открытого за время GET: точки 0/100/200/300/400, база 200/210/…

const entry = (startSec: number, endSec: number, base: number): unknown => ({
  startSec, endSec, durationSec: endSec - startSec, baseFreqStart: base, baseFreqEnd: base,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 0.5, volLEnd: 0.5, volRStart: 0.5, volREnd: 0.5,
})
const entriesAt = (aTimes: readonly number[], aBase: number): unknown[] => aTimes.map((t, i) => entry(t, aTimes[i + 1] ?? t, aBase + 10 * i))
const voice = (id: number, description: string, entries: unknown[]): unknown => ({
  id, type: 'binaural', typeIndex: id, description, hidden: false, muted: false, mono: false, color: null,
  audioFilePath: '', totalDurationSec: 400, entryCount: entries.length, entries,
})
let scheduleJson: unknown = {
  title: 'probe', author: 'probe', description: 'f0136', totalTimeSec: 400, loopCount: 1, overallVolL: 1, overallVolR: 1,
  stereoSwap: false, voiceCount: 2, cyclic: false,
  voices: [voice(A, 'alpha', entriesAt([0, 200, 400], 100)), voice(B, 'beta', entriesAt([0, 100, 200, 300, 400], 200))],
}
let docXml = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
    <title>probe</title>
    <loops>1</loops>
    <overallvolume_left>1.0</overallvolume_left>
    <overallvolume_right>1.0</overallvolume_right>
    <stereoswap>0</stereoswap>
    <voice>
        <id>0</id>
        <description>alpha</description>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="200" basefreq="100" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="200" basefreq="110" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="0" basefreq="120" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
        </entries>
    </voice>
    <voice>
        <id>1</id>
        <description>beta</description>
        <entrycount>5</entrycount>
        <entries>
            <entry duration="100" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="210" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="230" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="0" basefreq="240" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
        </entries>
    </voice>
</gnaural>
`
let mtime = 5000
let saves = 0
const trail: string[] = []
let holdGet = false
let getParked = false
let releaseGet: (() => void) | null = null
const release = (): void => { holdGet = false; releaseGet?.(); releaseGet = null }

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

/** Атрибуты <entry> голоса B в документе (файле). */
const entriesB = (aXml: string): { duration: number; basefreq: number; beatfreq: number }[] => {
  const block = [...aXml.matchAll(/<voice>([\s\S]*?)<\/voice>/g)].map((m) => m[1]!).find((b) => /<id>1<\/id>/.test(b))!
  return [...block.matchAll(/<entry ([^>]*)\/>/g)].map((m) => {
    const attr = (aName: string): number => Number(new RegExp(`${aName}="([^"]+)"`).exec(m[1]!)![1])
    return { duration: attr('duration'), basefreq: attr('basefreq'), beatfreq: attr('beatfreq') }
  })
}
/** Времена точек голоса B в файле (время = сумма длительностей). */
const fileTimesB = (): number[] => {
  const out: number[] = []
  let t = 0
  for (const e of entriesB(docXml)) { out.push(Math.round(t * 1000) / 1000); t += e.duration }
  return out
}
const modelTimesB = (): number[] => gtracks.model.value!.schedule.voices.find((v) => v.id === B)!.points.map((p) => p.timeSec)
const deferLines = (): number => trail.filter((l) => l.includes('открылась правка, пока ждали документ — запись отложена')).length

beforeAll(() => {
  console.info = (...args: unknown[]) => { const l = args.map(String).join(' '); if (l.includes('[journal]')) trail.push(l) }
  console.warn = () => {}
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(init?.body ?? '{}') as { path?: string; content?: string }
      if (req.path === FILE) {
        saves += 1
        docXml = req.content ?? docXml
        const m = gtracks?.model.value ?? null
        if (m !== null) scheduleJson = JSON.parse(JSON.stringify(m.toSchedule()))
      }
      mtime += 1
      return new Response(JSON.stringify({ filePath: req.path ?? FILE, changed: true, modifiedAtMs: mtime }), { headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/audio/editor?')) {
      if (holdGet && url.includes(encodeURIComponent(FILE))) {
        getParked = true
        await new Promise<void>((r) => { releaseGet = r })
        getParked = false
      }
      return new Response(JSON.stringify({ filePath: FILE, content: docXml, modifiedAtMs: mtime }), { headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/audio/schedule')) return new Response(JSON.stringify(scheduleJson), { headers: { 'content-type': 'application/json' } })
    if (url.includes('/api/ui-diag')) return new Response('{}', { headers: { 'content-type': 'application/json' } })
    throw new Error('f0136 lock: network disabled')
  }) as typeof fetch
})
afterAll(() => {
  release()
  scope?.stop()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) { await Bun.sleep(25); await nextTick() }
  await nextTick()
}
const vals = { baseFreq: 210, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }
let laneId = 0
let aBase = 100

/** Правка A запускает автозапись; её GET паркуется (saveEdits уже прошёл settleLiveEdit и ждёт документ). */
async function startWriteAndParkGet(): Promise<void> {
  holdGet = true
  aBase += 1
  const base = aBase
  expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', base), 'point-edit')).toBe(true)
  await until(() => getParked)
  expect(getParked).toBe(true)
}
/** GET отпущен; дать записи все шансы уйти (дебаунс 250 мс + повторные попытки автозаписи). */
async function releaseAndWait(): Promise<void> {
  release()
  await until(() => !gtracks.saving.value)
  await Bun.sleep(800)
  await nextTick()
}
async function settleClean(): Promise<void> {
  await until(() => !gtracks.dirty.value && !gtracks.saving.value)
  expect(gtracks.dirty.value).toBe(false)
}

describe('F-0136: запись после ожидания документа не уносит открытый жест', () => {
  // Упавшая проверка (прогон «красный до») не должна валить соседей: закрыть брошенный жест и вернуть точку
  // голоса B на 100 с — каждая проверка начинается с чистой модели и файла [0,100,200,300,400].
  afterEach(async () => {
    release()
    if (gtracks === undefined || gtracks.model.value === null) return
    if (gtracks.isPointDragOpen()) gtracks.endPointDrag()
    gtracks.settleLiveEdit()
    await settleClean()
    if (modelTimesB()[1] !== 100) {
      gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
      gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 100, ...vals })
      await settleClean()
    }
  })

  test('подготовка', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'f0136-live-edit-write-wait.gnaural' }
    await (audio.loadGnauralSchedule as (p: string) => Promise<void>)(FILE)
    const typed = useAudioStore()
    scope = effectScope(true)
    gtracks = scope.run(() => useGtrackLanes(computed(() => typed.gnauralSchedule), computed(() => typed.displayFilePath)))!
    await Bun.sleep(700)
    await nextTick()
    if (gtracks.fileConflict.value !== null) gtracks.resolveFileConflict('reload')
    await until(() => gtracks.model.value !== null && !gtracks.dirty.value)
    expect(modelTimesB()).toEqual([0, 100, 200, 300, 400])
    laneId = gtracks.lanes.value[0]?.id ?? 0
  })

  test('форма «Параметры точки»: набранное «150» не уходит в файл; Enter(125) — одна запись, журнал без 150', async () => {
    await startWriteAndParkGet()
    const before = saves
    const linesBefore = deferLines()
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 150, ...vals }, true)).toBe(true) // набирают «150…»
    expect(gtracks.model.value!.liveEditKey).toBe('point-form')
    await releaseAndWait()
    // Пока правка открыта — ни одной записи, файл прежний, правка не закрыта записью (LWW-D2).
    expect(`записей при открытой правке: ${saves - before}`).toBe('записей при открытой правке: 0')
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
    expect(gtracks.model.value!.liveEditKey).toBe('point-form')
    expect(modelTimesB()).toEqual([0, 150, 200, 300, 400])
    expect(deferLines()).toBe(linesBefore + 1)
    // Enter с итоговым 125.
    const stepsBefore = gtracks.model.value!.historySteps.length
    const target = gtracks.selection.value?.pointIndex ?? 1
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: target }, { timeSec: 125, ...vals })).toBe(true)
    await settleClean()
    expect(`записей после Enter: ${saves - before}`).toBe('записей после Enter: 1')
    expect(fileTimesB()).toEqual([0, 125, 200, 300, 400])
    // Журнал: правка формы — ОДИН шаг 100 → 125; его откат возвращает 100, а не промежуточное 150.
    expect(gtracks.model.value!.historySteps.length).toBe(stepsBefore + 1)
    expect(gtracks.undoEdit()).toBe(true)
    expect(modelTimesB()).toEqual([0, 100, 200, 300, 400])
    await settleClean()
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
  }, 30_000)

  test('ячейка таблицы: набираемое значение не уходит в файл; фиксация — одна запись', async () => {
    await startWriteAndParkGet()
    const before = saves
    const linesBefore = deferLines()
    expect(gtracks.setPointValues({ voiceId: B, pointIndex: 2 }, { ...vals, baseFreq: 250 }, true)).toBe(true) // набирают «25…»
    expect(gtracks.model.value!.liveEditKey).toBe(`row:${B}:2`)
    await releaseAndWait()
    expect(`записей при открытой правке: ${saves - before}`).toBe('записей при открытой правке: 0')
    expect(entriesB(docXml)[2]!.basefreq).toBe(220)
    expect(gtracks.model.value!.liveEditKey).toBe(`row:${B}:2`)
    expect(deferLines()).toBe(linesBefore + 1)
    expect(gtracks.setPointValues({ voiceId: B, pointIndex: 2 }, { ...vals, baseFreq: 255 })).toBe(true)
    await settleClean()
    expect(`записей после фиксации: ${saves - before}`).toBe('записей после фиксации: 1')
    expect(entriesB(docXml)[2]!.basefreq).toBe(255)
  }, 30_000)

  test('тяга, начатая за время GET: середина тяги не уходит в файл; конец тяги — одна запись', async () => {
    await startWriteAndParkGet()
    const before = saves
    const linesBefore = deferLines()
    const ref = { voiceId: B, pointIndex: 3 }
    expect(gtracks.beginPointDrag(ref)).toBe(true)
    gtracks.dragPointBeat(ref, 7) // beatfreq 10 → 14 посреди жеста
    await releaseAndWait()
    expect(`записей посреди тяги: ${saves - before}`).toBe('записей посреди тяги: 0')
    expect(entriesB(docXml)[3]!.beatfreq).toBe(10)
    expect(deferLines()).toBe(linesBefore + 1)
    gtracks.dragPointBeat(ref, 8)
    gtracks.endPointDrag()
    await settleClean()
    expect(`записей после тяги: ${saves - before}`).toBe('записей после тяги: 1')
    expect(entriesB(docXml)[3]!.beatfreq).toBe(16)
  }, 30_000)

  test('операция над файлом (сброс перед «Сохранить как»): правка, открытая за время GET, — отказ с причиной, файл прежний', async () => {
    holdGet = true
    aBase += 1
    const base = aBase
    expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', base), 'point-edit')).toBe(true)
    const before = saves
    const flush = gtracks.flushPendingWritesBeforeOperation().then(() => null, (e: unknown) => e)
    await until(() => getParked)
    expect(getParked).toBe(true)
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 150, ...vals }, true)).toBe(true)
    release()
    const error = await flush
    expect(isUnwrittenEditsError(error)).toBe(true)
    expect(String((error as Error).message)).toContain('field edit is open')
    expect(saves - before).toBe(0)
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
    expect(gtracks.model.value!.liveEditKey).toBe('point-form')
    const target = gtracks.selection.value?.pointIndex ?? 1
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: target }, { timeSec: 125, ...vals })).toBe(true)
    await settleClean()
    expect(saves - before).toBe(1)
    expect(fileTimesB()).toEqual([0, 125, 200, 300, 400])
    // вернуть точку на 100 для следующих проверок
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 100, ...vals })).toBe(true)
    await settleClean()
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
  }, 30_000)

  test('контроль: правка, открытая ДО старта записи, — автозапись ждёт её конца (как сегодня)', async () => {
    const before = saves
    const postponed = (): number => trail.filter((l) => l.includes('auto-write postponed')).length
    const postponedBefore = postponed()
    // Правка A делает модель грязной и заводит автозапись (250 мс); до её срабатывания открыта правка формы.
    aBase += 1
    const base = aBase
    expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', base), 'point-edit')).toBe(true)
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 150, ...vals }, true)).toBe(true)
    await Bun.sleep(1200)
    expect(`записей, пока поле набирается: ${saves - before}`).toBe('записей, пока поле набирается: 0')
    expect(postponed()).toBeGreaterThan(postponedBefore) // таймер сработал и ждал, а не молчал
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400]) // прежнее содержимое файла (итог прошлой проверки)
    const target = gtracks.selection.value?.pointIndex ?? 1
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: target }, { timeSec: 110, ...vals })).toBe(true)
    await settleClean()
    expect(saves - before).toBe(1)
    expect(fileTimesB()).toEqual([0, 110, 200, 300, 400])
  }, 30_000)

  test('контроль: явный сброс (Ctrl+S) с открытой правкой закрывает её одним шагом и пишет (как сегодня)', async () => {
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    const before = saves
    const stepsBefore = gtracks.model.value!.historySteps.length
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 140, ...vals }, true)).toBe(true)
    expect(gtracks.model.value!.liveEditKey).toBe('point-form')
    const outcome = await gtracks.saveEdits()
    expect(outcome).toBe('saved')
    expect(gtracks.model.value!.liveEditKey).toBe(null)
    expect(fileTimesB()).toEqual([0, 140, 200, 300, 400])
    await settleClean()
    expect(saves - before).toBe(1)
    expect(gtracks.model.value!.historySteps.length).toBe(stepsBefore + 1)
  }, 30_000)
})
