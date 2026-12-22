// ЗАМОК QF1 (F-0070, решение владельца QF-D1) — ОТКАЗАВШАЯ ЗАПИСЬ ДОКУМЕНТА ПОВТОРЯЕТСЯ САМА.
//
// Находка: автозапись noname упала `EPERM` на rename временного файла поверх документа (на Windows
// rename поверх документа, открытого кем угодно, отказывает) и не повторялась 18 с: у записи не было
// таймера повтора — «a failed write retries on the next change», а следующей правки не было. Файл
// догнал редактор только при выходе. Решение владельца дословно: «молча повторять с растущей паузой
// (доли секунды → несколько секунд); если файл занят дольше нескольких секунд — плашка «Файл занят
// другой программой — правки пока не записаны, повторяю…», повторы продолжаются; после успеха
// плашка уходит.»
//
// ЧТО ЗДЕСЬ ЗАПИРАЕТСЯ — на НАСТОЯЩЕМ слое дорожек (useGtrackLanes), настоящем saveEdits и настоящем
// resilient-request, со стабом сети, который ведёт себя как ФАЙЛ (GET редактора — последнее
// записанное, POST с чужим mtime — 409), и с ФАЛЬШИВЫМИ ЧАСАМИ дебаунса и повтора (параметр
// writeRetryClock): порядок отказов задаёт очередь стаба, а время — тест, по одному таймеру за шаг.
//   * повтор состоялся без новых правок, паузы «занят» растут ровно по правилу (250 → … → 4000);
//   * правка во время ожидания «занят» НЕ заводит второго цикла и не сокращает паузу, а повтор пишет
//     ПОСЛЕДНЕЕ состояние модели; при прочем отказе правка пробует сразу (обычный дебаунс);
//   * плашка «занят» встаёт на отказе не раньше 3 с от первого, одна на серию, уходит после успеха;
//   * успешный повтор сдвигает базу mtime так же, как первая попытка (нет ложного конфликта NP7.13), а
//     настоящая внешняя правка посреди серии и 409-гонка с припаркованной перезагрузкой — конфликт, и
//     серия с плашкой при этом кончаются (под диалогом «повторяю…» не висит);
//   * сервер не отвечает: плашка «сервер не отвечает» сразу, а тост IW2.4 («повторите правку») серия
//     не поднимает ни разу — одно сообщение на серию;
//   * отказ ПОСЛЕ того, как запись легла (перезагрузка post-save), серию не заводит;
//   * выход дописывает сам и сразу, «занят» повторяет в пределах бюджета (250 + 500 + 1000 мс), дальше
//     сдаётся; операция над файлом при незаписанной правке отказывает (UnwrittenEditsError);
//   * серия, брошенная без записи (файл сменили), не исчезает молча: событие «правки не записаны»;
//   * остановка области слоя снимает ждущий повтор.
//
// Дисциплина общего прогона — как у np713-own-write-race.test.ts: общий синглтон дорожек не трогаем
// (свой экземпляр в своём effectScope), пиния создаётся, только если активной нет, свой файл, стаб
// учитывает только свой путь, слушатели канала плашки фильтруют по своему пути. Последний тест
// останавливает область слоя с незаписанной правкой — это его предмет; экземпляр после него мёртв
// (ни таймеров, ни наблюдателей), и соседям по прогону он ничего не пишет.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, type EffectScope } from 'vue'

import { FAST_CLOCK_TEST_MS, installFastClock } from '../../../HostKitCore/ui/app/fast-clock.testing'
import { AudioApiError } from '../audio-api'
import { onRequestFailure } from '../resilient-request'
import { useAudioStore } from '../stores/audio'
import { useGtrackLanes } from './use-gtrack-lanes'
import {
  EXIT_BUSY_RETRY_BUDGET_MS,
  WRITE_BUSY_NOTICE_AFTER_MS,
  describeWriteFailure,
  isUnwrittenEditsError,
  onWriteRetryEvent,
  writeRetryDelayMs,
  type WriteRetryClock,
  type WriteRetryEvent,
} from './write-retry'

const FILE = 'C:/probe/f0070-write-retry.gnaural'
const OTHER_FILE = 'C:/probe/f0070-write-retry-other.gnaural'

function scheduleFixture(v0p1Base: number, description = 'f0070 write retry'): unknown {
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

// ── Фальшивые часы: таймеры дебаунса и повтора слоя дорожек ────────────────────────────────────
interface FakeTimer { readonly id: number; readonly at: number; readonly delay: number; readonly fn: () => void }
let clockNow = 5_000_000
let timers: FakeTimer[] = []
let nextTimerId = 1
const fakeClock: WriteRetryClock = {
  now: () => clockNow,
  setTimeout: (aFn, aDelayMs) => {
    const timer: FakeTimer = { id: nextTimerId++, at: clockNow + aDelayMs, delay: aDelayMs, fn: aFn }
    timers.push(timer)
    return timer.id
  },
  clearTimeout: (aHandle) => { timers = timers.filter((aTimer) => aTimer.id !== aHandle) },
}
/** Ждущие таймеры: пауза, с которой каждый заведён. */
const pendingDelays = (): number[] => timers.map((aTimer) => aTimer.delay)
/** Перевести часы на ближайший таймер и выстрелить им. Возвращает его паузу. */
const fireNext = (): number => {
  timers.sort((aLeft, aRight) => aLeft.at - aRight.at)
  const timer = timers.shift()
  if (timer === undefined) throw new Error('f0070: ждущих таймеров нет — стрелять нечем')
  clockNow = timer.at
  timer.fn()
  return timer.delay
}

// ── «Диск» и сеть ──────────────────────────────────────────────────────────────────────────────
const disk = { content: DOC_XML, mtime: 1000 }
let scheduleJson: unknown = scheduleFixture(200)
const v0p1Of = (aXml: string): number => Number([...aXml.matchAll(/basefreq="([\d.]+)"/g)][1]?.[1] ?? NaN)

const EPERM = "EPERM: operation not permitted, rename 'C:\\probe\\.f0070-write-retry.gnaural.tmp-1f2e.gnaural' -> 'C:\\probe\\f0070-write-retry.gnaural'"
const EBUSY = "EBUSY: resource busy or locked, rename 'C:\\probe\\.f0070-write-retry.gnaural.tmp-3c4d.gnaural' -> 'C:\\probe\\f0070-write-retry.gnaural'"
interface Refusal { readonly status: number; readonly error: string }
const busy = (aError: string): Refusal => ({ status: 500, error: aError })
/** Очередь отказов POST записи своего файла: каждый POST снимает одну и отвечает ею. */
let saveRefusals: Refusal[] = []
/** Сколько ближайших GET редактора своего файла ответить 404 «документ пропал». */
let missingGets = 0
/** Сервер не слушает: GET редактора своего файла обрывается соединением. */
let serverDown = false
/** 409-гонка: другая программа пишет файл, пока наш POST в полёте; уведомление обгоняет ответ. */
let race409 = false
/** Значение точки 1 голоса 0 в теле КАЖДОГО POST своего файла — и отказавших, и принятых. */
const posted: number[] = []
let refused409 = 0
/** Ближайшая запись своего файла отвечает не раньше этого (LAD2.5: серверу не на чем работать). */
let heldSave: Promise<void> | null = null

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
/** Запросы, ещё не получившие ответа своего стаба (QF2: дождаться их в afterAll). */
let ownFetchInFlight = 0
const originalInfo = console.info
const originalWarn = console.warn
const originalError = console.error
/** Отказы resilient-request по запросам РЕДАКТОРА своего файла — свидетели тоста IW2.4. */
const editorToastReports: string[] = []
let offRequestFailure: (() => void) | null = null
/** События канала глобальной плашки по своему пути. */
const noticeEvents: WriteRetryEvent[] = []
let offWriteRetry: (() => void) | null = null

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст */ }
  console.warn = () => { /* resilient-request сообщает о повторах транспортов журнала */ }
  console.error = () => { /* отказ записи падает в catch автозаписи — он и есть предмет замка */ }
  offRequestFailure = onRequestFailure((aFailure) => {
    if (aFailure.label.startsWith('/api/audio/editor')) editorToastReports.push(`${aFailure.label}:${aFailure.reason}`)
  })
  offWriteRetry = onWriteRetryEvent((aEvent) => {
    const path = aEvent.type === 'notice' ? aEvent.notice?.path ?? null : aEvent.path
    // Снятие плашки (notice: null) пути не несёт — учитываем его, только пока своя плашка была показана.
    const lastShown = [...noticeEvents].reverse().find((aOld) => aOld.type === 'notice')
    const ownClear = path === null && lastShown?.type === 'notice' && lastShown.notice !== null
    if (path === FILE || ownClear) noticeEvents.push(aEvent)
  })
  const ownFetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    const own = url.includes(encodeURIComponent(FILE))
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(aInit?.body ?? '{}') as { path?: string; content: string; expectedModifiedAtMs: number }
      // Реестр модулей общий на прогон: чужой путь подтверждаем, на «диск» не кладём и не считаем.
      if (req.path !== FILE) return json({ filePath: req.path, changed: true, modifiedAtMs: 1, savedAt: '' })
      posted.push(v0p1Of(req.content))
      if (heldSave !== null) {
        const held = heldSave
        heldSave = null
        await held
      }
      if (race409) {
        race409 = false
        externalWrite(390)
        await useAudioStore().loadGnauralSchedule(FILE, true, 'f0070-watcher')
        refused409 += 1
        return json({ error: 'The file was changed outside the editor. Reload it before saving again.' }, 409)
      }
      const refusal = saveRefusals.shift()
      // Как настоящий сервер: отказ rename уходит 500-м с текстом Node (server.ts mapGnauralEditorError).
      if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
      if (req.expectedModifiedAtMs !== disk.mtime) {
        refused409 += 1
        return json({ error: 'The file was changed outside the editor. Reload it before saving again.' }, 409)
      }
      disk.content = req.content
      disk.mtime += 1
      scheduleJson = scheduleFixture(v0p1Of(req.content))
      return json({ filePath: FILE, changed: true, modifiedAtMs: disk.mtime, savedAt: '' })
    }
    if (url.includes('/api/audio/editor?')) {
      if (own && serverDown) throw new TypeError('Failed to fetch')
      if (own && missingGets > 0) {
        missingGets -= 1
        return json({ error: 'Gnaural file not found' }, 404)
      }
      return json({ filePath: FILE, content: disk.content, modifiedAtMs: disk.mtime })
    }
    if (url.includes('/api/audio/schedule')) return json(scheduleJson)
    // QF2 (замечание 3 критика): проекта у замка нет — и это ОТВЕТ, а не обрыв. Обрыв уходил в повторы
    // resilient-request, восстановление слоя дорожек (`restoreFromProject`) переживало этот файл и
    // дочитывало журнал из стаба СЛЕДУЮЩЕГО (`{}` → TypeError на `undoChain.refs`; замерено критиком
    // на чистом HEAD в паре со startup-project.test.ts). 404 отвечается сразу, без повторов.
    if (url.includes('/api/projects')) return json({ error: 'f0070-write-retry.test: project API absent' }, 404)
    throw new Error('f0070-write-retry.test: network disabled')
  })
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    ownFetchInFlight += 1
    try {
      return await ownFetch(aInput, aInit)
    } finally {
      ownFetchInFlight -= 1
    }
  }) as typeof fetch
})

afterAll(async () => {
  lanesScope?.stop()
  // QF2 (замечание 3 критика): свои запросы доигрывают на СВОЁМ стабе — до того, как его снимем.
  // Остановленный слой (`layerDisposed`) их ответы уже не применит; важно, чтобы они не ушли к соседу.
  await until(() => ownFetchInFlight === 0, 3000)
  offRequestFailure?.()
  offWriteRetry?.()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  console.error = originalError
})

let lanesScope: EffectScope | null = null
let lanes: ReturnType<typeof useGtrackLanes> | null = null
const gtracks = (): ReturnType<typeof useGtrackLanes> => {
  if (lanes === null) throw new Error('f0070: слой дорожек ещё не поднят (тест подготовки не прошёл)')
  return lanes
}
const store = (): Record<string, unknown> => useAudioStore() as unknown as Record<string, unknown>

/** Ждём УСЛОВИЯ, не времени (урок F-0001): настоящий цикл событий нужен только сетевому стабу. */
const until = async (aCond: () => boolean, aMs = 6000): Promise<boolean> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(10)
    await nextTick()
  }
  await nextTick()
  return aCond()
}

const edit = (aBase: number): void => {
  expect(gtracks().applyEditTransaction((m) => m.setPointField(0, 1, 'baseFreq', aBase), 'point-edit')).toBe(true)
}
const modelBase = (): number => gtracks().model.value!.schedule.voices[0]!.points[1]!.baseFreq
const idle = (): boolean => !gtracks().saving.value
/** Попытка отработала и оставила ровно один ждущий таймер (повтор). */
const waitingRetry = (aPosts: number): Promise<boolean> => until(() => posted.length === aPosts && idle() && timers.length === 1)

/** Покой: не пишет, не грязна, конфликта нет, плашки нет, таймеров нет, файл держит то же, что редактор. */
const settled = (): boolean =>
  idle() && !gtracks().dirty.value && gtracks().fileConflict.value === null
  && gtracks().writeRetryNotice.value === null && timers.length === 0 && v0p1Of(disk.content) === modelBase()

/** Каждый тест начинает с покоя, даже если предыдущий упал посреди серии. */
const calm = async (): Promise<void> => {
  saveRefusals = []
  missingGets = 0
  serverDown = false
  race409 = false
  await until(idle, 4000)
  for (let attempt = 0; attempt < 5 && !settled(); attempt += 1) {
    if (gtracks().fileConflict.value !== null) gtracks().resolveFileConflict('keepMine')
    if (timers.length > 0) fireNext()
    else if (gtracks().dirty.value && idle()) await gtracks().saveEdits().catch(() => undefined)
    await until(settled, 3000)
  }
  expect(settled()).toBe(true)
  refused409 = 0
  noticeEvents.length = 0
}

describe('QF1 (F-0070): отказавшая запись повторяется сама; плашка при затянувшейся занятости', () => {
  test('правило: вид и причина отказа, паузы до потолка, порог плашки 3 с, бюджет выхода', () => {
    expect(describeWriteFailure(new AudioApiError(500, EPERM))).toMatchObject({ kind: 'busy', cause: 'busy', code: 'EPERM' })
    expect(describeWriteFailure(new AudioApiError(500, EBUSY))).toMatchObject({ kind: 'busy', cause: 'busy', code: 'EBUSY' })
    expect(describeWriteFailure(new AudioApiError(409, 'noname.gnaural is held by another process (EPERM) — stop playback and retry')).kind).toBe('busy')
    expect(describeWriteFailure(new AudioApiError(403, 'Gnaural file is read-only (EPERM)'))).toMatchObject({ kind: 'failed', cause: 'readonly' })
    expect(describeWriteFailure(new AudioApiError(404, 'Gnaural file not found'))).toMatchObject({ kind: 'failed', cause: 'missing', code: null })
    expect(describeWriteFailure(new AudioApiError(400, 'Gnaural validation failed with exit code 3')).cause).toBe('rejected')
    expect(describeWriteFailure(new AudioApiError(409, 'The file was changed outside the editor.')).cause).toBe('conflict')
    expect(describeWriteFailure(new AudioApiError(502, 'EXPECTED ERROR in proxy')).code).toBeNull() // «код» — только из известного списка
    expect(describeWriteFailure(new TypeError('Failed to fetch')).cause).toBe('offline')
    expect(describeWriteFailure(new DOMException('Ответа нет 3000 мс', 'TimeoutError')).cause).toBe('offline')
    expect(describeWriteFailure(new TypeError("undefined is not an object (evaluating 'x.y')")).cause).toBe('internal')
    expect([1, 2, 3, 4, 5, 6, 7, 40].map((aAttempt) => writeRetryDelayMs('busy', aAttempt))).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000, 5000])
    expect([1, 2, 3, 4, 5, 6, 7].map((aAttempt) => writeRetryDelayMs('failed', aAttempt))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    expect(WRITE_BUSY_NOTICE_AFTER_MS).toBe(3000)
    expect(EXIT_BUSY_RETRY_BUDGET_MS).toBe(250 + 500 + 1000)
  })

  test('сообщение о брошенной серии не обещает журнал: при «очищать при закрытии» и после «Очистить» его нет (нит B критика)', async () => {
    for (const locale of ['ru', 'en']) {
      const messages = await Bun.file(new URL(`../i18n/${locale}.json`, import.meta.url)).json() as { audio: Record<string, string> }
      const text = messages.audio.writeRetryAbandoned ?? ''
      expect(text).toContain('{file}')
      expect(text).not.toMatch(/журнал|journal/iu)
    }
  })

  test('подготовка: свой файл, свои часы, штатная запись проходит и задаёт базу mtime', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    store().selectedPath = FILE
    store().selectedNode = { path: FILE, fileKind: 'gnaural', name: 'f0070.gnaural' }
    await (store().loadGnauralSchedule as (aPath: string) => Promise<void>)(FILE)
    const typed = useAudioStore()
    lanesScope = effectScope(true)
    lanes = lanesScope.run(() => useGtrackLanes(
      computed(() => typed.gnauralSchedule),
      computed(() => typed.displayFilePath),
      { writeRetryClock: fakeClock, publishNotices: true },
    )) ?? null
    await nextTick()
    // Дренаж соседей: их хвостовые таймеры (журнал, автозапись общего синглтона) отрабатывают на
    // нашем стабе — чужие пути он подтверждает, не трогая «диск».
    await Bun.sleep(700)
    await nextTick()
    expect(gtracks().model.value).not.toBeNull()
    expect(typed.displayFilePath).toBe(FILE)
    expect(gtracks().writeRetryNotice.value).toBeNull()

    edit(111)
    expect(pendingDelays()).toEqual([250]) // дебаунс автозаписи — на наших часах
    fireNext()
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(111)
  }, 20_000)

  test('файл занят: повторы с растущей паузой, пишется ПОСЛЕДНЕЕ состояние, плашка после порога, одна, уходит после успеха', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = [busy(EPERM), busy(EPERM), busy(EBUSY), busy(EPERM), busy(EPERM)]
    const seriesStart = clockNow

    edit(301)
    expect(fireNext()).toBe(250) // дебаунс
    expect(await waitingRetry(postsBefore + 1)).toBe(true)
    // Первый отказ: повтор заведён сам, без новой правки. Плашки ещё нет — занятость мгновенная.
    expect(pendingDelays()).toEqual([250])
    const firstFailureAt = clockNow
    expect(gtracks().writeRetryNotice.value).toBeNull()

    // Правка, пока ждём повтора «занят»: второго цикла нет, пауза не сокращена — таймер тот же, один.
    const waiting = timers[0]!
    edit(302)
    await nextTick()
    expect(timers.length).toBe(1)
    expect(timers[0]).toBe(waiting)

    // Повторы 2…5: каждый отказывает; паузы растут; плашка — только на отказе спустя ≥ 3 с от первого.
    const seen: { readonly delay: number; readonly sinceFirst: number; readonly notice: boolean }[] = []
    for (let retry = 2; retry <= 5; retry += 1) {
      fireNext()
      expect(await waitingRetry(postsBefore + retry)).toBe(true)
      seen.push({ delay: pendingDelays()[0]!, sinceFirst: clockNow - firstFailureAt, notice: gtracks().writeRetryNotice.value !== null })
    }
    expect(seen.map((aStep) => aStep.delay)).toEqual([500, 1000, 2000, 4000])
    expect(seen.map((aStep) => aStep.sinceFirst)).toEqual([250, 750, 1750, 3750])
    expect(seen.map((aStep) => aStep.notice)).toEqual([false, false, false, true])
    expect(gtracks().writeRetryNotice.value).toEqual({ kind: 'busy', cause: 'busy', path: FILE, code: 'EPERM' })
    // Первая попытка несла 301; все повторы — текущее состояние модели, 302.
    expect(posted.slice(postsBefore)).toEqual([301, 302, 302, 302, 302])
    expect(v0p1Of(disk.content)).toBe(111) // пока занят — на диске прежнее
    expect(clockNow - seriesStart).toBe(250 + 250 + 500 + 1000 + 2000)

    // Держатель отпустил: повтор через 4 с ложится, плашка уходит, таймеров нет, конфликта нет.
    expect(fireNext()).toBe(4000)
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(302)
    expect(refused409).toBe(0)
    // Канал глобальной плашки: ОДИН показ на серию и одно снятие — не по штуке на повтор.
    expect(noticeEvents.map((aEvent) => aEvent.type === 'notice' ? (aEvent.notice === null ? 'clear' : aEvent.notice.kind) : aEvent.type)).toEqual(['busy', 'clear'])

    // NP7.13: база mtime сдвинута повтором — следующая правка пишется штатно, без ложного конфликта.
    edit(303)
    expect(fireNext()).toBe(250)
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(303)
    expect(gtracks().fileConflict.value).toBeNull()
    expect(refused409).toBe(0)
  }, 30_000)

  test('настоящая внешняя правка посреди серии — конфликт; плашка и повтор уходят вместе с серией', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = [busy(EPERM), busy(EPERM), busy(EPERM), busy(EPERM), busy(EPERM)]
    edit(311)
    // Дебаунс и четыре повтора: серия дошла до плашки — ей и предстоит уйти вместе с серией.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      fireNext()
      expect(await waitingRetry(postsBefore + attempt)).toBe(true)
    }
    expect(gtracks().writeRetryNotice.value?.kind).toBe('busy')
    externalWrite(390) // другая программа записала файл, пока мы ждали повтора
    fireNext()
    expect(await until(() => gtracks().fileConflict.value !== null && idle())).toBe(true)
    expect(posted.length).toBe(postsBefore + 5) // поверх чужой версии молча не писали
    expect(v0p1Of(disk.content)).toBe(390)
    expect(gtracks().writeRetryNotice.value).toBeNull()
    expect(timers.length).toBe(0)
    gtracks().resolveFileConflict('keepMine')
    expect(fireNext()).toBe(250)
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(311)
  }, 20_000)

  test('409-гонка: внешняя запись и уведомление обгоняют ответ — конфликт, серии и плашки нет (замечание критика 2)', async () => {
    await calm()
    race409 = true
    edit(321)
    fireNext()
    expect(await until(() => gtracks().fileConflict.value !== null && idle())).toBe(true)
    await Bun.sleep(30)
    await nextTick()
    expect(gtracks().writeRetryNotice.value).toBeNull()
    expect(timers.length).toBe(0)
    expect(v0p1Of(disk.content)).toBe(390)
    gtracks().resolveFileConflict('reload')
    expect(await until(() => idle() && gtracks().fileConflict.value === null && !gtracks().dirty.value)).toBe(true)
    expect(await until(settled)).toBe(true)
    expect(modelBase()).toBe(390)
  }, 20_000)

  test('сервер не отвечает: плашка «сервер не отвечает» сразу, повторы реже, тост IW2.4 — ни разу (замечание критика 1)', async () => {
    await calm()
    const toastsBefore = editorToastReports.length
    serverDown = true
    edit(331)
    fireNext()
    const delays: number[] = []
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect(await until(() => idle() && timers.length === 1, 8000)).toBe(true)
      if (attempt === 1) expect(gtracks().writeRetryNotice.value).toEqual({ kind: 'failed', cause: 'offline', path: FILE, code: null })
      delays.push(fireNext())
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000])
    expect(await until(() => idle() && timers.length === 1, 8000)).toBe(true) // седьмая попытка тоже отказала
    expect(editorToastReports.length - toastsBefore).toBe(0)
    serverDown = false
    fireNext()
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(331)
    // Одна плашка на всю серию (показ и снятие), повторы её не трогали.
    expect(noticeEvents.map((aEvent) => aEvent.type === 'notice' ? (aEvent.notice === null ? 'clear' : aEvent.notice.cause) : aEvent.type)).toEqual(['offline', 'clear'])
  }, 60_000)

  test('прочий отказ (движок отверг содержимое): правка во время паузы пробует сразу, обычным дебаунсом (замечание критика 3)', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = [{ status: 400, error: 'Gnaural validation failed with exit code 3' }, { status: 400, error: 'Gnaural validation failed with exit code 3' }]
    edit(341)
    fireNext()
    expect(await waitingRetry(postsBefore + 1)).toBe(true)
    expect(pendingDelays()).toEqual([1000])
    expect(gtracks().writeRetryNotice.value).toEqual({ kind: 'failed', cause: 'rejected', path: FILE, code: null })
    fireNext()
    expect(await waitingRetry(postsBefore + 2)).toBe(true)
    expect(pendingDelays()).toEqual([2000])
    edit(342) // исправляющая правка
    await nextTick()
    expect(pendingDelays()).toEqual([250]) // тот же один таймер, но дебаунс, а не пауза серии
    fireNext()
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(342)
  }, 20_000)

  test('документ пропал: плашка сразу, с причиной; один показ на серию; уходит после успеха', async () => {
    await calm()
    missingGets = 2
    edit(351)
    fireNext()
    expect(await until(() => missingGets === 1 && idle() && timers.length === 1)).toBe(true)
    expect(pendingDelays()).toEqual([1000])
    const first = gtracks().writeRetryNotice.value
    expect(first).toEqual({ kind: 'failed', cause: 'missing', path: FILE, code: null })
    fireNext()
    expect(await until(() => missingGets === 0 && idle() && timers.length === 1)).toBe(true)
    expect(pendingDelays()).toEqual([2000])
    expect(gtracks().writeRetryNotice.value).toBe(first) // тот же отказ — та же плашка, не новая
    expect(fireNext()).toBe(2000)
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(351)
  }, 20_000)

  test('запись легла, а перезагрузка post-save упала — это не отказ записи: серии нет', async () => {
    await calm()
    const audio = useAudioStore() as unknown as { loadGnauralSchedule: (...aArgs: unknown[]) => Promise<void> }
    const realLoad = audio.loadGnauralSchedule
    let thrown = 0
    audio.loadGnauralSchedule = async (...aArgs: unknown[]) => {
      if (aArgs[2] === 'post-save' && thrown === 0) {
        thrown += 1
        throw new Error('post-save reload failed')
      }
      return await realLoad(...aArgs)
    }
    try {
      edit(361)
      fireNext()
      expect(await until(() => thrown === 1 && idle())).toBe(true)
      await nextTick()
      expect(v0p1Of(disk.content)).toBe(361)
      expect(gtracks().writeRetryNotice.value).toBeNull()
      expect(timers.length).toBe(0) // ни повтора, ни серии
    } finally {
      audio.loadGnauralSchedule = realLoad
    }
  }, 20_000)

  test('выход: «занят» повторяется в пределах бюджета и дописывает, не дожидаясь паузы серии', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = [busy(EBUSY)]
    edit(371)
    fireNext()
    expect(await waitingRetry(postsBefore + 1)).toBe(true)
    saveRefusals = [busy(EPERM), busy(EPERM)]
    const exit = gtracks().flushPendingWritesBeforeExit()
    // Выход пишет сразу (без паузы серии), и при «занят» ждёт 250, потом 500 мс — на наших часах.
    expect(await until(() => posted.length === postsBefore + 2 && timers.length === 1)).toBe(true)
    expect(fireNext()).toBe(250)
    expect(await until(() => posted.length === postsBefore + 3 && timers.length === 1)).toBe(true)
    expect(fireNext()).toBe(500)
    await exit
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(371)
    expect(posted.length).toBe(postsBefore + 4)
  }, 20_000)

  test('выход: занятость дольше бюджета — сдаётся (не держит окно), серия повторов продолжается', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = Array.from({ length: 10 }, () => busy(EPERM))
    edit(381)
    const exit = gtracks().flushPendingWritesBeforeExit()
    const pauses: number[] = []
    let done = false
    void exit.then(() => { done = true })
    for (let guard = 0; guard < 10 && !done; guard += 1) {
      await until(() => done || (idle() && timers.length === 1))
      if (done) break
      pauses.push(fireNext())
    }
    await exit
    // Попытки сразу, через 250, 500 и 1000 мс; следующая пауза (2000) за бюджетом 1750 — выход сдался.
    expect(pauses).toEqual([250, 500, 1000])
    expect(posted.length).toBe(postsBefore + 4)
    expect(v0p1Of(disk.content)).not.toBe(381)
    expect(timers.length).toBe(1) // серия продолжает повторять сама
    saveRefusals = []
    fireNext()
    expect(await until(settled)).toBe(true)
    expect(v0p1Of(disk.content)).toBe(381)
  }, 20_000)

  test('операция над файлом при незаписанной правке отказывает с причиной, а не глотает отказ (замечание критика 5)', async () => {
    await calm()
    saveRefusals = Array.from({ length: 10 }, () => busy(EPERM))
    edit(391)
    const operation = gtracks().flushPendingWritesBeforeOperation()
    let caught: unknown = null
    let done = false
    void operation.then(() => { done = true }, (aError: unknown) => { caught = aError; done = true })
    for (let guard = 0; guard < 10 && !done; guard += 1) {
      await until(() => done || (idle() && timers.length === 1))
      if (done) break
      fireNext()
    }
    expect(await until(() => done)).toBe(true)
    expect(isUnwrittenEditsError(caught)).toBe(true)
    expect((caught as { writeCause: string }).writeCause).toBe('busy')
    expect(v0p1Of(disk.content)).not.toBe(391)
    saveRefusals = []
    fireNext() // серия дописывает, когда файл освободился
    expect(await until(settled)).toBe(true)
    // Покой: та же операция теперь проходит.
    await gtracks().flushPendingWritesBeforeOperation()
  }, 20_000)

  // load-aware-deadlines LAD2.5 (F-0151): идущую запись операция и выход ждут 2 с. Когда серверу не хватает процессора, запись
  // идёт дольше, и прежде «Сохранить как» отказывало «write still pending», а выход закрывал программу без неё.
  test('идущая запись ждёт процессор 30 с — операция дожидается её, а не отказывает', async () => {
    await calm()
    const clock = installFastClock()
    try {
      heldSave = clock.sleep(30_000)
      edit(392)
      const from = posted.length
      const saving = gtracks().saveEdits()
      expect(await until(() => posted.length === from + 1)).toBe(true)
      const operation = gtracks().flushPendingWritesBeforeOperation().then(() => 'ok', (aError: unknown) => String(aError))
      await clock.starve(32_000)
      await saving
      expect(await operation).toBe('ok')
      expect(v0p1Of(disk.content)).toBe(392)
    } finally {
      clock.restore()
    }
    await calm()
  }, FAST_CLOCK_TEST_MS)

  test('серия, брошенная без записи (сменили файл), не исчезает молча: событие «правки не записаны»', async () => {
    await calm()
    saveRefusals = Array.from({ length: 6 }, () => busy(EPERM))
    edit(401)
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      fireNext()
      expect(await until(() => idle() && timers.length === 1)).toBe(true)
    }
    expect(gtracks().writeRetryNotice.value?.kind).toBe('busy')
    // Владелец открыл другой файл — перестройка модели на нём.
    store().selectedPath = OTHER_FILE
    store().selectedNode = { path: OTHER_FILE, fileKind: 'gnaural', name: 'other.gnaural' }
    await (store().loadGnauralSchedule as (aPath: string) => Promise<void>)(OTHER_FILE)
    expect(await until(() => gtracks().writeRetryNotice.value === null && timers.length === 0)).toBe(true)
    expect(gtracks().writeRetryAbandoned.value).toEqual({ path: FILE, cause: 'busy' })
    expect(noticeEvents.at(-1)).toEqual({ type: 'abandoned', path: FILE, cause: 'busy' })
    // Назад на свой файл: модель с диска, правок нет — покой.
    saveRefusals = []
    store().selectedPath = FILE
    store().selectedNode = { path: FILE, fileKind: 'gnaural', name: 'f0070.gnaural' }
    await (store().loadGnauralSchedule as (aPath: string, aForce: boolean) => Promise<void>)(FILE, true)
    expect(await until(() => gtracks().model.value !== null && idle() && !gtracks().dirty.value && modelBase() === v0p1Of(disk.content))).toBe(true)
  }, 20_000)

  test('отмена до сохранённого посреди серии: писать нечего — повтор гасит серию, файл не тронут', async () => {
    await calm()
    const postsBefore = posted.length
    const onDisk = v0p1Of(disk.content)
    saveRefusals = [busy(EPERM)]
    edit(411)
    fireNext()
    expect(await waitingRetry(postsBefore + 1)).toBe(true)
    expect(gtracks().undoEdit()).toBe(true)
    await nextTick()
    expect(gtracks().dirty.value).toBe(false)
    fireNext()
    expect(await until(settled)).toBe(true)
    expect(posted.length).toBe(postsBefore + 1)
    expect(v0p1Of(disk.content)).toBe(onDisk)
  }, 20_000)

  // ПОСЛЕДНИЙ в файле: останавливает область слоя. Повтор не переживает своего хозяина — иначе
  // брошенный экземпляр писал бы в стаб `fetch` следующего файла прогона (поймано на полном прогоне).
  test('остановка области слоя снимает ждущий повтор: таймеров не остаётся, запросов больше нет', async () => {
    await calm()
    const postsBefore = posted.length
    saveRefusals = [busy(EPERM)]
    edit(421)
    fireNext()
    expect(await waitingRetry(postsBefore + 1)).toBe(true)
    lanesScope!.stop()
    lanesScope = null
    expect(timers.length).toBe(0)
    await Bun.sleep(50)
    expect(posted.length).toBe(postsBefore + 1)
  }, 20_000)
})
