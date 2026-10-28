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
  mutableAudioApi.fetchSchedule = async (): Promise<Schedule> => ({ totalTimeSec: 60, voices: [] }) as unknown as Schedule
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

describe('ET2.1: вкладки стора — список длиной один', () => {
  // ET3.1: вкладок несколько — другой файл открывается РЯДОМ (прежде, в фазе 2, заменял единственную).
  test('открытие файла открывает вкладку; другой файл — вторую рядом; selectPath(null) закрывает все', () => {
    confirmIdle()
    expect(tabPaths()).toEqual([])

    audio.selectExternalPath(A, 'gnaural')
    expect(tabPaths()).toEqual([A])
    expect(audio.activeTab?.path).toBe(A)
    expect(audio.displayFilePath).toBe(A)

    audio.selectExternalPath(B, 'gnaural')
    expect(tabPaths()).toEqual([A, B])
    expect(audio.displayFilePath).toBe(B)

    // Повторное открытие того же файла — активация: второй вкладки того же файла нет.
    audio.selectPath(B)
    expect(tabPaths()).toEqual([A, B])

    audio.selectPath(null)
    expect(tabPaths()).toEqual([])
    expect(audio.displayFilePath).toBeNull()
  })

  test('показан ≠ играет: файл хоста (ЭЭГ) играет, редактор остаётся на своей вкладке, мониторинг видит играющий', async () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', EEG, 'host'))

    expect(audio.displayFilePath).toBe(A)
    expect(tabPaths()).toEqual([A])
    expect(audio.playingFilePath).toBe(EEG)
    expect(audio.monitorFilePath).toBe(EEG)
    // Расписание играющего подгружается снимком и достаётся мониторингу, а не редактору.
    await new Promise((aResolve) => setTimeout(aResolve, 0))
    expect(audio.monitorGnauralSchedule?.totalTimeSec).toBe(60)
    expect(audio.gnauralSchedule).not.toBe(audio.monitorGnauralSchedule)

    // Без воспроизведения мониторинг — это показанный файл.
    audio.handleStatus(status('idle', EEG, 'host'))
    expect(audio.playingFilePath).toBeNull()
    expect(audio.monitorFilePath).toBe(A)
  })
})

describe('ET2.1 (ET-D20, ET-D21): старт при играющем звуке', () => {
  test('играет файл пользователя — его вкладка открыта и показана; надпись ведёт выбор (его не было)', () => {
    audio.handleStatus(status('playing', A, 'client'))
    expect(tabPaths()).toEqual([A])
    expect(audio.displayFilePath).toBe(A)
    expect(audio.selectedPath).toBeNull()
  })

  test('играет файл хоста — вкладки нет, редактор пуст, мониторинг видит его', () => {
    audio.handleStatus(status('playing', EEG, 'host'))
    expect(tabPaths()).toEqual([])
    expect(audio.displayFilePath).toBeNull()
    expect(audio.monitorFilePath).toBe(EEG)
  })

  test('снимок без метки (сервер без ET1.3) вкладки не даёт', () => {
    audio.handleStatus(status('playing', A))
    expect(tabPaths()).toEqual([])
  })
})

describe('ET2.1 (ET-D25): выбор пользователя против снимка', () => {
  test('F-0045: выбор до первого снимка сильнее снимка «играет A» — показ на выбранном, долг остановки объявлен', () => {
    audio.selectExternalPath(B, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    expect(audio.displayFilePath).toBe(B)
    expect(tabPaths()).toEqual([B])
    expect(audio.remoteStopDebt).not.toBeNull()
    expect(audio.unconfirmedRemoteFilePath).toBe(A)

    // Сервер подчинился — долг погашен, показ на месте.
    audio.handleStatus(status('idle', A, 'client'))
    expect(audio.remoteStopDebt).toBeNull()
    expect(audio.displayFilePath).toBe(B)
  })

  test('T-73 случай 3: после исполненного выбора окно идёт за файлом, запущенным другим окном, и возвращается после стопа', () => {
    confirmIdle()
    audio.selectExternalPath(B, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    expect(audio.displayFilePath).toBe(A)
    expect(audio.selectedPath).toBe(B)
    expect(audio.remoteStopDebt).toBeNull() // чужой запуск не ветируется (T-75)

    audio.handleStatus(status('idle', A, 'client'))
    expect(audio.displayFilePath).toBe(B)
    expect(tabPaths()).toEqual([B])
  })
})

describe('ET2.1 (ET-D10): замена вкладки играющего файла останавливает звук', () => {
  const selection = () => {
    const stops: number[] = []
    const probes: number[] = []
    const api = useAudioFileSelection({
      stopPlayback: () => {
        stops.push(1)
        return true
      },
      watchChannelLiveness: () => probes.push(1),
    })
    return { api, stops, probes }
  }

  test('A в вкладке играет — открытие B шлёт стоп, показывает B и объявляет долг до подтверждения', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    const { api, stops } = selection()

    api.selectExternalPath(B, 'gnaural')
    expect(stops.length).toBe(1)
    expect(audio.displayFilePath).toBe(B)
    // ET3.1: вкладка A остаётся открытой; выбор файла до ET3.4 по-прежнему останавливает звук (FS-D5).
    expect(tabPaths()).toEqual([A, B])
    expect(audio.remoteStopDebt).not.toBeNull()
  })

  test('FS-D7 в фазе 2 (ET-D25): повторное открытие ИГРАЮЩЕГО файла тоже останавливает звук', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    const { api, stops } = selection()

    api.selectPath(A)
    expect(stops.length).toBe(1)
    expect(tabPaths()).toEqual([A])
  })

  test('контроль: в подтверждённом простое открытие файла стопа не шлёт (только зонд живости)', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    const { api, stops, probes } = selection()

    api.selectExternalPath(B, 'gnaural')
    expect(stops.length).toBe(0)
    expect(probes.length).toBe(1)
    expect(audio.remoteStopDebt).toBeNull()
  })
})
