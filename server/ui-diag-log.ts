// IR6.1 (owner 2026-07-27): a sink for CLIENT-side diagnostics. The graphs blank on Save in two
// different ways — sometimes the whole track with an hourglass, sometimes just a fragment without
// one — and the sequence that distinguishes them happens faster than it can be watched. The client
// has no reachable console in the hosted WebView2 UI, so the trail has to land in a file the way
// fs-browser.log does; this module is that file's writer.
//
// PURE instrumentation: append-only, never throws into a request, no behaviour anywhere depends on
// it. Modelled on fs-browser-log.ts (same var/ directory, same swallow-everything write chain).
//
// GCY3.5 (gnauralcity, GCY-D26): the directory is the HOST's parameter (diagnostics-dir.ts) — MindWave
// passes its own server/var, the place the uitest readers of this trail look. The one thing that is
// NOT swallowed: writing with no directory configured throws (a host wiring bug, not an IO hiccup).
import { appendFile, rm } from "node:fs/promises"

import { diagnosticsLogTarget } from "./diagnostics-dir"

export const UI_DIAG_LOG_FILE_NAME = "ui-diag.log"

// A client batch is one POST; refuse an absurd one rather than growing the file without bound.
const MAX_LINES_PER_BATCH = 500
const MAX_LINE_CHARS = 2000

let writeChain: Promise<unknown> = Promise.resolve()

/** Append client lines verbatim (they carry their own timestamps, from the client's own clock). */
export const uiDiagAppend = (aLines: readonly string[]): number => {
  const lines = aLines
    .slice(0, MAX_LINES_PER_BATCH)
    .map((line) => line.slice(0, MAX_LINE_CHARS).replace(/[\r\n]+/g, " "))
  if (lines.length === 0) return 0
  const payload = `${lines.join("\n")}\n`
  const target = diagnosticsLogTarget(UI_DIAG_LOG_FILE_NAME)
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => target.ready)
    .then(() => appendFile(target.path, payload))
    .catch(() => undefined)
  return lines.length
}

/** Start a fresh trail — the client calls this once per session so one repro is one readable file. */
export const uiDiagReset = (): void => {
  const target = diagnosticsLogTarget(UI_DIAG_LOG_FILE_NAME)
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => target.ready)
    .then(() => rm(target.path, { force: true }))
    .catch(() => undefined)
}
