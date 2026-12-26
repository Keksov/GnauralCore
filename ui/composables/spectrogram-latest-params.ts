// spectrum-lost-change SLC1.1 (F-0178, QA-I128): график спектра приходит к последним выбранным параметрам анализа.
//
// Смену параметров нельзя отправить, пока прежний запрос графика (открытие файла или смена) не отвечен. Раньше такая
// смена просто пропадала: в «Параметрах» стояло новое значение, а график оставался посчитан с прежним. Здесь график
// помнит, с какими параметрами ушёл его последний запрос, и после каждого ответа сверяет их с выбранными (SLC-D2).
//
//   * Сверяется ОТПРАВЛЕННОЕ, а не ответ (SLC-D4): сервер вправе вернуть не то, что просили. На одно значение — одна
//     попытка, поэтому и отказанное само не повторяется.
//   * Отказ смены сверку не отменяет: новое значение — новая попытка (SLC-D5). Отказ открытия ничего не запускает.
//   * Открытие в полёте не прерывается (SLC-D6): ожидание — это рендер звука, а от параметров анализа он не зависит.
//   * Пока человек ведёт ползунок (дребезг не истёк), ответ смену не посылает — её пошлёт таймер, уже с последним
//     значением: каждая смена — полный пересчёт, промежуточные не нужны.

/** Склейка быстрых смен (движение ползунка) в одну отправку. */
export const PARAMS_DEBOUNCE_MS = 150

export interface LatestParamsHost<P> {
  /** Выбранные сейчас параметры; `undefined` — менять нечего. */
  wanted(): P | undefined
  /** Есть ли что пересчитывать: анализ открыт (или потерян отказом смены — тогда она откроет файл заново, SRR-D4). */
  changeable(): boolean
  /** Отправить смену; обещание сдержано — ответ пришёл, отклонено — смена отказана или перебита. */
  change(aParams: P): Promise<unknown>
  readonly debounceMs?: number
}

export interface LatestParams<P> {
  /**
   * Открытие файла — от закрытия прежнего анализа до ответа. `aRun` берёт параметры вызовом `aTake` в момент отправки
   * и отвечает, открыт ли файл. Новое открытие перебивает прежний запрос: сверку делает только последний.
   */
  open(aRun: (aTake: () => P | undefined) => Promise<boolean>): Promise<void>
  /** Выбранные параметры изменились. */
  touched(): void
  /** График снят: ни таймер, ни пришедший ответ больше ничего не отправляют. */
  dispose(): void
}

export function createLatestParams<P>(aHost: LatestParamsHost<P>): LatestParams<P> {
  const debounceMs = aHost.debounceMs ?? PARAMS_DEBOUNCE_MS
  const keyOf = (aParams: P | undefined): string => JSON.stringify(aParams ?? null)
  let requestSeq = 0 // последний запрос графика; ответ прежнего — уже не наш
  let waiting = false // последний запрос ещё не отвечен
  let sentKey: string | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  /** Довести график до выбранных параметров, если сейчас это возможно. Иначе сюда вернёт ответ или таймер. */
  function catchUp(): void {
    if (disposed || waiting || timer !== null || !aHost.changeable()) return
    const params = aHost.wanted()
    if (params === undefined || keyOf(params) === sentKey) return
    void sendChange(params)
  }

  async function sendChange(aParams: P): Promise<void> {
    const mySeq = ++requestSeq
    waiting = true
    sentKey = keyOf(aParams)
    try {
      await aHost.change(aParams)
    } catch {
      // Причину показывает сам график (spec.error); новое значение в ожидании — новая попытка.
    }
    if (mySeq !== requestSeq) return
    waiting = false
    catchUp()
  }

  return {
    async open(aRun) {
      const mySeq = ++requestSeq
      waiting = true
      let opened = false
      try {
        opened = await aRun(() => {
          const params = aHost.wanted()
          if (mySeq === requestSeq) sentKey = keyOf(params)
          return params
        })
      } finally {
        if (mySeq === requestSeq) waiting = false
      }
      if (mySeq === requestSeq && opened) catchUp()
    },
    touched() {
      if (disposed) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        catchUp()
      }, debounceMs)
    },
    dispose() {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}
