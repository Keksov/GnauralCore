// new-project NP2.1/NP3.3 (NP-D2, NP-D3, NP-D16) — ЗАГОТОВКА noname: ОДНО ПРАВИЛО, ОДНО МЕСТО.
//
// ЧТО ЭТО. Документ, из которого рождается проект noname: один голос присланного типа с двумя
// точками умолчаний, обёртка выключена. Раньше это правило жило ЦЕЛИКОМ в
// `MindWaveCore/server/noname-template.ts` — и там ему было самое место, пока читателем был только
// сервер. NP3.3 привёл второго читателя: критерий «непуст» (NP-D3, вторая половина — «содержимое
// отличается от шаблона») обязан знать, ЧЕМ была заготовка, а клиент серверный модуль импортировать
// не может и не должен. Поэтому правило переехало сюда, а сервер зовёт его отсюда — тем же
// направлением, каким он уже берёт `GTrackVoice`, `serializeVoiceBlock` и `VOICE_TYPES`.
//
// ЗДЕСЬ НЕТ НИ ОДНОГО ЧИСЛА УМОЛЧАНИЙ. Шесть значений принадлежат Настройкам (NP-D16, NP-D23,
// `stores/new-project-defaults.ts`) и приходят параметром. Здесь живёт только ФОРМА: сколько
// голосов, сколько точек, какие теги документа и с какими нейтральными значениями формата.
//
// ЧТО ЗДЕСЬ ЖИВЁТ ТРЕМЯ ЛИЦАМИ ОДНОГО И ТОГО ЖЕ:
//   * `buildNonameTemplateSchedule` — заготовка КАК МОДЕЛЬ редактора (`GTrackSchedule`);
//   * `buildNonameTemplateXml` — она же КАК ФАЙЛ (её зовёт сервер; байты не менялись с NP2.1);
//   * `nonameTemplateSignature` — она же КАК ПОДПИСЬ СОДЕРЖИМОГО, с которой сравнивает NP3.3.
// Второе и третье ВЫВЕДЕНЫ из первого, а не написаны рядом с ним: разойтись им негде.
//
// Модуль намеренно не знает ни Vue, ни Quasar, ни сети: цепочка gtrack-xml → gtrack-model →
// perf-log чистая, и серверный код уже ходит по ней (шапка `MindWaveCore/server/noname-template.ts`).
import type { GTrackPoint, GTrackSchedule, GTrackVoice } from './gtrack-model'
import { scheduleSignature } from './gtrack-model'
import { formatXmlNumber, serializeVoiceBlock } from './gtrack-xml'
import { defaultVoiceOwnValues } from './noise-voice'
import { mapPointValues, settlePoint } from './voice-point-params'
import { VOICE_TYPES } from './voice-types'

/**
 * NP-D16: «Умолчания нового проекта» из Настроек — ОДИН объект, который клиент шлёт и в
 * `create-default`, и в `reset-default`, и в ручку хранения (NP2.5). Объявлен ЗДЕСЬ, потому что
 * здесь живёт единственный их потребитель-правило; `project-api.ts` и
 * `MindWaveCore/server/noname-template.ts` его ре-экспортируют, чтобы ни один их импортёр не узнал
 * о переезде. Поля названы так, как их видит файл, чтобы между Настройками и XML не было
 * переводчика.
 */
export interface NewProjectDefaults {
  /** Длительность расписания, секунды (> 0). Время ВТОРОЙ точки голоса; первая всегда в нуле. */
  readonly durationSec: number
  /** Базовая частота, Гц — атрибут `basefreq` (ноль законен: шум и PCM). */
  readonly baseFreq: number
  /** Частота биений, Гц, ПОЛНАЯ — ровно то, что стоит в атрибуте `beatfreq` и что показывает
   *  редактор. Модель хранит половину: `beatFreqHalf = beatFreq / 2`. Деление и умножение на 2 в
   *  IEEE754 точны, так что присланное число доезжает до файла без потери. */
  readonly beatFreq: number
  /** Громкость левого канала точки, 0..1 — `volume_left`. */
  readonly volL: number
  /** Громкость правого канала точки, 0..1 — `volume_right`. */
  readonly volR: number
  /** Тип голоса — НОМЕР из таблицы движка (VOICE_TYPES, NP-D8): `<type>`; binaural = 0. */
  readonly voiceTypeIndex: number
}

/** NP-D2: заголовок заготовки. Совпадает с именем файла — «noname» это и есть имя проекта,
 *  который пользователь ещё не назвал. */
export const NONAME_TITLE = 'noname'

/** Отступ документа. Два пробела — форма, в которой файлы пишет сам редактор (STANDARD_XML);
 *  `<voice>` лежит прямо под корнем, поэтому его собственный отступ и есть один шаг. */
const XML_INDENT = '  '

/**
 * NP-D2: ЗАГОТОВКА КАК МОДЕЛЬ РЕДАКТОРА — единственное описание её содержимого.
 *
 * ПОРЯДОК КЛЮЧЕЙ В ОБОИХ ЛИТЕРАЛАХ ПОВТОРЯЕТ `scheduleToEditable`/`voiceToEditable`
 * (gtrack-model.ts) БУКВА В БУКВУ, и это не косметика: подпись содержимого — это `JSON.stringify`,
 * а он печатает ключи в порядке вставки. Расписание, собранное в другом порядке, дало бы ДРУГУЮ
 * подпись при том же содержимом, и критерий NP3.3 говорил бы «отличается» всегда. Замок на живом
 * движке (MindWaveCore/server/noname-template.test.ts) ловит любую перестановку.
 *
 * Почему обёртка выключена: NP-D2 говорит «не циклический», и тег `<mindwave_cyclic>0` — ровно то,
 * чем это выражается в файле (JF-D16). Следствие видно в entries: две точки при cyclic=false дают
 * один entry длительности durationSec и терминальный entry нулевой длительности со значениями
 * последней точки, — их пишет serializeVoiceEntries, здесь про это знать нечего.
 *
 * `loopCount = 1`, общие громкости `1` и `stereoSwap = false` — нейтральные значения самого
 * ФОРМАТА (ни петель, ни ослабления, ни подмены каналов), а не умолчания из Настроек: NP-D16
 * перечисляет громкость ТОЧКИ, документной громкости в списке нет.
 */
export function buildNonameTemplateSchedule(aDefaults: NewProjectDefaults): GTrackSchedule {
  const voiceType = VOICE_TYPES.find((aType) => aType.index === aDefaults.voiceTypeIndex)
  if (voiceType === undefined) {
    // Недостижимо после checkNewProjectDefaults; бросок стоит здесь, чтобы неоткуда было получить
    // документ с `<type>`, которого движок не знает (он молча читает такой как binaural).
    throw new Error(`noname-template: unknown voiceTypeIndex ${aDefaults.voiceTypeIndex}`)
  }

  // GTrackPoint.id — сессионная идентичность для дельт журнала (BM-D2). В файл она не попадает
  // никогда и В ПОДПИСЬ НЕ ВХОДИТ (BM-D3: подпись считается по проекции без id), поэтому пустая
  // строка здесь не «заглушка на потом», а единственное честное значение: у заготовки нет сессии.
  // Полей отдельных типов (у SAM — глубины, у «Шума» — движения, скорости и ширины) среди умолчаний Настроек нет: новая
  // точка получает те же, что у движка (SAM-D11). Частот у «Шума» нет, и умолчание Настроек он не берёт (NV-D9).
  const point = (aTimeSec: number): GTrackPoint => settlePoint({
    id: '',
    timeSec: aTimeSec,
    baseFreq: aDefaults.baseFreq,
    beatFreqHalf: aDefaults.beatFreq / 2,
    volL: aDefaults.volL,
    volR: aDefaults.volR,
  }, voiceType.index)

  const voice: GTrackVoice = {
    id: 0,
    type: voiceType.name,
    typeIndex: voiceType.index,
    // Имени у голоса нет: NP-D16 умолчания подписи не содержит, а выдуманная подпись была бы ровно
    // тем умолчанием, которого знать не должен никто. Редактор показывает такой голос как «#0».
    description: '',
    mono: false,
    color: null,
    audioFilePath: '',
    points: [point(0), point(aDefaults.durationSec)],
    preparse: false,
    ...defaultVoiceOwnValues(voiceType.index),
  }

  return {
    title: NONAME_TITLE,
    author: '',
    description: '',
    // JF7.6/NP-D25: длительность расписания ПРОИЗВОДНА от точек — у заготовки это время второй.
    totalTimeSec: aDefaults.durationSec,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    cyclic: false,
    voices: [voice],
  }
}

/**
 * NP-D2: ЗАГОТОВКА КАК ФАЙЛ. Сборка идёт из той же модели — второго описания содержимого нет.
 *
 * Пустые `<author>` и `<schedule_description>` стоят в заготовке НЕ для красоты: патчер редактора
 * правит только те теги, которые в документе УЖЕ есть (applyScheduleMeta — «repairs, never invents
 * structure»). Без них владелец никогда не смог бы вписать автора и описание из редактора.
 * `<voice_mute>`/`<voice_mono>` пишет нулями сам serializeVoiceBlock.
 */
export function buildNonameTemplateXml(aDefaults: NewProjectDefaults): string {
  const schedule = buildNonameTemplateSchedule(aDefaults)
  const voice = schedule.voices[0]!

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gnaural>',
    `${XML_INDENT}<title>${schedule.title}</title>`,
    `${XML_INDENT}<author>${schedule.author}</author>`,
    `${XML_INDENT}<schedule_description>${schedule.description}</schedule_description>`,
    `${XML_INDENT}<loops>${String(schedule.loopCount)}</loops>`,
    `${XML_INDENT}<overallvolume_left>${formatXmlNumber(schedule.overallVolL)}</overallvolume_left>`,
    `${XML_INDENT}<overallvolume_right>${formatXmlNumber(schedule.overallVolR)}</overallvolume_right>`,
    `${XML_INDENT}<stereoswap>${schedule.stereoSwap ? '1' : '0'}</stereoswap>`,
    `${XML_INDENT}<mindwave_cyclic>${schedule.cyclic ? '1' : '0'}</mindwave_cyclic>`,
    // serializeVoiceBlock отдаёт блок БЕЗ отступа первой строки (как extractVoiceBlock), а
    // остальные строки уже отбиты от переданного indent — поэтому приписывается ровно один отступ.
    `${XML_INDENT}${serializeVoiceBlock(voice, schedule.cyclic, XML_INDENT)}`,
    '</gnaural>',
    '',
  ].join('\n')
}

// --- NP3.3: заготовка ГЛАЗАМИ РЕДАКТОРА ----------------------------------------------------------
//
// ЗАЧЕМ ЭТОТ КУСОК ВООБЩЕ НУЖЕН. Критерий «непуст» сравнивает подпись ТЕКУЩЕГО расписания с
// подписью заготовки. Текущее расписание редактор получил не из файла напрямую, а из ДАМПА движка
// (`Gnaural.exe --dump-schedule`), и дамп — не зеркало: он ОКРУГЛЯЕТ. Сравнивать с ним заготовку,
// собранную из сырых умолчаний, значило бы получать «отличается» на нетронутом noname у любого
// владельца, чьи умолчания не укладываются в три знака, — то есть ломать первую половину verify
// («пустой noname → без вопросов») ради второй.
//
// ПУТЬ ЧИСЛА ИЗ НАСТРОЕК В МОДЕЛЬ — ДВЕ СТУПЕНИ, И У ОБЕИХ НАЗВАННЫЙ ИСТОЧНИК, А НЕ ПОДБОР:
//   1. ФАЙЛ. `formatXmlNumber` (gtrack-xml.ts) пишет целое как есть, а дробное — через
//      `toFixed(6)` с обрезанием нулей: больше шести знаков в файл не попадает.
//   2. ДАМП. Каждое число `scheduleToJson` печатается через `jsonLogFloat3`, а это
//      `FormatFloat('0.000', …)` — РОВНО три знака после запятой
//      (`SharedPasCore/JsonLogWriter.pas:194`, прочитано в исходнике, а не угадано).
// Обе ступени заперты замком на ЖИВОМ движке: `MindWaveCore/server/noname-template.test.ts`
// прогоняет заготовку через настоящий `--dump-schedule` и сверяет подписи — в том числе на
// умолчаниях с семью знаками после запятой. Если движок сменит точность, замок покраснеет.
const ENGINE_DUMP_DECIMALS = 3

/** Число, каким его увидит редактор после «модель → файл → дамп». */
const throughFileAndDump = (aValue: number): number =>
  Number(Number(formatXmlNumber(aValue)).toFixed(ENGINE_DUMP_DECIMALS))

/**
 * Половина частоты биений — ЕДИНСТВЕННОЕ поле, где порядок ступеней важен и потому выписан
 * отдельно. В файл уходит ПОЛНАЯ частота (`beatfreq = 2 * beatFreqHalf`), значит шесть знаков
 * режутся у неё; делит пополам уже движок, и печатает %.3f он тоже ПОЛОВИНУ. Применить общий
 * `throughFileAndDump` прямо к половине значило бы округлить не то число не в том порядке.
 */
const beatFreqHalfThroughFileAndDump = (aBeatFreqHalf: number): number =>
  Number((Number(formatXmlNumber(aBeatFreqHalf * 2)) / 2).toFixed(ENGINE_DUMP_DECIMALS))

/**
 * NP3.3: ПОДПИСЬ СОДЕРЖИМОГО ЗАГОТОВКИ — то, с чем сравнивается `model.currentSignature`.
 *
 * Строки (title/author/описания), целые (`loopCount`), булевы (`stereoSwap`, `cyclic`, `mono`,
 * `preparse`), `color` и `audioFilePath` через ступени выше не проходят: движок отдаёт их как есть
 * (измерено дампом заготовки, 2026-09-17). Округляются ровно те поля, что печатаются `jsonLogFloat3`.
 */
export function nonameTemplateSignature(aDefaults: NewProjectDefaults): string {
  const schedule = buildNonameTemplateSchedule(aDefaults)

  return scheduleSignature({
    ...schedule,
    totalTimeSec: throughFileAndDump(schedule.totalTimeSec),
    overallVolL: throughFileAndDump(schedule.overallVolL),
    overallVolR: throughFileAndDump(schedule.overallVolR),
    voices: schedule.voices.map((aVoice) => ({
      ...aVoice,
      points: aVoice.points.map((aPoint) => ({
        ...aPoint,
        timeSec: throughFileAndDump(aPoint.timeSec),
        baseFreq: throughFileAndDump(aPoint.baseFreq),
        beatFreqHalf: beatFreqHalfThroughFileAndDump(aPoint.beatFreqHalf),
        volL: throughFileAndDump(aPoint.volL),
        volR: throughFileAndDump(aPoint.volR),
        ...mapPointValues(aPoint, throughFileAndDump),
      })),
    })),
  })
}
