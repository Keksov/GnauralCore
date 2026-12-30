// ЗАМОК pcm-viz PCV3.3 (PCV-D21): уровни набора голосов по рендеру движка — против формулы, и без лишнего чтения.
//
// Что запирается:
//   * мера — та же, что у сводки клипа: ведро 2205 кадров, RMS слышимый (сдвиг нуля не уровень), каналы —
//     sqrt((rmsL² + rmsR²) / 2); хвост неполного ведра — по своим кадрам; чтение кусками даёт то же, что целиком;
//   * сервис: повтор той же пары «путь + набор» с тем же отпечатком рендера — без чтения WAV; новый отпечаток —
//     новое чтение; рендер отпускается всегда; пустой набор — отказ (у рендера пустой набор = ВЕСЬ микс);
//   * score-levels-wait SLW-D2 (F-0144): рендер дольше срока ожидания — ответ «ещё считается», рендер продолжается
//     и не повторяется (переспрос присоединяется к идущему или берёт его готовые уровни); готовый рендер — уровни с
//     первого ответа; сбой рендера после ответа «ещё считается» не падает необработанным, его сообщает переспрос;
//   * score-levels-wait SLW-D6 (SLW1.4): удержание — `SOLO_LEVELS_POLL_MS` = 1 000 мс (выбор владельца), ответ
//     «ещё считается» несёт ход работы (SLW-D5); ход, застой, одна работа на ключ и «остановлено» по настоящей цепочке
//     пропуска — score-levels-wait-render-pass.test.ts.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CLIP_SUMMARY_BUCKET_FRAMES } from "./clip-summary"
import {
  SOLO_LEVELS_POLL_MS,
  decodeClipSummaryPeaks,
  type AudioSoloLevels,
  type AudioSoloLevelsResponse,
} from "./protocol"
import { FIRST_ATTEMPT_TIMEOUT_MS } from "../ui/resilient-request"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { RenderAbortedError } from "./render-pass"
import { createSoloLevelsService, soloLevelsFromWav, type SoloLevelsAcquire } from "./solo-levels"
import { SpectrogramAudioSource } from "./spectrogram-audio-source"

const FS = 44100
const dir = mkdtempSync(join(tmpdir(), "pcv33-solo-levels-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Стерео 44100/16 — формат выхода движка. */
const writeEngineWav = (aPath: string, aFrames: number, aLeft: (i: number) => number, aRight: (i: number) => number): void => {
  const dataBytes = aFrames * 4
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write("WAVE", 8); buf.write("fmt ", 12)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(FS, 24)
  buf.writeUInt32LE(FS * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(dataBytes, 40)
  const q = (v: number): number => Math.max(-32768, Math.min(32767, Math.round(v * 32768)))
  for (let f = 0; f < aFrames; f += 1) {
    buf.writeInt16LE(q(aLeft(f)), 44 + f * 4)
    buf.writeInt16LE(q(aRight(f)), 44 + f * 4 + 2)
  }
  writeFileSync(aPath, buf)
}
const sine = (aAmplitude: number, aHz: number) => (i: number): number => aAmplitude * Math.sin(2 * Math.PI * aHz * i / FS)
/** Ответ с уровнями; «ещё считается» здесь — провал проверки. */
const ready = (aResponse: AudioSoloLevelsResponse): AudioSoloLevels => {
  if (aResponse.pending === true) throw new Error(`ожидались уровни, а пришло «ещё считается»: ${JSON.stringify(aResponse)}`)
  return aResponse
}
const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

describe("PCV-D21: soloLevelsFromWav — против формулы", () => {
  test("синусы A в левом и B в правом со сдвигом нуля: ведро = sqrt((A²/2 + B²/2) / 2), сдвиг нуля не уровень", async () => {
    // 1000 Гц и 2000 Гц — целое число периодов в ведре 50 мс: формула точна до квантования 16 бит.
    const path = join(dir, "tones.wav")
    const frames = CLIP_SUMMARY_BUCKET_FRAMES * 10
    writeEngineWav(path, frames, (i) => 0.1 + sine(0.5, 1000)(i), (i) => -0.05 + sine(0.2, 2000)(i))
    const { frameCount, rms } = await soloLevelsFromWav(path)
    expect(frameCount).toBe(frames)
    expect(rms.length).toBe(10)
    const expected = Math.sqrt((0.5 ** 2 / 2 + 0.2 ** 2 / 2) / 2)
    for (const v of rms) expect(Math.abs(v - expected)).toBeLessThan(1e-3)
  })

  test("хвост неполного ведра — по своим кадрам; чтение кусками (больше одного буфера) — как целиком", async () => {
    const path = join(dir, "tail.wav")
    // 600 вёдер — больше одного куска чтения; хвост — четверть ведра громче остального.
    const full = CLIP_SUMMARY_BUCKET_FRAMES * 600
    const tail = Math.floor(CLIP_SUMMARY_BUCKET_FRAMES / 4)
    writeEngineWav(path, full + tail, (i) => (i < full ? sine(0.25, 1000)(i) : 0.6 * (i % 2 === 0 ? 1 : -1)), () => 0)
    const { rms } = await soloLevelsFromWav(path)
    expect(rms.length).toBe(601)
    expect(Math.abs(rms[0]! - Math.sqrt(0.25 ** 2 / 2 / 2))).toBeLessThan(1e-3)
    expect(Math.abs(rms[599]! - rms[0]!)).toBeLessThan(1e-4) // буфер на стыке кусков ничего не путает
    expect(Math.abs(rms[600]! - Math.sqrt(0.6 ** 2 / 2))).toBeLessThan(2e-3) // меандр ±0.6 — только хвост
  })

  test("тишина — нули; пустой рендер — ноль вёдер", async () => {
    const silent = join(dir, "silent.wav")
    writeEngineWav(silent, CLIP_SUMMARY_BUCKET_FRAMES * 3, () => 0, () => 0)
    expect([...(await soloLevelsFromWav(silent)).rms]).toEqual([0, 0, 0])
    const empty = join(dir, "empty.wav")
    writeEngineWav(empty, 0, () => 0, () => 0)
    expect((await soloLevelsFromWav(empty)).rms.length).toBe(0)
  })
})

describe("PCV-D21: служба уровней", () => {
  const wav = join(dir, "service.wav")
  writeEngineWav(wav, CLIP_SUMMARY_BUCKET_FRAMES * 4, sine(0.4, 1000), sine(0.4, 1000))

  const makeService = () => {
    const calls: { file: string; solo: readonly number[] }[] = []
    let released = 0
    let hash = "h1"
    let wavPath = wav
    const service = createSoloLevelsService({
      acquire: async (aFile, aSolo) => {
        calls.push({ file: aFile, solo: aSolo })
        return { wavPath, contentHash: hash, release: async () => { released += 1 } }
      },
    })
    return {
      service, calls,
      released: () => released,
      setHash: (aHash: string) => { hash = aHash },
      setWav: (aPath: string) => { wavPath = aPath },
    }
  }

  test("ответ: набор отсортирован без повторов, ведро и уровни — как у расчёта, рендер отпущен", async () => {
    const h = makeService()
    const levels = ready(await h.service.get("C:/p/a.gnaural", [5, 2, 5]))
    expect(h.calls).toEqual([{ file: "C:/p/a.gnaural", solo: [2, 5] }])
    expect(levels.solo).toEqual([2, 5])
    expect(levels.revision).toBe("h1")
    expect(levels.bucketFrames).toBe(CLIP_SUMMARY_BUCKET_FRAMES)
    expect(levels.bucketCount).toBe(4)
    const rms = decodeClipSummaryPeaks(levels.rmsB64)
    expect([...rms]).toEqual([...(await soloLevelsFromWav(wav)).rms])
    expect(h.released()).toBe(1)
  })

  test("повтор с тем же отпечатком — без чтения WAV; новый отпечаток — новое чтение", async () => {
    const h = makeService()
    const first = await h.service.get("C:/p/a.gnaural", [1])
    // WAV исчез: если служба прочтёт его снова — она упадёт.
    h.setWav(join(dir, "gone.wav"))
    expect(await h.service.get("C:/p/a.gnaural", [1])).toBe(first)
    expect(h.released()).toBe(2)
    h.setHash("h2")
    await expect(h.service.get("C:/p/a.gnaural", [1])).rejects.toThrow()
    expect(h.released()).toBe(3) // рендер отпущен и при сбое чтения
  })

  test("SLW-D18: forgetFile забывает уровни файла (все наборы, путь без учёта регистра) — тот же отпечаток рендерится заново; чужой файл помнится", async () => {
    const calls: string[] = []
    const service = createSoloLevelsService({
      acquire: async (aFile, aSolo) => {
        calls.push(`${aFile}|${aSolo.join(",")}`)
        return { wavPath: wav, contentHash: "h1", release: async () => undefined }
      },
      workKey: async () => "h1",
    })
    await service.get("C:/p/a.gnaural", [1])
    await service.get("C:/p/a.gnaural", [2])
    await service.get("C:/p/b.gnaural", [1])
    // Память: тот же отпечаток — без рендера.
    await service.get("C:/p/a.gnaural", [1])
    expect(calls).toEqual(["C:/p/a.gnaural|1", "C:/p/a.gnaural|2", "C:/p/b.gnaural|1"])
    expect(service.forgetFile?.(process.platform === "linux" ? "C:/p/a.gnaural" : "c:/P/A.gnaural")).toBe(2)
    await service.get("C:/p/a.gnaural", [1])
    await service.get("C:/p/a.gnaural", [2])
    await service.get("C:/p/b.gnaural", [1])
    expect(calls).toEqual(["C:/p/a.gnaural|1", "C:/p/a.gnaural|2", "C:/p/b.gnaural|1", "C:/p/a.gnaural|1", "C:/p/a.gnaural|2"])
  })

  test("SLW-D19: работа погашена «Перерисовать всё» (RenderAbortedError, причина redraw) — «ещё считается» с ходом с нуля, а не отказ; следующий опрос заводит новую работу", async () => {
    let calls = 0
    const service = createSoloLevelsService({
      acquire: async (aFile) => {
        calls += 1
        if (calls === 1) throw new RenderAbortedError(aFile, "redraw")
        return { wavPath: wav, contentHash: "h1", release: async () => undefined }
      },
      workKey: async () => "h1",
    })
    const first = await service.get("C:/p/a.gnaural", [1])
    expect(first).toEqual({
      ok: true, pending: true, filePath: "C:/p/a.gnaural", solo: [1],
      progress: { phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null },
    })
    const second = ready(await service.get("C:/p/a.gnaural", [1]))
    expect(second.bucketCount).toBe(4)
    expect(calls).toBe(2)
  })

  test("SLW-D19: прочие обрывы (брошенный рендер) — отказ, как был", async () => {
    const service = createSoloLevelsService({
      acquire: async (aFile) => {
        throw new RenderAbortedError(aFile)
      },
      workKey: async () => "h1",
    })
    await expect(service.get("C:/p/a.gnaural", [1])).rejects.toThrow(/render aborted: abandoned/)
  })

  test("пустой набор — отказ: у рендера пустой набор означает весь микс", async () => {
    const h = makeService()
    await expect(h.service.get("C:/p/a.gnaural", [])).rejects.toThrow(/empty voice set/)
    expect(h.calls).toEqual([])
  })
})

describe("SLW-D2 (F-0144): рендер дольше срока ожидания — «ещё считается», рендер один", () => {
  const wav = join(dir, "slow.wav")
  writeEngineWav(wav, CLIP_SUMMARY_BUCKET_FRAMES * 4, sine(0.3, 1000), sine(0.3, 1000))
  const WAIT_MS = 40
  const RENDER_MS = 150

  /**
   * Подставной источник с поведением настоящего (`SpectrogramAudioSource.acquire`): первый запрос запускает рендер,
   * запрос во время рендера ЖДЁТ тот же рендер («дождался чужого рендера»), запрос после — берёт готовый WAV из
   * кэша. `renders` — сколько рендеров запущено на самом деле.
   */
  const makeSlowSource = (aFailWith?: Error) => {
    let renders = 0
    let acquires = 0
    let released = 0
    let rendering: Promise<void> | null = null
    let rendered = false
    const acquire: SoloLevelsAcquire = async () => {
      acquires += 1
      if (!rendered) {
        if (rendering === null) {
          renders += 1
          rendering = sleep(RENDER_MS).then(() => {
            if (aFailWith !== undefined) {
              rendering = null
              throw aFailWith
            }
            rendered = true
          })
        }
        await rendering
      }
      return { wavPath: wav, contentHash: "slow-1", release: async () => { released += 1 } }
    }
    return {
      acquire,
      renders: () => renders,
      acquires: () => acquires,
      released: () => released,
    }
  }
  /** Ждать условия, а не паузу: фоновая работа после «ещё считается» видна только по её следствиям. */
  const until = async (aCondition: () => boolean, aWhat: string): Promise<void> => {
    const deadline = Date.now() + 5_000
    while (!aCondition()) {
      if (Date.now() > deadline) throw new Error(`не дождались: ${aWhat}`)
      await sleep(5)
    }
  }

  test("первый ответ — «ещё считается» к сроку ожидания; рендер доходит до конца в фоне; повтор — уровни того же рендера, рендер не повторён", async () => {
    const src = makeSlowSource()
    const service = createSoloLevelsService({ acquire: src.acquire, pollMs: WAIT_MS })
    const t0 = Date.now()
    const first = await service.get("C:/p/long.gnaural", [7, 3, 7])
    const firstMs = Date.now() - t0
    // SLW-D5: ход — фаза рендера; у подставного источника хода нет (ни строк пульса, ни попыток) — нули и попытка 1.
    expect(first).toEqual({
      ok: true,
      pending: true,
      filePath: "C:/p/long.gnaural",
      solo: [3, 7],
      progress: { phase: "rendering", done: null, total: null, serial: null, attempt: 1, stall: null },
    })
    expect(firstMs).toBeGreaterThanOrEqual(WAIT_MS - 5)
    expect(firstMs).toBeLessThan(RENDER_MS) // ответил, не дожидаясь рендера
    // Рендер не брошен: фоновая работа дочитала WAV и отпустила рендер.
    await until(() => src.released() === 1, "фоновая работа отпустила рендер")
    const second = ready(await service.get("C:/p/long.gnaural", [3, 7]))
    expect(second.revision).toBe("slow-1")
    expect(second.solo).toEqual([3, 7])
    expect([...decodeClipSummaryPeaks(second.rmsB64)]).toEqual([...(await soloLevelsFromWav(wav)).rms])
    expect(src.renders()).toBe(1)
    expect(src.acquires()).toBe(2)
    expect(src.released()).toBe(2)
  })

  test("переспрос во время рендера присоединяется к нему: «ещё считается», «ещё считается», уровни — рендер один", async () => {
    const src = makeSlowSource()
    const service = createSoloLevelsService({ acquire: src.acquire, pollMs: WAIT_MS })
    const answers: AudioSoloLevelsResponse[] = []
    const t0 = Date.now()
    while (answers.length < 10) {
      const answer = await service.get("C:/p/long.gnaural", [1])
      answers.push(answer)
      if (answer.pending !== true) break
    }
    const pendings = answers.filter((a) => a.pending === true).length
    // RENDER_MS / WAIT_MS = 3,75: переспросов «ещё считается» — три или четыре (граница срока), не один и не ноль.
    expect(pendings).toBeGreaterThanOrEqual(2)
    expect(ready(answers[answers.length - 1]!).revision).toBe("slow-1")
    expect(Date.now() - t0).toBeLessThan(RENDER_MS + WAIT_MS * 2)
    expect(src.renders()).toBe(1)
    await until(() => src.released() === src.acquires(), "все запросы отпустили рендер")
  })

  test("готовый рендер — уровни с первого ответа, без «ещё считается» (удержание по умолчанию — SOLO_LEVELS_POLL_MS)", async () => {
    const src = makeSlowSource()
    // Рендер уже в кэше: прогнать его заранее и дождаться.
    const warm = createSoloLevelsService({ acquire: src.acquire, pollMs: RENDER_MS * 4 })
    ready(await warm.get("C:/p/long.gnaural", [2]))
    const service = createSoloLevelsService({ acquire: src.acquire })
    const t0 = Date.now()
    const levels = ready(await service.get("C:/p/long.gnaural", [2]))
    expect(Date.now() - t0).toBeLessThan(SOLO_LEVELS_POLL_MS)
    expect(levels.revision).toBe("slow-1")
    expect(src.renders()).toBe(1)
  })

  test("сбой рендера после «ещё считается» не падает необработанным; переспрос сообщает отказ", async () => {
    const src = makeSlowSource(new Error("engine died"))
    const service = createSoloLevelsService({ acquire: src.acquire, pollMs: WAIT_MS })
    expect((await service.get("C:/p/long.gnaural", [4])).pending).toBe(true)
    await sleep(RENDER_MS + 20) // рендер упал в фоне — тест-раннер необработанного отказа не видит
    // Повтор запускает рендер заново (первый упал) и, дождавшись, получает тот же отказ.
    const again = createSoloLevelsService({ acquire: src.acquire, pollMs: RENDER_MS * 4 })
    await expect(again.get("C:/p/long.gnaural", [4])).rejects.toThrow(/engine died/)
    expect(src.released()).toBe(0) // рендера не было — отпускать нечего
  })

  test("SLW-D6/D10: удержание P = 1 000 мс (выбор владельца) — много меньше обычного срока первой попытки клиента", () => {
    expect(SOLO_LEVELS_POLL_MS).toBe(1_000)
    expect(FIRST_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * SOLO_LEVELS_POLL_MS)
  })
})

// --- настоящий движок: соло-рендер набора голосов через SpectrogramAudioSource (как у ручки) ---------------
const canRunEngine = gnauralExeLocksEnabled("solo-levels.test.ts")
describe.if(canRunEngine)("PCV-D21: настоящий движок — уровни набора голосов", () => {
  const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
  const voiceXml = (aId: number, aBase: number, aVol: number): string =>
    `<voice><id>${aId}</id><type>0</type><description>v${aId}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono>` +
    `<entries><entry duration="3" basefreq="${aBase}" beatfreq="10" volume_left="${aVol}" volume_right="${aVol}"/>` +
    `<entry duration="3" basefreq="${aBase}" beatfreq="10" volume_left="${aVol}" volume_right="${aVol}"/></entries></voice>`
  const schedulePath = join(dir, "two-voices.gnaural")
  writeFileSync(schedulePath,
    `<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>PCV33</title><loops>1</loops>` +
    `<overallvolume_left>1</overallvolume_left><overallvolume_right>1</overallvolume_right><stereoswap>0</stereoswap>` +
    `${voiceXml(1, 300, 0.4)}${voiceXml(2, 700, 0.2)}</gnaural>\n`)
  const source = new SpectrogramAudioSource({ gnauralExePath, gnauralCwd })
  const service = createSoloLevelsService({ acquire: (aFile, aSolo) => source.acquire(aFile, "gnaural", aSolo) })
  /** Средняя мощность по внутренним вёдрам (крайние — с краями рендера). */
  const meanPower = (aB64: string): number => {
    const rms = decodeClipSummaryPeaks(aB64)
    let sum = 0
    for (let i = 2; i < rms.length - 2; i += 1) sum += rms[i]! ** 2
    return sum / (rms.length - 4)
  }

  test("громкость голосов 0.4 и 0.2 → отношение уровней 2; пара — сумма мощностей (разные частоты)", async () => {
    const one = ready(await service.get(schedulePath, [1]))
    const two = ready(await service.get(schedulePath, [2]))
    const both = ready(await service.get(schedulePath, [1, 2]))
    expect(one.durationSec).toBeCloseTo(6, 1)
    const p1 = meanPower(one.rmsB64)
    const p2 = meanPower(two.rmsB64)
    const p12 = meanPower(both.rmsB64)
    expect(p1).toBeGreaterThan(0)
    expect(Math.abs(Math.sqrt(p1 / p2) - 2)).toBeLessThan(0.1)
    expect(Math.abs(p12 / (p1 + p2) - 1)).toBeLessThan(0.05)
    // Разные наборы — разные рендеры (отпечатки), а не один и тот же микс.
    expect(new Set([one.revision, two.revision, both.revision]).size).toBe(3)
  }, 60_000)
})
