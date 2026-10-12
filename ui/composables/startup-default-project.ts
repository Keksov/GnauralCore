// new-project NP3.2 (NP-D2) — ЧИСТОЕ ПРАВИЛО «ОТКРЫВАТЬ ЛИ noname ПРЯМО СЕЙЧАС».
//
// ГЛАВНЫЙ ВОПРОС ШАГА, И ОН ЖИВЁТ ЗДЕСЬ. NP-D2 говорит «старт открывает noname», а SF20 говорит
// «при открытии вкладки Аудио последний файл НЕ восстанавливается» — и оба утверждения про один и
// тот же `onMounted`. Различить их можно только признаком, которого в странице нет: **страница
// монтируется много раз за один запуск программы**.
//
// ЭТО ПРОВЕРЕНО ПО КОДУ, А НЕ ПРЕДПОЛОЖЕНО. Вкладки хоста — это маршруты vue-router
// (MindWaveCore/ui/src/router/routes.ts), а `MainLayout.vue:43` рендерит их голым `<router-view />`
// БЕЗ `<keep-alive>` (грепа по всему MindWaveCore/ui на keep-alive/KeepAlive — ноль совпадений).
// Значит уход на «Настройки» и возврат на «Аудио» РАЗМОНТИРУЮТ и заново смонтируют AudioPage, и её
// `setup`/`onMounted` выполнятся столько раз, сколько раз владелец зашёл на вкладку. Открывать
// noname там значило бы стирать выбор владельца каждым возвратом.
//
// ЧТО ЖИВЁТ РОВНО ОДИН ЗАПУСК ПРОГРАММЫ: стор Pinia. Он создаётся один раз на экземпляр приложения
// и переживает смену маршрута (именно поэтому выбор файла и панели переживают вкладки — см.
// «survives tab switches» в AudioPage). Поэтому признак запуска — НЕ «страница смонтирована», а
// «в этом экземпляре программы попытки ещё не было», и он хранится в сторе (stores/startup-project).
// Перезапуск программы (и перезагрузка окна) даёт новый экземпляр Pinia, то есть новый запуск, —
// ровно то, чего требует verify шага: «после открытия другого файла и перезапуска — снова noname».
//
// ПОЧЕМУ ПРАВИЛО ЗДЕСЬ, А НЕ В САМОМ СТОРЕ. Чтобы его можно было запереть юнитом, не поднимая ни
// Pinia, ни стор аудио, ни сеть: у модуля НЕТ НИ ОДНОГО импорта. Тот же приём и по той же причине,
// что `composables/gtrack-storage-keys.ts` на NP2.4.

/** Почему noname сейчас НЕ открывают. Отдельные значения, а не «нет» — вызывающему и замку важно
 *  РАЗЛИЧАТЬ «это не запуск программы» и «редактор занят»: первое штатно, второе бывает раз в жизнь. */
export type StartupDefaultProjectSkipReason =
  /** Попытка в этом запуске программы уже была: это возврат на вкладку, а не старт. */
  | 'already-attempted'
  /** Владелец уже выбрал файл — своим выбором или диалогом открытия, пока летел запрос. */
  | 'selection-taken'
  /** Есть что останавливать: движок или локальный проигрыватель. */
  | 'playback-busy'

/** Решение, которое можно ИСПОЛНИТЬ: открыть или нет. */
export type StartupDefaultProjectSettledDecision =
  | { readonly kind: 'open' }
  | { readonly kind: 'skip'; readonly reason: StartupDefaultProjectSkipReason }

/**
 * SLS-D2/SLS-D3 (F-0091): `wait` — «решать пока не по чему». Не таймаут и не «нет»: вызывающий
 * ждёт, пока вход сменится (придёт снимок или владелец выберет файл), и спрашивает снова.
 */
export type StartupDefaultProjectDecision =
  | StartupDefaultProjectSettledDecision
  | { readonly kind: 'wait' }

/** Состояние РЕДАКТОРА — то, что видно в сторе аудио. Без признака запуска: он ниже. */
export interface EditorVacancyState {
  /** `audio.selectedPath`. SF20 гарантирует `null` в самом начале запуска — выбор не восстанавливается. */
  readonly selectedPath: string | null
  /** `audio.canStop` — движок не в простое ИЛИ играет/грузится локальный wav. */
  readonly playbackBusy: boolean
  /**
   * `audio.engineStateKnown` — снимок движка в ТЕКУЩЕМ подключении пришёл (SLS-D2). Без него
   * `playbackBusy === false` значит «не знаем», а не «свободно» (F-0091).
   */
  readonly engineStateKnown: boolean
}

export interface StartupDefaultProjectState extends EditorVacancyState {
  /** Попытка открыть noname в ЭТОМ запуске программы уже была (см. шапку). */
  readonly startupAttempted: boolean
}

const OPEN: StartupDefaultProjectSettledDecision = { kind: 'open' }
const WAIT: StartupDefaultProjectDecision = { kind: 'wait' }

const skip = (aReason: StartupDefaultProjectSkipReason): StartupDefaultProjectSettledDecision =>
  ({ kind: 'skip', reason: aReason })

/**
 * «Свободен ли редактор». Спрашивается ДВАЖДЫ — до запроса и ПЕРЕД ПРИМЕНЕНИЕМ ответа, — потому что
 * между ними лежит сетевой круг, за который владелец успевает открыть свой файл диалогом. Применить
 * noname поверх такого выбора значило бы отнять у него команду, которую он уже отдал.
 *
 * ПОРЯДОК ПРИЧИН ОСМЫСЛЕН, А НЕ СЛУЧАЕН: выбор владельца называется первым — он сильнее, это ЯВНАЯ
 * команда (FS-D4). Живая сессия при ПУСТОМ выборе бывает единственным способом: окно перезагрузили
 * поверх играющего движка. Это тот самый «просто запуск приложения при живой сессии», который
 * FSC-D6 объявил ЗАКОННЫМ восстановлением; открыть поверх него noname нельзя не только из вежливости
 * — `selectExternalPath` ведёт к `noteUserSelection`, а тот при играющем движке объявляет ДОЛГ
 * ОСТАНОВКИ (stores/audio.ts), то есть звук владельца был бы убит стартовой автоматикой.
 *
 * SLS-D2 (F-0091): «свободен» — это ЗНАНИЕ, а не отсутствие сведений. Пока снимка текущего
 * подключения нет, `playbackBusy === false` ничего не говорит о движке, и открытие становится
 * ожиданием. Ожидание стоит ПОСЛЕДНИМ и заменяет только `open`: обе причины отказа достоверны и без
 * снимка (выбор — факт окна; занятость `true` — факт, ложной она до снимка не бывает), а порядок
 * причин «выбор владельца сильнее» не меняется.
 */
export function decideEditorVacancy(aState: EditorVacancyState): StartupDefaultProjectDecision {
  if (aState.selectedPath !== null) return skip('selection-taken')
  if (aState.playbackBusy) return skip('playback-busy')
  if (!aState.engineStateKnown) return WAIT

  return OPEN
}

/**
 * РЕШЕНИЕ НА СТАРТЕ. Флаг проверяется ПЕРВЫМ: «это не запуск программы» — более сильное и более
 * частое обстоятельство, чем занятость редактора, и именно оно отделяет старт от возврата на
 * вкладку. Дальше — тот же вопрос о свободе редактора, одной функцией на оба места.
 */
export function decideStartupDefaultProject(aState: StartupDefaultProjectState): StartupDefaultProjectDecision {
  if (aState.startupAttempted) return skip('already-attempted')

  return decideEditorVacancy(aState)
}
