// ЗАМОК QA-I08 — «ВЕРНУТЬ ИСХОДНОЕ СОСТОЯНИЕ И ОЧИСТИТЬ ЖУРНАЛ» ДЕЛАЕТ РОВНО ЭТО.
//
// Требование владельца (JF7.1, 2026-08-02, дословно в коде у самого действия): «Я написал руками
// gnaural файл, загрузил его в редактор, поредактировал и после этого хочу вернуть "всё как было"
// и стереть историю правок».
//
// ЧТО СТЕРЕЖЁТСЯ И ПОЧЕМУ ИМЕННО ЗАМКОМ. Одно нажатие на строке «Исходное состояние» обещает
// ЧЕТЫРЕ вещи сразу, и они независимы: состояние возвращается к позиции 0; файл перезаписывается
// исходным содержимым; журнал стирается целиком — в памяти И на сервере; база журнала
// перепинывается на восстановленное состояние, чтобы следующая правка укоренилась ОТ НЕГО, а не от
// отредактированного. Действие необратимо (журнал на сервере стирается насовсем), поэтому опасен
// не отказ целиком — его видно, — а исполнение НАПОЛОВИНУ: журнал стёрт, файл не вернулся; или
// файл вернулся, а корень журнала остался в отредактированном состоянии, и это выяснится лишь на
// следующем запуске, когда возвращать будет нечего. Каждое из четырёх обещаний проверяется
// отдельно, и мутация любого из них обязана красить свой тест (матрица — в конце файла).
//
// ЗАВЕДЁН 2026-09-06 по слову владельца на ревизии незакрытых работ: инвариант QA-I08 стоял без
// замка с 2 августа, и `resetToInitialAndClearHistory` не был назван НИ ОДНИМ тестом воркспейса.
// Вторая половина инварианта (пейджер «Ранняя история» не показывается пустым, JF7.8) уже закрыта
// юнитами undoLogHasEarlierHistory в undo-log-adoption.test.ts — здесь она не дублируется.
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец f0019-log-root-id-space), а не
// общий синглтон. Выбрано ЗАМЕРОМ, а не вкусом: синглтон дорожек один на весь прогон bun, и в
// полном наборе он приходит сюда с моделью и историей СОСЕДНЕГО файла — измерено, 4 чужих шага,
// причём `applyPointEdit` при этом возвращает true, правя чужую модель. Замок на синглтоне зелен
// соло и красен в наборе, то есть бесполезен именно там, где нужен.
//
// ЦЕНА СВОЕГО ЭКЗЕМПЛЯРА И ЧЕМ ОНА ПОКРЫТА: write-through заканчивается перезагрузкой расписания
// через стор (`loadGnauralSchedule` → watcher → buildModel), и только там базовая подпись модели
// переезжает на сохранённое состояние (`markSaved`). Свой `scheduleRef` этого сам не получает,
// поэтому перезагрузку здесь моделирует стаб: записав «файл», он тут же отдаёт этот же файл в
// `scheduleRef` — ровно то, что делает стор, и тем же содержимым, которое вернул бы эндпоинт.
// Без этой строки модель после успешной записи оставалась бы «грязной» навсегда, и замок мерил бы
// полукруг (проверено: в следе тогда нет ни одной строки `buildModel`).
//
// Подменён ровно один шов — fetch; модель, журнал и очередь коммитов настоящие. Стаб ведёт себя
// как ФАЙЛ: что записали, то оба эндпоинта — и расписание, и документ — потом и отдают.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type Ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { useGtrackLanes } from './use-gtrack-lanes'
import { flushPendingProjectWritesAwaited } from './use-project'

const FILE = 'C:/probe/qa-i08-reset.gnaural'
const PROJECT_ID = 'qa-i08-project'
/**
 * Исходное значение правимой точки — то, к которому обязан вернуть сброс. Нарочно НЕ 200: 200 стоит
 * в фикстурах доброй половины соседних замков, и на нём проверка «модель наша» проходила бы по
 * совпадению — ровно так чужая модель однажды и просочилась в этот замок незамеченной.
 */
const ORIGINAL_BASE = 173
/** Значение после правки — то, которого после сброса не должно остаться нигде. */
const EDITED_BASE = 267

const segment = (
  startSec: number,
  endSec: number,
  over: Record<string, number> = {},
): unknown => ({
  startSec,
  endSec,
  durationSec: endSec - startSec,
  baseFreqStart: ORIGINAL_BASE,
  baseFreqEnd: ORIGINAL_BASE,
  beatFreqHalfStart: 5,
  beatFreqHalfEnd: 6,
  volLStart: 1,
  volLEnd: 1,
  volRStart: 1,
  volREnd: 1,
  ...over,
})

/**
 * Один голос, два сегмента (3 точки — цикличный формат замыкает последнюю на первую).
 *
 * ЗНАЧЕНИЕ ПРАВИМОЙ ТОЧКИ ЖИВЁТ НА ГРАНИЦЕ СЕГМЕНТОВ, и форма взята из выверенного соседа
 * (f0004-undo-save-race): точка 1 — это КОНЕЦ первого сегмента и НАЧАЛО второго, поэтому значение
 * обязано стоять в обоих. Первая редакция этой фикстуры клала его в baseFreqStart/End второго
 * сегмента, то есть описывала другую правку; перезагруженный дамп тогда не совпадал ни с базой, ни
 * с текущим состоянием, модель после успешной записи оставалась «грязной», и замок обвинял
 * программу в том, чего она не делала.
 */
const scheduleFixture = (base: number): unknown => ({
  title: 'qa-i08',
  author: 'probe',
  description: 'reset to initial + clear history',
  totalTimeSec: 60,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [{
    id: 0,
    type: 'binaural',
    typeIndex: 0,
    description: 'alpha',
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 60,
    entryCount: 2,
    entries: [
      segment(0, 30, { baseFreqEnd: base }),
      segment(30, 60, { baseFreqStart: base, beatFreqHalfEnd: 5 }),
    ],
  }],
})

const DOC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
    <title>qa-i08</title>
    <loops>1</loops>
    <overallvolume_left>1.0</overallvolume_left>
    <overallvolume_right>1.0</overallvolume_right>
    <stereoswap>0</stereoswap>
    <voice>
        <id>0</id>
        <description>alpha</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="${ORIGINAL_BASE}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="${ORIGINAL_BASE}" beatfreq="12" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

interface AppendedCommit {
  readonly type?: string
  readonly cid?: string
  readonly parent?: string | null
  readonly payload?: unknown
}

/**
 * Содержимое, «лежащее на диске»: обновляется сохранениями и читается ОБОИМИ эндпоинтами — и
 * расписанием, и документом редактора.
 *
 * ДОКУМЕНТ ТОЖЕ ОБЯЗАН БЫТЬ ФАЙЛОМ, и это не мелочь оснастки: `saveEdits` работает как
 * «вычитать документ → пропатчить его моделью → сохранить». Первая редакция этого харнесса
 * отдавала на документ ВСЕГДА исходный XML, поэтому после сброса патч совпадал с вычитанным,
 * сохранять было нечего, и замок обвинял программу в том, чего она не делала. Симптом был ровно
 * такой, какой и ждёшь от настоящего дефекта («после сброса файл не перезаписан»), — поэтому
 * стаб проверен раньше, чем заведена находка.
 */
let diskBase = ORIGINAL_BASE
let diskDoc = ''
/** Расписание текущего стенда: сюда стаб отдаёт «перезагрузку» после записи, как это делает стор. */
let liveScheduleRef: Ref<GnauralScheduleData | null> | null = null
let saved: { content: string, base: number }[] = []
let appended: AppendedCommit[] = []
let undoLogCleared: string[] = []
let diag: string[] = []
let mtime = 1000

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

/** Первое вхождение basefreq — точка 0, второе — правимая точка 1 (та же адресация, что в f0004). */
const secondBaseFreq = (aContent: string): number => {
  const hits = [...aContent.matchAll(/basefreq="([\d.]+)"/g)]
  return hits.length >= 2 ? Number(hits[1]![1]) : Number.NaN
}

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string, body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(aInit?.body ?? '{}') as { path?: string, content: string }
      if (req.path === FILE) {
        const base = secondBaseFreq(req.content)
        saved.push({ content: req.content, base })
        if (Number.isFinite(base)) diskBase = base
        diskDoc = req.content
        // Перезагрузка после записи — то, что в приложении делает стор: файл записан, значит с
        // этого мгновения расписание читается из него. Без этого базовая подпись модели никогда не
        // переезжает на сохранённое состояние.
        if (liveScheduleRef !== null) liveScheduleRef.value = scheduleFixture(diskBase) as GnauralScheduleData
      }
      mtime += 1
      return json({ filePath: req.path ?? FILE, changed: true, modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/editor?')) return json({ filePath: FILE, content: diskDoc, modifiedAtMs: mtime })
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture(diskBase))
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID,
        dir: 'C:/probe/projects/qa-i08',
        source: { path: FILE, name: 'qa-i08-reset.gnaural', bytes: 900, mtimeMs: mtime, hash: 'qai08hash' },
        sourceStatus: 'ok',
        createdAt: '2026-09-06',
        updatedAt: '2026-09-06',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    // Тень не участвует: пересадка идентификаторов — предмет F-0019, не этого замка.
    if (url.includes('/api/projects/shadow')) {
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'qai08hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/clear')) {
      undoLogCleared.push(String((JSON.parse(aInit?.body ?? '{}') as { id?: string }).id ?? ''))
      return json(null)
    }
    if (url.includes('/api/projects/undo-log/append')) {
      const body = JSON.parse(aInit?.body ?? '{}') as { id?: string, commits?: AppendedCommit[] }
      // СОБИРАЕМ ТОЛЬКО СВОЙ ПРОЕКТ. Очередь журнала (`pendingUndoLog` в use-project) — модуль на
      // весь прогон bun, и в неё пишут ВСЕ файлы набора: пока чужая пачка не подтверждена, она
      // пересылается по таймеру и попадает в тот стаб, который стоит в это мгновение. Без фильтра
      // в `appended` приезжал корневой снимок соседнего замка (измерено: f0019-project, basefreq
      // 210…240), и проверка ниже брала ЕГО — замок краснел на программе, которая ни при чём.
      if (body.id === PROJECT_ID) appended.push(...(body.commits ?? []))
      // ПОДТВЕРЖДАЕМ РОВНО СТОЛЬКО, СКОЛЬКО ПРИНЯЛИ: ответ `appended: 0` не снимает пачку с очереди
      // (dropAcknowledgedUndoLogCommits режет по appended+skipped), и клиент честно шлёт её снова —
      // бесконечно, до конца прогона, отравляя стабы следующих файлов.
      return json({
        id: String(body.id ?? PROJECT_ID),
        appended: (body.commits ?? []).length,
        skipped: 0,
        rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      return json({ id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.includes('/api/projects/section')) return json({ id: PROJECT_ID, section: null })
    if (url.includes('/api/ui-diag')) {
      // След журнала (journalDiag) — единственный свидетель того, что делает write-through:
      // «auto-write fires» / «auto-write postponed» / «rollback». Собираем его здесь и печатаем в
      // сообщении о падении: иначе «сохранения не случилось» не отличить от «сохранение отложено».
      diag.push(String(aInit?.body ?? '').slice(0, 2000))
      return json({})
    }
    return json({})
  }) as typeof fetch
})

afterAll(async () => {
  // QF8: отложенная запись секции (voiceState слоя дорожек, дебаунс 500 мс) уходила ПОСЛЕ снятия стаба —
  // в настоящий fetch, отказом, и с QF8 становилась вечной серией повторов, стучавшейся в стабы
  // следующих файлов прогона (замечание 3 критика; найдено трассой fetch: id qa-i08-project). Дописать
  // своё, пока стоит свой стаб.
  await flushPendingProjectWritesAwaited(2000)
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

beforeEach(() => {
  diskBase = ORIGINAL_BASE
  diskDoc = DOC_XML
  saved = []
  appended = []
  undoLogCleared = []
  diag = []
})

/** Ожидание УСЛОВИЯ (правило 5 контура: фиксированная пауза уже родила ложную находку F-0001). */
const until = async (aCond: () => boolean, aWhat: string, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) {
      const trail = diag.slice(-12).map((aLine) => `  ${aLine}`).join('\n')
      throw new Error(`не дождались за ${aMs} мс: ${aWhat}\nслед журнала (последние 12):\n${trail}`)
    }
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}

/**
 * Настоящий стор + общий композабл (f0004). Пиния создаётся ТОЛЬКО если активной нет: реестр
 * модулей у bun общий на прогон, синглтон дорожек привязан к пинии того файла, где создан первым,
 * и своя пиния означала бы разговор с ДРУГИМ стором — правка ушла бы в общую модель, а сохранение
 * с чужим путём.
 */
const makeHarness = async () => {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  liveScheduleRef = scheduleRef
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture(ORIGINAL_BASE) as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  // Проект открывается асинхронно; до этого журнал на сервер не пишется.
  await until(() => diag.length > 0, 'композабл ожил и пишет след', 3000).catch(() => undefined)
  const voiceId = gtracks.model.value!.schedule.voices[0]!.id
  const baseFreq = (): number => gtracks.getVoice(voiceId)!.points[1]!.baseFreq
  const editTo = (aBase: number): boolean => {
    const target = gtracks.getVoice(voiceId)!.points[1]!
    return gtracks.applyPointEdit({ voiceId, pointIndex: 1 }, {
      timeSec: target.timeSec,
      baseFreq: aBase,
      beatFreqHalf: target.beatFreqHalf,
      volL: target.volL,
      volR: target.volR,
    })
  }
  return { gtracks, baseFreq, editTo }
}

describe('QA-I08: «Исходное состояние» возвращает файл и стирает журнал', () => {
  test('одно действие выполняет ВСЕ четыре обещания', async () => {
    const h = await makeHarness()

    // ДО ДЕЙСТВИЯ ожидаемое состояние обязано быть ЛОЖНЫМ — иначе зелень ничего не значит.
    // Счёт шагов берётся ОТНОСИТЕЛЬНЫЙ: композабл дорожек — синглтон на весь прогон bun, и в полном
    // наборе он приходит сюда с историей соседнего файла (измерено: 4 шага). Модель при этом наша —
    // значение точки исходное, — а обещание действия и не про «журнал был пуст», а про «журнал
    // станет пуст», сколько бы шагов в нём ни лежало.
    expect(h.baseFreq()).toBe(ORIGINAL_BASE)
    const stepsAtStart = h.gtracks.model.value!.historySteps.length

    expect(h.editTo(EDITED_BASE)).toBe(true)
    await until(() => h.gtracks.model.value!.historySteps.length > stepsAtStart, 'правка легла в журнал')
    await until(() => saved.some((s) => s.base === EDITED_BASE), 'правка доехала до файла')
    await until(() => appended.length > 0, 'коммиты уехали в журнал на сервере')
    expect(h.baseFreq()).toBe(EDITED_BASE)
    expect(diskBase).toBe(EDITED_BASE)
    const savedBeforeReset = saved.length

    // ПРЕДПОСЫЛКА, без которой замок стерёг бы пустоту: правка уже ЛЕЖИТ В ФАЙЛЕ, и модель об этом
    // знает (базовая подпись переехала на сохранённое состояние). Значит вернуть файл к исходному
    // — работа, а не совпадение.
    expect((h.gtracks.model.value as unknown as { isDirty: boolean }).isDirty).toBe(false)

    // ДЕЙСТВИЕ.
    expect(h.gtracks.resetToInitialAndClearHistory()).toBe(true)

    // (1) СОСТОЯНИЕ вернулось к позиции 0.
    expect(h.baseFreq()).toBe(ORIGINAL_BASE)
    expect(h.gtracks.model.value!.historyCursor).toBe(0)

    // (2) ЖУРНАЛ В ПАМЯТИ стёрт целиком.
    expect(h.gtracks.model.value!.historySteps.length).toBe(0)

    // (3) ЖУРНАЛ НА СЕРВЕРЕ стёрт — и именно наш, по id проекта.
    await until(() => undoLogCleared.length > 0, 'на сервер ушла очистка журнала')
    expect(undoLogCleared).toContain(PROJECT_ID)

    // (4) ФАЙЛ перезаписан исходным содержимым (write-through после отката).
    await until(() => saved.length > savedBeforeReset, 'после сброса случилось новое сохранение')
    await until(() => diskBase === ORIGINAL_BASE, 'на диске снова исходное значение')
    expect(saved.at(-1)!.base).toBe(ORIGINAL_BASE)
  }, 20_000)

  test('пустой журнал укореняется снимком ВОССТАНОВЛЕННОГО состояния, а не отредактированного', async () => {
    const h = await makeHarness()

    const stepsAtStart = h.gtracks.model.value!.historySteps.length
    expect(h.editTo(EDITED_BASE)).toBe(true)
    await until(() => h.gtracks.model.value!.historySteps.length > stepsAtStart, 'правка легла в журнал')

    // СБРОС ДО СРАБАТЫВАНИЯ WRITE-THROUGH — и это не украшение сценария, а единственный случай, где
    // перепиновка базы В САМОМ ДЕЙСТВИИ что-то решает. Если дождаться записи, файл перезапишется,
    // перезагрузка после записи переставит базу сама, и мутация «снять перепиновку из действия»
    // замок НЕ покрасит (проверено — так и вышло в первой редакции этого теста). Жест бытовой:
    // владелец жмёт «Исходное состояние» в те же секунды, что и правил.
    expect(saved.length).toBe(0) // предпосылка доказана: файла запись ещё не касалась
    expect(h.gtracks.resetToInitialAndClearHistory()).toBe(true)
    await until(() => undoLogCleared.length > 0, 'журнал на сервере стёрт')

    // Новый корень обязан описывать ВОССТАНОВЛЕННОЕ состояние. Если бы база осталась приколота к
    // отредактированному, снимок-корень нёс бы EDITED_BASE — и на следующем запуске «исходным»
    // считалось бы то, что владелец только что откатил.
    appended = []
    const NEXT_BASE = 311
    expect(h.editTo(NEXT_BASE)).toBe(true)
    await until(() => appended.some((c) => c.type === 'snapshot'), 'пустой журнал укоренился снимком')

    const snapshot = appended.find((c) => c.type === 'snapshot')!
    const bases = ((snapshot.payload as { schedule?: { voices?: { entries?: { baseFreqEnd?: number }[] }[] } })
      .schedule?.voices ?? [])
      .flatMap((v) => (v.entries ?? []).map((e) => e.baseFreqEnd))
      .filter((b): b is number => typeof b === 'number')
    expect(bases.length).toBeGreaterThan(0)
    expect(bases).toContain(ORIGINAL_BASE)
    expect(bases).not.toContain(EDITED_BASE)
  }, 20_000)

  test('СТОРОЖ: посреди незакрытой транзакции действие отказывает и НИЧЕГО не трогает', async () => {
    const h = await makeHarness()
    expect(h.editTo(EDITED_BASE)).toBe(true)
    await until(() => h.gtracks.model.value!.historySteps.length > 0, 'правка легла в журнал')
    const stepsBefore = h.gtracks.model.value!.historySteps.length
    undoLogCleared = []

    // Незакрытая транзакция — это идущий жест (драг). Стереть журнал под ним значило бы разрушить
    // состояние, которое жест ещё правит.
    //
    // ТРАНЗАКЦИЮ ОТКРЫВАЕМ ЕДИНСТВЕННЫМ ВОЗМОЖНЫМ СПОСОБОМ — изнутри `edit()`: публичного
    // beginTransaction у модели нет. Первая редакция этого теста дёргала несуществующий метод и
    // выходила по `if (!inTransaction) return` — то есть была зелёной, не проверив НИЧЕГО
    // (проверка, проходящая сама по себе). Поймано сверкой с исходником модели, а не прогоном:
    // такой тест зелен по обе стороны любой починки.
    const model = h.gtracks.model.value as unknown as {
      edit: (aMutator: () => void, aKind?: string) => void
      inTransaction: boolean
    }
    // `null as …`, а не аннотация: присваивание внутри замыкания компилятор не видит и сузил бы
    // аннотированную переменную до `null` — тогда `.toBe(true)` ниже не проходит проверку типов.
    let insideTransaction = null as boolean | null
    let refusedInside = null as boolean | null
    model.edit(() => {
      insideTransaction = model.inTransaction
      refusedInside = h.gtracks.resetToInitialAndClearHistory()
    }, 'probe-open-transaction')

    // Предпосылка теста доказана изнутри: транзакция ДЕЙСТВИТЕЛЬНО была открыта.
    expect(insideTransaction).toBe(true)
    expect(refusedInside).toBe(false)
    // И отказ был полным: ни состояние, ни журнал в памяти, ни журнал на сервере не тронуты.
    expect(h.baseFreq()).toBe(EDITED_BASE)
    expect(h.gtracks.model.value!.historySteps.length).toBeGreaterThanOrEqual(stepsBefore)
    expect(undoLogCleared).toEqual([])
  }, 20_000)
})

// МУТАЦИОННАЯ МАТРИЦА — прогнана 2026-09-06 на ИТОГОВОЙ оснастке (первую матрицу пришлось
// перепрогнать: она доказывалась на другом стенде и после его замены не значила ничего). Каждая
// мутация — отдельным прогоном `resetToInitialAndClearHistory`, после каждой исходник восстановлен
// побайтово (git status пуст):
//   * снять `rollbackToCursor(0)`     -> «состояние вернулось»: ожидалось 173, получено 267;
//   * снять `clearUndoHistory('all')` -> «журнал стёрт»: в памяти ожидалось 0 шагов, получен 1,
//                                        и очистка на сервер не ушла;
//   * снять охранник `m.inTransaction` -> сторож: действие вернуло true посреди открытой транзакции;
//   * снять перепиновку `undoLogBaseScheduleWithIds` -> НЕ КРАСНЕЕТ НИЧЕГО, и это записано как
//     измеренный факт, а не забыто. Причина найдена, а не предположена: сброс оставляет модель
//     расходящейся с файлом, поэтому за ним ВСЕГДА идёт восстановительная запись, а перезагрузка
//     после неё переставляет базу сама (`buildModel` -> markSaved -> undoLogBaseScheduleWithIds).
//     Строка в действии — подстраховка на путь, которого в этом сценарии нет. Единственный
//     кандидат на «только она и держит» — сброс ДО срабатывания write-through — проверен отдельно
//     (тест перепиновки специально жмёт сброс, пока `saved.length === 0`) и тоже не краснеет: база
//     там ещё не сдвигалась с загрузки. Ловить это гонкой «успеть до второй записи» замок не
//     станет — гонка в роли барьера уже родила ложную находку F-0001. Поэтому тест перепиновки
//     стережёт СВОЙСТВО, а не строку: пустой журнал укореняется снимком ВОССТАНОВЛЕННОГО
//     состояния, каким бы механизмом это ни достигалось; сломай любой из них — он покраснеет.
//
// ТРИ ЛОЖНЫХ КРАСНЫХ ПО ДОРОГЕ, все — дефекты ОСНАСТКИ, а не программы, и каждый выглядел ровно
// как настоящий дефект («после сброса файл не перезаписан»): стаб документа не вёл себя как файл;
// правка кодировалась не на границе сегментов; общий синглтон подсунул модель соседнего файла, и
// правка уходила в неё, возвращая true. Плюс тест, зелёный сам по себе: сторож дёргал
// несуществующий `beginTransaction` и выходил, не проверив ничего. Отсюда правило для следующего:
// сперва доказать оснастку, потом обвинять программу.
