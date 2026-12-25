// gnauralcore-audit-fixes GAF4.4 (GAF-D13): очередь отправки следа ui-diag — одна на оба модуля (journal-diag.ts,
// resynth-diag.ts). Имена, выключатели и вид строк остаются у модулей; у каждого модуля своя очередь, то есть своя
// нумерация, свой идентификатор и своя строка начала сеанса.
//
// 2026-08-10, ЦЕНА УРОКА: разбор жалобы владельца опёрся на ОТСУТСТВИЕ строк («правку сделал не этот
// клиент — нет ни edit committed, ни journal queue, ни auto-write»), и вывод оказался неверным:
// второго клиента не было. Отсутствие строки в этом следе не значило ничего, потому что доставка
// была необязательной — POST с keepalive под нагрузкой (рендеры по 4–7 с, конкурирующие запросы
// сохранения) отклоняется браузером по квоте, а ошибка глоталась в .catch. Терялся при этом ровно
// самый интересный пакет: строки одного жеста укладываются в один такт дебаунса.
//
// Теперь молчание нельзя перепутать с потерей:
//  * у каждой строки СКВОЗНОЙ номер — дыра в нумерации видна в файле сразу;
//  * пакет, который не доехал, возвращается в буфер и уходит следующей попыткой (уже без keepalive);
//  * у сессии есть свой идентификатор — две вкладки/два окна различаются без гадания.
//
// Диагностика ничего не меняет в приложении и никогда в него не бросает.
const ENDPOINT = '/api/ui-diag'
// One POST per batch: a Save produces a burst of events across many components; one request per line
// would itself perturb what is being measured.
const FLUSH_DEBOUNCE_MS = 250

const clock = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export interface DiagQueue {
  /** Начало следующей строки — «#00012/ab3f    1234ms»: сквозной номер, сеанс, время от загрузки модуля. */
  readonly nextHead: () => string
  /** Поставить строку в очередь; пачка уходит через четверть секунды. */
  readonly push: (aLine: string) => void
}

/** `aSession` — чем подписана строка начала сеанса («===== UI session start … =====»). */
export function createDiagQueue(aSession: string): DiagQueue {
  const t0 = clock()
  const instance = `${Date.now().toString(36).slice(-4)}`
  let buffer: string[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  // The trail is NOT truncated per session (JF7.5 round 2): the reopen is exactly the moment worth reading, and
  // clearing the file there erased the run that led to it. A banner separates runs; the file is cleared by hand
  // between investigations.
  let bannerPending = true
  let lineSeq = 0
  let sending = false

  function scheduleFlush(): void {
    if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
  }
  function flush(): void {
    flushTimer = null
    if (buffer.length === 0 || sending) return
    const lines = buffer
    buffer = []
    sending = true
    const retry = (): void => {
      // Порядок сохраняем: неотправленное возвращается ПЕРЕД тем, что накопилось за время попытки.
      buffer = [...lines, ...buffer]
      sending = false
      scheduleFlush()
    }
    const settle = (aRes: Response): void => {
      sending = false
      if (!aRes.ok) retry()
    }
    const post = (aKeepalive: boolean): Promise<Response> =>
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lines }),
        ...(aKeepalive ? { keepalive: true } : {}), // последние строки сессии должны пережить закрытие окна
      })
    try {
      void post(true)
        .then(settle)
        .catch(() => {
          // keepalive-квота исчерпана или запрос отклонён — повторяем обычным запросом
          void post(false).then(settle).catch(retry)
        })
    } catch {
      retry()
    }
  }

  return {
    nextHead: () => {
      if (bannerPending) {
        bannerPending = false
        buffer.push(`\n===== ${aSession} start ${new Date().toISOString()} instance=${instance} =====`)
      }
      return `#${(lineSeq++).toString().padStart(5, '0')}/${instance} ${(clock() - t0).toFixed(0).padStart(7)}ms`
    },
    push: (aLine) => {
      buffer.push(aLine)
      scheduleFlush()
    },
  }
}
