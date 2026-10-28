// ЗАМОК ET3.2 (план editor-tabs, ET-D2, ET-D15, ET-D20, ET-D22): ЖИЗНЬ ВКЛАДКИ.
// Харнесс — тот же, что у ET2.1 (stores/editor-tabs-store.test.ts):
// ЗАМОК ET2.1 (план editor-tabs): ВКЛАДКИ СТОРА В ФАЗЕ 2 — СПИСОК ДЛИНОЙ ОДИН, ПОКАЗАН ≠ ИГРАЕТ.
//
// Что запирается (ET-D1, ET-D3, ET-D10, ET-D20, ET-D21, ET-D25):
//   * открытие файла открывает вкладку, другой файл ЗАМЕНЯЕТ единственную, `selectPath(null)` закрывает;
//   * показ — активная вкладка; играющий файл — отдельное значение; мониторинг видит играющий;
//   * файл ХОСТА (ЭЭГ-режим, replay) вкладки не получает — редактор остаётся на своей (ET-D21);
//   * снимок с файлом ПОЛЬЗОВАТЕЛЯ даёт ему вкладку (после F5 видно то, что играет, ET-D20), а надпись
//     «Текущий файл» (`selectedPath`) ведёт выбор (T-73); после остановки показ — снова выбранное;
//   * неподтверждённый выбор сильнее снимка: показ на выбранном, движку объявлен долг (F-0045, ET-D25);
//   * замена вкладки играющего файла останавливает звук — общей точкой выбора (`use-audio-file-selection`).
//
// Стор НАСТОЯЩИЙ; подменены швы `audioApi.fetchSchedule` и сеть (`fetch`). Pinia — своя на каждый тест,
// прежняя активная возвращается в afterAll; проект (модульный синглтон `use-project`) закрывается после
// каждого теста — bun test делит модули между файлами.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia, type Pinia } from 'pinia'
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

const originalFetch = globalThis.fetch
const { useAudioStore } = await import('./audio')
const { audioApi } = await import('../audio-api')
const { useAudioFileSelection } = await import('../composables/use-audio-file-selection')
const { closeCurrentProject } = await import('../composables/use-project')

type Schedule = Awaited<ReturnType<typeof audioApi.fetchSchedule>>
type AudioStore = ReturnType<typeof useAudioStore>
type StatusEvent = Parameters<AudioStore['handleStatus']>[0]

const mutableAudioApi = audioApi as unknown as { fetchSchedule: typeof audioApi.fetchSchedule }
const originalFetchSchedule = mutableAudioApi.fetchSchedule
let previousPinia: Pinia | undefined
/** Запросы стирания журнала проекта (id). */
const clears: string[] = []
/** Запросы create-default. */
let createDefaults = 0
/** Загрузки расписания (fetchSchedule) по пути. */
const loads: string[] = []

const A = 'C:/tabs/a.gnaural'
const B = 'C:/tabs/b.gnaural'
const EEG = 'C:/runtime/eeg-generated.gnaural'

let audio: AudioStore

const status = (aState: StatusEvent['transportState'], aFilePath?: string, aStartedBy?: 'client' | 'host'): StatusEvent => ({
  type: 'audio_status',
  transportState: aState,
  renderState: 'idle',
  ...(aFilePath === undefined ? {} : { filePath: aFilePath, fileKind: 'gnaural' as const }),
  ...(aStartedBy === undefined ? {} : { startedBy: aStartedBy }),
})

/** Сервер подтвердил простой — как первый снимок на здоровом подключении. */
const confirmIdle = (): void => audio.handleStatus(status('idle'))

beforeAll(() => {
  previousPinia = getActivePinia()
  globalThis.fetch = (async (aInput: unknown, aInit?: RequestInit) => {
    const url = String(aInput)
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as Record<string, unknown>) : {}
    if (url.includes('/api/projects/undo-log/clear')) clears.push(String(body.id))
    if (url.includes('/api/projects/create-default')) {
      createDefaults += 1
      return new Response(JSON.stringify({ path: 'C:/tabs/documents/noname.gnaural', project: { id: 'et32-noname', source: { path: 'C:/tabs/documents/noname.gnaural' }, sections: [] }, created: false }), { status: 200 })
    }
    if (url.includes('/api/projects/open')) {
      const path = String(body.path ?? '')
      return new Response(JSON.stringify({ id: `et32-${path.slice(path.lastIndexOf('/') + 1)}`, source: { path }, sections: [] }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  mutableAudioApi.fetchSchedule = async (aPath: string): Promise<Schedule> => {
    loads.push(aPath)
    return ({ totalTimeSec: 60, voices: [] }) as unknown as Schedule
  }
})

beforeEach(() => {
  setActivePinia(createPinia())
  audio = useAudioStore()
})

afterEach(() => {
  closeCurrentProject()
})

afterAll(() => {
  mutableAudioApi.fetchSchedule = originalFetchSchedule
  globalThis.fetch = originalFetch
  if (previousPinia !== undefined) setActivePinia(previousPinia)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

const tabPaths = (): string[] => audio.editorTabs.map((aTab) => aTab.path)
const userPaths = (): string[] => audio.userTabs.map((aTab) => aTab.path)
const C = 'C:/tabs/c.gnaural'
const A2 = 'C:/tabs/a-renamed.gnaural'

const selection = () => {
  const stops: number[] = []
  const api = useAudioFileSelection({
    stopPlayback: () => {
      stops.push(1)
      return true
    },
    watchChannelLiveness: () => undefined,
  })
  return { api, stops }
}

const { useUndoJournalSettings } = await import('../composables/use-undo-journal-settings')
const { takeJournalWipeOnOpen } = await import('../composables/journal-wipe-on-open')
const { useEditorTabsRestoreStore } = await import('./editor-tabs-restore')
const { serializeEditorTabs } = await import('../composables/editor-tabs-persist')
const { forgetKnownProjectsForTests } = await import('../composables/use-project')

const setClearOnClose = (aOn: boolean): void => {
  const { settings } = useUndoJournalSettings()
  settings.value = { ...settings.value, clearOnClose: aOn }
}
const saveTabs = (aText: string): void => void storageMap.set('mindwave-editor-tabs', aText)
const settle = async (): Promise<void> => await new Promise((aResolve) => setTimeout(aResolve, 20))

describe('ET3.2 (ET-D2): «Переименовать» и «Сохранить как» меняют путь вкладки', () => {
  test('вкладка документа остаётся на своём месте и ведёт новый путь', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.renameTab(A, A2, 'gnaural')
    expect(userPaths()).toEqual([A2, B])
  })

  test('ET5.1: переименование АКТИВНОЙ вкладки и открытие нового пути — вкладки прежнего пути в полосе нет', () => {
    // Найдено замком scenario-et-tab-life: выбор оставался на прежнем пути, и открытие нового пути записывало
    // в список неявную вкладку несуществующего файла: [A, B2, C, B].
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.selectExternalPath(C, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.renameTab(B, A2, 'gnaural') // так зовёт project-name перед открытием нового пути
    audio.selectExternalPath(A2, 'gnaural')
    expect(userPaths()).toEqual([A, A2, C])
    expect(audio.activeTab?.path).toBe(A2)
  })

  test('новый путь уже открыт другой вкладкой — прежняя уходит (одна вкладка на файл)', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.renameTab(A, B, 'gnaural')
    expect(userPaths()).toEqual([B])
  })
})

describe('ET3.2 (ET-D20): старт при живой сессии — вкладка играющего файла, без остановки', () => {
  test('играет файл пользователя — вкладка открыта и активна, долга остановки нет; после стопа показ на ней', () => {
    audio.handleStatus(status('playing', C, 'client'))
    expect(audio.adoptPlayingTab()).toBe(true)
    expect(userPaths()).toEqual([C])
    expect(audio.selectedPath).toBe(C)
    expect(audio.remoteStopDebt).toBeNull()
    audio.handleStatus(status('idle', C, 'client'))
    expect(audio.activeTab?.path).toBe(C)
  })

  test('играет файл хоста (ЭЭГ) — вкладки нет', () => {
    audio.handleStatus(status('playing', EEG, 'host'))
    expect(audio.adoptPlayingTab()).toBe(false)
    expect(tabPaths()).toEqual([])
  })

  test('восстановление при живой сессии пользователя: вкладки посеяны, активна играющая, выбором ничего не открыто', async () => {
    saveTabs(serializeEditorTabs([{ path: A, fileKind: 'gnaural' }, { path: B, fileKind: 'gnaural' }], B, true))
    audio.handleStatus(status('playing', C, 'client'))
    const opened: string[] = []
    const restore = useEditorTabsRestoreStore()
    const outcome = await restore.restoreTabsAtStartup({ openPath: (aPath) => void opened.push(aPath), probeMissing: async () => new Set() })
    restore.stopPersistingForTests()
    expect(opened).toEqual([])
    expect(userPaths()).toEqual([A, B, C])
    expect(audio.activeTab?.path).toBe(C)
    expect(audio.remoteStopDebt).toBeNull()
    expect(outcome).toMatchObject({ kind: 'restored', activated: C, activationSkipped: 'playback-busy' })
  })
})

describe('ET3.2 (ET-D22): «очищать журнал при закрытии» — при закрытии вкладки и выходе, не при открытии', () => {
  test('аварийный выход прошлого сеанса (clean:false) при включённой настройке помечает журналы к стиранию на первом открытии', async () => {
    setClearOnClose(true)
    try {
      confirmIdle()
      saveTabs(serializeEditorTabs([{ path: A, fileKind: 'gnaural' }], A, false))
      const restore = useEditorTabsRestoreStore()
      await restore.restoreTabsAtStartup({ openPath: () => undefined, probeMissing: async () => new Set() })
      restore.stopPersistingForTests()
      expect(takeJournalWipeOnOpen(A)).toBe(true)
      expect(takeJournalWipeOnOpen(A)).toBe(false) // один раз
    } finally {
      setClearOnClose(false)
    }
  })

  test('штатный выход прошлого сеанса (clean:true) — ничего не помечено', async () => {
    setClearOnClose(true)
    try {
      confirmIdle()
      saveTabs(serializeEditorTabs([{ path: A, fileKind: 'gnaural' }], A, true))
      const restore = useEditorTabsRestoreStore()
      await restore.restoreTabsAtStartup({ openPath: () => undefined, probeMissing: async () => new Set() })
      restore.stopPersistingForTests()
      expect(takeJournalWipeOnOpen(A)).toBe(false)
    } finally {
      setClearOnClose(false)
    }
  })

  test('закрытие вкладки при включённой настройке стирает её журнал; без настройки — нет', async () => {
    forgetKnownProjectsForTests()
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    clears.length = 0
    await selection().api.closeTab(A)
    await settle()
    expect(clears).toEqual([])

    setClearOnClose(true)
    try {
      await selection().api.closeTab(B)
      await settle()
      expect(clears).toEqual(['et32-b.gnaural'])
    } finally {
      setClearOnClose(false)
    }
  })

  test('удаление проекта (ET-D15): вкладка играющего закрыта со стопом, журнал не стирается', async () => {
    forgetKnownProjectsForTests()
    setClearOnClose(true)
    try {
      confirmIdle()
      audio.selectExternalPath(A, 'gnaural')
      audio.selectExternalPath(B, 'gnaural')
      audio.handleStatus(status('playing', B, 'client'))
      clears.length = 0
      const { api, stops } = selection()
      await api.closeTab(B, { projectDeleted: true })
      await settle()
      expect(stops.length).toBe(1)
      // ET3.4: до подтверждения стопа B ещё играет — временной вкладкой в полосе, среди вкладок пользователя её нет.
      expect(audio.userTabs.map((aTab) => aTab.path)).toEqual([A])
      expect(clears).toEqual([])
    } finally {
      setClearOnClose(false)
    }
  })
})

describe('ET3.2 (ET-D26): путь noname узнаётся и тогда, когда старт его не открыл', () => {
  test('learnDefaultProjectPath: один запрос, путь в сторе старта, noname не открыт; второй вызов — без запроса', async () => {
    const { useStartupProjectStore } = await import('./startup-project')
    const startup = useStartupProjectStore()
    createDefaults = 0
    expect(startup.defaultProjectPath).toBeNull()
    expect(await startup.learnDefaultProjectPath()).toBe('C:/tabs/documents/noname.gnaural')
    expect(startup.defaultProjectPath).toBe('C:/tabs/documents/noname.gnaural')
    expect(createDefaults).toBe(1)
    expect(audio.selectedPath).toBeNull()
    expect(await startup.learnDefaultProjectPath()).toBe('C:/tabs/documents/noname.gnaural')
    expect(createDefaults).toBe(1)
  })
})
