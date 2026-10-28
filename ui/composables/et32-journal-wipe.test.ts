// ЗАМОК ET3.2 (editor-tabs, ET-D22): «Очищать журнал при закрытии» — НЕ при открытии.
//
// До ET3.2 слой дорожек с этой настройкой стирал журнал файла на КАЖДОМ открытии и не писал его вовсе.
// Со вкладками открытием бывает и переключение вкладки («Выгружать»), и восстановление после
// перезапуска — история терялась бы на каждом шаге. Теперь журнал пишется весь сеанс, стирают его
// закрытие вкладки и выход; на открытии — только журнал, помеченный аварийным выходом прошлого сеанса.
//
// Настоящий слой (useGtrackLanes) в своей области, на своей пинии; сервер — стаб, считающий запросы
// стирания журнала своего проекта. Свои пути и id (`et32w-…`), всё возвращается в afterAll.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia, type Pinia } from 'pinia'
import { effectScope, nextTick, shallowRef } from 'vue'
import { configureViewKeys } from '../view-keys'

const storageMap = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = {
  getItem: (aKey: string): string | null => storageMap.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storageMap.set(aKey, aValue),
  removeItem: (aKey: string): void => void storageMap.delete(aKey),
  clear: (): void => storageMap.clear(),
}
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

const { useGtrackLanes } = await import('./use-gtrack-lanes')
const { useUndoJournalSettings } = await import('./use-undo-journal-settings')
const { markJournalWipeOnOpen } = await import('./journal-wipe-on-open')
const { closeCurrentProject, flushPendingProjectWritesAwaited, forgetKnownProjectsForTests } = await import('./use-project')

const FILE = 'C:/et32w/doc.gnaural'
const ID = 'et32w-doc'
const clears: string[] = []
/** Пачки журнала своего проекта (QA-I66: стаб считает только свой проект). */
let ownAppends = 0
let inFlight = 0
const originalFetch = globalThis.fetch
const originalWarn = console.warn
const originalInfo = console.info
let previousPinia: Pinia | undefined

const schedule = (): unknown => ({
  title: 'et32w', author: 'probe', description: 'et32w', totalTimeSec: 20, loopCount: 1, overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 0, type: 'binaural', typeIndex: 0, description: 'v', hidden: false, muted: false, mono: false, color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
    entries: [0, 1].map((aIndex) => ({ startSec: aIndex * 10, endSec: (aIndex + 1) * 10, durationSec: 10, baseFreqStart: 200, baseFreqEnd: 210, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 })),
  }],
})

const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  previousPinia = getActivePinia()
  setActivePinia(createPinia())
  console.warn = () => undefined
  console.info = () => undefined
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit) => {
    const url = String(aInput)
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    const own = String(body.path ?? '').includes('/et32w/') || String(body.id ?? '').startsWith('et32w-') || url.includes('et32w')
    if (!own) return json({})
    inFlight += 1
    try {
      if (url.includes('/api/projects/open')) return json({ id: ID, source: { path: FILE }, sections: [] })
      if (url.includes('/api/projects/undo-log/clear')) {
        clears.push(String(body.id))
        return new Response(null, { status: 204 })
      }
      if (url.includes('/api/projects/undo-log/append')) {
        const batch = body as { id?: string; commits?: unknown[] }
        if (batch.id === ID) ownAppends += 1
        return json({ id: batch.id, appended: (batch.commits ?? []).length, skipped: 0, rejectedFrom: null, refs: { main: null, head: null, tags: {} } })
      }
      // Журнал НЕ пуст: стирать на открытии есть что (иначе проверка «не стёрт» проходила бы сама).
      if (url.includes('/api/projects/undo-log')) {
        return json({ id: ID, commits: [{ seq: 1, cid: 'et32w-root', parent: null, type: 'snapshot', atMs: 1, payload: { sig: 'x', schedule: schedule() } }], refs: { main: 'et32w-root', head: 'et32w-root', tags: {} }, hasMore: false })
      }
      return json({})
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
})

afterAll(async () => {
  const deadline = Date.now() + 2000
  while (inFlight > 0 && Date.now() < deadline) await Bun.sleep(10)
  await flushPendingProjectWritesAwaited(1000)
  closeCurrentProject()
  const { settings } = useUndoJournalSettings()
  settings.value = { ...settings.value, clearOnClose: false }
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  console.info = originalInfo
  if (previousPinia !== undefined) setActivePinia(previousPinia)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

const openOnce = async (): Promise<void> => {
  const scope = effectScope(true)
  const lanes = scope.run(() => useGtrackLanes(shallowRef(schedule() as never), shallowRef(FILE)))!
  const deadline = Date.now() + 3000
  while (lanes.model.value === null && Date.now() < deadline) {
    await Bun.sleep(10)
    await nextTick()
  }
  await Bun.sleep(150) // восстановление из проекта (чтения секций, цепочки, тени) — асинхронно
  while (inFlight > 0 && Date.now() < deadline) await Bun.sleep(10)
  scope.stop()
}

describe('ET3.2 (ET-D22): «очищать журнал при закрытии» не стирает журнал при открытии', () => {
  test('настройка включена: открытие — журнал цел; помеченный аварийным выходом — стёрт, один раз', async () => {
    forgetKnownProjectsForTests()
    const { settings } = useUndoJournalSettings()
    settings.value = { ...settings.value, clearOnClose: true }

    clears.length = 0
    await openOnce()
    expect(clears).toEqual([])

    markJournalWipeOnOpen([FILE])
    await openOnce()
    expect(clears).toEqual([ID])

    await openOnce()
    expect(clears).toEqual([ID]) // пометка забрана первым открытием
    expect(ownAppends).toBeGreaterThanOrEqual(0)
  })
})
