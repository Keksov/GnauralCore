// IR6.1 (owner 2026-07-27): «не могу поймать последовательность, при которой волна и спектр гаснут и
// показывают часы, а при других действиях гаснет часть графика без часов и потом рисуется
// обновлённый фрагмент». The two behaviours differ only in WHICH of several reload paths ran, and
// they resolve faster than they can be watched. This traces every one of those paths with a
// timestamp and a component identity, mirrored to the console AND shipped to the server so the whole
// sequence can be read back from server/var/ui-diag.log instead of caught by eye.
//
// PURE instrumentation: it must never change behaviour and never throw into the app.
//
// Flip OFF once the investigation closes — same discipline as PERF_LOG_ENABLED, and for the same
// reason (see AGENTS.md «Perf diagnostics»): a live probe costs real time in daily use.
//
// OFF since 2026-07-28 (IR6.3): the two questions it was written for are answered and their findings
// are in the code and in MindWaveCore/docs/incremental-resynth/ — the first Save of a session going
// through a full rebuild was an insert misread as a length change (IR-D22), and the delay before the
// blur was the marking waiting for the server's answer (IR-D25). Flip back to true and reload to get
// the trail again; the /api/ui-diag sink stays wired.
//
// OFF again 2026-07-29 (IR9.3 accepted): the trail answered every question it was re-enabled for —
// the duplicated chunk synthesis, the background renders competing with the ranged ones, the broken
// chunk cache, and finally that a pink-noise schedule now takes the ranged path (0 declines).
// Flip to true and reload to get it back; the /api/ui-diag sink stays wired.
//
// ON again 2026-08-04 (journal-first JF8.1, owner: «если подвинуть точку на графике… 1. только что
// сделанное обновление не отображается… 2. сначала перерисовывается нужный фрагмент, а потом
// появляются песочные часы и перерисовывается весь график целиком. Есть подозрение, что на это
// повлиял наш новый способ сохранять сразу в файл»). This is the SAME shape the trail was written
// for (IR6.1), on a path that has since grown a new joint: write-through (JF-D2) means an edit now
// reaches the disk on its own, and the server's file watcher answers OUR OWN write with a second
// reload. Which of the two waves each redraw belongs to, and which file content each render was fed,
// cannot be seen by eye — hence the trail, extended for this round with the reload SOURCE (post-save
// vs watcher), the hourglass transition, and the render input identity on the server.
//
// OFF again 2026-08-04 (owner accepted JF8.2…JF8.4 live: «похоже, что работает правильно»). It
// earned its keep three times in one sitting, and each answer came from a line rather than from
// reasoning: «declined: voice 0: settings outside the entries changed» named <entrycount>;
// «refetch plan=3 fetch=1 stale=1 … cached=5» named the off-screen tile holding the blur; and the
// absence of any change in the tiles pointed at the session's own tile cache. The call sites stay —
// flip this to true, and its twin JOURNAL_DIAG_ENABLED plus the server's JOURNAL_SRV_DIAG_ENABLED,
// to get the whole trail back in one move. The server-side lines (session, patch, source acquire)
// are always on and cost one line per open/patch, not per tile.
//
// ON again 2026-08-07 (forest-run FR2.1, owner: «нужно запротоколировать запросы на пересчёт
// спектрограммы, у меня есть ощущение, что в каких-то ситуациях, происходит ложный запрос на
// полный пересчёт»). Fourth round, same shape as JF8.1. Stays ON past the corpus runs until the
// owner's suspicion is closed: the false full may fire in HIS live sessions, and the trail is how
// it gets named (FR-D4, MindWaveCore/docs/forest-run/).
//
// OFF again 2026-08-10: подозрение закрыто. След назвал класс (F-0009: правка описания, названия,
// автора, повторов и цвета/имени НЕ-PCM голоса двигала отпечаток рендера и роняла все тайлы),
// починка принята владельцем живьём («П1. Проверил. Принял.»). Замки на правило — юниты
// gnaural-audible-scope / gnaural-changed-range / schedule-audible-parts, следа они не требуют.
// Вернуть — одна строка здесь и пересборка UI.
//
// ON коротко 2026-08-10 (вечер, разбор жалобы «полная перерисовка спектра после второй точки
// подряд») — и СРАЗУ обратно OFF. Прогон дал ответ (наблюдающее окно после чужой правки идёт
// инкрементальным путём: «edit hint windows=1», preparing=0 — часов там нет), но стоил дорого:
// первый POST этого следа ОБНУЛЯЛ ui-diag.log и уничтожил запись живой сессии владельца, ради
// которой всё и затевалось. Обнуление убрано ниже — теперь, как у журнального следа, ставится
// баннер, а файл чистится руками между расследованиями.
//
// ON 2026-08-10 (поздний вечер) на одну сессию владельца — и OFF, потому что он ответил на вопрос
// за один прогон. Строка «tiles marked stale marked=0 cached=4 -> loading tiles=0 -> open tiles=0
// preparing=1» на ВТОРОЙ правке подряд, против «close KEEPING frame tiles=4 -> open tiles=4
// preparing=0» на первой, назвала F-0016 целиком: оптимистичная разметка стирала кадр, который
// keepFrame берёг, пока повторное открытие было в полёте. Замок — T-23, следа он не требует.
//
// ON снова 2026-08-10 (раунд 2 F-0016) — и OFF в тот же вечер: владелец проверил живьём,
// «Спектрограмма работает правильно». За два включения след окупился дважды: назвал сам механизм
// («close KEEPING frame tiles=4 -> open tiles=4 preparing=0» против «marked=0 -> tiles=0 ->
// preparing=1») и показал, что первая починка закрыла лишь один вход из нескольких. Замок T-23
// следа не требует. Вернуть — одна строка здесь и пересборка UI.
export const RESYNTH_DIAG_ENABLED = false

const TAG = '[resynth]'
const ENDPOINT = '/api/ui-diag'
// One POST per batch; a Save produces a burst of events across many components, so coalesce them
// into a single request instead of one per line (which would itself perturb what is being measured).
const FLUSH_DEBOUNCE_MS = 250

const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0

let buffer: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
// 2026-08-10: РАНЬШЕ первый POST сессии обнулял ui-diag.log — и это уничтожило запись живой сессии
// владельца, ради разбора которой след и включали (журнальные строки лежали в том же файле). Теперь
// сессии разделяет баннер, ровно как в journal-diag.ts; файл чистят руками между расследованиями.
let bannerPending = true

// Та же дисциплина, что в journal-diag.ts (и по той же цене — см. заметку там): сквозной номер у
// каждой строки, идентификатор сессии и ВОЗВРАТ непринятого пакета в буфер. Иначе «строки нет»
// нельзя отличить от «строка потерялась», а под нагрузкой теряется ровно самый интересный пакет.
const INSTANCE = `${Date.now().toString(36).slice(-4)}`
let lineSeq = 0
let sending = false

function flush(): void {
  flushTimer = null
  if (buffer.length === 0 || sending) return
  const lines = buffer
  buffer = []
  sending = true
  const retry = (): void => {
    buffer = [...lines, ...buffer]
    sending = false
    if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
  }
  const post = (aKeepalive: boolean): Promise<Response> =>
    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines }),
      ...(aKeepalive ? { keepalive: true } : {}),
    })
  try {
    void post(true)
      .then((aRes) => {
        sending = false
        if (!aRes.ok) retry()
      })
      .catch(() => {
        void post(false)
          .then((aRes) => {
            sending = false
            if (!aRes.ok) retry()
          })
          .catch(retry)
      })
  } catch {
    retry() // diagnostics must never throw into the app
  }
}

/**
 * One traced event. `aWho` identifies the component INSTANCE (e.g. "spectrum lane#3"), `aWhat` the
 * step ("close keepFrame", "opened"), `aFields` whatever numbers make the two behaviours
 * distinguishable — above all `tiles` and `preparing`, since "hourglass" IS preparing=1 and that in
 * turn is "busy with nothing on screen".
 */
export function resynthDiag(
  aWho: string,
  aWhat: string,
  aFields?: Readonly<Record<string, number | string | boolean | null | undefined>>,
): void {
  if (!RESYNTH_DIAG_ENABLED) return
  if (bannerPending) {
    bannerPending = false
    buffer.push(`\n===== resynth session start ${new Date().toISOString()} instance=${INSTANCE} =====`)
  }
  const ctx =
    aFields === undefined
      ? ''
      : ' ' +
        Object.entries(aFields)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `${k}=${typeof v === 'boolean' ? (v ? 1 : 0) : v}`)
          .join(' ')
  const line = `#${(lineSeq++).toString().padStart(5, '0')}/${INSTANCE} ${now().toFixed(0).padStart(7)}ms ${aWho} | ${aWhat}${ctx}`
  try {
    console.info(`${TAG} ${line}`)
  } catch {
    // ignore
  }
  buffer.push(line)
  if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
}

/** A visible separator so one repro (one Save) is one readable block in the log. */
export function resynthDiagMark(aLabel: string): void {
  if (!RESYNTH_DIAG_ENABLED) return
  resynthDiag('---', aLabel)
}

// Per-instance labels: the same component is mounted many times (a lane each, L/R, the minimap), and
// a trace that cannot tell them apart cannot explain why ONE of them blanked.
let instanceSeq = 0
export const nextDiagId = (aKind: string): string => `${aKind}#${++instanceSeq}`
