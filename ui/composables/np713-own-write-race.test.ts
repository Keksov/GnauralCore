// ЗАМОК NP7.13 — СОБСТВЕННАЯ ЗАПИСЬ НЕ ВЫГЛЯДИТ ВНЕШНЕЙ ПРАВКОЙ, при любом порядке прихода ответа
// на запись и уведомления сервера о смене файла.
//
// Владелец, дословно: «добавил две точки во второй голос. После этого получил сообщение: Файл
// изменён снаружи … Хотя никто не трогал этот файл». След его сессии (ui-diag, экземпляр 0hgc):
// `auto-write fires steps=59` — и ни строки `file written` (нумерация сквозная, дыры нет), файл на
// диске при этом получил состояние шага 59 (наблюдатель сервера увидел новый mtime, перестройка
// нашла «dump equals the EDITED state»), а следующая запись упёрлась в
// `mtime разошёлся … expected=<mtime шага 58> actual=<mtime шага 59>`.
//
// МЕХАНИЗМ (use-gtrack-lanes.ts, до починки). Два детектора внешней правки держались на ОТВЕТЕ на
// запись, а не на том, что лежит на диске:
//   * saveEdits сдвигал базу mtime (`lastKnownFileMtime`) ТОЛЬКО из успешного ответа. Запись,
//     дошедшая до диска, чей ответ потерян (обрыв после того, как сервер уже переименовал файл;
//     повтор POST — прозрачный у браузера или наш resilientFetch — получает 409, потому что первый
//     экземпляр уже сдвинул mtime), бросала исключение МИМО следа, база оставалась от прошлой записи,
//     и следующая запись объявляла СВОЮ ЖЕ запись внешней. Это случай владельца.
//   * buildModel считал перезагрузку «своей» только по флагу post-save, а флаг взводился ПОСЛЕ ответа.
//     Уведомление, обогнавшее ответ, при модели, ушедшей вперёд, уходило в HELD — тот же диалог.
//
// ЧТО ЗДЕСЬ ЗАПИРАЕТСЯ. Порядок задаётся ЯВНО: запрос записи паркуется в стабе ПОСЛЕ того, как
// «сервер» уже положил файл, уведомление — это вызов той же перезагрузки, что делает обработчик
// `audio_schedule_changed` (loadGnauralSchedule(…, true, 'ws-watcher')), а ответ либо отпускается,
// либо теряется (сетевой обрыв → повтор → 409 — ровно то, что сделал бы живой повтор). Своя запись —
// в четырёх порядках «ответ/уведомление» и в двух передачах судьбы потерянной записи следующему
// контакту (диск не ответил сразу); настоящая внешняя правка — в четырёх сценах, и три из них зелёные
// и на коде до починки: чинить первое, ослабив второе, нельзя. Четвёртая (первая запись после
// открытия с потерянным ответом) до починки молча затирала чужую версию — дыра того же семейства.
//
// Стаб ведёт себя как ФАЙЛ: GET редактора отдаёт последнее записанное содержимое и его mtime, POST
// с чужим mtime получает 409, дамп расписания — то, что записано. Гонка детерминирована: никаких
// «подождать, пока само совпадёт», только условия.
//
// Дисциплина общего прогона (bun делит реестр модулей между файлами). Общий синглтон дорожек
// (useSharedGtrackLanes) здесь НЕ ТРОГАЕТСЯ вовсе: он привязан к пинии, в которой его создали первым,
// а в полном прогоне активная пиния к этому файлу уже другая (её пересоздают np14/np41/np55/np56/…) —
// выбор файла в активном сторе до синглтона просто не доходил, и замок мерил чужой файл (поймано на
// первом полном прогоне). Поэтому у замка СВОЙ экземпляр слоя (useGtrackLanes в своём effectScope)
// поверх стора активной пинии — той же, из которой saveEdits берёт стор для перезагрузки post-save.
// Pinia создаётся, только если активной нет; свой файл; стаб считает только свой путь; в конце
// экземпляр оставлен в покое (не грязный, без висящих записей) и его scope остановлен.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, type EffectScope } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/np713-own-write-race.gnaural'

/** Проводная форма та же, что в auto-file-write / f0005: два голоса по два сегмента. */
function scheduleFixture(v0p1Base: number, description = 'np713 own-write race'): unknown {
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
  const voice = (id: number, name: string, entries: unknown[]): unknown => ({
    id,
    type: 'binaural',
    typeIndex: id,
    description: name,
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
    description,
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      // JF7.6: настоящий дамп заворачивается — последний сегмент кончается значениями первой точки.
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

// ── «Диск» ────────────────────────────────────────────────────────────────────────────────────
const disk = { content: DOC_XML, mtime: 1000 }
let scheduleJson: unknown = scheduleFixture(200)
/** Второе вхождение basefreq в документе — точка 1 голоса 0 (так же читают auto-file-write/f0005). */
const v0p1Of = (aXml: string): number => Number([...aXml.matchAll(/basefreq="([\d.]+)"/g)][1]?.[1] ?? NaN)

/** Как отвечает ближайший POST, который «сервер» ПРИМЕТ (запись легла на диск):
 *  normal — ответ сразу; hold — ответ паркуется до releaseAnswer(); lose — ответ теряется (обрыв);
 *  hold-lose — паркуется, а после releaseAnswer() теряется; lose-silent — теряется, и вслед за ним
 *  диск молчит (GET редактора обрывается, пока не кончатся повторы resilientFetch): сверка сразу после
 *  потери не может ничего выяснить. Отработав, режим возвращается в normal. */
type AnswerMode = 'normal' | 'hold' | 'lose' | 'hold-lose' | 'lose-silent'
/** Сколько ближайших GET редактора оборвать (режим lose-silent). */
let failEditorGets = 0
let answerMode: AnswerMode = 'normal'
let releaseHeld: (() => void) | null = null
let answerParked = false
const releaseAnswer = (): void => { answerParked = false; releaseHeld?.(); releaseHeld = null }

/** Тела принятых записей СВОЕГО файла и число отказов 409 — оракулы замка. */
const accepted: string[] = []
let refused409 = 0

/** Настоящая внешняя правка: другая программа переписала файл — содержимое, которого мы не писали. */
const externalWrite = (aV0p1: number): void => {
  const xml = DOC_XML.replace('<title>probe</title>', '<title>written by another program</title>')
  const at = xml.indexOf('basefreq="200"', xml.indexOf('basefreq="200"') + 1)
  disk.content = `${xml.slice(0, at)}basefreq="${aV0p1}"${xml.slice(at + 'basefreq="200"'.length)}`
  disk.mtime += 100
  scheduleJson = scheduleFixture(aV0p1, 'external edit')
}

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const originalError = console.error

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст (JF7.8) */ }
  console.warn = () => { /* resilient-request сообщает о повторе — он здесь и есть инструмент */ }
  console.error = () => { /* потерянный ответ падает в catch автозаписи — это предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(aInit?.body ?? '{}') as { path?: string; content: string; expectedModifiedAtMs: number }
      // Реестр модулей общий на прогон: хвостовой дебаунс соседа может прислать запись ЧУЖОГО файла.
      // Её подтверждаем, но не учитываем и «на диск» не кладём.
      if (req.path !== FILE) {
        return json({ filePath: req.path, changed: true, modifiedAtMs: 1, savedAt: '' })
      }
      // Оптимистичная конкуренция — как у настоящего сервера (gnaural-editor-store.saveDocument).
      if (req.expectedModifiedAtMs !== disk.mtime) {
        refused409 += 1
        return json({ error: 'The file was changed outside the editor. Reload it before saving again.' }, 409)
      }
      disk.content = req.content
      disk.mtime += 1
      // Ответ несёт mtime ЭТОЙ записи (сервер делает stat сразу после rename), а не того, что лежит
      // на диске к моменту, когда ответ отпущен: между ними может лечь чужая запись.
      const writtenMtime = disk.mtime
      scheduleJson = scheduleFixture(v0p1Of(req.content))
      accepted.push(req.content)
      const mode = answerMode
      answerMode = 'normal'
      if (mode === 'hold' || mode === 'hold-lose') {
        answerParked = true
        await new Promise<void>((aResolve) => { releaseHeld = aResolve })
      }
      if (mode === 'lose-silent') failEditorGets = 3 // CONNECT_ERROR_ATTEMPTS resilient-request
      if (mode === 'lose' || mode === 'hold-lose' || mode === 'lose-silent') throw new TypeError('Failed to fetch')
      return json({ filePath: FILE, changed: true, modifiedAtMs: writtenMtime, savedAt: '' })
    }
    if (url.includes('/api/audio/editor?')) {
      if (failEditorGets > 0) {
        failEditorGets -= 1
        throw new TypeError('Failed to fetch')
      }
      return json({ filePath: FILE, content: disk.content, modifiedAtMs: disk.mtime })
    }
    if (url.includes('/api/audio/schedule')) {
      return json(scheduleJson)
    }
    // Транспорты журнала/проекта деградируют до «без персистентности» — как в соседних харнессах.
    throw new Error('np713-own-write-race.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  lanesScope?.stop()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  console.error = originalError
})

let lanesScope: EffectScope | null = null
let lanes: ReturnType<typeof useGtrackLanes> | null = null
const gtracks = (): ReturnType<typeof useGtrackLanes> => {
  if (lanes === null) throw new Error('np713: слой дорожек ещё не поднят (тест подготовки не прошёл)')
  return lanes
}
const audio = (): Record<string, unknown> => useAudioStore() as unknown as Record<string, unknown>

/** Уведомление сервера о смене файла — ровно то, что делает обработчик `audio_schedule_changed`. */
const notifyFileChanged = async (): Promise<void> => {
  await (audio().loadGnauralSchedule as (aPath: string, aForce: boolean, aSource: string) => Promise<void>)(FILE, true, 'ws-watcher')
  await nextTick()
}

/** Ждём УСЛОВИЯ, не времени (урок F-0001). */
const until = async (aCond: () => boolean, aMs = 6000): Promise<boolean> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(25)
    await nextTick()
  }
  await nextTick()
  return aCond()
}

const edit = (aBase: number): void => {
  expect(gtracks().applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', aBase), 'point-edit')).toBe(true)
}
const modelBase = (): number => gtracks().model.value!.schedule.voices[0]!.points[1]!.baseFreq

/** Покой: не пишет, не грязна, конфликта нет, файл на диске держит то, что показывает редактор. */
const settled = (): boolean =>
  !gtracks().saving.value && !gtracks().dirty.value && gtracks().fileConflict.value === null
  && v0p1Of(disk.content) === modelBase()

/**
 * Каждый тест начинает с ПОКОЯ, даже если предыдущий упал посреди гонки: иначе один красный
 * размножается на весь файл и перестаёт говорить, какой именно порядок сломан. Висящий ответ
 * отпускается, режим стаба сбрасывается, неснятый конфликт снимается «оставить моё» — файл догоняет
 * редактор.
 */
const calm = async (): Promise<void> => {
  answerMode = 'normal'
  failEditorGets = 0
  releaseAnswer()
  await until(() => !gtracks().saving.value, 4000)
  // Упавший тест мог оставить и конфликт, и грязную модель без запланированной записи (отказ записи
  // перепланирует её только следующей правкой) — обе ветки доводятся до покоя явно.
  for (let attempt = 0; attempt < 3 && !settled(); attempt += 1) {
    if (gtracks().fileConflict.value !== null) gtracks().resolveFileConflict('keepMine')
    else if (gtracks().dirty.value && !gtracks().saving.value) await gtracks().saveEdits().catch(() => undefined)
    await until(settled, 3000)
  }
  expect(settled()).toBe(true)
  refused409 = 0
}

/** Снять конфликт настоящей внешней правки и вернуться в покой (для следующего теста). */
const resolveAndSettle = async (aChoice: 'reload' | 'keepMine'): Promise<void> => {
  // Судьба своей записи должна решиться ДО выбора: человек не нажимает кнопку диалога в те
  // миллисекунды, пока ответ ещё в пути, и замок не должен мерить этот нечеловеческий порядок.
  expect(await until(() => !gtracks().saving.value)).toBe(true)
  gtracks().resolveFileConflict(aChoice)
  expect(await until(settled)).toBe(true)
}

describe('NP7.13: своя запись не выглядит внешней правкой', () => {
  test('подготовка: свой файл, базовая запись проходит штатно и задаёт базу mtime', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const store = audio()
    store.selectedPath = FILE
    store.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'np713.gnaural' }
    await (store.loadGnauralSchedule as (aPath: string) => Promise<void>)(FILE)
    const typed = useAudioStore()
    lanesScope = effectScope(true)
    lanes = lanesScope.run(() => useGtrackLanes(computed(() => typed.gnauralSchedule), computed(() => typed.displayFilePath))) ?? null
    await nextTick()
    // Дренаж соседей: их хвостовые таймеры (журнал, автозапись общего синглтона) отрабатывают на
    // нашем стабе — чужие пути он подтверждает, не трогая «диск».
    await Bun.sleep(700)
    await nextTick()
    expect(gtracks().model.value).not.toBeNull()
    expect(typed.displayFilePath).toBe(FILE)
    expect(await until(() => gtracks().fileConflict.value === null && !gtracks().dirty.value && !gtracks().saving.value, 4000)).toBe(true)
    accepted.length = 0
    refused409 = 0

    // Первая запись после открытия: базы mtime до неё нет — поэтому замку нужна одна штатная запись
    // ДО гонки, иначе проверки ниже могли бы пройти сами собой.
    edit(111)
    expect(await until(() => accepted.length === 1 && settled())).toBe(true)
    expect(v0p1Of(disk.content)).toBe(111)
  }, 20_000)

  test('ответ ПОТЕРЯН, уведомление ПОСЛЕ — следующая правка пишется, диалога нет (случай владельца)', async () => {
    await calm()
    const before = accepted.length
    answerMode = 'lose'
    edit(131)
    // Запись легла на диск, ответ потерян, повтор получил 409 — это и есть исходная сцена.
    expect(await until(() => accepted.length === before + 1 && refused409 === 1 && !gtracks().saving.value)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(131)
    await notifyFileChanged()

    edit(132)
    expect(await until(() => v0p1Of(disk.content) === 132 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
    expect(modelBase()).toBe(132)
  }, 20_000)

  test('ответ ПОТЕРЯН, уведомление ДО него, модель ушла вперёд — диалога нет, файл догоняет модель', async () => {
    await calm()
    const before = accepted.length
    answerMode = 'hold-lose'
    edit(141)
    expect(await until(() => answerParked)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(141) // «сервер» уже положил файл, ответ ещё в пути
    edit(142) // модель уходит вперёд, пока ответа нет
    await notifyFileChanged() // уведомление о НАШЕЙ записи обгоняет ответ на неё
    expect(gtracks().fileConflict.value).toBeNull()
    releaseAnswer() // …а ответ теряется
    expect(await until(() => v0p1Of(disk.content) === 142 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
    expect(modelBase()).toBe(142)
    expect(accepted.length).toBe(before + 2)
  }, 20_000)

  test('ответ ДОШЁЛ, уведомление ДО него, модель ушла вперёд — диалога нет, файл догоняет модель', async () => {
    await calm()
    const before = accepted.length
    answerMode = 'hold'
    edit(151)
    expect(await until(() => answerParked)).toBe(true)
    edit(152)
    await notifyFileChanged()
    expect(gtracks().fileConflict.value).toBeNull()
    releaseAnswer()
    expect(await until(() => v0p1Of(disk.content) === 152 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
    expect(modelBase()).toBe(152)
    expect(accepted.length).toBe(before + 2)
  }, 20_000)

  test('ответ ДОШЁЛ, уведомление ПОСЛЕ — контроль штатного порядка', async () => {
    await calm()
    edit(161)
    expect(await until(settled)).toBe(true)
    await notifyFileChanged()
    edit(162)
    expect(await until(() => v0p1Of(disk.content) === 162 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
  }, 20_000)

  // Ответ потерян, и сверка сразу после потери ничего не выяснила (диск не ответил): судьбу записи
  // выясняет СЛЕДУЮЩИЙ контакт. Оба возможных — перезагрузка и запись — запираются по отдельности.
  test('ответ ПОТЕРЯН и диск молчал; уведомление раньше следующей записи — перезагрузка сверяет сама', async () => {
    await calm()
    answerMode = 'lose-silent'
    edit(155)
    expect(await until(() => refused409 === 1 && !gtracks().saving.value)).toBe(true)
    failEditorGets = 0 // диск снова отвечает: сверка сразу после потери (если она была) уже прошла
    expect(v0p1Of(disk.content)).toBe(155)
    // Модель уходит вперёд, и уведомление о записи 155 приходит раньше, чем дебаунс успеет записать
    // 156: дамп не совпадает ни с базой, ни с текущим — судьбу 155 решает сверка при парковке.
    edit(156)
    await notifyFileChanged()
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(() => v0p1Of(disk.content) === 156 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
  }, 20_000)

  test('ответ ПОТЕРЯН и диск молчал; следующая ЗАПИСЬ раньше уведомления — узнаёт своё, диалога нет', async () => {
    await calm()
    answerMode = 'lose-silent'
    edit(157)
    expect(await until(() => refused409 === 1 && !gtracks().saving.value)).toBe(true)
    failEditorGets = 0 // диск снова отвечает: сверка сразу после потери (если она была) уже прошла
    expect(v0p1Of(disk.content)).toBe(157)
    edit(158) // уведомления нет вовсе: судьбу прошлой записи выясняет проверка mtime этой
    expect(await until(() => v0p1Of(disk.content) === 158 || gtracks().fileConflict.value !== null)).toBe(true)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(await until(settled)).toBe(true)
  }, 20_000)

  // ── настоящая внешняя правка по-прежнему ловится ─────────────────────────────────────────────

  test('внешняя правка в покое → запись удержана, конфликт поднят', async () => {
    await calm()
    const before = accepted.length
    externalWrite(190)
    edit(171)
    expect(await until(() => gtracks().fileConflict.value !== null)).toBe(true)
    expect(accepted.length).toBe(before) // файл другой программы не перезаписан молча
    expect(v0p1Of(disk.content)).toBe(190)
    await resolveAndSettle('keepMine')
    expect(v0p1Of(disk.content)).toBe(171)
  }, 20_000)

  test('внешняя правка легла ПОВЕРХ нашей записи, пока ответ в пути → конфликт', async () => {
    await calm()
    answerMode = 'hold'
    edit(181)
    expect(await until(() => answerParked)).toBe(true)
    externalWrite(191) // другая программа перезаписала файл сразу после нас
    await notifyFileChanged()
    releaseAnswer()
    expect(await until(() => gtracks().fileConflict.value !== null)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(191) // и её версия не затёрта молча
    await resolveAndSettle('reload')
    expect(modelBase()).toBe(191)
  }, 20_000)

  test('внешняя правка после записи с ПОТЕРЯННЫМ ответом → конфликт', async () => {
    await calm()
    // База mtime известна: одна штатная запись до гонки.
    edit(184)
    expect(await until(settled)).toBe(true)
    answerMode = 'hold-lose'
    edit(185)
    expect(await until(() => answerParked)).toBe(true)
    externalWrite(195) // внешняя запись легла раньше, чем мы узнали судьбу своей
    releaseAnswer()
    expect(await until(() => !gtracks().saving.value)).toBe(true)
    edit(186)
    expect(await until(() => gtracks().fileConflict.value !== null)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(195)
    await resolveAndSettle('keepMine')
    expect(v0p1Of(disk.content)).toBe(186)
  }, 20_000)

  // Та же сцена, но ПЕРВАЯ запись после открытия файла: базы mtime ещё нет (после открытия и после
  // перечитывания она пуста и бралась только из ответа). До NP7.13 потерянный ответ оставлял её
  // пустой, и следующая запись молча затирала чужую версию — дыра того же семейства «правда о
  // диске берётся из ответа», поэтому заперта здесь же.
  test('первая запись после открытия, ответ ПОТЕРЯН, затем внешняя правка → конфликт', async () => {
    await calm()
    // «Открытие»: файл сменился снаружи, пока редактор чист, — модель перестраивается на нём и базы
    // mtime у неё нет (buildModel, полная перестройка).
    externalWrite(170)
    await notifyFileChanged()
    expect(await until(() => modelBase() === 170 && settled())).toBe(true)
    answerMode = 'hold-lose'
    edit(187)
    expect(await until(() => answerParked)).toBe(true)
    externalWrite(197)
    releaseAnswer()
    expect(await until(() => !gtracks().saving.value)).toBe(true)
    edit(188)
    expect(await until(() => gtracks().fileConflict.value !== null)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(197) // чужая версия не затёрта молча
    await resolveAndSettle('keepMine')
    expect(v0p1Of(disk.content)).toBe(188)
  }, 20_000)
})
