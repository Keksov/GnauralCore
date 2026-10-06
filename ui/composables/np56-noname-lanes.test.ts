// ЗАМОК NP5.6 (NP-D9, вторая половина) — ДОРОЖКА ГОЛОСА ЗАГОТОВКИ.
//
// Решение дословно: «дорожка на голос с `modes: ['base','beat']`, `soloMode: 'off'` … GT-D13 для
// открываемых чужих файлов не меняется». Отсюда ДВА предмета, и второй не менее важен первого:
//
//   1. ЗАГОТОВКА получает base+beat — значение NP-D9 доезжает от `NEW_VOICE_LANE` через
//      `applyNonameViewTemplate` и метку до живых дорожек композабла.
//   2. ЧУЖОЙ ФАЙЛ НЕ ЗАДЕТ — ни при каких условиях: ни сам по себе, ни когда метка заготовки
//      поставлена, а открыли другой документ. Эта половина ловит самую дорогую ошибку шага:
//      «раскладка нового проекта» вместо заготовки применилась бы ко ВСЯКОМУ открываемому файлу и
//      перекроила бы владельцу его пресет на 31 голос (то, что GT-D13 и запрещает).
//
// И третий предмет — устаревшая раскладка. Путь noname не меняется НИКОГДА (NP-D3: «путь и id
// остаются прежними»), поэтому и после «Очистить», и после пересоздания файла под тем же ключом
// localStorage лежит раскладка вчерашней работы, а в секции проекта — она же. Заготовка обязана
// быть старше обеих, и обе обязаны быть ПЕРЕПИСАНЫ: иначе следующее открытие подняло бы вчерашнее
// снова, а ветка миграции засеяла бы его в секцию нового документа.
//
// ЧЕГО ЗДЕСЬ НЕТ. Правило метки («живёт ровно одно восстановление, путь сверяется как везде») —
// чистое, и заперто без оснастки в `gtrack-lanes-template.test.ts`. Кто ставит метку — заперто у
// сторов (`stores/project-new.test.ts`, `stores/startup-project.test.ts`). Общие блоки (волна
// свёрнута, спектр открыт) — это NP5.4 и `use-overall-graphs.test.ts`.
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец np14-voice-lanes): синглтон
// дорожек один на весь прогон `bun test` и в полном наборе приходит с моделью СОСЕДНЕГО файла.
// Подменены ровно два шва — `fetch` и `localStorage`, оба возвращаются на место в afterAll: замок,
// который портит общее состояние, стережёт своё правило ценой чужих.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '@protocol'
import { scheduleContentSignature } from './gtrack-model'
import { applyNonameViewTemplate, storeNonameViewTemplate } from './noname-view-template'
import { isGtrackLanesTemplatePending, takeGtrackLanesTemplate } from './gtrack-lanes-template'
import { DEFAULT_NEW_PROJECT_DEFAULTS } from '../stores/new-project-defaults'
import { useGtrackLanes } from './use-gtrack-lanes'
import { readLanesSection } from './lifecycle-section-stamp'
import { flushPendingProjectWritesAwaited } from './use-project'

/** `<userDataRoot>/documents/noname.gnaural` — то, что отдаёт `create-default` (NP-D1). */
const NONAME = 'C:/probe/np56/documents/noname.gnaural'
/** Файл владельца — не в каталоге документов и с двумя голосами: у него своя, ПРЕЖНЯЯ раскладка. */
const FOREIGN = 'C:/probe/np56/Лес.gnaural'

/** Тот же ключ-карта, которым дорожки живут в localStorage (`gtrack-storage-keys.ts`). */
const LANES_STORAGE_KEY = 'mindwave-gtrack-lanes'
const SECTION_LANES = 'gtrackLanes'

/** Раскладка вчерашней работы: один режим, не совпадающий с заготовкой ни одним полем. */
const STALE_LANE = {
  id: 77,
  voiceIds: [0],
  mode: 'volume',
  modes: ['volume'],
  hidden: false,
  soloMode: 'spectrum',
}

// --- подставные хранилище и сеть ------------------------------------------------------------------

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

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

/** Идентичность проекта выводится из пути ТАК ЖЕ, как на сервере: регистр и разделители свёрнуты. */
const idForPath = (aPath: string): string => aPath.replace(/\\/g, '/').toLowerCase()
/** Диск подставного сервера: id проекта → его секции. */
let sections: Record<string, Record<string, unknown>> = {}

/**
 * QA-I66 (F-0064): пачка журнала — НАША? Сравнивается `id` проекта, и только по нему: в одном
 * прогоне `bun test` очередь журнала общая на весь набор, её таймеры переживают `afterAll` чужого
 * файла и уходят в тот `globalThis.fetch`, который стоит в это мгновение, — то есть в этот стаб.
 */
const isOwnBatch = (aBatch: { id?: string } | null): boolean =>
  aBatch?.id === idForPath(NONAME) || aBatch?.id === idForPath(FOREIGN)

/**
 * Коммиты журнала, приехавшие от ЭТИХ двух документов, — и ни от кого больше.
 *
 * ОРАКУЛА НАД НИМИ ЗДЕСЬ НЕТ, И ЭТО НАЗВАНО НАРОЧНО. Предмет замка — раскладка, а она живёт в
 * секции проекта, журнал её не хранит (NP1.4); ИЗМЕРЕНО пробой: за весь этот файл в ручку
 * `undo-log/append` не приходит НИ ОДНОЙ пачки — ни своей, ни чужой. Проверка «своих коммитов нет»
 * была бы зелена сама по себе и не стерегла бы ничего.
 *
 * Сбор с фильтром по `id` стоит потому, что пустота эта — свойство ПРОГОНА, а не устройства:
 * очередь журнала (`pendingUndoLog`) общая на весь набор, её таймеры переживают `afterAll` чужого
 * файла и уходят в тот `globalThis.fetch`, который стоит в это мгновение. Первый же оракул,
 * заведённый здесь над журналом, обязан смотреть на свой трафик — и смотреть ему уже есть куда.
 */
const ownCommits: unknown[] = []

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { status: 200, headers: { 'content-type': 'application/json' } })

let mtime = 1000

const projectInfo = (aPath: string): unknown => ({
  id: idForPath(aPath),
  dir: `C:/probe/np56/projects/${idForPath(aPath).replace(/[^a-z0-9]/g, '-')}`,
  source: { path: aPath, name: 'np56.gnaural', bytes: 900, mtimeMs: mtime, hash: 'np56hash' },
  sourceStatus: 'ok',
  createdAt: '2026-09-18',
  updatedAt: '2026-09-18',
  sections: [],
  undoJournalBytes: null,
  projectBytes: 0,
})

/** Расписание из `aVoiceCount` ТОНАЛЬНЫХ голосов: умолчание GT-D13 даёт каждому свою дорожку. */
const scheduleFixture = (aVoiceCount: number, aBaseFreq: number): unknown => ({
  title: 'np56',
  author: '',
  description: '',
  totalTimeSec: 30,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: aVoiceCount,
  voices: Array.from({ length: aVoiceCount }, (aUnused, aVoiceId) => ({
    id: aVoiceId,
    type: 'binaural',
    typeIndex: 0,
    description: `voice ${aVoiceId}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 30,
    entryCount: 2,
    entries: [0].map((aIndex) => ({
      startSec: aIndex * 30,
      endSec: (aIndex + 1) * 30,
      durationSec: 30,
      baseFreqStart: aBaseFreq + aVoiceId,
      baseFreqEnd: aBaseFreq + aVoiceId + 1,
      beatFreqHalfStart: 5,
      beatFreqHalfEnd: 5,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  })),
})

/** Документ для ручки редактора: генераторных (preparse) голосов в нём нет — ровно как у заготовки. */
const docXml = (aVoiceCount: number): string => `<?xml version="1.0"?>
<gnaural>
    <voicecount>${aVoiceCount}</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${Array.from({ length: aVoiceCount }, (aUnused, aVoiceId) => `    <voice>
        <id>${aVoiceId}</id>
        <type>0</type>
        <description>voice ${aVoiceId}</description>
        <voice_state>1</voice_state>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="201" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`).join('\n')}
</gnaural>
`

beforeAll(() => {
  globals.localStorage = storageStub
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string, body?: string }): Promise<Response> => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    const body = typeof aInit?.body === 'string' ? (JSON.parse(aInit.body) as unknown) : null

    if (url.includes('/api/audio/editor?')) {
      const path = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path') ?? NONAME
      return json({ filePath: path, content: docXml(path === FOREIGN ? 2 : 1), modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/editor/save')) {
      mtime += 1
      return json({ filePath: NONAME, changed: true, modifiedAtMs: mtime })
    }
    if (url.includes('/api/projects/open')) return json(projectInfo((body as { path: string }).path))
    if (url.includes('/api/projects/shadow')) {
      return json({ id: 'np56', matchesSource: false, currentHash: 'np56hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const batch = body as { id?: string; commits?: unknown[] } | null
      // QA-I66, правило 1 — ПОДТВЕРЖДАЕМ РОВНО СТОЛЬКО, СКОЛЬКО ПРИНЯЛИ, и делаем это ДЛЯ ЛЮБОЙ
      // пачки, включая чужую: `appended: 0` не снимает её с очереди
      // (`dropAcknowledgedUndoLogCommits` режет срезом по `appended + skipped`), и она пересылается
      // по таймеру до конца прогона, отравляя стабы СЛЕДУЮЩИХ файлов набора.
      //
      // QA-I66, правило 2 — СЧИТАЕМ ТОЛЬКО СВОЙ ПРОЕКТ. Очередь журнала (`pendingUndoLog`) — модуль
      // на весь прогон `bun test`, и через этот же глобальный `fetch` идут пачки СОСЕДНИХ файлов.
      // Оракул ниже смотрит на свой трафик, а не на всё, что прилетело.
      if (isOwnBatch(batch)) ownCommits.push(...(batch?.commits ?? []))
      return json({
        id: String(batch?.id ?? 'np56'),
        appended: (batch?.commits ?? []).length,
        skipped: 0,
        rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      return json({ id: 'np56', commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.startsWith('/api/projects/section?')) {
      const params = new URLSearchParams(url.slice(url.indexOf('?') + 1))
      const id = params.get('id') ?? ''
      const name = params.get('name') ?? ''
      return json({ id, name, value: sections[id]?.[name] ?? null })
    }
    if (url === '/api/projects/section') {
      const put = body as { id: string; name: string; value: unknown }
      const own = sections[put.id] ?? {}
      if (put.value === null) delete own[put.name]
      else own[put.name] = put.value
      sections[put.id] = own
      return json(projectInfo(put.id))
    }

    // Чужой трафик соседних подсистем — пустой ответ, и на диск подставного сервера он не попадает.
    return json({})
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  if (hadLocalStorage) globals.localStorage = previousLocalStorage
  else delete globals.localStorage
})

beforeEach(() => {
  storage.clear()
  sections = {}
  ownCommits.length = 0
  // Метка — переменная модуля на весь прогон: упавший на середине замок оставил бы её следующему.
  takeGtrackLanesTemplate(null)
})

// --- оснастка -------------------------------------------------------------------------------------

/** Прокрутить наблюдатели Vue и все висящие обещания, НЕ трогая очередь секций. */
async function drain(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await nextTick()
    for (let j = 0; j < 50; j++) await Promise.resolve()
  }
}

/** Довести до конца ВСЁ, включая отложенную запись секций (у неё свой таймер в 500 мс). */
async function settle(): Promise<void> {
  await drain()
  await flushPendingProjectWritesAwaited(2000)
  await drain()
}

interface Harness {
  readonly g: ReturnType<typeof useGtrackLanes>
  readonly path: ReturnType<typeof ref<string | null>>
  readonly schedule: ReturnType<typeof ref<GnauralScheduleData | null>>
  open: (aPath: string, aSchedule: unknown) => Promise<void>
}

function makeHarness(): Harness {
  setActivePinia(createPinia())
  const schedule = ref<GnauralScheduleData | null>(null)
  const path = ref<string | null>(null)
  const scope = effectScope(true)
  const g = scope.run(() => useGtrackLanes(schedule, path))!

  return {
    g,
    path,
    schedule,
    open: async (aPath: string, aSchedule: unknown): Promise<void> => {
      path.value = aPath
      schedule.value = aSchedule as GnauralScheduleData
      await settle()
    },
  }
}

interface LaneShape {
  readonly voiceIds: number[]
  readonly modes: string[]
  readonly soloMode: string
}

const laneShapes = (aHarness: Harness): LaneShape[] => aHarness.g.lanes.value.map((aLane) => ({
  voiceIds: aLane.voiceIds.slice(),
  modes: aLane.modes.slice(),
  soloMode: aLane.soloMode ?? 'off',
}))

/** Раскладка заготовки по NP-D9 — дорожка на голос, base+beat, соло выключено. */
const templateShape = (aVoiceId: number): LaneShape =>
  ({ voiceIds: [aVoiceId], modes: ['base', 'beat'], soloMode: 'off' })
/** Прежнее умолчание GT-D13 — дорожка на тональный голос с ОДНИМ режимом. */
const defaultShape = (aVoiceId: number): LaneShape =>
  ({ voiceIds: [aVoiceId], modes: ['base'], soloMode: 'off' })

const storedFor = (aPath: string): unknown => {
  const raw = storage.get(LANES_STORAGE_KEY)
  return raw === undefined ? null : (JSON.parse(raw) as Record<string, unknown>)[aPath] ?? null
}
const storedModes = (aPath: string): unknown =>
  (storedFor(aPath) as { modes?: unknown }[] | null)?.map((aLane) => aLane.modes) ?? null
// QF2 (QF-D7): секция дорожек несёт пометку позиции журнала — разбор тем же чтением, что у продакшена.
const sectionModes = (aPath: string): unknown =>
  (readLanesSection(sections[idForPath(aPath)]?.[SECTION_LANES]).lanes as { modes?: unknown }[] | null)
    ?.map((aLane) => aLane.modes) ?? null

// --- замки ------------------------------------------------------------------------------------------

describe('NP5.6: голос ЗАГОТОВКИ получает дорожку base+beat', () => {
  test('документ, родившийся из заготовки, открывается с дорожкой NP-D9', async () => {
    const h = makeHarness()

    // ПРЕДПОСЫЛКА: без метки та же фикстура даёт ОДИН режим — иначе зелёное ниже ничего не значит.
    await h.open(NONAME, scheduleFixture(1, 200))
    expect(laneShapes(h)).toEqual([defaultShape(0)])

    // А теперь тот же путь, но документ РОДИЛСЯ ИЗ ЗАГОТОВКИ прямо сейчас (настоящая точка входа —
    // её же зовут старт программы и «Очистить»).
    applyNonameViewTemplate(NONAME)
    await h.open(NONAME, scheduleFixture(1, 210))

    expect(laneShapes(h)).toEqual([templateShape(0)])
  })

  test('раскладка заготовки СРАЗУ становится принадлежностью проекта: и секция, и per-path запись', async () => {
    const h = makeHarness()
    applyNonameViewTemplate(NONAME)
    await h.open(NONAME, scheduleFixture(1, 200))

    expect(sectionModes(NONAME)).toEqual([['base', 'beat']])
    expect(storedModes(NONAME)).toEqual([['base', 'beat']])
  })
})

describe('NP5.6: ЧУЖОЙ файл не задет (GT-D13 не меняется)', () => {
  test('обычное открытие чужого файла — прежнее умолчание, один режим на голос', async () => {
    const h = makeHarness()
    await h.open(FOREIGN, scheduleFixture(2, 300))

    expect(laneShapes(h)).toEqual([defaultShape(0), defaultShape(1)])
  })

  test('метка заготовки поставлена, а открыли ЧУЖОЙ файл — он получает умолчание, и метка гаснет', async () => {
    const h = makeHarness()
    applyNonameViewTemplate(NONAME)

    // Владелец успел открыть свой файл раньше, чем заготовка доехала до редактора.
    await h.open(FOREIGN, scheduleFixture(2, 300))
    expect(laneShapes(h)).toEqual([defaultShape(0), defaultShape(1)])

    // И метка при этом СНЯТА: пережившая своё открытие, она перекроила бы noname при следующем
    // обычном заходе в него.
    await h.open(NONAME, scheduleFixture(1, 200))
    expect(laneShapes(h)).toEqual([defaultShape(0)])
  })
})

describe('NP5.6: после «Очистить» раскладка не наследуется от прошлой работы', () => {
  test('устаревшие per-path запись И секция ПЕРЕПИСАНЫ заготовкой', async () => {
    const h = makeHarness()
    storage.set(LANES_STORAGE_KEY, JSON.stringify({ [NONAME]: [STALE_LANE] }))
    sections[idForPath(NONAME)] = { [SECTION_LANES]: [STALE_LANE] }

    // ПРЕДПОСЫЛКА: вчерашняя работа вправду поднимается — ожидаемое состояние сейчас ЛОЖНО.
    await h.open(NONAME, scheduleFixture(1, 200))
    expect(laneShapes(h)).toEqual([{ voiceIds: [0], modes: ['volume'], soloMode: 'spectrum' }])

    // «Очистить»: папка проекта снесена вместе с секциями, файл переписан заготовкой, ПУТЬ ТОТ ЖЕ.
    sections = {}
    applyNonameViewTemplate(NONAME)
    await h.open(NONAME, scheduleFixture(1, 210))

    expect(laneShapes(h)).toEqual([templateShape(0)])
    // Обе записи вчерашней работы переписаны — иначе следующее открытие подняло бы её снова, а
    // ветка миграции засеяла бы её в секцию нового документа.
    expect(storedModes(NONAME)).toEqual([['base', 'beat']])
    expect(sectionModes(NONAME)).toEqual([['base', 'beat']])

    // И круг замыкается: обычное переоткрытие — уже БЕЗ метки — показывает заготовку, а не вчерашнее.
    await h.open(FOREIGN, scheduleFixture(2, 300))
    await h.open(NONAME, scheduleFixture(1, 220))
    expect(laneShapes(h)).toEqual([templateShape(0)])
  })

  test('УСТАРЕВШАЯ СЕКЦИЯ, приехавшая ПОСЛЕ заготовки, её не перебивает', async () => {
    // Папку могли и не снести (файл удалили мимо нас, проект остался) — тогда секция приезжает
    // живой и описывает прошлое этого пути. Ветка асинхронная, и на экране её промах виден не сразу:
    // дорожка сперва правильная, а через такт становится вчерашней.
    const h = makeHarness()
    sections[idForPath(NONAME)] = { [SECTION_LANES]: [STALE_LANE] }

    applyNonameViewTemplate(NONAME)
    await h.open(NONAME, scheduleFixture(1, 200))

    expect(laneShapes(h)).toEqual([templateShape(0)])
    expect(sectionModes(NONAME)).toEqual([['base', 'beat']])
  })
})

describe('NP5.6: метка переживает окно «путь сменился, дамп ещё не приехал»', () => {
  test('перестройка с пустым расписанием метку НЕ съедает', async () => {
    // Самый обычный порядок событий, и он же самый опасный: `schedule` — computed по кэшу стора
    // аудио, и между сменой пути и приехавшим дампом он законно равен `null`. Такая перестройка
    // ничего не показывает (дорожек нет вовсе), и если метку снять там, новорождённый документ
    // получит умолчание — то есть ровно тот дефект, ради которого шаг и делается.
    const h = makeHarness()
    await h.open(FOREIGN, scheduleFixture(2, 300))

    applyNonameViewTemplate(NONAME)
    h.path.value = NONAME
    h.schedule.value = null
    await settle()
    expect(h.g.lanes.value).toEqual([])

    h.schedule.value = scheduleFixture(1, 200) as GnauralScheduleData
    await settle()

    expect(laneShapes(h)).toEqual([templateShape(0)])
  })
})

// ── NP7.4 (NP-D30): «ОЧИСТИТЬ» ПРИ СОДЕРЖИМОМ, УЖЕ РАВНОМ ЗАГОТОВКЕ ──────────────────────────────────
//
// Решение владельца дословно: «„Очистить“ всегда возвращает раскладку графиков к заготовке, даже если
// файл уже совпадал с ней». Находка NP5.6: при таком содержимом перечитанный файл совпадает с БАЗОЙ
// модели, `buildModel` уходит по ветке «skip — dump equals the model BASE», перестройки нет — и метка
// заготовки не снимается, а раскладка остаётся той, что владелец накрутил.
//
// КАК ЭТО СОСТОЯНИЕ ВООБЩЕ СКЛАДЫВАЕТСЯ. Раскладка в файле не живёт (она в секции проекта), поэтому
// «файл равен заготовке, а раскладка нет» — это просто «владелец поменял раскладку». Но одной правки
// раскладки мало: без шагов журнала и при содержимом, равном заготовке, «Новый» не спрашивает вовсе
// (`already-fresh`), и до «Очистить» не дойти. Нужен ещё НЕПУСТОЙ журнал при прежнем содержимом —
// правка точки и её отмена. Этим замок и начинает, и каждую предпосылку проверяет отдельно.
//
// «Очистить» здесь — ровно его клиентский хвост после ручки (`stores/project-new.ts`): папка проекта
// снесена вместе с секциями, `applyNonameViewTemplate`, `forgetJournalAfterProjectDelete`,
// перечитывание файла (то же содержимое — НОВЫЙ объект, как отдаёт стор аудио).
describe('NP7.4 (NP-D30): «Очистить» возвращает раскладку и тогда, когда файл уже был заготовкой', () => {
  /** Раскладка, накрученная владельцем поверх заготовки: «Громкости» у заготовки не бывает никогда. */
  const customShape: LaneShape = { voiceIds: [0], modes: ['base', 'beat', 'volume'], soloMode: 'off' }

  /**
   * noname родился из заготовки (как на старте, `created === true`), владелец добавил «Громкость»,
   * поправил точку и отменил правку. Возвращает оснастку в состоянии «Новый» спросит, а перечитанная
   * после «Очистить» заготовка совпадёт с БАЗОЙ модели» — каждая предпосылка проверена отдельно
   * (память «Assertions that pass by themselves»).
   */
  async function customizedNoname(): Promise<Harness> {
    const h = makeHarness()
    applyNonameViewTemplate(NONAME)
    await h.open(NONAME, scheduleFixture(1, 200))
    expect(laneShapes(h)).toEqual([templateShape(0)])

    h.g.toggleLaneMode(h.g.lanes.value[0]!.id, 'volume', true)
    expect(h.g.setPointValues({ voiceId: 0, pointIndex: 0 }, { baseFreq: 250, beatFreqHalf: 5, volL: 1, volR: 1 })).toBe(true)
    expect(h.g.undoEdit()).toBe(true)
    await settle()

    expect(laneShapes(h)).toEqual([customShape])
    // Журнал НЕПУСТ — «Новый» спрашивает и предлагает «Очистить» (NP-D3).
    expect(h.g.undoSteps.value.length).toBeGreaterThan(0)
    // Содержимое — снова заготовка: перечитанный файл совпадёт с БАЗОЙ модели, то есть ворота
    // buildModel («skip — dump equals the model BASE») его пропустят. Совпадение ПО ПОДПИСИ, а не по
    // байтам: ворота сравнивают `scheduleContentSignature`, байты файла им неведомы.
    const m = h.g.model.value!
    expect(scheduleContentSignature(scheduleFixture(1, 200) as GnauralScheduleData, [])).toBe(m.savedSignature)
    expect(m.currentSignature).toBe(m.savedSignature)

    return h
  }

  /** Клиентский хвост «Очистить» после ручки: папка проекта снесена, вид заготовки, журнал забыт,
   *  файл перечитан — то же содержимое, НОВЫЙ объект (как отдаёт стор аудио). */
  async function clearToTemplate(aHarness: Harness): Promise<void> {
    sections = {}
    applyNonameViewTemplate(NONAME)
    aHarness.g.forgetJournalAfterProjectDelete()
    aHarness.schedule.value = scheduleFixture(1, 200) as GnauralScheduleData
    await settle()
  }

  test('раскладка возвращается к заготовке и записывается туда же, куда при отличающемся файле', async () => {
    const h = await customizedNoname()

    await clearToTemplate(h)

    expect(laneShapes(h)).toEqual([templateShape(0)])
    // Иначе следующее открытие подняло бы «Громкость» из per-path записи, а миграция засеяла бы её
    // в секцию нового проекта.
    expect(storedModes(NONAME)).toEqual([['base', 'beat']])
    expect(sectionModes(NONAME)).toEqual([['base', 'beat']])
    expect(h.g.undoSteps.value).toHaveLength(0)
  })

  test('метка снята ЭТОЙ перестройкой и не доживает до следующей', async () => {
    const h = await customizedNoname()
    await clearToTemplate(h)

    // Владелец снова настроил раскладку, а файл того же документа потом сменился (правка снаружи):
    // полная перестройка обязана поднять ЕГО раскладку. Пережившая «Очистить» метка молча вернула бы
    // здесь заготовку поверх его работы.
    h.g.toggleLaneMode(h.g.lanes.value[0]!.id, 'volume', true)
    await settle()
    expect(laneShapes(h)).toEqual([customShape])
    h.schedule.value = scheduleFixture(1, 230) as GnauralScheduleData
    await settle()

    expect(laneShapes(h)).toEqual([customShape])
  })

  test('обычное перечитывание того же содержимого БЕЗ метки раскладку владельца не трогает', async () => {
    // Граница правки: ворота buildModel обходятся ТОЛЬКО ради документа, который прямо сейчас
    // родился из заготовки. Перечитывание неизменённого файла (ws schedule-changed, запуск) — это
    // прежний «skip», и история с раскладкой обязаны его пережить (UG1.1).
    const h = makeHarness()
    await h.open(NONAME, scheduleFixture(1, 200))
    h.g.toggleLaneMode(h.g.lanes.value[0]!.id, 'volume', true)
    expect(h.g.setPointValues({ voiceId: 0, pointIndex: 0 }, { baseFreq: 250, beatFreqHalf: 5, volL: 1, volR: 1 })).toBe(true)
    expect(h.g.undoEdit()).toBe(true)
    await settle()
    const stepsBefore = h.g.undoSteps.value.length
    expect(stepsBefore).toBeGreaterThan(0)

    h.schedule.value = scheduleFixture(1, 200) as GnauralScheduleData
    await settle()

    expect(laneShapes(h)).toEqual([{ voiceIds: [0], modes: ['base', 'volume'], soloMode: 'off' }])
    expect(h.g.undoSteps.value).toHaveLength(stepsBefore)
  })

  test('метка ЧУЖОГО пути ворота не открывает', async () => {
    const h = makeHarness()
    await h.open(NONAME, scheduleFixture(1, 200))
    h.g.toggleLaneMode(h.g.lanes.value[0]!.id, 'volume', true)
    await settle()

    applyNonameViewTemplate(FOREIGN)
    h.schedule.value = scheduleFixture(1, 200) as GnauralScheduleData
    await settle()

    expect(laneShapes(h)).toEqual([{ voiceIds: [0], modes: ['base', 'volume'], soloMode: 'off' }])
    // Чужая метка осталась стоять (её снимет первая полная перестройка) — прибираем за собой: метка
    // живёт в модуле на весь прогон `bun test` и уехала бы в соседний файл набора.
    takeGtrackLanesTemplate(null)
  })
})

// ── NP7.15 (NP-D44): ВИД ЗАГОТОВКИ, ЗАПИСАННЫЙ МИМО ЭКРАНА ──────────────────────────────────────────
//
// Решение владельца: «Проект → Сохранить как…» из noname сбрасывает noname ЦЕЛИКОМ — и файл, и
// раскладку графиков. Но сброс идёт, когда на экране уже КОПИЯ: метка заготовки здесь бессильна (её
// снимет перестройка копии), и noname не перечитывается. Предмет — что записанное
// `storeNonameViewTemplate` живой слой дорожек прочтёт как заготовку при СЛЕДУЮЩЕМ открытии noname,
// в том числе новым экземпляром слоя (перезапуск окна: `created: false`, меток нет вовсе), и что
// открытый документ этим не задет. Голоса заготовки — настоящие (`buildNonameTemplateSchedule` из
// умолчаний Настроек), фикстура noname — один голос с id 0, как у живого движка.
describe('NP7.15 (NP-D44): раскладка noname, сброшенного мимо экрана', () => {
  /** Вчерашняя работа noname в обоих хранилищах, открыт ЧУЖОЙ документ, и noname «сброшен». */
  async function resetNonameWhileForeignOpen(): Promise<{ readonly h: Harness; readonly foreign: LaneShape[] }> {
    const h = makeHarness()
    storage.set(LANES_STORAGE_KEY, JSON.stringify({ [NONAME]: [STALE_LANE] }))
    await h.open(FOREIGN, scheduleFixture(2, 300))
    const foreign = laneShapes(h)
    expect(foreign).toEqual([defaultShape(0), defaultShape(1)])

    // reset-default снёс папку noname вместе с секциями; вид заготовки — в его хранилища.
    delete sections[idForPath(NONAME)]
    storeNonameViewTemplate(NONAME, { ...DEFAULT_NEW_PROJECT_DEFAULTS })
    await settle()

    return { h, foreign }
  }

  test('хранилища noname — заготовка; экран открытого документа и метки не тронуты', async () => {
    const { h, foreign } = await resetNonameWhileForeignOpen()

    expect(storedModes(NONAME)).toEqual([['base', 'beat']])
    expect(sectionModes(NONAME)).toEqual([['base', 'beat']])
    expect(laneShapes(h)).toEqual(foreign)
    // У открытого документа умолчание не записано (PR-D13) — и заготовка noname туда не протекла.
    expect(storedFor(FOREIGN)).toBeNull()
    expect(sectionModes(FOREIGN)).toBeNull()
    // Меток нет — ни на noname, ни на открытый документ: снимать их некому, и перестройка открытого
    // документа не должна найти здесь ничего.
    expect(isGtrackLanesTemplatePending(NONAME)).toBe(false)
    expect(isGtrackLanesTemplatePending(FOREIGN)).toBe(false)
  })

  test('следующее открытие noname в том же сеансе — заготовка, а не вчерашняя работа', async () => {
    const { h } = await resetNonameWhileForeignOpen()

    await h.open(NONAME, scheduleFixture(1, 200))

    expect(laneShapes(h)).toEqual([templateShape(0)])
  })

  test('перезапуск (новый экземпляр слоя, меток нет) — тоже заготовка', async () => {
    await resetNonameWhileForeignOpen()

    const restarted = makeHarness()
    await restarted.open(NONAME, scheduleFixture(1, 200))

    expect(laneShapes(restarted)).toEqual([templateShape(0)])
  })
})
