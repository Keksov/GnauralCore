// voice-state-in-dump VSD2.1 (F-0037, инвариант QA-I44; форма починки выбрана владельцем:
// «На сервере, в дампе»). ЧИСТАЯ половина правила «воля проекта видна ровно так же, как слышна».
//
// `mute`, `hidden` и `color` — данные ПРОЕКТА, а не файла: они живут в секции `voiceState`, а
// собственные теги файла (`voice_mute`, `mindwave_hidden`, `mindwave_color`) после миграции устарели
// по построению (PR2.4, требование владельца 9). Значит дамп расписания, который читает интерфейс,
// обязан нести волю проекта — и подмешиваться она должна там же, где её уже подмешивает рендер.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Решение VSD-D6: дамп и рендер обязаны читать секцию ОДИНАКОВО, и общий
// источник предпочтительнее двух согласованных. Здесь правило записано ОДИН раз: `parseVoiceStates`
// говорит, что в секции считается записью, `voiceMuteMapFrom` — что из неё видит рендер,
// `applyVoiceStateToDump` — что видит интерфейс. `server.ts` держит только ввод-вывод (открыть
// проект, прочитать секцию) и зовёт эти три. Прямой урок F-0036/QA-I43: находка родилась ровно из
// второй реализации, не знавшей правила.
//
// ТРАКТОВКА ОТСУТСТВУЮЩЕГО ПОЛЯ — часть правила, а не деталь: поля, которого в записи нет, всё равно
// что нет и записи, и значение берётся ИЗ ФАЙЛА. Так голос, добавленный в файл позже секции, не
// проваливается в пустоту. Ровно этой трактовке следовал клиентский `mergeVoiceStateIntoSchedule`,
// с которого правило и переехало сюда.

// VSF1.1 (voice-state-followup, VSF-D2): здесь же живёт и ПОРЯДОК доставки — см.
// `publishLoadedScheduleOnce` в конце файла. Он вынесен из `server.ts` не ради красоты: `server.ts`
// поднимает сервер уже при импорте, и запереть юнитом инлайновый блок внутри него нечем.

/** Запись секции `voiceState` для одного голоса. Поля намеренно `unknown`: секция — пользовательский
 *  JSON из проектного хранилища, и решать, что считается значением, — дело правил ниже. */
export interface ProjectVoiceState {
  readonly color?: unknown
  readonly hidden?: unknown
  readonly muted?: unknown
}

/**
 * Разбор секции: `{ "<voiceId>": { color?, hidden?, muted? } }` -> карта по id голоса.
 *
 * Всё, что не похоже на запись (не объект, нецелый ключ), молча отбрасывается: секция могла быть
 * записана прошлой версией или испорчена руками, и отказ отдавать расписание из-за одного мусорного
 * ключа был бы хуже самой находки.
 */
export function parseVoiceStates(aSection: unknown): Map<number, ProjectVoiceState> {
  const states = new Map<number, ProjectVoiceState>()
  if (aSection === null || typeof aSection !== "object" || Array.isArray(aSection)) {
    return states
  }

  for (const [key, value] of Object.entries(aSection as Record<string, unknown>)) {
    const voiceId = Number(key)
    if (!Number.isInteger(voiceId) || value === null || typeof value !== "object" || Array.isArray(value)) {
      continue
    }
    states.set(voiceId, value as ProjectVoiceState)
  }

  return states
}

/**
 * Проекция секции, на которую смотрит РЕНДЕР (`renderGnauralSpectrogramWav` и путь спектра).
 * Семантика ровно та, что была у `projectVoiceMuteMap` до VSD2.1: в карту попадает только БУЛЕВ
 * `muted`, всё остальное значит «решает файл». Менять её здесь нельзя — она входит в ключ кэша
 * рендера через `voiceMuteFingerprint`.
 */
export function voiceMuteMapFrom(aStates: ReadonlyMap<number, ProjectVoiceState>): Map<number, boolean> {
  const muteMap = new Map<number, boolean>()
  for (const [voiceId, state] of aStates) {
    if (typeof state.muted === "boolean") {
      muteMap.set(voiceId, state.muted)
    }
  }
  return muteMap
}

/** new-project NP1.4 (NP-D17): голос в терминах переадресации mute — только то, чем она распоряжается. */
export interface VoiceMuteTargetVoice {
  readonly id: number
  readonly muted: boolean
}

/** Что уходит в живую сессию: адрес голоса ИНДЕКСОМ и значение. Та же форма, что у
 *  `AudioVoiceMuteItem` эндпоинта `/api/audio/voice-mute`, — движок понимает только её. */
export interface VoiceMuteItemByIndex {
  readonly voiceIndex: number
  readonly muted: boolean
}

/**
 * new-project NP-D17 («Mute по индексу»): ПЕРЕАДРЕСАЦИЯ воли проекта с id голоса на его ИНДЕКС в
 * только что загруженном движком расписании.
 *
 * ЗАЧЕМ ЭТО ОТДЕЛЬНАЯ ФУНКЦИЯ. Mute живёт в секции проекта по ИДЕНТИФИКАТОРУ голоса (PR2.4), а
 * движок понимает только порядковый номер в том расписании, которое он загрузил (`mute_voice` с
 * `voice_id` = индексом, gnaural-session.ts). Пока голоса не добавляли и не удаляли, эти два адреса
 * совпадали, и правило было инлайновым блоком в `server.ts`, запереть который нечем: `server.ts`
 * поднимает сервер уже при импорте (ровно довод VSF1.1 про `publishLoadedScheduleOnce`). NP1.4 даёт
 * редактору удаление и вставку голоса — и с ними СДВИГ: тот же id приезжает под другим номером.
 * Правило переезжает сюда, чтобы у сдвига был замок.
 *
 * Семантика сохранена дословно:
 *  · в карту попадает только БУЛЕВ `muted` (voiceMuteMapFrom) — всё прочее значит «решает файл»;
 *  · шлётся только РАСХОЖДЕНИЕ с тем, что голос уже несёт: движок разобрал файл сам, и повторять
 *    ему то, что он и так сделал, незачем;
 *  · голос, о котором секция молчит, не трогается вовсе — иначе «нет записи» превратилось бы в
 *    «выключено».
 */
export function voiceMuteItemsByIndex(
  aVoices: readonly VoiceMuteTargetVoice[],
  aStates: ReadonlyMap<number, ProjectVoiceState>,
): VoiceMuteItemByIndex[] {
  const muteMap = voiceMuteMapFrom(aStates)
  if (muteMap.size === 0) {
    return []
  }

  const items: VoiceMuteItemByIndex[] = []
  aVoices.forEach((aVoice, aIndex) => {
    const target = muteMap.get(aVoice.id)
    if (target !== undefined && target !== aVoice.muted) {
      items.push({ voiceIndex: aIndex, muted: target })
    }
  })
  return items
}

/** new-project NP2.7 (NP-D24): голос в терминах переадресации ПО ИДЕНТИФИКАТОРУ. Здесь нужен только
 *  `id` — что голос несёт про mute, правило не спрашивает: значение пришло от клиента. Поэтому тип
 *  беднее `VoiceMuteTargetVoice`: на вход годятся и голоса загруженного расписания
 *  (`GnauralScheduleVoice`), и голоса правила NP-D17. */
export interface VoiceMuteAddressableVoice {
  readonly id: number
}

/** Элемент, пришедший ОТ КЛИЕНТА в `/api/audio/voice-mute` — форма `AudioVoiceMuteItem` (protocol.ts):
 *  индекс обязателен (совместимость), `voiceId` необязателен. Объявлен здесь, а не импортирован,
 *  ровно по NP-D18: серверные правила не тянут клиентские типы. */
export interface VoiceMuteRequestItem {
  readonly voiceIndex: number
  readonly voiceId?: number
  readonly muted: boolean
}

/**
 * new-project NP2.7 (NP-D24, «Mute адресуется ИДЕНТИФИКАТОРОМ голоса»): чем на самом деле кончается
 * присланный клиентом элемент mute — то есть КАКОЙ индекс уйдёт в `setVoiceMute`.
 *
 * ЗАЧЕМ ПЕРЕАДРЕСОВЫВАТЬ. Движок играет расписание, которое ЗАГРУЗИЛ (`load` уходит только из
 * `beginStartSequence`); сохранение файла во время игры его не перезагружает, а лишь будит
 * наблюдателя — клиент получает новый дамп ФАЙЛА и считает индексы по нему. Удалили голос во время
 * игры (NP5.2) — и составы разошлись: играет [A,B,C], в дампе [B,C], индекс 1 для клиента это C, а
 * для движка B. Индекс из свежего дампа адресует НЕ ТОТ голос; id — тот самый.
 *
 * ЧЕТЫРЕ СЛУЧАЯ, и каждый заперт юнитом:
 *  · `voiceId` задан и найден в загруженном составе -> индекс ОТТУДА, присланный `voiceIndex`
 *    игнорируется (он посчитан по другому списку и в спор с id не вступает);
 *  · `voiceId` задан, но в загруженном составе его НЕТ -> элемент ОТБРАСЫВАЕТСЯ. Глушить нечего:
 *    движок такого голоса не играет. Падение на `voiceIndex` было бы хуже молчания — это ровно тот
 *    промах мимо чужого голоса, от которого шаг и защищает, и приходил бы он именно в ту минуту,
 *    когда составы разошлись;
 *  · `voiceId` не задан -> `voiceIndex` как есть. Старый клиент (и любой, кто шлёт только индекс)
 *    ведёт себя ровно как до NP2.7;
 *  · расписание не загружено (`aLoadedVoices === null`) -> `voiceIndex` как есть. Переадресовывать
 *    НЕ ПО ЧЕМУ, а отбросить всё значило бы тихо сломать mute там, где расхождения составов ещё
 *    нет; прежнее поведение — честный запасной адрес.
 *
 * ЗАЧЕМ ОТДЕЛЬНО ОТ `voiceMuteItemsByIndex`. У них общая мысль (id -> индекс по ДАННОМУ списку
 * голосов), но разные входы и разная трактовка «id неизвестен»: там вход — секция проекта и молчание
 * про голос значит «не трогать», здесь вход — приказ клиента и незнакомый id значит «отбросить».
 * Свести их можно было бы только доводом-переключателем «что делать с неизвестным», а флаг вместо
 * двух коротких явных правил — худшее из обоих (ровно урок VSD-D6: общий ИСТОЧНИК хорош, общая
 * развилка — нет).
 */
export function resolveVoiceMuteTargets(
  aItems: readonly VoiceMuteRequestItem[],
  aLoadedVoices: readonly VoiceMuteAddressableVoice[] | null,
): VoiceMuteItemByIndex[] {
  const targets: VoiceMuteItemByIndex[] = []
  for (const item of aItems) {
    if (item.voiceId === undefined || aLoadedVoices === null) {
      targets.push({ voiceIndex: item.voiceIndex, muted: item.muted })
      continue
    }

    const index = aLoadedVoices.findIndex((aVoice) => aVoice.id === item.voiceId)
    if (index < 0) {
      continue
    }
    targets.push({ voiceIndex: index, muted: item.muted })
  }
  return targets
}

/**
 * Подмешивание в дамп: то, что видит ИНТЕРФЕЙС. Дамп приходит из `Gnaural.exe --dump-schedule`
 * разобранным JSON-ом, то есть `unknown`, — поэтому каждый шаг сначала спрашивает про форму и при
 * первом же несовпадении отдаёт вход как есть. Дамп, который сервер не понял, обязан доехать до
 * клиента неизменным: молча уронить расписание хуже, чем показать его без воли проекта.
 */
export function applyVoiceStateToDump(aDump: unknown, aStates: ReadonlyMap<number, ProjectVoiceState>): unknown {
  if (aStates.size === 0 || aDump === null || typeof aDump !== "object" || Array.isArray(aDump)) {
    return aDump
  }

  const dump = aDump as Record<string, unknown>
  const voices = dump.voices
  if (!Array.isArray(voices)) {
    return aDump
  }

  let touched = false
  const merged = voices.map((aVoice: unknown) => {
    if (aVoice === null || typeof aVoice !== "object" || Array.isArray(aVoice)) {
      return aVoice
    }
    const voice = aVoice as Record<string, unknown>
    const state = typeof voice.id === "number" ? aStates.get(voice.id) : undefined
    if (state === undefined) {
      return aVoice
    }
    touched = true
    return {
      ...voice,
      // VSF3.1 (VSF-D4): проверка по ТИПУ, как у hidden/muted ниже, — секция это пользовательский
      // JSON, и число или объект уехали бы на экран под типом `string | null`. `null` при этом
      // ЗНАЧЕНИЕ («сбросить в палитру»), а не отсутствие, — на нём стоит отдельный юнит. Формат
      // (hex) здесь намеренно не проверяется: это правило живёт у потребителей
      // (GnauralCore/ui/composables/gtrack-voice-color.ts), и вторая копия была бы тем самым
      // расхождением, от которого уводит VSD-D6.
      color: typeof state.color === "string" || state.color === null ? state.color : voice.color,
      hidden: typeof state.hidden === "boolean" ? state.hidden : voice.hidden,
      muted: typeof state.muted === "boolean" ? state.muted : voice.muted,
    }
  })

  return touched ? { ...dump, voices: merged } : aDump
}

/**
 * VSF1.1 (VSF-D2): доставка расписания, загруженного движком, — РОВНО ОДНА публикация на любом пути.
 *
 * У события «пуска» два потребителя воли проекта, и оба могут отказать по-своему: `aPushMute` шлёт
 * mute в живую сессию (труба движка), подмешивание строит картинку. Раньше оба стояли внутри одного
 * `.then`, а публикация — внутри него же, под общим `.catch(() => publish(сырое))`. Тот `catch` ловил
 * и падение самой публикации, и тогда наружу уходило устаревшее расписание ПОСЛЕ правильного,
 * перезатирая его. Вероятность мала, но форма неверна: «опубликовать дважды» должно быть невыразимо,
 * а не маловероятно.
 *
 * Отсюда три правила, и каждое проверено юнитом:
 *  · отказ звука не стоит картинки — mute обёрнут отдельно, подмешивание идёт следом;
 *  · отказ подмешивания не стоит расписания — оно уходит сырым, но уходит (ронять его хуже, ровно
 *    как и в `applyVoiceStateToDump`);
 *  · публикация стоит ПОСЛЕ обоих и снаружи обоих, поэтому она одна на любом исходе.
 */
export function publishLoadedScheduleOnce<TSchedule>(
  aSchedule: TSchedule,
  aStates: ReadonlyMap<number, ProjectVoiceState>,
  aPushMute: (aStates: ReadonlyMap<number, ProjectVoiceState>) => void,
  aPublish: (aSchedule: TSchedule) => void,
): void {
  try {
    aPushMute(aStates)
  } catch {
    // Звук не доехал. Картинку это не отменяет: тумблер обязан показать волю проекта в любом случае.
  }

  let schedule = aSchedule
  try {
    schedule = applyVoiceStateToDump(aSchedule, aStates) as TSchedule
  } catch {
    // Воля проекта не легла на дамп — расписание уходит сырым. Не опубликовать его хуже.
  }

  aPublish(schedule)
}
