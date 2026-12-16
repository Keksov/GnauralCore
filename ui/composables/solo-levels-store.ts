// pcm-viz PCV3.3 (PCV-D21) — клиент уровней наборов голосов (`GET /api/audio/solo-levels`) для слоёв партитуры.
//
// Устроен как стор сводок клипов (clip-summary-store.ts): ленивый запрос, реактивное чтение записи, одна весть
// «сервер старой сборки» за сессию. Отличие одно — ключ: уровни набора меняются с ПРАВКОЙ расписания, поэтому
// запрос несёт ключ перезагрузки (тот же `reloadKeyFor`, что у общей волны того же набора), а стор держит на
// набор голосов ОДНУ запись — последнего ключа: прежние уровни не копятся с каждой правкой.
//
// score-levels-wait SLW-D3 (F-0144): рендер набора длинного расписания идёт дольше срока попытки, и сервер отвечает
// «ещё считается» (`pending`). Тогда стор сразу спрашивает тот же ключ снова — повтор на сервере присоединяется к
// идущему рендеру, — пока ответ нужен: пока ключ набора не сменила правка и пока вызывающий (`stillWanted`) говорит,
// что слой ему ещё нужен (партитура видна, файл панели тот же). Перестал быть нужен — переспрос прекращается, а
// незаконченная запись «загрузка» этого ключа убирается: следующий запрос того же ключа снова пойдёт в сеть.
import { shallowReactive, shallowRef } from 'vue'

import { audioApi, isAudioApiRouteMissingError } from '../audio-api'
import { decodeClipSummaryPeaks, type AudioSoloLevels, type AudioSoloLevelsResponse } from '../protocol'

export type SoloLevelsEntry =
  | { readonly state: 'loading'; readonly reloadKey: number }
  | { readonly state: 'ready'; readonly reloadKey: number; readonly levels: AudioSoloLevels; readonly rms: Float32Array }
  | { readonly state: 'failed'; readonly reloadKey: number }

export interface SoloLevelsStore {
  /** Сервер не знает ручки уровней (старая сборка). Реактивно; раз вставши, не снимается. */
  readonly routeMissing: boolean
  /** Запись набора (последнего запрошенного ключа), ничего не запрашивая. */
  entry(aPath: string, aSolo: readonly number[]): SoloLevelsEntry | undefined
  /**
   * Лениво: записи этого ключа нет (или прошлая `failed`) — запросить; иначе сети нет. Пустой набор — ничего.
   * `aStillWanted` (SLW-D3) спрашивается перед каждым переспросом на «ещё считается»: `false` — переспрос прекращён.
   */
  request(aPath: string, aSolo: readonly number[], aReloadKey: number, aStillWanted?: () => boolean): SoloLevelsEntry | undefined
}

/** Ключ набора: путь + отсортированные id без повторов (как его понимает сервер). */
export const soloLevelsSetKey = (aPath: string, aSolo: readonly number[]): string =>
  `${aPath}|${[...new Set(aSolo)].sort((a, b) => a - b).join(',')}`

export function createSoloLevelsStore(aOptions: {
  readonly fetch: (aPath: string, aSolo: readonly number[]) => Promise<AudioSoloLevelsResponse>
  readonly onRouteMissing?: () => void
}): SoloLevelsStore {
  const entries = shallowReactive(new Map<string, SoloLevelsEntry>())
  const routeMissing = shallowRef(false)
  // Ключ перезагрузки запроса, который сейчас в пути, по набору: повторное чтение того же ключа сети не трогает.
  const inflight = new Map<string, number>()
  return {
    get routeMissing() {
      return routeMissing.value
    },
    entry(aPath, aSolo) {
      return entries.get(soloLevelsSetKey(aPath, aSolo))
    },
    request(aPath, aSolo, aReloadKey, aStillWanted) {
      if (aSolo.length === 0 || routeMissing.value) return undefined
      const key = soloLevelsSetKey(aPath, aSolo)
      const known = entries.get(key)
      if (known !== undefined && known.reloadKey === aReloadKey && known.state !== 'failed') return known
      if (inflight.get(key) === aReloadKey) return known
      inflight.set(key, aReloadKey)
      // Пока идёт перезапрос, прежние уровни остаются на виду — кривая не мигает на каждой правке.
      if (known === undefined || known.state === 'failed') entries.set(key, { state: 'loading', reloadKey: aReloadKey })
      const ask = (): void => {
        void aOptions.fetch(aPath, aSolo).then(onAnswer, onError)
      }
      const onAnswer = (aAnswer: AudioSoloLevelsResponse): void => {
        // SLW-D3: «ещё считается». Сервер старой сборки этого ответа не шлёт (SLW-D4) — для него ниже всё как прежде.
        if (aAnswer.pending === true) {
          // Ключ набора сменила правка — запрос нового ключа уже свой, этот просто кончается.
          if (inflight.get(key) !== aReloadKey) return
          if (aStillWanted?.() ?? true) {
            ask()
            return
          }
          inflight.delete(key)
          const now = entries.get(key)
          if (now !== undefined && now.state === 'loading' && now.reloadKey === aReloadKey) entries.delete(key)
          return
        }
        if (inflight.get(key) === aReloadKey) inflight.delete(key)
        const now = entries.get(key)
        // Опоздавший ответ прежнего ключа не перекрывает запрос нового.
        if (now !== undefined && now.reloadKey > aReloadKey && now.state === 'ready') return
        entries.set(key, { state: 'ready', reloadKey: aReloadKey, levels: aAnswer, rms: decodeClipSummaryPeaks(aAnswer.rmsB64) })
      }
      const onError = (aError: unknown): void => {
        if (inflight.get(key) === aReloadKey) inflight.delete(key)
        if (isAudioApiRouteMissingError(aError) && !routeMissing.value) {
          routeMissing.value = true
          aOptions.onRouteMissing?.()
        }
        entries.set(key, { state: 'failed', reloadKey: aReloadKey })
      }
      ask()
      return entries.get(key)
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
