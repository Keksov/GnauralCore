// ЗАМОК NP5.4 (NP-D9) — ЖИВАЯ ПОЛОВИНА ПЕРЕЕЗДА СВЁРНУТОСТИ ОБЩИХ БЛОКОВ В ПРОЕКТ.
//
// ЧТО ЗДЕСЬ ПРЕДМЕТ, А ЧТО ЖИВЁТ В СОСЕДНЕМ ЗАМКЕ. Само правило («секция → localStorage →
// умолчание, заготовка старше всех трёх») заперто в `overall-graphs-state.test.ts` без единой
// зависимости. ЗДЕСЬ проверяется то, чего чистая функция не знает:
//
//   1. СМЕНА ФАЙЛА ПЕРЕКЛЮЧАЕТ СОСТОЯНИЕ. Композабл — модульный СИНГЛТОН на всё окно, и до NP5.4
//      состояние предыдущего документа оставалось на экране просто потому, что оно было одно на
//      всех. Второй файл обязан увести первое с экрана — включая случай «у второго нет ничего».
//   2. ПРЕЖНЯЯ СВЁРНУТОСТЬ ПЕРЕЖИВАЕТ ПЕРЕЕЗД. У файла, который владелец открывал ДО NP5.4, секции
//      нет: значение обязано приехать из localStorage и тут же стать значением проекта.
//   3. ЗАГОТОВКА НЕ ПОРТИТ ГЛОБАЛЬНОЕ ПРЕДПОЧТЕНИЕ. Это главное требование NP-D9 («чтобы это не
//      ломало глобальное предпочтение пользователя»), и проверяется оно с ДВУХ концов: общий ключ
//      localStorage после заготовки не изменился, и СОСЕДНИЙ файл владельца открывается по-старому.
//   4. ПРАВКА ВЛАДЕЛЬЦА ПИШЕТ ОБА АДРЕСА — секцию этого файла и общее умолчание редактора.
//   5. МЕТКА ЗАГОТОВКИ ЖИВЁТ РОВНО ОДНО ВОССТАНОВЛЕНИЕ. Иначе «Очистить» однажды вернуло бы
//      заготовку поверх того, что владелец в noname уже наладил.
//
// ОСНАСТКА. Композабл НАСТОЯЩИЙ (память «GnauralCore/ui boots in bun test»), сеть подменяется
// ГЛОБАЛЬНЫМ fetch — так через замок работают настоящие `resilientFetch`/`requestJson` и настоящая
// очередь секций. Подставной сервер ХРАНИТ секции: без этого «секция победила» и «секция не
// записалась» выглядели бы одинаково. Входящий трафик фильтруется по URL: в одном прогоне
// `bun test` модули общие (память «Стаб fetch собирает чужой трафик»).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { configureViewKeys } from '../view-keys'
import { nextTick, ref } from 'vue'

const OPEN_URL = '/api/projects/open'
const SECTION_URL = '/api/projects/section'
const SECTION = 'overallGraphs'
const STORAGE_KEY = 'mindwave-tracks-overall-folded'

/** Файлы владельца — НЕ в каталоге документов. */
const FILE_A = 'D:\\music\\Лес.gnaural'
const FILE_B = 'D:\\music\\Вечер.gnaural'
/** `<userDataRoot>/documents/noname.gnaural` — то, что отдаёт `create-default` (NP-D1). */
const NONAME = 'C:\\Users\\1\\AppData\\Local\\KKSoundCore\\documents\\noname.gnaural'

interface Snapshot {
  wave: boolean
  spectrum: boolean
  waveHidden: boolean
  spectrumHidden: boolean
}

const snap = (aWave: boolean, aSpectrum: boolean): Snapshot => ({
  wave: aWave,
  spectrum: aSpectrum,
  waveHidden: false,
  spectrumHidden: false,
})

/** Предпочтение владельца, живущее в общем ключе: у себя он сворачивает волну. */
const OWNER_PREFERENCE = snap(true, false)
/** Заготовка NP-D9: волна свёрнута, спектр открыт. Совпадение с предпочтением здесь было бы
 *  ловушкой, поэтому предпочтение владельца в замках ниже всегда отличается от неё хотя бы одним
 *  полем — см. `OWNER_SPECTRUM_FOLDED`. */
const OWNER_SPECTRUM_FOLDED = snap(false, true)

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

/** Идентичность проекта выводится из пути ТАК ЖЕ, как на сервере, — со свёрткой регистра и
 *  разделителей: иначе `D:\music` и `d:/music` были бы двумя разными проектами. */
const idForPath = (aPath: string): string => aPath.replace(/\//g, '\\').toLowerCase()

/** Диск подставного сервера: id проекта → его секции. */
let sections: Record<string, Record<string, unknown>> = {}
/** Все записи секций в порядке отправки — по ним видно, что и когда записалось. */
let sectionPuts: { readonly id: string; readonly name: string; readonly value: unknown }[] = []

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { status: 200, headers: { 'content-type': 'application/json' } })

const projectInfo = (aPath: string): unknown => ({
  id: idForPath(aPath),
  dir: `C:\\projects\\${idForPath(aPath)}`,
  source: { path: aPath, size: 1, mtimeMs: 1, hash: 'h' },
  sourceStatus: 'ok',
  createdAt: '2026-09-18T00:00:00.000Z',
  updatedAt: '2026-09-18T00:00:00.000Z',
  sections: [],
  undoJournalBytes: null,
  projectBytes: 0,
})

/**
 * Придержать ответы `POST /api/projects/open`, чтобы замок мог ЗАДАТЬ порядок их возвращения.
 *
 * Это не украшение оснастки, а единственный способ воспроизвести ту гонку, ради которой заведена
 * метка заготовки: и запись секции, и её чтение сперва спрашивают проект по пути, и какой из двух
 * запросов вернётся первым — не определено. Свободно бегущий замок всегда попадал в удобный порядок
 * (запись успевала встать в очередь) и оставался зелёным даже без метки — то есть не стерёг ничего.
 */
let holdOpens = false
/** GAF1.1 (F-0167): файл проекта занят — чтение секций отвечает 503. */
let readsBusy = false
const heldOpens: (() => void)[] = []

const stubFetch = (async (aInput: unknown, aInit?: RequestInit): Promise<Response> => {
  const url = String(aInput)
  const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null

  if (url === OPEN_URL) {
    if (holdOpens) {
      await new Promise<void>((aResolve) => { heldOpens.push(aResolve) })
    }
    return json(projectInfo((body as { path: string }).path))
  }
  if (url.startsWith(`${SECTION_URL}?`)) {
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1))
    const id = params.get('id') ?? ''
    const name = params.get('name') ?? ''
    if (readsBusy) return new Response(JSON.stringify({ error: 'project file is held by another process (EBUSY)' }), { status: 503 })
    return json({ id, name, value: sections[id]?.[name] ?? null })
  }
  if (url === SECTION_URL) {
    const put = body as { id: string; name: string; value: unknown }
    sectionPuts.push({ id: put.id, name: put.name, value: put.value })
    const own = sections[put.id] ?? {}
    if (put.value === null) delete own[put.name]
    else own[put.name] = put.value
    sections[put.id] = own
    return json(projectInfo(put.id))
  }

  // Чужой трафик соседних подсистем — пустой ответ, и на диск подставного сервера он не попадает.
  return json({})
}) as unknown as typeof fetch

globalThis.fetch = stubFetch

const {
  applyOverallGraphsTemplate,
  storeOverallGraphsTemplate,
  bindOverallGraphsToProject,
  useOverallGraphs,
} = await import('./use-overall-graphs')
// ЭТОТ ЗАМОК НЕ ТРОГАЕТ КЭШ ТЕКУЩЕГО ПРОЕКТА (`openProjectForFile`/`closeCurrentProject`) НАРОЧНО.
// Кэш живёт в модуле, а модули в одном прогоне `bun test` общие: первая редакция замка клала туда
// заведомо порченый проект, чтобы заставить чтение секции ОТКЛОНИТЬСЯ, — и роняла соседние файлы,
// чьи незавершённые цепочки спрашивали тот же кэш (`discardPendingUndoLogFor`). Замок, который
// портит общее состояние, стерёг своё правило ценой чужих.
const { flushPendingProjectWritesAwaited, forgetKnownProjectsForTests } = await import('./use-project')

/** Путь открытого документа — тот самый геттер, которым его отдаёт страница. */
const openPath = ref<string | null>(null)
bindOverallGraphsToProject({ filePath: () => openPath.value })
const overall = useOverallGraphs()

/** Довести до конца ВСЁ: наблюдатели Vue, обещания сети и отложенные записи секций. Одного
 *  `nextTick` мало — восстановление идёт через два сетевых обещания подряд. */
async function settle(): Promise<void> {
  // Микрозадачами, а не `setTimeout(0)`: на Windows один такой такт стоит ~15 мс, и замок из
  // секунды превращался в тринадцать. Настоящий таймер тут ровно один — пауза очереди секций, и
  // её снимает `flushPendingProjectWritesAwaited`.
  await drain()
  await flushPendingProjectWritesAwaited(200)
  await drain()
}

/** Прокрутить наблюдатели Vue и все висящие обещания, НЕ трогая очередь секций. */
async function drain(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await nextTick()
    for (let j = 0; j < 50; j++) await Promise.resolve()
  }
}

/** Открыть документ ровно так, как это делает страница: сменой пути. */
async function open(aPath: string | null): Promise<void> {
  openPath.value = aPath
  await settle()
}

const shown = (): Snapshot => ({
  wave: overall.waveFolded.value,
  spectrum: overall.spectrumFolded.value,
  waveHidden: overall.waveHidden.value,
  spectrumHidden: overall.spectrumHidden.value,
})

const storedPreference = (): unknown => {
  const raw = storage.get(STORAGE_KEY)
  return raw === undefined ? null : (JSON.parse(raw) as unknown)
}

const sectionOf = (aPath: string): unknown => sections[idForPath(aPath)]?.[SECTION] ?? null

beforeEach(async () => {
  globals.localStorage = storageStub
  storage.clear()
  sections = {}
  sectionPuts = []
  // Придержанные ответы снимаются ВСЕГДА: упавший на середине замок иначе оставил бы удержание
  // включённым, и следующий повис бы на своём первом же открытии проекта.
  holdOpens = false
  readsBusy = false
  for (const release of heldOpens.splice(0)) release()
  // ET2.3: проекты не-текущих путей запоминаются (карта use-project), а `sections` и id стаба здесь новые на
  // каждый тест — без событий удаления. Забыть карту: замок придерживает СВОИ открытия, а не видит проект
  // прошлого теста без запроса.
  forgetKnownProjectsForTests()
  // Ни один замок не начинается с состояния предыдущего: путь уводится в «файла нет», и лишь
  // потом ставится нужное. Память «Assertions that pass by themselves».
  await open(null)
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
  configureViewKeys(previousViewKeys)
})

describe('NP5.4 — свёрнутость принадлежит ПРОЕКТУ', () => {
  test('смена файла переключает состояние: секция второго побеждает секцию первого', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, true) }
    sections[idForPath(FILE_B)] = { [SECTION]: snap(false, false) }

    await open(FILE_A)
    expect(shown()).toEqual(snap(true, true))

    await open(FILE_B)
    expect(shown()).toEqual(snap(false, false))
  })

  test('файл БЕЗ своего значения уводит состояние предыдущего с экрана', async () => {
    // Сингтон — один на окно, и до NP5.4 состояние просто оставалось висеть. Здесь у второго файла
    // нет ни секции, ни записи в localStorage: он обязан показать умолчание, а не чужую раскладку.
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, true) }

    await open(FILE_A)
    expect(shown()).toEqual(snap(true, true))

    await open(FILE_B)
    expect(shown()).toEqual(snap(false, false))
  })
})

describe('NP5.4 — существующий файл сохраняет прежнюю свёрнутость (миграция)', () => {
  test('секции нет: значение приезжает из localStorage И становится значением проекта', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_PREFERENCE))

    await open(FILE_A)

    expect(shown()).toEqual(OWNER_PREFERENCE)
    expect(sectionOf(FILE_A)).toEqual(OWNER_PREFERENCE)
  })

  test('миграция ОДНОРАЗОВА: со второго открытия отвечает секция, а не localStorage', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_PREFERENCE))
    await open(FILE_A)
    expect(sectionOf(FILE_A)).toEqual(OWNER_PREFERENCE)

    // Владелец сменил глобальное предпочтение, работая в ДРУГОМ файле.
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))

    await open(null)
    await open(FILE_A)

    expect(shown()).toEqual(OWNER_PREFERENCE)
  })

  test('ни секции, ни записи — умолчание, и в секцию НИЧЕГО не пишется', async () => {
    await open(FILE_A)

    expect(shown()).toEqual(snap(false, false))
    expect(sectionOf(FILE_A)).toBeNull()
    expect(sectionPuts.filter((aPut) => aPut.name === SECTION)).toEqual([])
  })
})

describe('NP5.4 — заготовка (NP-D9) не ломает глобальное предпочтение', () => {
  test('заготовка показывается, пишется в свой проект — и НЕ трогает общий ключ localStorage', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))

    applyOverallGraphsTemplate(NONAME)
    await open(NONAME)

    expect(shown()).toEqual(snap(true, false))
    expect(sectionOf(NONAME)).toEqual(snap(true, false))
    // ГЛАВНОЕ ТРЕБОВАНИЕ ШАГА: предпочтение владельца осталось ровно тем, чем было.
    expect(storedPreference()).toEqual(OWNER_SPECTRUM_FOLDED)
  })

  test('соседний файл владельца после заготовки открывается ПО-СТАРОМУ', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))

    applyOverallGraphsTemplate(NONAME)
    await open(NONAME)
    await open(FILE_A)

    expect(shown()).toEqual(OWNER_SPECTRUM_FOLDED)
  })

  test('заготовка доезжает до экрана и в НЕУДОБНОМ порядке ответов сервера', async () => {
    // Порядок вызовов ровно тот, что у старта программы: сперва ручка сказала «файл создан», и лишь
    // потом путь уехал в открытие. Оба — и запись секции, и её чтение — спрашивают проект по пути
    // своим запросом, и замок ЗАДАЁТ худший из двух порядков: чтение возвращается ПЕРВЫМ, то есть
    // застаёт сервер без секции и очередь без записи. Без метки заготовки восстановление уехало бы
    // по ветке миграции и подставило владельцу его ГЛОБАЛЬНОЕ предпочтение.
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))

    holdOpens = true
    heldOpens.length = 0

    applyOverallGraphsTemplate(NONAME) // запрос №1 — от записи секции
    openPath.value = NONAME
    await drain() // запрос №2 — от восстановления
    expect(heldOpens.length).toBe(2)

    heldOpens[1]!() // отвечаем ЧТЕНИЮ
    await drain()
    heldOpens[0]!() // и только теперь — ЗАПИСИ
    holdOpens = false
    await settle()

    expect(shown()).toEqual(snap(true, false))
    expect(sectionOf(NONAME)).toEqual(snap(true, false))
  })

  test('«Очистить» показывает заготовку СРАЗУ: путь при этом не меняется', async () => {
    // NP-D3: `reset-default` переписывает файл и сносит папку проекта, а путь документа остаётся
    // прежним — наблюдатель смены файла не сработает вовсе.
    sections[idForPath(NONAME)] = { [SECTION]: snap(false, true) }
    await open(NONAME)
    expect(shown()).toEqual(snap(false, true))

    sections = {} // папка проекта снесена вместе с секциями
    applyOverallGraphsTemplate(NONAME)
    await settle()

    expect(shown()).toEqual(snap(true, false))
    expect(sectionOf(NONAME)).toEqual(snap(true, false))
  })

  test('метка заготовки живёт РОВНО одно восстановление', async () => {
    applyOverallGraphsTemplate(NONAME)
    await open(NONAME)
    expect(shown()).toEqual(snap(true, false))

    // Владелец развернул волну в noname — это его выбор, и он ушёл в секцию.
    overall.toggleWaveFolded()
    await settle()
    expect(sectionOf(NONAME)).toEqual(snap(false, false))

    // Уход в другой файл и возврат: заготовка НЕ должна вернуться поверх выбора владельца.
    await open(FILE_A)
    await open(NONAME)

    expect(shown()).toEqual(snap(false, false))
  })
})

describe('NP5.4 — правка владельца пишет ОБА адреса', () => {
  test('переключение сворачивает блок в секции этого файла и в общем умолчании редактора', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(false, false) }
    await open(FILE_A)

    overall.toggleSpectrumFolded()
    await settle()

    expect(sectionOf(FILE_A)).toEqual(snap(false, true))
    expect(storedPreference()).toEqual(snap(false, true))
  })

  test('восстановление НЕ выдаёт себя за правку: открытие файла не трогает общее умолчание', async () => {
    // Из-за умолчательного `flush: 'pre'` наблюдатель записи выполняется в СЛЕДУЮЩЕМ такте, когда
    // флажок «идёт наложение» уже снят. Без `flush: 'sync'` каждое открытие файла записывало бы
    // его состояние в общий ключ — и последний открытый документ становился бы умолчанием для всех.
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, false) }

    await open(FILE_A)

    expect(shown()).toEqual(snap(true, false))
    expect(storedPreference()).toEqual(OWNER_SPECTRUM_FOLDED)
  })

  test('обгон при быстром переключении файла: опоздавший ответ не накладывается и не гасит запись', async () => {
    // Окно между сменой файла и приехавшей секцией закрыто флажком: пока он поднят, писать нельзя,
    // иначе состояние ПРЕЖНЕГО документа уехало бы в секцию нового. Отсюда два требования, и оба
    // здесь: опоздавший ответ ничего не накладывает И не снимает флажок (им распоряжается уже
    // обогнавшее восстановление), а последнее — снимает его обязательно. Забытый выход
    // останавливает сохранение свёрнутости до конца сеанса, и притом молча.
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, true) }
    sections[idForPath(FILE_B)] = { [SECTION]: snap(false, false) }

    holdOpens = true
    heldOpens.length = 0

    openPath.value = FILE_A
    await drain()
    openPath.value = FILE_B
    await drain()
    expect(heldOpens.length).toBe(2)

    heldOpens[0]!() // ответ ПЕРВОГО файла возвращается, когда открыт уже второй
    await drain()
    expect(shown()).not.toEqual(snap(true, true))

    // Флажок ОСТАЁТСЯ поднятым: на экране ещё состояние прежнего документа, и правка в этом окне не
    // имеет права уехать ни в секцию второго файла, ни в общее умолчание редактора.
    overall.toggleWaveFolded()
    await drain()
    expect(storedPreference()).toBeNull()

    heldOpens[1]!()
    holdOpens = false
    await settle()
    expect(shown()).toEqual(snap(false, false))

    // Писатель разблокирован: правка владельца доезжает до обоих адресов.
    overall.toggleSpectrumFolded()
    await settle()

    expect(storedPreference()).toEqual(snap(false, true))
    expect(sectionOf(FILE_B)).toEqual(snap(false, true))
  })
})

// NP7.15 (NP-D44): «Сохранить как…» у noname сбрасывает его, когда на экране уже КОПИЯ. Заготовка
// общих блоков обязана лечь в секцию noname — и не тронуть ни экран копии, ни её восстановление, ни
// общее умолчание редактора.
describe('NP7.15 (NP-D44) — заготовка в секцию документа, которого нет на экране', () => {
  test('секция noname = заготовка; экран, общий ключ и секция открытого файла не тронуты', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))
    sections[idForPath(FILE_A)] = { [SECTION]: OWNER_SPECTRUM_FOLDED }
    await open(FILE_A)
    expect(shown()).toEqual(OWNER_SPECTRUM_FOLDED)

    storeOverallGraphsTemplate(NONAME)
    await settle()

    expect(sectionOf(NONAME)).toEqual(snap(true, false))
    expect(shown()).toEqual(OWNER_SPECTRUM_FOLDED)
    expect(sectionOf(FILE_A)).toEqual(OWNER_SPECTRUM_FOLDED)
    expect(storedPreference()).toEqual(OWNER_SPECTRUM_FOLDED)
  })

  test('следующее открытие noname — заготовка из секции, без всякой метки', async () => {
    // Предпочтение владельца — НЕ заготовка: иначе «открылась заготовка» сошлось бы само собой.
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))
    await open(FILE_A)

    storeOverallGraphsTemplate(NONAME)
    await settle()
    // Между записью и открытием — перестройка ЧУЖОГО файла: метки здесь нет, и снимать ей нечего.
    await open(FILE_B)
    await open(NONAME)

    expect(shown()).toEqual(snap(true, false))
  })
})

// ui-profiles UIP-D12: применённый профиль старше заготовки NP-D9 — во всех трёх её входах. Без отметки (и при отказе от
// профиля) заготовка прежняя; её замки — выше, хранилище в них отметки не знает.
describe('UIP-D12 — после применения профиля документ из заготовки открывается общим видом', () => {
  const MARK = 'mindwave-ui-profile-mark'
  beforeEach(() => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))
    storage.set(MARK, 'applied')
  })

  test('на экране («Очистить»): путь не меняется, вид — общий', async () => {
    sections[idForPath(NONAME)] = { [SECTION]: snap(true, true) }
    await open(NONAME)
    sections = {}
    applyOverallGraphsTemplate(NONAME)
    await settle()
    expect([shown(), sectionOf(NONAME)]).toEqual([OWNER_SPECTRUM_FOLDED, OWNER_SPECTRUM_FOLDED])
  })

  test('восстановление раньше записи секции — общий вид, а не заготовка', async () => {
    holdOpens = true
    heldOpens.length = 0
    applyOverallGraphsTemplate(NONAME)
    openPath.value = NONAME
    await drain()
    expect(heldOpens.length).toBe(2)
    heldOpens[1]!()
    await drain()
    expect(shown()).toEqual(OWNER_SPECTRUM_FOLDED)
    heldOpens[0]!()
    holdOpens = false
    await settle()
    expect([shown(), sectionOf(NONAME)]).toEqual([OWNER_SPECTRUM_FOLDED, OWNER_SPECTRUM_FOLDED])
  })

  test('документа нет на экране: в секцию идёт общий вид, а без него — умолчание редактора', async () => {
    storeOverallGraphsTemplate(NONAME)
    await settle()
    expect(sectionOf(NONAME)).toEqual(OWNER_SPECTRUM_FOLDED)

    storage.delete(STORAGE_KEY)
    storeOverallGraphsTemplate(NONAME)
    await settle()
    expect(sectionOf(NONAME)).toEqual(snap(false, false))
  })

  test('от профиля отказались — заготовка прежняя', async () => {
    storage.set(MARK, 'declined')
    storeOverallGraphsTemplate(NONAME)
    await settle()
    expect(sectionOf(NONAME)).toEqual(snap(true, false))
  })
})

// QF13 (замечание 5 критика QF13): пока восстановление ждёт ответа открытия (с QF13 открытие по «занят»
// повторяется секунды), переключение владельца выбрасывалось — писать нельзя, — а позднее восстановление
// накладывало записанное прежде поверх: скачок назад. Теперь поле владельца остаётся его, прочие
// восстанавливаются, итог пишется в оба адреса, как любая его правка.
describe('QF13 — правка владельца, пока восстановление ждёт открытия, не откатывается', () => {
  test('волну свернули в окне ожидания: она свёрнута и после восстановления; спектр — из секции; записано', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(false, true) }
    await open(FILE_B) // без своего значения — умолчание: (false, false)
    expect(shown()).toEqual(snap(false, false))

    holdOpens = true
    heldOpens.length = 0
    openPath.value = FILE_A
    await drain()
    expect(heldOpens.length).toBe(1) // восстановление ждёт ответа открытия

    overall.toggleWaveFolded() // жест владельца в окне ожидания
    await drain()

    holdOpens = false
    for (const release of heldOpens.splice(0)) release()
    await settle()

    expect(shown()).toEqual(snap(true, true))
    expect(sectionOf(FILE_A)).toEqual(snap(true, true))
    expect(storedPreference()).toEqual(snap(true, true))
  })
})

// GAF1.1 (F-0167, QA-I75): «не прочиталось» читалось как «секции нет», и миграция клала умолчание редактора
// поверх свёрнутости, записанной в проекте. Часы повтора здесь настоящие: первая пауза — 250 мс.
describe('GAF1.1 — секция не прочиталась', () => {
  const landed = async (aCondition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3000
    while (!aCondition() && Date.now() < deadline) await Bun.sleep(10)
    await settle()
  }

  /** Только своя секция: отложенные записи соседних файлов набора идут через этот же стаб. */
  const ownPuts = (): unknown[] => sectionPuts.filter((aPut) => aPut.name === SECTION)

  test('показано умолчание редактора, не записано ничего; прочиталась — на экране секция, запись не нужна', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_SPECTRUM_FOLDED))
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, false) }
    readsBusy = true
    await open(FILE_A)
    expect(shown()).toEqual(OWNER_SPECTRUM_FOLDED)
    expect(ownPuts()).toEqual([])

    readsBusy = false
    await landed(() => overall.waveFolded.value)
    expect(shown()).toEqual(snap(true, false))
    expect(ownPuts()).toEqual([])
    expect(storedPreference()).toEqual(OWNER_SPECTRUM_FOLDED)
  })

  test('правка до чтения: поле владельца — его, прочие — проекта; оба адреса', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, false) }
    readsBusy = true
    await open(FILE_A)
    overall.toggleSpectrumFolded()
    await drain()
    expect(storedPreference()).toEqual(snap(false, true)) // умолчание редактора ждать чтения не обязано
    expect(sectionOf(FILE_A)).toEqual(snap(true, false))

    readsBusy = false
    await landed(() => overall.waveFolded.value)
    expect(shown()).toEqual(snap(true, true))
    expect(sectionOf(FILE_A)).toEqual(snap(true, true))
    expect(storedPreference()).toEqual(snap(true, true))
  })

  test('файл сменили, пока чтение повторялось: ни в один проект ничего не ушло', async () => {
    storage.set(STORAGE_KEY, JSON.stringify(OWNER_PREFERENCE))
    sections[idForPath(FILE_A)] = { [SECTION]: snap(true, true) }
    sections[idForPath(FILE_B)] = { [SECTION]: snap(false, false) }
    readsBusy = true
    await open(FILE_A)
    readsBusy = false
    await open(FILE_B)
    await Bun.sleep(400) // дольше первой паузы повтора (250 мс): прежняя серия успела бы выстрелить
    await settle()
    expect(shown()).toEqual(snap(false, false))
    expect(ownPuts()).toEqual([])
  })
})

describe('PCV3.1 (PCV-D9) — правка по id реестра ведёт в те же поля и пишет запись прежнего вида', () => {
  test('setFolded/setHidden по id волны и спектра — это прежние ref; секция без поля graphs', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(false, false) }
    await open(FILE_A)

    overall.setFolded('wave', true)
    overall.setHidden('spectrum', true)
    await settle()

    expect(overall.waveFolded.value).toBe(true)
    expect(overall.spectrumHidden.value).toBe(true)
    expect(overall.isFolded('wave')).toBe(true)
    expect(overall.isHidden('spectrum')).toBe(true)
    expect(sectionOf(FILE_A)).toEqual({ ...snap(true, false), spectrumHidden: true })
    expect('graphs' in (sectionOf(FILE_A) as object)).toBe(false)
  })

  test('неизвестный id — ничего не меняется и ничего не пишется', async () => {
    sections[idForPath(FILE_A)] = { [SECTION]: snap(false, false) }
    await open(FILE_A)
    const puts = sectionPuts.length

    overall.setHidden('no-such-graph', true)
    await settle()

    expect(overall.isHidden('no-such-graph')).toBe(false)
    expect(shown()).toEqual(snap(false, false))
    expect(sectionPuts.length).toBe(puts)
  })

  test('карта прочих графиков из секции переживает правку волны (чужая запись не теряется)', async () => {
    const future = { future: { folded: true, hidden: false } }
    sections[idForPath(FILE_A)] = { [SECTION]: { ...snap(false, false), graphs: future } }
    await open(FILE_A)

    overall.setFolded('wave', true)
    await settle()

    expect(sectionOf(FILE_A)).toEqual({ ...snap(true, false), graphs: future })
  })
})
