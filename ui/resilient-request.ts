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
// Худший случай — около 31 с, после чего отказ становится ВИДИМЫМ (IW2.4), а не тихим.
//
// О повторе POST. Все запросы, которые сюда заведены, идемпотентны по построению: документ и секции
// пишутся целиком, дописка журнала отсеивается по cid на сервере, открытие проекта — find-or-create.
// Запрос, который этим свойством не обладает, заводить сюда нельзя.

/** Срок первой попытки: щедрый — сервер бывает занят настоящей работой. */
const FIRST_ATTEMPT_TIMEOUT_MS = 10_000
/** Срок повтора: короткий — на этой стадии мы уже ищем мёртвое соединение, а не ждём работу. */
const RETRY_TIMEOUT_MS = 3_000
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
  /** Срок первой попытки. Длинным операциям (валидация, рендер) его стоит поднимать явно. */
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
 * Как `fetch`, но со сроком и повторами. Ответ сервера — ЛЮБОЙ, включая 4xx/5xx — возвращается
 * вызывающему как есть: сервер ответил, дальше это дело вызывающего. Повторяется только молчание.
 */
export async function resilientFetch(
  aPath: string,
  aInit?: RequestInit,
  aOptions?: ResilientRequestOptions,
): Promise<Response> {
  const firstTimeoutMs = aOptions?.firstTimeoutMs ?? FIRST_ATTEMPT_TIMEOUT_MS
  const retryTimeoutMs = aOptions?.retryTimeoutMs ?? RETRY_TIMEOUT_MS
  const maxAttempts = aOptions?.maxAttempts ?? MAX_ATTEMPTS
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
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Ответа нет ${timeoutMs} мс`, 'TimeoutError'))
    }, timeoutMs)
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
      clearTimeout(timer)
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
    `[resilient-request] ${label}: отказ после ${failure.attempts} попыток за ${failure.elapsedMs} мс (${failure.reason})`,
  )
  if (aOptions?.reportFailure !== false) reportFailure(failure)
  throw lastError instanceof Error
    ? lastError
    : new Error(`Запрос ${label} не удался после ${failure.attempts} попыток`)
}
