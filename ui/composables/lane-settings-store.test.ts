// GAF3.1 (gnauralcore-audit-fixes) — хранилище настроек дорожек само по себе, без слоя: два адреса каждой
// настройки, один разбор на оба, засев и пометка журнала. Поведение при НЕПРОЧИТАННОЙ секции держит
// section-read-failure.test.ts на настоящем слое; имена ключей и секций — view-keys.test.ts и
// server/project-sections.test.ts.
//
// Настоящие модуль, use-project и секции; подменены fetch и localStorage. Пути и id — свои (`gaf31`).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { shallowRef } from 'vue'

import { configureViewKeys } from '../view-keys'
import type { GTrackDiagnostic } from './gtrack-lint'
import { createLaneSettingsStore, readLocalLanes } from './lane-settings-store'
import type { StoredLane } from './use-gtrack-lanes'
import * as project from './use-project'
import { realWriteRetryClock } from './write-retry'

const pathOf = (aName: string): string => `C:\\gaf31\\${aName}.gnaural`
const idOf = (aPath: string): string => `gaf31-${aPath.split('\\').pop()!.replace('.gnaural', '')}`

const disk = new Map<string, Record<string, unknown>>()
const posts: { readonly id: string; readonly name: string; readonly value: unknown }[] = []
const storage = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
const originalFetch = globalThis.fetch
let previousViewKeys: ReturnType<typeof configureViewKeys> = null
let restoreSections: (() => void) | null = null

const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { status: 200, headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)
  restoreSections = project.isolateSectionWritesForTests(realWriteRetryClock)
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = new URL(String(aInput), 'http://gaf31.local')
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    const path = String(body.path ?? url.searchParams.get('path') ?? '')
    const id = String(body.id ?? url.searchParams.get('id') ?? '')
    if (!path.includes('\\gaf31\\') && !id.startsWith('gaf31-')) return await originalFetch(aInput as RequestInfo, aInit)
    if (url.pathname === '/api/projects/open') return json({ id: idOf(path), dir: '', source: { path }, sections: [] })
    if (aInit?.method === 'POST') {
      posts.push({ id, name: String(body.name), value: body.value })
      return json({ id, sections: [] })
    }
    const name = url.searchParams.get('name') ?? ''
    return json({ id, name, value: disk.get(id)?.[name] ?? null })
  }) as unknown as typeof fetch
})

beforeEach(() => {
  globals.localStorage = {
    getItem: (aKey: string) => storage.get(aKey) ?? null,
    setItem: (aKey: string, aValue: string) => void storage.set(aKey, aValue),
    removeItem: (aKey: string) => void storage.delete(aKey),
  }
  storage.clear()
  disk.clear()
  posts.length = 0
  project.forgetKnownProjectsForTests()
})

afterAll(async () => {
  await project.flushPendingProjectWritesAwaited(1000)
  restoreSections?.()
  globalThis.fetch = originalFetch
  configureViewKeys(previousViewKeys)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

function storeFor(aPath: string, aOnMixRead: (aJournalAt: string | null) => boolean = () => false) {
  const lanesRead: unknown[] = []
  const mixStamps: (string | null)[] = []
  const store = createLaneSettingsStore({
    filePath: shallowRef<string | null>(aPath),
    journalAt: () => 'cid-7',
    onLanesRead: (aStored) => void lanesRead.push(aStored),
    onMixRead: (aJournalAt) => {
      mixStamps.push(aJournalAt)
      return aOnMixRead(aJournalAt)
    },
  })
  return { store, lanesRead, mixStamps }
}
const read = async (aStore: ReturnType<typeof storeFor>['store'], aPath: string, aIgnoreLanes = false): Promise<void> => {
  const reads = aStore.startReads(aPath, () => true, aIgnoreLanes)
  await Promise.all(reads.ready)
  reads.release()
}
const written = async (aPath: string): Promise<Record<string, unknown>> => {
  await Bun.sleep(5) // запись сперва узнаёт id проекта, потом встаёт в очередь
  await project.flushPendingProjectWritesAwaited(1000)
  return Object.fromEntries(posts.filter((aPost) => aPost.id === idOf(aPath)).map((aPost) => [aPost.name, aPost.value]))
}
const local = (aKey: string, aPath: string): unknown => (JSON.parse(storage.get(`mindwave-${aKey}`) ?? '{}') as Record<string, unknown>)[aPath]
const putLocal = (aKey: string, aPath: string, aValue: unknown): void => void storage.set(`mindwave-${aKey}`, JSON.stringify({ [aPath]: aValue }))

const LANE = { id: 1, voiceIds: [0], mode: 'base', hidden: false } satisfies StoredLane
/** Записанное вперемешку с негодным: разбор обязан отсеять одно и то же на обоих адресах. */
const RANGE_RAW = { 1: { startHz: 5, stopHz: -1 }, 2: { startHz: 'x' }, 3: null, 4: { stopHz: 700, extra: 1 } }
const WINDOW_RAW = { 1: 4096, 2: 0, 3: 'x', 4: 512 }
const MIX_RAW = [1, 'x', null, 3]

describe('GAF3.1: хранилище настроек дорожек', () => {
  test('разбор один на оба адреса: негодное отсеяно одинаково из локальной копии и из секции', async () => {
    const path = pathOf('parse')
    putLocal('gtrack-lane-spectrum', path, { 1: { window: 512 } })
    putLocal('gtrack-lane-spectrum-range', path, RANGE_RAW)
    putLocal('gtrack-lane-spectrum-window', path, WINDOW_RAW)
    putLocal('gtrack-mix-excluded', path, MIX_RAW)
    const shown = (aStore: ReturnType<typeof storeFor>['store']): unknown => ({
      window: aStore.getLaneSpectrum(1)?.window,
      range: { ...aStore.laneSpectrumRange.value },
      seeds: { ...aStore.laneSpectrumWindow.value },
      excluded: [...aStore.excludedFromMix.value],
    })
    const expected = { window: 512, range: { 1: { startHz: 5 }, 4: { stopHz: 700 } }, seeds: { 1: 4096, 4: 512 }, excluded: [1, 3] }

    const first = storeFor(path)
    first.store.restoreLocal()
    expect(shown(first.store)).toEqual(expected)

    storage.clear()
    disk.set(idOf(path), {
      laneSpectrum: { 1: { window: 512 } }, laneSpectrumRange: RANGE_RAW, laneSpectrumWindow: WINDOW_RAW,
      mixExcluded: { excluded: MIX_RAW, journalAt: 'cid-3' },
      lintIgnores: [{ voiceId: 2, rule: 'end-click' }, { voiceId: 2, rule: 'нет такого правила' }, 'x'],
    })
    const second = storeFor(path)
    second.store.restoreLocal()
    expect(shown(second.store)).toEqual({ window: undefined, range: {}, seeds: {}, excluded: [] })
    await read(second.store, path)
    expect(shown(second.store)).toEqual(expected)
    expect([...second.store.lintIgnores.value]).toEqual([{ voiceId: 2, rule: 'end-click' }])
    expect(second.mixStamps).toEqual(['cid-3'])
    expect(await written(path)).toEqual({})
  })

  test('правка пишет оба адреса; у раскладки и микса секция несёт позицию журнала, у скрытий локальной копии нет', async () => {
    const path = pathOf('write')
    const { store } = storeFor(path)
    await read(store, path)
    store.persistLanes([LANE])
    store.setLaneSpectrumRangeField(1, 'startHz', 20)
    store.setLaneSpectrumWindow(2, 1024)
    store.setVoiceInMix(4, false)
    store.ignoreDiagnostic({ voiceId: 0, rule: 'end-click' } as GTrackDiagnostic)
    expect(await written(path)).toEqual({
      gtrackLanes: { lanes: [LANE], journalAt: 'cid-7' },
      laneSpectrumRange: { 1: { startHz: 20 } },
      laneSpectrumWindow: { 2: 1024 },
      mixExcluded: { excluded: [4], journalAt: 'cid-7' },
      lintIgnores: [{ voiceId: 0, rule: 'end-click' }],
    })
    expect(readLocalLanes(path)).toEqual([LANE])
    expect(local('gtrack-lane-spectrum-range', path)).toEqual({ 1: { startHz: 20 } })
    expect(local('gtrack-lane-spectrum-window', path)).toEqual({ 2: 1024 })
    expect(local('gtrack-mix-excluded', path)).toEqual([4])
    expect([...storage.keys()].sort()).toEqual([
      'mindwave-gtrack-lane-spectrum-range', 'mindwave-gtrack-lane-spectrum-window', 'mindwave-gtrack-lanes', 'mindwave-gtrack-mix-excluded',
    ])
  })

  test('секций нет: засеваются непустые локальные копии, как они лежат, без пометки журнала; раскладка слою не отдаётся', async () => {
    const path = pathOf('seed')
    putLocal('gtrack-lanes', path, [LANE])
    putLocal('gtrack-lane-spectrum', path, {})
    putLocal('gtrack-lane-spectrum-range', path, RANGE_RAW)
    putLocal('gtrack-mix-excluded', path, [2])
    const { store, lanesRead, mixStamps } = storeFor(path)
    store.restoreLocal()
    await read(store, path)
    expect(await written(path)).toEqual({
      gtrackLanes: { lanes: [LANE], journalAt: null },
      laneSpectrumRange: RANGE_RAW,
      mixExcluded: { excluded: [2], journalAt: null },
    })
    expect(lanesRead).toEqual([])
    expect(mixStamps).toEqual([])
  })

  test('документ из заготовки: раскладка не разбирается и не засевается, прочее — как всегда', async () => {
    const path = pathOf('template')
    putLocal('gtrack-lanes', path, [LANE])
    const seeded = storeFor(path)
    await read(seeded.store, path, true)
    expect(await written(path)).toEqual({})

    disk.set(idOf(path), { gtrackLanes: { lanes: [LANE], journalAt: null }, laneSpectrumWindow: { 1: 2048 } })
    const stored = storeFor(path)
    await read(stored.store, path, true)
    expect(stored.lanesRead).toEqual([])
    expect(stored.store.getLaneSpectrumWindow(1)).toBe(2048)
    await read(stored.store, path)
    expect(stored.lanesRead).toEqual([{ lanes: [LANE], journalAt: null }]) // тот же файл без заготовки
  })

  test('ответы придержаны до release, а ненужное восстановление и stopReads их не принимают', async () => {
    const path = pathOf('held')
    disk.set(idOf(path), { laneSpectrumWindow: { 1: 2048 } })
    const { store } = storeFor(path)
    const reads = store.startReads(path, () => true, false)
    await Promise.all(reads.ready)
    expect(store.getLaneSpectrumWindow(1)).toBeNull()
    reads.release()
    expect(store.getLaneSpectrumWindow(1)).toBe(2048)

    const stale = storeFor(path).store
    const staleReads = stale.startReads(path, () => false, false)
    await Promise.all(staleReads.ready)
    staleReads.release()
    expect(stale.getLaneSpectrumWindow(1)).toBeNull()

    const stopped = storeFor(path).store
    const stoppedReads = stopped.startReads(path, () => true, false)
    stopped.stopReads()
    await Promise.all(stoppedReads.ready)
    stoppedReads.release()
    expect(stopped.getLaneSpectrumWindow(1)).toBeNull()
  })
})
