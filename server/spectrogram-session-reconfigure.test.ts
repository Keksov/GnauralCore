// spectrum-reconfigure-edit SRE1.2 (F-0108, QA-I85): a change of the analysis params after an edit shows
// the CURRENT audio, not the audio of the graph's first open.
//
// Measured in the triage (2026-10-27, real Gnaural.exe and worker): open (window 2048) -> edit a point ->
// reopen (the patch IR8.2 ran) -> `spectrogram:reconfigure` to 4096 -> the tile at 24-30 s equalled, byte
// for byte, a fresh analysis of the WAV from BEFORE the edit. The reconfigure closed the analysis and
// reopened `wavHandle.wavPath` — the full open's WAV — while the edit lived only in the worker's patched
// copy of the samples. Now (SRE-D2..D5) the reopen joins that copy by `samplesKey`, opened before the old
// analysis is closed; the analysis knows its current content address; a worker without the copy
// (restarted) gets the source's current state; the revision record moves to the new params' key.
//
// Two layers: stand-ins for the worker and the source (the order of commands, addresses, the fallback,
// the record), and the real stack (the picture itself; either executable absent: red, unless
// GNAURAL_EXE_LOCKS / SPECTRUMCORE_WORKER_LOCKS=skip, GCY-D34).

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { computeChangedRange, frameToSec } from "./gnaural-changed-range"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramWorkerManager, type WorkerResponse } from "./spectrogram-bridge"
import { spectrogramWorkerLocksEnabled } from "./spectrogram-worker-locks"
import { SpectrogramSession } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

/** Two binaural voices of six 8 s entries; `aEdits` sets voice 0's volume per entry index. */
const schedule = (aEdits: Readonly<Record<number, number>> = {}): string => {
  const durations = [8, 8, 8, 8, 8, 8]
  const entries = durations
    .map((duration, k) => {
      const volume = aEdits[k] ?? 0.5
      return (
        `<entry duration="${duration}" basefreq="${200 + k * 10}" beatfreq="${4 + k}"` +
        ` volume_left="${volume}" volume_right="${volume}"/>`
      )
    })
    .join("")
  const steady = durations
    .map(() => '<entry duration="8" basefreq="300" beatfreq="6" volume_left="0.4" volume_right="0.4"/>')
    .join("")
  const voice = (id: number, body: string): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${body}</entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>reconfigure-edit</title>' +
    "<loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
    "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0, entries) +
    voice(1, steady) +
    "</gnaural>"
  )
}

// ---------------------------------------------------------------------------------------------------
// (б) Stand-ins: the worker keeps copies the way the real one does since SWR3.1 + SRE1.1.

const RATE = 44100
const DURATION_SEC = 48

interface Acquired {
  readonly handle: SpectrogramWavHandle
  released: boolean
  /** How many times release() was called: the sound of two analyses is let go once (SRR-D5). */
  releases: number
}

const stack = () => {
  const dir = mkdtempSync(join(tmpdir(), "sre12-reconfigure-"))
  const schedulePath = join(dir, "plan.gnaural")
  writeFileSync(schedulePath, "")
  const state = { xml: schedule() }
  const hashOf = (aXml: string): string => `h${Bun.hash(aXml).toString(16)}`

  const commands: Record<string, unknown>[] = []
  const held = new Set<string>()
  const behaviour = {
    ignoresSamplesKey: false, // a worker built before SRE1.1
    refuses: null as string | null, // the error of every open-analysis
  }
  const worker = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      commands.push(aCommand)
      if (aCommand.cmd === "get-tile") {
        return { ok: true, frameStart: 0, frameCount: 1, binCount: 1, binsB64: "" } as WorkerResponse
      }
      if (aCommand.cmd === "open-analysis") {
        if (behaviour.refuses !== null) return { ok: false, error: behaviour.refuses } as WorkerResponse
        let samplesKey = `c:${String(aCommand.tileContentHash)}#0`
        if (aCommand.samplesKey !== undefined && !behaviour.ignoresSamplesKey) {
          samplesKey = String(aCommand.samplesKey)
          if (!held.has(samplesKey)) return { ok: false, error: `unknown samplesKey ${samplesKey}` } as WorkerResponse
        }
        held.add(samplesKey)
        const window = Number(aCommand.window)
        return {
          ok: true,
          sampleRate: RATE,
          windowSize: window,
          hopSize: 512,
          fftLength: window,
          zeroPaddingFactor: 1,
          binCount: window / 2 + 1,
          frameCount: Math.floor((DURATION_SEC * RATE - window) / 512) + 1,
          durationS: DURATION_SEC,
          channelCount: 1,
          data: "magnitude",
          fscale: "linear",
          scale: "db",
          startHz: 0,
          stopHz: 22050,
          mode: "mono",
          samplesKey,
        } as WorkerResponse
      }
      if (aCommand.cmd === "patch-analysis") {
        const samplesKey = `p:${String(aCommand.tileContentHash)}#0`
        held.add(samplesKey)
        return { ok: true, samplesKey } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }

  const acquired: Acquired[] = []
  const ranges: (readonly [number, number])[] = []
  const assemblies: { readonly contentHash: string; readonly previousWavPath: string; readonly chunks: number }[] = []
  const source = {
    peekRenderInput: async () => state.xml,
    gnauralContentHashFor: (aXml: string) => hashOf(aXml),
    acquire: async (): Promise<SpectrogramWavHandle> => {
      const xml = state.xml
      const entry: Acquired = {
        handle: {
          wavPath: join(dir, `full-${acquired.length}.wav`),
          fileKind: "gnaural",
          rendered: true,
          mtimeMs: 0,
          contentHash: hashOf(xml),
          renderInputXml: xml,
          release: async () => {
            entry.released = true
            entry.releases += 1
          },
        },
        released: false,
        releases: 0,
      }
      acquired.push(entry)
      return entry.handle
    },
    renderRangeToWav: async (_file: string, _solo: readonly number[], aStartSec: number, aEndSec: number, aOut: string) => {
      writeFileSync(aOut, Buffer.alloc(64, 1))
      ranges.push([aStartSec, aEndSec])
      return { firstFrame: Math.round(aStartSec * RATE), frameCount: Math.round((aEndSec - aStartSec) * RATE) }
    },
    registerWavAssembly: (aContentHash: string, aRecipe: { previousWavPath: string; chunks: readonly unknown[] }) => {
      assemblies.push({ contentHash: aContentHash, previousWavPath: aRecipe.previousWavPath, chunks: aRecipe.chunks.length })
    },
    dispose: async () => undefined,
  }

  const diag: string[] = []
  const session = new SpectrogramSession({
    resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
    audioSource: source as unknown as SpectrogramAudioSource,
    workerManager: worker as unknown as SpectrogramWorkerManager,
    ownsDependencies: false,
    chunkTempDir: join(dir, "chunk-temp"),
    diag: (aLine) => diag.push(aLine),
  })

  let seq = 0
  const open = async (aWindow: number): Promise<Extract<SpectrogramServerMessage, { type: "spectrogram:opened" }>> => {
    const reply = await session.handle({ type: "spectrogram:open", requestId: `o${(seq += 1)}`, window: aWindow, hop: 512 })
    if (reply.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(reply)}`)
    return reply
  }
  const reconfigure = async (aAnalysisId: string, aWindow: number) => {
    const reply = await session.handle({
      type: "spectrogram:reconfigure",
      requestId: `r${(seq += 1)}`,
      analysisId: aAnalysisId,
      window: aWindow,
    })
    if (reply.type !== "spectrogram:reconfigured") throw new Error(`expected reconfigured, got ${JSON.stringify(reply)}`)
    return reply
  }
  const close = (aAnalysisId: string) =>
    session.handle({ type: "spectrogram:close", requestId: `c${(seq += 1)}`, analysisId: aAnalysisId })
  /** The reply to a tile request: "tile", or the error the graph would show. */
  const tile = async (aAnalysisId: string): Promise<string> => {
    const reply = await session.handle({
      type: "spectrogram:get-tile", requestId: `t${(seq += 1)}`, analysisId: aAnalysisId,
      timeStartSec: 0, timeEndSec: 1, zoom: 0, viewBinCount: 1,
    })
    return reply.type === "spectrogram:tile" ? "tile" : reply.type === "spectrogram:error" ? reply.error : reply.type
  }
  const tryReconfigure = (aAnalysisId: string, aWindow: number) =>
    session.handle({ type: "spectrogram:reconfigure", requestId: `r${(seq += 1)}`, analysisId: aAnalysisId, window: aWindow })
  const closed = (aAnalysisId: string): number =>
    commands.filter((aCommand) => aCommand.cmd === "close-analysis" && aCommand.analysisId === aAnalysisId).length
  /** Open at aWindow, edit, close and open again, as a graph does on a Save: the patch must have run (else every later check proves nothing). */
  const openAndPatch = async (aWindow: number, aEdits: Readonly<Record<number, number>>): Promise<string> => {
    const first = await open(aWindow)
    state.xml = schedule(aEdits)
    const patchesBefore = diag.filter((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges=")).length
    await close(first.analysis.analysisId) // one graph, one hold (SRR-D5: a second one keeps the old analysis alive)
    const second = await open(aWindow)
    expect(diag.filter((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges=")).length).toBe(patchesBefore + 1)
    expect(second.analysis.analysisId).toBe(first.analysis.analysisId)
    return first.analysis.analysisId
  }
  const dispose = async (): Promise<void> => {
    await session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
  return { state, hashOf, commands, held, behaviour, acquired, ranges, assemblies, diag, open, close, tile, tryReconfigure, closed, reconfigure, openAndPatch, dispose }
}

/** Wait for a condition of the session's background work (it waits for the file to go quiet, 1.5 s). */
const until = async (aCondition: () => boolean, aWhat: string): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (!aCondition()) {
    if (Date.now() > deadline) throw new Error(`not reached: ${aWhat}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe("reconfigure after an edit reopens the CURRENT audio (F-0108, stand-ins)", () => {
  test("joins the patched copy by samplesKey, at the current address, before closing the old analysis", async () => {
    const s = stack()
    try {
      const oldId = await s.openAndPatch(2048, { 3: 0.95 })
      const current = s.hashOf(s.state.xml)
      const acquiresBefore = s.acquired.length
      const mark = s.commands.length

      const reply = await s.reconfigure(oldId, 4096)

      const sent = s.commands.slice(mark)
      const openAt = sent.findIndex((aCommand) => aCommand.cmd === "open-analysis")
      const closeAt = sent.findIndex((aCommand) => aCommand.cmd === "close-analysis" && aCommand.analysisId === oldId)
      expect(openAt).toBeGreaterThanOrEqual(0)
      expect(closeAt).toBeGreaterThan(openAt) // closing first would release the patched copy
      expect(sent[openAt]).toMatchObject({ samplesKey: `p:${current}#0`, tileContentHash: current, window: 4096 })
      expect(sent.filter((aCommand) => aCommand.cmd === "open-analysis").length).toBe(1)
      expect(s.acquired.length).toBe(acquiresBefore) // no render, no new WAV
      expect(s.acquired[0]!.released).toBe(false) // the handle passes to the new analysis
      expect(s.diag).toContainEqual(expect.stringMatching(/^reconfigure solo=mix source=shared ms=\d+$/))

      // SRE-D2: the new analysis answers to the CURRENT revision — the next open with these params is warm.
      const again = await s.open(4096)
      expect(again.analysis.analysisId).toBe(reply.analysis.analysisId)
      expect(s.acquired.length).toBe(acquiresBefore)
    } finally {
      await s.dispose()
    }
  })

  test("a worker without the copy (restarted): reopen from the source's current state, old handle released, chain reset", async () => {
    const s = stack()
    try {
      const oldId = await s.openAndPatch(2048, { 3: 0.95 })
      const current = s.hashOf(s.state.xml)
      s.held.clear() // a restarted worker holds no copies
      const mark = s.commands.length
      const acquiresBefore = s.acquired.length

      const reply = await s.reconfigure(oldId, 4096)

      const opens = s.commands.slice(mark).filter((aCommand) => aCommand.cmd === "open-analysis")
      expect(opens.length).toBe(2)
      expect(opens[0]!.samplesKey).toBe(`p:${current}#0`) // refused: unknown samplesKey
      const reacquired = s.acquired.slice(acquiresBefore)
      expect(reacquired.length).toBe(1)
      expect(reacquired[0]!.handle.contentHash).toBe(current) // the CURRENT revision, not the first open's
      expect(opens[1]!.samplesKey).toBeUndefined()
      expect(opens[1]).toMatchObject({ input: reacquired[0]!.handle.wavPath, tileContentHash: current, window: 4096 })
      expect(s.acquired[0]!.released).toBe(true) // the first open's handle is let go
      expect(reacquired[0]!.released).toBe(false)
      expect(s.diag).toContainEqual(expect.stringMatching(/^reconfigure solo=mix source=reacquired ms=\d+$/))

      // The assembly chain restarts from the new handle: the next patch's recipe has only its own chunks.
      const assembliesBefore = s.assemblies.length
      const rangesBefore = s.ranges.length
      s.state.xml = schedule({ 3: 0.95, 1: 0.8 })
      const patched = await s.open(4096)
      expect(patched.analysis.analysisId).toBe(reply.analysis.analysisId)
      const recipe = s.assemblies[assembliesBefore]
      expect(recipe?.previousWavPath).toBe(reacquired[0]!.handle.wavPath)
      expect(recipe?.chunks).toBe(s.ranges.length - rangesBefore)
    } finally {
      await s.dispose()
    }
  })

  test("a worker that ignores samplesKey (built before SRE1.1) is caught: its copy is dropped, the source is reacquired", async () => {
    // Plan risk «two hosts, two worker bundles»: an outdated bundle decodes `input` — the pre-edit file —
    // and answers ok. The answer's samplesKey betrays it.
    const s = stack()
    try {
      const oldId = await s.openAndPatch(2048, { 3: 0.95 })
      const current = s.hashOf(s.state.xml)
      s.behaviour.ignoresSamplesKey = true
      const mark = s.commands.length
      const acquiresBefore = s.acquired.length

      const reply = await s.reconfigure(oldId, 4096)

      const sent = s.commands.slice(mark)
      const opens = sent.filter((aCommand) => aCommand.cmd === "open-analysis")
      expect(opens.length).toBe(2)
      expect(sent).toContainEqual({ cmd: "close-analysis", analysisId: opens[0]!.analysisId }) // the wrong copy goes
      expect(s.acquired.slice(acquiresBefore).map((aEntry) => aEntry.handle.contentHash)).toEqual([current])
      expect(opens[1]!.analysisId).toBe(reply.analysis.analysisId)
      expect(s.diag).toContainEqual(expect.stringMatching(/^reconfigure solo=mix source=reacquired /))
    } finally {
      await s.dispose()
    }
  })

  test("the revision record moves to the new params: the next edit patches from the CURRENT text", async () => {
    const s = stack()
    try {
      const oldId = await s.openAndPatch(2048, { 3: 0.95 })
      const edited = s.state.xml
      const reply = await s.reconfigure(oldId, 4096)
      const rangesBefore = s.ranges.length
      const patchesBefore = s.commands.filter((aCommand) => aCommand.cmd === "patch-analysis").length

      s.state.xml = schedule({ 3: 0.95, 1: 0.8 })
      const next = await s.open(4096)

      expect(next.analysis.analysisId).toBe(reply.analysis.analysisId) // patched in place, not re-opened
      expect(next.patchedWindows?.length ?? 0).toBeGreaterThan(0)
      const patches = s.commands.filter((aCommand) => aCommand.cmd === "patch-analysis").slice(patchesBefore)
      expect(patches.length).toBeGreaterThan(0)
      expect(patches.every((aCommand) => aCommand.analysisId === reply.analysis.analysisId)).toBe(true)
      // Diffed against the text the analysis HOLDS (after the first edit): only the second edit's stretch.
      const expected = computeChangedRange(edited, s.state.xml)
      if (expected.kind !== "range") throw new Error(`expected a local edit, got ${expected.kind}`)
      expect(s.ranges.slice(rangesBefore)).toEqual(
        expected.audioIntervals.map((aInterval) => [frameToSec(aInterval.startFrame), frameToSec(aInterval.endFrame)] as const),
      )
    } finally {
      await s.dispose()
    }
  })

  test("the old analysis is out of the count before eviction: a full session evicts no other graph", async () => {
    const s = stack()
    try {
      // ANALYSIS_CACHE_MAX = 6 graphs of one file; the reconfigure holds two analyses for a moment.
      const windows = [256, 512, 1024, 2048, 4096, 8192]
      const ids: string[] = []
      for (const window of windows) ids.push((await s.open(window)).analysis.analysisId)
      await s.reconfigure(ids[0]!, 16384)
      expect(s.diag.filter((aLine) => aLine.startsWith("analysis evicted"))).toEqual([])
    } finally {
      await s.dispose()
    }
  })
})

// ---------------------------------------------------------------------------------------------------
// spectrum-reconfigure-race SRR1.2 (F-0177, SRR-D5, QA-I84): the minimap shares the analysis of the first channel of
// the overall spectrum and re-opens 300 ms after a change of the params. The reconfigure used to delete the shared
// analysis at once, and every request of the minimap in between was refused: «no active analysis».

const NO_ANALYSIS = "no active analysis; send spectrogram:open first"

describe("a reconfigure leaves the analysis another graph holds (F-0177, stand-ins)", () => {
  test("the sibling's tiles keep coming; its close ends the old analysis, the sound is let go once, with the last one", async () => {
    const s = stack()
    try {
      const oldId = (await s.open(2048)).analysis.analysisId
      expect((await s.open(2048)).analysis.analysisId).toBe(oldId) // the sibling: a warm hit, one analysis for two graphs

      const newId = (await s.reconfigure(oldId, 4096)).analysis.analysisId
      expect(await s.tile(oldId)).toBe("tile")
      expect(await s.tile(newId)).toBe("tile")
      expect(s.closed(oldId)).toBe(0)
      expect(s.diag).toContainEqual(expect.stringMatching(/^reconfigure solo=mix source=shared ms=\d+ oldKept=1$/))

      await s.close(oldId)
      await until(() => s.closed(oldId) > 0, "the old analysis closed in the worker")
      expect(await s.tile(oldId)).toBe(NO_ANALYSIS)
      expect(await s.tile(newId)).toBe("tile")
      expect(s.acquired.length).toBe(1)
      expect(s.acquired[0]!.releases).toBe(0) // the new analysis still reads this sound
    } finally {
      await s.dispose()
    }
    expect(s.acquired[0]!.releases).toBe(1)
  }, 30_000)

  test("a Save between: the sibling re-opens the old params in place, by a patch, and the analysis stays", async () => {
    const s = stack()
    try {
      const oldId = (await s.open(2048)).analysis.analysisId
      await s.open(2048)
      await s.reconfigure(oldId, 4096)
      await s.close(oldId)
      s.state.xml = schedule({ 3: 0.95 })
      const again = await s.open(2048)
      expect(again.analysis.analysisId).toBe(oldId)
      expect(again.patchedWindows?.length ?? 0).toBeGreaterThan(0)
      // Held again, it is an ordinary analysis: the quiet check after its close leaves it warm.
      await s.close(oldId)
      await new Promise((resolve) => setTimeout(resolve, 2500))
      expect(s.closed(oldId)).toBe(0)
    } finally {
      await s.dispose()
    }
  }, 30_000)

  test("the only holder: the old analysis is closed at once, after the new one opened, as before", async () => {
    const s = stack()
    try {
      const oldId = (await s.open(2048)).analysis.analysisId
      const mark = s.commands.length
      const newId = (await s.reconfigure(oldId, 4096)).analysis.analysisId
      expect(s.commands.slice(mark).map((aCommand) => [aCommand.cmd, aCommand.analysisId])).toEqual([
        ["open-analysis", newId],
        ["close-analysis", oldId],
      ])
      expect(await s.tile(oldId)).toBe(NO_ANALYSIS)
      expect(s.acquired[0]!.releases).toBe(0)
    } finally {
      await s.dispose()
    }
    expect(s.acquired[0]!.releases).toBe(1)
  })

  test("a refused change: the sibling keeps the analysis; without a sibling it is closed (SRR-D4)", async () => {
    const s = stack()
    try {
      const id = (await s.open(2048)).analysis.analysisId
      await s.open(2048)
      s.behaviour.refuses = "bad window"
      expect(await s.tryReconfigure(id, 4096)).toMatchObject({ type: "spectrogram:error", error: "reconfigure (reopen) failed: bad window" })
      expect(await s.tile(id)).toBe("tile")
      expect(await s.tryReconfigure(id, 4096)).toMatchObject({ type: "spectrogram:error" }) // now the only holder
      expect(await s.tile(id)).toBe(NO_ANALYSIS)
      expect(s.closed(id)).toBe(1)
      expect(s.acquired[0]!.releases).toBe(1)
    } finally {
      await s.dispose()
    }
  })
})

// ---------------------------------------------------------------------------------------------------
// (в) The real stack: the picture after an edit and a window change is the edited audio's.

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun =
  gnauralExeLocksEnabled("spectrogram-session-reconfigure.test.ts") &&
  spectrogramWorkerLocksEnabled("spectrogram-session-reconfigure.test.ts")

const PARAMS = { window: 2048, hop: 512, winFunc: "hann", data: "magnitude", fscale: "log", scale: "log" } as const
type RealParams = Omit<typeof PARAMS, "window" | "data"> & { readonly window: number; readonly data: "magnitude" | "reassign" }

async function fullRender(aSchedulePath: string, aOutPath: string): Promise<void> {
  const child = Bun.spawn([gnauralExePath, aSchedulePath, "-o", aOutPath], {
    cwd: gnauralCwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
  if (exitCode !== 0) throw new Error(`render failed: ${stderr}`)
}

/** The real session on a schedule file of its own, and a worker of its own for the truth. */
const realStack = async () => {
  const dir = await mkdtemp(join(tmpdir(), "sre12-real-"))
  dirs.push(dir)
  const schedulePath = join(dir, "plan.gnaural")
  await writeFile(schedulePath, schedule(), "utf8")
  const diag: string[] = []
  const session = new SpectrogramSession({
    resolveSource: async () => ({ filePath: schedulePath, fileKind: "gnaural" }),
    diag: (line) => diag.push(line),
  })
  const truth = new SpectrogramWorkerManager()
  const wavs = new Map<string, string>()
  let seq = 0
  const requestId = (): string => `q${(seq += 1)}`
  const span = { timeStartSec: 24, timeEndSec: 30, zoom: 0, viewBinCount: 128 }
  return {
    diag,
    save: (aSchedule: string) => writeFile(schedulePath, aSchedule, "utf8"),
    open: async (aParams: RealParams) => {
      const message = await session.handle({ type: "spectrogram:open", requestId: requestId(), ...aParams })
      if (message.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(message)}`)
      return message.analysis.analysisId
    },
    reconfigure: async (aAnalysisId: string, aChange: Partial<RealParams>) => {
      const message = await session.handle({
        type: "spectrogram:reconfigure",
        requestId: requestId(),
        analysisId: aAnalysisId,
        ...aChange,
      })
      if (message.type !== "spectrogram:reconfigured") throw new Error(`expected reconfigured, got ${JSON.stringify(message)}`)
      return message.analysis.analysisId
    },
    tile: async (aAnalysisId: string): Promise<string> => {
      const message = await session.handle({ type: "spectrogram:get-tile", requestId: requestId(), analysisId: aAnalysisId, ...span })
      if (message.type !== "spectrogram:tile") throw new Error(`expected tile, got ${JSON.stringify(message)}`)
      return message.tile.binsB64
    },
    /** The same tile of a fresh analysis of a full render of aSchedule. */
    truthTile: async (aSchedule: string, aParams: RealParams): Promise<string> => {
      const id = requestId()
      let wav = wavs.get(aSchedule)
      if (wav === undefined) {
        wav = join(dir, `${id}.wav`)
        await writeFile(join(dir, `${id}.gnaural`), aSchedule, "utf8")
        await fullRender(join(dir, `${id}.gnaural`), wav)
        wavs.set(aSchedule, wav)
      }
      expect((await truth.send({ cmd: "open-analysis", analysisId: id, input: wav, ...aParams }, 120_000)).ok).toBe(true)
      const response = await truth.send({ cmd: "get-tile", analysisId: id, ...span }, 120_000)
      expect(response.ok).toBe(true)
      return String(response.binsB64)
    },
    dispose: async () => {
      await truth.shutdown()
      await session.dispose()
    },
  }
}

describe.skipIf(!canRun)("reconfigure after an edit shows the edited audio (F-0108, real stack)", () => {
  test("the tile after an edit and a window change equals a fresh analysis of the edited WAV", async () => {
    const s = await realStack()
    try {
      const first = await s.open(PARAMS)
      await s.save(schedule({ 3: 0.95 }))
      await s.open(PARAMS)
      expect(s.diag.some((line) => line.startsWith("patch ") && line.includes("ranges="))).toBe(true) // the patch ran

      const tile = await s.tile(await s.reconfigure(first, { window: 4096 }))

      const edited = await s.truthTile(schedule({ 3: 0.95 }), { ...PARAMS, window: 4096 })
      const before = await s.truthTile(schedule(), { ...PARAMS, window: 4096 })
      expect(edited === before).toBe(false) // control: the edit is visible in this tile
      // Before the fix: the pre-edit picture, byte for byte (the triage's measurement).
      expect(`before: ${tile === before}, edited: ${tile === edited}`).toBe("before: false, edited: true")
      expect(s.diag.some((line) => line.startsWith("reconfigure solo=mix source=shared "))).toBe(true)
    } finally {
      await s.dispose()
    }
  }, 180_000)

  // spectrum-shared-calc SSC1.2 (SSC-D3): a reassignment analysis holds its samples now, so its reconfigure joins
  // them instead of getting the file again. The worker still refuses to patch it (SSC-D4): the edit reopens it in
  // full — and what the reconfigures join must be the samples of THAT open, never the ones from before the edit.
  test("reassign: an edit, then another window, then the plain mode — each tile is the edited audio's", async () => {
    const s = await realStack()
    const reassign = { ...PARAMS, data: "reassign" } as const
    try {
      const first = await s.open(reassign)
      await s.save(schedule({ 3: 0.95 }))
      const reopened = await s.open(reassign)
      expect(s.diag.some((line) => line.startsWith("patch solo=mix FAILED") && line.includes("keeps no samples"))).toBe(true)
      // IR4.1: a full open of the new audio, under the id of the analysis it replaces.
      expect(reopened).toBe(first)
      expect(s.diag.filter((line) => /^open solo=mix acquireMs=.* localized=1 /.test(line)).length).toBe(1)

      const seen: string[] = []
      const check = async (aWhat: string, aAnalysisId: string, aParams: RealParams): Promise<void> => {
        const tile = await s.tile(aAnalysisId)
        const edited = await s.truthTile(schedule({ 3: 0.95 }), aParams)
        const before = await s.truthTile(schedule(), aParams)
        expect(edited === before).toBe(false) // control: the edit is visible in this tile
        seen.push(`${aWhat}: before ${tile === before}, edited ${tile === edited}`)
      }
      await check("reopened", reopened, reassign)
      const wide = await s.reconfigure(reopened, { window: 4096 })
      await check("window 4096", wide, { ...reassign, window: 4096 })
      const plain = await s.reconfigure(wide, { data: "magnitude" })
      await check("magnitude", plain, { ...PARAMS, window: 4096 })
      const back = await s.reconfigure(plain, { data: "reassign", window: 2048 })
      await check("reassign again", back, reassign)
      expect(seen).toEqual(
        ["reopened", "window 4096", "magnitude", "reassign again"].map((what) => `${what}: before false, edited true`),
      )
      // Before SSC1.2 a reassignment analysis kept nothing to join: every reconfigure of one was "reacquired".
      const sources = s.diag.filter((line) => line.startsWith("reconfigure ")).map((line) => /source=(\w+)/.exec(line)?.[1])
      expect(sources).toEqual(["shared", "shared", "shared"])
    } finally {
      await s.dispose()
    }
  }, 180_000)
})
