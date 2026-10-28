// ЗАМОК ET3.4 (план editor-tabs, ET-D3, ET-D14, ET-D25): ЗВУК ВО ВКЛАДКАХ — ЧАСТЬ СТОРА.
//
// Что запирается:
//   * локальный плейхед ВКЛАДКИ (п. 14 владельца) живёт в сторе по пути: у каждой вкладки свой, переживает
//     переключение (панель фоновой вкладки при «Выгружать» размонтирована), уходит с закрытием вкладки;
//   * плашка «на сервере ещё играет X» выводится из ДОЛГА остановки (явный Стоп не исполнен — F-0043), а не
//     из снятого «свежего выбора»: играющий файл другой вкладки — обычное состояние, плашки нет.
//
// Стор НАСТОЯЩИЙ, как в editor-tabs-store.test.ts (та же оснастка).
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

describe('ET3.4 (п. 14): локальный плейхед вкладки', () => {
  test('у каждой вкладки свой; переключение его не трогает; путь сравнивается как путь проекта', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.setTabPlayhead(A, 12)
    audio.selectExternalPath(B, 'gnaural')
    expect(audio.tabPlayheadFor(B)).toBeNull()
    audio.setTabPlayhead(B, 30)
    audio.selectExternalPath(A, 'gnaural')
    expect(audio.tabPlayheadFor(A)).toBe(12)
    expect(audio.tabPlayheadFor('c:/TABS/B.gnaural')).toBe(30)
    audio.setTabPlayhead('c:/TABS/a.gnaural', 15)
    expect(audio.tabPlayheadFor(A)).toBe(15)
    audio.setTabPlayhead(A, null)
    expect(audio.tabPlayheadFor(A)).toBeNull()
    expect(audio.tabPlayheadFor(null)).toBeNull()
  })

  test('закрытие вкладки забывает её плейхед; закрытие всех — все', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.setTabPlayhead(A, 5)
    audio.setTabPlayhead(B, 6)
    audio.closeTab(A)
    expect(audio.tabPlayheadFor(A)).toBeNull()
    expect(audio.tabPlayheadFor(B)).toBe(6)
    audio.selectPath(null)
    expect(audio.tabPlayheadFor(B)).toBeNull()
  })
})

describe('ET3.4 (ET-D25 → ET-D3): плашка «на сервере ещё играет» — из долга остановки', () => {
  test('играет файл другой вкладки — плашки нет; явный Стоп не исполнен — плашка с играющим; idle — гаснет вместе с долгом', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    expect(audio.unconfirmedRemoteFilePath).toBeNull()
    expect(tabPaths()).toEqual([A, B])

    audio.oweRemoteStop() // так объявляет Стоп (use-audio-transport.stopPlayback)
    expect(audio.unconfirmedRemoteFilePath).toBe(A)
    audio.handleStatus(status('playing', A, 'client')) // снимок после переподключения: всё ещё играет
    expect(audio.unconfirmedRemoteFilePath).toBe(A)
    expect(audio.remoteStopDebt).not.toBeNull()

    audio.handleStatus(status('idle', A, 'client'))
    expect(audio.remoteStopDebt).toBeNull()
    expect(audio.unconfirmedRemoteFilePath).toBeNull()
  })

  test('выход движка — то же подтверждение: долг погашен', () => {
    confirmIdle()
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', A, 'client'))
    audio.oweRemoteStop()
    audio.handleExit({ type: 'audio_exit', role: 'playback', exitCode: 0 } as Parameters<AudioStore['handleExit']>[0])
    expect(audio.remoteStopDebt).toBeNull()
    expect(audio.unconfirmedRemoteFilePath).toBeNull()
  })
})
