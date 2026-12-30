// engine-pcm-memory EPM2.1 (EPM-D6, F-0139): the render process's last stdout line goes into the single render
// pass's trace — `render завершён … peakPrivateMB=… pcm=mapped:N,copied:K,skipped:M`. Without Gnaural.exe:
// the parser on the engine's literal output, and the pass with a stand-in render.
//
// Why: the peak a process reports about itself is the only exact measure of a render's memory (a poll
// from outside misses short processes — F-0139 triage), and the pcm counts say whether WAVs were mapped
// or skipped. A render that says nothing (an exe older than EPM1.1, an assembly without a process, a
// killed one) must still finish, with the same line minus the fields; a failure keeps its own text.

import { describe, expect, test } from "bun:test"

import {
  RenderAbortedError,
  createRenderPass,
  formatRenderStatsFields,
  parseRenderStats,
  type RenderStats,
} from "./render-pass"

/** Exactly what GnauralApp prints for a --range render (CRLF: the engine writes through the Windows RTL). */
const ENGINE_STDOUT =
  "Loading: C:\\p\\ForestMeditation.gnaural\r\n" +
  "  PCM mapped: C:\\p\\00Nature.wav (1234567 samples, 27s)\r\n" +
  "  PCM skipped (muted): C:\\p\\01Nature.wav\r\n" +
  "Rendering range to audio file: C:\\c\\x.wav\r\n" +
  "Range: firstFrame=44176 frameCount=4970400\r\n" +
  "Render stats: peakPrivateBytes=47394816 pcm=mapped:1,copied:0,skipped:29\r\n" +
  "Done. C:\\c\\x.wav\r\n"

describe("EPM2.1: the engine's Render stats line", () => {
  test("parsed from the whole stdout (CRLF), formatted for the trace in MB with one decimal", () => {
    const stats = parseRenderStats(ENGINE_STDOUT)
    expect(stats).toEqual({ peakPrivateBytes: 47394816, pcmMapped: 1, pcmCopied: 0, pcmSkipped: 29 })
    expect(formatRenderStatsFields(stats as RenderStats)).toBe("peakPrivateMB=45.2 pcm=mapped:1,copied:0,skipped:29")
  })

  test("no line (an exe older than EPM1.1, a refused render) — null; -1 (the OS did not say) — counts only", () => {
    expect(parseRenderStats(ENGINE_STDOUT.replace(/^Render stats:.*\r\n/m, ""))).toBeNull()
    expect(parseRenderStats("")).toBeNull()
    const unknownPeak = parseRenderStats("Render stats: peakPrivateBytes=-1 pcm=mapped:0,copied:2,skipped:0\n")
    expect(unknownPeak).toEqual({ peakPrivateBytes: null, pcmMapped: 0, pcmCopied: 2, pcmSkipped: 0 })
    expect(formatRenderStatsFields(unknownPeak as RenderStats)).toBe("pcm=mapped:0,copied:2,skipped:0")
    // Only a whole line counts: a quotation inside another line is not the engine's report.
    expect(parseRenderStats("  WARNING: x Render stats: peakPrivateBytes=1 pcm=mapped:0,copied:0,skipped:0\n")).toBeNull()
  })
})

const rig = () => {
  const lines: string[] = []
  const pass = createRenderPass({
    diag: (aLine) => lines.push(aLine),
    lowerDelayMs: 0,
    setPriority: () => undefined,
    killTree: async () => undefined,
    removeFile: async () => undefined,
    now: () => 1000,
  })
  return { pass, lines }
}

const STATS: RenderStats = { peakPrivateBytes: 47394816, pcmMapped: 30, pcmCopied: 0, pcmSkipped: 0 }

describe("EPM2.1: the pass writes the end of a render into its trace", () => {
  test("a render that reported its stats: «render завершён» with peakPrivateMB and pcm counts", async () => {
    const { pass, lines } = rig()
    await pass.renderOnce("C:/cache/a.wav", { demand: { kind: "player" }, label: "a.gnaural" }, async (aJob) => {
      aJob.onSpawn(101)
      aJob.reportStats(STATS)
    })
    expect(lines).toContain("render завершён файл=a.gnaural pid=101 ms=0 peakPrivateMB=45.2 pcm=mapped:30,copied:0,skipped:0")
  })

  test("a render that said nothing still finishes, with the same line minus the fields", async () => {
    const { pass, lines } = rig()
    const path = await pass.renderOnce("C:/cache/b.wav", { demand: { kind: "player" }, label: "b.gnaural" }, async (aJob) => {
      aJob.onSpawn(102)
    })
    expect(path).toBe("C:/cache/b.wav")
    expect(lines).toContain("render завершён файл=b.gnaural pid=102 ms=0")
  })

  test("a failed render keeps its own error for the waiter; the trace says «ошибка» with the first line of it", async () => {
    const { pass, lines } = rig()
    const failure = pass.renderOnce("C:/cache/c.wav", { demand: { kind: "player" }, label: "c.gnaural" }, async (aJob) => {
      aJob.onSpawn(103)
      throw new Error("gnaural render failed (exit 1): ERROR: schedule has no duration\nsecond line")
    })
    await expect(failure).rejects.toThrow("ERROR: schedule has no duration")
    expect(lines).toContain(
      "render ошибка файл=c.gnaural pid=103 ms=0 (gnaural render failed (exit 1): ERROR: schedule has no duration)",
    )
  })

  test("an aborted (abandoned) render writes no «завершён» line — its stats, if any, are not reported", async () => {
    const lines: string[] = []
    const pass = createRenderPass({
      diag: (aLine) => lines.push(aLine),
      setPriority: () => undefined,
      killTree: async () => undefined,
      removeFile: async () => undefined,
      maxAbandoned: 0,
    })
    const owner = "socket-1"
    pass.control.setFileState(owner, "f", "background")
    const gate: { open?: () => void } = {}
    const aborted = pass.renderOnce("C:/cache/d.wav", { demand: { kind: "tab", owner, fileKey: "f" }, label: "d.gnaural" }, async (aJob) => {
      aJob.onSpawn(104)
      await new Promise<void>((aResolve) => (gate.open = aResolve))
      aJob.reportStats(STATS)
      if (aJob.isAborted()) throw new RenderAbortedError("d.gnaural")
    })
    pass.control.setFileState(owner, "f", "closed") // abandoned, cap 0 -> aborted at once
    await expect(aborted).rejects.toBeInstanceOf(RenderAbortedError)
    gate.open?.()
    await new Promise((aResolve) => setTimeout(aResolve, 10))
    expect(lines.some((aLine) => aLine.startsWith("render ОБОРВАН"))).toBe(true)
    expect(lines.some((aLine) => aLine.startsWith("render завершён") || aLine.startsWith("render ошибка"))).toBe(false)
  })
})
