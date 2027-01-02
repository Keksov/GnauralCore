// ui-profiles UIP3.8 (UIP-D15) — ЗАМОК: вид файла. Проект со своим видом читает и пишет только его, прочие — общий; пока
// вид неизвестен, ничего не меняется и не теряется; ответ сервера старше записи страницы её не перекрывает.
// Настоящие: очередь секций и открытие проектов (use-project), хранилище вида, привязка значения. Подменены сервер и
// localStorage.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'

import { projectApi } from '../project-api'
import type { NewProjectDefaults } from './noname-template'
import { configureViewKeys } from '../view-keys'
import { collectViewInForce, setViewInForceFile } from '../ui-profiles/view-in-force'
import { fileViewSource, followFileView, forgetFileViewsForTests, readFileView, writeFileView } from './file-view'
import { useFileViewValue } from './file-view-value'
import {
  closeCurrentProject, flushPendingProjectWritesAwaited, forgetKnownProjectsForTests, getProjectForPath, isolateSectionWritesForTests,
  openProjectForFile,
} from './use-project'
import { realWriteRetryClock } from './write-retry'

const A = 'C:/uip38/a.gnaural'
const B = 'C:/uip38/b.gnaural'
const C = 'C:/uip38/c.gnaural'
const WAVE = 'tracks-waveform'
const HEIGHTS = 'tracks-waveform-track-heights'
const MODE = 'panel-track-list-mode'
type Own = Record<string, string>

const globals = globalThis as { localStorage?: unknown }
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const realFetch = globalThis.fetch
const previousKeys = configureViewKeys((aRest) => `uip38-${aRest}`)
const common = new Map<string, string>()
/** Свой вид проектов на «сервере», по пути; нет записи — своего вида нет. */
const own = new Map<string, Own>()
let puts: { readonly id: string; readonly value: unknown }[]
let gateOpen: Promise<void> | null
let gatePut: Promise<void> | null
let openStatus: number
const idOf = (aPath: string): string => `uip38-${aPath.split('/').pop()!}`
const pathOf = (aId: string): string => `C:/uip38/${aId.slice('uip38-'.length)}`
const infoOf = (aPath: string) =>
  ({ id: idOf(aPath), dir: '', source: { path: aPath }, sections: [], ...(own.has(aPath) ? { ownView: { ...own.get(aPath)! } } : {}) })

const server = async (aUrl: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = new URL(String(aUrl), 'http://127.0.0.1')
  const body = typeof aInit?.body === 'string' ? JSON.parse(aInit.body) as Record<string, any> : {}
  if (url.pathname === '/api/projects/open' && String(body.path).includes('uip38')) {
    const answer = infoOf(body.path as string) // снят сейчас, придёт позже
    const gate = gateOpen
    await gate
    return openStatus === 200 ? Response.json(answer) : Response.json({ error: 'refused' }, { status: openStatus })
  }
  if (url.pathname === '/api/projects/section' && aInit?.method === 'POST' && String(body.id).startsWith('uip38')) {
    await gatePut
    puts.push({ id: body.id as string, value: body.value })
    own.set(pathOf(body.id as string), body.value as Own)
    return Response.json({})
  }
  return realFetch(aUrl as string, aInit)
}

let restoreSections: (() => void) | undefined
let scope: EffectScope
beforeEach(() => {
  common.clear()
  own.clear()
  puts = []
  gateOpen = null
  gatePut = null
  openStatus = 200
  globals.localStorage = {
    getItem: (aKey: string) => common.get(aKey) ?? null,
    setItem: (aKey: string, aValue: string) => { common.set(aKey, aValue) },
  }
  globalThis.fetch = Object.assign(server, { preconnect: realFetch.preconnect }) as typeof fetch
  restoreSections?.()
  restoreSections = isolateSectionWritesForTests(realWriteRetryClock)
  closeCurrentProject()
  forgetKnownProjectsForTests()
  forgetFileViewsForTests()
  scope?.stop()
  scope = effectScope()
})
afterAll(() => {
  scope.stop()
  restoreSections?.()
  setViewInForceFile(() => null)
  globalThis.fetch = realFetch
  configureViewKeys(previousKeys)
  if (real === undefined) delete globals.localStorage
  else Object.defineProperty(globalThis, 'localStorage', real)
})
/** Записи ставятся в очередь через микротакты открытия проекта. */
const landed = async (): Promise<void> => {
  await nextTick()
  await new Promise((aResolve) => setTimeout(aResolve, 0))
  await flushPendingProjectWritesAwaited()
}

describe('чей вид', () => {
  test('свой — только из проекта, нет имени — умолчание программы; прочие файлы — общий; правка идёт туда же', async () => {
    common.set(`uip38-${WAVE}`, 'общая')
    common.set(`uip38-${HEIGHTS}`, '[1]')
    own.set(A, { [WAVE]: 'своя' })
    await openProjectForFile(A)
    await openProjectForFile(B)
    expect([readFileView(A, WAVE), readFileView(A, HEIGHTS)]).toEqual(['своя', null])
    expect([readFileView(B, WAVE), readFileView(B, HEIGHTS), readFileView(null, WAVE)]).toEqual(['общая', '[1]', 'общая'])

    writeFileView(A, HEIGHTS, '[2]')
    await landed()
    expect(own.get(A)).toEqual({ [WAVE]: 'своя', [HEIGHTS]: '[2]' })
    expect(common.get(`uip38-${HEIGHTS}`)).toBe('[1]')
    writeFileView(B, HEIGHTS, '[3]')
    await landed()
    expect([own.has(B), common.get(`uip38-${HEIGHTS}`), readFileView(A, HEIGHTS)]).toEqual([false, '[3]', '[2]'])
  })

  test('общее у всех проектов своим не бывает; «отсоединена» в проект не пишется, в общий вид — как прежде', async () => {
    own.set(A, {})
    await openProjectForFile(A)
    await getProjectForPath(B)
    writeFileView(A, 'spectrogram-settings', '{}')
    for (const path of [A, B]) writeFileView(path, MODE, 'detached')
    await landed()
    expect(puts).toEqual([])
    expect(Object.fromEntries(common)).toEqual({ 'uip38-spectrogram-settings': '{}', [`uip38-${MODE}`]: 'detached' })
  })

  test('профиль берёт вид активного файла', async () => {
    common.set(`uip38-${HEIGHTS}`, '[1]')
    common.set('uip38-follow-viewport', 'on')
    own.set(A, { [HEIGHTS]: '[2]' })
    await openProjectForFile(A)
    setViewInForceFile(() => A)
    expect(collectViewInForce()).toMatchObject({ [HEIGHTS]: '[2]', 'follow-viewport': 'on' })
    setViewInForceFile(() => B)
    expect(collectViewInForce()).toMatchObject({ [HEIGHTS]: '[1]' })
  })
})

describe('вид ещё неизвестен', () => {
  for (const [aTitle, aOwn] of [['свой', { [WAVE]: 'своя' } as Own], ['общий', null]] as const) {
    test(`правка ждёт и ложится в ${aTitle}`, async () => {
      if (aOwn !== null) own.set(A, aOwn)
      let open = (): void => undefined
      gateOpen = new Promise((aResolve) => { open = aResolve })
      const opening = openProjectForFile(A)
      writeFileView(A, HEIGHTS, '[5]')
      expect([common.size, readFileView(A, HEIGHTS), fileViewSource(A).kind]).toEqual([0, '[5]', 'unknown'])
      open()
      await opening
      await landed()
      expect(readFileView(A, HEIGHTS)).toBe('[5]')
      expect(own.get(A)).toEqual(aOwn === null ? undefined : { ...aOwn, [HEIGHTS]: '[5]' })
      expect(common.get(`uip38-${HEIGHTS}`)).toBe(aOwn === null ? '[5]' : undefined)
    })
  }

  test('проект не открылся: в общий вид не пишется ничего', async () => {
    openStatus = 403
    await openProjectForFile(A)
    writeFileView(A, HEIGHTS, '[5]')
    await landed()
    expect([common.size, puts.length, fileViewSource(A)]).toEqual([0, 0, { kind: 'unknown', failed: true }])
  })
})

describe('ответ сервера и страница', () => {
  test('пока запись вида в пути или кончилась после вопроса, правда у страницы; иначе — у ответа (импорт с заменой)', async () => {
    own.set(A, { [WAVE]: '1' })
    await openProjectForFile(A)
    // Ответ снят до записи, пришёл после неё.
    let open = (): void => undefined
    gateOpen = new Promise((aResolve) => { open = aResolve })
    writeFileView(A, WAVE, '2')
    await nextTick()
    const reopening = openProjectForFile(A)
    await landedWhile(reopening, () => open())
    expect(readFileView(A, WAVE)).toBe('2')

    gateOpen = null
    own.set(A, { [WAVE]: 'импорт' })
    await openProjectForFile(A)
    expect(readFileView(A, WAVE)).toBe('импорт')
  })

  /** Открытие летит, запись успевает лечь, потом приходит ответ открытия. */
  async function landedWhile(aOpening: Promise<unknown>, aOpen: () => void): Promise<void> {
    setTimeout(aOpen, 700) // дебаунс секции — 500 мс
    await aOpening
    await landed()
    expect(puts.at(-1)?.value).toEqual({ [WAVE]: '2' })
  }

  test('«Очистить» снимает свой вид, показ меняется; переименование его несёт', async () => {
    own.set(A, { [WAVE]: '1' })
    await openProjectForFile(A)
    let shown = 0
    scope.run(() => followFileView(() => A, () => { shown += 1 }))
    writeFileView(A, WAVE, '2') // ждёт дебаунса — сброс выбрасывает
    own.delete(A)
    globalThis.fetch = Object.assign(async (aUrl: unknown, aInit?: RequestInit) =>
      String(aUrl).includes('reset-default') ? Response.json({ path: A, project: infoOf(A) })
        : String(aUrl).includes('/rename') ? Response.json({ path: C, project: { ...infoOf(C), ownView: { [WAVE]: 'переехал' } } })
          : server(aUrl, aInit), { preconnect: realFetch.preconnect }) as typeof fetch
    await projectApi.resetDefaultProject({} as NewProjectDefaults)
    expect([fileViewSource(A).kind, shown]).toEqual(['common', 1])
    await landed()
    expect(puts).toEqual([])
    await projectApi.renameProject(idOf(A), C)
    expect(readFileView(C, WAVE)).toBe('переехал')
  })
})

describe('показ', () => {
  const rig = () => {
    const path = ref<string | null>(null)
    const shows: string[] = []
    const value = scope.run(() => {
      followFileView(() => path.value, () => { shows.push(`${path.value?.slice(-9, -8)}:${readFileView(path.value, WAVE)}`) })
      return useFileViewValue<number[]>({
        name: HEIGHTS, filePath: () => path.value, parse: (aRaw) => aRaw === null ? [] : JSON.parse(aRaw) as number[],
        format: (aValue) => JSON.stringify(aValue), adjust: (aValue) => aValue.length === 0 ? [100] : aValue,
      })
    })!
    return { path, shows, ...value }
  }

  test('переход показывает вид файла и ничего не пишет; общий → общий — не показ; правка ложится в свой файл', async () => {
    common.set(`uip38-${WAVE}`, 'общая')
    common.set(`uip38-${HEIGHTS}`, '[1]')
    own.set(A, { [WAVE]: 'своя', [HEIGHTS]: '[7]' })
    for (const path of [A, B, C]) await openProjectForFile(path)
    const r = rig()
    const seen: number[][] = []
    for (const path of [B, C, A, B, A]) {
      r.path.value = path
      seen.push([...r.value.value])
    }
    expect(r.shows).toEqual(['a:своя', 'b:общая', 'a:своя'])
    expect(seen).toEqual([[1], [1], [7], [1], [7]])
    await landed()
    expect([puts.length, common.size]).toEqual([0, 2])

    r.value.value = [8]
    await landed()
    expect([own.get(A)?.[HEIGHTS], common.get(`uip38-${HEIGHTS}`)]).toEqual(['[8]', '[1]'])
  })

  test('подгонка программы — не правка: не пишется ни при приходе вида, ни после', async () => {
    own.set(A, {})
    const r = rig()
    r.path.value = A
    await openProjectForFile(A)
    expect(r.value.value).toEqual([100])
    r.adjustTo([100, 100])
    await landed()
    expect([puts.length, common.size]).toEqual([0, 0])
  })

  test('правка при неизвестном виде не остаётся на экране другого файла', async () => {
    own.set(A, { [WAVE]: 'своя' })
    await openProjectForFile(A)
    const r = rig()
    r.path.value = A
    gateOpen = new Promise(() => undefined)
    void openProjectForFile(B)
    r.path.value = B
    writeFileView(B, WAVE, 'правка в b')
    r.path.value = A
    expect(r.shows).toEqual(['a:своя', 'a:своя'])
  })
})
