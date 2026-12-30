// ЗАМОК zero-anchor-chunks ZAC2.2 (F-0133, ZAC-D8): отменённое открытие отзывает СВОЁ ожидание куска графика — и у
// заплатки (IR8.2, в очереди), и у прогрева (IR8.3, до очереди).
//
// До ZAC2.2 сигнал отмены открытия (SRD-D4) доходил только до полного рендера: кусок заплатки и прогрева о нём не
// знал, и отменённое открытие держало свой кусок «живым» до конца синтеза (в пробе триажа: cancelOpen сразу после
// 16 запросов — живых 16). Запирается по настоящей сессии, настоящему источнику звука (renderRangeToWav через
// настоящий пропуск, ZAC2.1) и настоящему пропуску; движок — управляемая заглушка:
//   * отмена открытия, ждущего кусок заплатки, — ответ spectrogram:error «отменено клиентом», кусок без ждущих
//     становится брошенным (idle), в следе — «ждущий отозван» с меткой куска;
//   * кусок, который ждёт и ДРУГОЕ открытие (другой график того же набора соло), отменой первого не задет: остаётся
//     обычным, второе открытие получает opened;
//   * отмена раньше, чем прогрев дошёл до куска, — рендер куска не запускается вовсе.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { createRenderPass } from "./render-pass"
import { projectIdentityKey } from "./project-store"
import { SpectrogramAudioSource, type GnauralRangeRenderFn, type SpectrogramAcquireOptions, type SpectrogramWavHandle } from "./spectrogram-audio-source"
import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import { SpectrogramSession } from "./spectrogram-session"
import { SPECTROGRAM_OPEN_CANCELLED, type SpectrogramServerMessage } from "./protocol"

const RATE = 44100
const DURATION_SEC = 60
const OWNER = "socket-1"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Три голоса по две записи; `aVolume` правит одну запись голоса 0 — правка локальная, заплатка возможна. */
const scheduleXml = (aVolume = 0.5): string => {
  const voice = (id: number): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono>` +
    `<entries><entry duration="30" basefreq="${200 + id * 50}" beatfreq="6" volume_left="0.5" volume_right="0.5"/>` +
    `<entry duration="30" basefreq="${210 + id * 50}" beatfreq="7" volume_left="${id === 0 ? aVolume : 0.5}" volume_right="0.5"/></entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>zac22</title><loops>1</loops>' +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0) + voice(1) + voice(2) + "</gnaural>"
  )
}

const until = async (aCondition: () => boolean, aTicks = 200): Promise<boolean> => {
  for (let k = 0; k < aTicks && !aCondition(); k += 1) await new Promise((aResolve) => setTimeout(aResolve, 5))
  return aCondition()
}

/** Ответ открытия — или «нет ответа» за срок (до правки отменённое открытие висит, пока идёт кусок). */
const replyWithin = async (aReply: Promise<SpectrogramServerMessage>, aMs: number): Promise<SpectrogramServerMessage | "no-reply"> =>
  await Promise.race([aReply, new Promise<"no-reply">((aResolve) => setTimeout(() => aResolve("no-reply"), aMs))])

const isCancelled = (aReply: SpectrogramServerMessage | "no-reply"): boolean =>
  aReply !== "no-reply" && aReply.type === "spectrogram:error" && aReply.error === SPECTROGRAM_OPEN_CANCELLED

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), "zac22-"))
  dirs.push(dir)
  const filePath = join(dir, "forest.gnaural")
  let xml = scheduleXml()
  writeFileSync(filePath, xml)
  const fileKey = projectIdentityKey(filePath)
  const priorities: Array<{ pid: number; level: string }> = []
  const killed: number[] = []
  const lines: string[] = []
  const fullGates = new Map<string, () => void>()
  const chunkGates = new Map<number, { finish: () => void; die: () => void }>()
  const chunkPids: number[] = []
  let nextPid = 100
  const pass = createRenderPass({
    lowerDelayMs: 0,
    setPriority: (aPid, aLevel) => { priorities.push({ pid: aPid, level: aLevel }) },
    killTree: async (aPid) => {
      killed.push(aPid)
      chunkGates.get(aPid)?.die()
    },
    diag: (aLine) => lines.push(aLine),
  })
  // Кусок — настоящий renderRangeToWav через настоящий пропуск; «процесс» куска живёт до finish или до обрыва.
  const renderGnauralRange: GnauralRangeRenderFn = async (_aIn, aOut, aStart, aEnd, _aExtra, aHooks) => {
    const pid = (nextPid += 1)
    const gate = new Promise<void>((aResolve, aReject) => { chunkGates.set(pid, { finish: aResolve, die: () => aReject(new Error("process killed")) }) })
    gate.catch(() => undefined)
    chunkPids.push(pid)
    aHooks?.onSpawn?.(pid)
    await gate
    writeFileSync(aOut, Buffer.alloc(64, 1))
    return { firstFrame: Math.round(aStart * RATE), frameCount: Math.round((aEnd - aStart) * RATE) }
  }
  const real = new SpectrogramAudioSource({ renderGnauralRange, renderPass: pass, renderDemand: { control: pass.control, owner: OWNER } })
  const hashOf = (aXml: string, aSolo: readonly number[]): string => `h${Bun.hash(`${aXml}|${aSolo.join(",")}`).toString(16)}`
  const source = {
    peekRenderInput: async () => xml,
    gnauralContentHashFor: (aXml: string, aSolo: readonly number[]) => hashOf(aXml, aSolo),
    acquire: async (aFile: string, _kind: string, aSolo: readonly number[], aOptions: SpectrogramAcquireOptions = {}): Promise<SpectrogramWavHandle> => {
      const solo = aSolo.join(",") || "mix"
      if (aOptions.activate === true) pass.control.setFileState(OWNER, projectIdentityKey(aFile), "active")
      const at = xml
      const wavPath = await pass.renderOnce(
        join(dir, `full-${solo}-${hashOf(at, aSolo)}.wav`),
        { demand: { kind: "tab", owner: OWNER, fileKey: projectIdentityKey(aFile) }, label: `full solo=${solo}`, signal: aOptions.signal },
        async () => { await new Promise<void>((aResolve) => fullGates.set(solo, aResolve)) },
      )
      return { wavPath, fileKind: "gnaural", rendered: true, mtimeMs: 0, contentHash: hashOf(at, aSolo), renderInputXml: at, release: async () => undefined }
    },
    renderRangeToWav: (...aArgs: Parameters<SpectrogramAudioSource["renderRangeToWav"]>) => real.renderRangeToWav(...aArgs),
    rangeRenderSettled: (aOut: string) => (real as unknown as { rangeRenderSettled?: (o: string) => Promise<void> }).rangeRenderSettled?.(aOut) ?? Promise.resolve(),
    registerWavAssembly: () => undefined,
    setFileDemand: (aFile: string, aState: "active" | "background" | "closed") => pass.control.setFileState(OWNER, projectIdentityKey(aFile), aState),
    dropDemands: () => pass.control.dropOwner(OWNER),
    dispose: async () => undefined,
  }
  const worker = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        const window = Number(aCommand.window)
        return {
          ok: true, sampleRate: RATE, windowSize: window, hopSize: 512, fftLength: window, zeroPaddingFactor: 1,
          binCount: window / 2 + 1, frameCount: Math.floor((DURATION_SEC * RATE - window) / 512) + 1,
          durationS: DURATION_SEC, channelCount: 1, data: "magnitude", fscale: "linear", scale: "db",
          startHz: 0, stopHz: 22050, mode: "mono", samplesKey: `c:${String(aCommand.tileContentHash)}#0`,
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  const session = new SpectrogramSession({
    resolveSource: async () => ({ filePath, fileKind: "gnaural" }),
    audioSource: source as unknown as SpectrogramAudioSource,
    workerManager: worker as unknown as SpectrogramWorkerManager,
    ownsDependencies: false,
    chunkTempDir: join(dir, "chunk-temp"),
    diag: (aLine) => lines.push(aLine),
  })
  let seq = 0
  const open = (aSolo: readonly number[], aWindow = 2048): { requestId: string; reply: Promise<SpectrogramServerMessage> } => {
    const requestId = `o${(seq += 1)}`
    const reply = session.handle({ type: "spectrogram:open", requestId, window: aWindow, hop: 512, ...(aSolo.length === 0 ? {} : { soloVoiceIds: [...aSolo] }) })
    return { requestId, reply }
  }
  /** Первое открытие графиков (полный рендер набора доведён до конца), затем локальная правка файла. */
  const openThenEdit = async (aSolo: readonly number[], aWindows: readonly number[]): Promise<void> => {
    const replies = aWindows.map((w) => open(aSolo, w).reply)
    const solo = aSolo.join(",") || "mix"
    await until(() => fullGates.has(solo))
    fullGates.get(solo)!()
    for (const r of replies) expect((await r).type).toBe("spectrogram:opened")
    xml = scheduleXml(0.9)
    writeFileSync(filePath, xml)
  }
  const finishChunk = (aPid: number): void => chunkGates.get(aPid)?.finish()
  return { session, pass, priorities, killed, lines, open, openThenEdit, chunkPids, finishChunk, fileKey }
}

describe("ZAC-D8: отменённое открытие отзывает своё ожидание куска", () => {
  test("заплатка: отмена — ответ «отменено клиентом», кусок без ждущих — брошенный (idle)", async () => {
    const r = rig()
    await r.openThenEdit([0], [2048])
    const o2 = r.open([0], 2048)
    expect(await until(() => r.chunkPids.length === 1)).toBe(true)
    const chunkPid = r.chunkPids[0]!
    expect(r.priorities.filter((p) => p.pid === chunkPid)).toEqual([]) // пока ждут — живой
    r.session.cancelOpen(o2.requestId)
    const reply = await replyWithin(o2.reply, 1000)
    expect(isCancelled(reply)).toBe(true)
    expect(await until(() => r.priorities.some((p) => p.pid === chunkPid && p.level === "idle"))).toBe(true)
    expect(r.pass.stats().abandoned).toBe(1)
    expect(r.lines.some((l) => l.includes("ждущий отозван") && l.includes("кусок"))).toBe(true)
    r.finishChunk(chunkPid)
  })

  test("кусок, который ждёт другое открытие того же набора, отменой первого не задет", async () => {
    const r = rig()
    await r.openThenEdit([1], [2048, 4096])
    const a = r.open([1], 2048)
    const b = r.open([1], 4096)
    expect(await until(() => r.chunkPids.length === 1)).toBe(true)
    await new Promise((x) => setTimeout(x, 30)) // оба открытия дошли до куска (один и тот же)
    expect(r.chunkPids.length).toBe(1)
    const chunkPid = r.chunkPids[0]!
    r.session.cancelOpen(a.requestId)
    expect(isCancelled(await replyWithin(a.reply, 1000))).toBe(true)
    await new Promise((x) => setTimeout(x, 30))
    expect(r.priorities.filter((p) => p.pid === chunkPid)).toEqual([]) // второе ждёт — кусок обычный
    expect(r.pass.stats().abandoned).toBe(0)
    r.finishChunk(chunkPid)
    const replyB = await replyWithin(b.reply, 2000)
    expect(replyB !== "no-reply" && replyB.type).toBe("spectrogram:opened")
  })

  test("отмена раньше, чем прогрев дошёл до куска, — рендер куска не запускается", async () => {
    const r = rig()
    await r.openThenEdit([2], [2048])
    const o2 = r.open([2], 2048)
    r.session.cancelOpen(o2.requestId) // сразу: прогрев ещё разрешает источник
    expect(isCancelled(await replyWithin(o2.reply, 1000))).toBe(true)
    await new Promise((x) => setTimeout(x, 50))
    expect(r.chunkPids.length).toBe(0)
    expect(r.pass.stats().inFlight).toBe(0)
  })
})
