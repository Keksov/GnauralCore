// sam-voice SAM3.1 — ЗАМОК: ДВИЖОК ИГРАЕТ ГОЛОС SAM (тип 7) ПО ФОРМУЛЕ.
//
//   L = sin(ωt + φ·sin Ωt),  R = sin(ωt − φ·sin Ωt),  φ = глубина / 2
//
// Проверяется ЗВУК, а не код: рендер живого Gnaural.exe раскладывается на фазы двух ушей (синхронный
// детектор на несущей), и разность фаз сравнивается с глубина·sin(Ωt) на каждом шаге. Так одной
// проверкой берутся наибольшее отклонение, частота качания, его начало и направление.
//
// Рендер идёт прямо в файл, мимо кэша сервера. Путь к exe — resolveGnauralExecutablePath, поэтому
// GNAURAL_EXE подставляет прежнюю сборку: она типа 7 не знает и играет его бинауральным (red-before).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { computeChangedRange, frameToSec } from "./gnaural-changed-range"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { spliceWavFromRecipe, type WavSpliceChunk } from "./wav-splice"
import { SAM_DEPTH_DEFAULT, SAM_DEPTH_MAX, SAM_DEPTH_MIN } from "../ui/composables/sam-depth"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled("gnaural-sam-voice.test.ts")

const SAMPLE_RATE = 44100
const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo
const RENDER_TIMEOUT_MS = 60_000
const TEST_TIMEOUT_MS = 120_000
const SAM = 7

/** 441 Гц — ровно 100 кадров на период: окно детектора в целый период гасит удвоенную частоту без остатка. */
const CARRIER_HZ = 441
const CARRIER_PERIOD = SAMPLE_RATE / CARRIER_HZ
/** Допуск из плана (SAM3.1): наибольшее отклонение равно глубине ± 1°. */
const TOLERANCE_DEG = 1

let dir = ""
let seq = 0
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sam-voice-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

// --- фикстуры -----------------------------------------------------------------------------------

/** `aDepth` — текст атрибута как он стоит в файле; undefined — атрибута нет. */
const entry = (aDuration: number, aBeat: number, aDepth?: string, aBase = CARRIER_HZ): string =>
  `<entry duration="${aDuration}" basefreq="${aBase}" beatfreq="${aBeat}" volume_left="0.8" volume_right="0.5"` +
  `${aDepth === undefined ? "" : ` mindwave_sam_depth="${aDepth}"`}/>`

const schedule = (aEntries: string, aType = SAM, aCyclic = true): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>SAM</title>
  <loops>1</loops>
  <overallvolume_left>1.0</overallvolume_left>
  <overallvolume_right>1.0</overallvolume_right>
  <stereoswap>0</stereoswap>
${aCyclic ? "" : "  <mindwave_cyclic>0</mindwave_cyclic>\n"}  <voice>
    <id>0</id>
    <type>${aType}</type>
    <description>v0</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <entries>${aEntries}</entries>
  </voice>
</gnaural>
`

function run(aXml: string, aArgs: (aFile: string, aOut: string) => readonly string[]): { stdout: string; out: Buffer } {
  seq += 1
  const file = join(dir, `case-${seq}.gnaural`)
  const outPath = join(dir, `out-${seq}.wav`)
  writeFileSync(file, aXml)
  const proc = Bun.spawnSync([gnauralExePath, ...aArgs(file, outPath)], { cwd: gnauralCwd, timeout: RENDER_TIMEOUT_MS })
  const stdout = proc.stdout.toString()
  if (proc.exitCode !== 0 && !stdout.trimStart().startsWith("{")) {
    throw new Error(`gnaural exit ${proc.exitCode}: ${stdout}\n${proc.stderr.toString()}`)
  }
  return { stdout, out: existsSync(outPath) ? readFileSync(outPath) : Buffer.alloc(0) }
}

/** Звук без заголовка. */
const render = (aXml: string, ...aExtra: string[]): Buffer =>
  run(aXml, (aFile, aOut) => [aFile, "-o", aOut, ...aExtra]).out.subarray(WAV_HEADER_BYTES)

const dump = (aXml: string): string => {
  const { stdout } = run(aXml, (aFile) => ["--dump-schedule", aFile])
  return stdout.slice(stdout.indexOf("{")).trim()
}

const strictIssues = (aXml: string): { code: string; attr?: string }[] => {
  const { stdout } = run(aXml, (aFile) => ["--validate-strict", aFile])
  return (JSON.parse(stdout.slice(stdout.indexOf("{"))) as { issues: { code: string; attr?: string }[] }).issues
}

// --- разбор звука -------------------------------------------------------------------------------

interface EarPhase {
  /** Середина окна, секунды; отсчёт фазы движка — с первого кадра. */
  readonly tSec: number
  /** Разность фаз левого и правого уха, градусы. Уши меряются порознь относительно несущей, поэтому
   *  противофаза (180°) не путается с −180°. */
  readonly diffDeg: number
}

function earPhases(aPcm: Buffer, aSeconds: number, aCarrierHz = CARRIER_HZ): EarPhase[] {
  const windowFrames = Math.round(SAMPLE_RATE / aCarrierHz)
  const total = Math.min(Math.round(aSeconds * SAMPLE_RATE), aPcm.length / BYTES_PER_FRAME)
  const step = (2 * Math.PI * aCarrierHz) / SAMPLE_RATE
  const result: EarPhase[] = []
  for (let start = 0; start + windowFrames <= total; start += windowFrames) {
    const sums = [0, 0, 0, 0] // L·sin, L·cos, R·sin, R·cos
    for (let n = start; n < start + windowFrames; n += 1) {
      const phase = step * (n + 1) // движок сперва шагает фазу, потом берёт синус
      const left = aPcm.readInt16LE(n * BYTES_PER_FRAME)
      const right = aPcm.readInt16LE(n * BYTES_PER_FRAME + 2)
      sums[0]! += left * Math.sin(phase)
      sums[1]! += left * Math.cos(phase)
      sums[2]! += right * Math.sin(phase)
      sums[3]! += right * Math.cos(phase)
    }
    result.push({
      tSec: (start + windowFrames / 2 + 0.5) / SAMPLE_RATE,
      diffDeg: ((Math.atan2(sums[1]!, sums[0]!) - Math.atan2(sums[3]!, sums[2]!)) * 180) / Math.PI,
    })
  }
  return result
}

/** Наибольшее расхождение измеренной разности фаз с глубина(t)·sin(2π·beat·t), градусы. */
const worstError = (aPhases: readonly EarPhase[], aBeat: number, aDepthAt: (aSec: number) => number): number =>
  Math.max(...aPhases.map((p) => Math.abs(p.diffDeg - aDepthAt(p.tSec) * Math.sin(2 * Math.PI * aBeat * p.tSec))))

/** Наибольшее расхождение кадра рендера с формулой, единицы 16-битного отсчёта. Громкости — из `entry`. */
function worstFrameError(aPcm: Buffer, aSeconds: number, aBeat: number, aDepthDeg: number): number {
  const phi = (aDepthDeg * Math.PI) / 360
  let worst = 0
  for (let n = 0; n < aSeconds * SAMPLE_RATE; n += 1) {
    const t = (2 * Math.PI * (n + 1)) / SAMPLE_RATE // движок сперва шагает фазу, потом берёт синус
    const swing = phi * Math.sin(aBeat * t)
    const left = Math.sin(CARRIER_HZ * t + swing) * 0x3fff * 0.8
    const right = Math.sin(CARRIER_HZ * t - swing) * 0x3fff * 0.5
    worst = Math.max(
      worst,
      Math.abs(aPcm.readInt16LE(n * BYTES_PER_FRAME) - left),
      Math.abs(aPcm.readInt16LE(n * BYTES_PER_FRAME + 2) - right),
    )
  }
  return worst
}

describe.if(HAS_EXE)("движок: голос SAM", () => {
  for (const depth of [60, 90, 180]) {
    test(`глубина ${depth}°: разность фаз качается на ±${depth}° с частотой биения, громкость постоянна`, () => {
      const beat = 4
      const pcm = render(schedule(entry(5, beat, String(depth))))
      const phases = earPhases(pcm, 5)
      expect(phases.length).toBeGreaterThan(2000)

      expect(Math.abs(Math.max(...phases.map((p) => p.diffDeg)) - depth)).toBeLessThan(TOLERANCE_DEG)
      expect(Math.abs(Math.min(...phases.map((p) => p.diffDeg)) + depth)).toBeLessThan(TOLERANCE_DEG)
      expect(worstError(phases, beat, () => depth)).toBeLessThan(TOLERANCE_DEG)

      // Качается положение, а не громкость: каждый кадр обоих ушей — чистый синус постоянного размаха
      // (0,8 и 0,5 от $3FFF). По детектору это не измерить: пока фаза едет внутри его окна, он занижает
      // амплитуду на доли процента, и на 180° его собственная погрешность — 1,4 %.
      expect(worstFrameError(pcm, 5, beat, depth)).toBeLessThanOrEqual(1)
    }, TEST_TIMEOUT_MS)
  }

  test("частота качания равна биению, а не удвоенному и не половине", () => {
    for (const beat of [1, 10]) {
      const phases = earPhases(render(schedule(entry(5, beat, "90"))), 5)
      let rising = 0
      for (let i = 1; i < phases.length; i += 1) {
        if (phases[i - 1]!.diffDeg < 0 && phases[i]!.diffDeg >= 0) rising += 1
      }
      // Полных качаний beat·5; первое начинается с нуля и переходом снизу вверх не считается.
      expect(Math.abs(rising - (beat * 5 - 1))).toBeLessThanOrEqual(1)
      expect(worstError(phases, beat, () => 90)).toBeLessThan(TOLERANCE_DEG)
    }
  }, TEST_TIMEOUT_MS)

  test("глубина между точками меняется линейно", () => {
    // Нецикличное: 0° → 180° за 4 с, затем 180° → 40° за 4 с; последний отрезок нулевой, он хранит точку.
    const xml = schedule(entry(4, 5, "0") + entry(4, 5, "180") + entry(0, 5, "40"), SAM, false)
    const phases = earPhases(render(xml), 8)
    const depthAt = (aSec: number): number => (aSec <= 4 ? 45 * aSec : 180 - 35 * (aSec - 4))
    expect(worstError(phases, 5, depthAt)).toBeLessThan(TOLERANCE_DEG)
  }, TEST_TIMEOUT_MS)

  test("глубина 0 — оба уха одинаковы", () => {
    const pcm = render(schedule(entry(2, 4, "0").replaceAll('"0.5"', '"0.8"')))
    expect(pcm.length).toBeGreaterThan(SAMPLE_RATE)
    for (let at = 0; at < pcm.length; at += BYTES_PER_FRAME) {
      if (pcm.readInt16LE(at) !== pcm.readInt16LE(at + 2)) throw new Error(`каналы разошлись в кадре ${at / BYTES_PER_FRAME}`)
    }
  }, TEST_TIMEOUT_MS)

  test("нет атрибута, пусто или не число — умолчание; за границами — граница", () => {
    const pcm = (aDepth?: string): Buffer => render(schedule(entry(2, 4, aDepth)))
    const byDefault = pcm(String(SAM_DEPTH_DEFAULT))
    for (const text of [undefined, "", "abc", "1,5", "nan"]) {
      expect(`${text}: ${pcm(text).equals(byDefault)}`).toBe(`${text}: true`)
    }
    expect(pcm("200").equals(pcm(String(SAM_DEPTH_MAX)))).toBe(true)
    expect(pcm("-5").equals(pcm(String(SAM_DEPTH_MIN)))).toBe(true)
    // Без этого равенства выше проходили бы и у движка, который глубину не читает вовсе.
    expect(pcm("45").equals(byDefault)).toBe(false)
  }, TEST_TIMEOUT_MS)

  test("голос из stdin звучит с глубиной своего <entry> (SAM-D12)", () => {
    const external = (aDepth: number): string =>
      schedule(entry(0, 4, String(aDepth)).replace("<entry ", '<entry type="external" input="stdin" '))
    for (const depth of [60, 150]) {
      const phases = earPhases(render(external(depth), "--fallback-duration", "3"), 3)
      expect(phases.length).toBeGreaterThan(1000)
      expect(worstError(phases, 4, () => depth)).toBeLessThan(TOLERANCE_DEG)
    }
  }, TEST_TIMEOUT_MS)

  test("дамп: глубина есть только у голоса SAM и уже в границах; чужому типу атрибут ничего не меняет", () => {
    const entries = entry(3, 4, "60") + entry(3, 4) + entry(3, 4, "200")
    const voice = (JSON.parse(dump(schedule(entries))) as { voices: { type: string; typeIndex: number; entries: Record<string, number>[] }[] }).voices[0]!
    expect([voice.type, voice.typeIndex]).toEqual(["sam", SAM])
    expect(voice.entries.map((aEntry) => [aEntry.samDepthStart, aEntry.samDepthEnd])).toEqual([[60, 90], [90, 180], [180, 60]])

    const binaural = dump(schedule(entries, 0))
    expect(binaural).not.toContain("samDepth")
    expect(binaural).toBe(dump(schedule(entry(3, 4) + entry(3, 4) + entry(3, 4), 0)))
  }, TEST_TIMEOUT_MS)

  test("--validate-strict: глубину судят только у голоса SAM и только когда она есть", () => {
    const issues = (aDepth: string | undefined, aType = SAM): string[] =>
      strictIssues(schedule(entry(3, 4, aDepth), aType)).map((aIssue) => `${aIssue.code} ${aIssue.attr}`)
    expect(issues("200")).toEqual(["above-maximum mindwave_sam_depth"])
    expect(issues("-1")).toEqual(["below-minimum mindwave_sam_depth"])
    expect(issues("abc")).toEqual(["attr-not-a-number mindwave_sam_depth"])
    for (const fine of [undefined, "0", "90", "180"]) expect(issues(fine)).toEqual([])
    expect(issues("200", 0)).toEqual([])
  }, TEST_TIMEOUT_MS)
})

// --- SAM3.3: параллельный рендер и рендер с середины -----------------------------------------------

/** Точка голоса со всеми величинами: [длительность, несущая, биение, глубина]. */
type SamPoint = readonly [number, number, number, number]

const LEAD: readonly SamPoint[] = [[5, 200, 4, 30], [6, 260.5, 7.25, 180], [5, 180, 0.7, 0], [6, 331.7, 10, 95.5]]
/** Кончается на 9-й секунде, пока остальные звучат: после конца его фаза замирает (NP-D40). */
const SHORT: readonly SamPoint[] = [[4, 150, 3, 170], [5, 420, 12, 60]]

const xmlVoice = (aId: number, aType: number, aPoints: readonly SamPoint[], aDescription = "v"): string =>
  `<voice><id>${aId}</id><type>${aType}</type><description>${aDescription}</description>` +
  `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>` +
  aPoints
    .map(([d, base, beat, depth]) => `<entry duration="${d}" basefreq="${base}" beatfreq="${beat}"` +
      ` volume_left="0.3" volume_right="0.2"${aType === SAM ? ` mindwave_sam_depth="${depth}"` : ""}/>`)
    .join("") +
  "</entries></voice>"

const mix = (...aVoices: readonly string[]): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>SAM mix</title><loops>1</loops>' +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
  `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>\n`

/** Только то, что берёт параллельный путь: SAM, бинауральный, PCM. */
const parallelMix = (aLead: readonly SamPoint[] = LEAD): string => {
  const clip = join(dir, "clip.wav")
  if (!existsSync(clip)) {
    writeFileSync(clip, run(schedule(entry(3, 6, "90"), 0), (aFile, aOut) => [aFile, "-o", aOut]).out)
  }
  return mix(xmlVoice(0, SAM, aLead), xmlVoice(1, SAM, SHORT), xmlVoice(2, 0, LEAD), xmlVoice(3, 2, LEAD, "clip.wav"))
}

interface Rendered {
  readonly path: string
  readonly pcm: Buffer
  readonly firstFrame: number
  /** Счёт единиц работы в итоговой строке пульса: у последовательного пути — по одной на кусок в 4096 кадров. */
  readonly serial: number
}

/** `aThreads` задан явно: 1 — последовательный путь, 4 — параллельный, если расписание его берёт. */
function renderMix(aXml: string, aThreads: number, aRange?: readonly [number, number]): Rendered {
  seq += 1
  const file = join(dir, `mix-${seq}.gnaural`)
  const path = join(dir, `mix-${seq}.wav`)
  writeFileSync(file, aXml)
  const args = aRange === undefined ? [] : ["--range", String(aRange[0]), String(aRange[1])]
  const proc = Bun.spawnSync([gnauralExePath, file, "-o", path, ...args], {
    cwd: gnauralCwd,
    env: { ...process.env, GNAURAL_RENDER_THREADS: String(aThreads) },
    timeout: RENDER_TIMEOUT_MS,
  })
  const stdout = proc.stdout.toString()
  if (proc.exitCode !== 0) throw new Error(`gnaural exit ${proc.exitCode}: ${proc.stderr.toString()}`)
  return {
    path,
    pcm: readFileSync(path).subarray(WAV_HEADER_BYTES),
    firstFrame: Number(/Range: firstFrame=(\d+)/.exec(stdout)?.[1] ?? 0),
    serial: Number(/^Pulse: stage=end .* serial=(\d+) /m.exec(stdout)?.[1] ?? Number.NaN),
  }
}

/** Первый разошедшийся кадр; -1 — равны. Diff двух мегабайтных буферов силами expect нечитаем. */
function firstDifference(aA: Buffer, aB: Buffer): number {
  if (aA.length !== aB.length) return Math.min(aA.length, aB.length) / BYTES_PER_FRAME
  if (aA.equals(aB)) return -1
  let at = 0
  while (aA[at] === aB[at]) at += 1
  return Math.floor(at / BYTES_PER_FRAME)
}

const sliceFrom = (aFull: Buffer, aPart: Rendered): Buffer =>
  aFull.subarray(aPart.firstFrame * BYTES_PER_FRAME, aPart.firstFrame * BYTES_PER_FRAME + aPart.pcm.length)

describe.if(HAS_EXE)("движок: SAM в параллельном рендере и с середины (SAM3.3)", () => {
  test("параллельный путь берёт SAM и совпадает с последовательным байт в байт", () => {
    const xml = parallelMix()
    const sequential = renderMix(xml, 1)
    const parallel = renderMix(xml, 4)
    const chunks = Math.ceil(sequential.pcm.length / BYTES_PER_FRAME / 4096)
    // Путь доказан счётом единиц работы, а не равенством: молчаливый отказ от параллельного пути равенство
    // дал бы сам собой.
    expect(sequential.serial).toBeGreaterThanOrEqual(chunks)
    expect(parallel.serial).toBeLessThan(chunks)
    expect(firstDifference(parallel.pcm, sequential.pcm)).toBe(-1)
  }, TEST_TIMEOUT_MS)

  test("рендер с середины равен тому же куску полного: внутри отрезка, на точке, после конца короткого голоса", () => {
    const xml = parallelMix()
    const full = renderMix(xml, 1)
    for (const window of [[2.3, 4.1], [5, 8], [8.5, 9.5], [12.7, 15], [16, 30]] as const) {
      const part = renderMix(xml, 4, window)
      expect(part.pcm.length).toBeGreaterThan(SAMPLE_RATE)
      expect(`${window}: ${firstDifference(part.pcm, sliceFrom(full.pcm, part))}`).toBe(`${window}: -1`)
    }
  }, TEST_TIMEOUT_MS)

  test("рядом с розовым шумом (последовательное окно) рендер с середины тоже точен", () => {
    const xml = mix(xmlVoice(0, SAM, LEAD), xmlVoice(1, 1, LEAD), xmlVoice(2, SAM, SHORT))
    const full = renderMix(xml, 4)
    for (const window of [[2.3, 4.1], [5, 8], [12.7, 15]] as const) {
      const part = renderMix(xml, 4, window)
      expect(`${window}: ${firstDifference(part.pcm, sliceFrom(full.pcm, part))}`).toBe(`${window}: -1`)
    }
  }, TEST_TIMEOUT_MS)

  test("заплатка после правки частоты и после правки глубины даёт тот же звук, что полный рендер", async () => {
    const edit = (aChange: (aPoint: SamPoint) => SamPoint): SamPoint[] => LEAD.map((p, i) => (i === 2 ? aChange(p) : p))
    const beforeXml = parallelMix()
    const before = renderMix(beforeXml, 4)
    for (const [name, lead, toEnd] of [
      ["частота", edit(([d, , beat, depth]) => [d, 187.3, beat, depth]), true],
      ["глубина", edit(([d, base, beat]) => [d, base, beat, 120]), false],
    ] as const) {
      const afterXml = parallelMix(lead)
      const changed = computeChangedRange(beforeXml, afterXml)
      if (changed.kind !== "range") throw new Error(`${name}: ожидался диапазон, получен ${changed.kind}`)
      const chunks: WavSpliceChunk[] = changed.audioIntervals.map((aInterval) => {
        const part = renderMix(afterXml, 4, [frameToSec(aInterval.startFrame), frameToSec(aInterval.endFrame)])
        return { path: part.path, firstFrame: part.firstFrame, frameCount: part.pcm.length / BYTES_PER_FRAME }
      })
      // Правка глубины фазу не сдвигает и кончается вместе со своими отрезками (16 с), правка частоты — нет.
      const lastSec = Math.max(...chunks.map((c) => (c.firstFrame + c.frameCount) / SAMPLE_RATE))
      expect(`${name}: ${lastSec > 21.9}`).toBe(`${name}: ${toEnd}`)

      const patched = join(dir, `patched-${toEnd}.wav`)
      await spliceWavFromRecipe({ previousWavPath: before.path, chunks }, patched)
      const truth = renderMix(afterXml, 1)
      expect(`${name}: ${firstDifference(truth.pcm, before.pcm) >= 0}`).toBe(`${name}: true`)
      expect(`${name}: ${firstDifference(readFileSync(patched).subarray(WAV_HEADER_BYTES), truth.pcm)}`).toBe(`${name}: -1`)
    }
  }, TEST_TIMEOUT_MS)
})

test("границы и умолчание глубины в паскале и в TS совпадают (SAM-D11)", () => {
  const source = readFileSync(resolve(import.meta.dir, "../cli/core/GnauralSchedule.pas"), "utf8")
  const constant = (aName: string): number => {
    const match = new RegExp(`\\b${aName}\\s*=\\s*([0-9.]+)\\s*;`).exec(source)
    if (match === null) throw new Error(`${aName} not found in GnauralSchedule.pas`)
    return Number(match[1])
  }
  expect([constant("SAM_DEPTH_MIN"), constant("SAM_DEPTH_MAX"), constant("SAM_DEPTH_DEFAULT")])
    .toEqual([SAM_DEPTH_MIN, SAM_DEPTH_MAX, SAM_DEPTH_DEFAULT])
})
