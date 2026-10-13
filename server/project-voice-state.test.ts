// VSD2.1 (F-0037, QA-I44): правило «дамп несёт волю проекта» — юниты на чистой половине.
//
// Отдельно запирается VSD-D6: звук (voiceMuteMapFrom) и картинка (applyVoiceStateToDump) читают
// ОДНУ разобранную секцию и обязаны отвечать одинаково — расхождение между ними и есть F-0037.

import { describe, expect, test } from "bun:test"

import { applyVoiceStateToDump, parseVoiceStates, publishLoadedScheduleOnce, resolveVoiceMuteTargets, voiceMuteItemsByIndex, voiceMuteMapFrom } from "./project-voice-state"

const voice = (aId: number, aOverrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: aId,
  type: "0",
  typeIndex: 0,
  description: `voice ${aId}`,
  hidden: false,
  muted: false,
  mono: false,
  color: null,
  audioFilePath: "",
  totalDurationSec: 60,
  entryCount: 0,
  entries: [],
  ...aOverrides,
})

const dumpOf = (...aVoices: Record<string, unknown>[]): Record<string, unknown> => ({
  title: "t",
  author: "a",
  description: "d",
  totalTimeSec: 60,
  voices: aVoices,
})

const voicesOf = (aDump: unknown): Record<string, unknown>[] => (aDump as { voices: Record<string, unknown>[] }).voices

describe("parseVoiceStates", () => {
  test("берёт записи по целым ключам", () => {
    const states = parseVoiceStates({ "0": { muted: true }, "12": { color: "#fff" } })
    expect([...states.keys()]).toEqual([0, 12])
    expect(states.get(0)?.muted).toBe(true)
  })

  test("мусор молча отбрасывается, а не роняет расписание", () => {
    const states = parseVoiceStates({ "0": { muted: true }, x: { muted: true }, "1.5": {}, "2": null, "3": [1] })
    expect([...states.keys()]).toEqual([0])
  })

  test("секции нет / секция не объект -> пустая карта", () => {
    expect(parseVoiceStates(null).size).toBe(0)
    expect(parseVoiceStates("нет").size).toBe(0)
    expect(parseVoiceStates([{ muted: true }]).size).toBe(0)
  })
})

describe("voiceMuteMapFrom — проекция, на которую смотрит рендер", () => {
  // Семантика ДО VSD2.1: в карту попадал только булев muted. Она входит в ключ кэша рендера
  // (voiceMuteFingerprint), поэтому её нельзя менять заодно с подмешиванием.
  test("в карту попадает только БУЛЕВ muted", () => {
    const map = voiceMuteMapFrom(parseVoiceStates({
      "0": { muted: true },
      "1": { muted: false },
      "2": { muted: "true" },
      "3": { color: "#fff" },
    }))
    expect([...map.entries()]).toEqual([[0, true], [1, false]])
  })
})

describe("applyVoiceStateToDump", () => {
  test("подмешивает все три поля", () => {
    const merged = applyVoiceStateToDump(
      dumpOf(voice(0), voice(1)),
      parseVoiceStates({ "0": { muted: true, hidden: true, color: "#ff00ff" } }),
    )
    expect(voicesOf(merged)[0]).toMatchObject({ muted: true, hidden: true, color: "#ff00ff" })
    // Голос без записи не трогается вовсе.
    expect(voicesOf(merged)[1]).toMatchObject({ muted: false, hidden: false, color: null })
  })

  test("ОТСУТСТВУЮЩЕЕ поле означает «решает файл» — часть правила, а не деталь", () => {
    const merged = applyVoiceStateToDump(
      dumpOf(voice(0, { muted: true, hidden: true, color: "#123456" })),
      parseVoiceStates({ "0": { muted: false } }),
    )
    expect(voicesOf(merged)[0]).toMatchObject({ muted: false, hidden: true, color: "#123456" })
  })

  test("color: null — это ЗНАЧЕНИЕ (сбросить в палитру), а не отсутствие", () => {
    const merged = applyVoiceStateToDump(
      dumpOf(voice(0, { color: "#123456" })),
      parseVoiceStates({ "0": { color: null } }),
    )
    expect(voicesOf(merged)[0]!.color).toBeNull()
  })

  test("не-булев hidden/muted игнорируется — файл решает", () => {
    const merged = applyVoiceStateToDump(
      dumpOf(voice(0, { muted: true, hidden: true })),
      parseVoiceStates({ "0": { muted: "false", hidden: 0 } }),
    )
    expect(voicesOf(merged)[0]).toMatchObject({ muted: true, hidden: true })
  })

  test("VSF3.1: не-строковый color игнорируется — файл решает, как и у hidden/muted", () => {
    // Симметрия проверки по ТИПУ (VSF-D4). Секция — пользовательский JSON, и число/объект/массив в
    // color попали бы на экран типизированными как `string | null`. Формат (hex) здесь намеренно НЕ
    // проверяется: это правило живёт у потребителей (GnauralCore/ui/composables/gtrack-voice-color.ts),
    // и вторая его копия здесь была бы ровно тем расхождением, от которого уводит VSD-D6.
    for (const bad of [123, {}, [], true]) {
      const merged = applyVoiceStateToDump(
        dumpOf(voice(0, { color: "#123456" })),
        parseVoiceStates({ "0": { color: bad } }),
      )
      expect(voicesOf(merged)[0]!.color).toBe("#123456")
    }
  })

  test("вход не мутируется", () => {
    const dump = dumpOf(voice(0))
    applyVoiceStateToDump(dump, parseVoiceStates({ "0": { muted: true } }))
    expect(voicesOf(dump)[0]!.muted).toBe(false)
  })

  test("непонятый дамп доезжает до клиента как есть — ронять расписание хуже", () => {
    const states = parseVoiceStates({ "0": { muted: true } })
    expect(applyVoiceStateToDump(null, states)).toBeNull()
    expect(applyVoiceStateToDump("не json-объект", states)).toBe("не json-объект")
    expect(applyVoiceStateToDump({ voices: "нет" }, states)).toEqual({ voices: "нет" })
    const noMatch = dumpOf(voice(7))
    expect(applyVoiceStateToDump(noMatch, states)).toBe(noMatch)
    expect(applyVoiceStateToDump(noMatch, parseVoiceStates({}))).toBe(noMatch)
  })
})

describe("VSD-D6: то, что СЛЫШНО, и то, что ВИДНО, идут из одного чтения секции", () => {
  // Смысл находки F-0037 — расхождение звука и картинки. Звук берёт mute из voiceMuteMapFrom,
  // картинка — из applyVoiceStateToDump; обе читают одну и ту же разобранную секцию, и этот блок
  // запирает именно РАВЕНСТВО их ответов. Разойдись они по трактовке (скажем, muted:"true"), и
  // голос снова пойдёт замьюченным при выключенном тумблере — то есть находка вернётся целиком.
  const sections: Record<string, unknown>[] = [
    { "0": { muted: true, hidden: true, color: "#ff00ff" } },
    { "0": { muted: false } },
    { "0": { muted: "true" } },
    { "0": { color: null } },
    { "0": {} },
    { "1": { muted: true } },
    {},
  ]

  for (const [index, section] of sections.entries()) {
    test(`секция #${index}: ${JSON.stringify(section)}`, () => {
      const states = parseVoiceStates(section)
      // В файле голос 0 замьючен, голос 1 — нет: так видно и подмешивание, и падение на файл.
      const dump = dumpOf(voice(0, { muted: true, hidden: true, color: "#123456" }), voice(1))
      const shown = voicesOf(applyVoiceStateToDump(dump, states))
      const heard = voiceMuteMapFrom(states)

      for (const shownVoice of shown) {
        const id = shownVoice.id as number
        const fileMuted = (voicesOf(dump).find((aVoice) => aVoice.id === id) as Record<string, unknown>).muted
        expect(shownVoice.muted).toBe(heard.get(id) ?? fileMuted)
      }
    })
  }
})

// new-project NP1.4 (NP-D17, «Mute по индексу»): «вставка/удаление голоса сдвигает цели». Замок на
// СДВИГ: воля проекта записана по id голоса, движок понимает только порядковый номер в том
// расписании, которое он загрузил, и после правки состава голосов эти два адреса расходятся.
describe("voiceMuteItemsByIndex — переадресация mute с id на индекс (NP-D17)", () => {
  /** Голос в терминах правила: id и то, что о mute сказал сам файл. */
  const v = (aId: number, aMuted = false): { id: number; muted: boolean } => ({ id: aId, muted: aMuted })

  test("РЕШАЮЩИЙ: голос вставлен в СЕРЕДИНУ — те же id получают mute по НОВЫМ индексам", () => {
    const states = parseVoiceStates({ "10": { muted: true }, "30": { muted: true } })
    // Было [10, 20, 30]: цели — индексы 0 и 2.
    expect(voiceMuteItemsByIndex([v(10), v(20), v(30)], states)).toEqual([
      { voiceIndex: 0, muted: true },
      { voiceIndex: 2, muted: true },
    ])
    // Стало [10, 99, 20, 30]: тот же id 30 уехал на индекс 3, и молчание про 99 не делает его целью.
    expect(voiceMuteItemsByIndex([v(10), v(99), v(20), v(30)], states)).toEqual([
      { voiceIndex: 0, muted: true },
      { voiceIndex: 3, muted: true },
    ])
  })

  test("голос удалён — соседи не сдвигаются в ЧУЖОЙ mute", () => {
    const states = parseVoiceStates({ "30": { muted: true } })
    expect(voiceMuteItemsByIndex([v(10), v(20), v(30)], states)).toEqual([{ voiceIndex: 2, muted: true }])
    // Убрали голос 10: на индексе 1 теперь 30, а на индексе 2 — никого. Приказ обязан переехать
    // вместе с id, а не остаться на прежнем номере, где сидит ЧУЖОЙ голос.
    expect(voiceMuteItemsByIndex([v(20), v(30)], states)).toEqual([{ voiceIndex: 1, muted: true }])
    // А если ушёл сам приглушённый — приказывать некому и некуда.
    expect(voiceMuteItemsByIndex([v(10), v(20)], states)).toEqual([])
  })

  test("шлётся только РАСХОЖДЕНИЕ с тем, что голос уже несёт", () => {
    const states = parseVoiceStates({ "10": { muted: true }, "20": { muted: false } })
    // 10 уже приглушён файлом, 20 уже звучит — говорить движку нечего.
    expect(voiceMuteItemsByIndex([v(10, true), v(20, false)], states)).toEqual([])
    expect(voiceMuteItemsByIndex([v(10, false), v(20, true)], states)).toEqual([
      { voiceIndex: 0, muted: true },
      { voiceIndex: 1, muted: false },
    ])
  })

  test("то же чтение секции, что у рендера: не-булев muted и молчание секции целями не становятся", () => {
    const states = parseVoiceStates({ "10": { muted: "yes" }, "20": { hidden: true }, "30": { muted: true } })
    // VSD-D6: звук и картинка идут из одного чтения — здесь это voiceMuteMapFrom под капотом.
    expect(voiceMuteItemsByIndex([v(10), v(20), v(30)], states)).toEqual([{ voiceIndex: 2, muted: true }])
    expect(voiceMuteItemsByIndex([v(10), v(20), v(30)], parseVoiceStates({}))).toEqual([])
  })
})

// new-project NP2.7 (NP-D24, «Mute адресуется ИДЕНТИФИКАТОРОМ голоса»). Замок на РАСХОЖДЕНИЕ
// СОСТАВОВ: движок играет расписание, которое ЗАГРУЗИЛ, а клиент считает индексы по свежему дампу
// ФАЙЛА. Пока состав не правили, оба списка совпадают и разницы не видно; удаление голоса во время
// игры (NP5.2) разводит их, и индекс из дампа адресует ЧУЖОЙ голос.
describe("resolveVoiceMuteTargets — переадресация присланного mute по id (NP-D24)", () => {
  /** Голос загруженного расписания в терминах правила: адресует его только id. */
  const loaded = (aId: number): { id: number } => ({ id: aId })

  test("РЕШАЮЩИЙ: играет [10,20,30], клиент считает по дампу [20,30] — адресуется ТОТ ЖЕ голос", () => {
    // Голос 10 удалён из файла и файл сохранён во время игры. Движок этого не заметил: он играет
    // прежний состав. Клиент глушит голос 30 и честно считает его индекс по тому, что видит: 1.
    const engineVoices = [loaded(10), loaded(20), loaded(30)]
    const fromFreshDump = [{ voiceIndex: 1, voiceId: 30, muted: true }]

    // 30 в загруженном составе стоит третьим — туда приказ и уходит.
    expect(resolveVoiceMuteTargets(fromFreshDump, engineVoices)).toEqual([{ voiceIndex: 2, muted: true }])

    // И вот чем это отличается от «как было»: тот же запрос без id глушит голос 20, то есть НЕ ТОТ,
    // по которому щёлкнули. Ради этой строки поле и заведено.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 1, muted: true }], engineVoices)).toEqual([
      { voiceIndex: 1, muted: true },
    ])
  })

  test("id найден — присланный индекс НЕ спорит с ним даже когда он заведомо неверен", () => {
    const engineVoices = [loaded(10), loaded(20), loaded(30)]
    // voiceIndex посчитан по другому списку и права голоса не имеет: id есть — решает id.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 0, voiceId: 30, muted: false }], engineVoices)).toEqual([
      { voiceIndex: 2, muted: false },
    ])
    expect(resolveVoiceMuteTargets([{ voiceIndex: 99, voiceId: 10, muted: true }], engineVoices)).toEqual([
      { voiceIndex: 0, muted: true },
    ])
  })

  test("id в играющем составе НЕТ — элемент отброшен, а не применён по индексу", () => {
    // Голос добавлен в файл во время игры: движок его не загружал, глушить нечего. Падение на
    // voiceIndex было бы промахом по чужому голосу — тем самым, от которого уводит NP-D24.
    const engineVoices = [loaded(10), loaded(20)]
    expect(resolveVoiceMuteTargets([{ voiceIndex: 2, voiceId: 77, muted: true }], engineVoices)).toEqual([])
    // Отбрасывается ровно неизвестный, соседи по запросу доезжают.
    expect(
      resolveVoiceMuteTargets(
        [{ voiceIndex: 2, voiceId: 77, muted: true }, { voiceIndex: 0, voiceId: 20, muted: true }],
        engineVoices,
      ),
    ).toEqual([{ voiceIndex: 1, muted: true }])
  })

  test("id не задан — поведение ПРЕЖНЕЕ: voiceIndex как есть", () => {
    const engineVoices = [loaded(10), loaded(20), loaded(30)]
    expect(
      resolveVoiceMuteTargets([{ voiceIndex: 0, muted: true }, { voiceIndex: 2, muted: false }], engineVoices),
    ).toEqual([{ voiceIndex: 0, muted: true }, { voiceIndex: 2, muted: false }])
  })

  test("расписание не загружено — переадресовывать не по чему, идёт voiceIndex", () => {
    // getLoadedSchedule() == null. Отбросить всё значило бы тихо сломать mute там, где расхождения
    // составов ещё нет: запасной адрес честнее молчания.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 1, voiceId: 30, muted: true }], null)).toEqual([
      { voiceIndex: 1, muted: true },
    ])
    expect(resolveVoiceMuteTargets([{ voiceIndex: 1, muted: true }], null)).toEqual([{ voiceIndex: 1, muted: true }])
  })

  test("пустой вход и пустой состав ничего не выдумывают", () => {
    expect(resolveVoiceMuteTargets([], [loaded(10)])).toEqual([])
    // Состав пуст (расписание без голосов): известный id не найдётся ни один.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 0, voiceId: 10, muted: true }], [])).toEqual([])
    // А вот без id и на пустом составе адрес остаётся прежним — решает движок, не это правило.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 0, muted: true }], [])).toEqual([{ voiceIndex: 0, muted: true }])
  })

  test("voiceId === 0 — это АДРЕС, а не отсутствие поля", () => {
    // Первый голос корпуса имеет id 0; проверка «if (item.voiceId)» вместо «!== undefined» молча
    // вернула бы его в старое поведение.
    expect(resolveVoiceMuteTargets([{ voiceIndex: 5, voiceId: 0, muted: true }], [loaded(9), loaded(0)])).toEqual([
      { voiceIndex: 1, muted: true },
    ])
  })
})

describe("publishLoadedScheduleOnce (VSF1.1 / VSF-D2)", () => {
  const states = parseVoiceStates({ "0": { muted: true } })
  const schedule = dumpOf(voice(0))

  test("обычный путь: mute протолкнут, публикация ОДНА и несёт подмешанное", () => {
    const published: unknown[] = []
    let pushed = 0
    publishLoadedScheduleOnce(schedule, states, () => { pushed += 1 }, (s) => published.push(s))
    expect(pushed).toBe(1)
    expect(published).toHaveLength(1)
    expect(voicesOf(published[0])[0]!.muted).toBe(true)
  })

  test("отказ ЗВУКА не стоит картинки: публикация одна и всё равно подмешанная", () => {
    const published: unknown[] = []
    publishLoadedScheduleOnce(schedule, states, () => { throw new Error("труба движка молчит") }, (s) => published.push(s))
    expect(published).toHaveLength(1)
    expect(voicesOf(published[0])[0]!.muted).toBe(true)
  })

  test("отказ ПОДМЕШИВАНИЯ не стоит расписания: публикация одна и несёт сырое", () => {
    // Дамп, на котором подмешивание бросает: getter у voices взрывается уже при чтении.
    const hostile = { title: "t", get voices(): unknown { throw new Error("дамп с сюрпризом") } }
    const published: unknown[] = []
    publishLoadedScheduleOnce(hostile, states, () => undefined, (s) => published.push(s))
    expect(published).toHaveLength(1)
    expect(published[0]).toBe(hostile)
  })

  test("РЕШАЮЩИЙ: падение самой публикации не рождает вторую", () => {
    // Ровно тот путь, ради которого VSF-D2 переставил порядок. В прежней форме публикация стояла
    // ВНУТРИ try, а catch публиковал сырое — значит упавшая публикация звала себя второй раз, и
    // наружу уходило устаревшее расписание ПОСЛЕ правильного, перезатирая его.
    let calls = 0
    const publish = (): void => {
      calls += 1
      throw new Error("сокет закрылся")
    }
    expect(() => publishLoadedScheduleOnce(schedule, states, () => undefined, publish)).toThrow("сокет закрылся")
    expect(calls).toBe(1)
  })

  test("падение обоих: публикация всё равно РОВНО ОДНА", () => {
    const hostile = { title: "t", get voices(): unknown { throw new Error("дамп с сюрпризом") } }
    const published: unknown[] = []
    publishLoadedScheduleOnce(hostile, states, () => { throw new Error("и звук тоже") }, (s) => published.push(s))
    expect(published).toHaveLength(1)
  })
})
