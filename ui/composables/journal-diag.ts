// JF7.5 (owner, 2026-08-02: «Давай протоколировать мои действия в UI и события в бекэнде»).
//
// The journal keeps losing its state across a restart, and every round of guessing has cost a day.
// The sequence that matters — an edit, the debounced file write, the reload it triggers, WHICH
// buildModel branch that reload takes, what the journal sync queues, and what the server actually
// stores — happens in under a second and spans two processes. This traces all of it into ONE file,
// `MindWaveCore/server/var/ui-diag.log`, the same sink the resynth trail uses (the hosted WebView2
// UI has no reachable console — see AGENTS.md).
//
// PURE instrumentation: never changes behaviour, never throws into the app.
//
// OFF — the journal questions are closed (owner accepted JF7.8…JF7.11 live on 2026-08-03). The call
// sites STAY: flip this to true, and its server twin JOURNAL_SRV_DIAG_ENABLED in
// MindWaveCore/server/server.ts, to get the whole trail back in one move. It earned its keep twice —
// it answered «журнал пуст после перезапуска» and «старые параметры вместо файла» in one run each,
// after days of reasoning from code had produced only partial diagnoses.
// Same discipline as RESYNTH_DIAG_ENABLED and PERF_LOG_ENABLED: a live probe costs real time.
//
// ON again 2026-08-04 (JF8.1): the graphs redraw twice after a point move and show the PREVIOUS
// state, and the owner suspects the write-through save (JF-D2). That is this trail's half of the
// question — WHEN the debounced write fires, what mtime the file got, and which buildModel branch
// the reload took — read together with the resynth trail in the same file.
//
// OFF again 2026-08-04, same day (owner accepted JF8.2…JF8.4). Its half of that round was the
// alibi: every edit committed once, wrote once, and reloaded twice (ours, then the file watcher
// answering it) — which is what ruled the write-through path OUT and moved the search to the render
// side, where all three causes turned out to be.
//
// ON again 2026-08-05 (QA finding F-0003), and this round it carries a TRIPWIRE. The owner dragged a
// point across its neighbours, rewound the journal and came back; the graph filled with garbage and
// the first rollback did not move it. The written file proves what the model held: voice 0 of
// ForestMeditation.gnaural ended with 75 points — TWO complete, DIFFERENT states of the same voice
// concatenated, unsorted (see docs/qa/findings.json F-0003). Reading code has not named the gesture
// that concatenates them, so the trail now logs the drag lifecycle, the crossover re-index, the
// rollback, the checkout and the merge — and `journalTripwire` scans the schedule after every
// committed gesture, so the log names the ONE gesture that broke the ordering instead of leaving 500
// lines to read backwards.
//
// OFF again 2026-08-05 (JPI5.1), same day. Оно окупилось трижды: назвало пары drag BEGIN/END, на
// которых подтвердилась осиротевшая транзакция (JPI4.1); показало размер дельты checkout; и вместе с
// сохранённым журналом владельца дало первопричину. Замки, оставшиеся после него, следа НЕ требуют:
// оракул QA-I14 читает файл, а scenario-interrupted-drag сверяет пары только когда трасса включена.
// OFF again 2026-08-05 (JPI7.2): владелец перепроверил обе жалобы живьём — «всё работает правильно».
// След за день окупился трижды и назвал две первопричины подряд; обратный флип — одна строка здесь
// и одна в server.ts. Замки его не требуют.
// ON again 2026-08-08 (F-0010, forest-run): «Применить» в меню строки журнала на КОРПУСЕ (журнал
// 80+ записей) молча не откатывает — 3 прогона T-08 из 3, без тостов и ошибок, а те же жесты в
// изоляции работают всегда. Чтение кода даёт правдоподобную причину (сброс выбранной цели
// сторонним обновлением списка), но правдоподобная причина — не причина: след ниже называет, что
// именно произошло между кликом по строке и кликом по пункту.
//
// ON again 2026-08-10 (вечер): владелец — «после изменения параметров у второй точки подряд, кажется,
// происходит полная перерисовка спектра». В логе его сессии 12 строк «buildModel: FULL REBUILD»
// на 14 правок, но строк самой автозаписи нет ни одной — след нужно вернуть, чтобы увидеть
// порядок: кто пишет файл, какая перезагрузка приходит и почему дамп отстаёт от модели.
// (Раунд 2026-08-10, закрытый приёмками П1/П4-бис, описан ниже — он окупился дважды.)
// OFF-заметка того раунда: Он назвал механизм F-0010 тремя строками
// подряд (row selected -> RESET idsSame=TRUE -> applyRollback target=null) и сопровождал разбор
// F-0013/F-0014 — потерю журнала при удалении проекта и закрытие, не дожидавшееся записи. Обе
// починки приняты владельцем живьём («П4-бис. Проверил. Принял.»), замки — T-19, T-22 и юниты
// version-log-store — следа не требуют. Вернуть: одна строка здесь плюс пересборка UI.
//
// ОСТАЁТСЯ ВКЛЮЧЁННЫМ БЕССРОЧНО — решение владельца 2026-08-13: «Лог не выключай, пусть работает,
// всегда может пригодиться». Это отменяет прежнюю дисциплину «включили под раунд — выключили после»
// именно для ЭТОГО следа (RESYNTH_DIAG и PERF_LOG живут по-старому). Основание за него говорит само:
// раунд 11-13 августа он назвал первопричины четырежды подряд — F-0019 (корень журнала в мёртвом
// пространстве id), F-0021 (свойства расписания во внешнем приёме), F-0022 (совпадение содержимого,
// прочитанное как позиция курсора) и F-0025 (очередь записи, вставшая навсегда на зависшем запросе);
// последнюю без него нашли бы не скоро — она молчит по построению. 13 августа он же за десять минут
// снял подозрение на дефект с живой сессии владельца: по следу было видно, что подмены файла не
// было вовсе. Цена известна и принята: пакетный POST раз в 250 мс и рост server/var/ui-diag.log.
// Выключать — только по новому слову владельца.
//
// 2026-08-20, владелец: «в режиме DEV его нужно всегда включать автоматически». Ручной выключатель
// ниже остаётся тем, чем был (прод/AppCore, сборка `quasar build`), а под `quasar dev` след горит
// БЕЗУСЛОВНО — будущий флип выключателя в false больше не гасит след разработчику. Серверная
// половина живёт по тому же правилу через HK_DEV (server.ts хоста), потому что след бесполезен
// половинами; правило записано в AGENTS.md.
const JOURNAL_DIAG_MANUAL = true
// import.meta.env.DEV подставляет Vite (true под `quasar dev`, false в сборке). Типов `vite/client`
// в проекте нет — tsconfig несёт только @quasar/app-vite, — а тянуть их ради одного флага значит
// менять типизацию всего UI; читаем через узкий локальный тип. Под `bun test` поля нет вовсе, и
// выражение честно падает на ручной выключатель: юниты видят ровно то же, что и раньше.
const viteEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env
export const JOURNAL_DIAG_ENABLED = viteEnv?.DEV === true || JOURNAL_DIAG_MANUAL

const TAG = '[journal]'
const ENDPOINT = '/api/ui-diag'
const FLUSH_DEBOUNCE_MS = 250

const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0

let buffer: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
// JF7.5 round 2: the trail must NOT be truncated per session. The first run of this probe reset the
// file when the app reopened — and the reopen is exactly the moment the journal is refused, so the
// editing session that produced the broken chain was erased before it could be read. A banner
// separates runs instead; the file is cleared by hand between investigations.
let bannerPending = true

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
    // Порядок сохраняем: неотправленное возвращается ПЕРЕД тем, что накопилось за время попытки.
    buffer = [...lines, ...buffer]
    sending = false
    if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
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
      .then((aRes) => {
        sending = false
        if (!aRes.ok) retry()
      })
      .catch(() => {
        // keepalive-квота исчерпана или запрос отклонён — повторяем обычным запросом
        void post(false)
          .then((aRes) => {
            sending = false
            if (!aRes.ok) retry()
          })
          .catch(retry)
      })
  } catch {
    retry() // диагностика никогда не бросает в приложение
  }
}

/**
 * One traced event. `aWhat` is the step («edit», «auto-write fires», «buildModel: full rebuild»),
 * `aFields` the numbers that make two runs distinguishable (step ids, cursors, signature offsets).
 */
export function journalDiag(aWhat: string, aFields?: Record<string, string | number | boolean | null>): void {
  if (!JOURNAL_DIAG_ENABLED) return
  if (bannerPending) {
    bannerPending = false
    buffer.push(`\n===== UI session start ${new Date().toISOString()} instance=${INSTANCE} =====`)
  }
  const parts = aFields === undefined
    ? ''
    : ' ' + Object.entries(aFields).map(([k, v]) => `${k}=${String(v)}`).join(' ')
  const line = `#${(lineSeq++).toString().padStart(5, '0')}/${INSTANCE} ${now().toFixed(0).padStart(7)}ms ${TAG} ${aWhat}${parts}`
  // eslint-disable-next-line no-console
  console.info(line)
  buffer.push(line)
  if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
}

/** The shape the tripwire needs — structural, so it stays independent of the model's own types. */
interface TripwireSchedule {
  readonly voices: readonly { readonly id: number; readonly points: readonly { readonly timeSec: number }[] }[]
}

// F-0003: what the corrupted file proved is not «a wrong value» but a BROKEN ARRAY — a voice whose
// points stopped being ordered by time, because two states of it got concatenated. That is checkable
// in O(points) and it is the invariant the whole editor rests on: the table addresses rows by
// position, the XML writer emits durations as `next.timeSec - this.timeSec` (a backwards pair writes
// a NEGATIVE duration into the file), and the graph draws the array in order. Fires ONCE per model
// per session — the point is to name the gesture that did it, not to flood the trail afterwards.
let tripwireFired = false

/** Reset the tripwire when a fresh model is built, so a reload can arm it again. */
export function resetJournalTripwire(): void {
  tripwireFired = false
}

/**
 * Scan `aSchedule` for a voice whose points are not strictly ordered by time, and log the first one
 * found together with `aAfter` — the gesture that had just been committed. Returns true when it
 * fires, so a caller may react; it never throws and never changes anything.
 */
export function journalTripwire(aSchedule: TripwireSchedule | null, aAfter: string): boolean {
  if (!JOURNAL_DIAG_ENABLED || tripwireFired || aSchedule === null) return false
  for (const voice of aSchedule.voices) {
    const pts = voice.points
    for (let i = 1; i < pts.length; i += 1) {
      if (pts[i]!.timeSec < pts[i - 1]!.timeSec) {
        tripwireFired = true
        journalDiag('*** TRIPWIRE: voice points out of order ***', {
          after: aAfter,
          voiceId: voice.id,
          points: pts.length,
          atIndex: i,
          prevTime: pts[i - 1]!.timeSec,
          time: pts[i]!.timeSec,
        })
        return true
      }
    }
  }
  return false
}

/** Where two signatures first differ, with a window of context — the «why did it rebuild» answer. */
export function sigDiff(a: string, b: string): string {
  if (a === b) return 'equal'
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1
  return `at ${i}: …${a.slice(Math.max(0, i - 40), i + 40)}… vs …${b.slice(Math.max(0, i - 40), i + 40)}…`
}
