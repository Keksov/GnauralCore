// ЗАМОК F-0111 (editor-tabs ET2.5) — ОКНО ВИДА ВОССТАНАВЛИВАЕТСЯ И ТОГДА, КОГДА ПОВЕРХНОСТЬ МОНТИРУЕТСЯ С
// УЖЕ ОТКРЫТЫМ ФАЙЛОМ.
//
// Находка. С ET2.5 панель дорожек монтируется по вкладке: при монтировании путь файла уже стоит и потом
// не меняется. `bindProjectViewState` реагировал только на СМЕНУ пути — восстановления не было вовсе, а
// «весь вид», который поверхность ставит поверх null, уходил записью поверх сохранённого окна файла
// (T-102 на корпусе: отравленное окно `viewTracks` переписывалось к посеву ещё до отката).
//
// Настоящие use-project и use-project-view-state; подменён `fetch` (сервер секций по id проекта).
// Свои пути (`C:\et25v\…`), стаб отвечает только своим, всё возвращается в afterAll.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { effectScope, nextTick, ref } from 'vue'

import { closeCurrentProject, flushPendingProjectWritesAwaited, forgetKnownProjectsForTests, isolateSectionWritesForTests } from './use-project'
import { bindProjectViewState } from './use-project-view-state'
import type { WriteRetryClock } from './write-retry'

const TAG = 'et25v'
const PATH = `C:\\${TAG}\\mounted.gnaural`
const ID = `${TAG}-mounted`
const SECTION = 'viewEt25v'
const STORED = { time: { startSec: 100, endSec: 200 }, freq: { lo: 0.2, hi: 0.6 } }

const sectionPosts: { readonly name: string; readonly value: unknown }[] = []
let inFlight = 0
const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
const originalFetch = globalThis.fetch
let restoreSections: (() => void) | null = null
const idleClock: WriteRetryClock = { now: () => Date.now(), setTimeout: () => 0, clearTimeout: () => undefined }

async function until(aCondition: () => boolean, aMs = 3000): Promise<boolean> {
  const deadline = Date.now() + aMs
  while (!aCondition() && Date.now() < deadline) await Bun.sleep(5)
  return aCondition()
}

beforeAll(() => {
  restoreSections = isolateSectionWritesForTests(idleClock)
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const url = String(aInput)
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    const query = new URL(url, 'http://et25v.local').searchParams
    const own = String(body.path ?? '').includes(`\\${TAG}\\`) || String(body.id ?? query.get('id') ?? '').startsWith(`${TAG}-`)
    if (!own) return await originalFetch(aInput as RequestInfo, aInit)
    inFlight += 1
    try {
      const path = url.split('?')[0]
      if (path === '/api/projects/open') return json({ id: ID, source: { path: PATH }, sections: [SECTION] })
      if (path === '/api/projects/section' && aInit?.method === 'POST') {
        sectionPosts.push({ name: String(body.name), value: body.value })
        return json({ id: ID, sections: [body.name] })
      }
      if (path === '/api/projects/section') return json({ id: ID, name: query.get('name'), value: query.get('name') === SECTION ? STORED : null })
      return json(null)
    } finally {
      inFlight -= 1
    }
  }) as unknown as typeof fetch
})

beforeEach(() => {
  closeCurrentProject()
  forgetKnownProjectsForTests()
  sectionPosts.length = 0
})

afterAll(async () => {
  await until(() => inFlight === 0)
  await flushPendingProjectWritesAwaited(1000)
  await until(() => inFlight === 0)
  closeCurrentProject()
  restoreSections?.()
  globalThis.fetch = originalFetch
})

describe('F-0111: поверхность, смонтированная с открытым файлом, восстанавливает его окно', () => {
  test('путь уже стоит при привязке: окно и частота файла восстановлены, «весь вид» поверхности их не перезаписал', async () => {
    const filePath = ref<string | null>(PATH) // смонтировано по вкладке: путь стоит до привязки
    const view = ref<{ startSec: number; endSec: number } | null>(null)
    const freq = ref<{ lo: number; hi: number } | null>(null)
    const scope = effectScope(true)
    scope.run(() => {
      bindProjectViewState({ sectionName: SECTION, filePath: () => filePath.value, view, freqView: freq })
    })
    try {
      // Поверхность узнала длительность и ставит «весь вид» поверх null — инициализация, не жест.
      view.value = { startSec: 0, endSec: 600 }
      await nextTick()
      expect(await until(() => view.value?.startSec === 100)).toBe(true)
      expect({ view: view.value, freq: freq.value }).toEqual({ view: STORED.time, freq: STORED.freq })
      await flushPendingProjectWritesAwaited(1000)
      // Ни одной записи секции «весь вид» поверх сохранённого окна.
      expect(sectionPosts.filter((aPost) => aPost.name === SECTION && (aPost.value as { time?: { startSec?: number } } | null)?.time?.startSec === 0)).toEqual([])
    } finally {
      scope.stop()
    }
  })
})
