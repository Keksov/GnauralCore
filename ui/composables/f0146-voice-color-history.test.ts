// ЗАМОК voice-color-history VCH1.1 (F-0146; инвариант QA-I119, решения VCH-D2/VCH-D3): смена цвета голоса не
// трогает историю правок — так же, как «Без звука».
//
// Механизм (триаж F-0146): цвет голоса живёт в секции проекта `voiceState`, сервер подмешивает его в дамп, и
// клиент перечитывает расписание. GTrackVoice несёт `color` (а `muted`/`hidden` — нет), подпись модели
// сериализует голос целиком — с цветом. После mute перечитанный дамп по подписи равен базе («skip»), после
// цвета — ни базе, ни текущему: ветка «FULL REBUILD — history dropped, point ids re-minted». Новый цвет
// доезжал до экрана ТОЛЬКО через неё.
//
// VCH-D2: модель перенимает цвета из каждого дампа своего документа без шага и без перестройки, а ворота
// сравнивают содержимое без цветов (sameScheduleContent). VCH-D3: отмена и повтор шага «голосом целиком» цвет
// не меняют. Формула подписи НЕ тронута — подписи на диске не съезжают (это — замок VCH1.2).
//
// Нижняя половина — настоящий слой дорожек поверх настоящего стора (свой экземпляр useGtrackLanes в своём
// effectScope, дисциплина f0134-live-edit-reload); стаб записи ведёт себя как ФАЙЛ, стаб дампа подмешивает
// «секцию» цветов и mute, как сервер (applyVoiceStateToDump).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, type EffectScope } from 'vue'

import { useAudioStore } from '../stores/audio'
import type { GnauralScheduleData } from '../protocol'
import { GTrackModel, sameScheduleContent, voiceColorBlindSignature, type GTrackSchedule } from './gtrack-model'
import { useGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/f0146-voice-color-history.gnaural'
const A = 0 // голос правки точки
const B = 1 // голос, которому меняют цвет
const C = 2 // третий голос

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

/** Без замыкания (cyclic=false): три голоса по три точки 0/100/200, у A база точки 1 — `aBaseA1`. */
function scheduleFixture(aBaseA1 = 110): GnauralScheduleData {
  const voice = (id: number, description: string, bases: readonly number[]): unknown => ({
    id,
    type: 'binaural',
    typeIndex: 0,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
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
    voices: [voice(A, 'alpha', [100, aBaseA1, 120]), voice(B, 'beta', [200, 210, 220]), voice(C, 'gamma', [300, 310, 320])],
  } as unknown as GnauralScheduleData
}

type HasSchedule = { readonly schedule: GTrackSchedule }
const voiceOf = (m: HasSchedule, id: number) => m.schedule.voices.find((v) => v.id === id)!
const baseA1 = (m: HasSchedule): number => voiceOf(m, A).points[1]!.baseFreq
const allIds = (m: HasSchedule): string[] => m.schedule.voices.flatMap((v) => v.points.map((p) => p.id))

/** Дамп с подмешанной «секцией»: цвет и mute по голосам — как applyVoiceStateToDump на сервере. */
function withSection(aDump: GnauralScheduleData, aColors: Readonly<Record<number, string | null>>, aMuted: Readonly<Record<number, boolean>> = {}): GnauralScheduleData {
  const d = JSON.parse(JSON.stringify(aDump)) as { voices: { id: number; color: string | null; muted: boolean }[] }
  for (const v of d.voices) {
    if (v.id in aColors) v.color = aColors[v.id]!
    if (v.id in aMuted) v.muted = aMuted[v.id]!
  }
  return d as unknown as GnauralScheduleData
}

// ---------------------------------------------------------------------------------------------------------------
// Модель: перенять цвет — не шаг и не перестройка; отмена/повтор цвет не возвращают.
// ---------------------------------------------------------------------------------------------------------------

describe('VCH-D2: модель перенимает цвет голоса из дампа', () => {
  test('после правки точки: та же история, те же id, цвет новый, dirty не поднят', () => {
    const m = new GTrackModel(scheduleFixture())
    m.edit(() => m.setPointField(A, 1, 'baseFreq', 150), 'point-edit')
    m.markSaved()
    const ids = allIds(m)
    const steps = [...m.historySteps]
    expect(m.adoptVoiceColors(withSection(scheduleFixture(150), { [B]: '#123456' }))).toBe(1)
    expect(voiceOf(m, B).color).toBe('#123456')
    expect(allIds(m)).toEqual(ids)
    expect(m.historySteps).toEqual(steps)
    expect(m.historyCursor).toBe(1)
    expect(m.isDirty).toBe(false)
    // Сырые подписи различаются (формула та же — VCH-D2), содержимое — нет.
    expect(m.currentSignature).not.toBe(m.savedSignature)
    expect(sameScheduleContent(m.currentSignature, m.savedSignature)).toBe(true)
    // Тот же цвет второй раз — ничего не перекрашено.
    expect(m.adoptVoiceColors(withSection(scheduleFixture(150), { [B]: '#123456' }))).toBe(0)
  })

  test('при грязной модели грязь остаётся той же — цвет её не создаёт и не гасит', () => {
    const m = new GTrackModel(scheduleFixture())
    m.edit(() => m.setPointField(A, 1, 'baseFreq', 150), 'point-edit')
    expect(m.isDirty).toBe(true)
    m.adoptVoiceColors(withSection(scheduleFixture(110), { [B]: '#123456' }))
    expect(m.isDirty).toBe(true)
    m.undo()
    expect(baseA1(m)).toBe(110)
    expect(m.isDirty).toBe(false) // вернулись к базе: цвет «грязью» не считается
    expect(voiceOf(m, B).color).toBe('#123456')
  })

  test('Ctrl+Z после смены цвета откатывает прежнюю правку, цвет остаётся новым; Ctrl+Y возвращает правку', () => {
    const m = new GTrackModel(scheduleFixture())
    m.edit(() => m.setPointField(A, 1, 'baseFreq', 150), 'point-edit')
    m.adoptVoiceColors(withSection(scheduleFixture(150), { [A]: '#aa0000', [B]: '#123456' }))
    expect(m.undo()).toBe(true)
    expect(baseA1(m)).toBe(110)
    expect(voiceOf(m, A).color).toBe('#aa0000')
    expect(voiceOf(m, B).color).toBe('#123456')
    expect(m.redo()).toBe(true)
    expect(baseA1(m)).toBe(150)
    expect(voiceOf(m, A).color).toBe('#aa0000')
  })

  test('VCH-D3: отмена и повтор шага «голосом целиком» (имя) цвет не возвращают', () => {
    const m = new GTrackModel(withSection(scheduleFixture(), { [B]: '#111111' }))
    m.edit(() => m.setVoiceDescription(B, 'renamed'), 'voice-rename')
    const step = m.historySteps[0]!
    expect(step.voices.some((d) => 'before' in d && 'after' in d)).toBe(true) // шаг записан голосом целиком
    m.adoptVoiceColors(withSection(scheduleFixture(), { [B]: '#222222' }))
    expect(m.undo()).toBe(true)
    expect(voiceOf(m, B).description).toBe('beta')
    expect(voiceOf(m, B).color).toBe('#222222')
    expect(m.redo()).toBe(true)
    expect(voiceOf(m, B).description).toBe('renamed')
    expect(voiceOf(m, B).color).toBe('#222222')
    expect(m.isDirty).toBe(true) // имя — содержимое, цвет — нет
  })

  test('цвет, пришедший во время открытой правки, не становится шагом и не сбрасывается следующим вводом', () => {
    const m = new GTrackModel(scheduleFixture())
    m.liveEdit('field', 'point-edit', () => m.setPointField(A, 1, 'baseFreq', 140))
    m.adoptVoiceColors(withSection(scheduleFixture(), { [A]: '#aa0000' }))
    // Следующее значение поля применяется к состоянию ДО правки (PCV-D18) — с новым цветом.
    m.liveEdit('field', 'point-edit', () => m.setPointField(A, 1, 'baseFreq', 150))
    expect(voiceOf(m, A).color).toBe('#aa0000')
    expect(m.settleLiveEdit()).toBe(true)
    const step = m.historySteps[0]!
    expect(step.voices).toHaveLength(1)
    expect('points' in step.voices[0]!).toBe(true) // точечная дельта, не «голос целиком» с цветом внутри
    expect(m.undo()).toBe(true)
    expect(baseA1(m)).toBe(110)
    expect(voiceOf(m, A).color).toBe('#aa0000')
  })

  test('слепота к цвету точная: цвет внутри текста имени — содержимое, не цвет', () => {
    const named = (aName: string): string =>
      new GTrackModel(withSection((() => {
        const d = scheduleFixture() as unknown as { voices: { description: string }[] }
        d.voices[0]!.description = aName
        return d as unknown as GnauralScheduleData
      })(), { [A]: '#000001' })).currentSignature
    const a = named('x","color":"#fff')
    const b = named('x","color":"#000')
    expect(sameScheduleContent(a, b)).toBe(false)
    expect(voiceColorBlindSignature(a)).toContain('\\"color\\":\\"#fff')
    expect(voiceColorBlindSignature(a)).not.toContain('#000001')
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Слой дорожек: перечитанный дамп с новым цветом — «skip», а не «FULL REBUILD».
// ---------------------------------------------------------------------------------------------------------------

type Lanes = ReturnType<typeof useGtrackLanes>
let lanesScope: EffectScope | null = null
let lanes: Lanes | null = null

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
            <entry duration="100" basefreq="100" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="110" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="0" basefreq="120" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
        </entries>
    </voice>
    <voice>
        <id>1</id>
        <description>beta</description>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="100" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="210" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="0" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
        </entries>
    </voice>
    <voice>
        <id>2</id>
        <description>gamma</description>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="100" basefreq="300" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="100" basefreq="310" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
            <entry duration="0" basefreq="320" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
        </entries>
    </voice>
</gnaural>
`

/** «Файл» — содержимое расписания; «секция» — цвета и mute, которые сервер подмешивает в каждый дамп. */
let fileJson: GnauralScheduleData = scheduleFixture()
const sectionColors: Record<number, string | null> = {}
const sectionMuted: Record<number, boolean> = {}
let mtime = 7000
let saves = 0
const trail: string[] = []

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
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
        // Запись моделью: точки и имена — из модели; цвет секции файл не хранит (как на сервере).
        if (m !== null) fileJson = JSON.parse(JSON.stringify(m.toSchedule())) as GnauralScheduleData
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
      return new Response(JSON.stringify(withSection(fileJson, sectionColors, sectionMuted)), { headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/ui-diag')) return new Response('{}', { headers: { 'content-type': 'application/json' } })
    throw new Error('f0146-voice-color-history.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  lanesScope?.stop()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(50)
    await nextTick()
  }
  await nextTick()
}

let gtracks: Lanes

/** Перечитать расписание, как по уведомлению ws (секция поменялась → сервер шлёт schedule-changed). */
const reload = async (): Promise<void> => {
  const audio = useAudioStore() as unknown as Record<string, unknown>
  await (audio.loadGnauralSchedule as (p: string, f: boolean, s: string) => Promise<void>)(FILE, true, 'ws-watcher')
  await nextTick()
}
const settledClean = async (): Promise<void> => {
  await until(() => !gtracks.dirty.value && gtracks.fileConflict.value === null)
}
const shownColor = (aVoiceId: number): string | null | undefined => gtracks.voices.value.find((v) => v.id === aVoiceId)?.color
const since = (aMark: number, aText: string): boolean => trail.slice(aMark).some((l) => l.includes(aText))

describe('F-0146 / VCH-D2: смена цвета голоса в слое дорожек', () => {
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
    expect(gtracks.model.value).not.toBeNull()
    expect(baseA1(gtracks.model.value!)).toBe(110)
  })

  /** Правка точки 1 голоса A, её автозапись и перезагрузка своей записи — круг замкнут, грязи нет. */
  const editAndSettle = async (aBase: number): Promise<void> => {
    const savesBefore = saves
    expect(gtracks.applyEditTransaction((m) => m.setPointField(A, 1, 'baseFreq', aBase), 'point-edit')).toBe(true)
    await until(() => saves > savesBefore && !gtracks.dirty.value)
    await reload() // перезагрузка своей записи — файл = модель
    await settledClean()
    expect(baseA1(gtracks.model.value!)).toBe(aBase)
  }

  // Контроль первым: на коде ДО правки он обязан быть зелёным сам по себе, а не падать каскадом чужих проверок.
  test('контроль: mute — «skip», история цела, Ctrl+Z откатывает прежнюю правку (как сегодня)', async () => {
    await editAndSettle(140)
    const m0 = gtracks.model.value!
    const steps = m0.historySteps.length
    expect(steps).toBeGreaterThan(0)
    const mark = trail.length
    sectionMuted[B] = true
    await reload()
    expect(since(mark, 'FULL REBUILD')).toBe(false)
    expect(since(mark, 'skip — dump equals the model BASE')).toBe(true)
    expect(gtracks.model.value).toBe(m0)
    expect(m0.historySteps.length).toBe(steps)
    expect(gtracks.undoEdit()).toBe(true)
    expect(baseA1(gtracks.model.value!)).toBe(110)
    gtracks.redoEdit()
    expect(baseA1(gtracks.model.value!)).toBe(140)
    sectionMuted[B] = false
    await reload()
    await settledClean()
  })

  test('правка A 140 → 150, затем цвет B: модель та же, история та же, цвет новый — и на экране', async () => {
    await editAndSettle(150)
    const m0 = gtracks.model.value!
    const ids = allIds(m0)
    const steps = m0.historySteps.length
    const cursor = m0.historyCursor

    const mark = trail.length
    sectionColors[B] = '#123456'
    await reload()
    expect(since(mark, 'FULL REBUILD')).toBe(false)
    expect(since(mark, 'skip — dump equals the model BASE')).toBe(true)
    const m1 = gtracks.model.value!
    expect(m1).toBe(m0)
    expect(allIds(m1)).toEqual(ids)
    expect(m1.historySteps.length).toBe(steps)
    expect(m1.historyCursor).toBe(cursor)
    expect(voiceOf(m1, B).color).toBe('#123456')
    expect(shownColor(B)).toBe('#123456') // то, что рисуют дорожки (scheduleRef), а не только модель
    expect(gtracks.dirty.value).toBe(false)
  })

  test('Ctrl+Z после смены цвета откатывает правку A, цвет B остаётся новым; Ctrl+Y возвращает', async () => {
    expect(gtracks.undoEdit()).toBe(true)
    await nextTick()
    expect(baseA1(gtracks.model.value!)).toBe(140)
    expect(shownColor(B)).toBe('#123456')
    gtracks.redoEdit()
    await nextTick()
    expect(baseA1(gtracks.model.value!)).toBe(150)
    expect(shownColor(B)).toBe('#123456')
    await settledClean()
  })

  test('при грязной модели (запись ещё не ушла) цвет — тоже «skip», не HELD', async () => {
    const m0 = gtracks.model.value!
    const steps = m0.historySteps.length
    expect(gtracks.applyEditTransaction((m) => m.setPointField(C, 1, 'baseFreq', 333), 'point-edit')).toBe(true)
    expect(gtracks.dirty.value).toBe(true)
    const mark = trail.length
    sectionColors[C] = '#00ff00'
    await reload() // до дебаунса автозаписи (250 мс): своей записи в полёте нет
    expect(since(mark, 'buildModel: HELD')).toBe(false)
    expect(since(mark, 'FULL REBUILD')).toBe(false)
    expect(gtracks.fileConflict.value).toBeNull()
    expect(gtracks.model.value).toBe(m0)
    expect(m0.historySteps.length).toBe(steps + 1)
    expect(shownColor(C)).toBe('#00ff00')
    await settledClean()
    expect(voiceOf(gtracks.model.value!, C).points[1]!.baseFreq).toBe(333)
    expect(shownColor(C)).toBe('#00ff00')
  })

  test('цвет ВМЕСТЕ с внешней правкой точек при грязной модели: цвет перенят, правку решает HELD, как раньше', async () => {
    const m0 = gtracks.model.value!
    expect(gtracks.applyEditTransaction((m) => m.setPointField(C, 1, 'baseFreq', 344), 'point-edit')).toBe(true)
    const mark = trail.length
    const external = JSON.parse(JSON.stringify(fileJson)) as { voices: { id: number; entries: { baseFreqStart: number }[] }[] }
    external.voices.find((v) => v.id === B)!.entries[0]!.baseFreqStart = 299
    fileJson = external as unknown as GnauralScheduleData
    sectionColors[B] = '#654321'
    await reload()
    expect(since(mark, 'buildModel: HELD')).toBe(true)
    expect(gtracks.fileConflict.value).not.toBeNull()
    expect(gtracks.model.value).toBe(m0)
    expect(shownColor(B)).toBe('#654321')
    // «Перечитать» — внешняя версия принята полной перестройкой (содержимое, не цвет).
    gtracks.resolveFileConflict('reload')
    await nextTick()
    const m1 = gtracks.model.value!
    expect(m1).not.toBe(m0)
    expect(voiceOf(m1, B).points[0]!.baseFreq).toBe(299)
    expect(shownColor(B)).toBe('#654321')
    await settledClean()
  })
})
