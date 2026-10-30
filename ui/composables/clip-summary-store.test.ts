// Замок pcm-viz PCV1.2 (PCV-D13, PCV-D14) — КЭШ СВОДОК КЛИПОВ.
//
// Тестируется ФАБРИКА (`createClipSummaryStore`), не синглтон: bun делит модули между файлами, и
// общая инстанция, тронутая здесь, ломала бы соседа. Сеть подставлена руками: `fetch` стора отдаёт
// промисы, которыми тест управляет, — так видно и пик одновременных запросов, и порядок.
// Единственный сквозной замок (последний describe) идёт через настоящий audioApi и подменённый
// ГЛОБАЛЬНЫЙ fetch, как audio-api.test.ts: он держит связь «настоящий 404 → признак старого сервера».
import { afterEach, describe, expect, test } from 'bun:test'
import { watch } from 'vue'

import { AudioApiError, audioApi } from '../audio-api'
import en from '../i18n/en.json'
import ru from '../i18n/ru.json'
import { ProjectApiError } from '../project-api'
import type { AudioClipSummary, AudioClipSummaryResponse } from '../protocol'
import {
  CLIP_SUMMARY_MAX_CONCURRENT,
  CLIP_SUMMARY_ROUTE_MISSING_KEY,
  clipSummaryRouteMissingMessage,
  createClipSummaryStore,
  type ClipSummaryEntry,
} from './clip-summary-store'

const ROUTE_MISSING = (): AudioApiError => new AudioApiError(404, 'API route not found')

const summary = (aPath: string, aRevision: string): AudioClipSummary => ({
  ok: true,
  filePath: aPath,
  revision: aRevision,
  sampleRate: 44100,
  frameCount: 44100,
  durationSec: 1,
  bucketFrames: 2205,
  bucketCount: 20,
  peaksB64: '',
  rmsL: 0.1,
  rmsR: 0.1,
  rms: 0.1,
  centroidHz: 440,
})

interface Pending {
  readonly path: string
  readonly resolve: (aResponse: AudioClipSummaryResponse) => void
  readonly reject: (aError: unknown) => void
}

/** Подставная сеть: каждый запрос — ручной промис; считает пик одновременных. */
function manualNetwork() {
  const log: string[] = []
  const pending: Pending[] = []
  let inFlight = 0
  let peak = 0
  const fetch = (aPath: string): Promise<AudioClipSummaryResponse> => {
    log.push(aPath)
    inFlight += 1
    peak = Math.max(peak, inFlight)
    return new Promise<AudioClipSummaryResponse>((aResolve, aReject) => {
      pending.push({
        path: aPath,
        resolve: (aResponse) => { inFlight -= 1; aResolve(aResponse) },
        reject: (aError) => { inFlight -= 1; aReject(aError) },
      })
    })
  }
  return {
    fetch,
    log,
    get peak(): number { return peak },
    get inFlight(): number { return inFlight },
    /** Самый ранний неотвеченный запрос по пути. */
    take(aPath: string): Pending {
      const index = pending.findIndex((aItem) => aItem.path === aPath)
      if (index < 0) throw new Error(`нет запроса ${aPath}`)
      return pending.splice(index, 1)[0] as Pending
    },
    get waiting(): string[] { return pending.map((aItem) => aItem.path) },
  }
}

/** Дать цепочкам промисов стора отработать. */
const settle = (): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, 0))

describe('PCV1.2: запрос сводки лениво, повтор — без сети', () => {
  test('нет записи → loading → ready; повтор того же пути в сеть не ходит и отдаёт ту же запись', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })

    const first = store.request('C:/a.wav')
    expect(first.state).toBe('loading')
    expect(net.log).toEqual(['C:/a.wav'])

    // Пока идёт запрос — повтор ничего не шлёт.
    expect(store.request('C:/a.wav').state).toBe('loading')
    expect(net.log).toHaveLength(1)

    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()

    const ready = store.request('C:/a.wav')
    expect(ready.state).toBe('ready')
    expect(ready.state === 'ready' ? ready.summary.revision : null).toBe('r1')
    expect(store.request('C:/a.wav')).toBe(ready)
    expect(store.entry('C:/a.wav')).toBe(ready)
    expect(net.log).toHaveLength(1)
  })

  test('отказ движка (`ok:false`) — запись refused с причиной; повтор сети не просит', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    store.request('C:/bad.wav')
    net.take('C:/bad.wav').resolve({ ok: false, filePath: 'C:/bad.wav', revision: 'r9', reason: 'unsupported codec' })
    await settle()

    const entry = store.request('C:/bad.wav')
    expect(entry).toEqual({ state: 'refused', revision: 'r9', reason: 'unsupported codec' })
    expect(net.log).toHaveLength(1)
    expect(store.routeMissing).toBe(false)
  })

  test('сбой (сеть, 500, ответ не той формы) — failed без подсказки; следующий request повторяет', async () => {
    const net = manualNetwork()
    let missing = 0
    const store = createClipSummaryStore({ fetch: net.fetch, onRouteMissing: () => { missing += 1 } })

    store.request('C:/a.wav')
    net.take('C:/a.wav').reject(new TypeError('Failed to fetch'))
    await settle()
    expect(store.entry('C:/a.wav')?.state).toBe('failed')

    // Повтор: снова loading и снова в сеть; 500 — тоже failed.
    expect(store.request('C:/a.wav').state).toBe('loading')
    expect(net.log).toHaveLength(2)
    net.take('C:/a.wav').reject(new AudioApiError(500, 'boom'))
    await settle()
    expect(store.entry('C:/a.wav')?.state).toBe('failed')

    // Ответ, у которого нет ни ok:true, ни ok:false, готовой сводкой не считается.
    store.request('C:/a.wav')
    net.take('C:/a.wav').resolve({ revision: 'r1' } as unknown as AudioClipSummaryResponse)
    await settle()
    expect(store.entry('C:/a.wav')?.state).toBe('failed')

    // И третий повтор — успешный.
    store.request('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    expect(store.entry('C:/a.wav')?.state).toBe('ready')
    expect(net.log).toHaveLength(4)
    expect(missing).toBe(0)
    expect(store.routeMissing).toBe(false)
  })
})

describe('PCV1.2: refresh — тождество записи при той же ревизии', () => {
  test('та же ревизия оставляет прежний объект записи, новая — заменяет; на время запроса запись на виду', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    store.request('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    const before = store.entry('C:/a.wav') as ClipSummaryEntry

    // Та же ревизия — прежний объект (холст не перерисуется).
    expect(store.refresh('C:/a.wav')).toBe(before)
    expect(net.log).toHaveLength(2)
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    expect(store.entry('C:/a.wav')).toBe(before)

    // Новая ревизия — новая запись; пока идёт запрос, старая остаётся на виду (не loading).
    store.refresh('C:/a.wav')
    expect(store.entry('C:/a.wav')).toBe(before)
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r2'))
    await settle()
    const after = store.entry('C:/a.wav')
    expect(after).not.toBe(before)
    expect(after?.state === 'ready' ? after.revision : null).toBe('r2')
  })

  test('refused с той же ревизией — прежний объект; refused → ready при той же ревизии — замена', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    const refusal: AudioClipSummaryResponse = { ok: false, filePath: 'C:/a.wav', revision: 'r1', reason: 'no' }
    store.request('C:/a.wav')
    net.take('C:/a.wav').resolve(refusal)
    await settle()
    const refused = store.entry('C:/a.wav')

    store.refresh('C:/a.wav')
    net.take('C:/a.wav').resolve({ ...refusal })
    await settle()
    expect(store.entry('C:/a.wav')).toBe(refused)

    store.refresh('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    expect(store.entry('C:/a.wav')?.state).toBe('ready')
  })

  test('refresh во время запроса: ответ мог быть по прежнему файлу — спрашивается ещё раз', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    store.request('C:/a.wav')
    store.refresh('C:/a.wav')
    expect(net.log).toHaveLength(1)

    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'old'))
    await settle()
    expect(net.log).toHaveLength(2)
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'new'))
    await settle()
    const entry = store.entry('C:/a.wav')
    expect(entry?.state === 'ready' ? entry.revision : null).toBe('new')
  })

  test('сбой обновления делает запись failed (что с файлом сейчас — неизвестно); refresh несуществующей — запрос', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    expect(store.refresh('C:/new.wav').state).toBe('loading')
    net.take('C:/new.wav').resolve(summary('C:/new.wav', 'r1'))
    await settle()

    store.refresh('C:/new.wav')
    net.take('C:/new.wav').reject(new TypeError('Failed to fetch'))
    await settle()
    expect(store.entry('C:/new.wav')?.state).toBe('failed')
  })
})

describe('PCV1.2: ограничение параллельности (PCV-D14)', () => {
  test('умолчание — 3, число выведено замером Forest', () => {
    expect(CLIP_SUMMARY_MAX_CONCURRENT).toBe(3)
  })

  test('из 10 путей одновременно идёт не больше 3; освободившийся слот берёт следующего по порядку', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    const paths = Array.from({ length: 10 }, (_, aIndex) => `C:/clip${aIndex}.wav`)
    for (const path of paths) store.request(path)

    expect(net.log).toEqual(paths.slice(0, 3))
    expect(net.inFlight).toBe(3)
    // Ждущие уже видны как loading.
    expect(store.entry(paths[9] as string)?.state).toBe('loading')

    for (let done = 0; done < 10; done++) {
      const next = net.waiting[0] as string
      net.take(next).resolve(summary(next, 'r'))
      await settle()
      expect(net.inFlight).toBeLessThanOrEqual(3)
    }
    expect(net.peak).toBe(3)
    expect(net.log).toEqual(paths)
    expect(paths.every((aPath) => store.entry(aPath)?.state === 'ready')).toBe(true)
  })

  test('maxConcurrent из опций уважается', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch, maxConcurrent: 1 })
    store.request('C:/a.wav')
    store.request('C:/b.wav')
    expect(net.log).toEqual(['C:/a.wav'])
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r'))
    await settle()
    expect(net.log).toEqual(['C:/a.wav', 'C:/b.wav'])
    expect(net.peak).toBe(1)
  })

  test('сбой освобождает слот: очередь не встаёт', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch, maxConcurrent: 1 })
    store.request('C:/a.wav')
    store.request('C:/b.wav')
    net.take('C:/a.wav').reject(new TypeError('Failed to fetch'))
    await settle()
    expect(net.log).toEqual(['C:/a.wav', 'C:/b.wav'])
  })
})

describe('PCV1.2 (PCV-D13): старый сервер', () => {
  test('несколько запросов, один 404 «API route not found»: признак, ровно одна подсказка, дальше сети нет', async () => {
    const net = manualNetwork()
    let missing = 0
    const store = createClipSummaryStore({ fetch: net.fetch, onRouteMissing: () => { missing += 1 } })
    const paths = Array.from({ length: 6 }, (_, aIndex) => `C:/clip${aIndex}.wav`)
    for (const path of paths) store.request(path)
    expect(net.log).toHaveLength(3)
    expect(store.routeMissing).toBe(false)

    // Падают все три идущих разом (как у настоящего старого сервера).
    for (const path of paths.slice(0, 3)) net.take(path).reject(ROUTE_MISSING())
    await settle()

    expect(store.routeMissing).toBe(true)
    expect(missing).toBe(1)
    // Ждавшие в очереди в сеть не пошли; все шесть — failed.
    expect(net.log).toHaveLength(3)
    expect(paths.map((aPath) => store.entry(aPath)?.state)).toEqual(Array(6).fill('failed'))

    // Будущие запросы и refresh — без сети и без второй подсказки.
    expect(store.request('C:/later.wav').state).toBe('failed')
    expect(store.refresh('C:/other.wav').state).toBe('failed')
    expect(store.request(paths[0] as string).state).toBe('failed')
    await settle()
    expect(net.log).toHaveLength(3)
    expect(missing).toBe(1)
  })

  test('404 с другим текстом и ProjectApiError «API route not found» — обычный сбой: флага нет, подсказки нет', async () => {
    const net = manualNetwork()
    let missing = 0
    const store = createClipSummaryStore({ fetch: net.fetch, onRouteMissing: () => { missing += 1 } })
    store.request('C:/a.wav')
    store.request('C:/b.wav')
    net.take('C:/a.wav').reject(new AudioApiError(404, 'Audio file not found'))
    net.take('C:/b.wav').reject(new ProjectApiError('API route not found', 404))
    await settle()

    expect(store.routeMissing).toBe(false)
    expect(missing).toBe(0)
    expect(store.entry('C:/a.wav')?.state).toBe('failed')
    expect(store.entry('C:/b.wav')?.state).toBe('failed')
    // Файл «не найден» — не конец света: следующий request ещё идёт в сеть.
    store.request('C:/a.wav')
    expect(net.log).toHaveLength(3)
  })

  test('опоздавший ответ-404 после флага не вызывает подсказку второй раз', async () => {
    const net = manualNetwork()
    let missing = 0
    const store = createClipSummaryStore({ fetch: net.fetch, onRouteMissing: () => { missing += 1 } })
    store.request('C:/a.wav')
    store.request('C:/b.wav')
    net.take('C:/a.wav').reject(ROUTE_MISSING())
    await settle()
    net.take('C:/b.wav').reject(ROUTE_MISSING())
    await settle()
    expect(missing).toBe(1)
  })
})

describe('PCV1.2: реактивность — холст перерисуется по смене записи', () => {
  test('watch над entry() и routeMissing срабатывает на смену записи и не срабатывает на ту же ревизию', async () => {
    const net = manualNetwork()
    const store = createClipSummaryStore({ fetch: net.fetch })
    const seen: string[] = []
    const stop = watch(() => store.entry('C:/a.wav'), (aEntry) => { seen.push(aEntry?.state ?? 'none') }, { flush: 'sync' })
    const missingSeen: boolean[] = []
    const stopFlag = watch(() => store.routeMissing, (aValue) => { missingSeen.push(aValue) }, { flush: 'sync' })

    store.request('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    expect(seen).toEqual(['loading', 'ready'])

    // Та же ревизия — записи не менялось, читатель молчит.
    store.refresh('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r1'))
    await settle()
    expect(seen).toEqual(['loading', 'ready'])

    store.refresh('C:/a.wav')
    net.take('C:/a.wav').resolve(summary('C:/a.wav', 'r2'))
    await settle()
    expect(seen).toEqual(['loading', 'ready', 'ready'])

    store.request('C:/b.wav')
    net.take('C:/b.wav').reject(ROUTE_MISSING())
    await settle()
    expect(missingSeen).toEqual([true])
    stop()
    stopFlag()
  })
})

describe('PCV1.2: подсказка «сервер старой сборки» — ключ в обеих локалях', () => {
  test('ключ лежит в разделе audio ru и en и вызывается правилом через статический t(…)', () => {
    const resolve = (aTree: unknown): unknown =>
      CLIP_SUMMARY_ROUTE_MISSING_KEY.split('.').reduce<unknown>((aNode, aPart) => (aNode as Record<string, unknown> | undefined)?.[aPart], aTree)
    expect(typeof resolve(ru)).toBe('string')
    expect(typeof resolve(en)).toBe('string')
    const asked: string[] = []
    expect(clipSummaryRouteMissingMessage((aKey) => { asked.push(aKey); return `<${aKey}>` })).toBe(`<${CLIP_SUMMARY_ROUTE_MISSING_KEY}>`)
    expect(asked).toEqual([CLIP_SUMMARY_ROUTE_MISSING_KEY])
  })
})

// СКВОЗНОЙ замок: настоящий audioApi.fetchClipSummary → настоящие requestJson и обёртка → стор. Ссылка из
// описи мест вызова (request-failure-voice.test.ts, CALLER_SITES).
describe('PCV1.2: сквозной — настоящий audioApi', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  const stub = (aStatus: number, aPayload: unknown, aSeen: string[]) =>
    async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
      // Чужой трафик (таймеры соседних файлов) пропускается нетронутым: стаб собирает только свои запросы.
      if (!String(aInput).startsWith('/api/audio/clip-summary')) return await originalFetch(aInput as RequestInfo, aInit)
      aSeen.push(String(aInput))
      return new Response(JSON.stringify(aPayload), { status: aStatus, headers: { 'content-type': 'application/json' } })
    }

  test('стор клипов: старый сервер (настоящий 404) → failed и одна подсказка; следом сети нет', async () => {
    const seen: string[] = []
    globalThis.fetch = stub(404, { error: 'API route not found' }, seen) as unknown as typeof fetch
    let missing = 0
    const store = createClipSummaryStore({
      fetch: (aPath) => audioApi.fetchClipSummary(aPath),
      onRouteMissing: () => { missing += 1 },
    })

    store.request('C:/qpcv/a.wav')
    store.request('C:/qpcv/b.wav')
    await settle()
    await settle()

    expect(store.routeMissing).toBe(true)
    expect(missing).toBe(1)
    expect(store.entry('C:/qpcv/a.wav')?.state).toBe('failed')
    const afterFlag = seen.length
    store.request('C:/qpcv/c.wav')
    await settle()
    expect(seen).toHaveLength(afterFlag)
  })

  test('стор клипов: ответ 200 ready/refused доезжает записью с ревизией', async () => {
    const seen: string[] = []
    globalThis.fetch = stub(200, { ok: false, filePath: 'C:/qpcv/a.wav', revision: 'rr', reason: 'no' }, seen) as unknown as typeof fetch
    const store = createClipSummaryStore({ fetch: (aPath) => audioApi.fetchClipSummary(aPath) })
    store.request('C:/qpcv/a.wav')
    await settle()
    await settle()
    expect(store.entry('C:/qpcv/a.wav')).toEqual({ state: 'refused', revision: 'rr', reason: 'no' })
  })
})
