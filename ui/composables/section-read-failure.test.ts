// ЗАМОК GAF1.1 (F-0167, QA-I75) — НЕ ПРОЧИТАВШАЯСЯ СЕКЦИЯ ПРОЕКТА — НЕ «СЕКЦИИ НЕТ».
//
// Что было. Чтение секции на любой отказ отвечало null — тем же, что «секции нет». Открытие файла при
// занятом project.scp.json (503) засевало пять секций проекта из localStorage этого окна: раскладка,
// сделанная в другом окне, пропадала. Прочие секции сами не писались, но показывали умолчание, и
// следующая правка писала их целиком поверх непрочитанного; повтора чтения не было.
//
// Что запирается (GAF-D2…GAF-D4):
//   * отказ чтения любой секции — ни одной записи; прочиталась — на экране значение проекта;
//   * правка до чтения: у карт обе стороны целы, у цельных значений — правка владельца;
//   * «секции нет» — перенос из localStorage прежний;
//   * файл сменили, пока чтение повторялось, — серия кончилась, в чужой файл ничего не ушло;
//   * серия, которая только читает, ни о чём не жалуется и «Сохранить как» не держит.
//
// Настоящие useGtrackLanes, use-graph-layout, use-project-view-state, waveform-prefs-binding,
// panel-layout-tab-binding и use-project; подменены fetch, localStorage и часы повтора секций. Общие
// графики — синглтон со своей оснасткой: их случай — в use-overall-graphs.test.ts.
//
// ДИСЦИПЛИНА ОБЩЕГО ПРОГОНА: свои пути (`C:\gaf11\…`) и id, стаб отвечает только своим; серии секций —
// свои (isolateSectionWritesForTests); области остановлены и записи досланы до ухода стаба.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, shallowRef, type EffectScope, type Ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { configureViewKeys, viewKey } from '../view-keys'
import type { GTrackDiagnostic } from './gtrack-lint'
import { readLanesSection, readMixSection } from './lifecycle-section-stamp'
import { bindPanelLayoutToTab } from './panel-layout-tab-binding'
import * as project from './use-project'
import { useGraphLayout } from './use-graph-layout'
import { useGtrackLanes } from './use-gtrack-lanes'
import { bindProjectViewState } from './use-project-view-state'
import { onWriteRetryEvent, type WriteRetryClock, type WriteRetryEvent } from './write-retry'

const TAG = 'gaf11'
const BUSY = 'project file is held by another process (EBUSY)'
const pathOf = (aName: string): string => `C:\\${TAG}\\${aName}.gnaural`
const idOf = (aPath: string): string => `${TAG}-${aPath.split('\\').pop()!.replace('.gnaural', '')}`

// ── Подставной сервер ─────────────────────────────────────────────────────────────────────────────

const disk = new Map<string, Record<string, unknown>>()
/** Секции, чтение которых отказывает «занят»; '*' — все. */
const heldReads = new Set<string>()
const posts: { readonly id: string; readonly name: string; readonly value: unknown }[] = []
const reads: string[] = []
let inFlight = 0

const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })

// ── Часы повтора ──────────────────────────────────────────────────────────────────────────────────

interface FakeTimer { readonly id: number; readonly at: number; readonly callback: () => void }
let now = 5_000_000
let timers: FakeTimer[] = []
let nextTimerId = 1
const clock: WriteRetryClock = {
  now: () => now,
  setTimeout: (aCallback, aDelayMs) => {
    timers.push({ id: nextTimerId, at: now + aDelayMs, callback: aCallback })
    return nextTimerId++
  },
  clearTimeout: (aHandle) => {
    timers = timers.filter((aTimer) => aTimer.id !== aHandle)
  },
}

async function until(aCondition: () => boolean, aMs = 3000): Promise<boolean> {
  const deadline = Date.now() + aMs
  while (!aCondition() && Date.now() < deadline) await Bun.sleep(5)
  return aCondition()
}
/** Затишье: сеть разрешилась, наблюдатели Vue отработали. */
async function settled(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await nextTick()
    await Bun.sleep(2)
    await until(() => inFlight === 0)
  }
}
/** Все повторы, что ждут сейчас, — по одному разу. */
async function fireRetries(): Promise<number> {
  const due = [...timers].sort((aLeft, aRight) => aLeft.at - aRight.at)
  timers = []
  for (const timer of due) {
    now = Math.max(now, timer.at)
    timer.callback()
  }
  await settled()
  return due.length
}
/** Держатель отпустил: чтения снова отвечают, повторы идут до конца серий. */
async function release(): Promise<void> {
  heldReads.clear()
  for (let guard = 0; timers.length > 0 && guard < 20; guard += 1) await fireRetries()
  await settled()
}
/** Дослать отложенные записи — как на выходе (дебаунс ждать не нужно). Бюджет «занят» идёт на наших часах. */
async function flush(): Promise<void> {
  await settled()
  await project.flushPendingProjectWritesAwaited(1000)
  await settled()
}

const postsOf = (aPath: string): string[] => posts.filter((aPost) => aPost.id === idOf(aPath)).map((aPost) => aPost.name)
const stored = (aPath: string, aName: string): unknown => disk.get(idOf(aPath))?.[aName]

// ── Окружение ─────────────────────────────────────────────────────────────────────────────────────

const storage = new Map<string, string>()
const storageStub = {
  getItem: (aKey: string): string | null => storage.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storage.set(aKey, aValue),
  removeItem: (aKey: string): void => void storage.delete(aKey),
  clear: (): void => storage.clear(),
}
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalInfo = console.info
let previousViewKeys: ReturnType<typeof configureViewKeys> = null
let restoreSections: (() => void) | null = null
let offEvents: (() => void) | null = null
const events: WriteRetryEvent[] = []
const scopes: EffectScope[] = []

beforeAll(() => {
  if (getActivePinia() === undefined) setActivePinia(createPinia())
  previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)
  console.warn = () => { /* отказы предмета замка говорливы; проверки читают состояние */ }
  console.info = () => { /* то же */ }
  restoreSections = project.isolateSectionWritesForTests(clock)
  offEvents = onWriteRetryEvent((aEvent) => {
    if (aEvent.series === 'sections') events.push(aEvent)
  })
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const parsed = new URL(url, 'http://gaf11.local')
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    const path = String(body.path ?? parsed.searchParams.get('path') ?? '')
    const id = String(body.id ?? parsed.searchParams.get('id') ?? '')
    if (!path.includes(`\\${TAG}\\`) && !id.startsWith(`${TAG}-`)) return await originalFetch(aInput as RequestInfo, aInit)
    inFlight += 1
    try {
      await Promise.resolve()
      if (parsed.pathname === '/api/projects/open') {
        return json({ id: idOf(path), dir: '', source: { path }, sections: Object.keys(disk.get(idOf(path)) ?? {}) })
      }
      if (parsed.pathname === '/api/projects/section' && aInit?.method === 'POST') {
        const name = String(body.name)
        posts.push({ id, name, value: body.value })
        disk.set(id, { ...(disk.get(id) ?? {}), [name]: body.value })
        return json({ id, sections: [] })
      }
      if (parsed.pathname === '/api/projects/section') {
        const name = parsed.searchParams.get('name') ?? ''
        reads.push(`${id}|${name}`)
        if (heldReads.has('*') || heldReads.has(name)) return json({ error: BUSY }, 503)
        return json({ id, name, value: disk.get(id)?.[name] ?? null })
      }
      if (parsed.pathname === '/api/projects/undo-log/branches') return json({ branches: [] })
      if (parsed.pathname === '/api/projects/undo-log/append') {
        // QA-I66: чужие пачки сюда не доходят (стаб отвечает только своим id), своя подтверждается целиком.
        return json({ id, appended: ((body.commits as unknown[] | undefined) ?? []).length, skipped: 0, rejectedFrom: null, refs: { main: null, head: null, tags: {} } })
      }
      if (parsed.pathname === '/api/projects/undo-log') {
        return json({ id, commits: [], hasMore: false, refs: { main: null, head: null, tags: {} } })
      }
      if (parsed.pathname === '/api/projects/shadow') return json({ id, matchesSource: false, shadow: null })
      return json({})
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
})

beforeEach(() => {
  globals.localStorage = storageStub
  storage.clear()
  disk.clear()
  heldReads.clear()
  posts.length = 0
  reads.length = 0
  events.length = 0
  timers = []
  project.forgetKnownProjectsForTests()
})

afterEach(async () => {
  for (const scope of scopes.splice(0)) scope.stop()
  await release()
  await flush()
})

afterAll(() => {
  offEvents?.()
  restoreSections?.()
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  console.info = originalInfo
  configureViewKeys(previousViewKeys)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

function inScope<T>(aBody: () => T): T {
  const scope = effectScope(true)
  scopes.push(scope)
  return scope.run(aBody)!
}

// ── Дорожки ───────────────────────────────────────────────────────────────────────────────────────

const LANE_SECTIONS = ['gtrackLanes', 'laneSpectrum', 'laneSpectrumRange', 'laneSpectrumWindow', 'mixExcluded', 'lintIgnores'] as const

const scheduleOf = (aPath: string): GnauralScheduleData => ({
  file: aPath, title: TAG, author: '', description: '', totalTimeSec: 30, loopCount: 1, overallVolL: 1, overallVolR: 1,
  stereoSwap: false, voiceCount: 3,
  voices: [0, 1, 2].map((aId) => ({
    id: aId, type: 'binaural', typeIndex: 0, description: `v${aId}`, hidden: false, muted: false, mono: false, color: null,
    audioFilePath: '', totalDurationSec: 30, entryCount: 2,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15, endSec: (aIndex + 1) * 15, durationSec: 15, baseFreqStart: 200, baseFreqEnd: 200,
      beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
    })),
  })),
}) as unknown as GnauralScheduleData

const lane = (aId: number, aMode: string): unknown => ({ id: aId, voiceIds: [0], modes: [aMode], hidden: false })

/** То, что лежит в проекте: раскладка, сделанная в другом окне. */
const PROJECT_VALUES = {
  gtrackLanes: { lanes: [lane(1, 'volume'), lane(2, 'beat')], journalAt: null },
  laneSpectrum: { 1: { window: 4096 }, 2: { window: 8192 } },
  laneSpectrumRange: { 1: { startHz: 5 }, 2: { stopHz: 700 } },
  laneSpectrumWindow: { 1: 4096, 2: 8192 },
  mixExcluded: { excluded: [1], journalAt: null },
  lintIgnores: [{ voiceId: 1, rule: 'end-click' }],
} as const

/** Устаревшая копия этого окна. */
function seedLocalCopy(aPath: string): void {
  const put = (aName: Parameters<typeof viewKey>[0], aValue: unknown): void =>
    void storage.set(viewKey(aName), JSON.stringify({ [aPath]: aValue }))
  put('gtrack-lanes', [lane(1, 'base')])
  put('gtrack-lane-spectrum', { 1: { window: 512 } })
  put('gtrack-lane-spectrum-range', { 1: { startHz: 99 } })
  put('gtrack-lane-spectrum-window', { 1: 512 })
  put('gtrack-mix-excluded', [2])
}

function mountLanes(aPath: string) {
  const path = shallowRef<string | null>(aPath)
  const schedule = shallowRef<GnauralScheduleData | null>(scheduleOf(aPath))
  const g = inScope(() => useGtrackLanes(schedule, path))
  return {
    g,
    openFile: (aNext: string) => {
      path.value = aNext
      schedule.value = scheduleOf(aNext)
    },
    /** Экран целиком: всё, что приходит из шести секций. */
    screen: () => ({
      modes: g.lanes.value.map((aLane) => aLane.modes.join('+')),
      windows: [1, 2].map((aId) => g.getLaneSpectrum(aId)?.window ?? null),
      ranges: [1, 2].map((aId) => g.getLaneSpectrumRange(aId)),
      seeds: [1, 2].map((aId) => g.getLaneSpectrumWindow(aId)),
      excluded: [0, 1, 2].filter((aId) => !g.isVoiceInMix(aId)),
      ignored: g.lintIgnores.value.map((i) => `${i.voiceId}|${i.rule}`),
    }),
  }
}

const PROJECT_SCREEN = {
  modes: ['volume', 'beat'], windows: [4096, 8192], ranges: [{ startHz: 5 }, { stopHz: 700 }], seeds: [4096, 8192],
  excluded: [1], ignored: ['1|end-click'],
}
const LOCAL_SCREEN = {
  modes: ['base'], windows: [512, null], ranges: [{ startHz: 99 }, null], seeds: [512, null], excluded: [2], ignored: [],
}

describe('GAF1.1: секции дорожек при отказе чтения', () => {
  test('контроль: секции читаются — на экране проект, записей нет', async () => {
    const path = pathOf('ok')
    disk.set(idOf(path), { ...PROJECT_VALUES })
    seedLocalCopy(path)
    const h = mountLanes(path)
    await flush()
    expect(h.screen() as unknown).toEqual(PROJECT_SCREEN)
    expect(postsOf(path)).toEqual([])
  })

  test('занято всё: локальная копия на экране, ни одной записи; отпустили — на экране проект, по-прежнему ни одной', async () => {
    const path = pathOf('busy-all')
    disk.set(idOf(path), { ...PROJECT_VALUES })
    seedLocalCopy(path)
    heldReads.add('*')
    const h = mountLanes(path)
    await flush()
    expect(h.screen() as unknown).toEqual(LOCAL_SCREEN)
    expect(postsOf(path)).toEqual([])

    expect(await fireRetries()).toBe(LANE_SECTIONS.length) // у каждой секции своя серия
    expect(h.screen() as unknown).toEqual(LOCAL_SCREEN) // всё ещё занято

    await release()
    await flush()
    expect(h.screen() as unknown).toEqual(PROJECT_SCREEN)
    expect(postsOf(path)).toEqual([])
    expect(project.pendingSectionRetryCount()).toBe(0)
  })

  for (const held of LANE_SECTIONS) {
    test(`занята одна ${held}: записей нет, прочие показаны сразу, она — когда прочиталась`, async () => {
      const path = pathOf(`busy-${held}`)
      disk.set(idOf(path), { ...PROJECT_VALUES })
      seedLocalCopy(path)
      heldReads.add(held)
      const h = mountLanes(path)
      await flush()
      expect(postsOf(path)).toEqual([])
      const differs = Object.entries(h.screen()).filter(([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(PROJECT_SCREEN[key as keyof typeof PROJECT_SCREEN])).length
      expect(differs).toBe(1) // не на месте ровно она одна
      await release()
      await flush()
      expect(h.screen() as unknown).toEqual(PROJECT_SCREEN)
      expect(postsOf(path)).toEqual([])
    })
  }

  test('«секции нет»: перенос из localStorage прежний — пять секций, тем же порядком и значением', async () => {
    const path = pathOf('absent')
    seedLocalCopy(path)
    const h = mountLanes(path)
    await flush()
    expect(h.screen() as unknown).toEqual(LOCAL_SCREEN)
    expect(postsOf(path)).toEqual(['gtrackLanes', 'laneSpectrum', 'laneSpectrumRange', 'laneSpectrumWindow', 'mixExcluded'])
    expect(readLanesSection(stored(path, 'gtrackLanes')).lanes).toEqual([lane(1, 'base')])
    expect(stored(path, 'laneSpectrumWindow')).toEqual({ 1: 512 })
    expect(readMixSection(stored(path, 'mixExcluded')).excluded).toEqual([2])
  })

  test('сначала занято, потом оказалось, что секций нет: перенос тот же, только позже', async () => {
    const path = pathOf('busy-absent')
    seedLocalCopy(path)
    heldReads.add('*')
    mountLanes(path)
    await flush()
    expect(postsOf(path)).toEqual([])
    await release()
    await flush()
    expect([...postsOf(path)].sort()).toEqual(['gtrackLanes', 'laneSpectrum', 'laneSpectrumRange', 'laneSpectrumWindow', 'mixExcluded'])
  })
})

describe('GAF-D4: правка владельца до чтения секции', () => {
  test('карты: тронутая запись — владельца, прочие — проекта, на экране и на диске', async () => {
    const path = pathOf('edit-maps')
    disk.set(idOf(path), { ...PROJECT_VALUES })
    seedLocalCopy(path)
    heldReads.add('*')
    const h = mountLanes(path)
    await settled()
    const g = h.g
    g.setLaneSpectrumRangeField(1, 'stopHz', 300)
    g.setLaneSpectrumWindow(1, null)
    g.setLaneSpectrum(3, { ...g.getLaneSpectrum(1)!, window: 1024 })
    g.setVoiceInMix(0, false)
    g.setVoiceInMix(2, true) // в проекте голос 2 и так в миксе: снятие локального исключения ничего не портит
    g.ignoreDiagnostic({ voiceId: 2, rule: 'end-click' } as unknown as GTrackDiagnostic)
    await settled()
    expect(postsOf(path)).toEqual([])

    await release()
    await flush()
    expect(h.screen() as unknown).toEqual({
      modes: ['volume', 'beat'], windows: [4096, 8192], ranges: [{ startHz: 99, stopHz: 300 }, { stopHz: 700 }],
      seeds: [null, 8192], excluded: [0, 1], ignored: ['1|end-click', '2|end-click'],
    })
    expect(g.getLaneSpectrum(3)?.window).toBe(1024)
    expect(stored(path, 'laneSpectrumRange')).toEqual({ 1: { startHz: 99, stopHz: 300 }, 2: { stopHz: 700 } })
    expect(stored(path, 'laneSpectrumWindow')).toEqual({ 2: 8192 })
    const spectrum = stored(path, 'laneSpectrum') as Record<string, { window: number }>
    expect([spectrum[1]?.window, spectrum[2]?.window, spectrum[3]?.window]).toEqual([4096, 8192, 1024])
    expect([...(readMixSection(stored(path, 'mixExcluded')).excluded as number[])].sort()).toEqual([0, 1])
    expect(stored(path, 'lintIgnores')).toEqual([{ voiceId: 1, rule: 'end-click' }, { voiceId: 2, rule: 'end-click' }])
    expect(stored(path, 'gtrackLanes')).toEqual(PROJECT_VALUES.gtrackLanes) // раскладку не трогали
  })

  test('раскладка — целиком: правка владельца записана, позднее чтение её с экрана не снимает', async () => {
    const path = pathOf('edit-lanes')
    disk.set(idOf(path), { ...PROJECT_VALUES })
    seedLocalCopy(path)
    heldReads.add('gtrackLanes')
    const h = mountLanes(path)
    await settled()
    h.g.setLaneMode(1, 'balance' as never)
    await release()
    await flush()
    expect(h.screen().modes).toEqual(['balance'])
    expect((readLanesSection(stored(path, 'gtrackLanes')).lanes as { modes: string[] }[]).map((l) => l.modes)).toEqual([['balance']])
  })

  test('правка пережила смену файла: дошла до СВОЕГО проекта поверх записанного', async () => {
    const first = pathOf('switch-edit-a')
    const second = pathOf('switch-edit-b')
    disk.set(idOf(first), { ...PROJECT_VALUES })
    disk.set(idOf(second), { ...PROJECT_VALUES })
    heldReads.add('laneSpectrumWindow')
    const h = mountLanes(first)
    await settled()
    h.g.setLaneSpectrumWindow(1, 2048)
    await settled()
    h.openFile(second)
    await settled()
    await release()
    await flush()
    expect(stored(first, 'laneSpectrumWindow')).toEqual({ 1: 2048, 2: 8192 })
    expect(postsOf(second)).toEqual([])
    expect(h.screen() as unknown).toEqual(PROJECT_SCREEN)
  })
})

describe('GAF1.1: файл сменили, пока чтение повторялось', () => {
  test('прежние серии кончились, ни в один файл ничего не ушло, на экране — новый', async () => {
    const first = pathOf('switch-a')
    const second = pathOf('switch-b')
    disk.set(idOf(first), { ...PROJECT_VALUES })
    disk.set(idOf(second), { ...PROJECT_VALUES, gtrackLanes: { lanes: [lane(7, 'beat')], journalAt: null } })
    seedLocalCopy(first)
    heldReads.add('*')
    const h = mountLanes(first)
    await settled()
    expect(project.pendingSectionRetryCount()).toBe(LANE_SECTIONS.length)
    heldReads.clear()
    h.openFile(second)
    await settled()
    expect(project.pendingSectionRetryCount()).toBe(0)
    const readsOfFirst = reads.filter((aRead) => aRead.startsWith(`${idOf(first)}|`)).length
    await release()
    await flush()
    expect(reads.filter((aRead) => aRead.startsWith(`${idOf(first)}|`)).length).toBe(readsOfFirst)
    expect(posts).toEqual([])
    expect(h.screen().modes).toEqual(['beat'])
  })

  test('слой ушёл вместе со вкладкой — его чтения кончились', async () => {
    const path = pathOf('disposed')
    heldReads.add('*')
    mountLanes(path)
    await settled()
    expect(project.pendingSectionRetryCount()).toBe(LANE_SECTIONS.length)
    for (const scope of scopes.splice(0)) scope.stop()
    expect(project.pendingSectionRetryCount()).toBe(0)
  })
})

// ── Прочие читатели ───────────────────────────────────────────────────────────────────────────────

describe('GAF1.1: порядок блоков, окно вида, настройки волны, док панелей', () => {
  test('graphLayout: занято — канонический порядок и ни одной записи; отпустили — порядок проекта', async () => {
    const path = pathOf('graph-layout')
    disk.set(idOf(path), { graphLayout: { v: 1, blocks: ['b', 'a'] } })
    heldReads.add('graphLayout')
    const g = inScope(() => useGraphLayout(ref(path)))
    await flush()
    expect(g.layout.value.blocks).toBeNull()
    await release()
    await flush()
    expect(g.layout.value.blocks).toEqual(['b', 'a'])
    expect(postsOf(path)).toEqual([])
  })

  test('graphLayout: перетащили до чтения — порядок владельца остаётся', async () => {
    const path = pathOf('graph-layout-edit')
    disk.set(idOf(path), { graphLayout: { v: 1, blocks: ['b', 'a'] } })
    heldReads.add('graphLayout')
    const g = inScope(() => useGraphLayout(ref(path)))
    await settled()
    g.setBlocks(['c', 'a', 'b'])
    await release()
    await flush()
    expect(g.layout.value.blocks).toEqual(['c', 'a', 'b'])
    expect(stored(path, 'graphLayout')).toEqual({ v: 1, blocks: ['c', 'a', 'b'] })
  })

  type TimeWindow = { startSec: number; endSec: number } | null
  type FreqWindow = { lo: number; hi: number } | null
  function mountView(aPath: string): { view: Ref<TimeWindow>; freq: Ref<FreqWindow> } {
    const view = ref<TimeWindow>(null)
    const freq = ref<FreqWindow>(null)
    inScope(() => bindProjectViewState({ sectionName: 'viewGaf11', filePath: () => aPath, view, freqView: freq }))
    return { view, freq }
  }
  const VIEW = { time: { startSec: 5, endSec: 9 }, freq: { lo: 0.1, hi: 0.5 } }

  test('окно вида: «весь вид» поверхности при занятом чтении не пишется; отпустили — окно проекта', async () => {
    const path = pathOf('view')
    disk.set(idOf(path), { viewGaf11: VIEW })
    heldReads.add('viewGaf11')
    const { view, freq } = mountView(path)
    await settled()
    view.value = { startSec: 0, endSec: 60 } // поверхность узнала длительность — не жест
    await flush()
    expect(postsOf(path)).toEqual([])
    await release()
    expect({ time: view.value, freq: freq.value }).toEqual(VIEW)
  })

  test('окно вида: зум до чтения — время владельца, частота проекта', async () => {
    const path = pathOf('view-edit')
    disk.set(idOf(path), { viewGaf11: VIEW })
    heldReads.add('viewGaf11')
    const { view, freq } = mountView(path)
    await settled()
    view.value = { startSec: 0, endSec: 60 }
    await nextTick()
    view.value = { startSec: 2, endSec: 4 }
    await settled()
    await release()
    await flush()
    const expected = { time: { startSec: 2, endSec: 4 }, freq: VIEW.freq }
    expect({ time: view.value, freq: freq.value }).toEqual(expected)
    expect(stored(path, 'viewGaf11')).toEqual(expected)
  })

  test('настройки волны: показанное умолчание не пишется; отпустили — настройки проекта', async () => {
    // Динамически: на коде до GAF1.1 модуля нет, и красным обязана стать эта проверка, а не весь файл.
    const binding = await import('./waveform-prefs-binding').catch(() => null)
    expect(binding).not.toBeNull()
    const path = pathOf('waveform')
    disk.set(idOf(path), { waveform: { mode: 'spectrogram' } })
    heldReads.add('waveform')
    const mode = ref('previous-file')
    const editorDefaults: unknown[] = []
    inScope(() => binding!.bindProjectWaveformPrefs({
      filePath: () => path,
      sources: [mode],
      snapshot: () => ({ mode: mode.value }),
      apply: (aStored) => { mode.value = (aStored as { mode?: string } | null)?.mode ?? 'default' },
      saveEditorDefault: (aPrefs) => void editorDefaults.push(aPrefs),
    }))
    await flush()
    expect(mode.value).toBe('default')
    expect(postsOf(path)).toEqual([])
    expect(editorDefaults).toEqual([])
    await release()
    expect(mode.value).toBe('spectrogram')
    await flush()
    expect(stored(path, 'waveform')).toEqual({ mode: 'spectrogram' })
    // UIP-D13 (ui-profiles): показ файла умолчания редактора не меняет; правка — меняет, и возврат к показанному тоже.
    expect(editorDefaults).toEqual([])
    mode.value = 'waveform'
    await flush()
    mode.value = 'spectrogram'
    await flush()
    expect(editorDefaults).toEqual([{ mode: 'waveform' }, { mode: 'spectrogram' }])

    // Правка до чтения — значение цельное, остаётся владельца.
    const edited = pathOf('waveform-edit')
    disk.set(idOf(edited), { waveform: { mode: 'spectrogram' } })
    heldReads.add('waveform')
    const own = ref('previous-file')
    inScope(() => binding!.bindProjectWaveformPrefs({
      filePath: () => edited,
      sources: [own],
      snapshot: () => ({ mode: own.value }),
      apply: (aStored) => { own.value = (aStored as { mode?: string } | null)?.mode ?? 'default' },
      saveEditorDefault: () => undefined,
    }))
    await settled()
    own.value = 'waveform'
    await settled()
    await release()
    await flush()
    expect(own.value).toBe('waveform')
    expect(stored(edited, 'waveform')).toEqual({ mode: 'waveform' })
  })

  test('док панелей: занято — раскладка прежняя, записей нет; отпустили — раскладка файла', async () => {
    const path = pathOf('panels')
    disk.set(idOf(path), { panelLayout: { root: 'file' } })
    heldReads.add('panelLayout')
    const tree = shallowRef<{ root: string }>({ root: 'global' })
    const filePath = ref<string | null>(null)
    inScope(() => bindPanelLayoutToTab({
      shown: tree,
      common: shallowRef({ root: 'global' }),
      onEdit: () => () => undefined,
      show: (aTree: { root: string }) => { tree.value = aTree },
      filePath: () => filePath.value,
      // Как в use-project-panel-layout.ts (его сам юнит не поднимает: псевдоним @panel — хоста); `read` — его
      // форма до GAF1.1, чтобы на том коде красной стала проверка, а не вызов.
      follow: (aPath: string, aOnRead: Parameters<typeof project.followProjectSection>[2]) => project.followProjectSection(aPath, 'panelLayout', aOnRead),
      read: (aPath: string) => project.readProjectSectionFor<unknown>(aPath, 'panelLayout'),
      parse: (aStored: unknown) => aStored as { root: string },
      write: (aPath: string, aTree: { root: string }) => project.writeProjectSectionFor(aPath, 'panelLayout', aTree),
    } as Parameters<typeof bindPanelLayoutToTab<{ root: string }>>[0]))
    filePath.value = path
    await flush()
    expect(tree.value).toEqual({ root: 'global' })
    expect(postsOf(path)).toEqual([])
    await release()
    expect(tree.value).toEqual({ root: 'file' })
  })
})

// ── Серия, которая только читает ──────────────────────────────────────────────────────────────────

describe('GAF1.1: серия без записи молчит и никого не держит', () => {
  test('минуты занятости: ни плашки, ни отказа «Сохранить как»; появилась правка — сказано и держит', async () => {
    const path = pathOf('silent')
    disk.set(idOf(path), { ...PROJECT_VALUES })
    heldReads.add('laneSpectrumWindow')
    const h = mountLanes(path)
    await settled()
    for (let i = 0; i < 8; i += 1) expect(await fireRetries()).toBe(1)
    expect(events).toEqual([])
    expect(project.unwrittenProjectSectionsFailure(idOf(path))).toBeNull()

    h.g.setLaneSpectrumWindow(1, 2048)
    await settled()
    expect(events.map((aEvent) => (aEvent.type === 'notice' ? aEvent.notice?.kind ?? null : aEvent.type))).toEqual(['busy'])
    expect(project.unwrittenProjectSectionsFailure(idOf(path))?.kind).toBe('busy')

    await release()
    expect(events.at(-1)).toMatchObject({ type: 'notice', notice: null })
    expect(stored(path, 'laneSpectrumWindow')).toEqual({ 1: 2048, 2: 8192 })
  })
})
