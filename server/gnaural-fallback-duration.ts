// new-project NP2.5 (NP-D20, владелец п.17: «играть до остановки, экспорт по Настройкам»).
//
// Три вещи, которые СЕРВЕРУ нужно знать про `--fallback-duration`, и все три живут здесь, в одном
// модуле, потому что ими пользуются ОБЕ стороны: HTTP-путь рендера в MindWaveCore (`server.ts`) и
// WS-путь спектрограммы в этом репозитории (`spectrogram-audio-source.ts`). Вторая копия любой из
// них расколола бы общий кэш ровно в тот день, когда одна из копий поменяется, — тем же способом,
// каким `gnauralAudibleFingerprint` держит ОДНО определение отпечатка на оба пути.
//
//  * как флаг ПИШЕТСЯ         — fallbackDurationArgs
//  * есть ли у расписания конец — scheduleHasDuration
//  * что от этого попадает в КЛЮЧ КЭША — fallbackDurationDiscriminator
//
// Почему предикат вообще нужен, если флаг подставляется всегда. По NP-D19 движок ИГНОРИРУЕТ флаг на
// расписании с длительностью (предупреждение в stderr, рендер байт в байт тот же) — именно чтобы
// сервер мог не спрашивать заранее. Но кэш спросить обязан: если класть длительность в ключ ВСЕГДА,
// смена Настроек обнулит все кэши зря (на дорожке владельца это сотни мегабайт WAV и тайлов); если
// не класть НИКОГДА, расписание без длительности после смены Настроек отдаст звук прежней длины.
// Поэтому длительность входит в ключ ровно тогда, когда она на этот звук влияет.

/** NP-D19: имя и форма флага. Одно место на оба репозитория — и на тесты, которые зовут движок
 *  «теми же argv», что и сервер. `null` (умолчания клиентом не присланы, NP-D16) и неположительное
 *  значение дают ПУСТОЙ список: движок такое значение всё равно отверг бы на разборе, а молчаливого
 *  «сервер придумал длительность» быть не должно. */
export const fallbackDurationArgs = (aFallbackDurationSec: number | null): readonly string[] => {
  if (aFallbackDurationSec === null || !Number.isFinite(aFallbackDurationSec) || aFallbackDurationSec <= 0) {
    return []
  }

  // Секунды с ТОЧКОЙ: движок читает их TryStrToFloat с фиксированным форматом (`gDotFmt`,
  // GnauralApp.pas:1605), локаль на это не влияет, и `String(n)` в JS даёт ровно такую запись.
  return ["--fallback-duration", String(aFallbackDurationSec)]
}

// --- предикат «у расписания есть конец» ----------------------------------------------------------
//
// Зеркало TGnauralSchedule.hasDuration (cli/core/GnauralSchedule.pas:961) и TVoice.hasDuration
// (:289). Правило движка, прочитанное по исходнику, а не по памяти:
//
//   hasDuration(расписание) = хотя бы один голос с hasDuration
//   hasDuration(голос)      = (не external-stdin) И (entryCount > 0) И (сумма duration > 0)
//
// Следствия, каждое проверено по тому же файлу:
//  * `<voice_mute>` НЕ участвует: замьюченный голос по-прежнему решает, когда расписание кончилось
//    (calibrateVoice зовётся для всех голосов, :857). Поэтому предикат считается по ИСХОДНОМУ
//    тексту расписания и не зависит от того, какие голоса заглушены в этом рендере.
//  * длительность каждого entry — `parseFloat(GetAttribute('duration'))` (:365), а parseFloat это
//    `TryStrToFloat(Trim(s), gDotFmt)` с нулём при неудаче (:339). Значит ОТСУТСТВУЮЩИЙ или
//    нечитаемый атрибут это НОЛЬ, а не «неизвестно»: пустой голос и голос из одних нулей
//    одинаково не владеют временем.
//  * сумма сравнивается СТРОГО с нулём: отрицательная сумма попадает в isStatic, а не в
//    hasDuration (комментарий :275-277).
//  * `<entry type="external" input="stdin">` делает голос external, и ни один из трёх предикатов
//    движка его своим не признаёт (:86-88) — независимо от того, сколько обычных entry стоит рядом.
//    Сравнение значений атрибутов у движка CompareText, то есть БЕЗ учёта регистра (:835-838).
//
// Единственное, чего из XML не видно, — `<entry type="preparse">`: настоящие entry выдаёт генератор
// при разборе (:730), и до запуска движка их нет. Такой голос считается ВЛАДЕЮЩИМ временем — это
// консервативная сторона именно для кэша: ошибка в эту сторону стоит устаревшей картинки у
// вырожденного расписания, ошибка в другую — полного пересчёта сотен мегабайт у обычного
// (ForestMeditation целиком из preparse-голосов) при каждой правке Настроек.

const VOICE_BLOCK = /<voice\b[^>]*>[\s\S]*?<\/voice>/g
/** Движок обходит ВСЕ дочерние элементы `<entries>` голоса (:826-853), не только первый. */
const ENTRIES_BLOCK = /<entries\b[^>]*>([\s\S]*?)<\/entries>/g
const ENTRY_TAG = /<entry\b[^>]*>/g
/** Запись числа, которую принимает TryStrToFloat с точечным форматом. Проверка формы нужна затем,
 *  чтобы `Number()` не принял того, чего движок не примет (например «0x10» = 16 против нуля). */
const DECIMAL_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/

/** Значение атрибута XML-тега; null — атрибута нет. Имя атрибута сравнивается С учётом регистра
 *  (так его ищет DOM движка), значение возвращается как есть. */
const tagAttribute = (aTag: string, aName: string): string | null => {
  const match = new RegExp(`\\b${aName}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(aTag)
  if (match === null) {
    return null
  }

  return match[2] ?? match[3] ?? ""
}

/** parseFloat движка (GnauralSchedule.pas:339): не число — ноль. */
const parseEngineFloat = (aRaw: string | null): number => {
  if (aRaw === null) {
    return 0
  }

  const text = aRaw.trim()
  return DECIMAL_NUMBER.test(text) ? Number(text) : 0
}

const isValue = (aRaw: string | null, aExpected: string): boolean => {
  return aRaw !== null && aRaw.trim().toLowerCase() === aExpected
}

/**
 * Как голос владеет временем, по одному блоку `<voice>`:
 *  * `null` — не владеет (TVoice.hasDuration = false: пустой, одноточечный, external-stdin);
 *  * число — владеет, и это сумма его длительностей в секундах (в порядке файла, как calibrateVoice);
 *  * `"unknown"` — владеет, но длину из XML не узнать (`<entry type="preparse">`, см. шапку).
 */
const voiceTiming = (aVoiceBlock: string): number | "unknown" | null => {
  let entryCount = 0
  let totalDuration = 0

  for (const entriesMatch of aVoiceBlock.matchAll(ENTRIES_BLOCK)) {
    for (const entryTag of entriesMatch[1]!.match(ENTRY_TAG) ?? []) {
      const type = tagAttribute(entryTag, "type")

      // Генератор выдаст настоящие entry при разборе — из файла их не видно (см. шапку).
      if (isValue(type, "preparse")) {
        return "unknown"
      }

      if (isValue(type, "external") && isValue(tagAttribute(entryTag, "input"), "stdin")) {
        // Голос external целиком: движок не признаёт его ни одним из трёх предикатов, сколько бы
        // обычных entry рядом ни стояло.
        return null
      }

      entryCount += 1
      totalDuration += parseEngineFloat(tagAttribute(entryTag, "duration"))
    }
  }

  return entryCount > 0 && totalDuration > 0 ? totalDuration : null
}

/** TVoice.hasDuration по одному блоку `<voice>`. */
const voiceHasDuration = (aVoiceBlock: string): boolean => voiceTiming(aVoiceBlock) !== null

/**
 * NP-D20: есть ли у расписания конец. False — ни один голос не владеет временем (все пустые, все
 * одноточечные, или голосов нет вовсе): живое воспроизведение идёт до остановки, а `-o` без
 * `--fallback-duration` отказывает с явной ошибкой и файла не создаёт.
 *
 * Считается по ТЕКСТУ `.gnaural`, как и `gnauralAudibleFingerprint`, — разбор идёт в серверном
 * пути рендера, где поднимать DOM незачем.
 */
export const scheduleHasDuration = (aXml: string): boolean => {
  for (const voiceMatch of aXml.matchAll(VOICE_BLOCK)) {
    if (voiceHasDuration(voiceMatch[0])) {
      return true
    }
  }

  return false
}

/**
 * NP2.5: ЧАСТЬ ключа кэша, которую добавляет `--fallback-duration`, — пустая строка, когда флаг на
 * этот звук повлиять не может.
 *
 * Пустая строка (а не «нет поля») выбрана намеренно: вызывающие приклеивают её к уже существующим
 * дискриминаторам (`single-loop`, `single-loop|solo:1,2`, отпечаток мьюта), и пустой кусок обязан
 * оставлять их БАЙТ В БАЙТ прежними — иначе первая же сборка с этим шагом обнулила бы весь дисковый
 * кэш владельца.
 */
export const fallbackDurationDiscriminator = (
  aXml: string,
  aFallbackDurationSec: number | null,
): string => {
  if (fallbackDurationArgs(aFallbackDurationSec).length === 0 || scheduleHasDuration(aXml)) {
    return ""
  }

  return `fb:${aFallbackDurationSec}`
}

// --- NP-D40: конец расписания по САМОМУ ДЛИННОМУ голосу -------------------------------------------
//
// Движок до NP-D40 кончал петлю на ПЕРВОМ кончившемся голосе с длительностью (расписание 60 с с
// голосом на 24 с давало 24 с звука); с NP-D40 — на самом длинном, а голос короче молчит от своей
// последней точки до конца петли (GnauralSynth.pas: FloopEndFrame, Fended). Звук меняется ровно у тех
// расписаний, где голосов с длительностью хотя бы два и кончаются они не одновременно; у всех прочих
// (один такой голос, все равной длины, ни одного) рендер прежний байт в байт — это часть правки
// движка и запирается замком на золотой sha256 (gnaural-longest-voice-end.test.ts).
//
// Ключи кэша рендера и тайлов о версии движка не знают, так что у затронутых расписаний они обязаны
// сдвинуться — иначе диск отдаст прежний, обрезанный по короткому голосу звук. У остальных — нет:
// тот же принцип, что у `fallbackDurationDiscriminator` выше (кусок ключа только там, где он влияет
// на звук), иначе первая же сборка с NP-D40 обнулила бы весь дисковый кэш владельца.

/**
 * NP-D40: у расписания есть голос с длительностью, который кончается РАНЬШЕ самого длинного, — его
 * звук после NP-D40 не тот, что был до неё. Консервативно: сравниваются точные суммы длительностей
 * (разные суммы, дающие один и тот же кадр конца, — лишний промах кэша, не устаревший звук), а голос
 * с preparse-генератором, чью длину из XML не узнать, считается возможно другим, если рядом есть ещё
 * хоть один голос с длительностью.
 *
 * `<voice_mute>` не участвует — как и в движке: замьюченный голос по-прежнему считается при выборе
 * самого длинного (FloopEndFrame берёт все hasDuration). Считать по ЭФФЕКТИВНОМУ тексту рендера или по
 * исходнику — всё равно: мьют и соло меняют только `<voice_mute>`.
 */
export const scheduleHasShorterTimedVoice = (aXml: string): boolean => {
  const totals: (number | "unknown")[] = []
  for (const voiceMatch of aXml.matchAll(VOICE_BLOCK)) {
    const timing = voiceTiming(voiceMatch[0])
    if (timing !== null) {
      totals.push(timing)
    }
  }

  if (totals.length < 2) {
    return false
  }

  return totals.includes("unknown") || new Set(totals).size > 1
}

/**
 * NP-D40: кусок ключа кэша от правила конца расписания — `"end:longest"` у затронутых расписаний
 * (scheduleHasShorterTimedVoice), пустая строка у всех прочих (ключ байт в байт прежний).
 *
 * В контентные ключи (единый WAV проигрывателя и спектрограммы, тайлы, рецепт сборки, тёплый анализ)
 * его подмешивает сам `gnauralAudibleFingerprint` — одно место на оба репозитория. Отдельной функцией
 * он нужен ключу, который отпечатком НЕ адресуется: полный экспорт (`renderGnauralAudioFile` в
 * `audio-render.ts`, с GCY3.6; до него — в MindWaveCore/server/server.ts; size+mtime исходника).
 */
export const endRuleDiscriminator = (aXml: string): string =>
  scheduleHasShorterTimedVoice(aXml) ? "end:longest" : ""
