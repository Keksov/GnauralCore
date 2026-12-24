// Замок NP3.1 (NP-D16, NP-D23, PR-D13, NP-D20): стор умолчаний нового проекта.
//
// Предмет — четыре свойства, каждое из которых уже ломалось в этом доме:
//
//   1) ЗНАЧЕНИЯ. NP-D23 названы числами ровно в одном месте программы (DEFAULT_NEW_PROJECT_DEFAULTS),
//      и ровно один тест ниже повторяет их цифрами — остальные ссылаются на константу. Источник
//      этих чисел — СЛОВО ВЛАДЕЛЬЦА (2026-09-16), а не движок: констант умолчаний голоса в Pascal
//      нет (`cli/core/GnauralSchedule.pas` знает только общую громкость 1.0 и нулевой фолбэк
//      parseFloat), поэтому сверять их не с чем и вторая копия была бы не «зеркалом», а выдумкой.
//   2) ЗАГРУЗКА. PR-D13: отсутствующее — это «применить умолчания, не сеять». Битое сохранённое не
//      имеет права ронять стор, а негодное поле — тянуть за собой соседние.
//   3) ИНВАРИАНТ. В сторе не бывает негодного значения — ни из localStorage, ни с клавиатуры.
//      Именно это делает уходящий на сервер PUT неотвергаемым (сервер отвечает 400 по тем же
//      границам, `server/noname-template.ts`).
//   4) ОТПРАВКА. NP-D20: сервер ХРАНИТ умолчания и подставляет длительность в рендер расписания без
//      собственного конца — значит они обязаны уходить при старте и при каждой смене. Отказ новой
//      ручки (404 «API route not found» у старой сборки) обязан становиться СОСТОЯНИЕМ, а не
//      броском: память «Новая ручка ломает mounted».
//
// Стор берётся НАСТОЯЩИЙ (память «GnauralCore/ui boots in bun test»), и сеть подменяется ГЛОБАЛЬНЫМ
// fetch, а не модулем: так через замок работает настоящий resilient-request и настоящий requestJson.
// localStorage в bun нет — подставляется свой, и строго ДО первого создания стора.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { configureViewKeys } from '../view-keys'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { VOICE_TYPES } from '../composables/voice-types'

const STORAGE_KEY = 'mindwave-new-project-defaults'

const storage = new Map<string, string>()
const storageStub = {
  getItem: (aKey: string): string | null => storage.get(aKey) ?? null,
  setItem: (aKey: string, aValue: string): void => void storage.set(aKey, aValue),
  removeItem: (aKey: string): void => void storage.delete(aKey),
  clear: (): void => storage.clear(),
}

const globals = globalThis as unknown as { localStorage?: unknown }
const hadLocalStorage = 'localStorage' in globals
const previousLocalStorage = globals.localStorage
globals.localStorage = storageStub
// GCY4.3 (GCY-D22): имена ключей вида — хоста; здесь хост MindWave, чьи ключи побайтно прежние (литерал
// STORAGE_KEY выше). Прежняя настройка возвращается в afterAll: bun делит модули между файлами.
const previousViewKeys = configureViewKeys((aRest) => `mindwave-${aRest}`)

const originalFetch = globalThis.fetch

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

let calls: RecordedCall[] = []

/** Записать запрос СВОЕЙ ручки. bun test делит модули между файлами, и отложенный повтор записи из
 *  соседнего файла (секция проекта, отсрочка до 30 с) приходит в этот же fetch: счёт «ровно один
 *  запрос» краснел от чужого. Свой лишний PUT счёт видит по-прежнему. */
const record = (aCall: RecordedCall): void => {
  if (new URL(aCall.url, 'http://host.invalid').pathname === '/api/new-project-defaults') calls.push(aCall)
}

/** Ответ ручки NP2.5: сервер отвечает тем, что теперь подставит в рендер. */
const okFetch = () =>
  (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as { defaults: unknown }) : null
    record({ url: String(aInput), method: aInit?.method ?? 'GET', body })
    return new Response(JSON.stringify({ defaults: body?.defaults ?? null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

/** Сервер прошлой сборки: маршрута нет. ТЕКСТ здесь несущий — по статусу 404 «маршрута нет» не
 *  отличается от «проекта нет» (см. isApiRouteMissingError). */
const routeMissingFetch = () =>
  (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
    record({ url: String(aInput), method: aInit?.method ?? 'GET', body: null })
    return new Response(JSON.stringify({ error: 'API route not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

/** Сервер не слушает вовсе: fetch бросает. resilient-request отповторит своё и бросит наружу. */
const deadFetch = () =>
  (async (): Promise<Response> => {
    throw new TypeError('Unable to connect')
  }) as unknown as typeof fetch

globalThis.fetch = okFetch()

const {
  DEFAULT_NEW_PROJECT_DEFAULTS,
  NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS,
  acceptsNewProjectDefaultsInput,
  mergeStoredNewProjectDefaults,
  useNewProjectDefaultsStore,
} = await import('./new-project-defaults')

type Store = ReturnType<typeof useNewProjectDefaultsStore>

/** Свежая pinia => setup стора выполняется заново => хранилище читается заново. */
function freshStore(): Store {
  setActivePinia(createPinia())
  return useNewProjectDefaultsStore()
}

const sleep = async (aMs: number): Promise<void> => await new Promise((aResolve) => setTimeout(aResolve, aMs))

/** Дождаться условия, а не «достаточно долго поспать»: сетевой отказ идёт через повторы
 *  resilient-request, и его срок — не наше число. */
async function waitFor(aCondition: () => boolean, aTimeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + aTimeoutMs
  while (!aCondition()) {
    if (Date.now() > deadline) throw new Error('waitFor: условие не наступило за отведённое время')
    await sleep(10)
  }
}

/** Дать уйти начальной отправке (она стартует прямо в setup стора). */
const settleInitialSync = async (aStore: Store): Promise<void> => {
  await waitFor(() => aStore.syncState !== 'pending')
}

/**
 * Дождаться ОТЛОЖЕННОЙ отправки, если правка её запланировала. Обязательна в конце каждого теста,
 * который трогает поля: без неё запрос уходит уже во время СЛЕДУЮЩЕГО теста и попадает в его
 * `calls` — именно так этот замок и соврал при первом прогоне (счётчик 3 вместо 1 и чужое тело).
 */
const drainPendingSync = async (aStore: Store): Promise<void> => {
  await sleep(NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS + 50)
  await waitFor(() => aStore.syncState !== 'pending')
}

beforeEach(() => {
  storage.clear()
  calls = []
  globalThis.fetch = okFetch()
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('NP-D23: значения умолчаний', () => {
  // ЕДИНСТВЕННОЕ место замка, где эти числа названы цифрами. Источник — слово владельца
  // 2026-09-16 («Классические 100/10/0,5»); в движке констант умолчаний голоса нет, сверять не с
  // чем. Тип голоса — binaural, и он берётся из таблицы движка (NP-D8), а не литеральным нулём.
  test('ровно те шесть значений, которые назвал владелец', () => {
    expect(DEFAULT_NEW_PROJECT_DEFAULTS).toEqual({
      durationSec: 60,
      baseFreq: 100,
      beatFreq: 10,
      volL: 0.5,
      volR: 0.5,
      voiceTypeIndex: VOICE_TYPES.find((aType) => aType.name === 'binaural')!.index,
    })
  })
})

describe('NP3.1: загрузка из хранилища (PR-D13)', () => {
  test('пустое хранилище — чистые умолчания NP-D23', async () => {
    const store = freshStore()

    expect({ ...store.defaults }).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    await settleInitialSync(store)
  })

  test('частичное сохранённое сливается с умолчаниями, а не заменяет их', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ baseFreq: 440 }))

    const store = freshStore()

    expect(store.defaults.baseFreq).toBe(440)
    expect(store.defaults.durationSec).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.durationSec)
    expect(store.defaults.volL).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.volL)
    expect(store.defaults.voiceTypeIndex).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.voiceTypeIndex)
    await settleInitialSync(store)
  })

  test('битый JSON в хранилище не роняет стор — получаются умолчания', async () => {
    storage.set(STORAGE_KEY, '{ это не json')

    const store = freshStore()

    expect({ ...store.defaults }).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    await settleInitialSync(store)
  })

  test('сохранён не объект (массив, строка, null) — тоже умолчания', () => {
    expect(mergeStoredNewProjectDefaults([1, 2, 3])).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    expect(mergeStoredNewProjectDefaults('60')).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    expect(mergeStoredNewProjectDefaults(null)).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
  })

  test('негодное поле заменяется своим умолчанием и НЕ тянет за собой соседние', () => {
    const merged = mergeStoredNewProjectDefaults({ durationSec: -5, baseFreq: 440, volR: 0.125 })

    expect(merged.durationSec).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.durationSec)
    expect(merged.baseFreq).toBe(440)
    expect(merged.volR).toBe(0.125)
  })
})

describe('NP3.1: границы полей (те же, что у сервера в noname-template.ts)', () => {
  const D = DEFAULT_NEW_PROJECT_DEFAULTS

  test('не-число, NaN и Infinity негодны в любом поле', () => {
    for (const bad of ['60', null, undefined, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      const merged = mergeStoredNewProjectDefaults({
        durationSec: bad, baseFreq: bad, beatFreq: bad, volL: bad, volR: bad, voiceTypeIndex: bad,
      })
      expect(merged).toEqual({ ...D })
    }
  })

  test('durationSec строго положительна: 0 и -1 — умолчание, 0.5 — принимается', () => {
    expect(mergeStoredNewProjectDefaults({ durationSec: 0 }).durationSec).toBe(D.durationSec)
    expect(mergeStoredNewProjectDefaults({ durationSec: -1 }).durationSec).toBe(D.durationSec)
    expect(mergeStoredNewProjectDefaults({ durationSec: 0.5 }).durationSec).toBe(0.5)
  })

  test('частоты неотрицательны: ноль ЗАКОНЕН (шум и PCM), минус — умолчание', () => {
    expect(mergeStoredNewProjectDefaults({ baseFreq: 0 }).baseFreq).toBe(0)
    expect(mergeStoredNewProjectDefaults({ beatFreq: 0 }).beatFreq).toBe(0)
    expect(mergeStoredNewProjectDefaults({ baseFreq: -0.001 }).baseFreq).toBe(D.baseFreq)
    expect(mergeStoredNewProjectDefaults({ beatFreq: -1 }).beatFreq).toBe(D.beatFreq)
  })

  test('громкости в [0, 1]: обе границы законны, выход за них — умолчание', () => {
    expect(mergeStoredNewProjectDefaults({ volL: 0, volR: 1 })).toMatchObject({ volL: 0, volR: 1 })
    expect(mergeStoredNewProjectDefaults({ volL: -0.1 }).volL).toBe(D.volL)
    expect(mergeStoredNewProjectDefaults({ volR: 1.5 }).volR).toBe(D.volR)
  })

  test('тип голоса сверяется ПО ТАБЛИЦЕ движка, а не с диапазоном 0..6', () => {
    for (const type of VOICE_TYPES) {
      expect(mergeStoredNewProjectDefaults({ voiceTypeIndex: type.index }).voiceTypeIndex).toBe(type.index)
    }
    const beyond = Math.max(...VOICE_TYPES.map((aType) => aType.index)) + 1
    expect(mergeStoredNewProjectDefaults({ voiceTypeIndex: beyond }).voiceTypeIndex).toBe(D.voiceTypeIndex)
    expect(mergeStoredNewProjectDefaults({ voiceTypeIndex: 1.5 }).voiceTypeIndex).toBe(D.voiceTypeIndex)
    expect(mergeStoredNewProjectDefaults({ voiceTypeIndex: -1 }).voiceTypeIndex).toBe(D.voiceTypeIndex)
  })
})

// ВВОД ВЛАДЕЛЬЦА — это НАМЕРЕНИЕ, и он зажимается к ближайшему допустимому. Правило нарочно ДРУГОЕ,
// чем у загрузки из localStorage (там негодное → умолчание, PR-D13): хранилище — источник
// недоверенный, и «volL: 5» в нём это мусор, а не «хотел погромче». Форма — штатная, канон
// настроек спектрограммы (`spectrogram-settings-fields.ts:42` clamp, зовётся из @blur поля).
describe('NP3.1: ввод владельца зажимается к ближайшему допустимому', () => {
  test('ввод 5 в громкость даёт 1, а НЕ умолчание', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    expect(store.setFieldFromInput('volL', 5)).toBe(1)
    expect(store.defaults.volL).toBe(1)
    // Именно ближайшая граница, а не умолчание — иначе это была бы прежняя, отвергнутая семантика.
    expect(store.defaults.volL).not.toBe(DEFAULT_NEW_PROJECT_DEFAULTS.volL)

    expect(store.setFieldFromInput('volR', -3)).toBe(0)
    expect(store.defaults.volR).toBe(0)
    await drainPendingSync(store)
  })

  test('ввод 432 в базовую частоту сохраняется как 432 и доезжает до localStorage', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    expect(store.setFieldFromInput('baseFreq', 432)).toBe(432)
    await nextTick()

    expect(store.defaults.baseFreq).toBe(432)
    expect(JSON.parse(storage.get(STORAGE_KEY) ?? '{}')).toMatchObject({ baseFreq: 432 })
    await drainPendingSync(store)
  })

  test('отрицательная частота зажимается к нулю (ноль ЗАКОНЕН — шум и PCM)', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    expect(store.setFieldFromInput('beatFreq', -7)).toBe(0)
    expect(store.defaults.beatFreq).toBe(0)
    await drainPendingSync(store)
  })

  test('строка из q-input разбирается в число', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    expect(store.setFieldFromInput('beatFreq', '4.5')).toBe(4.5)
    expect(store.defaults.beatFreq).toBe(4.5)
    await drainPendingSync(store)
  })

  // У durationSec граница ОТКРЫТАЯ (> 0): ближайшего допустимого к нулю не существует, и выдуманная
  // эпсилон была бы числом из ниоткуда — поэтому здесь (и только здесь) зажим отдаёт умолчание.
  test('нуль и минус в длительности: ближайшего нет, поэтому умолчание', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    expect(store.setFieldFromInput('durationSec', 0)).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.durationSec)
    expect(store.setFieldFromInput('durationSec', -5)).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.durationSec)
    await drainPendingSync(store)
  })

  // Инвариант стора: негодного значения в нём не бывает — иначе отложенный PUT получил бы 400.
  test('пустое поле не рушит стор: остаётся годное значение', async () => {
    const store = freshStore()
    await settleInitialSync(store)

    for (const empty of ['', '   ', null, undefined, Number.NaN]) {
      expect(store.setFieldFromInput('durationSec', empty)).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.durationSec)
      expect(store.setFieldFromInput('volL', empty)).toBe(DEFAULT_NEW_PROJECT_DEFAULTS.volL)
    }
    expect(mergeStoredNewProjectDefaults({ ...store.defaults })).toEqual({ ...store.defaults })
    await drainPendingSync(store)
  })

  // Правило, по которому вкладка решает, отдавать ли набранное в стор ДО потери фокуса. Оно и есть
  // «поле не прыгает под пальцами»: пока набранное недопустимо, стор не трогается вовсе, и значение
  // живёт в локальной копии поля до @blur.
  test('пустое и вышедшее за границы НЕ принимается на лету — стор ждёт @blur', () => {
    for (const empty of ['', '   ', null, undefined]) {
      expect(acceptsNewProjectDefaultsInput('durationSec', empty)).toBe(false)
    }
    expect(acceptsNewProjectDefaultsInput('volL', 5)).toBe(false)
    expect(acceptsNewProjectDefaultsInput('durationSec', 0)).toBe(false)
    // А уже допустимое уходит в стор сразу — иначе правка терялась бы при закрытии диалога.
    expect(acceptsNewProjectDefaultsInput('baseFreq', '432')).toBe(true)
    expect(acceptsNewProjectDefaultsInput('volL', 0.25)).toBe(true)
    expect(acceptsNewProjectDefaultsInput('baseFreq', 0)).toBe(true)
  })
})

describe('NP3.1: сброс', () => {

  test('resetToDefaults возвращает все шесть к NP-D23 и пишет их в хранилище', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ durationSec: 7, baseFreq: 440, beatFreq: 3, volL: 0.1, volR: 0.2, voiceTypeIndex: 6 }))
    const store = freshStore()
    await settleInitialSync(store)
    expect(store.defaults.durationSec).toBe(7)

    store.resetToDefaults()
    await nextTick()

    expect({ ...store.defaults }).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    expect(JSON.parse(storage.get(STORAGE_KEY) ?? '{}')).toEqual({ ...DEFAULT_NEW_PROJECT_DEFAULTS })
    await drainPendingSync(store)
  })
})

describe('NP3.1/NP-D20: отправка умолчаний серверу', () => {
  test('ПРИ СТАРТЕ уходит PUT /api/new-project-defaults с телом {defaults}', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ baseFreq: 440 }))

    const store = freshStore()
    await settleInitialSync(store)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/new-project-defaults')
    expect(calls[0]?.method).toBe('PUT')
    // Именно `{defaults: …}`, а не шесть полей в корне: маршрут читает `body.defaults`.
    expect(calls[0]?.body).toEqual({ defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS, baseFreq: 440 } })
    expect(store.syncState).toBe('synced')
    expect(store.serverKnowsDefaults).toBe(true)
    expect(store.syncFailure).toBeNull()
  })

  test('ПРИ СМЕНЕ уходит новый PUT с новым телом', async () => {
    const store = freshStore()
    await settleInitialSync(store)
    calls = []

    store.setFieldFromInput('durationSec', 123)
    await nextTick()
    await waitFor(() => calls.length > 0)

    expect(calls[0]?.method).toBe('PUT')
    expect(calls[0]?.body).toEqual({ defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS, durationSec: 123 } })
    await waitFor(() => store.syncState === 'synced')
  })

  // Пауза (NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS) существует затем, чтобы набор «100» с клавиатуры
  // не стал тремя запросами и тремя записями в SQLite.
  test('три быстрых правки складываются в ОДИН запрос с последним значением', async () => {
    const store = freshStore()
    await settleInitialSync(store)
    calls = []

    // Набирается «432», а не «100»: умолчание baseFreq и есть 100, и ожидание с ним совпало бы с
    // нетронутым состоянием — проверка проходила бы сама по себе (память «Assertions that pass by
    // themselves»). Ни одно из трёх значений здесь умолчанию не равно.
    store.setFieldFromInput('baseFreq', 4)
    await nextTick()
    store.setFieldFromInput('baseFreq', 43)
    await nextTick()
    store.setFieldFromInput('baseFreq', 432)
    await nextTick()

    await sleep(NEW_PROJECT_DEFAULTS_PUT_DEBOUNCE_MS * 2)
    await waitFor(() => store.syncState === 'synced')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.body).toEqual({ defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS, baseFreq: 432 } })
  })

  // Память «Новая ручка ломает mounted»: 404 «API route not found» у старой сборки сервера обязан
  // становиться СОСТОЯНИЕМ. Создание стора при этом не бросает — иначе оборвался бы весь setup
  // страницы, которая его создаёт.
  test('404 «API route not found» не бросает, а помечает «сервер умолчаний не знает»', async () => {
    globalThis.fetch = routeMissingFetch()

    const store = freshStore()
    await settleInitialSync(store)

    expect(store.syncState).toBe('failed')
    expect(store.serverKnowsDefaults).toBe(false)
    expect(store.syncFailure?.kind).toBe('route-missing')
    expect(store.syncFailure?.message).toBe('API route not found')
  })

  test('сервер не отвечает вовсе — тоже не бросает, вид отказа «network»', async () => {
    globalThis.fetch = deadFetch()

    const store = freshStore()
    await settleInitialSync(store)

    expect(store.syncState).toBe('failed')
    expect(store.serverKnowsDefaults).toBe(false)
    expect(store.syncFailure?.kind).toBe('network')
  })

  test('после неудачного старта успешная правка снимает признак «сервер не знает»', async () => {
    globalThis.fetch = routeMissingFetch()
    const store = freshStore()
    await settleInitialSync(store)
    expect(store.serverKnowsDefaults).toBe(false)

    globalThis.fetch = okFetch()
    calls = []
    store.setFieldFromInput('volR', 0.25)
    await nextTick()
    await waitFor(() => store.syncState === 'synced')

    expect(store.serverKnowsDefaults).toBe(true)
    expect(store.syncFailure).toBeNull()
    expect(calls[0]?.body).toEqual({ defaults: { ...DEFAULT_NEW_PROJECT_DEFAULTS, volR: 0.25 } })
  })
})
