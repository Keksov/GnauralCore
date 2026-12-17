// pcm-viz PCV3.3 (PCV-D21) — клиент уровней наборов голосов (`GET /api/audio/solo-levels`) для слоёв партитуры.
//
// Устроен как стор сводок клипов (clip-summary-store.ts): ленивый запрос, реактивное чтение записи, одна весть
// «сервер старой сборки» за сессию. Отличие одно — ключ: уровни набора меняются с ПРАВКОЙ расписания, поэтому
// запрос несёт ключ перезагрузки (тот же `reloadKeyFor`, что у общей волны того же набора), а стор держит на
// набор голосов ОДНУ запись — последнего ключа: прежние уровни не копятся с каждой правкой.
//
// score-levels-wait SLW-D3 (F-0144): рендер набора длинного расписания идёт дольше срока попытки, и сервер отвечает
// «ещё считается» (`pending`). Тогда стор спрашивает тот же ключ снова — повтор на сервере присоединяется к идущему
// рендеру, — пока ответ нужен: пока ключ набора не сменила правка и пока вызывающий (`stillWanted`) говорит, что слой
// ему ещё нужен (партитура видна, файл панели тот же). Перестал быть нужен — переспрос прекращается, а незаконченная
// запись «загрузка» этого ключа убирается: следующий запрос того же ключа снова пойдёт в сеть.
//
// SLW1.5 (SLW-D5, D6, D8, D13, D15):
//   * ход работы (`WorkProgress`: фаза, сделано/всего, `serial`, попытка, застой) — в «работе» набора (`work`), она же
//     и тогда, когда прежние кривые на виду (пересчёт после правки): строка внизу партитуры читает её;
//   * следующий запрос уходит не раньше чем через P (`SOLO_LEVELS_POLL_MS`) после НАЧАЛА предыдущего — нижняя граница
//     на клиенте: путь, ответивший `pending` мгновенно, не загонит стор в горячий цикл (SLW-D6);
//   * отказ «остановлено пользователем» (HTTP не 2xx, `code: render-stopped`) — не `failed`, а `stopped` с ключом
//     содержимого: переспроса нет; повторный показ (новый вызов `request` того же ключа) спрашивает его ОДИН раз;
//     событие `render_status` `cleared` с этим ключом (или «Перерисовать всё» по файлу) — новый запрос, если слой
//     ещё нужен (`handleRenderCleared`, его зовёт ws-routes.ts).
import { shallowReactive, shallowRef } from 'vue'

import { AudioApiError, audioApi, isAudioApiRouteMissingError } from '../audio-api'
import {
  RENDER_STOPPED_CODE,
  SOLO_LEVELS_POLL_MS,
  decodeClipSummaryPeaks,
  type AudioSoloLevels,
  type AudioSoloLevelsResponse,
  type WorkProgress,
} from '../protocol'

export type SoloLevelsEntry =
  | { readonly state: 'loading'; readonly reloadKey: number }
  | { readonly state: 'ready'; readonly reloadKey: number; readonly levels: AudioSoloLevels; readonly rms: Float32Array }
  | { readonly state: 'failed'; readonly reloadKey: number }
  /** SLW-D13: рендер набора остановлен пользователем, прежних кривых нет; `key` — ключ содержимого отметки сервера. */
  | { readonly state: 'stopped'; readonly reloadKey: number; readonly key: string }

/**
 * SLW-D8: работа по последнему запрошенному ключу набора — поверх записи, и когда прежние кривые на виду.
 *   * `pending` — сервер ответил «ещё считается»; `progress` — ход (`null` — сервер SLW1.1/1.2 хода не шлёт, SLW-D4);
 *   * `stopped` — «остановлено пользователем» (SLW-D13), `key` — ключ содержимого.
 * Работы нет — ответа ждать не от кого (готово, отказ или слой больше не нужен).
 */
export type SoloLevelsWork =
  | { readonly state: 'pending'; readonly reloadKey: number; readonly progress: WorkProgress | null }
  | { readonly state: 'stopped'; readonly reloadKey: number; readonly key: string }

/** SLW-D15: то, что стору нужно из события `render_status` `cleared`. */
export interface SoloLevelsClearedEvent {
  readonly filePath: string
  readonly keys: readonly string[]
  readonly redraw: boolean
}

export interface SoloLevelsStore {
  /** Сервер не знает ручки уровней (старая сборка). Реактивно; раз вставши, не снимается. */
  readonly routeMissing: boolean
  /** Запись набора (последнего запрошенного ключа), ничего не запрашивая. */
  entry(aPath: string, aSolo: readonly number[]): SoloLevelsEntry | undefined
  /** SLW-D8: работа по набору (ход, застой, «остановлено»). Реактивно. */
  work(aPath: string, aSolo: readonly number[]): SoloLevelsWork | undefined
  /**
   * Лениво: записи этого ключа нет (или прошлая `failed` / `stopped`) — запросить; иначе сети нет. Пустой набор —
   * ничего. `aStillWanted` (SLW-D3) спрашивается перед каждым переспросом на «ещё считается»: `false` — переспрос
   * прекращён.
   */
  request(aPath: string, aSolo: readonly number[], aReloadKey: number, aStillWanted?: () => boolean): SoloLevelsEntry | undefined
  /** SLW-D15: сервер снял отметки (`cleared`) — остановленные наборы с этими ключами и, на «Перерисовать всё», все
   *  наборы файла спрашиваются снова, если ещё нужны. */
  handleRenderCleared(aEvent: SoloLevelsClearedEvent): void
}

/** Ключ набора: путь + отсортированные id без повторов (как его понимает сервер). */
export const soloLevelsSetKey = (aPath: string, aSolo: readonly number[]): string =>
  `${aPath}|${[...new Set(aSolo)].sort((a, b) => a - b).join(',')}`

/** SLW-D13: отказ — «остановлено пользователем» (код из тела ответа, `AudioApiError.code`). */
export const isRenderStoppedError = (aError: unknown): aError is AudioApiError =>
  aError instanceof AudioApiError && aError.code === RENDER_STOPPED_CODE

interface LastAsk {
  readonly path: string
  readonly solo: readonly number[]
  readonly reloadKey: number
  readonly stillWanted: (() => boolean) | undefined
}

export function createSoloLevelsStore(aOptions: {
  readonly fetch: (aPath: string, aSolo: readonly number[]) => Promise<AudioSoloLevelsResponse>
  readonly onRouteMissing?: () => void
  /** SLW-D6: нижняя граница периода опроса (от начала запроса до начала следующего). По умолчанию — P. */
  readonly pollMs?: number
  readonly now?: () => number
}): SoloLevelsStore {
  const pollMs = aOptions.pollMs ?? SOLO_LEVELS_POLL_MS
  const now = aOptions.now ?? (() => Date.now())
  const entries = shallowReactive(new Map<string, SoloLevelsEntry>())
  const works = shallowReactive(new Map<string, SoloLevelsWork>())
  const routeMissing = shallowRef(false)
  // Ключ перезагрузки запроса, который сейчас в пути, по набору: повторное чтение того же ключа сети не трогает.
  const inflight = new Map<string, number>()
  // SLW-D15: последний запрос набора — чтобы спросить снова на `cleared`.
  const lastAsks = new Map<string, LastAsk>()
  // Цепочка переспроса, которая сейчас «своя» у набора: каждый запуск — свой знак, и прежняя цепочка (тот же ключ,
  // перезапущенный на «Перерисовать всё») кончается на ближайшем ответе, а не опрашивает вдвоём.
  const chains = new Map<string, object>()

  const start = (aKey: string, aAsk: LastAsk, aKeepEntry: boolean): void => {
    const { path, solo, reloadKey, stillWanted } = aAsk
    const chain = {}
    inflight.set(aKey, reloadKey)
    lastAsks.set(aKey, aAsk)
    chains.set(aKey, chain)
    const known = entries.get(aKey)
    // Пока идёт перезапрос, прежние уровни остаются на виду — кривая не мигает на каждой правке.
    if (!aKeepEntry && (known === undefined || known.state === 'failed' || known.state === 'stopped')) {
      entries.set(aKey, { state: 'loading', reloadKey })
    }
    // Работа прежнего ключа (или «остановлено» этого) больше не говорит о том, что идёт сейчас.
    works.set(aKey, { state: 'pending', reloadKey, progress: null })
    const mine = (): boolean => chains.get(aKey) === chain && inflight.get(aKey) === reloadKey
    const ask = (): void => {
      const startedAt = now()
      void aOptions.fetch(path, solo).then((aAnswer) => onAnswer(aAnswer, startedAt), onError)
    }
    const onAnswer = (aAnswer: AudioSoloLevelsResponse, aStartedAt: number): void => {
      // SLW-D3: «ещё считается». Сервер старой сборки этого ответа не шлёт (SLW-D4) — для него ниже всё как прежде.
      if (aAnswer.pending === true) {
        // Ключ набора сменила правка (или запрос перезапущен) — новый запрос уже свой, этот просто кончается.
        if (!mine()) return
        works.set(aKey, { state: 'pending', reloadKey, progress: aAnswer.progress ?? null })
        const wait = aStartedAt + pollMs - now()
        if (wait > 0) setTimeout(again, wait)
        else again()
        return
      }
      if (mine()) {
        inflight.delete(aKey)
        works.delete(aKey)
      }
      const current = entries.get(aKey)
      // Опоздавший ответ прежнего ключа не перекрывает запрос нового.
      if (current !== undefined && current.reloadKey > reloadKey && current.state === 'ready') return
      entries.set(aKey, { state: 'ready', reloadKey, levels: aAnswer, rms: decodeClipSummaryPeaks(aAnswer.rmsB64) })
    }
    const again = (): void => {
      if (!mine()) return
      if (stillWanted?.() ?? true) {
        ask()
        return
      }
      inflight.delete(aKey)
      works.delete(aKey)
      const current = entries.get(aKey)
      if (current !== undefined && current.state === 'loading' && current.reloadKey === reloadKey) entries.delete(aKey)
    }
    const onError = (aError: unknown): void => {
      if (!mine()) return
      inflight.delete(aKey)
      if (isRenderStoppedError(aError)) {
        // SLW-D13: не отказ «вообще», а «остановлено»: прежние кривые (если есть) остаются, переспроса нет.
        const key = aError.key ?? ''
        works.set(aKey, { state: 'stopped', reloadKey, key })
        const current = entries.get(aKey)
        if (current === undefined || current.state !== 'ready') entries.set(aKey, { state: 'stopped', reloadKey, key })
        return
      }
      works.delete(aKey)
      if (isAudioApiRouteMissingError(aError) && !routeMissing.value) {
        routeMissing.value = true
        aOptions.onRouteMissing?.()
      }
      entries.set(aKey, { state: 'failed', reloadKey })
    }
    ask()
  }

  return {
    get routeMissing() {
      return routeMissing.value
    },
    entry(aPath, aSolo) {
      return entries.get(soloLevelsSetKey(aPath, aSolo))
    },
    work(aPath, aSolo) {
      return works.get(soloLevelsSetKey(aPath, aSolo))
    },
    request(aPath, aSolo, aReloadKey, aStillWanted) {
      if (aSolo.length === 0 || routeMissing.value) return undefined
      const key = soloLevelsSetKey(aPath, aSolo)
      const known = entries.get(key)
      // `failed` и `stopped` (SLW-D13: повторный показ) — спросить снова, один раз на вызов.
      if (known !== undefined && known.reloadKey === aReloadKey && known.state !== 'failed' && known.state !== 'stopped') return known
      if (inflight.get(key) === aReloadKey) return known
      start(key, { path: aPath, solo: [...aSolo], reloadKey: aReloadKey, stillWanted: aStillWanted }, false)
      return entries.get(key)
    },
    handleRenderCleared(aEvent) {
      const keys = new Set(aEvent.keys)
      for (const [setKey, ask] of [...lastAsks]) {
        const work = works.get(setKey)
        const stoppedHere = work?.state === 'stopped' && keys.has(work.key)
        const redrawn = aEvent.redraw && ask.path === aEvent.filePath
        if (!stoppedHere && !redrawn) continue
        if (!(ask.stillWanted?.() ?? true)) {
          // Слой не нужен: отметку забыть, следующий показ спросит сам.
          if (work?.state === 'stopped') works.delete(setKey)
          const current = entries.get(setKey)
          if (current?.state === 'stopped') entries.delete(setKey)
          continue
        }
        // Перерисовка: кривые набора пересчитываются с нуля, но остаются на виду до ответа.
        const current = entries.get(setKey)
        start(setKey, ask, current?.state === 'ready')
      }
    },
  }
}

const routeMissingListeners = new Set<() => void>()
let instance: SoloLevelsStore | null = null

/** Весть «сервер старой сборки» для уровней слоёв — РОВНО ОДИН РАЗ за сессию (подсказку ставит clip-summary-notice.ts). */
export function onSoloLevelsRouteMissing(aListener: () => void): () => void {
  routeMissingListeners.add(aListener)
  return () => {
    routeMissingListeners.delete(aListener)
  }
}

/** Стор сессии: создаётся при первом обращении, не при импорте модуля. */
export function getSoloLevelsStore(): SoloLevelsStore {
  instance ??= createSoloLevelsStore({
    fetch: (aPath, aSolo) => audioApi.fetchSoloLevels(aPath, aSolo),
    onRouteMissing: () => {
      for (const listener of [...routeMissingListeners]) listener()
    },
  })
  return instance
}
