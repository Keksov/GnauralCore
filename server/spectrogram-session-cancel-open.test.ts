// solo-render-demand SRD1.2 (F-0130, SRD-D4): `spectrogram:cancel-open` — клиент отзывает открытие, которое ещё ждёт
// рендер (перебито новым набором соло, график размонтирован). Пока рендер идёт, анализа нет и закрывать нечего;
// до SRD1.2 спрос такого открытия держал рендер «живым» (обычный приоритет, без потолка), пока вкладка показывала
// файл, — в T-05 до 19 полных рендеров одновременно.
//
// Запирается по настоящей сессии и НАСТОЯЩЕМУ пропуску рендеров (createRenderPass) внутри подставного источника:
//   * отмена открытия в полёте — его рендер понижен до брошенного (idle), ответ открытия — spectrogram:error
//     «отменено клиентом»; три отменённых сверх потолка — старейший оборван;
//   * второе открытие, которое ждёт тот же рендер (другой график, тот же набор соло), отменой первого не задето:
//     рендер обычный, ответ — opened;
//   * отмена после регистрации анализа — ничего: анализ жив;
//   * отмена открытия, ждущего в цепочке своего графика (SWR1.2), — рендер не запускается вовсе;
//   * неизвестный requestId — ничего; гард протокола принимает cancel-open.
//
// Без Gnaural.exe и воркера: заглушки как в spectrogram-session-analysis-memory.test.ts.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import { createRenderPass } from "./render-pass"
import type { SpectrogramAcquireOptions, SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import { SpectrogramSession } from "./spectrogram-session"
import { SPECTROGRAM_OPEN_CANCELLED, isSpectrogramClientMessage, type SpectrogramServerMessage } from "./protocol"

const RATE = 44100
const DURATION_SEC = 60
const OWNER = "socket-1"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scheduleXml = (): string => {
  const voice = (id: number): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono>` +
    `<entries><entry duration="30" basefreq="${200 + id * 50}" beatfreq="6" volume_left="0.5" volume_right="0.5"/>` +
    `<entry duration="30" basefreq="${210 + id * 50}" beatfreq="7" volume_left="0.5" volume_right="0.5"/></entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>cancel-open</title><loops>1</loops>' +
    "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0) + voice(1) + voice(2) + "</gnaural>"
  )
}

const until = async (aCondition: () => boolean): Promise<void> => {
  for (let k = 0; k < 400 && !aCondition(); k += 1) await new Promise((aResolve) => setTimeout(aResolve, 5))
  expect(aCondition()).toBe(true)
}

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), "srd12-cancel-open-"))
  dirs.push(dir)
  const filePath = join(dir, "forest.gnaural")
  writeFileSync(filePath, "")
  const priorities: Array<{ pid: number; level: string }> = []
  const killed: number[] = []
  const lines: string[] = []
  // Рендер каждого набора соло ждёт ворот своего набора; обрыв (taskkill) «убивает» процесс.
  const gates = new Map<string, { finish: () => void; die: () => void; pid: number }>()
  const acquires: Array<{ solo: string; signal: boolean }> = []
  let nextPid = 100
  const pass = createRenderPass({
    lowerDelayMs: 0,
    setPriority: (aPid, aLevel) => {
      priorities.push({ pid: aPid, level: aLevel })
    },
    killTree: async (aPid) => {
      killed.push(aPid)
      for (const gate of gates.values()) if (gate.pid === aPid) gate.die()
    },
    diag: (aLine) => lines.push(aLine),
  })
  const xml = scheduleXml()
  const hashOf = (aSolo: readonly number[]): string => `h${Bun.hash(`${xml}|${aSolo.join(",")}`).toString(16)}`
  const source = {
    peekRenderInput: async () => xml,
    gnauralContentHashFor: (_xml: string, aSolo: readonly number[]) => hashOf(aSolo),
    acquire: async (
      aFile: string,
      _kind: string,
      aSolo: readonly number[],
      aOptions: SpectrogramAcquireOptions = {},
    ): Promise<SpectrogramWavHandle> => {
      const solo = aSolo.join(",") || "mix"
      acquires.push({ solo, signal: aOptions.signal !== undefined })
      if (aOptions.activate === true) pass.control.setFileState(OWNER, aFile, "active")
      const wavPath = await pass.renderOnce(
        join(dir, `${solo}.wav`),
        { demand: { kind: "tab", owner: OWNER, fileKey: aFile }, label: `solo=${solo}`, signal: aOptions.signal },
        async (aJob) => {
          const pid = (nextPid += 1)
          const gate = new Promise<void>((aResolve, aReject) => {
            gates.set(solo, { finish: aResolve, die: () => aReject(new Error("process killed")), pid })
          })
          gate.catch(() => undefined)
          aJob.onSpawn(pid)
          await gate
        },
      )
      return {
        wavPath, fileKind: "gnaural", rendered: true, mtimeMs: 0, contentHash: hashOf(aSolo), renderInputXml: xml,
        release: async () => undefined,
      }
    },
    renderRangeToWav: async (_file: string, _solo: readonly number[], aStartSec: number, aEndSec: number, aOut: string) => {
      writeFileSync(aOut, Buffer.alloc(64, 1))
      return { firstFrame: Math.round(aStartSec * RATE), frameCount: Math.round((aEndSec - aStartSec) * RATE) }
    },
    registerWavAssembly: () => undefined,
    setFileDemand: (aFile: string, aState: "active" | "background" | "closed") => pass.control.setFileState(OWNER, aFile, aState),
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
    const reply = session.handle({
      type: "spectrogram:open", requestId, window: aWindow, hop: 512, ...(aSolo.length === 0 ? {} : { soloVoiceIds: [...aSolo] }),
    })
    return { requestId, reply }
  }
  const finish = (aSolo: string): void => gates.get(aSolo)?.finish()
  const pidOf = (aSolo: string): number | undefined => gates.get(aSolo)?.pid
  const point = async (aAnalysisId: string): Promise<boolean> => {
    const reply = await session.handle({ type: "spectrogram:point-query", requestId: `p${(seq += 1)}`, analysisId: aAnalysisId, timeSec: 1, frequencyHz: 100 })
    return reply.type === "spectrogram:point"
  }
  return { session, pass, priorities, killed, lines, acquires, gates, open, finish, pidOf, point }
}

const isCancelledReply = (aReply: SpectrogramServerMessage): boolean =>
  aReply.type === "spectrogram:error" && aReply.error === SPECTROGRAM_OPEN_CANCELLED

describe("SRD1.2: spectrogram:cancel-open — спрос отменённого открытия отозван", () => {
  test("1. отмена открытия в полёте: рендер брошен (idle), ответ — «отменено»; сверх потолка оборван старейший", async () => {
    const r = rig()
    const opens = [[0], [0, 1], [1], [1, 2]].map((aSolo) => ({ solo: aSolo.join(","), ...r.open(aSolo) }))
    await until(() => opens.every((aOpen) => r.pidOf(aOpen.solo) !== undefined))
    expect(r.pass.stats()).toEqual({ inFlight: 4, abandoned: 0 })
    expect(r.acquires.every((aEntry) => aEntry.signal)).toBe(true) // сигнал отмены дошёл до acquire

    // Клиент перебивает три прежних открытия: отмены по порядку.
    for (const opened of opens.slice(0, 3)) r.session.cancelOpen(opened.requestId)

    for (const opened of opens.slice(0, 3)) expect(isCancelledReply(await opened.reply)).toBe(true)
    await until(() => r.killed.length === 1)
    expect(r.killed).toEqual([r.pidOf("0")!])
    expect(r.pass.stats()).toEqual({ inFlight: 3, abandoned: 2 })
    expect(r.priorities.every((aEntry) => aEntry.level === "idle")).toBe(true)
    expect(r.priorities.some((aEntry) => aEntry.pid === r.pidOf("1,2"))).toBe(false) // живой — не понижен
    expect(r.lines.some((aLine) => /open cancelled requestId=o1 /.test(aLine))).toBe(true)

    r.finish("1,2")
    expect((await opens[3]!.reply).type).toBe("spectrogram:opened")
    r.finish("0,1")
    r.finish("1")
    await until(() => r.pass.stats().inFlight === 0)
    await r.session.dispose()
  })

  test("2. второе открытие того же рендера (другой график, тот же набор) отменой первого не задето", async () => {
    const r = rig()
    const first = r.open([0], 2048)
    const second = r.open([0], 4096) // другой график (окно) — свой ключ, тот же рендер набора «0»
    await until(() => r.pidOf("0") !== undefined && r.pass.waiterCount() === 2)
    r.session.cancelOpen(first.requestId)
    expect(isCancelledReply(await first.reply)).toBe(true)
    expect(r.priorities).toEqual([]) // второй ждущий жив — рендер обычный
    expect(r.pass.stats()).toEqual({ inFlight: 1, abandoned: 0 })
    r.finish("0")
    expect((await second.reply).type).toBe("spectrogram:opened")
    expect(r.killed).toEqual([])
    await r.session.dispose()
  })

  test("3. отмена после регистрации анализа — ничего: анализ жив, следа отмены нет", async () => {
    const r = rig()
    const opened = r.open([2])
    await until(() => r.pidOf("2") !== undefined)
    r.finish("2")
    const reply = await opened.reply
    if (reply.type !== "spectrogram:opened") throw new Error(JSON.stringify(reply))
    r.session.cancelOpen(opened.requestId)
    expect(await r.point(reply.analysis.analysisId)).toBe(true)
    expect(r.lines.some((aLine) => aLine.includes("open cancelled"))).toBe(false)
    await r.session.dispose()
  })

  test("4. отмена открытия, ждущего в цепочке своего графика, — его рендер не запускается", async () => {
    const r = rig()
    const first = r.open([0], 2048)
    await until(() => r.pidOf("0") !== undefined)
    const queued = r.open([0], 2048) // тот же график: ждёт в цепочке ключа ревизии (SWR1.2)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
    r.session.cancelOpen(queued.requestId)
    r.finish("0")
    expect((await first.reply).type).toBe("spectrogram:opened")
    expect(isCancelledReply(await queued.reply)).toBe(true)
    expect(r.acquires.length).toBe(1) // отменённое до acquire не дошло
    await r.session.dispose()
  })

  test("5. неизвестный requestId — ничего; гард протокола принимает cancel-open только с requestId", async () => {
    const r = rig()
    expect(() => r.session.cancelOpen("nope")).not.toThrow()
    expect(r.lines.some((aLine) => aLine.includes("open cancelled"))).toBe(false)
    expect(isSpectrogramClientMessage({ type: "spectrogram:cancel-open", requestId: "o1" })).toBe(true)
    expect(isSpectrogramClientMessage({ type: "spectrogram:cancel-open" })).toBe(false)
    await r.session.dispose()
  })
})
