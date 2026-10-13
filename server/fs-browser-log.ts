// FB-diag (2026-07-22): observability for the file-browse subsystem. Both the loopback fs server
// (fs-browser-server.ts) and the local provider (fs-browser-local.ts) were completely silent, so the
// intermittent "opening a folder sticks on the hourglass forever" bug left NOTHING in any log — the
// hang is a single slow/blocking stat() with no timeout, and nothing ever threw. This module gives a
// durable, human-readable trail in var/fs-browser.log (gitignored, like the other runtime logs) plus
// a stdout mirror. It is PURE instrumentation: no behavior change, never throws into a request.
import { appendFile } from "node:fs/promises"

import { diagnosticsLogTarget } from "./diagnostics-dir"

// GCY3.5 (gnauralcity, GCY-D26): the directory is the HOST's parameter (diagnostics-dir.ts) — MindWave
// passes its own server/var, where this log lived before the move (beside the log database). Writing
// with no directory configured throws: a host wiring bug, not an IO hiccup, so it is not swallowed.
export const FS_LOG_FILE_NAME = "fs-browser.log"

// A request/stat that has not finished within this budget is "slow" — the watchdogs start naming it.
// Tuned well below the multi-second stalls we care about, well above a healthy local listing (~ms).
export const FS_SLOW_MS = 5000

// Serialize appends so concurrent requests can't interleave a half-written line. Every IO failure is
// swallowed — diagnostics must never break (or slow) a request. The one-time mkdir is the directory's
// own (diagnostics-dir.ts, at configure time); each append waits for it.
let writeChain: Promise<unknown> = Promise.resolve()

const stamp = (): string => new Date().toISOString()

// One log line, mirrored to stdout (the dev console) and appended to the file. fs listings are
// user-paced, not high-frequency, so mirroring everything is cheap and keeps the console useful too.
export const fsLog = (aMessage: string): void => {
  const target = diagnosticsLogTarget(FS_LOG_FILE_NAME)
  const line = `${stamp()} ${aMessage}`
  try {
    console.log(`[fs-browser] ${aMessage}`)
  } catch {
    // console can throw on a torn-down stream during shutdown; ignore.
  }
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => target.ready)
    .then(() => appendFile(target.path, `${line}\n`))
    .catch(() => undefined)
}
