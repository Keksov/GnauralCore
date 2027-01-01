// gnauralcity-release GRL2.4: which logs of the component have a limit. The writer itself — HostKitCore/server/log-file.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { appendToLog, LOG_LIMIT_BYTES } from "../../HostKitCore/server/log-file"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import { FS_LOG_FILE_NAME, fsLog } from "./fs-browser-log"
import { configureUiDiag, uiDiagAppend, UI_DIAG_LOG_FILE_NAME } from "./ui-diag-log"

const OLD_LINE = `${"x".repeat(99)}\n`
const OLD_BYTES = Math.ceil((2 * LOG_LIMIT_BYTES) / OLD_LINE.length) * OLD_LINE.length

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "grl24-logs-"))
  configureDiagnosticsDir(dir)
})
afterAll(() => {
  configureUiDiag("always")
  rmSync(dir, { recursive: true, force: true })
})

/** A log of twice the limit after `aWrite` added the line `marker`. */
const logAfter = async (aName: string, aWrite: () => void): Promise<Buffer> => {
  const path = join(dir, aName)
  writeFileSync(path, OLD_LINE.repeat(OLD_BYTES / OLD_LINE.length))
  aWrite()
  await appendToLog(path, "", null) // the same queue: done only after the line above
  const log = readFileSync(path)
  expect(log.subarray(-200).toString()).toContain("marker\n")
  return log
}

test("the file browser's log and the trail on request have the limit, a workspace's trail has none", async () => {
  expect((await logAfter(FS_LOG_FILE_NAME, () => { fsLog("marker") })).length).toBeLessThanOrEqual(LOG_LIMIT_BYTES)

  configureUiDiag({ recording: true })
  expect((await logAfter(UI_DIAG_LOG_FILE_NAME, () => { uiDiagAppend(["marker"]) })).length).toBeLessThanOrEqual(LOG_LIMIT_BYTES)

  configureUiDiag("always")
  expect((await logAfter(UI_DIAG_LOG_FILE_NAME, () => { uiDiagAppend(["marker"]) })).length).toBe(OLD_BYTES + "marker\n".length)
})
