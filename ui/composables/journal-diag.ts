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
// Flip OFF once the journal questions close — same discipline as RESYNTH_DIAG_ENABLED and
// PERF_LOG_ENABLED: a live probe costs real time in daily use.
export const JOURNAL_DIAG_ENABLED = true

const TAG = '[journal]'
const ENDPOINT = '/api/ui-diag'
const FLUSH_DEBOUNCE_MS = 250

const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0

let buffer: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let resetPending = true // the first POST of a session truncates the file

function flush(): void {
  flushTimer = null
  if (buffer.length === 0 && !resetPending) return
  const lines = buffer
  buffer = []
  const reset = resetPending
  resetPending = false
  try {
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines, ...(reset ? { reset: true } : {}) }),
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
