// new-project NP2.1 (NP-D2, NP-D16) — заготовка проекта noname: ПРОВЕРКА ФОРМЫ умолчаний и выход к
// самой заготовке, которая живёт в GnauralCore.
//
// ГДЕ ТЕПЕРЬ ПРАВИЛО ЗАГОТОВКИ И ПОЧЕМУ ОНО ПЕРЕЕХАЛО (NP3.3). До этого шага документ собирался
// здесь: голос строился литералом, теги документа — массивом строк рядом. Пока читателем был только
// сервер, это было ровно одно место. NP3.3 привёл второго читателя — критерий «непуст» (NP-D3,
// вторая половина: «содержимое отличается от шаблона»), который живёт на клиенте и обязан знать,
// ЧЕМ была заготовка. Клиент серверный модуль импортировать не может; собрать заготовку у себя
// заново значило бы завести ВТОРОЙ способ её построить — то самое расхождение, ради устранения
// которого написано NP-D16. Поэтому правило целиком уехало в
// `GnauralCore/ui/composables/noname-template.ts`, и ОБЕ стороны зовут его оттуда.
//
// НАПРАВЛЕНИЕ ИМПОРТА НЕ НОВОЕ: этот модуль и раньше брал в GnauralCore `GTrackVoice`,
// `serializeVoiceBlock` и `VOICE_TYPES`. Цепочка gtrack-xml -> gtrack-model -> perf-log чистая (ни
// Vue, ни DOM — единственное обращение к `document` в perf-log.visibilityInfo само себя проверяет, а
// модульный PerformanceObserver стоит за выключенным PERF_LOG_ENABLED), и
// version-log-conformance.test.ts уже поднимает по ней настоящий GTrackModel.
//
// БАЙТЫ ФАЙЛА НЕ ИЗМЕНИЛИСЬ. Переезд — это перенос, а не правка: `buildNonameTemplateXml` отдаёт на
// тех же умолчаниях тот же документ до последнего пробела (замок — noname-template.test.ts, а также
// прежние замки project-store.test.ts, которые сверяют документ тег за тегом).
//
// ЧТО ОСТАЛОСЬ ЗДЕСЬ. Проверка ФОРМЫ присланного тела — это не заготовка, а разбор запроса: она
// отвечает СООБЩЕНИЕМ, которое стор заворачивает в ProjectStoreError(400, …). Модуль намеренно НЕ
// импортирует project-store (это был бы цикл: стор импортирует его).

import {
  NONAME_TITLE,
  buildNonameTemplateSchedule,
  buildNonameTemplateXml,
  type NewProjectDefaults,
} from "../ui/composables/noname-template"
import { VOICE_TYPES } from "../ui/composables/voice-types"

// Имена, под которыми этот модуль знали `project-store.ts`, `server.ts` и их замки, остаются
// прежними — переезд правила не должен был стоить ни одному импортёру ни строки.
export { NONAME_TITLE, buildNonameTemplateSchedule, buildNonameTemplateXml }
export type { NewProjectDefaults }

/** Результат проверки формы: либо разобранные умолчания, либо причина отказа. Сообщение —
 *  английское, как остальные сообщения стора (ProjectStoreError). */
export type NewProjectDefaultsCheck =
  | { readonly ok: true; readonly defaults: NewProjectDefaults }
  | { readonly ok: false; readonly message: string }

const isRecordValue = (aValue: unknown): aValue is Record<string, unknown> => {
  return aValue !== null && typeof aValue === "object" && !Array.isArray(aValue)
}

/** Все шесть полей — числа; перечислены один раз, чтобы «поле забыли» и «поле не число» не
 *  проверялись в двух разных местах по разным спискам. */
const NUMBER_FIELDS = ["durationSec", "baseFreq", "beatFreq", "volL", "volR", "voiceTypeIndex"] as const

const problem = (aMessage: string): NewProjectDefaultsCheck => {
  return { ok: false, message: `new-project defaults: ${aMessage}` }
}

/**
 * NP-D16: проверка формы присланных умолчаний. Ничего не достраивает — отсутствующее поле это
 * отказ, а не повод подставить своё значение.
 *
 * Границы: длительность строго положительна (иначе вторая точка совпала бы с первой и голос стал
 * бы одноточечным — другая сущность, NP-D21); частоты неотрицательны (ноль законен — розовый шум и
 * PCM пишут `basefreq="0" beatfreq="0"`), верхняя граница не выдумывается; громкости в [0, 1] —
 * это диапазон самого формата; тип голоса проверяется ПО ТАБЛИЦЕ движка, а не по литеральному
 * диапазону 0..6, чтобы восьмой тип не потребовал правки ещё и здесь.
 */
export const checkNewProjectDefaults = (aValue: unknown): NewProjectDefaultsCheck => {
  if (!isRecordValue(aValue)) {
    return problem("a `defaults` object is required (the client's Settings own them, NP-D16)")
  }

  for (const field of NUMBER_FIELDS) {
    const raw = aValue[field]
    if (raw === undefined || raw === null) {
      return problem(`${field} is required (the server has no default of its own, NP-D16)`)
    }

    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return problem(`${field} must be a finite number`)
    }
  }

  const defaults: NewProjectDefaults = {
    durationSec: aValue.durationSec as number,
    baseFreq: aValue.baseFreq as number,
    beatFreq: aValue.beatFreq as number,
    volL: aValue.volL as number,
    volR: aValue.volR as number,
    voiceTypeIndex: aValue.voiceTypeIndex as number,
  }

  if (defaults.durationSec <= 0) {
    return problem("durationSec must be greater than 0")
  }

  if (defaults.baseFreq < 0) {
    return problem("baseFreq must not be negative")
  }

  if (defaults.beatFreq < 0) {
    return problem("beatFreq must not be negative")
  }

  if (defaults.volL < 0 || defaults.volL > 1) {
    return problem("volL must be within [0, 1]")
  }

  if (defaults.volR < 0 || defaults.volR > 1) {
    return problem("volR must be within [0, 1]")
  }

  if (!VOICE_TYPES.some((aType) => aType.index === defaults.voiceTypeIndex)) {
    const known = VOICE_TYPES.map((aType) => aType.index).join(", ")
    return problem(`voiceTypeIndex must be one of ${known} (NP-D8)`)
  }

  return { ok: true, defaults }
}
