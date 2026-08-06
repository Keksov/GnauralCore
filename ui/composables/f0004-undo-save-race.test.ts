// F-0004 (undo-save-race, USR1.1): перезагрузка НАШЕГО ЖЕ сохранения, прилетевшая после того как
// отмена сдвинула курсор, не имеет права пересобирать модель на дампе.
//
// Механизм (измерен probe-f0004-mirror, подтверждается этим репро): сторож JF7.4 держит модель,
// только если дамп отстал ПО ШАГАМ (lastStepId !== postSaveStep). Отмены список шагов не меняют —
// только курсор — поэтому перезагрузка проходит сторож и уходит в post-save REBASE: текущее
// состояние становится дампом (снятым ДО отмены), курсор остаётся сдвинутым. В UI это «строка на
// шаг позади», плавающее по темпу; здесь гонка ДЕТЕРМИНИРОВАНА парковкой сохранения (holdSave —
// приём из auto-file-write.test.ts, тот же singleton-харнесс: реальный стор, реальная модель,
// fetch подменён).
//
// Замок написан ДО починки и обязан падать (дисциплина PEC-D4). Он же проверяет самолечение
// (USR-D4): удержав модель, следующая автозапись обязана довезти ТЕКУЩЕЕ состояние до файла.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/f0004-undo-save-race.gnaural'

/** Та же проводная форма, что в auto-file-write: два голоса по два сегмента (3 точки на голос). */
function scheduleFixture(v0p1Base: number): unknown {
  const segment = (id: number, index: number, startSec: number, endSec: number, over: Record<string, number> = {}): unknown => ({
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
    totalDurationSec: 60,
    entryCount: 2,
    entries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'undo-save-race repro',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      // JF7.6: настоящий дамп ЗАВОРАЧИВАЕТСЯ — последний сегмент кончается значениями первой точки.
      voice(0, 'alpha', [
        segment(0, 0, 0, 30, { baseFreqEnd: v0p1Base }),
        segment(0, 1, 30, 60, { baseFreqStart: v0p1Base, beatFreqHalfEnd: 5 }),
      ]),
      voice(1, 'beta', [segment(1, 0, 0, 30), segment(1, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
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
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="200" beatfreq="12" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
    <voice>
        <id>1</id>
        <description>beta</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="210" beatfreq="12" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="210" beatfreq="14" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

let scheduleJson: unknown = scheduleFixture(200)
let mtime = 1000
const savedBodies: { content: string; expectedModifiedAtMs: number }[] = []

// Парковка сохранения: запрос уходит, но ответ не возвращается, пока тест не отпустит. Ровно окно,
// в котором в UI живёт гонка — только здесь оно любой ширины.
let holdSave = false
let releaseHeld: (() => void) | null = null
const releaseSave = (): void => { holdSave = false; releaseHeld?.(); releaseHeld = null }

const originalFetch = globalThis.fetch
const originalInfo = console.info

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст (JF7.8) */ }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(init?.body ?? '{}') as { path?: string; content: string; expectedModifiedAtMs: number }
      // Реестр модулей у bun ОБЩИЙ на прогон: синглтон дорожек один на все файлы, и хвостовой
      // дебаунс-таймер соседнего харнесса может выстрелить сюда сохранением ЧУЖОГО файла. Такое
      // сохранение подтверждаем, но не учитываем и «на диск» не кладём — иначе оно двигает
      // scheduleJson и счётчики, и тест падает при совместном прогоне, оставаясь зелёным соло.
      if (req.path === FILE) {
        savedBodies.push(req)
        // Стаб ведёт себя как ФАЙЛ: что записали, то schedule-эндпоинт и отдаст (второе вхождение
        // basefreq в патче — точка 1 голоса 0, см. auto-file-write).
        const written = [...req.content.matchAll(/basefreq="([\d.]+)"/g)]
        if (written.length >= 2) scheduleJson = scheduleFixture(Number(written[1]![1]))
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
    // Транспорты undo-log/project-store деградируют до «без персистентности» — как в остальных харнессах.
    throw new Error('f0004-undo-save-race.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
})

describe('F-0004: перезагрузка своего сохранения при сдвинутом отменой курсоре', () => {
  test('модель удерживается, а следующая автозапись довозит текущее состояние до файла', async () => {
    // ИЗМЕРЕНО (pair4): реестр модулей у bun ОБЩИЙ на прогон, и синглтон дорожек привязан к пинии
    // того файла, где он был создан ПЕРВЫМ (alphabetically — auto-file-write). Создать здесь новую
    // пинию значит говорить с ДРУГИМ стором: правка попадает в общую модель, а сохранение уходит с
    // чужим путём (стаб поймал path=auto-file-write.gnaural). Поэтому пинию создаём только когда
    // активной нет (соло-прогон); в сюите используем ту, за которой синглтон уже следит.
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    await nextTick()
    const baseFreq = (): number => gtracks.model.value!.schedule.voices[0]!.points[1]!.baseFreq
    // Ждём УСЛОВИЯ, не времени (урок F-0001): под нагрузкой полной сюиты фиксированные паузы
    // давали ложное падение на подготовительном шаге ещё до самой гонки.
    const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
      const deadline = Date.now() + aMs
      while (!aCond() && Date.now() < deadline) {
        await Bun.sleep(50)
        await nextTick()
      }
      await nextTick()
    }

    // --- дренаж соседей: хвостовые таймеры общего синглтона отрабатывают на нашем стабе --------
    await Bun.sleep(700)
    await nextTick()
    if (gtracks.fileConflict.value !== null) gtracks.resolveFileConflict('reload')
    await until(() => gtracks.fileConflict.value === null && !gtracks.dirty.value, 4000)
    savedBodies.length = 0
    expect(gtracks.fileConflict.value).toBeNull()

    // --- правка 1: сохранение проходит штатно, база = 111 -------------------------------------
    expect(gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 111), 'point-edit')).toBe(true)
    await until(() => savedBodies.length === 1 && !gtracks.dirty.value)
    if (gtracks.dirty.value) {
      // Диагностика межфайловой интерференции синглтона — решающие факты, не догадки.
      const m = gtracks.model.value!
      console.error('[f0004-diag] после круга 1:', JSON.stringify({
        saved: savedBodies.length,
        dirty: gtracks.dirty.value,
        steps: m.historySteps.length,
        cursor: m.historyCursor,
        sigEq: m.currentSignature === m.savedSignature,
        freq: m.schedule.voices[0]?.points[1]?.baseFreq,
        voices: m.schedule.voices.length,
        lastSavedTail: savedBodies[savedBodies.length - 1]?.content.slice(0, 200),
      }))
    }
    expect(savedBodies.length).toBe(1)
    expect(gtracks.dirty.value).toBe(false) // круг замкнулся: markSaved
    expect(baseFreq()).toBe(111)

    // --- правка 2: сохранение ПАРКУЕТСЯ, и посреди его полёта происходит отмена ----------------
    holdSave = true
    expect(gtracks.applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', 222), 'point-edit')).toBe(true)
    await until(() => savedBodies.length === 2) // дебаунс 250 мс: запрос ушёл и завис в стабе
    expect(savedBodies.length).toBe(2)

    gtracks.undoEdit() // курсор 2 -> 1; состояние снова 111
    await nextTick()
    expect(baseFreq()).toBe(111)
    expect(gtracks.model.value!.historyCursor).toBe(1)

    // --- сохранение отпущено: прилетает перезагрузка дампа-222 --------------------------------
    releaseSave()
    // Здоровый исход наблюдаем по УСЛОВИЮ: удержание модели делает её грязной относительно файла
    // (база пересажена на дамп), лечащая автозапись даёт ТРЕТЬЕ тело и гасит dirty. На дефектном
    // коде условие не наступает никогда (rebase съедает грязь), ожидание истекает — и падают
    // проверки состояния ниже, ровно с подписью T-03: дамп 222 при курсоре 1.
    await until(() => savedBodies.length === 3 && !gtracks.dirty.value)

    // ЗАМОК. Сегодня падает: post-save REBASE ставит current = дамп (222) при курсоре 1 — ровно
    // «строка на шаг позади» из T-03. Модель обязана остаться на состоянии курсора.
    expect(baseFreq()).toBe(111)
    expect(gtracks.model.value!.historyCursor).toBe(1)
    expect(gtracks.canRedo.value).toBe(true)

    // САМОЛЕЧЕНИЕ (USR-D4): файл держал 222 — автозапись обязана довезти 111, замкнув круг начисто.
    const lastBody = savedBodies[savedBodies.length - 1]!
    expect(savedBodies.length).toBe(3)
    expect(lastBody.content).toContain('basefreq="111"')
    expect(lastBody.content).not.toContain('basefreq="222"')
    expect(gtracks.dirty.value).toBe(false)
    expect(baseFreq()).toBe(111)
    expect(gtracks.model.value!.historyCursor).toBe(1)
  }, 20_000) // три круга сохранения с ожиданием условий не влезают в 5-секундный бюджет bun по умолчанию
})
