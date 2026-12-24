// file-switch-render SWR3.2 (F-0107, QA-I84): the session's limits do not evict the analyses of the
// file on screen.
//
// Measured on the owner's screen (Gnauralcity, 2026-10-27): a 73-minute schedule (778 MB of decoded
// samples per analysis) shows four spectrogram graphs, but the session's 3 GB budget held three such
// analyses — the fourth open evicted one of the file's OWN graphs, whose next tile came back «no active
// analysis; send spectrogram:open first». The worker now decodes a file ONCE for all its analyses and says
// so in `samplesKey`; the budget counts those samples once.
//
// And a second way in, opened by SWR1.2: an abandoned file's render now finishes AFTER the shown file
// is drawn. Registered with a fresh LRU age, its analyses pushed the shown file's graphs out past the
// count cap. An analysis is as old as the open that asked for it.
//
// No Gnaural.exe and no worker: the source and the worker are stand-ins. The worker answers the way the
// real one does since SWR3.1 — one `samplesKey` per decoded (content, channel).

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import { SpectrogramSession } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

/** The owner's schedule.gnaural: 4410 s at 44.1 kHz — 778 MB of float samples per decoded channel. */
const LONG_SEC = 4410
const SHORT_SEC = 60
const WINDOWS = [1024, 2048, 4096, 8192] as const

interface Render {
  readonly filePath: string
  readonly finish: () => void
}

const controlledSource = (): { source: SpectrogramAudioSource; renders: Render[] } => {
  const renders: Render[] = []
  const fake = {
    acquire: (aFilePath: string): Promise<SpectrogramWavHandle> =>
      new Promise<SpectrogramWavHandle>((aResolve) => {
        renders.push({
          filePath: aFilePath,
          finish: () =>
            aResolve({
              wavPath: `${aFilePath}.wav`,
              fileKind: "wav",
              rendered: false,
              // The file's own mtime: a later open of the same graph then finds this analysis warm by
              // revision (IR8.9) exactly as in the app — that is the path the client's second open takes.
              mtimeMs: statSync(aFilePath).mtimeMs,
              contentHash: `hash:${aFilePath}`,
              release: async () => undefined,
            }),
        })
      }),
    dispose: async () => undefined,
  }
  return { source: fake as unknown as SpectrogramAudioSource, renders }
}

/** Answers at once; a file's duration comes from its name; one samplesKey per decoded file. */
const sharingWorker = (): SpectrogramWorkerManager => {
  const fake = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      if (aCommand.cmd === "open-analysis") {
        const input = String(aCommand.input)
        const window = Number(aCommand.window)
        const durationS = basename(input).startsWith("long") ? LONG_SEC : SHORT_SEC
        return {
          ok: true,
          sampleRate: 44100,
          windowSize: window,
          hopSize: 512,
          fftLength: window,
          zeroPaddingFactor: 1,
          binCount: window / 2 + 1,
          frameCount: Math.floor((durationS * 44100 - window) / 512) + 1,
          durationS,
          channelCount: 1,
          data: "magnitude",
          fscale: "linear",
          scale: "db",
          startHz: 0,
          stopHz: 22050,
          mode: "mono",
          samplesKey: `${input}#0`,
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }
  return fake as unknown as SpectrogramWorkerManager
}

/** Real (empty) files: the warm lookup stats them. The stand-in source never reads them. */
const filesDir = mkdtempSync(join(tmpdir(), "swr32-eviction-"))
afterAll(() => rmSync(filesDir, { recursive: true, force: true }))
const fileFor = (aName: string): string => {
  const path = join(filesDir, aName)
  writeFileSync(path, "", { flag: "a" })
  return path
}

const newSession = (): { session: SpectrogramSession; renders: Render[] } => {
  const { source, renders } = controlledSource()
  const session = new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: fileFor(aMessage.filePath ?? ""), fileKind: "wav" }),
    audioSource: source,
    workerManager: sharingWorker(),
    ownsDependencies: false,
  })
  return { session, renders }
}

const settle = async (): Promise<void> => {
  for (let k = 0; k < 20; k += 1) await new Promise((aResolve) => setTimeout(aResolve, 0))
}

const waitForRenders = async (aRenders: Render[], aCount: number): Promise<void> => {
  for (let k = 0; k < 200 && aRenders.length < aCount; k += 1) await settle()
  expect(aRenders.length).toBe(aCount)
}

let requestSeq = 0

/** Open one graph per analysis window; resolves to the replies, in WINDOWS order. */
const openGraphs = (aSession: SpectrogramSession, aFilePath: string): Promise<SpectrogramServerMessage>[] =>
  WINDOWS.map((aWindow) =>
    aSession.handle({
      type: "spectrogram:open",
      requestId: `open-${(requestSeq += 1)}`,
      filePath: aFilePath,
      window: aWindow,
      hop: 512,
    }),
  )

const analysisIdOf = (aReply: SpectrogramServerMessage): string => {
  if (aReply.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(aReply)}`)
  return aReply.analysis.analysisId
}

/** What each graph's next tile request hears about its analysis: "alive" or the error text. */
const tileVerdicts = async (aSession: SpectrogramSession, aIds: readonly string[]): Promise<string[]> => {
  const verdicts: string[] = []
  for (const analysisId of aIds) {
    const reply = await aSession.handle({
      type: "spectrogram:point-query",
      requestId: `point-${(requestSeq += 1)}`,
      analysisId,
      timeSec: 1,
      frequencyHz: 100,
    })
    // Strict: only a real point answer counts — any other reply (an invalid request included) is not
    // a live analysis, or this would pass by itself.
    verdicts.push(reply.type === "spectrogram:point" ? "alive" : reply.type === "spectrogram:error" ? reply.error : reply.type)
  }
  return verdicts
}

// F-0118 (analysis-count-shown ACS1.1, ACS-D1): the count cap (six per file, ET-D24) chose its victim among the analyses
// of the SAME file, shown or not — on the owner's ForestMeditation the seventh spectrogram graph (overall spectrum per
// channel + the lanes' solo spectra) evicted the overall spectrum L, still on screen. A schedule: every solo set is its
// own analysis.
const scheduleSession = (): SpectrogramSession =>
  new SpectrogramSession({
    resolveSource: async (aMessage) => ({ filePath: fileFor(aMessage.filePath ?? ""), fileKind: "gnaural" }),
    audioSource: {
      acquire: async (aFilePath: string): Promise<SpectrogramWavHandle> => ({
        wavPath: `${aFilePath}.wav`, fileKind: "wav", rendered: false, mtimeMs: statSync(aFilePath).mtimeMs,
        contentHash: `hash:${aFilePath}`, release: async () => undefined,
      }),
      dispose: async () => undefined,
    } as unknown as SpectrogramAudioSource,
    workerManager: sharingWorker(),
    ownsDependencies: false,
  })
/** The owner's screen: the mix (overall spectrum) first, then six lanes' solo spectra. */
const SEVEN_GRAPHS: readonly (readonly number[] | undefined)[] = [undefined, [15, 27, 29, 30], [15, 29, 30], [1], [2], [3], [4]]
const openSolo = async (aSession: SpectrogramSession, aFile: string, aSolo: readonly number[] | undefined): Promise<string> =>
  analysisIdOf(await aSession.handle({
    type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aFile, window: 2048, hop: 512,
    ...(aSolo === undefined ? {} : { soloVoiceIds: [...aSolo] }),
  }))

describe("the count cap spares the shown file (F-0118)", () => {
  test("seven spectrogram graphs of the shown file: every analysis stays alive", async () => {
    const session = scheduleSession()
    try {
      const ids: string[] = []
      for (const solo of SEVEN_GRAPHS) ids.push(await openSolo(session, "short-forest.gnaural", solo))
      expect(await tileVerdicts(session, ids)).toEqual(Array(SEVEN_GRAPHS.length).fill("alive"))
    } finally {
      await session.dispose()
    }
  })

  test("once the file goes to the background, the cap holds again: its oldest analysis yields", async () => {
    const session = scheduleSession()
    try {
      const ids: string[] = []
      for (const solo of SEVEN_GRAPHS) ids.push(await openSolo(session, "short-left.gnaural", solo))
      // Another file is opened: the first one is background now, seven analyses over a cap of six.
      await openSolo(session, "short-next.gnaural", undefined)
      expect(await tileVerdicts(session, ids)).toEqual(["no active analysis; send spectrogram:open first", ...Array(6).fill("alive")])
    } finally {
      await session.dispose()
    }
  })
})

describe("the session keeps the analyses a graph on screen asks for (F-0107)", () => {
  test("four graphs of one 73-minute file all stay alive: their samples are counted once", async () => {
    const { session, renders } = newSession()
    try {
      const replies = openGraphs(session, "long-schedule")
      await waitForRenders(renders, WINDOWS.length)
      for (const render of renders) render.finish()
      const ids = (await Promise.all(replies)).map(analysisIdOf)
      expect(await tileVerdicts(session, ids)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })

  test("an abandoned file whose renders finish late does not push the shown file's graphs out", async () => {
    const { session, renders } = newSession()
    try {
      // The abandoned file: four graphs asked for first, renders still running.
      const abandoned = openGraphs(session, "short-abandoned")
      await waitForRenders(renders, WINDOWS.length)
      // The shown file: four graphs, rendered at once, drawn (each asks for its tiles).
      const shown = openGraphs(session, "short-shown")
      await waitForRenders(renders, 2 * WINDOWS.length)
      for (const render of renders.slice(WINDOWS.length)) render.finish()
      const shownIds = (await Promise.all(shown)).map(analysisIdOf)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
      // Only now the abandoned renders end: eight analyses, the cap is six.
      for (const render of renders.slice(0, WINDOWS.length)) render.finish()
      // A late open that misses the warm analysis renders again (in the app: from the WAV cache) —
      // finish whatever render appears until every abandoned open is answered.
      let answered = false
      void Promise.all(abandoned).then(() => {
        answered = true
      })
      for (let k = 0; k < 50 && !answered; k += 1) {
        await settle()
        for (const render of renders) render.finish()
      }
      expect(answered).toBe(true)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })

  test("a second open of an abandoned graph, decided late by the warm analysis, does not make it younger than the shown file", async () => {
    // As the client sends it (scenario-analysis-eviction, 2026-10-27): each abandoned file is opened
    // twice for ONE analysis — the panel's and the waveform's. The second waits in its key's chain and
    // is decided only after the render, by the warm analysis; that late hit made the abandoned analysis
    // the youngest, and the shown file's panel analysis was evicted instead.
    const { session, renders } = newSession()
    const openOne = (aFile: string): Promise<SpectrogramServerMessage> =>
      session.handle({ type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aFile, window: 2048, hop: 512 })
    try {
      const abandoned: Promise<SpectrogramServerMessage>[] = []
      for (const file of ["short-a1", "short-a2", "short-a3"]) abandoned.push(openOne(file), openOne(file))
      await waitForRenders(renders, 3) // the second open of each waits in its chain: no render yet
      const shown = openGraphs(session, "short-shown-c")
      await waitForRenders(renders, 3 + WINDOWS.length)
      for (const render of renders.slice(3)) render.finish()
      const shownIds = (await Promise.all(shown)).map(analysisIdOf)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
      // The abandoned renders end: 3 + 4 = 7 analyses, the cap is six — one must go, and not the shown's.
      let answered = false
      void Promise.all(abandoned).then(() => {
        answered = true
      })
      for (let k = 0; k < 50 && !answered; k += 1) {
        for (const render of renders) render.finish()
        await settle()
      }
      expect(answered).toBe(true)
      expect(await tileVerdicts(session, shownIds)).toEqual(["alive", "alive", "alive", "alive"])
    } finally {
      await session.dispose()
    }
  })
})

// background-tab-render BTR1.2 (F-0161, QA-I90; BTR-D5/D6): предел памяти держится и после ПРАВКИ. Заплатка (IR8.2)
// кладёт кусок в память живого анализа, а вытеснение звали только регистрация открытия и reconfigure — в «Держит всё»
// три файла по часу с правкой в каждом занимали 3,6 ГБ при пределе 3 ГБ до следующего открытия файла.
//
// Проверка — одна на файл, когда он затих (1,5 с): «Сохранить» закрывает и открывает графики заново, и проверка между
// заплатками каналов отняла бы у показанного файла правый канал, пока он закрыт.
//
// Подставной воркер отвечает как настоящий на отображённый WAV (WMM1.2): открытие частной памяти не занимает,
// заплатка — ровно свой кусок. Все правки одного размера, поэтому пределы здесь — в «кусках».
describe("the budget holds after a patch, not only after an open (F-0161)", () => {
  const RATE = 44100
  const SEC = 1500

  /** Два голоса по шесть точек; `aEdit` меняет громкость одной точки — правка локальна, её берёт заплатка. */
  const editXml = (aEdit: number): string => {
    const entry = (aFreq: number, aVolume: number): string =>
      `<entry duration="8" basefreq="${aFreq}" beatfreq="5" volume_left="${aVolume}" volume_right="${aVolume}"/>`
    const voice = (aId: number, aBody: string): string =>
      `<voice><id>${aId}</id><type>0</type><description>v${aId}</description><voice_mute>0</voice_mute>` +
      `<voice_mono>0</voice_mono><entries>${aBody}</entries></voice>`
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>btr12</title><loops>1</loops>' +
      "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
      voice(0, [0, 1, 2, 3, 4, 5].map((k) => entry(200 + k * 10, k === 3 ? 0.5 + aEdit / 100 : 0.5)).join("")) +
      voice(1, entry(300, 0.4).repeat(6)) +
      "</gnaural>"
    )
  }

  /** Байт в одном куске заплатки: узнаём у сессии на отдельной правке, а не пишем рукой. */
  let chunkBytes = 0

  const rig = (aLimits: () => { readonly keepClosedShown: boolean; readonly budgetBytes: number }) => {
    const dir = mkdtempSync(join(filesDir, "btr12-"))
    const edits = new Map<string, number>()
    const diag: string[] = []
    let checks = 0
    let frames = 0
    let failClose = false
    const xmlOf = (aFile: string): string => editXml(edits.get(aFile) ?? 0)
    const hashOf = (aFile: string, aSolo: readonly number[]): string =>
      `h${Bun.hash(`${aFile}|${xmlOf(aFile)}|${aSolo.join(",")}`).toString(16)}`
    let lastFile = ""
    const source = {
      peekRenderInput: async (aFile: string) => { lastFile = aFile; return xmlOf(aFile) },
      gnauralContentHashFor: (_aXml: string, aSolo: readonly number[]) => hashOf(lastFile, aSolo),
      acquire: async (aFile: string, _aKind: string, aSolo: readonly number[]): Promise<SpectrogramWavHandle> => ({
        wavPath: `${aFile}.wav`, fileKind: "gnaural", rendered: true, mtimeMs: 0, ownedWav: true,
        contentHash: hashOf(aFile, aSolo), renderInputXml: xmlOf(aFile), release: async () => undefined,
      }),
      renderRangeToWav: async (_aFile: string, _aSolo: readonly number[], aFrom: number, aTo: number, aOut: string) => {
        writeFileSync(aOut, "chunk")
        frames = Math.round((aTo - aFrom) * RATE)
        return { firstFrame: Math.round(aFrom * RATE), frameCount: frames }
      },
      registerWavAssembly: () => undefined,
      dispose: async () => undefined,
    }
    const channelOf = new Map<string, string>()
    const worker = {
      // Не async: сбой закрытия — бросок самого вызова, мимо `.catch` на обещании.
      send: (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
        const id = String(aCommand.analysisId)
        if (aCommand.cmd === "close-analysis" && failClose) throw new Error("worker is gone")
        if (aCommand.cmd === "open-analysis") {
          const window = Number(aCommand.window)
          channelOf.set(id, String(aCommand.channel ?? 0))
          return Promise.resolve({
            ok: true, sampleRate: RATE, windowSize: window, hopSize: 512, fftLength: window, zeroPaddingFactor: 1,
            binCount: window / 2 + 1, frameCount: Math.floor((SEC * RATE - window) / 512) + 1, durationS: SEC,
            channelCount: 1, data: "magnitude", fscale: "linear", scale: "db", startHz: 0, stopHz: 22050, mode: "mono",
            samplesKey: `${String(aCommand.tileContentHash)}#${channelOf.get(id)}`, mapped: true,
          } as WorkerResponse)
        }
        if (aCommand.cmd === "patch-analysis") {
          return Promise.resolve({
            ok: true, samplesKey: `${String(aCommand.tileContentHash)}#${channelOf.get(id)}`, mapped: true, sampleCount: frames,
          } as WorkerResponse)
        }
        return Promise.resolve({ ok: true } as WorkerResponse)
      },
      shutdown: async () => undefined,
    }
    const session = new SpectrogramSession({
      resolveSource: async (aMessage) => ({ filePath: join(dir, aMessage.filePath ?? ""), fileKind: "gnaural" }),
      audioSource: source as unknown as SpectrogramAudioSource,
      workerManager: worker as unknown as SpectrogramWorkerManager,
      ownsDependencies: false,
      chunkTempDir: join(dir, "chunks"),
      diag: (aLine) => diag.push(aLine),
      // Пределы сессия читает ровно один раз на проверку — это и есть счётчик проверок.
      analysisMemory: () => { checks += 1; return aLimits() },
    })
    interface Graph { readonly file: string; readonly channel?: number; readonly solo?: readonly number[] }
    const open = async (aGraph: Graph): Promise<string> =>
      analysisIdOf(await session.handle({
        type: "spectrogram:open", requestId: `open-${(requestSeq += 1)}`, filePath: aGraph.file, window: 2048, hop: 512,
        ...(aGraph.channel === undefined ? {} : { channel: aGraph.channel }),
        ...(aGraph.solo === undefined ? {} : { soloVoiceIds: [...aGraph.solo] }),
      } as never))
    const close = async (aId: string): Promise<void> => {
      expect((await session.handle({ type: "spectrogram:close", requestId: `close-${(requestSeq += 1)}`, analysisId: aId })).type)
        .toBe("spectrogram:closed")
    }
    return {
      session, diag, open, close,
      checks: () => checks,
      chunkBytes: () => frames * 4,
      failClose: () => { failClose = true },
      patches: () => diag.filter((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges=")).length,
      /** «Сохранить»: файл изменился, ВСЕ его графики закрываются и открываются заново. */
      save: async (aFile: string, aGraphs: readonly { readonly id: string; readonly graph: Graph }[]): Promise<string[]> => {
        edits.set(join(dir, aFile), (edits.get(join(dir, aFile)) ?? 0) + 1)
        for (const { id } of aGraphs) await close(id)
        const ids: string[] = []
        for (const { graph } of aGraphs) ids.push(await open(graph))
        return ids
      },
      /** Дождаться проверок (по счётчику); false — за 10 с не пришли. */
      waitChecks: async (aCount: number): Promise<boolean> => {
        for (let k = 0; k < 1000 && checks < aCount; k += 1) await sleep(10)
        await sleep(20) // сам шаг очереди, прочитавший пределы, ещё закрывает анализы
        return checks >= aCount
      },
    }
  }
  const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))
  const budget = (aChunks: number, aKeepClosedShown = false) => () =>
    ({ keepClosedShown: aKeepClosedShown, budgetBytes: chunkBytes * aChunks })
  const GONE = "no active analysis; send spectrogram:open first"

  test("premise: a patch costs exactly its chunk", async () => {
    const r = rig(() => ({ keepClosedShown: false, budgetBytes: 1e12 }))
    try {
      const graph = { file: "measure.gnaural" }
      const id = await r.open(graph)
      expect(await r.save("measure.gnaural", [{ id, graph }])).toEqual([id])
      expect(r.patches()).toBe(1)
      chunkBytes = r.chunkBytes()
      expect(chunkBytes).toBeGreaterThan(0)
    } finally {
      await r.session.dispose()
    }
  }, 30_000)

  test.concurrent("a patch takes the sum past the budget: the oldest background analysis goes with no new open, the shown one stays", async () => {
    const r = rig(budget(1.5))
    try {
      const back = { file: "back.gnaural" }
      const [backId] = await r.save("back.gnaural", [{ id: await r.open(back), graph: back }])
      const shown = { file: "shown.gnaural" }
      const shownId = await r.open(shown)
      const before = r.checks()
      expect(await r.save("shown.gnaural", [{ id: shownId, graph: shown }])).toEqual([shownId])
      expect(r.patches()).toBe(2)
      expect(r.checks()).toBe(before) // ни одной новой регистрации — вытеснять было некому
      expect(await r.waitChecks(before + 1)).toBe(true)
      expect(await tileVerdicts(r.session, [backId!, shownId])).toEqual([GONE, "alive"])
    } finally {
      await r.session.dispose()
    }
  }, 30_000)

  test.concurrent("L and R of one file over the budget: both stay alive and every save is a patch", async () => {
    const r = rig(budget(0.5))
    try {
      const graphs = [0, 1].map((channel) => ({ file: "stereo.gnaural", channel }))
      const ids = [await r.open(graphs[0]!), await r.open(graphs[1]!)]
      const pairs = ids.map((id, k) => ({ id, graph: graphs[k]! }))
      const before = r.checks()
      expect(await r.save("stereo.gnaural", pairs)).toEqual(ids)
      expect(await r.waitChecks(before + 1)).toBe(true)
      expect(await r.save("stereo.gnaural", pairs)).toEqual(ids)
      expect(await r.waitChecks(before + 2)).toBe(true)
      expect(r.patches()).toBe(4)
      expect(await tileVerdicts(r.session, ids)).toEqual(["alive", "alive"])
    } finally {
      await r.session.dispose()
    }
  }, 30_000)

  test.concurrent("several patches in a row, then work on the file: one check, once it is quiet", async () => {
    const r = rig(budget(100))
    try {
      const graph = { file: "burst.gnaural" }
      const id = await r.open(graph)
      const before = r.checks()
      for (let k = 0; k < 3; k += 1) expect(await r.save("burst.gnaural", [{ id, graph }])).toEqual([id])
      expect(r.patches()).toBe(3)
      for (let k = 0; k < 4; k += 1) { // 2,8 с работы над файлом с паузами короче срока тишины
        await sleep(700)
        expect(await tileVerdicts(r.session, [id])).toEqual(["alive"])
      }
      expect(r.checks()).toBe(before)
      expect(await r.waitChecks(before + 1)).toBe(true)
      await sleep(1700)
      expect(r.checks()).toBe(before + 1)
    } finally {
      await r.session.dispose()
    }
  }, 30_000)

  /** Показанный файл: прежний набор соло залатан и закрыт, затем правка общего микса переводит сумму за предел. */
  const closedSolo = async (aKeepClosedShown: boolean) => {
    const r = rig(budget(1.5, aKeepClosedShown))
    const mix = { file: "solo.gnaural" }
    const solo = { file: "solo.gnaural", solo: [0] }
    const mixId = await r.open(mix)
    const soloId = await r.open(solo)
    expect(await r.save("solo.gnaural", [{ id: soloId, graph: solo }])).toEqual([soloId])
    await r.close(soloId)
    const before = r.checks()
    expect(await r.save("solo.gnaural", [{ id: mixId, graph: mix }])).toEqual([mixId])
    expect(await r.waitChecks(before + 1)).toBe(true)
    const verdicts = await tileVerdicts(r.session, [mixId, soloId])
    await r.session.dispose()
    return { verdicts, diag: r.diag }
  }

  test.concurrent("the shown file's previous solo set (no open graph) goes", async () => {
    expect((await closedSolo(false)).verdicts).toEqual(["alive", GONE])
  }, 30_000)

  test.concurrent("«do not free» (keepClosedShown) is honoured: the previous solo set stays", async () => {
    const { verdicts, diag } = await closedSolo(true)
    expect(verdicts).toEqual(["alive", "alive"])
    expect(diag.some((aLine) => aLine.startsWith("analysis budget exceeded, only shown files left"))).toBe(true)
  }, 30_000)

  test.concurrent("a failing eviction does not break the patch's answer or the next check", async () => {
    const r = rig(budget(1.5))
    try {
      const back = { file: "fail-back.gnaural" }
      await r.save("fail-back.gnaural", [{ id: await r.open(back), graph: back }])
      const shown = { file: "fail-shown.gnaural" }
      const id = await r.open(shown)
      r.failClose()
      const before = r.checks()
      expect(await r.save("fail-shown.gnaural", [{ id, graph: shown }])).toEqual([id])
      expect(await r.waitChecks(before + 1)).toBe(true)
      expect(r.diag.filter((aLine) => aLine.startsWith("budget check after patch FAILED: worker is gone"))).toHaveLength(1)
      expect(await r.save("fail-shown.gnaural", [{ id, graph: shown }])).toEqual([id])
      expect(await r.waitChecks(before + 2)).toBe(true)
      expect(await tileVerdicts(r.session, [id])).toEqual(["alive"])
    } finally {
      await r.session.dispose().catch(() => undefined) // закрытие анализов при завершении падает тем же сбоем
    }
  }, 30_000)

  test.concurrent("a session disposed while the check waits makes none", async () => {
    const r = rig(budget(0.5))
    const graph = { file: "disposed.gnaural" }
    const id = await r.open(graph)
    expect(await r.save("disposed.gnaural", [{ id, graph }])).toEqual([id])
    const before = r.checks()
    await r.session.dispose()
    await sleep(2200)
    expect(r.checks()).toBe(before)
    expect(r.diag.filter((aLine) => aLine.startsWith("budget check"))).toEqual([])
  }, 30_000)
})
