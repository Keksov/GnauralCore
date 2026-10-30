// pcm-viz PCV1.2 (PCV-D13, PCV-D14) — КЭШ СВОДОК АУДИОФРАГМЕНТОВ НА СЕССИЮ.
//
// ЗАЧЕМ. Клип PCM-голоса и новые графики (уровень, тембр) рисуются по сводке, которую считает сервер
// по выходу движка (`GET /api/audio/clip-summary`, protocol/audio.ts: `AudioClipSummaryResponse`).
// Холодная сводка — процесс движка (`--convert-audio`), поэтому её просят ЛЕНИВО (только то, что сейчас
// нужно холсту) и с ОГРАНИЧЕНИЕМ ПАРАЛЛЕЛЬНОСТИ; один раз полученная — лежит в этом кэше до конца
// сессии. Первое открытие Forest с партитурой — 30 конвертаций движком; дальше диск (кэш сервера).
//
// ЗАПИСЬ ПО ПУТИ — `ClipSummaryEntry`, четыре состояния:
//   * `loading` — запрос поставлен в очередь или идёт;
//   * `ready`   — сводка есть (`summary`);
//   * `refused` — движок не загрузит файл (`ok:false`, `reason` — его слова). Это ДАННЫЕ, не сбой:
//                 тот же файл откажет так же, повторять его незачем (до смены ревизии через `refresh`);
//   * `failed`  — сбой запроса (сеть, 500, ответ не той формы) или сервер старой сборки. Следующий
//                 `request` повторит (кроме старой сборки: там сети нет вовсе).
// Записи НЕИЗМЕННЫ: смена состояния кладёт в карту НОВЫЙ объект, а карта — `shallowReactive`, поэтому
// холст, читающий `entry(path)`, перерисуется ровно по смене записи, и не раньше. Ключ — путь, как его
// спросил вызывающий; ревизия (sha1 содержимого, PCV-D3) живёт в записи и решает судьбу `refresh`.
// `request`/`refresh` ЗАПИСЫВАЮТ в карту — звать их из watch/onMounted, не из render и не из computed;
// читать из render/computed — `entry`.
//
// СТАРЫЙ СЕРВЕР (PCV-D13, урок «новая ручка ломает mounted»). Ручки нет → 404 «API route not found»
// (`isAudioApiRouteMissingError`). Это не сбой одного файла, а свойство сервера: флаг `routeMissing`
// (реактивный) встаёт раз и навсегда, ждущие в очереди и все будущие запросы не идут в сеть (записи —
// `failed`), а `onRouteMissing` вызывается РОВНО ОДИН РАЗ за сессию, сколько бы запросов ни упало разом.
// Остальной редактор работает — выключаются только клипы и новые графики, с одной подсказкой.
//
// Модуль ничего не создаёт при импорте: Quasar вычисляет графы boot-файлов до boot-функций, а
// `bun test` делит модули между файлами. Продакшен берёт одну ленивую инстанцию (`getClipSummaryStore`),
// юниты — фабрику.
import { shallowReactive, shallowRef } from 'vue'

import { audioApi, isAudioApiRouteMissingError } from '../audio-api'
import type { UiTranslate } from '../i18n'
import type { AudioClipSummary, AudioClipSummaryResponse } from '../protocol'

/**
 * Сколько сводок считается одновременно. Число ВЫВЕДЕНО ЗАМЕРОМ, не угадано (холодная сводка всех 30 клипов
 * Forest настоящей серверной службой, два прогона): N=1 — 3044/2661 мс, N=2 — 2060/1893, N=3 — 1675/1733,
 * N=6 — 1640/1616. Насыщение на 3: дальше выигрыш в пределах разброса — на сервере расчёт идёт в одном
 * JS-потоке, параллелится только процесс движка. И 3 — половина из 6 соединений HTTP/1.1, которые Chromium
 * держит на хост: остальные три остаются редактору (журнал, расписание). Не менять без нового замера.
 */
export const CLIP_SUMMARY_MAX_CONCURRENT = 3

export type ClipSummaryEntry =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly revision: string; readonly summary: AudioClipSummary }
  | { readonly state: 'refused'; readonly revision: string; readonly reason: string }
  | { readonly state: 'failed' }

/** Записи без полезной нагрузки — общие объекты: повторная запись той же константы не будит холст. */
const LOADING: ClipSummaryEntry = Object.freeze({ state: 'loading' })
const FAILED: ClipSummaryEntry = Object.freeze({ state: 'failed' })

export interface ClipSummaryStoreOptions {
  /** Запрос сводки; в продакшене — `audioApi.fetchClipSummary`. Отказ HTTP — `AudioApiError`. */
  readonly fetch: (aPath: string) => Promise<AudioClipSummaryResponse>
  /** Сколько запросов одновременно; по умолчанию `CLIP_SUMMARY_MAX_CONCURRENT`. */
  readonly maxConcurrent?: number
  /** Сервер старой сборки: вызывается РОВНО ОДИН РАЗ за жизнь стора, когда ручка впервые не нашлась. */
  readonly onRouteMissing?: () => void
}

export interface ClipSummaryStore {
  /** Сервер не знает ручки сводок (старая сборка). Реактивно; раз вставши, не снимается. */
  readonly routeMissing: boolean
  /** Запись по пути, ничего не запрашивая (реактивное чтение). */
  entry(aPath: string): ClipSummaryEntry | undefined
  /** Лениво: нет записи (или прошлая `failed`) — поставить в очередь; иначе сети нет. Возвращает запись. */
  request(aPath: string): ClipSummaryEntry
  /**
   * Принудительно (перезагрузка расписания: файл мог смениться). Готовая/отказанная запись остаётся
   * на виду, пока идёт запрос: ответ с ТОЙ ЖЕ ревизией и тем же исходом оставляет прежний объект записи
   * (тождество — холст не перерисовывается зря), с новой — заменяет. Сбой обновления делает запись
   * `failed`: что с файлом сейчас, неизвестно, и показывать прежнюю сводку как верную нельзя.
   */
  refresh(aPath: string): ClipSummaryEntry
}

export function createClipSummaryStore(aOptions: ClipSummaryStoreOptions): ClipSummaryStore {
  const maxConcurrent = Math.max(1, Math.floor(aOptions.maxConcurrent ?? CLIP_SUMMARY_MAX_CONCURRENT))
  const entries = shallowReactive(new Map<string, ClipSummaryEntry>())
  const routeMissing = shallowRef(false)

  /** Очередь на запуск (FIFO) и множества для O(1): ждёт / идёт / ответ уже устарел (refresh во время запроса). */
  const queue: string[] = []
  const queued = new Set<string>()
  const running = new Set<string>()
  const stale = new Set<string>()

  const put = (aPath: string, aEntry: ClipSummaryEntry): void => {
    // Vue не будит читателей, если значение то же (hasChanged) — отдельной сверки не нужно.
    entries.set(aPath, aEntry)
  }

  const enqueue = (aPath: string): void => {
    queued.add(aPath)
    queue.push(aPath)
  }

  /** Ответ → запись. Та же ревизия и тот же исход — прежний объект (тождество, PCV-D14). */
  const settle = (aPath: string, aResponse: AudioClipSummaryResponse): void => {
    const previous = entries.get(aPath)
    const next = toEntry(aResponse)
    if (
      previous !== undefined && next !== undefined
      && previous.state === next.state
      && 'revision' in previous && 'revision' in next
      && previous.revision === next.revision
    ) {
      return
    }
    put(aPath, next ?? FAILED)
  }

  /** Ручки нет: флаг, все ждущие — в `failed`, затем (ровно раз) весть владельцу. */
  const declareRouteMissing = (aPath: string): void => {
    const first = !routeMissing.value
    routeMissing.value = true
    put(aPath, FAILED)
    for (const waiting of queue.splice(0)) {
      queued.delete(waiting)
      put(waiting, FAILED)
    }
    stale.clear()
    if (first) aOptions.onRouteMissing?.()
  }

  const pump = (): void => {
    while (!routeMissing.value && running.size < maxConcurrent && queue.length > 0) {
      const path = queue.shift() as string
      queued.delete(path)
      running.add(path)
      void run(path)
    }
  }

  async function run(aPath: string): Promise<void> {
    try {
      settle(aPath, await aOptions.fetch(aPath))
    } catch (error) {
      if (isAudioApiRouteMissingError(error)) declareRouteMissing(aPath)
      else put(aPath, FAILED)
    } finally {
      running.delete(aPath)
      // Расписание перезагрузили, пока шёл запрос: его ответ мог быть по прежнему файлу — спросить заново.
      if (stale.delete(aPath) && !routeMissing.value) enqueue(aPath)
      pump()
    }
  }

  return {
    get routeMissing(): boolean {
      return routeMissing.value
    },

    entry(aPath: string): ClipSummaryEntry | undefined {
      return entries.get(aPath)
    },

    request(aPath: string): ClipSummaryEntry {
      const previous = entries.get(aPath)
      if (previous !== undefined && previous.state !== 'failed') return previous
      if (routeMissing.value) {
        // Старый сервер: сети нет. Прежняя `failed` остаётся тем же объектом.
        if (previous === undefined) put(aPath, FAILED)
        return entries.get(aPath) as ClipSummaryEntry
      }
      put(aPath, LOADING)
      if (!queued.has(aPath) && !running.has(aPath)) enqueue(aPath)
      pump()
      return LOADING
    },

    refresh(aPath: string): ClipSummaryEntry {
      const previous = entries.get(aPath)
      if (routeMissing.value) {
        if (previous === undefined) put(aPath, FAILED)
        return entries.get(aPath) as ClipSummaryEntry
      }
      if (previous === undefined || previous.state === 'failed') put(aPath, LOADING)
      if (running.has(aPath)) stale.add(aPath)
      else if (!queued.has(aPath)) enqueue(aPath)
      pump()
      return entries.get(aPath) as ClipSummaryEntry
    },
  }
}

/** Ответ не той формы (ни `ok:true`, ни `ok:false`) — `undefined`: запись станет `failed`, а не «ready» с мусором. */
function toEntry(aResponse: AudioClipSummaryResponse): ClipSummaryEntry | undefined {
  const response = aResponse as unknown as { ok?: unknown; revision?: unknown; reason?: unknown } | null
  if (response === null || typeof response !== 'object' || typeof response.revision !== 'string') return undefined
  if (response.ok === true) return { state: 'ready', revision: response.revision, summary: aResponse as AudioClipSummary }
  if (response.ok === false) {
    return { state: 'refused', revision: response.revision, reason: typeof response.reason === 'string' ? response.reason : '' }
  }
  return undefined
}

// ---- продакшен: одна ленивая инстанция ----------------------------------------------------------------

let instance: ClipSummaryStore | null = null
const routeMissingListeners = new Set<() => void>()

/**
 * Весть «сервер старой сборки» — для того, кто покажет подсказку (`clipSummaryRouteMissingMessage`). Событие
 * приходит РОВНО ОДИН РАЗ за сессию; состояние — реактивный `routeMissing` стора (читать при подписке).
 */
export function onClipSummaryRouteMissing(aListener: () => void): () => void {
  routeMissingListeners.add(aListener)
  return () => {
    routeMissingListeners.delete(aListener)
  }
}

/** Стор сессии: создаётся при первом обращении, не при импорте модуля. */
export function getClipSummaryStore(): ClipSummaryStore {
  instance ??= createClipSummaryStore({
    fetch: (aPath) => audioApi.fetchClipSummary(aPath),
    onRouteMissing: () => {
      for (const listener of [...routeMissingListeners]) listener()
    },
  })
  return instance
}

// ---- подсказка -----------------------------------------------------------------------------------------

/** Ключ подсказки «сервер старой сборки» (PCV-D13) — для замков; сам вызов `t(…)` ниже, где его видит `key-references.test.ts`. */
export const CLIP_SUMMARY_ROUTE_MISSING_KEY = 'audio.clipSummaryRouteMissing'

/** Переводчик назван `t` нарочно: замок `key-references.test.ts` видит ключ как статическую ссылку. */
export function clipSummaryRouteMissingMessage(t: UiTranslate): string {
  return t('audio.clipSummaryRouteMissing')
}
