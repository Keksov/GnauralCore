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
export const JOURNAL_DIAG_ENABLED = false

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

function flush(): void {
  flushTimer = null
  if (buffer.length === 0) return
  const lines = buffer
  buffer = []
  try {
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines }),
      keepalive: true, // the last lines of a session must survive the window closing
    }).catch(() => undefined)
  } catch {
    // diagnostics must never throw into the app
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
    buffer.push(`\n===== UI session start ${new Date().toISOString()} =====`)
  }
  const parts = aFields === undefined
    ? ''
    : ' ' + Object.entries(aFields).map(([k, v]) => `${k}=${String(v)}`).join(' ')
  const line = `${now().toFixed(0).padStart(7)}ms ${TAG} ${aWhat}${parts}`
  // eslint-disable-next-line no-console
  console.info(line)
  buffer.push(line)
  if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS)
}

/** Where two signatures first differ, with a window of context — the «why did it rebuild» answer. */
export function sigDiff(a: string, b: string): string {
  if (a === b) return 'equal'
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1
  return `at ${i}: …${a.slice(Math.max(0, i - 40), i + 40)}… vs …${b.slice(Math.max(0, i - 40), i + 40)}…`
}
