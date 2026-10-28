// ЗАМОК ET4.2 (план editor-tabs, ET-D4, ET-D16): НАСТРОЙКА РЕЖИМА ФОНА И КОНФЛИКТ ФАЙЛА В ФОНОВОЙ ВКЛАДКЕ.
//
// Что запирается:
//   * настройка: по умолчанию «Модель и картинка»; смена пишет ref и localStorage (`<префикс>editor-background-mode`);
//     сохранённое значение читается при первом обращении; негодное — остаётся умолчание; реестр слоёв
//     подгружает сохранённое ДО первой сверки; смена режима доходит до реестра сразу (слой фоновой вкладки уходит);
//   * подписки на файлы: за какими .gnaural следит страница (показанный + фоновые вкладки, кроме «Выгружать»);
//   * конфликт в фоне (ET-D16): слой фоновой вкладки С правками поднимает `fileConflict` (значок на вкладке —
//     `tabPathsWithConflict` + `hasConflictTab`), диалог не открывается, пока панель не активна, и открывается
//     один раз при активации; слой БЕЗ правок принимает внешнюю версию молча.
//
// Реестр слоёв строится свой (как в editor-tabs-lanes.test.ts): на своей пинии, в своей области. Сеть — стаб,
// расписание — шов `audioApi.fetchSchedule`.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia, type Pinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'
import { configureViewKeys } from '../view-keys'

const storageMap = new Map<string, string>()
const globals = globalThis as unknown as { localStorage?: unknown; window?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = {
  getItem: (aKey: string): string | null => storageMap.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storageMap.set(aKey, aValue),
  removeItem: (aKey: string): void => void storageMap.delete(aKey),
  clear: (): void => storageMap.clear(),
}
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const { useAudioStore } = await import('../stores/audio')
const {
  DEFAULT_BACKGROUND_TAB_MODE,
  backgroundTabMode,
  parseBackgroundTabMode,
  resetBackgroundTabModeForTests,
  scheduleSubscriptionPaths,
  useBackgroundTabMode,
} = await import('./background-tab-mode')
const { audioApi } = await import('../audio-api')
const { closeCurrentProject, flushPendingProjectWritesAwaited } = await import('./use-project')
const { buildGtrackLanesRegistry } = await import('./use-gtrack-lanes')
const { tabPathsWithConflict, watchFileConflictPrompt } = await import('./editor-tab-conflict')
const { hasConflictTab } = await import('./editor-tab-strip-rules')
const { isSameProjectPath } = await import('./project-name-rules')

type Schedule = Awaited<ReturnType<typeof audioApi.fetchSchedule>>

const STORAGE_KEY = 'mindwave-editor-background-mode'
const mutableAudioApi = audioApi as unknown as { fetchSchedule: typeof audioApi.fetchSchedule }
const originalFetchSchedule = mutableAudioApi.fetchSchedule

const A = 'C:/tabs-et42/a.gnaural'
const B = 'C:/tabs-et42/b.gnaural'
const C = 'C:/tabs-et42/c.gnaural'
/** Что «лежит на диске» у каждого файла: база частоты первого сегмента. Тест двигает её — это внешняя правка. */
const diskBase = new Map<string, number>()

const scheduleFixture = (aBase: number): Schedule => ({
  title: 'et42',
  author: 'probe',
  description: 'et42',
  totalTimeSec: 40,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [{
    id: 0,
    type: 'binaural',
    typeIndex: 0,
    description: 'BinauralBeat Tone Voice',
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 40,
    entryCount: 4,
    entries: [0, 1, 2, 3].map((aIndex) => ({
      startSec: aIndex * 10,
      endSec: (aIndex + 1) * 10,
      durationSec: 10,
      baseFreqStart: aBase + aIndex * 10,
      baseFreqEnd: aBase + (aIndex + 1) * 10,
      beatFreqHalfStart: 5,
      beatFreqHalfEnd: 5,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  }],
}) as unknown as Schedule

let previousPinia: Pinia | undefined
const UNDO_SETTLE_MS = 700
/** Пачки журнала, ушедшие в проекты ЭТОГО файла (`et42-…`): очередь журнала — модуль на весь прогон (QA-I66). */
const ownBatches: { readonly id: string; readonly commits: number }[] = []

beforeAll(() => {
  previousPinia = getActivePinia()
  console.info = () => { /* слои рассказывают о себе; проверки читают состояние, не текст */ }
  console.warn = () => { /* шум слоёв не предмет этого замка */ }
  const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })
  const projectIdOf = (aPath: string): string => `et42-${aPath.slice(aPath.lastIndexOf('/') + 1, -'.gnaural'.length)}`
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/projects/open')) {
      const body = JSON.parse(String(aInit?.body ?? '{}')) as { path?: string }
      const path = body.path ?? A
      return json({
        id: projectIdOf(path),
        dir: `C:/probe/projects/${projectIdOf(path)}`,
        source: { path, name: path.slice(path.lastIndexOf('/') + 1), bytes: 1, mtimeMs: 1000, hash: 'et42' },
        sourceStatus: 'ok',
        createdAt: '2026-10-28',
        updatedAt: '2026-10-28',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string; commits?: unknown[] }
      // Считаем только СВОИ проекты: сюда приезжают и пачки соседних файлов прогона.
      if (batch.id?.startsWith('et42-') === true) ownBatches.push({ id: batch.id, commits: (batch.commits ?? []).length })
      return json({ id: batch.id, appended: (batch.commits ?? []).length, skipped: 0, rejectedFrom: null, refs: { main: null, head: null, tags: {} } })
    }
    if (url.includes('/api/projects/undo-log')) return json({ commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    if (url.includes('/api/projects/section')) return json({ section: null })
    return json({})
  }) as unknown as typeof fetch
  mutableAudioApi.fetchSchedule = async (aPath: string): Promise<Schedule> => scheduleFixture(diskBase.get(aPath) ?? 300)
})

afterEach(() => {
  closeCurrentProject()
  diskBase.clear()
  storageMap.clear()
  resetBackgroundTabModeForTests()
})

afterAll(async () => {
  await Bun.sleep(UNDO_SETTLE_MS)
  await flushPendingProjectWritesAwaited(2000)
  mutableAudioApi.fetchSchedule = originalFetchSchedule
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  if (previousPinia !== undefined) setActivePinia(previousPinia)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

const until = async (aCond: () => boolean, aMs = 4000): Promise<boolean> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(20)
    await nextTick()
  }
  return aCond()
}

describe('ET4.2 (ET-D4): настройка режима фоновой вкладки', () => {
  test('по умолчанию «Модель и картинка»; смена пишет ref и localStorage', () => {
    resetBackgroundTabModeForTests()
    const mode = useBackgroundTabMode()
    expect(mode).toBe(backgroundTabMode)
    expect(mode.value).toBe('model-and-frame')
    expect(DEFAULT_BACKGROUND_TAB_MODE).toBe('model-and-frame')
    // Подгрузка умолчания ничего не пишет: сохранённого нет — и хранилище пусто.
    expect(storageMap.has(STORAGE_KEY)).toBe(false)
    mode.value = 'unload'
    expect(storageMap.get(STORAGE_KEY)).toBe('unload')
    mode.value = 'keep-all'
    expect(storageMap.get(STORAGE_KEY)).toBe('keep-all')
    mode.value = 'model-and-frame'
    expect(storageMap.get(STORAGE_KEY)).toBe('model-and-frame')
  })

  test('сохранённое значение читается при первом обращении; негодное — остаётся умолчание', () => {
    for (const stored of ['unload', 'keep-all', 'model-and-frame'] as const) {
      resetBackgroundTabModeForTests()
      storageMap.set(STORAGE_KEY, stored)
      expect(useBackgroundTabMode().value).toBe(stored)
    }
    for (const garbage of ['banana', '', '"unload"', '{"mode":"unload"}', 'UNLOAD']) {
      resetBackgroundTabModeForTests()
      storageMap.set(STORAGE_KEY, garbage)
      expect(useBackgroundTabMode().value).toBe('model-and-frame')
    }
    expect(parseBackgroundTabMode(null)).toBeNull()
    expect(parseBackgroundTabMode(5)).toBeNull()
    expect(parseBackgroundTabMode('keep-all')).toBe('keep-all')
  })

  test('реестр слоёв подгружает сохранённый режим ДО первой сверки и видит смену сразу', async () => {
    setActivePinia(createPinia())
    const audio = useAudioStore()
    const scope = effectScope(true)
    resetBackgroundTabModeForTests()
    storageMap.set(STORAGE_KEY, 'unload')
    try {
      const registry = scope.run(buildGtrackLanesRegistry)!
      expect(backgroundTabMode.value).toBe('unload') // реестр сам прочёл хранилище

      // Режим «Выгружать» из хранилища: уход в фон слой отдаёт.
      audio.selectExternalPath(A, 'gnaural')
      await audio.loadGnauralSchedule(A)
      expect(await until(() => registry.forTab(A) !== null)).toBe(true)
      audio.selectExternalPath(B, 'gnaural')
      await audio.loadGnauralSchedule(B)
      expect(await until(() => registry.forTab(B) !== null)).toBe(true)
      expect(registry.forTab(A)).toBeNull()

      // Смена в настройке действует сразу: «Модель и картинка» — следующая уходящая вкладка слой держит…
      useBackgroundTabMode().value = 'model-and-frame'
      audio.selectExternalPath(A, 'gnaural')
      expect(await until(() => registry.forTab(A) !== null && registry.active.value === registry.forTab(A))).toBe(true)
      expect(registry.forTab(B)).not.toBeNull()
      // …и обратно «Выгружать» — фоновый слой B уходит сразу, без переключения вкладок.
      useBackgroundTabMode().value = 'unload'
      expect(await until(() => registry.forTab(B) === null)).toBe(true)
      expect(registry.forTab(A)).not.toBeNull()
    } finally {
      scope.stop()
    }
  })
})

describe('ET4.2 (ET-D16): за какими файлами следит страница', () => {
  const tabs = [
    { path: 'C:/x/a.gnaural', fileKind: 'gnaural' },
    { path: 'C:/x/b.gnaural', fileKind: 'gnaural' },
    { path: 'C:/x/s.wav', fileKind: 'wav' },
  ]
  test('«Модель и картинка» и «Держит всё»: показанный и фоновые gnaural; «Выгружать»: только показанный', () => {
    expect(scheduleSubscriptionPaths('C:/x/a.gnaural', tabs, 'model-and-frame', isSameProjectPath)).toEqual(['C:/x/a.gnaural', 'C:/x/b.gnaural'])
    expect(scheduleSubscriptionPaths('C:/x/b.gnaural', tabs, 'keep-all', isSameProjectPath)).toEqual(['C:/x/b.gnaural', 'C:/x/a.gnaural'])
    expect(scheduleSubscriptionPaths('C:/x/a.gnaural', tabs, 'unload', isSameProjectPath)).toEqual(['C:/x/a.gnaural'])
    // Показан не gnaural (wav): «Выгружать» следить не за чем, остальные режимы — за вкладками gnaural.
    expect(scheduleSubscriptionPaths(null, tabs, 'unload', isSameProjectPath)).toEqual([])
    expect(scheduleSubscriptionPaths(null, tabs, 'model-and-frame', isSameProjectPath)).toEqual(['C:/x/a.gnaural', 'C:/x/b.gnaural'])
  })
  test('один документ другим написанием пути — одна подписка', () => {
    expect(scheduleSubscriptionPaths('c:\\X\\A.gnaural', tabs, 'model-and-frame', isSameProjectPath)).toEqual(['c:\\X\\A.gnaural', 'C:/x/b.gnaural'])
  })
})

describe('ET4.2 (ET-D16): конфликт в фоне — молча без правок, значок и плашка при активации с правками', () => {
  test('фоновый слой с правками поднимает конфликт БЕЗ диалога у активной вкладки; без правок — молчаливая перезагрузка', async () => {
    setActivePinia(createPinia())
    const audio = useAudioStore()
    const scope = effectScope(true)
    diskBase.set(A, 200)
    diskBase.set(B, 300)
    diskBase.set(C, 300)
    try {
      const registry = scope.run(buildGtrackLanesRegistry)!

      // --- A: правка (не записана), затем C: чистая, затем B — активная; A и C в фоне -----------------
      audio.selectExternalPath(A, 'gnaural')
      await audio.loadGnauralSchedule(A)
      expect(await until(() => registry.forTab(A)?.model.value !== null && registry.forTab(A)?.model.value !== undefined)).toBe(true)
      const layerA = registry.forTab(A)!
      expect(layerA.applyEditTransaction((aModel) => { aModel.movePoint(0, 1, 12, 'baseFreq', 777) }, 'point-edit')).toBe(true)
      expect(layerA.dirty.value).toBe(true)

      audio.selectExternalPath(C, 'gnaural')
      await audio.loadGnauralSchedule(C)
      expect(await until(() => registry.forTab(C)?.model.value != null)).toBe(true)
      const layerC = registry.forTab(C)!
      expect(layerC.dirty.value).toBe(false)
      const modelCBefore = layerC.model.value

      audio.selectExternalPath(B, 'gnaural')
      await audio.loadGnauralSchedule(B)
      expect(await until(() => registry.active.value === registry.forTab(B) && registry.forTab(B)?.model.value != null)).toBe(true)
      const layerB = registry.forTab(B)!
      expect(registry.forTab(A)).toBe(layerA) // оба в фоне, слои живы
      expect(registry.forTab(C)).toBe(layerC)
      expect(tabPathsWithConflict(registry.mounted.value)).toEqual([]) // пока конфликтов нет

      // Панели вкладок (их наблюдатель диалога): A и C — фон, B — активна.
      const shownA: string[] = []
      const shownB: string[] = []
      const panelActiveA = ref(false)
      const panelActiveB = ref(true)
      scope.run(() => {
        watchFileConflictPrompt(() => layerA.fileConflict.value, panelActiveA, (aConflict) => void shownA.push(aConflict.path))
        watchFileConflictPrompt(() => layerB.fileConflict.value, panelActiveB, (aConflict) => void shownB.push(aConflict.path))
      })

      // --- внешняя правка обоих фоновых файлов (A с правками, C без) --------------------------------
      diskBase.set(A, 250)
      diskBase.set(C, 500)
      await audio.loadGnauralSchedule(A, true, 'ws-watcher')
      await audio.loadGnauralSchedule(C, true, 'ws-watcher')

      // A: перезагрузка удержана, конфликт поднят, модель хранит НАШУ правку.
      expect(await until(() => layerA.fileConflict.value !== null)).toBe(true)
      expect(layerA.fileConflict.value!.path).toBe(A)
      expect(layerA.getVoice(0)!.points[1]!.baseFreq).toBe(777)
      // C: принято молча — конфликта нет, модель перестроена на внешнюю версию.
      expect(await until(() => layerC.getVoice(0)?.points[0]?.baseFreq === 500)).toBe(true)
      expect(layerC.fileConflict.value).toBeNull()
      expect(layerC.model.value).not.toBe(modelCBefore)
      expect(layerB.fileConflict.value).toBeNull()

      // Значок: ровно у вкладки A (по слоям реестра, чьи панели в фоне).
      const conflictPaths = tabPathsWithConflict(registry.mounted.value)
      expect(conflictPaths).toEqual([A])
      expect(hasConflictTab(A, conflictPaths)).toBe(true)
      expect(hasConflictTab('c:\\TABS-ET42\\A.gnaural', conflictPaths)).toBe(true) // путь сверяется правилом проекта
      expect(hasConflictTab(B, conflictPaths)).toBe(false)
      expect(hasConflictTab(C, conflictPaths)).toBe(false)

      // Диалог: панель A в фоне — не открывается (активную B не прерываем); у B конфликта нет.
      await nextTick()
      expect(shownA).toEqual([])
      expect(shownB).toEqual([])

      // --- активация A: диалог открывается ОДИН раз, значок остаётся, пока выбор не сделан ------------
      panelActiveA.value = true
      await nextTick()
      expect(shownA).toEqual([A])
      expect(tabPathsWithConflict(registry.mounted.value)).toEqual([A])
      panelActiveA.value = false // ушла и вернулась: тот же конфликт второй диалог не открывает
      await nextTick()
      panelActiveA.value = true
      await nextTick()
      expect(shownA).toEqual([A])

      // --- «перечитать»: конфликт снят, значок гаснет, внешняя версия принята -----------------------
      layerA.resolveFileConflict('reload')
      expect(await until(() => layerA.fileConflict.value === null && layerA.getVoice(0)?.points[0]?.baseFreq === 250)).toBe(true)
      expect(tabPathsWithConflict(registry.mounted.value)).toEqual([])
      await nextTick()
      expect(shownA).toEqual([A])
      // Правка фоновой вкладки A ушла в журнал ЕЁ проекта (слой жив и пишет, пока вкладка в фоне).
      expect(await until(() => ownBatches.some((aBatch) => aBatch.id === 'et42-a'))).toBe(true)
    } finally {
      scope.stop()
    }
  })

  test('диалог: конфликт, возникший у НЕактивной панели, ждёт активации; у активной открывается сразу, одно появление — один диалог', async () => {
    const source = ref<{ path: string } | null>(null)
    const active = ref(true)
    const shown: string[] = []
    const scope = effectScope(true)
    scope.run(() => watchFileConflictPrompt(() => source.value, active, (aConflict) => void shown.push(aConflict.path)))
    try {
      // Активная: сразу.
      source.value = { path: 'one' }
      await nextTick()
      expect(shown).toEqual(['one'])
      // Обновление pendingData внутри того же конфликта (новое значение, не null) — нового диалога нет.
      source.value = { path: 'one' }
      await nextTick()
      expect(shown).toEqual(['one'])
      // Выбор сделан (null), потом панель уходит в фон; новый конфликт в фоне ждёт.
      source.value = null
      await nextTick()
      active.value = false
      source.value = { path: 'two' }
      await nextTick()
      expect(shown).toEqual(['one'])
      active.value = true
      await nextTick()
      expect(shown).toEqual(['one', 'two'])
    } finally {
      scope.stop()
    }
  })
})
