// ЗАМОК ET2.4 (план editor-tabs, ET-D2): ЗАПИСЬ ПО ВКЛАДКЕ.
//
// Что запирается (на настоящем слое дорожек, настоящем saveEdits и настоящем resilient-request, со
// стабом сети, который ведёт себя как файл, и с фальшивыми часами дебаунса и повтора слоя):
//   * повтор отказавшей записи жив, пока файл ОТКРЫТ в какой-нибудь вкладке — в том числе не активной:
//     прежнее условие «файл показан» (`displayFilePath`) бросало серию такого файла;
//   * вкладку закрыли (файла нет в `editorTabs`) — серия кончается «owner gone»: повтор не пишет, событие
//     «правки не записаны» (abandoned) уходит, плашка снимается и называет СВОЙ файл;
//   * плашка серии ведётся по файлу: событие снятия несёт путь файла, чью плашку снимает;
//   * реестр отдаёт живые слои вкладок (`live`), а выход дописывает их все: файлы всех вкладок ложатся на
//     диск до конца ожидания; отказ одного слоя не отменяет остальных и пробрасывается после них.
//
// Вкладок больше одной в сторе фазы 2 нет (ET-D10), поэтому «открыта, но не активна» задаётся подменой
// `editorTabs` у стора на время теста — ровно через тот геттер, который читает слой.
//
// Дисциплина общего прогона: общий реестр не трогается — слои строятся свои, в своих областях, на своей
// пинии (прежняя активная возвращается); свои пути, стаб учитывает только их; отложенные записи секций и
// журнала дописываются в свой стаб до его снятия.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia, type Pinia } from 'pinia'
import { computed, effectScope, nextTick, shallowRef, toRaw, type EffectScope } from 'vue'

import { onWriteRetryEvent, type WriteRetryClock, type WriteRetryEvent } from './write-retry'

const A = 'C:/probe/et24-a.gnaural'
const B = 'C:/probe/et24-b.gnaural'
const C = 'C:/probe/et24-c.gnaural'
const OWN = new Set([A, B, C])

const { useAudioStore } = await import('../stores/audio')
const { closeCurrentProject, flushPendingProjectWritesAwaited } = await import('./use-project')
const { buildGtrackLanesRegistry, flushLayersBeforeExit, useGtrackLanes } = await import('./use-gtrack-lanes')

type Lanes = ReturnType<typeof useGtrackLanes>

function scheduleFixture(aV0p1Base: number): unknown {
  const segment = (aId: number, aIndex: number, aStartSec: number, aEndSec: number, aOver: Record<string, number> = {}): unknown => ({
    startSec: aStartSec,
    endSec: aEndSec,
    durationSec: aEndSec - aStartSec,
    baseFreqStart: 200 + aId * 10,
    baseFreqEnd: 200 + aId * 10,
    beatFreqHalfStart: 5 + aIndex,
    beatFreqHalfEnd: 6 + aIndex,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
    ...aOver,
  })
  const voice = (aId: number, aName: string, aEntries: unknown[]): unknown => ({
    id: aId,
    type: 'binaural',
    typeIndex: aId,
    description: aName,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 60,
    entryCount: 2,
    entries: aEntries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'et24 write by tab',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      voice(0, 'alpha', [
        segment(0, 0, 0, 30, { baseFreqEnd: aV0p1Base }),
        segment(0, 1, 30, 60, { baseFreqStart: aV0p1Base, beatFreqHalfEnd: 5 }),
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

// ── Фальшивые часы слоя ────────────────────────────────────────────────────────────────────────
interface FakeTimer { readonly id: number; readonly at: number; readonly delay: number; readonly fn: () => void }
let clockNow = 7_000_000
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
const fireNext = (): number => {
  timers.sort((aLeft, aRight) => aLeft.at - aRight.at)
  const timer = timers.shift()
  if (timer === undefined) throw new Error('et24: ждущих таймеров нет — стрелять нечем')
  clockNow = timer.at
  timer.fn()
  return timer.delay
}

// ── «Диск» и сеть ──────────────────────────────────────────────────────────────────────────────
interface Disk { content: string; mtime: number }
const disks = new Map<string, Disk>()
const resetDisks = (): void => {
  for (const path of OWN) disks.set(path, { content: DOC_XML, mtime: 1000 })
  scheduleBase.clear()
}
const v0p1Of = (aXml: string): number => Number([...aXml.matchAll(/basefreq="([\d.]+)"/g)][1]?.[1] ?? NaN)
/** Что «диск» отдаёт расписанием: после записи — записанное (как настоящий сервер). */
const scheduleBase = new Map<string, number>()
const diskBase = (aPath: string): number => v0p1Of(disks.get(aPath)!.content)

const EPERM = "EPERM: operation not permitted, rename 'C:\\probe\\.et24-a.gnaural.tmp-1f2e.gnaural' -> 'C:\\probe\\et24-a.gnaural'"
interface Refusal { readonly status: number; readonly error: string }
/** Очередь отказов POST записи файла A: каждый POST A снимает одну и отвечает ею. */
let refusalsA: Refusal[] = []
/** Тела POST записи по путям: значение точки 1 голоса 0 в каждом — и отказавшем, и принятом. */
const posts = new Map<string, number[]>()
const postsOf = (aPath: string): number[] => posts.get(aPath) ?? []

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const pathOfUrl = (aUrl: string): string | null => [...OWN].find((aPath) => aUrl.includes(encodeURIComponent(aPath))) ?? null

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const originalError = console.error
let inFlight = 0
let previousPinia: Pinia | undefined
let offEvents: (() => void) | null = null
const events: WriteRetryEvent[] = []

beforeAll(() => {
  previousPinia = getActivePinia()
  setActivePinia(createPinia())
  console.info = () => { /* слои говорливы; проверки читают состояние, не текст */ }
  console.warn = () => { /* resilient-request сообщает о повторах транспортов журнала */ }
  console.error = () => { /* отказ записи падает в catch автозаписи — он и есть предмет замка */ }
  offEvents = onWriteRetryEvent((aEvent) => {
    const path = aEvent.type === 'notice' ? aEvent.notice?.path ?? aEvent.path : aEvent.path
    if (path !== undefined && OWN.has(path)) events.push(aEvent)
  })
  const stub = async (aInput: unknown, aInit?: { method?: string; body?: string }): Promise<Response> => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(aInit?.body ?? '{}') as { path?: string; content: string; expectedModifiedAtMs: number }
      const path = req.path ?? ''
      // Реестр модулей общий на прогон: чужой путь подтверждаем, на «диск» не кладём и не считаем.
      if (!OWN.has(path)) return json({ filePath: path, changed: true, modifiedAtMs: 1, savedAt: '' })
      const list = posts.get(path) ?? []
      list.push(v0p1Of(req.content))
      posts.set(path, list)
      if (path === A) {
        const refusal = refusalsA.shift()
        if (refusal !== undefined) return json({ error: refusal.error }, refusal.status)
      }
      const disk = disks.get(path)!
      if (req.expectedModifiedAtMs !== disk.mtime) return json({ error: 'The file was changed outside the editor. Reload it before saving again.' }, 409)
      disk.content = req.content
      disk.mtime += 1
      scheduleBase.set(path, v0p1Of(req.content))
      return json({ filePath: path, changed: true, modifiedAtMs: disk.mtime, savedAt: '' })
    }
    if (url.includes('/api/audio/editor?')) {
      const path = pathOfUrl(url) ?? A
      const disk = disks.get(path)!
      return json({ filePath: path, content: disk.content, modifiedAtMs: disk.mtime })
    }
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture(scheduleBase.get(pathOfUrl(url) ?? A) ?? 200))
    // Проекта у замка нет — и это ОТВЕТ, а не обрыв (как у f0070): обрыв ушёл бы в повторы resilient-request.
    if (url.includes('/api/projects')) return json({ error: 'et24-write-by-tab.test: project API absent' }, 404)
    throw new Error('et24-write-by-tab.test: network disabled')
  }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    inFlight += 1
    try {
      return await stub(aInput, aInit)
    } finally {
      inFlight -= 1
    }
  }) as typeof fetch
  resetDisks()
})

afterEach(() => {
  restoreTabs()
  // Каждый тест начинает без вкладок: выбор предыдущего не должен стоять в сторе.
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = null
  audio.selectedNode = null
  refusalsA = []
  timers = []
  events.length = 0
  posts.clear()
  resetDisks()
})

afterAll(async () => {
  restoreTabs()
  await until(() => inFlight === 0, 3000)
  // Отложенные записи секций проекта и журнала — дописать СЕЙЧАС, в свой стаб: очереди модульные, и их
  // таймеры иначе долетели бы в стаб следующего файла.
  await flushPendingProjectWritesAwaited(2000)
  closeCurrentProject()
  offEvents?.()
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  console.error = originalError
  if (previousPinia !== undefined) setActivePinia(previousPinia)
})

const until = async (aCond: () => boolean, aMs = 6000): Promise<boolean> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(10)
    await nextTick()
  }
  await nextTick()
  return aCond()
}

// ── Вкладки стора: фаза 2 держит не больше одной, а «открыта, но не активна» нужна замку ───────────
type StoreTabs = readonly { readonly path: string; readonly fileKind: 'gnaural' }[]
const storeRaw = (): Record<string, unknown> => toRaw(useAudioStore()) as unknown as Record<string, unknown>
let tabsDescriptor: PropertyDescriptor | undefined
function fakeEditorTabs(aPaths: readonly string[]): void {
  const raw = storeRaw()
  tabsDescriptor ??= Object.getOwnPropertyDescriptor(raw, 'editorTabs')
  const tabs: StoreTabs = aPaths.map((aPath) => ({ path: aPath, fileKind: 'gnaural' }))
  Object.defineProperty(raw, 'editorTabs', { configurable: true, enumerable: true, get: () => tabs })
}
function restoreTabs(): void {
  if (tabsDescriptor === undefined) return
  Object.defineProperty(storeRaw(), 'editorTabs', tabsDescriptor)
  tabsDescriptor = undefined
}

async function openFile(aPath: string): Promise<void> {
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = aPath
  audio.selectedNode = { path: aPath, fileKind: 'gnaural', name: aPath.slice(aPath.lastIndexOf('/') + 1) }
  await (audio.loadGnauralSchedule as (aFile: string) => Promise<void>)(aPath)
}

interface Layer { readonly scope: EffectScope; readonly lanes: Lanes }
/** Слой файла на фальшивых часах — свой, в своей области (общий реестр не трогаем). */
function buildLayer(aPath: string): Layer {
  const audio = useAudioStore()
  const scope = effectScope(true)
  const lanes = scope.run(() => useGtrackLanes(
    computed(() => audio.gnauralScheduleFor(aPath)),
    shallowRef(aPath),
    { writeRetryClock: fakeClock, publishNotices: true },
  ))
  if (lanes === undefined) throw new Error('et24: слой не поднялся')
  return { scope, lanes }
}

/** Правка точки 1 голоса 0 одним шагом журнала — обычный жест слоя. */
const edit = (aLanes: Lanes, aBase: number): void => {
  expect(aLanes.applyEditTransaction((aModel) => aModel.setPointField(0, 1, 'baseFreq', aBase), 'point-edit')).toBe(true)
}
const idle = (aLanes: Lanes): boolean => !aLanes.saving.value
/** Попытка отработала и оставила ровно один ждущий таймер (повтор). */
const waitingRetry = (aLanes: Lanes, aPath: string, aPosts: number): Promise<boolean> =>
  until(() => postsOf(aPath).length === aPosts && idle(aLanes) && timers.length === 1)
const settled = (aLanes: Lanes, aPath: string): boolean =>
  idle(aLanes) && !aLanes.dirty.value && aLanes.writeRetryNotice.value === null && timers.length === 0 && v0p1Of(disks.get(aPath)!.content) === aLanes.model.value!.schedule.voices[0]!.points[1]!.baseFreq

describe('ET2.4: повтор записи жив, пока файл открыт в какой-нибудь вкладке', () => {
  test('файл открытой, но НЕ активной вкладки: повтор пишет и доводит файл до диска', async () => {
    await openFile(A)
    const layer = buildLayer(A)
    try {
      expect(await until(() => layer.lanes.model.value !== null)).toBe(true)
      await openFile(B) // показана B, A остаётся открытой в соседней вкладке
      fakeEditorTabs([B, A])
      const audio = useAudioStore()
      expect(audio.displayFilePath).toBe(B) // прежнее условие («файл показан») здесь ложно — предмет замка
      expect(audio.editorTabs.map((aTab) => aTab.path)).toEqual([B, A])

      refusalsA = [{ status: 500, error: EPERM }, { status: 500, error: EPERM }]
      edit(layer.lanes, 311)
      expect(fireNext()).toBe(250) // дебаунс автозаписи
      expect(await waitingRetry(layer.lanes, A, 1)).toBe(true)
      fireNext() // первый повтор: хозяин жив — пишет, а не бросает
      expect(await waitingRetry(layer.lanes, A, 2)).toBe(true)
      fireNext() // второй повтор ложится
      expect(await until(() => settled(layer.lanes, A))).toBe(true)
      expect(postsOf(A)).toEqual([311, 311, 311])
      expect(diskBase(A)).toBe(311)
      expect(events.some((aEvent) => aEvent.type === 'abandoned')).toBe(false)
      expect(layer.lanes.writeRetryAbandoned.value).toBeNull()
    } finally {
      layer.scope.stop()
    }
  }, 20_000)

  test('вкладку закрыли (файла нет среди вкладок): серия кончается «owner gone» — повтор не пишет, событие abandoned', async () => {
    await openFile(A)
    const layer = buildLayer(A)
    try {
      expect(await until(() => layer.lanes.model.value !== null)).toBe(true)
      fakeEditorTabs([A])
      refusalsA = [{ status: 500, error: EPERM }]
      edit(layer.lanes, 321)
      fireNext()
      expect(await waitingRetry(layer.lanes, A, 1)).toBe(true)
      fakeEditorTabs([B]) // вкладку A закрыли
      fireNext() // повтор находит, что хозяина нет
      expect(await until(() => layer.lanes.writeRetryAbandoned.value !== null)).toBe(true)
      expect(layer.lanes.writeRetryAbandoned.value).toEqual({ path: A, cause: 'busy' })
      expect(events.at(-1)).toEqual({ type: 'abandoned', path: A, cause: 'busy' })
      expect(timers.length).toBe(0)
      await Bun.sleep(50)
      expect(postsOf(A)).toEqual([321]) // больше не писали: брошенная правка не уходит в файл тайком
      expect(diskBase(A)).toBe(200)
    } finally {
      layer.scope.stop()
    }
  }, 20_000)

  test('снятие плашки называет файл серии: событие notice: null несёт путь вкладки', async () => {
    await openFile(A)
    const layer = buildLayer(A)
    try {
      expect(await until(() => layer.lanes.model.value !== null)).toBe(true)
      fakeEditorTabs([B, A])
      // Отказ вида «failed» (только чтение) — плашка встаёт сразу, без порога «занят».
      refusalsA = [{ status: 403, error: 'Gnaural file is read-only (EPERM)' }]
      edit(layer.lanes, 331)
      fireNext()
      expect(await waitingRetry(layer.lanes, A, 1)).toBe(true)
      expect(layer.lanes.writeRetryNotice.value?.path).toBe(A)
      fireNext()
      expect(await until(() => settled(layer.lanes, A))).toBe(true)
      const kinds = events.map((aEvent) => (aEvent.type === 'notice' ? (aEvent.notice === null ? 'clear' : 'show') : aEvent.type))
      expect(kinds).toEqual(['show', 'clear'])
      expect(events[0]).toMatchObject({ type: 'notice', path: A })
      expect(events[1]).toEqual({ type: 'notice', notice: null, path: A })
    } finally {
      layer.scope.stop()
    }
  }, 20_000)
})

describe('ET2.4: выход дописывает все вкладки', () => {
  test('реестр: живые слои — слои вкладок (без «пустого»), а flushAllBeforeExit дописывает файл вкладки', async () => {
    const scope = effectScope(true)
    try {
      const registry = scope.run(buildGtrackLanesRegistry)!
      expect(registry.live().length).toBe(0) // вкладок нет — у «пустого» слоя файла нет
      await openFile(A)
      expect(await until(() => registry.forTab(A) !== null && registry.forTab(A)!.model.value !== null)).toBe(true)
      expect(registry.live().length).toBe(1)
      expect(registry.live()[0]).toBe(registry.forTab(A)!)

      // Правка стоит в дебаунсе реального слоя (250 мс) — выход дописывает её сам и сразу.
      edit(registry.forTab(A)!, 341)
      expect(diskBase(A)).toBe(200)
      await registry.flushAllBeforeExit()
      expect(diskBase(A)).toBe(341)

      await openFile(B) // замена вкладки: слой A отдан, живой — только слой B
      expect(await until(() => registry.forTab(B) !== null && registry.forTab(A) === null)).toBe(true)
      expect(registry.live().length).toBe(1)
      expect(registry.live()[0]).toBe(registry.forTab(B)!)
    } finally {
      scope.stop()
    }
  }, 20_000)

  test('два слоя: выход пишет файлы ОБОИХ, параллельно', async () => {
    await openFile(A)
    await openFile(B)
    const layerA = buildLayer(A)
    const layerB = buildLayer(B)
    try {
      expect(await until(() => layerA.lanes.model.value !== null && layerB.lanes.model.value !== null)).toBe(true)
      edit(layerA.lanes, 351)
      edit(layerB.lanes, 352)
      expect(diskBase(A)).toBe(200)
      expect(diskBase(B)).toBe(200)
      await flushLayersBeforeExit([layerA.lanes, layerB.lanes])
      expect(diskBase(A)).toBe(351)
      expect(diskBase(B)).toBe(352)
      expect(layerA.lanes.dirty.value).toBe(false)
      expect(layerB.lanes.dirty.value).toBe(false)
    } finally {
      layerA.scope.stop()
      layerB.scope.stop()
    }
  }, 20_000)

  test('отказ одного слоя не отменяет остальных и пробрасывается после них; слои стартуют не друг за другом', async () => {
    const order: string[] = []
    let releaseFirst: () => void = () => undefined
    const first = { flushPendingWritesBeforeExit: () => new Promise<void>((aResolve) => { order.push('first:start'); releaseFirst = () => { order.push('first:done'); aResolve() } }) }
    const second = { flushPendingWritesBeforeExit: async () => { order.push('second:start'); throw new Error('second failed') } }
    const third = { flushPendingWritesBeforeExit: async () => { order.push('third:start') } }
    const layers = [first, second, third] as unknown as Lanes[]
    let outcome: unknown = 'pending'
    void flushLayersBeforeExit(layers).then(() => { outcome = 'resolved' }, (aError: unknown) => { outcome = aError })
    await Bun.sleep(20)
    // Все три начали, пока первый ещё не кончил: параллельно (общий бюджет выхода).
    expect(order).toEqual(['first:start', 'second:start', 'third:start'])
    expect(outcome).toBe('pending') // ждём всех, в том числе медленного первого
    releaseFirst()
    await Bun.sleep(20)
    expect(order.at(-1)).toBe('first:done')
    expect((outcome as Error).message).toBe('second failed')
  })
})
