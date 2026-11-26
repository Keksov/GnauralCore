// ЗАМОК live-edit-reload LER1.1 (F-0134, LER-D1; инвариант QA-I112): перезагрузка после НАШЕЙ записи не
// трогает идущую правку — ни её содержимого, ни идентичностей точек.
//
// Механизм (триаж F-0134, пробник live-rebase-probe): автозапись правки A ушла; пока она в полёте, в форме
// «Параметры точки» у точки 100 с набирают 350 — живая правка (PCV-D18) держит открытую транзакцию и уже
// переставила точку за соседей 200 и 300. Приходит перезагрузка записи A. Сторож post-save знал только «новые
// шаги» (JF7.4) и «курсор» (F-0004) — открытая транзакция не двигает ни того, ни другого, — и ветка
// «post-save REBASE» строила новую модель по дампу (без набранного) и копировала id ПОЗИЦИОННО из модели с
// переставленной точкой: «x3@0 x5@100 x6@200 x4@300». Enter формы затем двигал точку 300 с, а правленая
// оставалась на 100 с; журнал портился, откат не возвращался к началу.
//
// LER-D1 (владелец, 2026-11-26): сторож держит модель и при открытой транзакции (живая правка поля, тяга), и
// при содержимом ≠ содержимому на момент записи (общее правило — любое изменение без шага). Строка следа ветки
// называет причину. Гонка детерминирована парковкой записи (holdSave — приём auto-file-write /
// f0004-undo-save-race: настоящий стор, настоящая модель, fetch подменён).
//
// Дисциплина общего прогона — как у np713-own-write-race: общий синглтон дорожек привязан к пинии, в которой
// его создали первым, а в полном прогоне активная пиния к этому файлу уже другая (выбор файла до синглтона не
// доходит — замок мерил чужой файл, поймано первым полным прогоном). Поэтому у замка СВОЙ экземпляр слоя
// (useGtrackLanes в своём effectScope) поверх стора активной пинии — той же, из которой saveEdits берёт стор
// для перезагрузки post-save; в конце scope остановлен.
//
// Стаб записи ведёт себя как ФАЙЛ: дамп после записи — ровно то состояние модели, из которого собран
// отправленный документ (снимок в момент запроса; запрос уходит синхронно после патча, без await между ними).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, type EffectScope } from 'vue'

import { useAudioStore } from '../stores/audio'
import type { GnauralScheduleData } from '../protocol'
import { GTrackModel, createGTrackHistory, positionalIdTransferRefusal, type GTrackSchedule } from './gtrack-model'
import { useGtrackLanes } from './use-gtrack-lanes'

type Lanes = ReturnType<typeof useGtrackLanes>
let lanesScope: EffectScope | null = null
let lanes: Lanes | null = null

const FILE = 'C:/probe/f0134-live-edit-reload.gnaural'
const A = 0 // голос правки A
const B = 1 // голос живой правки: точки 0/100/200/300/400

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

/** Записи голоса без замыкания по временам точек: база 200, 210, 220, … по порядку. */
const entriesAt = (aTimes: readonly number[], aBase: number): unknown[] =>
  aTimes.map((t, i) => entry(t, aTimes[i + 1] ?? t, aBase + 10 * i))

/** Без замыкания (cyclic=false): у каждой точки свои значения, последняя — запись длительности 0. */
function scheduleFixture(aTimesB: readonly number[] = [0, 100, 200, 300, 400]): unknown {
  const voice = (id: number, description: string, entries: unknown[]): unknown => ({
    id,
    type: 'binaural',
    typeIndex: id,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 400,
    entryCount: entries.length,
    entries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'live-edit-reload',
    totalTimeSec: 400,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    cyclic: false,
    voices: [
      voice(A, 'alpha', entriesAt([0, 200, 400], 100)),
      voice(B, 'beta', entriesAt(aTimesB, 200)),
    ],
  }
}

const DOC_XML = `<?xml version="1.0" encoding="UTF-8"?>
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

let scheduleJson: unknown = scheduleFixture()
let mtime = 5000
let saves = 0
const trail: string[] = []
let dumpOverride: ((aDump: unknown) => unknown) | null = null

let holdSave = false
let releaseHeld: (() => void) | null = null
const releaseSave = (): void => { holdSave = false; releaseHeld?.(); releaseHeld = null }

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
  // След ветки — предмет проверки (причина удержания); остальное молчит.
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ')
    if (line.includes('[journal]')) trail.push(line)
  }
  console.warn = () => { /* транспорты журнала без сервера деградируют — не предмет замка */ }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(init?.body ?? '{}') as { path?: string }
      // Общий на прогон синглтон: чужой файл подтверждаем, но «на диск» не кладём (см. f0004).
      if (req.path === FILE) {
        saves += 1
        const m = lanes?.model.value ?? null
        if (m !== null) scheduleJson = JSON.parse(JSON.stringify(m.toSchedule()))
        // LER-D2: «новый путь мимо сторожа» — файл разбирается не в то, что модель записала (разовая подмена).
        if (dumpOverride !== null) { scheduleJson = dumpOverride(scheduleJson); dumpOverride = null }
        if (holdSave) await new Promise<void>((resolve) => { releaseHeld = resolve })
      }
      mtime += 1
      return new Response(JSON.stringify({ filePath: req.path ?? FILE, changed: true, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleJson), { headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/ui-diag')) return new Response('{}', { headers: { 'content-type': 'application/json' } })
    throw new Error('f0134-live-edit-reload.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  lanesScope?.stop()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const vals = { baseFreq: 210, beatFreqHalf: 5, volL: 0.5, volR: 0.5 }

const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(50)
    await nextTick()
  }
  await nextTick()
}

/** Модель из ref развёрнута Vue — помощникам нужно только расписание. */
type HasSchedule = { readonly schedule: GTrackSchedule }
const voiceB = (m: HasSchedule) => m.schedule.voices.find((v) => v.id === B)!
const timesB = (m: HasSchedule): number[] => voiceB(m).points.map((p) => p.timeSec)
/** Время → id точки голоса B (времена в голосе различны во всех проверках). */
const idsByTime = (m: HasSchedule): Map<number, string> => new Map(voiceB(m).points.map((p) => [p.timeSec, p.id]))
/** Голос B в последнем «файле» (дамп стаба) — времена. */
const fileTimesB = (): number[] => {
  const v = (scheduleJson as { voices: { id: number; entries: { startSec: number }[] }[] }).voices.find((x) => x.id === B)!
  return v.entries.map((e) => e.startSec)
}
const reloadLine = (aFrom: number): string | undefined =>
  trail.slice(aFrom).find((l) => l.includes('post-save reload BEHIND') || l.includes('post-save REBASE'))

let gtracks: Lanes
let laneId = 0

/**
 * Правка A с запаркованной записью: запрос ушёл и висит в стабе. Возвращает отметку следа, с которой искать
 * строку перезагрузки этой записи.
 */
async function editAWithParkedSave(aBase: number): Promise<{ mark: number; savesBefore: number }> {
  const savesBefore = saves
  holdSave = true
  expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', aBase), 'point-edit')).toBe(true)
  await until(() => saves === savesBefore + 1) // дебаунс 250 мс: запрос ушёл и завис
  expect(saves).toBe(savesBefore + 1)
  return { mark: trail.length, savesBefore }
}

/** Ждём чистого круга: файл догнал модель, грязи нет. */
async function settledClean(aSaves: number): Promise<void> {
  await until(() => saves >= aSaves && !gtracks.dirty.value && gtracks.fileConflict.value === null)
}

describe('F-0134 / LER-D1: перезагрузка своей записи при открытой правке', () => {
  test('подготовка: файл загружен, соседи отработали', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)
    const typed = useAudioStore()
    lanesScope = effectScope(true)
    lanes = lanesScope.run(() => useGtrackLanes(computed(() => typed.gnauralSchedule), computed(() => typed.displayFilePath))) ?? null
    if (lanes === null) throw new Error('слой дорожек не создан')
    gtracks = lanes
    await nextTick()
    expect(typed.displayFilePath).toBe(FILE)
    await Bun.sleep(700) // хвостовые таймеры соседей отрабатывают на нашем стабе
    await nextTick()
    if (gtracks.fileConflict.value !== null) gtracks.resolveFileConflict('reload')
    await until(() => gtracks.fileConflict.value === null && !gtracks.dirty.value && gtracks.model.value !== null, 4000)
    expect(gtracks.fileConflict.value).toBeNull()
    expect(timesB(gtracks.model.value!)).toEqual([0, 100, 200, 300, 400])
    laneId = gtracks.lanes.value[0]?.id ?? 0
  })

  test('живая правка формы: модель та же, id на месте, Enter двигает правленую точку, запись довозит файл', async () => {
    const m0 = gtracks.model.value!
    const base = idsByTime(m0)
    const { mark, savesBefore } = await editAWithParkedSave(111)

    // Форма точки 100 с: набрано 350 — живая правка переставила её за 200 и 300.
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 350, ...vals }, true)).toBe(true)
    expect(timesB(m0)).toEqual([0, 200, 300, 350, 400])
    expect(gtracks.selection.value?.pointIndex).toBe(3)
    const liveIds = idsByTime(m0)
    expect(liveIds.get(350)).toBe(base.get(100)!)

    releaseSave()
    await until(() => reloadLine(mark) !== undefined)
    const line = reloadLine(mark)
    expect(line).toBeDefined()
    expect(line).toContain('post-save reload BEHIND')
    expect(line).toContain('транзакция')
    expect(gtracks.model.value).toBe(m0) // не перестроена
    expect(m0.liveEditKey).toBe('point-form') // правка продолжается
    expect(idsByTime(m0)).toEqual(liveIds) // ни один id не сдвинулся

    // Enter формы: форма адресует точку по своей цели (выделение, индекс 3).
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 3 }, { timeSec: 350, ...vals })).toBe(true)
    expect(m0.liveEditKey).toBeNull()
    expect(timesB(m0)).toEqual([0, 200, 300, 350, 400])
    const after = idsByTime(m0)
    expect(after.get(350)).toBe(base.get(100)!) // двинулась правленая точка
    for (const t of [0, 200, 300, 400]) expect(after.get(t)).toBe(base.get(t)!) // чужие на месте

    // Самолечение: следующая автозапись довозит файл = модель.
    await settledClean(savesBefore + 2)
    expect(saves).toBe(savesBefore + 2)
    expect(fileTimesB()).toEqual([0, 200, 300, 350, 400])

    // Шаг двигал точку B «из 100»: его отмена возвращает её туда же со своим id.
    expect(gtracks.undoEdit()).toBe(true)
    expect(timesB(m0)).toEqual([0, 100, 200, 300, 400])
    expect(idsByTime(m0)).toEqual(base)
    await settledClean(savesBefore + 3)
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
  }, 30_000)

  test('тяга открыта во время перезагрузки: модель та же, причина «транзакция», конец тяги довозит файл', async () => {
    const m0 = gtracks.model.value!
    const base = idsByTime(m0)
    const { mark, savesBefore } = await editAWithParkedSave(222)

    expect(gtracks.beginPointDrag({ voiceId: B, pointIndex: 1 })).toBe(true)
    gtracks.dragPoint({ voiceId: B, pointIndex: 1 }, 350, 210, 'base')
    expect(timesB(m0)).toEqual([0, 200, 300, 350, 400])
    const liveIds = idsByTime(m0)

    releaseSave()
    await until(() => reloadLine(mark) !== undefined)
    const line = reloadLine(mark)
    expect(line).toContain('post-save reload BEHIND')
    expect(line).toContain('транзакция')
    expect(gtracks.model.value).toBe(m0)
    expect(m0.inTransaction).toBe(true)
    expect(idsByTime(m0)).toEqual(liveIds)

    gtracks.endPointDrag()
    expect(m0.inTransaction).toBe(false)
    const after = idsByTime(m0)
    expect(after.get(350)).toBe(base.get(100)!)
    for (const t of [0, 200, 300, 400]) expect(after.get(t)).toBe(base.get(t)!)
    await settledClean(savesBefore + 2)
    expect(fileTimesB()).toEqual([0, 200, 300, 350, 400])

    expect(gtracks.undoEdit()).toBe(true)
    expect(idsByTime(m0)).toEqual(base)
    await settledClean(savesBefore + 3)
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
  }, 30_000)

  test('содержимое изменено в обход шага: модель та же, причина «содержимое», запись довозит изменённое', async () => {
    const m0 = gtracks.model.value!
    const { mark, savesBefore } = await editAWithParkedSave(333)
    const lastStep = m0.historySteps[m0.historySteps.length - 1]!.id // шаг правки A

    // Изменение модели без шага — как бы оно ни возникло (здесь — прямо в состояние модели).
    const raw = m0 as unknown as { current: { voices: { id: number; points: { baseFreq: number }[] }[] } }
    raw.current = {
      ...raw.current,
      voices: raw.current.voices.map((v) => v.id !== B ? v : { ...v, points: v.points.map((p, i) => i === 2 ? { ...p, baseFreq: 777 } : p) }),
    }
    expect(m0.inTransaction).toBe(false)
    expect(m0.historySteps[m0.historySteps.length - 1]!.id).toBe(lastStep) // шага нет
    expect(m0.historyCursor).toBe(m0.historySteps.length)

    releaseSave()
    await until(() => reloadLine(mark) !== undefined)
    const line = reloadLine(mark)
    expect(line).toContain('post-save reload BEHIND')
    expect(line).toContain('содержимое')
    expect(line).not.toContain('транзакция')
    expect(gtracks.model.value).toBe(m0)
    expect(voiceB(m0).points[2]!.baseFreq).toBe(777)

    await settledClean(savesBefore + 2)
    const fileB = (scheduleJson as { voices: { id: number; entries: { baseFreqStart: number }[] }[] }).voices.find((x) => x.id === B)!
    expect(fileB.entries[2]!.baseFreqStart).toBe(777)
  }, 30_000)

  // --- LER-D2: рубеж позиционного переноса на случай пути мимо сторожа -------------------------------------
  type DumpVoice = { id: number; entries: { startSec: number; endSec: number; durationSec: number }[] }
  const withVoiceB = (aDump: unknown, aMap: (aEntries: DumpVoice['entries']) => DumpVoice['entries']): unknown => {
    const d = aDump as { voices: DumpVoice[] }
    return { ...d, voices: d.voices.map((v) => v.id !== B ? v : { ...v, entries: aMap(v.entries) }) }
  }

  test('LER-D2: перестановка мимо сторожа — REBASE отказан, модель та же, строка следа с голосом и временами', async () => {
    const m0 = gtracks.model.value!
    const base = idsByTime(m0)
    // Файл разберётся в голос B на прежних местах (0/100/200/300/400), а модель записала точку 100 на 350:
    // модель после записи не двигалась (сторож LER-D1 молчит), дамп ≠ ни базе, ни текущему → ветка REBASE.
    dumpOverride = (aDump) => withVoiceB(aDump, (es) => {
      const times = [0, 100, 200, 300, 400]
      return es.map((e, i) => ({ ...e, startSec: times[i]!, endSec: times[i + 1] ?? times[i]!, durationSec: (times[i + 1] ?? times[i]!) - times[i]! }))
    })
    const mark = trail.length
    const savesBefore = saves
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 350, ...vals })).toBe(true)
    expect(timesB(m0)).toEqual([0, 200, 300, 350, 400])
    await until(() => reloadLine(mark) !== undefined)
    const line = reloadLine(mark)
    expect(line).toContain('post-save REBASE REFUSED')
    expect(line).toContain(`voiceId=${B} index=2 previousSec=300 rebuiltSec=200 nearerSec=200`)
    expect(gtracks.model.value).toBe(m0)
    const after = idsByTime(m0)
    expect(after.get(350)).toBe(base.get(100)!)
    for (const t of [0, 200, 300, 400]) expect(after.get(t)).toBe(base.get(t)!)

    // Удержание лечится как ветка BEHIND: база на дамп, следующая запись довозит модель.
    await settledClean(savesBefore + 2)
    expect(fileTimesB()).toEqual([0, 200, 300, 350, 400])
    expect(gtracks.undoEdit()).toBe(true)
    expect(idsByTime(m0)).toEqual(base)
    await settledClean(savesBefore + 3)
    expect(fileTimesB()).toEqual([0, 100, 200, 300, 400])
  }, 30_000)

  test('LER-D2: дрейф формата — REBASE как прежде, id перенесены позиционно', async () => {
    const m0 = gtracks.model.value!
    const ids = voiceB(m0).points.map((p) => p.id)
    const drift = (t: number): number => (t > 0 && t < 400 ? t + 0.001 : t)
    dumpOverride = (aDump) => withVoiceB(aDump, (es) => es.map((e) => ({ ...e, startSec: drift(e.startSec), endSec: drift(e.endSec), durationSec: drift(e.endSec) - drift(e.startSec) })))
    const mark = trail.length
    expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', 444), 'point-edit')).toBe(true)
    await until(() => reloadLine(mark) !== undefined)
    const line = reloadLine(mark)
    expect(line).toContain('post-save REBASE — new model on the dump')
    const m1 = gtracks.model.value!
    expect(m1).not.toBe(m0)
    expect(timesB(m1)).toEqual([0, 100.001, 200.001, 300.001, 400])
    expect(voiceB(m1).points.map((p) => p.id)).toEqual(ids)
    expect(gtracks.dirty.value).toBe(false)
  }, 30_000)

  // --- LER-D3: вторая замена модели — полная перестройка — и якорь формы ------------------------------------
  /** Внешняя версия файла: голос A с базой 999 у точки 1, голос B — на заданных временах. */
  const externalVersion = (aTimesB?: readonly number[]): unknown => {
    const d = JSON.parse(JSON.stringify(scheduleJson)) as { voices: { id: number; entries: { baseFreqStart: number; baseFreqEnd: number }[] }[] }
    const a = d.voices.find((v) => v.id === A)!
    a.entries[0]!.baseFreqEnd = 999
    a.entries[1]!.baseFreqStart = 999
    if (aTimesB === undefined) return d
    return withVoiceB(d, (es) => es.map((e, i) => ({ ...e, startSec: aTimesB[i]!, endSec: aTimesB[i + 1] ?? aTimesB[i]!, durationSec: (aTimesB[i + 1] ?? aTimesB[i]!) - aTimesB[i]! })))
  }
  const externalReload = async (): Promise<void> => {
    const audio = useAudioStore() as unknown as Record<string, unknown>
    await (audio.loadGnauralSchedule as (p: string, f: boolean, s: string) => Promise<void>)(FILE, true, 'ws-watcher')
    await nextTick()
  }

  test('LER-D3: внешняя правка того же файла во время ввода — HELD, модель та же, Enter двигает правленую точку', async () => {
    const m0 = gtracks.model.value!
    expect(gtracks.dirty.value).toBe(false)
    const ids = voiceB(m0).points.map((p) => p.id)
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 350, ...vals }, true)).toBe(true)
    expect(timesB(m0)).toEqual([0, 200.001, 300.001, 350, 400])
    expect(gtracks.dirty.value).toBe(false) // живая правка грязь не пересчитывает — до своего конца

    const mark = trail.length
    scheduleJson = externalVersion()
    await externalReload()
    expect(trail.slice(mark).some((l) => l.includes('buildModel: HELD') && l.includes('inTxn=true'))).toBe(true)
    expect(gtracks.fileConflict.value).not.toBeNull()
    expect(gtracks.model.value).toBe(m0)
    expect(m0.liveEditKey).toBe('point-form')

    // Enter формы — по её цели (индекс 3): шаг двигает ту точку, с которой начался ввод.
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 3 }, { timeSec: 350, ...vals })).toBe(true)
    expect(voiceB(m0).points.map((p) => p.id)).toEqual([ids[0], ids[2], ids[3], ids[1], ids[4]])
    expect(timesB(m0)).toEqual([0, 200.001, 300.001, 350, 400])

    // «Оставить моё»: запись кладёт модель поверх внешней версии.
    const savesBefore = saves
    gtracks.resolveFileConflict('keepMine')
    await settledClean(savesBefore + 1)
    expect(fileTimesB()).toEqual([0, 200.001, 300.001, 350, 400])
  }, 30_000)

  test('LER-D3: принятая внешняя версия при открытой правке — правка отменена на старой модели, новая без неё', async () => {
    const m0 = gtracks.model.value!
    const before = timesB(m0)
    gtracks.selectPoint(laneId, { voiceId: B, pointIndex: 1 })
    expect(gtracks.applyPointEdit({ voiceId: B, pointIndex: 1 }, { timeSec: 380, ...vals }, true)).toBe(true)
    scheduleJson = externalVersion([0, 100, 200, 300, 400])
    await externalReload()
    expect(gtracks.fileConflict.value).not.toBeNull()
    // Выбор «перечитать» пришёл, пока поле ещё держит правку (фокус не ушёл).
    expect(m0.liveEditKey).toBe('point-form')
    const mark = trail.length
    gtracks.resolveFileConflict('reload')
    await nextTick()
    expect(trail.slice(mark).some((l) => l.includes('model replaced with an open edit — cancelled on the old model (LER-D3)'))).toBe(true)
    expect(m0.inTransaction).toBe(false) // транзакция старой модели не висит
    expect(timesB(m0)).toEqual(before) // и набранное с неё снято
    const m1 = gtracks.model.value!
    expect(m1).not.toBe(m0)
    expect(m1.inTransaction).toBe(false)
    expect(timesB(m1)).toEqual([0, 100, 200, 300, 400])
    expect(gtracks.dirty.value).toBe(false)
  }, 30_000)
})

describe('LER-D2: positionalIdTransferRefusal / adoptPointIdsFrom', () => {
  const model = (aTimesB?: readonly number[]): GTrackModel =>
    new GTrackModel(scheduleFixture(aTimesB) as GnauralScheduleData, [], createGTrackHistory())
  const idsOf = (m: GTrackModel, aVoice: number): string[] => m.schedule.voices.find((v) => v.id === aVoice)!.points.map((p) => p.id)
  const at = (aTimes: readonly number[]) => aTimes.map((timeSec) => ({ timeSec }))

  test('чистая функция: дрейф и равные времена — перенос; перестановка — первая пара, ближе к соседу', () => {
    expect(positionalIdTransferRefusal(at([0, 100, 200]), at([0, 100.001, 199.999]))).toBeNull()
    expect(positionalIdTransferRefusal(at([0, 0, 100, 100, 200]), at([0, 0, 100, 100, 200]))).toBeNull()
    expect(positionalIdTransferRefusal(at([0, 0, 100, 100, 200]), at([0, 0, 100.001, 100, 200]))).toBeNull()
    // Сценарий пробника триажа: живая правка поставила 100 на 350, дамп вернул её на 100.
    expect(positionalIdTransferRefusal(at([0, 200, 300, 350, 400]), at([0, 100, 200, 300, 400])))
      .toEqual({ index: 2, previousSec: 300, rebuiltSec: 200, nearerSec: 200 })
    // Ровно посередине между парой и соседом — законно (равные расстояния проходят).
    expect(positionalIdTransferRefusal(at([0, 100, 200]), at([0, 150, 200]))).toBeNull()
  })

  test('перестановка: отказ с голосом и временами, ни один id не перенесён ни в одном голосе', () => {
    const prev = model()
    prev.edit(() => prev.movePointCrossing(B, 1, 350), 'point-edit')
    expect(timesB(prev)).toEqual([0, 200, 300, 350, 400])
    const rebuilt = model()
    const freshA = idsOf(rebuilt, A)
    const freshB = idsOf(rebuilt, B)
    expect(rebuilt.adoptPointIdsFrom(prev.schedule, prev.serialCountersSnapshot()))
      .toEqual({ voiceId: B, index: 2, previousSec: 300, rebuiltSec: 200, nearerSec: 200 })
    expect(idsOf(rebuilt, A)).toEqual(freshA) // голос A прошёл бы — но всё или ничего
    expect(idsOf(rebuilt, B)).toEqual(freshB)
    expect(idsOf(rebuilt, A)).not.toEqual(idsOf(prev, A))
  })

  test('дрейф формата: id перенесены позиционно, как прежде', () => {
    const prev = model()
    const rebuilt = model([0, 100.001, 200.001, 300.001, 400])
    expect(rebuilt.adoptPointIdsFrom(prev.schedule, prev.serialCountersSnapshot())).toBeNull()
    expect(idsOf(rebuilt, A)).toEqual(idsOf(prev, A))
    expect(idsOf(rebuilt, B)).toEqual(idsOf(prev, B))
  })

  test('равные времена: перенос', () => {
    const prev = model([0, 0, 100, 100, 200])
    const rebuilt = model([0, 0, 100, 100, 200])
    expect(rebuilt.adoptPointIdsFrom(prev.schedule)).toBeNull()
    expect(idsOf(rebuilt, B)).toEqual(idsOf(prev, B))
  })
})
