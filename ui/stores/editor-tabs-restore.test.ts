// ЗАМОК ET3.1 (план editor-tabs, ET-D6, владелец п. 8): ВОССТАНОВЛЕНИЕ ВКЛАДОК ПОСЛЕ ПЕРЕЗАПУСКА И ЗАПИСЬ СПИСКА.
//
// Что запирается (стор `editor-tabs-restore`, настоящий; настоящий и стор аудио):
//   * сохранённый список сеется в полосу БЕЗ загрузки в прежнем порядке, открывается ОДНА вкладка — активная,
//     общей точкой выбора (`openPath`); фоновые не трогаются до первой активации;
//   * исчезнувший файл не открывается и в полосу не попадает, о нём — список для ОДНОЙ плашки; пропала
//     сохранённая активная — открывается первая из оставшихся; пропало всё — редактор свободен (noname);
//   * списка нет — ничего не делается (старт как сегодня);
//   * РОВНО ОДИН РАЗ за запуск: второй вызов, в том числе во время первого, ничего не делает и ждёт его конца;
//   * активация идёт по правилу «редактор свободен»: ждёт первого снимка движка (SLS-D2); играет движок
//     или владелец уже выбрал файл — вкладки в полосе, но не открываются (чужой звук не убиваем);
//   * запись списка включается ПОСЛЕ восстановления: пока проверка идёт, сохранённое не перетирается пустым
//     списком; дальше каждое изменение вкладок (открыть, закрыть, переставить, сменить активную) пишется;
//   * проверка существования по умолчанию (`probeMissingPaths`): нет файла или это папка — исчезнувший;
//     не удалось спросить — файл считается существующим, вкладку не теряем.
//
// Pinia — своя на каждый тест, прежняя активная возвращается в afterAll; проект (модульный синглтон
// `use-project`) закрывается после каждого теста; сеть и `localStorage` — заглушки этого файла (bun test
// делит модули между файлами).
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
const { fsBrowserApi } = await import('../fs-browser-api')
const { closeCurrentProject } = await import('../composables/use-project')
const { probeMissingPaths, useEditorTabsRestoreStore } = await import('./editor-tabs-restore')
const { serializeEditorTabs, loadSavedEditorTabs } = await import('../composables/editor-tabs-persist')

type Schedule = Awaited<ReturnType<typeof audioApi.fetchSchedule>>
type AudioStore = ReturnType<typeof useAudioStore>
type StatusEvent = Parameters<AudioStore['handleStatus']>[0]
type RestoreStore = ReturnType<typeof useEditorTabsRestoreStore>

const mutableAudioApi = audioApi as unknown as { fetchSchedule: typeof audioApi.fetchSchedule }
const originalFetchSchedule = mutableAudioApi.fetchSchedule
const mutableFsApi = fsBrowserApi as unknown as {
  fetchInfo: typeof fsBrowserApi.fetchInfo
  stat: typeof fsBrowserApi.stat
}
const originalFetchInfo = mutableFsApi.fetchInfo
const originalStat = mutableFsApi.stat
let previousPinia: Pinia | undefined

const KEY = 'mindwave-editor-tabs'
const A = 'C:/tabs/a.gnaural'
const B = 'C:/tabs/b.gnaural'
const C = 'C:/tabs/c.gnaural'
const D = 'C:/tabs/d.gnaural'
const savedTabs = (...aPaths: string[]) => aPaths.map((aPath) => ({ path: aPath, fileKind: 'gnaural' as const }))

let audio: AudioStore
let restore: RestoreStore
const loads: string[] = []

const status = (aState: StatusEvent['transportState'], aFilePath?: string, aStartedBy?: 'client' | 'host'): StatusEvent => ({
  type: 'audio_status',
  transportState: aState,
  renderState: 'idle',
  ...(aFilePath === undefined ? {} : { filePath: aFilePath, fileKind: 'gnaural' as const }),
  ...(aStartedBy === undefined ? {} : { startedBy: aStartedBy }),
})

/** В хранилище лежат вкладки прошлого запуска. */
const saveFromPreviousRun = (aPaths: string[], aActive: string | null): void => {
  storageMap.set(KEY, serializeEditorTabs(savedTabs(...aPaths), aActive))
}

/** Какие пути «исчезли» — ответ подставной проверки. */
const probeMissing = (...aMissing: string[]) => async () => new Set(aMissing.map((aPath) => aPath.replace(/\//g, '\\').toLowerCase()))

const openRecorder = () => {
  const opened: string[] = []
  return {
    opened,
    openPath: (aPath: string, aFileKind: 'wav' | 'flac' | 'gnaural') => {
      opened.push(aPath)
      audio.selectExternalPath(aPath, aFileKind)
    },
  }
}

const userPaths = (): string[] => audio.userTabs.map((aTab) => aTab.path)
const flush = (): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, 0))

beforeAll(() => {
  previousPinia = getActivePinia()
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  mutableAudioApi.fetchSchedule = async (aPath: string): Promise<Schedule> => {
    loads.push(aPath)
    return ({ totalTimeSec: 60, voices: [] }) as unknown as Schedule
  }
})

beforeEach(() => {
  storageMap.clear()
  loads.length = 0
  setActivePinia(createPinia())
  audio = useAudioStore()
  restore = useEditorTabsRestoreStore()
})

afterEach(() => {
  restore.stopPersistingForTests()
  closeCurrentProject()
  mutableFsApi.fetchInfo = originalFetchInfo
  mutableFsApi.stat = originalStat
})

afterAll(() => {
  mutableAudioApi.fetchSchedule = originalFetchSchedule
  globalThis.fetch = originalFetch
  if (previousPinia !== undefined) setActivePinia(previousPinia)
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('ET3.1: восстановление вкладок', () => {
  test('списка нет: ничего не делается (старт как сегодня — noname)', async () => {
    audio.handleStatus(status('idle'))
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    expect(outcome).toEqual({ kind: 'skipped', reason: 'nothing-saved' })
    expect(opened).toEqual([])
    expect(userPaths()).toEqual([])
    expect(audio.selectedPath).toBeNull()
  })

  test('сохранённые вкладки встают в полосу по порядку, открывается только активная, фоновые не загружаются', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B, C], B)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })

    expect(outcome).toEqual({ kind: 'restored', activated: B, missing: [], activationSkipped: null })
    expect(opened).toEqual([B])
    expect(userPaths()).toEqual([A, B, C])
    expect(audio.activeTab?.path).toBe(B)
    // Ни одной фоновой вкладки не загружали (расписание берёт слой активной вкладки на странице, не стор).
    expect(loads.filter((aPath) => aPath === A || aPath === C)).toEqual([])
  })

  test('исчезнувший файл не открывается и в полосе не стоит; список для одной плашки — в исходе', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B, C, D], B)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing(C, D) })

    expect(outcome).toEqual({ kind: 'restored', activated: B, missing: [C, D], activationSkipped: null })
    expect(userPaths()).toEqual([A, B])
    expect(opened).toEqual([B])
  })

  test('пропала сохранённая активная: открывается первая из оставшихся', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B, C], B)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing(B) })
    expect(outcome).toMatchObject({ kind: 'restored', activated: A, missing: [B] })
    expect(opened).toEqual([A])
    expect(userPaths()).toEqual([A, C])
  })

  test('пропало всё: вкладок нет, ничего не открыто — редактор свободен, а в ключе уже пустой список', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing(A, B) })

    expect(outcome).toEqual({ kind: 'restored', activated: null, missing: [A, B], activationSkipped: null })
    expect(opened).toEqual([])
    expect(audio.selectedPath).toBeNull()
    expect(userPaths()).toEqual([])
    // Следующий запуск не должен снова ругаться на те же файлы.
    expect(loadSavedEditorTabs()).toBeNull()
  })

  test('сбой самой проверки не теряет вкладки: все считаются существующими', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], A)
    const { openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({
      openPath,
      probeMissing: async () => {
        throw new Error('probe down')
      },
    })
    expect(outcome).toMatchObject({ kind: 'restored', activated: A, missing: [] })
    expect(userPaths()).toEqual([A, B])
  })

  test('РОВНО ОДИН РАЗ за запуск: второй вызов ничего не делает', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    const again = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    expect(again).toEqual({ kind: 'skipped', reason: 'already-attempted' })
    expect(opened).toEqual([A])
  })

  test('второй вызов ВО ВРЕМЯ первого ждёт его конца (вторая страница не стартует noname раньше)', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    let release: (aSet: ReadonlySet<string>) => void = () => undefined
    const slowProbe = () => new Promise<ReadonlySet<string>>((aResolve) => { release = aResolve })

    const first = restore.restoreTabsAtStartup({ openPath, probeMissing: slowProbe })
    let secondDone = false
    const second = restore.restoreTabsAtStartup({ openPath, probeMissing: slowProbe }).then((aOutcome) => {
      secondDone = true
      return aOutcome
    })
    await flush()
    expect(secondDone).toBe(false)

    release(new Set())
    expect((await first).kind).toBe('restored')
    expect(await second).toEqual({ kind: 'skipped', reason: 'already-attempted' })
    expect(opened).toEqual([A])
  })
})

describe('ET3.1: правило «редактор свободен»', () => {
  test('снимка движка ещё нет: вкладки в полосе сразу, активная открывается, когда снимок пришёл', async () => {
    saveFromPreviousRun([A, B], B)
    const { opened, openPath } = openRecorder()
    let done = false
    const pending = restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() }).then((aOutcome) => {
      done = true
      return aOutcome
    })
    await flush()
    await flush()
    expect(done).toBe(false)
    expect(opened).toEqual([])
    expect(userPaths()).toEqual([A, B])

    audio.handleStatus(status('idle'))
    expect(await pending).toMatchObject({ kind: 'restored', activated: B })
    expect(opened).toEqual([B])
  })

  // ET3.2 (ET-D20): движок играет файл ПОЛЬЗОВАТЕЛЯ — его вкладка открывается и становится активной ТИХО
  // (без выбора файла: выбор остановил бы звук, QA-I71); прежде, в ET3.1, вкладки только вставали в полосу.
  test('движок играет файл пользователя: вкладки в полосе, вкладка играющего добавлена и активна, выбором ничего не открыто', async () => {
    audio.handleStatus(status('playing', D, 'client'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    expect(outcome).toEqual({ kind: 'restored', activated: D, missing: [], activationSkipped: 'playback-busy' })
    expect(opened).toEqual([])
    expect(userPaths()).toEqual([A, B, D])
    expect(audio.remoteStopDebt).toBeNull()
  })

  test('движок играет файл ХОСТА (ЭЭГ): вкладки в полосе, но не открываются; файлу хоста вкладки нет (ET-D21)', async () => {
    audio.handleStatus(status('playing', D, 'host'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    const outcome = await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    expect(outcome).toEqual({ kind: 'restored', activated: null, missing: [], activationSkipped: 'playback-busy' })
    expect(opened).toEqual([])
    expect(userPaths()).toEqual([A, B])
  })

  test('владелец успел выбрать файл, пока шла проверка: его выбор сильнее, вкладки прошлого запуска — в полосе', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], A)
    const { opened, openPath } = openRecorder()
    let release: (aSet: ReadonlySet<string>) => void = () => undefined
    const pending = restore.restoreTabsAtStartup({
      openPath,
      probeMissing: () => new Promise<ReadonlySet<string>>((aResolve) => { release = aResolve }),
    })
    await flush()
    audio.selectExternalPath(D, 'gnaural')
    release(new Set())

    expect(await pending).toEqual({ kind: 'restored', activated: null, missing: [], activationSkipped: 'selection-taken' })
    expect(opened).toEqual([])
    expect(audio.activeTab?.path).toBe(D)
    expect(userPaths()).toEqual([A, B, D])
  })
})

describe('ET3.1: запись списка', () => {
  test('пока проверка идёт, сохранённое не перетирается; после восстановления запись включена', async () => {
    audio.handleStatus(status('idle'))
    saveFromPreviousRun([A, B], B)
    const before = storageMap.get(KEY)
    const { openPath } = openRecorder()
    let release: (aSet: ReadonlySet<string>) => void = () => undefined
    const pending = restore.restoreTabsAtStartup({
      openPath,
      probeMissing: () => new Promise<ReadonlySet<string>>((aResolve) => { release = aResolve }),
    })
    await flush()
    expect(storageMap.get(KEY)).toBe(before)

    release(new Set())
    await pending
    expect(loadSavedEditorTabs()).toEqual({ tabs: savedTabs(A, B), active: B, clean: false })
  })

  test('открыть, переставить, сменить активную, закрыть — каждое меняет ключ', async () => {
    audio.handleStatus(status('idle'))
    const { openPath } = openRecorder()
    await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() }) // списка нет — запись включена

    audio.selectExternalPath(A, 'gnaural')
    audio.selectExternalPath(B, 'gnaural')
    audio.selectExternalPath(C, 'gnaural')
    await flush()
    expect(loadSavedEditorTabs()).toEqual({ tabs: savedTabs(A, B, C), active: C, clean: false })

    audio.moveTab(2, 0)
    await flush()
    expect(loadSavedEditorTabs()).toEqual({ tabs: savedTabs(C, A, B), active: C, clean: false })

    audio.selectExternalPath(A, 'gnaural')
    await flush()
    expect(loadSavedEditorTabs()?.active).toBe(A)

    audio.closeTab(C)
    await flush()
    expect(loadSavedEditorTabs()).toEqual({ tabs: savedTabs(A, B), active: A, clean: false })
  })

  test('временная вкладка файла, который играет другое окно, в ключ не попадает; активная — выбор пользователя', async () => {
    audio.handleStatus(status('idle'))
    const { openPath } = openRecorder()
    await restore.restoreTabsAtStartup({ openPath, probeMissing: probeMissing() })
    audio.selectExternalPath(A, 'gnaural')
    audio.handleStatus(status('playing', D, 'client'))
    await flush()
    expect(audio.editorTabs.map((aTab) => aTab.path)).toEqual([A, D])
    expect(loadSavedEditorTabs()).toEqual({ tabs: savedTabs(A), active: A, clean: false })
  })
})

describe('ET3.1: проверка существования по ручке обзора (probeMissingPaths)', () => {
  const stat = (aExists: boolean, aIsDir = false) => ({ path: '', exists: aExists, isDir: aIsDir, isFile: aExists && !aIsDir, size: 0, mtimeMs: 0 })
  const key = (aPath: string): string => aPath.replace(/\//g, '\\').toLowerCase()

  test('нет файла или это папка — исчезнувший; есть — нет', async () => {
    mutableFsApi.fetchInfo = async () => ({ available: true, url: 'http://127.0.0.1:1', providers: ['local'] })
    mutableFsApi.stat = (async (_aBase: string, _aProvider: string, aPath: string) => {
      if (aPath === A) return stat(true)
      if (aPath === B) return stat(false)
      return stat(true, true)
    }) as typeof fsBrowserApi.stat
    expect([...(await probeMissingPaths([A, B, C]))].sort()).toEqual([key(B), key(C)].sort())
  })

  test('сервер обзора недоступен (не loopback / нет ответа) — проверить нельзя, ничего не пропало', async () => {
    mutableFsApi.stat = (async () => {
      throw new Error('must not be asked')
    }) as typeof fsBrowserApi.stat
    mutableFsApi.fetchInfo = async () => ({ available: false, url: null, providers: [] })
    expect((await probeMissingPaths([A, B])).size).toBe(0)
    mutableFsApi.fetchInfo = async () => {
      throw new Error('offline')
    }
    expect((await probeMissingPaths([A, B])).size).toBe(0)
  })

  test('отдельная проверка не удалась — тот файл считается существующим, остальные проверены', async () => {
    mutableFsApi.fetchInfo = async () => ({ available: true, url: 'http://127.0.0.1:1', providers: ['local'] })
    mutableFsApi.stat = (async (_aBase: string, _aProvider: string, aPath: string) => {
      if (aPath === A) throw new Error('network')
      return stat(false)
    }) as typeof fsBrowserApi.stat
    expect([...(await probeMissingPaths([A, B]))]).toEqual([key(B)])
  })
})
