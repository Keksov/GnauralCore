// new-project NP7.12 (NP-D40, владелец 2026-09-24: «Короткий замолкает»). Расписание длится до конца
// САМОГО ДЛИННОГО голоса с длительностью; голос короче после своей последней точки МОЛЧИТ до конца
// петли, а на следующей петле играет сначала вместе со всеми.
//
// ЧТО БЫЛО ДО ПРАВКИ: GnauralSynth.pas, обход entries в fillBuffer — как только у ЛЮБОГО голоса обход
// сходил с последнего entry, всё расписание перезапускалось (или кончалось). Расписание 60 с с голосом
// на 24 с давало 24,056 с звука (замер NP7.11), и удлинение голоса в Free Hand (NP-D39) было неслышно.
// Параллельный рендер брал тот же МИНИМУМ (Emin) — поэтому замки ниже гоняют оба пути.
//
// Замки через ЖИВОЙ Gnaural.exe: правило живёт в Pascal. Путь к exe — resolveGnauralExecutablePath,
// то есть GNAURAL_EXE переопределяет его: так этот же набор прогоняется на копии старой сборки
// (red-before). Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
//
// Ключ кэша (endRuleDiscriminator, gnauralAudibleFingerprint) запирается здесь же, без exe: звук
// меняется ровно у расписаний, где голосов с длительностью два и больше и кончаются они не вместе, —
// у них ключ обязан сдвинуться; у остальных рендер прежний байт в байт (золотые sha256 ниже сняты
// сборкой ДО правки), и ключ обязан остаться прежним.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { audibleScopeXml, canonicalizeInaudible, gnauralAudibleFingerprint } from "./gnaural-audible-scope"
import { endRuleDiscriminator, scheduleHasShorterTimedVoice } from "./gnaural-fallback-duration"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled("gnaural-longest-voice-end.test.ts")

const SAMPLE_RATE = 44100
const TICK = 16 // BB_UPDATE_PERIOD
const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo
const RENDER_TIMEOUT_MS = 60_000
const TEST_TIMEOUT_MS = 120_000

// --- фикстуры -----------------------------------------------------------------------------------

const entry = (aDuration: number, aBase: number, aBeat: number, aVolume: number): string =>
  `<entry duration="${aDuration}" basefreq="${aBase}" beatfreq="${aBeat}" volume_left="${aVolume}" volume_right="${aVolume}"/>`

const voice = (aId: number, aType: number, aEntries: string, aMute = 0): string => `  <voice>
    <id>${aId}</id>
    <type>${aType}</type>
    <description>v${aId}</description>
    <voice_mute>${aMute}</voice_mute>
    <voice_mono>0</voice_mono>
    <entries>${aEntries}</entries>
  </voice>`

/** Длинный бинауральный голос: 6 + 6 = 12 с. Он и задаёт конец расписания. */
const LONG = voice(1, 0, entry(6, 200, 10, 0.5) + entry(6, 220, 8, 0.6))
/** Короткий бинауральный голос: 2 + 3 = 5 с. */
const SHORT = voice(2, 0, entry(2, 300, 6, 0.4) + entry(3, 320, 5, 0.4))
/** Короткий pink noise: 5 с. Шум черпает из ОБЩЕГО генератора — замолкнув, он перестаёт черпать. */
const SHORT_PINK = voice(3, 1, entry(2, 0, 0, 0.2) + entry(3, 0, 0, 0.25))
/** Длинный pink noise: 12 с. */
const LONG_PINK = voice(4, 1, entry(6, 0, 0, 0.15) + entry(6, 0, 0, 0.2))
/** NP-D19/D21: одна точка — ровный тон всё расписание, конца не задаёт. */
const FLAT = voice(5, 0, entry(0, 400, 4, 0.3))
/** NP-D19: ноль entries — молчит, конца не задаёт. */
const EMPTY = voice(6, 0, "")
/** Второй длинный голос РАВНОЙ длины (4 + 8 = 12 с) — для замков «равные голоса как прежде». */
const TWIN = voice(7, 0, entry(4, 150, 12, 0.3) + entry(8, 160, 7, 0.35))

const schedule = (aVoices: readonly string[], aLoops = 1): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>NP712</title>
  <loops>${aLoops}</loops>
  <overallvolume_left>0.85</overallvolume_left>
  <overallvolume_right>0.85</overallvolume_right>
  <stereoswap>0</stereoswap>
${aVoices.join("\n")}
</gnaural>
`

// Кадры, ВЫЧИСЛЕННЫЕ по правилу движка, а не написанные рукой: конец голоса — Round(сумма × 44100)
// (calibrateVoice); голос замолкает на первом тике, где счётчик СТРОГО больше конца; петля
// кончается на первом тике, где счётчик строго больше конца самого длинного голоса.
const endFrame = (aSeconds: number): number => Math.round(aSeconds * SAMPLE_RATE)
const firstTickAfter = (aFrame: number): number => (Math.floor(aFrame / TICK) + 1) * TICK
const LONG_END = endFrame(12)
const SHORT_END = endFrame(5)
const SHORT_SILENT_FROM = firstTickAfter(SHORT_END)
/** Длина одной петли в кадрах: тик перехода — это уже кадр 0 следующей петли. */
const LOOP_FRAMES = firstTickAfter(LONG_END)

/** ЗОЛОТЫЕ ЗНАЧЕНИЯ: sha256 рендеров расписаний из голосов РАВНОЙ длины, снятые сборкой ДО NP-D40
 *  (GnauralCore a9bfdc3, cli/ b634e03), 2026-09-24. Правка правила конца не имеет права задеть
 *  такие расписания ни на байт — на этом держится то, что их ключ кэша не сдвигается. */
const GOLDEN_EQUAL_PARALLEL = "c7849989e9b24cb8d461783e17119475fe7ff34154e08d83ca035ac511b7a5eb" // [FLAT, LONG, TWIN] — параллельный путь
const GOLDEN_EQUAL_SEQUENTIAL = "d2271527d3a3ffc5b4e53f837cd84f5c725420961b424358ceb8adc123f3b15f" // [LONG, TWIN, LONG_PINK] — последовательный

// --- оснастка -----------------------------------------------------------------------------------

let dir = ""
let seq = 0
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "np712-longest-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

interface Render {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly data: Buffer
  readonly frames: number
}

/** `threads` — GNAURAL_RENDER_THREADS: 1 = последовательный путь, 4 = параллельный (если расписание
 *  его берёт). Задаётся явно, чтобы замок не зависел от числа ядер машины. */
function render(aXml: string, aThreads: number, aExtraArgs: readonly string[] = []): Render {
  seq += 1
  const schedulePath = join(dir, `case-${seq}.gnaural`)
  const outPath = join(dir, `out-${seq}.wav`)
  writeFileSync(schedulePath, aXml)
  const proc = Bun.spawnSync([gnauralExePath, schedulePath, "-o", outPath, ...aExtraArgs], {
    cwd: gnauralCwd,
    env: { ...process.env, GNAURAL_RENDER_THREADS: String(aThreads) },
    timeout: RENDER_TIMEOUT_MS,
  })
  if (proc.exitedDueToTimeout === true) {
    throw new Error(`gnaural did not finish in ${RENDER_TIMEOUT_MS} ms: ${schedulePath}`)
  }
  const data = existsSync(outPath) ? readFileSync(outPath) : Buffer.alloc(0)
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    data,
    frames: data.length > WAV_HEADER_BYTES ? (data.length - WAV_HEADER_BYTES) / BYTES_PER_FRAME : 0,
  }
}

function dumpSchedule(aXml: string): { totalTimeSec: number; voices: { totalDurationSec: number }[] } {
  seq += 1
  const schedulePath = join(dir, `dump-${seq}.gnaural`)
  writeFileSync(schedulePath, aXml)
  const proc = Bun.spawnSync([gnauralExePath, "--dump-schedule", schedulePath], {
    cwd: gnauralCwd,
    timeout: RENDER_TIMEOUT_MS,
  })
  expect(proc.exitCode).toBe(0)
  return JSON.parse(proc.stdout.toString())
}

const sha256 = (aData: Buffer): string => createHash("sha256").update(aData).digest("hex")

/** Сколько кадров в [aFrom, aTo) различаются хоть в одном канале. Кадр за концом файла — ноль. */
function differingFrames(aA: Buffer, aB: Buffer, aFrom: number, aTo: number): number {
  let count = 0
  for (let frame = aFrom; frame < aTo; frame += 1) {
    const offset = WAV_HEADER_BYTES + frame * BYTES_PER_FRAME
    const a = offset + BYTES_PER_FRAME <= aA.length ? aA.readInt32LE(offset) : 0
    const b = offset + BYTES_PER_FRAME <= aB.length ? aB.readInt32LE(offset) : 0
    if (a !== b) count += 1
  }
  return count
}

/** Среднеквадратичная разность двух рендеров на окне — вклад голоса, которым они отличаются. */
function diffRms(aA: Buffer, aB: Buffer, aFrom: number, aTo: number): number {
  let sum = 0
  let count = 0
  for (let frame = aFrom; frame < aTo; frame += 1) {
    for (let channel = 0; channel < 2; channel += 1) {
      const offset = WAV_HEADER_BYTES + frame * BYTES_PER_FRAME + channel * 2
      const delta = aA.readInt16LE(offset) - aB.readInt16LE(offset)
      sum += delta * delta
      count += 1
    }
  }
  return Math.sqrt(sum / count)
}

/** Разбор «Range: firstFrame=… frameCount=…» из stdout движка (--range). */
function rangeWindow(aStdout: string): { firstFrame: number; frameCount: number } {
  const match = /Range: firstFrame=(\d+) frameCount=(\d+)/.exec(aStdout)
  if (match === null) throw new Error(`no Range line in: ${aStdout}`)
  return { firstFrame: Number(match[1]), frameCount: Number(match[2]) }
}

// --- замки на движок ----------------------------------------------------------------------------

describe.if(HAS_EXE)("NP-D40: конец расписания — самый длинный голос (движок, Gnaural.exe)", () => {
  for (const threads of [1, 4]) {
    const path = threads === 1 ? "последовательный" : "параллельный"

    test(`длительность рендера = самый длинный голос (${path} путь)`, () => {
      const mixed = render(schedule([SHORT, LONG]), threads)
      const longOnly = render(schedule([LONG]), threads)
      expect(mixed.exitCode).toBe(0)
      // До NP-D40 здесь было около 5 с: расписание кончалось вместе с КОРОТКИМ голосом.
      expect(mixed.frames).toBeGreaterThan(LONG_END)
      // Хвост — только дополнение последнего куска писателя (4096 кадров), не больше.
      expect(mixed.frames).toBeLessThanOrEqual(LOOP_FRAMES + 4096)
      expect(mixed.frames).toBe(longOnly.frames)
    }, TEST_TIMEOUT_MS)

    test(`короткий голос после своей последней точки МОЛЧИТ (${path} путь)`, () => {
      // Оба порядка: первым по порядку голосом с длительностью может оказаться и короткий — на его
      // апдейте движок и решает, кончилась ли петля.
      for (const voices of [[SHORT, LONG], [LONG, SHORT]]) {
        const mixed = render(schedule(voices), threads)
        const longOnly = render(schedule([LONG]), threads)
        // Пока короткий звучит, он в сумме есть...
        expect(differingFrames(mixed.data, longOnly.data, 0, SHORT_END)).toBeGreaterThan(SHORT_END / 2)
        // ...а после конца его нет НИ В ОДНОМ кадре: поток байтов совпал с рендером без него. Слабее
        // (RMS «около нуля») формулировать незачем — равенство достижимо. Длинный голос при этом
        // звучит (иначе равенство было бы равенством двух тишин).
        expect(differingFrames(mixed.data, longOnly.data, SHORT_SILENT_FROM, LONG_END)).toBe(0)
        expect(diffRms(mixed.data, Buffer.alloc(mixed.data.length), SHORT_SILENT_FROM, LONG_END)).toBeGreaterThan(100)
      }
    }, TEST_TIMEOUT_MS)
  }

  test("параллельный путь совпадает с последовательным байт в байт", () => {
    for (const voices of [[SHORT, LONG], [LONG, SHORT, FLAT, EMPTY]]) {
      const sequential = render(schedule(voices), 1)
      const parallel = render(schedule(voices), 4)
      expect(parallel.exitCode).toBe(0)
      expect(sha256(parallel.data)).toBe(sha256(sequential.data))
    }
  }, TEST_TIMEOUT_MS)

  test("--range совпадает со срезом полного рендера — до, поперёк и после конца короткого голоса", () => {
    // Два пути ранжированного рендера: бинауральный (параллельный, посев фазы) и с pink noise
    // (последовательное окно, посев генератора: замолкший шумовой голос перестаёт черпать).
    for (const voices of [[SHORT, LONG], [SHORT_PINK, LONG_PINK, LONG]]) {
      const full = render(schedule(voices), 4)
      expect(full.exitCode).toBe(0)
      // 5.05 с: прогрев посева шума (4096 кадров до начала окна) пересекает кадр, где короткий
      // шумовой голос замолк, — часть прогрева он черпает, часть нет.
      for (const [from, to] of [[1, 3], [4, 7], [5.05, 6], [7, 10]] as const) {
        const ranged = render(schedule(voices), 4, ["--range", String(from), String(to)])
        expect(ranged.exitCode).toBe(0)
        const window = rangeWindow(ranged.stdout)
        expect(window.frameCount).toBe(ranged.frames)
        const slice = full.data.subarray(
          WAV_HEADER_BYTES + window.firstFrame * BYTES_PER_FRAME,
          WAV_HEADER_BYTES + (window.firstFrame + window.frameCount) * BYTES_PER_FRAME,
        )
        expect(`${from}-${to}: ${sha256(ranged.data.subarray(WAV_HEADER_BYTES))}`).toBe(`${from}-${to}: ${sha256(slice)}`)
      }
    }
  }, TEST_TIMEOUT_MS)

  test("петли: вторая петля начинается по концу длинного, и короткий голос звучит в ней сначала", () => {
    const mixed = render(schedule([SHORT, LONG], 2), 1)
    const longOnly = render(schedule([LONG], 2), 1)
    expect(mixed.exitCode).toBe(0)
    expect(mixed.frames).toBe(longOnly.frames)
    expect(mixed.frames).toBeGreaterThan(2 * LOOP_FRAMES)
    // Вторая петля — кадры [LOOP_FRAMES, 2 × LOOP_FRAMES). Короткий голос в ней снова звучит...
    expect(differingFrames(mixed.data, longOnly.data, LOOP_FRAMES, LOOP_FRAMES + SHORT_END)).toBeGreaterThan(SHORT_END / 2)
    // ...и снова молчит после своей последней точки — до конца петли, который задал длинный.
    expect(differingFrames(mixed.data, longOnly.data, LOOP_FRAMES + SHORT_SILENT_FROM, LOOP_FRAMES + LONG_END)).toBe(0)
  }, TEST_TIMEOUT_MS)

  test("пустой голос по-прежнему молчит, одноточечный держит тон до конца САМОГО ДЛИННОГО", () => {
    const base = render(schedule([SHORT, LONG]), 4)
    // NP-D19: пустой голос в сумму не кладёт ничего — поток байтов тот же.
    const withEmpty = render(schedule([EMPTY, SHORT, LONG]), 4)
    expect(sha256(withEmpty.data)).toBe(sha256(base.data))

    // NP-D21: одноточечный — ровный тон всё расписание: и пока звучит короткий, и после его конца.
    // Разность рендеров — ровно его вклад; окна по 2 с до и после конца короткого голоса.
    const withFlat = render(schedule([FLAT, SHORT, LONG]), 4)
    expect(withFlat.frames).toBe(base.frames)
    const windows = [[0, 2], [2.5, 4.5], [6, 8], [9.5, 11.5]].map(([from, to]) =>
      diffRms(withFlat.data, base.data, endFrame(from!), endFrame(to!)),
    )
    for (const rms of windows) expect(rms).toBeGreaterThan(100)
    expect(Math.max(...windows) / Math.min(...windows)).toBeLessThan(1.02)
  }, TEST_TIMEOUT_MS)

  test("--dump-schedule сообщает ту же длительность, что звучит", () => {
    const dump = dumpSchedule(schedule([SHORT, LONG]))
    expect(dump.voices.map((each) => each.totalDurationSec)).toEqual([5, 12])
    expect(dump.totalTimeSec).toBe(12)
    const rendered = render(schedule([SHORT, LONG]), 4)
    expect(rendered.frames).toBeGreaterThan(endFrame(dump.totalTimeSec))
  }, TEST_TIMEOUT_MS)

  test("голоса РАВНОЙ длины рендерятся как до NP-D40 — байт в байт (золотые sha256)", () => {
    expect(sha256(render(schedule([FLAT, LONG, TWIN]), 4).data)).toBe(GOLDEN_EQUAL_PARALLEL)
    expect(sha256(render(schedule([LONG, TWIN, LONG_PINK]), 4).data)).toBe(GOLDEN_EQUAL_SEQUENTIAL)
  }, TEST_TIMEOUT_MS)
})

// --- замки на ключ кэша -------------------------------------------------------------------------

describe("NP-D40: ключ кэша сдвигается ровно у расписаний, чей звук изменился", () => {
  test("предикат: голосов с длительностью два и больше, и кончаются они не вместе", () => {
    const cases: readonly (readonly [string, readonly string[], boolean])[] = [
      ["короткий + длинный", [SHORT, LONG], true],
      ["порядок не важен", [LONG, SHORT], true],
      ["один голос с длительностью", [LONG], false],
      ["равные длины", [LONG, TWIN], false],
      ["равные длины + одноточечный + пустой", [FLAT, LONG, EMPTY, TWIN], false],
      ["одноточечный короче длинного — не в счёт (NP-D21)", [FLAT, LONG], false],
      ["ни одного голоса с длительностью", [FLAT, EMPTY], false],
      ["замьюченный короткий ТОЖЕ в счёте (он решает, кто длиннее, как в движке)", [voice(2, 0, entry(5, 300, 6, 0.4), 1), LONG], true],
      ["preparse рядом с другим голосом — длина неизвестна, считаем изменившимся",
        [voice(8, 0, '<entry type="preparse" generator="gen.exe"/>'), LONG], true],
      ["единственный preparse — сравнивать не с кем", [voice(8, 0, '<entry type="preparse" generator="gen.exe"/>')], false],
      ["external stdin длительности не имеет", [voice(9, 0, '<entry type="external" input="stdin" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>'), LONG], false],
    ]
    for (const [label, voices, expected] of cases) {
      expect(`${label}: ${scheduleHasShorterTimedVoice(schedule(voices))}`).toBe(`${label}: ${expected}`)
      expect(`${label}: ${endRuleDiscriminator(schedule(voices))}`).toBe(`${label}: ${expected ? "end:longest" : ""}`)
    }
  })

  test("отпечаток затронутого расписания новый, у прочих — прежний байт в байт", () => {
    // «Прежний» = формула до NP-D40 (повтор выражения из gnaural-audible-scope.ts): sha1
    // канонизированного звучащего текста без хвоста.
    // Сравнение с ней, а не с числом, — чтобы замок не зависел от текста фикстуры.
    const legacy = (aXml: string): string =>
      createHash("sha1").update(canonicalizeInaudible(audibleScopeXml(aXml))).digest("hex")
    const unaffected = schedule([FLAT, LONG, TWIN])
    const affected = schedule([SHORT, LONG])
    expect(gnauralAudibleFingerprint(unaffected)).toBe(legacy(unaffected))
    expect(gnauralAudibleFingerprint(affected)).not.toBe(legacy(affected))
  })
})

