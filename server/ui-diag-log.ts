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
//
// GRL2.4 (gnauralcity-release): a workspace writes the whole trail, always and without a limit — the uitest readers
// keep offsets in the file, and an investigation goes back weeks. In an installed package the trail is written on
// request only (the Audio page's menu, `PUT /api/ui-diag`) and has the limit of every other log. The page sends its
// lines in any case: whether they are kept is decided here, for all windows at once.
import { appendToLog, clearLog, LOG_LIMIT_BYTES } from "../../HostKitCore/server/log-file"
import { diagnosticsLogPath } from "./diagnostics-dir"
import type { DetailedTrailState } from "./protocol"

export const UI_DIAG_LOG_FILE_NAME = "ui-diag.log"

// A client batch is one POST; refuse an absurd one rather than growing the file without bound.
const MAX_LINES_PER_BATCH = 500
const MAX_LINE_CHARS = 2000

let onRequest = false
let recording = true

/** A workspace — always recording; on request — as last chosen. Called once, when the module is created. */
export const configureUiDiag = (aTrail: "always" | { readonly recording: boolean }): void => {
  onRequest = aTrail !== "always"
  recording = aTrail === "always" || aTrail.recording
}

export const uiDiagState = (): DetailedTrailState => ({ onRequest, recording, path: diagnosticsLogPath(UI_DIAG_LOG_FILE_NAME) })

export const setUiDiagRecording = (aRecording: boolean): void => {
  recording = aRecording
}

/** Append client lines verbatim (they carry their own timestamps, from the client's own clock); how many were kept. */
export const uiDiagAppend = (aLines: readonly string[]): number => {
  if (!recording) return 0
  const lines = aLines
    .slice(0, MAX_LINES_PER_BATCH)
    .map((line) => line.slice(0, MAX_LINE_CHARS).replace(/[\r\n]+/g, " "))
  if (lines.length === 0) return 0
  void appendToLog(diagnosticsLogPath(UI_DIAG_LOG_FILE_NAME), `${lines.join("\n")}\n`, onRequest ? LOG_LIMIT_BYTES : null)
  return lines.length
}

/** Start a fresh trail — the client calls this once per session so one repro is one readable file. */
export const uiDiagReset = (): void => {
  void clearLog(diagnosticsLogPath(UI_DIAG_LOG_FILE_NAME))
}
