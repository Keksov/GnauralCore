// ЗАМОК ET1.1 (план editor-tabs): ЗАГРУЗКИ РАСПИСАНИЙ ОТМЕНЯЮТСЯ ПО ПУТИ.
//
// В редакторе будет несколько открытых файлов. Раньше `loadGnauralSchedule(B)` первым делом отменял
// загрузку ЛЮБОГО пути — в том числе ещё идущую загрузку A. Теперь вытесняется только прежняя загрузка
// ТОГО ЖЕ пути; повторная загрузка A по-прежнему обрывает первую (последняя заявка выигрывает).
//
// Стор НАСТОЯЩИЙ (память «GnauralCore/ui boots in bun test»), подменён один шов — `audioApi.fetchSchedule`:
// его заявки видны в тесте, а сигналы отмены — те самые, что стор передал. Исход загрузки читается без
// доступа к кэшу (он не отдаётся наружу): НЕ принудительная загрузка пути, чьё расписание уже в кэше,
// к сети не идёт — по числу обращений видно, лёг ли результат в кэш.
//
// Дисциплина общего прогона: одна Pinia на файл, localStorage и ключи вида возвращаются в afterAll.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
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

type Schedule = Awaited<ReturnType<typeof audioApi.fetchSchedule>>
const scheduleOf = (aTotalTimeSec: number): Schedule => ({ totalTimeSec: aTotalTimeSec, voices: [] }) as unknown as Schedule

interface Call {
  readonly path: string
  readonly signal: AbortSignal | undefined
  readonly resolve: (aSchedule: Schedule) => void
}

/** Заявки `fetchSchedule` по порядку; каждая висит, пока тест её не завершит. */
let calls: Call[] = []
/** true — ответ приходит и ПОСЛЕ отмены (проверка того, что поздний ответ вытесненной заявки ничего не пишет). */
let ignoreAbort = false
// `audioApi` объявлен только для чтения (`as const`) — шов подменяется через изменяемый вид того же объекта.
const mutableAudioApi = audioApi as unknown as { fetchSchedule: typeof audioApi.fetchSchedule }
const originalFetchSchedule = mutableAudioApi.fetchSchedule

const A = 'C:/docs/a.gnaural'
const B = 'C:/docs/b.gnaural'

type AudioStore = ReturnType<typeof useAudioStore>
let audio: AudioStore

const callsOf = (aPath: string): Call[] => calls.filter((aCall) => aCall.path === aPath)

/** Сколько ОБРАЩЕНИЙ к сети сделает не принудительная загрузка пути: 0 — расписание уже в кэше. */
const networkHitsOfPlainLoad = async (aPath: string): Promise<number> => {
  const before = calls.length
  const pending = audio.loadGnauralSchedule(aPath, false, 'test')
  const hits = calls.length - before
  // Если обращение случилось — завершить его, чтобы не оставлять висящего.
  for (const call of calls.slice(before)) call.resolve(scheduleOf(1))
  await pending
  return hits
}

beforeAll(() => {
  setActivePinia(createPinia())
  // Сеть мимо шва (например, посев голосов проекта после загрузки) — пустым ответом, а не в интернет.
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  mutableAudioApi.fetchSchedule = (aPath: string, aSignal?: AbortSignal): Promise<Schedule> =>
    new Promise<Schedule>((aResolve, aReject) => {
      calls.push({ path: aPath, signal: aSignal, resolve: aResolve })
      if (!ignoreAbort) {
        aSignal?.addEventListener('abort', () => aReject(new DOMException('aborted', 'AbortError')))
      }
    })
  audio = useAudioStore()
})

beforeEach(() => {
  calls = []
  ignoreAbort = false
})

afterAll(() => {
  mutableAudioApi.fetchSchedule = originalFetchSchedule
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('ET1.1: загрузки расписаний отменяются по пути', () => {
  test('загрузка B НЕ обрывает ещё идущую загрузку A, обе доходят до кэша', async () => {
    const loadA = audio.loadGnauralSchedule(A, true, 'test')
    const loadB = audio.loadGnauralSchedule(B, true, 'test')
    expect(callsOf(A).length).toBe(1)
    expect(callsOf(B).length).toBe(1)
    expect(callsOf(A)[0].signal?.aborted).toBe(false)
    expect(callsOf(B)[0].signal?.aborted).toBe(false)

    // Завершаем в обратном порядке: ответ A после ответа B не должен считаться устаревшим.
    callsOf(B)[0].resolve(scheduleOf(20))
    await loadB
    callsOf(A)[0].resolve(scheduleOf(10))
    await loadA

    expect(await networkHitsOfPlainLoad(A)).toBe(0)
    expect(await networkHitsOfPlainLoad(B)).toBe(0)
  })

  test('вторая загрузка A вытесняет первую: её сигнал оборван, поздний ответ в кэш не ложится', async () => {
    ignoreAbort = true // ответ первой заявки придёт даже после отмены — отсекать его должна сама логика стора
    const C = 'C:/docs/c.gnaural'
    const first = audio.loadGnauralSchedule(C, true, 'test')
    const second = audio.loadGnauralSchedule(C, true, 'test')
    expect(callsOf(C).length).toBe(2)
    expect(callsOf(C)[0].signal?.aborted).toBe(true)
    expect(callsOf(C)[1].signal?.aborted).toBe(false)

    // Поздний ответ вытесненной заявки: кэш по-прежнему пуст, значит не ложился.
    callsOf(C)[0].resolve(scheduleOf(111))
    await first
    expect(await networkHitsOfPlainLoad(C)).toBe(1)

    // Актуальная заявка — ложится.
    const D = 'C:/docs/d.gnaural'
    const third = audio.loadGnauralSchedule(D, true, 'test')
    const fourth = audio.loadGnauralSchedule(D, true, 'test')
    callsOf(D)[1].resolve(scheduleOf(5))
    await fourth
    callsOf(D)[0].resolve(scheduleOf(999))
    await third
    expect(await networkHitsOfPlainLoad(D)).toBe(0)

    // Вторая заявка C была вытеснена уже не принудительной загрузкой выше; её поздний ответ тоже тихо отброшен.
    callsOf(C)[1].resolve(scheduleOf(222))
    await second
  })

  test('событие внешней правки (handleScheduleChanged) перезагружает только свой путь и не рвёт загрузку чужого', async () => {
    const E = 'C:/docs/e.gnaural'
    const F = 'C:/docs/f.gnaural'
    const loadE = audio.loadGnauralSchedule(E, true, 'test')
    audio.handleScheduleChanged({ type: 'audio_schedule_changed', filePath: F })
    expect(callsOf(E)[0].signal?.aborted).toBe(false)
    expect(callsOf(F).length).toBe(1)
    callsOf(E)[0].resolve(scheduleOf(3))
    callsOf(F)[0].resolve(scheduleOf(4))
    await loadE
    expect(await networkHitsOfPlainLoad(E)).toBe(0)
  })
})
