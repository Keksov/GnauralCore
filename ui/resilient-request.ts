// IW2.2/IW2.3 (F-0026, docs/idle-write-loss) — единая обёртка «срок + повтор» для пути правки.
//
// Зачем она вообще. Правка перестала доходить до файла МОЛЧА: запрос уходил в соединение, по
// которому сервер больше не отвечал, а у `fetch` своего срока нет — код ждал ответа вечно, флаг
// «идёт сохранение» оставался поднятым, и терялась не только эта правка, но и все следующие до
// конца сеанса. Причина того случая (Bun не закрывал простаивающие сокеты при живом ws) убрана на
// сервере, но правило шире причины: зависший запрос не имеет права молча съедать правку — ни по
// этой причине, ни по любой будущей.
//
// Почему ОДНА обёртка, а не срок по месту. Так уже пробовали: F-0024 научила сроку запись журнала,
// а соседний `fetchEditorDocument` в той же функции остался голым — и повис именно он. Точечная
// починка закрывает известный случай и оставляет соседний открытым.
//
// Числа взяты ЗАМЕРОМ (probe-f0026-drag-write.ts --burn=12, 2026-08-17), а не на глаз. На отравленном
// пуле: попытки 1-5 обрывались по 3 с, шестая прошла за 7 мс — и сразу после неё правка записалась в
// файл. Отсюда всё устройство: обрыв запроса убивает ОДИН мёртвый сокет, следующая попытка берёт из
// пула следующий, и «просто повторить» недостаточно — повторов обязано быть больше, чем соединений
// в пуле браузера (у Chromium это 6 на хост). Поэтому:
//   * первая попытка со ЩЕДРЫМ сроком — сервер бывает занят разбором расписания и рендером, и
//     обрывать живой запрос дороже, чем подождать;
//   * повторы — с КОРОТКИМ: живой сервер на петле отвечает за единицы миллисекунд, поэтому молчание
//     в три секунды на повторе означает мёртвое соединение, а не занятость;
//   * повторов восемь: больше размера пула, иначе последний повтор снова достанется зомби.
// Худший случай — около 32 с (10 + 7 × (3 + 0,15)), после чего отказ становится ВИДИМЫМ (IW2.4), а не
// тихим.
//
// КОГДА НА МАШИНЕ НЕ ХВАТАЕТ ПРОЦЕССОРА (load-aware-deadlines LAD2.4, F-0151; LAD-D1, LAD-D6). Сервер молчит не потому,
// что соединение мертво, а потому что ему не на чем работать. Поэтому срок каждой попытки держит терпеливый таймер
// оболочки (`HostKitCore/ui/app/patient-timer.ts`): время, о котором сервер сообщил «свободного процессора не было», в
// срок не идёт. Числа сроков, число попыток и повтор на новом сокете прежние; на свободной машине не меняется ничего.
// Долгое ожидание записи не молчит: о правке, ждущей дольше обычного срока, говорит плашка (`onEditWaits`).
//
// О ПОВТОРЕ (QF12, F-0080). Повтор безопасен не у всякого запроса. Прежде здесь стояло «все запросы,
// которые сюда заведены, идемпотентны по построению», — неправда: через `requestJson` обоих объектов
// API (project-api.ts, audio-api.ts) сюда идёт КАЖДЫЙ их метод, в том числе «Сохранить как»,
// переименование, импорт, «Открыть папку». Обёртка не знает, дошла ли первая попытка до сервера:
// молчание бывает и мёртвым сокетом (запроса сервер не видел), и долгой работой (сервер его
// выполняет). Повтор после долгой работы — второе выполнение: копия, легшая на первой попытке, на
// повторе давала 409 «файл уже есть», и владелец видел отказ при состоявшейся копии (воспроизведено
// на настоящем коде; замок — request-idempotency.test.ts). Переименование так же получало 404
// «проекта нет», а старт — `created: false`, и вид заготовки noname не вставал. Долгие сброс noname и
// импорт повторялись в очередь сервера за собственной первой попыткой (см. `idempotent` ниже).
//
// Поэтому идемпотентность ОБЪЯВЛЯЕТ МЕТОД API (`idempotent` ниже), как и `carries` (QF9): путь не
// говорит, что будет при втором приходе того же запроса, — это знает только тот, кто описывает ручку.
// Опись по всем методам, с причиной и настоящим вызовом, — request-idempotency.test.ts.
//   * идемпотентный — повторяется, как прежде: восемь попыток на молчание, три на обрыв;
//   * неидемпотентный — ОДНА попытка, ни повтора по сроку, ни повтора по обрыву. Её срок — весь
//     бюджет серии (см. `singleAttemptTimeoutMs`): живой, но занятый сервер успевает ответить
//     по-настоящему, а владелец ждёт не дольше, чем ждал бы идемпотентный запрос. Ответа нет —
//     отказ `OutcomeUnknownError`: «сервер не ответил, а выполнено ли действие, неизвестно». Сказать
//     «не выполнено» обёртка не вправе — сервер мог доделать его после обрыва;
//   * идемпотентный, но долгий (`longWork`, F-0088: чтение через процесс движка, экспорт) — попытка со
//     сроком серии и без повтора ПО СРОКУ: повтор ему не вредит, но и не успевает. Обрыв соединения
//     повторяется, как у всех идемпотентных (до трёх попыток). Отказ — обычный.

import { startPatientTimer } from '../../HostKitCore/ui/app/patient-timer'

/** Срок первой попытки: щедрый — сервер бывает занят настоящей работой. Экспортирован для замков
 *  «поздний ответ» (QF12): «позже срока» они берут отсюда, а не своим числом. */
export const FIRST_ATTEMPT_TIMEOUT_MS = 10_000
/** Срок повтора: короткий — на этой стадии мы уже ищем мёртвое соединение, а не ждём работу. Экспортирован для
 *  вывода сроков ручки уровней (SLW-D2, protocol/audio.ts): ответ без работы укладывается в него. */
export const RETRY_TIMEOUT_MS = 3_000
/** Больше, чем соединений в пуле браузера (6 у Chromium): иначе последний повтор снова достанется зомби. */
const MAX_ATTEMPTS = 8
/** Пауза между повторами: не «backoff», а просто уступка планировщику — зомби временем не лечится. */
const RETRY_DELAY_MS = 150
/** Сервер не слушает вовсе (остановлен, порт занят) — повторять тут почти нечего. */
const CONNECT_ERROR_ATTEMPTS = 3

/**
 * QF9 (F-0075): ЧТО теряет владелец, если запрос так и не получил ответа. Обёртка видит только путь,
 * а путь не говорит, что в нём едет, — поэтому это объявляет метод API (project-api.ts, audio-api.ts).
 *   * 'edit' — запрос несёт правку владельца (документ, журнал, его ссылки, секции, тень): отказ —
 *     это «правка не записана» (IW-D5).
 *   * 'request' — чтение или служебный запрос, правки в нём нет: о нём свидетель говорит только то,
 *     что знает наверняка, — «сервер не ответил, запрос не выполнен». До QF9 он и здесь говорил
 *     «правка не записана… повторите правку», в том числе на старте, когда правок нет вовсе.
 */
export type RequestCarries = 'edit' | 'request'

export interface ResilientRequestOptions {
  /** Срок первой попытки. Долгой работе (валидация, разбор расписания) — не он, а `longWork` (QF12). */
  readonly firstTimeoutMs?: number
  readonly retryTimeoutMs?: number
  readonly maxAttempts?: number
  /** Имя для следа и для видимого признака отказа — путь без параметров запроса. */
  readonly label?: string
  /**
   * QF1 (F-0070): false — об отказе скажет сам вызывающий, свидетелю IW2.4 не сообщать. Так ходит
   * запись документа: у неё своя плашка «правки не записаны — повторяю…», и тост «повторите правку»
   * рядом с ней был бы вторым, противоречащим сообщением о том же отказе — и рождался бы заново на
   * каждом повторе серии. По умолчанию — сообщать (IW-D5).
   *
   * QF9 (F-0075) — то же правило для ВСЕХ запросов: false ставит тот, чей вызывающий сам говорит
   * владельцу об отказе СЛОВАМИ ИНТЕРФЕЙСА (старт, форма имени, Настройки…) — одно сообщение, не два.
   * Вызывающий, который показывает сырой текст сбоя или молчит, свидетеля не выключает.
   */
  readonly reportFailure?: boolean
  /**
   * QF9: что несёт запрос (см. `RequestCarries`). Умолчание — 'edit', а не наоборот: забытое
   * объявление обязано дать громкое сообщение (IW-D5), а не тихое. Что ни один метод API его не
   * забыл, сверяет замок `request-failure-voice.test.ts` — по каждому методу, настоящим вызовом.
   */
  readonly carries?: RequestCarries
  /**
   * QF12 (F-0080): повтор безопасен. true — второй приход того же запроса не меняет ни того, что лежит
   * на сервере, ни того, что вызывающий поймёт из ответа: значение пишется целиком, чтение ничего не
   * меняет, дубликат отсеивается сервером, — или вызывающий узнаёт в ответе на повтор свою же удавшуюся
   * попытку (409 записи документа — NP7.13, 404 удаления проекта — QF11). Такой запрос повторяется.
   *
   * И ещё одно условие: повтор не переделывает долгую работу С ПОСЛЕДСТВИЯМИ. Повтор идёт со сроком 3 с и
   * на сервере встаёт в очередь проекта за первой попыткой; если каждый приход сам долог и что-то меняет
   * (сброс noname, импорт), вовремя не отвечает ни один — владелец получает отказ при состоявшемся
   * действии, а сервер выполняет его ещё раз, когда владелец уже работает дальше. Такой запрос —
   * неидемпотентный. Повтор дешёвый (404 удалённого, 409 записанного, перезапись того же значения)
   * догоняет первую попытку в своём сроке. Долгая работа БЕЗ последствий (чтение через процесс движка,
   * сериализация журнала) повторяться может, но смысла в повторе нет — для неё `longWork` ниже.
   *
   * Умолчание — НЕ идемпотентен, а не наоборот, по той же причине, что у `carries`: забытое
   * объявление обязано дать безопасное поведение (одна попытка и видимый отказ), а не тихое второе
   * выполнение. Объявляют методы API — функциями `idempotent(…)` / `notIdempotent(…)` ниже; что ни
   * один метод его не забыл, сверяет request-idempotency.test.ts настоящими вызовами.
   */
  readonly idempotent?: boolean
  /**
   * QF12 (F-0088): каждый приход сам долог — разбор или проверка расписания процессом Gnaural.exe,
   * сериализация всего журнала в бандл экспорта. Повтор такого запроса безопасен (он ничего не меняет),
   * но бесполезен: первая попытка обрезана на 10 с, а повтор со сроком 3 с встаёт за ней (и сам долог) —
   * не успевает ни один, владелец через 32 с видит отказ, а сервер проделал работу до восьми раз. Поэтому
   * — попытка со сроком всей серии (`singleAttemptTimeoutMs`, число выведено из констант, а не подобрано)
   * и без повтора ПО СРОКУ: сервер успевает ответить по-настоящему, а ждёт владелец не дольше прежнего.
   * Обрыв соединения повторяется, как у всех идемпотентных (до трёх попыток на новом сокете, замечание 8
   * критика QF12). Отказ — обычный, прежнего типа: исход известен (ничего не изменилось). Объявляет
   * метод — `longWork(…)`.
   */
  readonly longWork?: boolean
}

export interface RequestFailure {
  readonly label: string
  readonly attempts: number
  readonly elapsedMs: number
  readonly reason: 'timeout' | 'network'
  readonly message: string
  /** QF9: что несёт запрос — от этого зависит, что свидетель вправе сказать владельцу. */
  readonly carries: RequestCarries
}

// QF9 (F-0075) — ДВА ОБЪЯВЛЕНИЯ, КОТОРЫМИ МЕТОДЫ API ГОВОРЯТ, ЧТО ЗНАЧИТ ИХ ОТКАЗ (project-api.ts,
// audio-api.ts). Запрос с правкой не объявляет ничего — его голос «правка не записана» по умолчанию.
/** Правки в запросе нет (чтение, служебный запрос, действие, о котором вызывающий говорит сырым
 *  текстом или молчит): свидетель говорит «запрос не выполнен». */
export const NO_EDIT: ResilientRequestOptions = { carries: 'request' }
/** Вызывающий САМ говорит владельцу об отказе словами интерфейса: свидетель молчит — сообщение одно,
 *  а не два. Где именно стоит и кто говорит вместо свидетеля — опись в request-failure-voice.test.ts. */
export const CALLER_TELLS: ResilientRequestOptions = { carries: 'request', reportFailure: false }

// QF12 (F-0080) — ОБЪЯВЛЕНИЕ ИДЕМПОТЕНТНОСТИ у метода API, поверх объявления голоса: свойство ручки, а
// не места вызова, поэтому метод ставит его сам, даже когда голос ему передаёт вызывающий.
/** Повтор безопасен (см. `ResilientRequestOptions.idempotent`): серия попыток, как прежде. */
export const idempotent = (aOptions: ResilientRequestOptions = {}): ResilientRequestOptions => ({ ...aOptions, idempotent: true })
/**
 * Повтор НЕ безопасен: одна попытка; молчание сервера — `OutcomeUnknownError`, а не повтор.
 * Ставится вместе со свидетелем, выключенным (`CALLER_TELLS`): свидетель IW2.4 про исход знать не может и
 * сказал бы «правка не записана / запрос не выполнен… повторите» — неправду и совет повторить, возможно,
 * уже сделанное. Говорить обязан вызывающий: «сервер не ответил на <действие> — проверьте…». Это же
 * сверяет опись (request-idempotency.test.ts: неидемпотентный свидетелю не сообщает).
 */
export const notIdempotent = (aOptions: ResilientRequestOptions = {}): ResilientRequestOptions => ({ ...aOptions, idempotent: false })
/** Идемпотентно, но каждый приход долог (см. `ResilientRequestOptions.longWork`): срок серии на попытку, по сроку
 *  не повторяется, по обрыву — как все идемпотентные. */
export const longWork = (aOptions: ResilientRequestOptions = {}): ResilientRequestOptions => ({ ...aOptions, idempotent: true, longWork: true })

/**
 * QF12 (F-0080): неидемпотентный запрос остался без ответа — по сроку или обрывом. Выполнил ли его
 * сервер, НЕИЗВЕСТНО: соединение могло оборваться и до него, и после того, как он всё сделал. Повтора
 * не было (он мог бы выполнить действие второй раз). Вызывающий говорит владельцу именно это —
 * «действие могло выполниться, проверьте» (project-api.ts, `describeProjectApiFailure`, `outcomeUnknown`),
 * а не «не выполнено» и не «повторите». Текст — исходного сбоя (браузера или срока).
 */
export class OutcomeUnknownError extends Error {
  public readonly reason: 'timeout' | 'network'

  public constructor(aMessage: string, aReason: 'timeout' | 'network') {
    super(aMessage)
    this.name = 'OutcomeUnknownError'
    this.reason = aReason
  }
}

type FailureListener = (aFailure: RequestFailure) => void

const failureListeners = new Set<FailureListener>()

/**
 * IW-D5: молчание недопустимо. Слой UI подписывается сюда и показывает признак отказа — «правка не
 * записана», если запрос нёс правку, иначе «запрос не выполнен» (QF9, `carries`) — программа не
 * имеет права вести себя так, будто всё сохранено.
 */
export function onRequestFailure(aListener: FailureListener): () => void {
  failureListeners.add(aListener)
  return () => failureListeners.delete(aListener)
}

// LAD2.4: сколько правок ждёт записи дольше обычного срока из-за нехватки процессора. Не отказ: правка цела, запрос идёт.
type EditWaitsListener = (aWaiting: number) => void

const editWaitsListeners = new Set<EditWaitsListener>()
let editsWaiting = 0

/** Подписка на число таких правок; ноль — все дождались ответа (или получили обычный отказ). */
export function onEditWaits(aListener: EditWaitsListener): () => void {
  editWaitsListeners.add(aListener)
  return () => editWaitsListeners.delete(aListener)
}

const changeEditWaits = (aDelta: 1 | -1): void => {
  editsWaiting += aDelta
  for (const listener of editWaitsListeners) {
    try {
      listener(editsWaiting)
    } catch (error) {
      console.warn('[resilient-request] слушатель ожидания сам упал:', error)
    }
  }
}

const reportFailure = (aFailure: RequestFailure): void => {
  for (const listener of failureListeners) {
    try {
      listener(aFailure)
    } catch (error) {
      console.warn('[resilient-request] слушатель отказа сам упал:', error)
    }
  }
}

const sleep = async (aMs: number): Promise<void> =>
  await new Promise((aResolve) => setTimeout(aResolve, aMs))

/** Срок истёк — ответа не было вовсе. Именно этот случай и означает мёртвое соединение. */
const isTimeoutError = (aError: unknown): boolean =>
  aError instanceof DOMException && (aError.name === 'TimeoutError' || aError.name === 'AbortError')

const labelOf = (aPath: string, aOptions?: ResilientRequestOptions): string =>
  aOptions?.label ?? aPath.split('?')[0] ?? aPath

/**
 * QF12: срок ЕДИНСТВЕННОЙ попытки неидемпотентного запроса — весь бюджет серии, которую при тех же
 * параметрах прошёл бы идемпотентный: первая попытка, затем повторы с паузами. Число не подобрано, а
 * выведено: владелец не ждёт дольше, чем ждал бы любого другого запроса (тот же худший случай из шапки), а
 * занятый сервер успевает ответить по-настоящему — повторить, не зная исхода, тут нельзя.
 */
export function singleAttemptTimeoutMs(aOptions?: ResilientRequestOptions): number {
  const firstTimeoutMs = aOptions?.firstTimeoutMs ?? FIRST_ATTEMPT_TIMEOUT_MS
  const retryTimeoutMs = aOptions?.retryTimeoutMs ?? RETRY_TIMEOUT_MS
  const maxAttempts = aOptions?.maxAttempts ?? MAX_ATTEMPTS
  return firstTimeoutMs + Math.max(0, maxAttempts - 1) * (retryTimeoutMs + RETRY_DELAY_MS)
}

/**
 * Как `fetch`, но со сроком и повторами. Ответ сервера — ЛЮБОЙ, включая 4xx/5xx — возвращается
 * вызывающему как есть: сервер ответил, дальше это дело вызывающего. Повторяется только молчание — и
 * только у запроса, объявленного идемпотентным (QF12); неидемпотентный идёт одной попыткой.
 */
export async function resilientFetch(
  aPath: string,
  aInit?: RequestInit,
  aOptions?: ResilientRequestOptions,
): Promise<Response> {
  // Правка, которая ждёт из-за нехватки процессора, считается один раз на весь запрос, со всеми его повторами.
  const carriesEdit = (aOptions?.carries ?? 'edit') === 'edit'
  let waiting = false
  const onHeld = (): void => {
    if (!carriesEdit || waiting) return
    waiting = true
    changeEditWaits(1)
  }
  try {
    return await requestSeries(aPath, aInit, aOptions, onHeld)
  } finally {
    if (waiting) changeEditWaits(-1)
  }
}

async function requestSeries(
  aPath: string,
  aInit: RequestInit | undefined,
  aOptions: ResilientRequestOptions | undefined,
  aOnHeld: () => void,
): Promise<Response> {
  const repeatable = aOptions?.idempotent === true
  // QF12: неидемпотентный — одна попытка со сроком серии. Долгий идемпотентный (F-0088) — тот же срок на
  // попытку; по сроку не повторяется (повтор переделал бы ту же долгую работу и не успел бы), а по ОБРЫВУ
  // повторяется, как любой идемпотентный (до CONNECT_ERROR_ATTEMPTS на новом сокете, замечание 8 критика):
  // работа без последствий, и повтор её безопасен, а отвергнутое соединение обычно её и не начинало.
  const singleAttempt = !repeatable
  const longRunning = repeatable && aOptions?.longWork === true
  const firstTimeoutMs = singleAttempt || longRunning
    ? singleAttemptTimeoutMs(aOptions)
    : (aOptions?.firstTimeoutMs ?? FIRST_ATTEMPT_TIMEOUT_MS)
  const retryTimeoutMs = longRunning ? firstTimeoutMs : (aOptions?.retryTimeoutMs ?? RETRY_TIMEOUT_MS)
  const maxAttempts = singleAttempt ? 1 : longRunning ? CONNECT_ERROR_ATTEMPTS : (aOptions?.maxAttempts ?? MAX_ATTEMPTS)
  const label = labelOf(aPath, aOptions)
  const callerSignal = aInit?.signal ?? null
  // Читается ФУНКЦИЕЙ, а не полем: отмена приходит ВО ВРЕМЯ ожидания, а компилятор, увидев проверку
  // до await, считает значение неизменным и вычёркивает вторую проверку как заведомо ложную.
  const callerAborted = (): boolean => callerSignal !== null && callerSignal.aborted
  const startedAt = Date.now()

  let attempt = 0
  let lastError: unknown = null
  let lastReason: RequestFailure['reason'] = 'timeout'
  let attemptsAllowed = maxAttempts

  while (attempt < attemptsAllowed) {
    attempt += 1
    // Отмена от вызывающего (ушли со страницы, сменили файл) — это не сбой: уважаем и выходим.
    if (callerAborted()) {
      throw callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new DOMException('Aborted by caller', 'AbortError')
    }

    const timeoutMs = attempt === 1 ? firstTimeoutMs : retryTimeoutMs
    // Срок держится СВОИМ таймером, а не AbortSignal.timeout. Причина измерена (2026-08-17): в Bun
    // таймер этого сигнала не держит цикл событий, и в юнитах обрыв не наступает вовсе — обёртку
    // было бы нечем запереть. В браузере оба способа равны, а этот ещё и переносим.
    const controller = new AbortController()
    const cancelTimer = startPatientTimer(() => {
      controller.abort(new DOMException(`Ответа нет ${timeoutMs} мс`, 'TimeoutError'))
    }, timeoutMs, aOnHeld)
    const signal = callerSignal === null
      ? controller.signal
      : AbortSignal.any([callerSignal, controller.signal])

    try {
      return await fetch(aPath, { ...aInit, signal })
    } catch (error) {
      lastError = error
      if (callerAborted()) {
        throw error
      }
      if (isTimeoutError(error)) {
        lastReason = 'timeout'
        // Долгая работа: молчание за весь срок серии — повтор её не спасёт (F-0088).
        if (longRunning) attemptsAllowed = attempt
      } else {
        // Соединение отвергнуто/разорвано: сервер не слушает. Повторять столько же, сколько молчание,
        // незачем — но пара попыток спасает от единичного разрыва.
        lastReason = 'network'
        attemptsAllowed = Math.min(attemptsAllowed, CONNECT_ERROR_ATTEMPTS)
      }
      if (attempt < attemptsAllowed) {
        console.warn(
          lastReason === 'timeout'
            ? `[resilient-request] ${label}: попытка ${attempt} без ответа (${timeoutMs} мс) — повтор`
            : `[resilient-request] ${label}: попытка ${attempt} отвергнута соединением — повтор`,
        )
        await sleep(RETRY_DELAY_MS)
      }
    } finally {
      // Иначе таймер переживает удачный ответ и держит цикл событий до самого срока — на коротких
      // запросах это незаметно, а на щедром сроке первой попытки тянется десять секунд.
      cancelTimer()
    }
  }

  const failure: RequestFailure = {
    label,
    attempts: attempt,
    elapsedMs: Date.now() - startedAt,
    reason: lastReason,
    message: lastError instanceof Error ? lastError.message : String(lastError),
    carries: aOptions?.carries ?? 'edit',
  }
  console.error(
    !repeatable
      ? `[resilient-request] ${label}: ответа нет за ${failure.elapsedMs} мс (${failure.reason}); запрос неидемпотентен — не повторён, исход неизвестен`
      : longRunning && failure.reason === 'timeout'
        ? `[resilient-request] ${label}: ответа нет за ${failure.elapsedMs} мс (${failure.reason}); работа долгая — по сроку не повторяется`
        : `[resilient-request] ${label}: отказ после ${failure.attempts} попыток за ${failure.elapsedMs} мс (${failure.reason})`,
  )
  if (aOptions?.reportFailure !== false) reportFailure(failure)
  // QF12: у неидемпотентного запроса отказ называет то, что известно, — исход неизвестен. Тип прежний
  // у идемпотентных: правило повтора записи (write-retry.ts) различает их сбой по DOMException/TypeError.
  if (!repeatable) throw new OutcomeUnknownError(failure.message, failure.reason)
  throw lastError instanceof Error
    ? lastError
    : new Error(`Запрос ${label} не удался после ${failure.attempts} попыток`)
}
