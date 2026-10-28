// ЗАМОК ET2.2 (план editor-tabs, ET-D9): СЛОЙ ДОРОЖЕК НА ВКЛАДКУ, ФАСАД АКТИВНОЙ.
//
// Что запирается:
//   * два слоя (`useGtrackLanes`) не делят историю: правка и отмена в одном не видны в другом;
//   * отказ дельты (F-0003, JPI2.1) поднимает флаг СВОЕГО слоя, а не построенного последним (прежде
//     репортёр был одной глобальной ячейкой, которую забирал каждый новый слой);
//   * `pagehide` — по слою: остановленный слой свой слушатель снимает, живой — держит;
//   * подписки на события журнала (результат записи пачки, «проект исчез») — по слою: событие получает
//     слой СВОЕГО файла, остановленный слой отписан (прежде — одна ячейка, которую забирал последний слой);
//   * реестр вкладок: фасад (`useSharedGtrackLanes`) отдаёт слой АКТИВНОЙ вкладки и переключается вместе с
//     ней — и ref-члены фасада (наблюдатель, взятый ДО переключения, видит модель новой вкладки), и
//     функции; ушедшая вкладка отдаёт свой слой («Выгружать», ET-D4), возврат строит его заново.
//
// Общий реестр один на весь прогон `bun test` и приходит в файл с чужой моделью — здесь он не трогается:
// реестр строится свой (`buildGtrackLanesRegistry`), на своей пинии, в своей области, и останавливается
// целиком; прежняя активная пиния возвращается. Сеть — стаб, расписание — шов `audioApi.fetchSchedule`;
// проект (модульный синглтон `use-project`) закрывается после каждого теста.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia, type Pinia } from 'pinia'
import { effectScope, nextTick, shallowRef, watch } from 'vue'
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
const { backgroundTabMode } = await import('./background-tab-mode')
const { audioApi } = await import('../audio-api')
const { closeCurrentProject, flushPendingProjectWritesAwaited, queueProjectUndoLogCommitsFor } = await import('./use-project')
const { GTrackModel } = await import('./gtrack-model')
const { buildGtrackLanesRegistry, useGtrackLanes } = await import('./use-gtrack-lanes')

type Schedule = Awaited<ReturnType<typeof audioApi.fetchSchedule>>
type Lanes = ReturnType<typeof useGtrackLanes>

const mutableAudioApi = audioApi as unknown as { fetchSchedule: typeof audioApi.fetchSchedule }
const originalFetchSchedule = mutableAudioApi.fetchSchedule

const A = 'C:/tabs-et22/a.gnaural'
const B = 'C:/tabs-et22/b.gnaural'
/** Пара первого теста — свои проекты: его хвостовые пачки журнала не попадают в счёт второго. */
const A1 = 'C:/tabs-et22/a1.gnaural'
const B1 = 'C:/tabs-et22/b1.gnaural'

/** Один голос, четыре сегмента; база растёт с номером — у A и B разные значения. */
const scheduleFixture = (aBase: number): Schedule => ({
  title: 'et22',
  author: 'probe',
  description: 'et22',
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
/** Дебаунс журнала (250 мс) и секций (500 мс) с запасом: всё, что заведено тестами, успело встать в очередь. */
const UNDO_SETTLE_MS = 700
/** Пачки журнала, ушедшие в проекты этого файла (`et22-…`). */
const ownBatches: { readonly id: string; readonly commits: number }[] = []
/** Проекты, чьи пачки журнала стаб отвергает (rejectedFrom), и счёт отвергнутых. */
const rejectAppendFor = new Set<string>()
let rejectedAppends = 0

beforeAll(() => {
  previousPinia = getActivePinia()
  console.info = () => { /* слои рассказывают о себе; проверки читают состояние, не текст */ }
  console.warn = () => { /* отказ дельты честно кричит в консоль — здесь это предмет, а не шум */ }
  const json = (aBody: unknown): Response => new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })
  const projectIdOf = (aPath: string): string => `et22-${aPath.slice(aPath.lastIndexOf('/') + 1, -'.gnaural'.length)}`
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/projects/open')) {
      const body = JSON.parse(String(aInit?.body ?? '{}')) as { path?: string }
      const path = body.path ?? A
      return json({
        id: projectIdOf(path),
        dir: `C:/probe/projects/${projectIdOf(path)}`,
        source: { path, name: path.slice(path.lastIndexOf('/') + 1), bytes: 1, mtimeMs: 1000, hash: 'et22' },
        sourceStatus: 'ok',
        createdAt: '2026-10-28',
        updatedAt: '2026-10-28',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    // Пустой журнал, тени нет, секций нет: история слоя — только то, что сделано в тесте.
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string; commits?: unknown[] }
      // Собираем только СВОИ проекты (QA-I66): очередь журнала — модуль на весь прогон, сюда же
      // приезжают пачки соседних файлов. Подтверждаем — все, ровно сколько приняли.
      if (batch.id?.startsWith('et22-') === true) ownBatches.push({ id: batch.id, commits: (batch.commits ?? []).length })
      // Отказ цепочки (409-ответ VL4.2) — по заказу теста, только своему проекту.
      const rejecting = batch.id !== undefined && rejectAppendFor.has(batch.id)
      if (rejecting) rejectedAppends += 1
      return json({
        id: batch.id,
        appended: rejecting ? 0 : (batch.commits ?? []).length,
        skipped: 0,
        rejectedFrom: rejecting ? 'et22-cut' : null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) return json({ commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    if (url.includes('/api/projects/section')) return json({ section: null })
    return json({})
  }) as unknown as typeof fetch
  mutableAudioApi.fetchSchedule = async (aPath: string): Promise<Schedule> => scheduleFixture(aPath === A || aPath === A1 ? 200 : 300)
})

afterEach(() => {
  closeCurrentProject()
})

afterAll(async () => {
  // Отложенные записи секций и пачки журнала слоёв этого файла — дописать СЕЙЧАС, в свой стаб: очереди
  // модульные, и их таймеры иначе долетели бы в стаб следующего файла (поймано на f0073).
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

/** Правка точки 1 голоса 0 одним шагом журнала — обычный жест слоя. */
const editPoint = (aLanes: Lanes, aBase: number): boolean =>
  aLanes.applyEditTransaction((aModel) => {
    aModel.movePoint(0, 1, 12, 'baseFreq', aBase)
  }, 'point-edit')

/** Шаг, записанный в ЧУЖОМ пространстве id (третья модель) — его повтор на слое обязан отказать. */
const foreignStep = (): NonNullable<ReturnType<InstanceType<typeof GTrackModel>['historySteps']['at']>> => {
  const other = new GTrackModel(scheduleFixture(200))
  other.edit(() => other.movePoint(0, 1, 12))
  return other.historySteps[other.historySteps.length - 1]!
}

/** Окно-заглушка на время теста: слой вешает на него `pagehide`, тест считает слушателей. */
const withFakeWindow = async (aRun: (aPageHide: () => number) => Promise<void>): Promise<void> => {
  const listeners = new Set<() => void>()
  const hadWindow = 'window' in globals
  const previousWindow = globals.window
  globals.window = {
    addEventListener: (aType: string, aListener: () => void): void => void (aType === 'pagehide' && listeners.add(aListener)),
    removeEventListener: (aType: string, aListener: () => void): void => void (aType === 'pagehide' && listeners.delete(aListener)),
  }
  try {
    await aRun(() => listeners.size)
  } finally {
    if (hadWindow) globals.window = previousWindow
    else delete globals.window
  }
}

describe('ET2.2: два слоя дорожек — у каждого своя история и свой репортёр', () => {
  test('правка и отмена одного слоя не видны другому; отказ дельты поднимает флаг СВОЕГО слоя', () => withFakeWindow(async (pageHideListeners) => {
    setActivePinia(createPinia())
    const scopeA = effectScope(true)
    const scopeB = effectScope(true)
    try {
      // A строится ПЕРВЫМ: до ET2.2 глобальный репортёр после постройки B принадлежал B.
      const lanesA = scopeA.run(() => useGtrackLanes(shallowRef(scheduleFixture(200)), shallowRef(A1)))!
      const lanesB = scopeB.run(() => useGtrackLanes(shallowRef(scheduleFixture(300)), shallowRef(B1)))!
      expect(await until(() => lanesA.model.value !== null && lanesB.model.value !== null)).toBe(true)
      expect(pageHideListeners()).toBe(2) // по слушателю на слой

      // --- история: правка A видна только A ------------------------------------------------------
      expect(editPoint(lanesA, 777)).toBe(true)
      expect(lanesA.canUndo.value).toBe(true)
      expect(lanesA.undoSteps.value.length).toBe(1)
      expect(lanesB.canUndo.value).toBe(false)
      expect(lanesB.undoSteps.value.length).toBe(0)
      expect(lanesB.getVoice(0)!.points[1]!.baseFreq).not.toBe(777)
      // Отмена в B (пустая история) не трогает A; отмена в A не трогает B.
      lanesB.undoEdit()
      expect(lanesA.canUndo.value).toBe(true)
      expect(lanesA.getVoice(0)!.points[1]!.baseFreq).toBe(777)
      expect(editPoint(lanesB, 555)).toBe(true)
      lanesA.undoEdit()
      expect(lanesA.getVoice(0)!.points[1]!.baseFreq).not.toBe(777)
      expect(lanesA.canRedo.value).toBe(true)
      expect(lanesB.getVoice(0)!.points[1]!.baseFreq).toBe(555)
      expect(lanesB.canRedo.value).toBe(false)

      // --- репортёр: отказ дельты в модели A — флаг A, не B ----------------------------------------
      expect(lanesA.journalReplayRefused.value).toBeNull()
      expect(lanesB.journalReplayRefused.value).toBeNull()
      const modelA = lanesA.model.value!
      expect(modelA.adoptUndoJournal({ version: 3, currentSig: modelA.currentSignature, cursor: 0, steps: [foreignStep()] })).toBe(true)
      expect(modelA.redo()).toBe(false) // отказ, а не склейка (JPI2.1)
      expect(lanesA.journalReplayRefused.value).not.toBeNull()
      expect(lanesB.journalReplayRefused.value).toBeNull()
      // И в обратную сторону: отказ в B — флаг B, флаг A не переписан.
      const refusedA = lanesA.journalReplayRefused.value
      const modelB = lanesB.model.value!
      expect(modelB.adoptUndoJournal({ version: 3, currentSig: modelB.currentSignature, cursor: 0, steps: [foreignStep()] })).toBe(true)
      expect(modelB.redo()).toBe(false)
      expect(lanesB.journalReplayRefused.value).not.toBeNull()
      expect(lanesA.journalReplayRefused.value).toBe(refusedA)

      // --- результат записи журнала — только слою СВОЕГО файла (подписка, не ячейка) --------------
      const warns: string[] = []
      console.warn = (...aArgs: unknown[]) => void warns.push(aArgs.map(String).join(' '))
      const rejectedLines = (): string[] => warns.filter((aLine) => aLine.includes('[undo-log] append rejected'))
      rejectAppendFor.add('et22-a1')
      expect(editPoint(lanesA, 701)).toBe(true)
      expect(await until(() => rejectedLines().length > 0)).toBe(true)
      await Bun.sleep(50)
      expect(rejectedLines().length).toBe(1) // ответил один слой — A, а не B
      expect(rejectedLines()[0]).toContain(A1)

      // --- pagehide: остановленный слой свой слушатель снимает ------------------------------------
      scopeA.stop()
      expect(pageHideListeners()).toBe(1)

      // --- остановленный слой отписан: отказ пачки его файла ему больше не приходит ---------------
      warns.length = 0
      const rejectedBefore = rejectedAppends
      queueProjectUndoLogCommitsFor(A1, [{ cid: 'et22-after-stop', parent: null, type: 'delta', atMs: 1, payload: {} }] as never, { flush: true })
      expect(await until(() => rejectedAppends > rejectedBefore)).toBe(true)
      await Bun.sleep(50)
      expect(rejectedLines()).toEqual([])
      rejectAppendFor.clear()
      console.warn = () => { /* назад к тишине файла */ }
    } finally {
      scopeA.stop()
      scopeB.stop()
    }
  }))
})

describe('ET2.2: реестр вкладок — фасад отдаёт слой активной и переключается вместе с ней', () => {
  // ET4.1: с режимом фона по умолчанию «Модель и картинка» поведение фазы 2/3 — режим «Выгружать» (ET-D4).
  test('«Выгружать»: открыть A, правка, открыть B, вернуться к A', () => withFakeWindow(async (pageHideListeners) => {
    setActivePinia(createPinia())
    const audio = useAudioStore()
    const scope = effectScope(true)
    backgroundTabMode.value = 'unload'
    try {
      const registry = scope.run(buildGtrackLanesRegistry)!
      const facade = registry.facade

      // Без вкладок — «пустой» слой без файла.
      expect(facade.model.value).toBeNull()
      expect(registry.forTab(A)).toBeNull()
      const blank = registry.active.value

      // Наблюдатели, взятые ДО любых переключений: ref-член фасада — стабильный пересыльщик.
      const seenModels: unknown[] = []
      scope.run(() => watch(facade.model, (aModel) => seenModels.push(aModel)))
      const facadeModelRef = facade.model
      const facadeEdit = facade.applyEditTransaction

      // --- A ---------------------------------------------------------------------------------------
      audio.selectExternalPath(A, 'gnaural')
      await audio.loadGnauralSchedule(A)
      expect(await until(() => facade.model.value !== null)).toBe(true)
      const layerA = registry.active.value
      expect(layerA).not.toBe(blank)
      expect(registry.forTab(A)).toBe(layerA)
      expect(registry.forTab('c:\\TABS-ET22\\A.gnaural')).toBe(layerA) // путь сверяется правилом projectPathKey
      expect(facade.model.value).toBe(layerA.model.value)
      expect(facade.getVoice(0)!.points[0]!.baseFreq).toBe(200)

      expect(facadeEdit((aModel) => { aModel.movePoint(0, 1, 12, 'baseFreq', 777) }, 'point-edit')).toBe(true)
      expect(layerA.canUndo.value).toBe(true)
      expect(facade.canUndo.value).toBe(true)
      // Журнал правки ушёл в проект A — и только в него.
      expect(await until(() => ownBatches.some((aBatch) => aBatch.id === 'et22-a'))).toBe(true)
      expect(ownBatches.some((aBatch) => aBatch.id === 'et22-b')).toBe(false)

      // --- B заменяет единственную вкладку (ET-D10) ------------------------------------------------
      audio.selectExternalPath(B, 'gnaural')
      await audio.loadGnauralSchedule(B)
      expect(await until(() => registry.active.value !== layerA && facade.model.value !== null)).toBe(true)
      const layerB = registry.active.value
      expect(registry.forTab(B)).toBe(layerB)
      expect(registry.forTab(A)).toBeNull() // «Выгружать»: ушедшая вкладка отдала слой
      expect(facade.model.value).toBe(layerB.model.value)
      expect(facadeModelRef.value).toBe(layerB.model.value) // тот же пересыльщик, взятый до переключения
      expect(seenModels.at(-1)).toBe(layerB.model.value) // наблюдатель пошёл за вкладкой
      expect(facade.getVoice(0)!.points[0]!.baseFreq).toBe(300)
      expect(pageHideListeners()).toBe(2) // «пустой» + B; слой A остановлен
      expect(facade.canUndo.value).toBe(false) // история A в B не видна
      expect(facade.undoSteps.value.length).toBe(0)
      // Функция фасада, взятая до переключения, правит активную вкладку.
      expect(facadeEdit((aModel) => { aModel.movePoint(0, 1, 12, 'baseFreq', 555) }, 'point-edit')).toBe(true)
      expect(layerB.canUndo.value).toBe(true)
      expect(layerB.getVoice(0)!.points[1]!.baseFreq).toBe(555)
      expect(await until(() => ownBatches.some((aBatch) => aBatch.id === 'et22-b'))).toBe(true)

      // --- назад к A: слой строится заново ---------------------------------------------------------
      audio.selectExternalPath(A, 'gnaural')
      expect(await until(() => registry.active.value !== layerB && facade.model.value !== null)).toBe(true)
      expect(registry.active.value).not.toBe(layerA)
      expect(registry.forTab(B)).toBeNull()
      expect(pageHideListeners()).toBe(2)
      expect(facade.getVoice(0)!.points[0]!.baseFreq).toBe(200)

      // --- закрыть вкладку: фасад снова на «пустом» слое -------------------------------------------
      audio.selectPath(null)
      expect(await until(() => registry.active.value === blank)).toBe(true)
      expect(facade.model.value).toBeNull()
      expect(registry.forTab(A)).toBeNull()
      // Слоёв живёт два — «пустой» и активной вкладки; ушедшие остановлены (их слушатели сняты).
      expect(pageHideListeners()).toBe(1)
    } finally {
      scope.stop()
      backgroundTabMode.value = 'model-and-frame'
    }
    expect(pageHideListeners()).toBe(0) // останов реестра останавливает и слои вкладок
  }))
})

describe('ET4.1 (ET-D4): «Модель и картинка» — фоновая вкладка держит слой с историей', () => {
  test('уход в фон слой не трогает; возврат — тот же слой и та же история; закрытие вкладки останавливает слой', () => withFakeWindow(async (pageHideListeners) => {
    setActivePinia(createPinia())
    const audio = useAudioStore()
    const scope = effectScope(true)
    expect(backgroundTabMode.value).toBe('model-and-frame') // режим по умолчанию
    try {
      const registry = scope.run(buildGtrackLanesRegistry)!
      const facade = registry.facade
      expect(registry.mounted.value).toEqual([])

      audio.selectExternalPath(A, 'gnaural')
      await audio.loadGnauralSchedule(A)
      expect(await until(() => facade.model.value !== null)).toBe(true)
      const layerA = registry.active.value
      expect(facade.applyEditTransaction((aModel) => { aModel.movePoint(0, 1, 12, 'baseFreq', 777) }, 'point-edit')).toBe(true)
      expect(layerA.canUndo.value).toBe(true)

      // --- B: A уходит в фон, но остаётся ----------------------------------------------------------
      audio.selectExternalPath(B, 'gnaural')
      await audio.loadGnauralSchedule(B)
      expect(await until(() => registry.active.value !== layerA && facade.model.value !== null)).toBe(true)
      const layerB = registry.active.value
      expect(registry.forTab(A)).toBe(layerA)
      expect(layerA.canUndo.value).toBe(true) // история A в памяти
      expect(layerA.getVoice(0)!.points[1]!.baseFreq).toBe(777)
      expect(facade.canUndo.value).toBe(false) // фасад — на B, история A в B не видна
      expect(registry.mounted.value.map((aLayer) => [aLayer.lanes, aLayer.active])).toEqual([[layerB, true], [layerA, false]])
      expect(registry.live()).toHaveLength(2)
      expect(pageHideListeners()).toBe(3) // «пустой» + A + B

      // --- назад к A: ТОТ ЖЕ слой, история на месте (журнал заново не принимался) ---------------------
      audio.selectExternalPath(A, 'gnaural')
      expect(await until(() => registry.active.value === layerA)).toBe(true)
      expect(facade.canUndo.value).toBe(true)
      expect(facade.getVoice(0)!.points[1]!.baseFreq).toBe(777)
      expect(registry.mounted.value.map((aLayer) => [aLayer.lanes, aLayer.active])).toEqual([[layerA, true], [layerB, false]])
      expect(pageHideListeners()).toBe(3)

      // --- выбросить фоновый слой без дописывания (NP-D44 «Сохранить как» из noname): активный не трогается ---
      expect(registry.dropBackground(A)).toBe(false) // A активна
      const layerBBefore = registry.forTab(B)
      expect(registry.dropBackground(B)).toBe(true)
      expect(registry.forTab(B)).toBeNull()
      expect(registry.mounted.value.map((aLayer) => aLayer.lanes)).toEqual([layerA])
      expect(pageHideListeners()).toBe(2)
      // Повторная активация B строит слой заново.
      audio.selectExternalPath(B, 'gnaural')
      expect(await until(() => registry.active.value !== layerA && registry.forTab(B) !== null)).toBe(true)
      expect(registry.forTab(B)).not.toBe(layerBBefore)
      audio.selectExternalPath(A, 'gnaural')
      expect(await until(() => registry.active.value === layerA)).toBe(true)

      // --- закрыть фоновую B: её слой остановлен ----------------------------------------------------
      audio.closeTab(B)
      expect(await until(() => registry.forTab(B) === null)).toBe(true)
      expect(registry.mounted.value.map((aLayer) => aLayer.lanes)).toEqual([layerA])
      expect(pageHideListeners()).toBe(2)

      // --- режим «Выгружать» на лету: фоновых слоёв нет (ET-D4 «смена действует сразу») ---------------
      audio.selectExternalPath(B, 'gnaural')
      await audio.loadGnauralSchedule(B)
      expect(await until(() => registry.forTab(A) === layerA && registry.active.value !== layerA)).toBe(true)
      backgroundTabMode.value = 'unload'
      expect(await until(() => registry.forTab(A) === null)).toBe(true)
      expect(registry.mounted.value).toHaveLength(1)

      audio.selectPath(null)
      expect(await until(() => registry.mounted.value.length === 0)).toBe(true)
    } finally {
      scope.stop()
      backgroundTabMode.value = 'model-and-frame'
    }
    expect(pageHideListeners()).toBe(0)
  }))
})
