// analysis-memory AMS1.1 (F-0131, QA-I84 в уточнённой редакции): закрытые клиентом анализы ПОКАЗАННОГО файла
// вытесняются бюджетом памяти; график на экране свой анализ не теряет.
//
// Замер триажа (2026-11-22, настоящая сессия, подставные рендер и воркер): общий спектр открыт, 40 раз открыть
// соло-спектр с новым набором голосов и закрыть прежний — в воркере 11/21/31 анализ ≈ 2,9/5,6/8,2 ГБ после
// 10/20/30 смен, след «only shown files left — nothing evicted». Показанный файл был исключён из обоих пределов
// ЦЕЛИКОМ (F-0107, F-0118), а `spectrogram:close` анализ не освобождал (тёплый LRU, SF7.3).
//
// Теперь (AMS-D1, AMS-D3): сессия ведёт у анализа счёт открытых графиков (open и тёплое попадание +1, close −1);
// анализ со счётом больше нуля у показанного файла не вытесняется, со счётом ноль — вытесняется по бюджету,
// давнейший первым. Режим «не освобождать» и порог — инъекция `analysisMemory` (AMS-D2; настройка — AMS1.2).
//
// Без Gnaural.exe и воркера: подставные источник (у каждого набора соло — своя копия звука, как в приложении) и
// воркер (одна копия `samplesKey` на содержимое, как настоящий после SWR3.1).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

import type { SpectrogramAudioSource, SpectrogramWavHandle } from "./spectrogram-audio-source"
import type { SpectrogramWorkerManager, WorkerResponse } from "./spectrogram-bridge"
import { createGnauralSettingsStore, readAnalysisMemoryLimits } from "./gnaural-settings"
import { checkNewProjectDefaults } from "./noname-template"
import { SpectrogramSession, type AnalysisMemoryLimits } from "./spectrogram-session"
import type { SpectrogramServerMessage } from "./protocol"

const RATE = 44100
/** 25-минутный трек: 1500 с × 44100 × 4 байта = 264,6 МБ на копию — «около 265 МБ» триажа. */
const DURATION_SEC = 1500
const COPY_BYTES = DURATION_SEC * RATE * 4
const GB = 1_000_000_000
/** Сколько копий звука помещается в бюджет — выведено, а не написано рукой. */
const copiesIn = (aBudgetBytes: number): number => Math.floor(aBudgetBytes / COPY_BYTES)
/** Смен набора соло — как в пробе триажа. */
const SWAPS = 40

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Два бинауральных голоса по шесть точек (как в spectrogram-session-reconfigure.test.ts): правка громкости точки 3
 * первого голоса локальна — заплатка IR8.2 её берёт. Набор соло входит в адрес содержимого (gnauralContentHashFor).
 */
const scheduleXml = (aEdit: number): string => {
  const entries = [0, 1, 2, 3, 4, 5]
    .map((k) => {
      const volume = k === 3 && aEdit > 0 ? 0.5 + aEdit / 10 : 0.5
      return `<entry duration="8" basefreq="${200 + k * 10}" beatfreq="${4 + k}" volume_left="${volume}" volume_right="${volume}"/>`
    })
    .join("")
  const steady = '<entry duration="8" basefreq="300" beatfreq="6" volume_left="0.4" volume_right="0.4"/>'.repeat(6)
  const voice = (id: number, body: string): string =>
    `<voice><id>${id}</id><type>0</type><description>v${id}</description>` +
    `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${body}</entries></voice>`
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>analysis-memory</title>' +
    "<loops>1</loops><overallvolume_left>1.0</overallvolume_left>" +
    "<overallvolume_right>1.0</overallvolume_right><stereoswap>0</stereoswap>" +
    voice(0, entries) +
    voice(1, steady) +
    "</gnaural>"
  )
}

interface Harness {
  readonly session: SpectrogramSession
  readonly diag: string[]
  readonly filePath: string
  readonly state: { edit: number }
  /** WMM2.1: every command the session sent the worker, in order. */
  readonly commands: Record<string, unknown>[]
  /** WMM2.1: frames of the last chunk the source rendered for a patch (what the worker would write). */
  chunkFrames(): number
  open(aSolo?: readonly number[], aWindow?: number): Promise<Extract<SpectrogramServerMessage, { type: "spectrogram:opened" }>>
  close(aAnalysisId: string): Promise<void>
  alive(aIds: readonly string[]): Promise<boolean[]>
  dispose(): Promise<void>
}

/**
 * `aMapped` (wav-memory-map WMM2.1): the worker answers as the real one does for a WAV it maps (`mapInput`, since
 * WMM1.1) — `mapped: true`, the samples in the file, not in private memory; a patch lays its chunk over the mapping
 * (WMM1.2) and reports the samples it wrote. Without it — copies, as before.
 */
const harness = (aMemory?: AnalysisMemoryLimits | (() => AnalysisMemoryLimits), aMapped = false): Harness => {
  const dir = mkdtempSync(join(tmpdir(), "ams11-memory-"))
  dirs.push(dir)
  const filePath = join(dir, "forest.gnaural")
  writeFileSync(filePath, "")
  const state = { edit: 0 }
  const hashOf = (aXml: string, aSolo: readonly number[]): string => `h${Bun.hash(`${aXml}|${aSolo.join(",")}`).toString(16)}`
  const commands: Record<string, unknown>[] = []
  let chunkFrames = 0

  const worker = {
    send: async (aCommand: Record<string, unknown>): Promise<WorkerResponse> => {
      commands.push(aCommand)
      const mapped = aMapped && aCommand.mapInput === true
      if (aCommand.cmd === "open-analysis") {
        const window = Number(aCommand.window)
        return {
          ok: true, sampleRate: RATE, windowSize: window, hopSize: 512, fftLength: window, zeroPaddingFactor: 1,
          binCount: window / 2 + 1, frameCount: Math.floor((DURATION_SEC * RATE - window) / 512) + 1,
          durationS: DURATION_SEC, channelCount: 1, data: "magnitude", fscale: "linear", scale: "db",
          startHz: 0, stopHz: 22050, mode: "mono", samplesKey: `c:${String(aCommand.tileContentHash)}#0`,
          ...(mapped ? { mapped: true, mappedBytes: COPY_BYTES } : {}),
        } as WorkerResponse
      }
      if (aCommand.cmd === "patch-analysis") {
        return {
          ok: true, samplesKey: `p:${String(aCommand.tileContentHash)}#0`,
          ...(aMapped ? { mapped: true, sampleCount: chunkFrames } : {}),
        } as WorkerResponse
      }
      return { ok: true } as WorkerResponse
    },
    shutdown: async () => undefined,
  }

  let acquired = 0
  const source = {
    peekRenderInput: async () => scheduleXml(state.edit),
    gnauralContentHashFor: (aXml: string, aSolo: readonly number[]) => hashOf(aXml, aSolo),
    acquire: async (_file: string, _kind: string, aSolo: readonly number[]): Promise<SpectrogramWavHandle> => {
      const xml = scheduleXml(state.edit)
      acquired += 1
      return {
        wavPath: join(dir, `full-${acquired}.wav`), fileKind: "gnaural", rendered: true, mtimeMs: 0,
        // WMM2.1 (WMM-D4): a render is the program's own WAV — the session asks the worker to map it.
        ownedWav: true,
        contentHash: hashOf(xml, aSolo), renderInputXml: xml, release: async () => undefined,
      }
    },
    renderRangeToWav: async (_file: string, _solo: readonly number[], aStartSec: number, aEndSec: number, aOut: string) => {
      writeFileSync(aOut, Buffer.alloc(64, 1))
      chunkFrames = Math.round((aEndSec - aStartSec) * RATE)
      return { firstFrame: Math.round(aStartSec * RATE), frameCount: chunkFrames }
    },
    registerWavAssembly: () => undefined,
    dispose: async () => undefined,
  }

  const diag: string[] = []
  const session = new SpectrogramSession({
    resolveSource: async () => ({ filePath, fileKind: "gnaural" }),
    audioSource: source as unknown as SpectrogramAudioSource,
    workerManager: worker as unknown as SpectrogramWorkerManager,
    ownsDependencies: false,
    chunkTempDir: join(dir, "chunk-temp"),
    diag: (aLine) => diag.push(aLine),
    ...(aMemory === undefined ? {} : { analysisMemory: typeof aMemory === "function" ? aMemory : () => aMemory }),
  })

  let seq = 0
  return {
    session,
    diag,
    filePath,
    state,
    commands,
    chunkFrames: () => chunkFrames,
    open: async (aSolo, aWindow = 2048) => {
      const reply = await session.handle({
        type: "spectrogram:open", requestId: `o${(seq += 1)}`, window: aWindow, hop: 512,
        ...(aSolo === undefined ? {} : { soloVoiceIds: [...aSolo] }),
      })
      if (reply.type !== "spectrogram:opened") throw new Error(`expected opened, got ${JSON.stringify(reply)}`)
      return reply
    },
    close: async (aAnalysisId) => {
      const reply = await session.handle({ type: "spectrogram:close", requestId: `c${(seq += 1)}`, analysisId: aAnalysisId })
      expect(reply.type).toBe("spectrogram:closed")
    },
    alive: async (aIds) => {
      const verdicts: boolean[] = []
      for (const analysisId of aIds) {
        const reply = await session.handle({
          type: "spectrogram:point-query", requestId: `p${(seq += 1)}`, analysisId, timeSec: 1, frequencyHz: 100,
        })
        verdicts.push(reply.type === "spectrogram:point") // только настоящий ответ точки — живой анализ
      }
      return verdicts
    },
    dispose: async () => {
      await session.dispose()
    },
  }
}

/**
 * Проба триажа: общий спектр открыт; SWAPS раз открыть соло-спектр с новым набором и закрыть прежний — как
 * график полосы при смене приглушения голосов. Возвращает id общего спектра, всех соло по порядку и текущего.
 */
const soloSwaps = async (h: Harness): Promise<{ readonly mix: string; readonly solos: string[] }> => {
  const mix = (await h.open()).analysis.analysisId
  const solos: string[] = []
  for (let k = 1; k <= SWAPS; k += 1) {
    solos.push((await h.open([k])).analysis.analysisId)
    if (solos.length > 1) await h.close(solos.at(-2)!)
  }
  return { mix, solos }
}

const countTrue = (aFlags: readonly boolean[]): number => aFlags.filter(Boolean).length
const nothingEvicted = (aDiag: readonly string[]): boolean =>
  aDiag.some((aLine) => aLine.startsWith("analysis budget exceeded, only shown files left — nothing evicted"))

describe("F-0131: закрытые анализы показанного файла освобождаются бюджетом (AMS-D1)", () => {
  test("40 смен соло при открытом общем спектре: живых копий не больше бюджета, общий спектр и текущий соло живы", async () => {
    const h = harness()
    try {
      const { mix, solos } = await soloSwaps(h)
      const current = solos.at(-1)!
      expect(await h.alive([mix, current])).toEqual([true, true])
      // Бюджет 3 ГБ (умолчание): всего копий — сколько помещается; две из них — графики на экране.
      const closedAlive = countTrue(await h.alive(solos.slice(0, -1)))
      expect(closedAlive).toBe(copiesIn(3 * GB) - 2)
      // Давнейшие закрытые ушли первыми: живые — это последние закрытые.
      expect(await h.alive(solos.slice(-1 - closedAlive, -1))).toEqual(Array(closedAlive).fill(true))
      expect(h.diag.filter((aLine) => aLine.startsWith("analysis evicted reason=budget")).length).toBe(SWAPS - 1 - closedAlive)
      expect(nothingEvicted(h.diag)).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("соседний график на том же анализе (тёплое попадание) не теряет его после close первого", async () => {
    const h = harness()
    try {
      const first = (await h.open()).analysis.analysisId
      const second = (await h.open()).analysis.analysisId
      expect(second).toBe(first) // тот же анализ — второй график общего спектра
      await h.close(first)
      // Дальше 40 смен соло: бюджет вытесняет закрытые, общий спектр рисует второй график.
      const solos: string[] = []
      for (let k = 1; k <= SWAPS; k += 1) {
        solos.push((await h.open([k])).analysis.analysisId)
        if (solos.length > 1) await h.close(solos.at(-2)!)
      }
      expect(await h.alive([first, solos.at(-1)!])).toEqual([true, true])
      expect(countTrue(await h.alive(solos.slice(0, -1)))).toBe(copiesIn(3 * GB) - 2)
    } finally {
      await h.dispose()
    }
  })

  test("закрыть больше, чем открыто, нельзя: счёт не уходит ниже нуля, повторное открытие защищает снова", async () => {
    const h = harness()
    try {
      const mix = (await h.open()).analysis.analysisId
      await h.close(mix)
      await h.close(mix) // лишний close (график размонтирован после смены параметров) — без последствий
      expect((await h.open()).analysis.analysisId).toBe(mix) // тёплое попадание: снова на экране
      const solos: string[] = []
      for (let k = 1; k <= SWAPS; k += 1) {
        solos.push((await h.open([k])).analysis.analysisId)
        if (solos.length > 1) await h.close(solos.at(-2)!)
      }
      expect(await h.alive([mix, solos.at(-1)!])).toEqual([true, true])
    } finally {
      await h.dispose()
    }
  })

  test("Save с локальной правкой: закрытый перед переоткрытием анализ — свежайший закрытый; тот же id, патч прошёл", async () => {
    const h = harness()
    try {
      const { mix } = await soloSwaps(h)
      // «Сохранить»: клиент закрывает общий спектр (кадр держит), файл правится, а до переоткрытия общего спектра
      // успевает открыться новый набор соло — его регистрация вытесняет по бюджету.
      await h.close(mix)
      h.state.edit = 1
      await h.open([SWAPS + 1])
      const patchesBefore = h.diag.filter((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges=")).length
      const reopened = await h.open()
      expect(reopened.analysis.analysisId).toBe(mix)
      expect(h.diag.filter((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges=")).length).toBe(patchesBefore + 1)
      expect(await h.alive([mix])).toEqual([true])
    } finally {
      await h.dispose()
    }
  })
})

describe("F-0131: настройка — режим «не освобождать» и порог (AMS-D2)", () => {
  test("«не освобождать»: прежнее поведение — показанный файл не вытесняется, след говорит «nothing evicted»", async () => {
    const h = harness({ keepClosedShown: true, budgetBytes: 3 * GB })
    try {
      const { mix, solos } = await soloSwaps(h)
      expect(await h.alive([mix, ...solos])).toEqual(Array(SWAPS + 1).fill(true))
      expect(h.diag.filter((aLine) => aLine.startsWith("analysis evicted"))).toEqual([])
      expect(nothingEvicted(h.diag)).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  test("порог 10 ГБ держит больше закрытых, чем 3 ГБ", async () => {
    const h = harness({ keepClosedShown: false, budgetBytes: 10 * GB })
    try {
      const { mix, solos } = await soloSwaps(h)
      expect(await h.alive([mix, solos.at(-1)!])).toEqual([true, true])
      const closedAlive = countTrue(await h.alive(solos.slice(0, -1)))
      expect(closedAlive).toBe(copiesIn(10 * GB) - 2)
      expect(closedAlive).toBeGreaterThan(copiesIn(3 * GB) - 2)
    } finally {
      await h.dispose()
    }
  })

  test("инъекция читается в момент вытеснения: смена порога действует на следующем открытии", async () => {
    const memory = { keepClosedShown: true, budgetBytes: 3 * GB }
    const h = harness(memory)
    try {
      const { mix, solos } = await soloSwaps(h)
      expect(countTrue(await h.alive(solos))).toBe(SWAPS)
      memory.keepClosedShown = false // пользователь выключил «не освобождать» — без перезапуска
      const next = (await h.open([SWAPS + 1])).analysis.analysisId
      await h.close(solos.at(-1)!)
      expect(await h.alive([mix, next])).toEqual([true, true])
      // При вытеснении на экране три графика (общий, прежний соло, новый): закрытых осталось copiesIn − 3. Прежний
      // соло закрыт ПОСЛЕ вытеснения и ещё жив — среди solos живых copiesIn − 3 + 1.
      expect(countTrue(await h.alive(solos))).toBe(copiesIn(3 * GB) - 3 + 1)
    } finally {
      await h.dispose()
    }
  })
})

// AMS1.2 (AMS-D2): проводка модуля — сессия спрашивает пределы у стора настроек компонента (readAnalysisMemoryLimits —
// та же функция, что отдаёт server-module.ts контексту ws) в момент вытеснения: смена в файле действует на
// следующем открытии без перезапуска.
// wav-memory-map WMM2.1 (F-0138, WMM-D7): бюджет 3 ГБ — частная память воркера. Отображённый WAV лежит в файле (система
// отдаёт его страницы без свопа), в бюджет попадают только участки заплаток поверх отображения.
const budgetLines = (aDiag: readonly string[]): string[] =>
  aDiag.filter((aLine) => aLine.startsWith("analysis budget exceeded, only shown files left — nothing evicted"))
const decodedMbOf = (aLine: string): number => Number(/ decodedMB=(\d+) /.exec(aLine)?.[1] ?? Number.NaN)

describe("WMM2.1: бюджет считает только частную память (WMM-D7)", () => {
  test("отображённые открытия не занимают бюджет: 40 смен соло — все анализы живы, вытеснений нет; mapInput в каждом открытии", async () => {
    const h = harness(undefined, true)
    try {
      const { mix, solos } = await soloSwaps(h)
      expect(await h.alive([mix, ...solos])).toEqual(Array(SWAPS + 1).fill(true))
      expect(h.diag.filter((aLine) => aLine.startsWith("analysis evicted"))).toEqual([])
      expect(budgetLines(h.diag)).toEqual([])
      const opens = h.commands.filter((aCommand) => aCommand.cmd === "open-analysis")
      expect(opens.length).toBe(SWAPS + 1)
      expect(opens.every((aCommand) => aCommand.mapInput === true)).toBe(true)
      // След открытия: отображено, частной памяти воркер не назвал, отображённых — копия файла.
      const openLines = h.diag.filter((aLine) => aLine.startsWith("open solo=") && aLine.includes(" analysisMs="))
      expect(openLines.length).toBe(SWAPS + 1)
      const mappedMb = (COPY_BYTES / (1024 * 1024)).toFixed(1)
      expect(openLines.every((aLine) => aLine.endsWith(` mapped=1 decodedMB=0 mappedMB=${mappedMb}`))).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  test("контроль: копии (воркер не отображает) — тот же прогон вытесняет закрытые по бюджету, след mapped=0", async () => {
    const h = harness()
    try {
      const { solos } = await soloSwaps(h)
      expect(countTrue(await h.alive(solos.slice(0, -1)))).toBe(copiesIn(3 * GB) - 2)
      const openLines = h.diag.filter((aLine) => aLine.startsWith("open solo=") && aLine.includes(" analysisMs="))
      expect(openLines.every((aLine) => aLine.endsWith(" mapped=0 decodedMB=0 mappedMB=0"))).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  test("заплатка отображённого анализа — в бюджете ровно кусок; у копии — копия целиком", async () => {
    // Порог 1 байт и «не освобождать»: любое ненулевое превышение пишет строку с decodedMB, ничего не вытесняя.
    const run = async (aMapped: boolean): Promise<{ beforePatch: string[]; afterPatch: string[]; chunkBytes: number }> => {
      const h = harness({ keepClosedShown: true, budgetBytes: 1 }, aMapped)
      try {
        const mix = (await h.open()).analysis.analysisId
        await h.open([1])
        const beforePatch = budgetLines(h.diag)
        await h.close(mix)
        h.state.edit = 1
        const reopened = await h.open()
        expect(reopened.analysis.analysisId).toBe(mix) // тот же id — патч, а не новое открытие
        expect(h.diag.some((aLine) => aLine.startsWith("patch ") && aLine.includes("ranges="))).toBe(true)
        await h.open([2])
        return { beforePatch, afterPatch: budgetLines(h.diag).slice(beforePatch.length), chunkBytes: h.chunkFrames() * 4 }
      } finally {
        await h.dispose()
      }
    }
    const mapped = await run(true)
    expect(mapped.chunkBytes).toBeGreaterThan(0)
    expect(mapped.beforePatch).toEqual([]) // два отображённых анализа — ноль частной памяти
    expect(mapped.afterPatch.length).toBeGreaterThan(0)
    expect(decodedMbOf(mapped.afterPatch.at(-1)!)).toBe(Math.round(mapped.chunkBytes / 1e6))
    const copies = await run(false)
    expect(decodedMbOf(copies.beforePatch.at(-1)!)).toBe(Math.round((2 * COPY_BYTES) / 1e6))
    expect(decodedMbOf(copies.afterPatch.at(-1)!)).toBe(Math.round((3 * COPY_BYTES) / 1e6))
  })
})

describe("AMS1.2: сессия поверх настоящего стора настроек", () => {
  test("«не освобождать» в сторе держит всё; выключили и опустили порог до 2 ГБ — следующее открытие освобождает", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "ams12-store-"))
    dirs.push(runtimeDir)
    const store = createGnauralSettingsStore({ runtimeDir, checkNewProjectDefaults })
    store.updateAnalysisMemory({ keepClosedShown: true, budgetGb: 3 })
    const h = harness(() => readAnalysisMemoryLimits(store))
    try {
      const { mix, solos } = await soloSwaps(h)
      expect(countTrue(await h.alive(solos))).toBe(SWAPS)
      store.updateAnalysisMemory({ keepClosedShown: false, budgetGb: 2 })
      const next = (await h.open([SWAPS + 1])).analysis.analysisId
      expect(await h.alive([mix, solos.at(-1)!, next])).toEqual([true, true, true])
      // На экране три графика при вытеснении — закрытых живо copiesIn(2 ГБ) − 3.
      expect(countTrue(await h.alive(solos.slice(0, -1)))).toBe(copiesIn(2 * GB) - 3)
      expect(h.diag.some((aLine) => aLine.includes("budgetMB=2000"))).toBe(true)
    } finally {
      await h.dispose()
    }
  })
})
