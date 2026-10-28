// ЗАМОК ET3.1 (план editor-tabs, ET-D1, ET-D2, ET-D3, ET-D6): ВКЛАДОК НЕСКОЛЬКО.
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
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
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
const loads: string[] = []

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

describe('ET3.1: несколько вкладок — открыть, активировать, закрыть, переставить', () => {
  test('открытие добавляет вкладку в конец; повторное (другим написанием пути) — активирует, не дублирует', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.selectExternalPath(C, 'gnaural')
    expect(tabPaths()).toEqual([A, B, C])
    expect(audio.activeTab?.path).toBe(C)

    audio.selectPath('c:/TABS/A.gnaural')
    expect(userPaths()).toEqual(['c:/TABS/A.gnaural', B, C])
    expect(audio.activeTab?.path).toBe('c:/TABS/A.gnaural')
  })

  test('закрытие фоновой вкладки не трогает активную', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.closeTab(A)
    expect(tabPaths()).toEqual([B])
    expect(audio.activeTab?.path).toBe(B)
  })

  test('закрытие активной активирует правую соседнюю, затем левую; последняя — пустой редактор', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.selectExternalPath(C, 'gnaural')
    audio.selectPath(B)
    audio.closeTab(B)
    expect(tabPaths()).toEqual([A, C])
    expect(audio.activeTab?.path).toBe(C)

    audio.closeTab(C)
    expect(tabPaths()).toEqual([A])
    expect(audio.activeTab?.path).toBe(A)

    audio.closeTab(A)
    expect(tabPaths()).toEqual([])
    expect(audio.activeTab).toBeNull()
    expect(audio.selectedPath).toBeNull()
  })

  test('перестановка меняет порядок, активная остаётся', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.selectExternalPath(C, 'gnaural')
    audio.moveTab(2, 0)
    expect(tabPaths()).toEqual([C, A, B])
    expect(audio.activeTab?.path).toBe(C)
    audio.moveTab(0, 7) // за границей — ничего
    expect(tabPaths()).toEqual([C, A, B])
  })

  test('вкладка выбора, поставленного мимо selectPath, считается открытой (в конце списка)', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    ;(audio as unknown as { selectedNode: unknown }).selectedNode = { path: B, isDir: false, fileKind: 'gnaural' }
    expect(tabPaths()).toEqual([A, B])
    expect(audio.activeTab?.path).toBe(B)
  })

  test('посев при восстановлении: фоновые только в полосе, без загрузки; активную открывает выбор', async () => {
    confirmIdle()
    loads.length = 0
    audio.seedTabs([{ path: A, fileKind: 'gnaural' }, { path: B, fileKind: 'gnaural' }, { path: 'c:/tabs/a.gnaural', fileKind: 'gnaural' }])
    expect(tabPaths()).toEqual([A, B])
    expect(audio.activeTab).toBeNull()
    await new Promise((aResolve) => setTimeout(aResolve, 0))
    expect(loads).toEqual([])

    audio.selectExternalPath(B, 'gnaural')
    expect(tabPaths()).toEqual([A, B])
    expect(audio.activeTab?.path).toBe(B)
    await new Promise((aResolve) => setTimeout(aResolve, 0))
    expect(loads).toEqual([B])
  })

  test('вкладка играющего файла другого окна — временная: в полосе, но не среди вкладок пользователя', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    audio.handleStatus(status('playing', C, 'client'))
    expect(userPaths()).toEqual([A])
    expect(tabPaths()).toEqual([A, C])
  })
})

describe('ET3.1 (ET-D2, ET-D3): закрытие вкладки общей точкой выбора', () => {
  test('закрытие активной вкладки играющего — стоп, затем соседняя', async () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.handleStatus(status('playing', B, 'client'))
    const { api, stops } = selection()
    await api.closeTab(B)
    expect(stops.length).toBe(1)
    expect(userPaths()).toEqual([A])
    expect(audio.activeTab?.path).toBe(A)
    // ET3.4: пока сервер не подтвердил стоп, B играет — она в полосе временной вкладкой; после — уходит.
    audio.handleStatus(status('idle', B, 'client'))
    expect(tabPaths()).toEqual([A])
  })

  test('ET3.4: закрытие активной вкладки, когда играет ДРУГАЯ, — без стопа', async () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    const { api, stops } = selection()
    await api.closeTab(B)
    expect(stops.length).toBe(0)
    expect(tabPaths()).toEqual([A])
    expect(audio.activeTab?.path).toBe(A)
  })

  test('закрытие фоновой вкладки в простое — без стопа', async () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    const { api, stops } = selection()
    await api.closeTab(A)
    expect(stops.length).toBe(0)
    expect(tabPaths()).toEqual([B])
  })

  test('закрытие временной вкладки файла, запущенного другим окном, — стоп (иначе играл бы невидимый файл)', async () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    audio.handleStatus(status('playing', C, 'client'))
    expect(tabPaths()).toEqual([A, C])
    const { api, stops } = selection()
    await api.closeTab(C)
    expect(stops.length).toBe(1)
  })
})
