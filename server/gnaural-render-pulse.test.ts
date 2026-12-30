// score-levels-wait SLW1.3 (SLW-D7, F-0144): строка пульса движка на НАСТОЯЩЕМ Gnaural.exe.
//
// Рендер в файл (-o, полный и --range) раз в секунду печатает в stdout
//   Pulse: stage=<load|generator|synth> done=<кадров записано> total=<кадров всего> serial=<n> what=<что делает>
// и один раз, при успехе, перед итоговыми строками — Pulse: stage=end … (итог: записано = всего).
// Замок держит то, на что опирается сервер (SLW1.4: ход, застой по serial, предмет застоя):
//   - первая строка — пульс ДО загрузки расписания (stage=load, done=0, total=-1, serial=0), вторая — Loading:;
//   - периодических строк ⌊время процесса / 1 с⌋ ± 1 (из периода, без своего допуска);
//   - serial не убывает и вырос за рендер, кадры не убывают, total в synth постоянен, what непуст;
//   - итог: записано = всего = кадров данных файла — для -o (параллельный путь), <loops> > 1, --fallback-duration,
//     --range (балк, хвост, последовательное окно розового шума) и экспорта во FLAC;
//   - после Range: / Render stats / Done. пульса нет; на отказе кодом 2, на исключении в писателе и при загрузке —
//     строки end нет, процесс выходит (поток пульса присоединён, не висит);
//   - ни одна строка не склеена: всякая строка с «Pulse:» — целая строка пульса с начала, строки PCM mapped — целые.
// «serial строго растёт» проверяется как «не убывает от строки к строке и вырос от первой до последней»: единица
// работы может длиться дольше периода (генератор, медленный диск), и тогда соседние строки несут одно значение —
// это и есть пауза, которую судит сервер (SLW-D9), а не нарушение.
// Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-render-pulse.test.ts")
const RENDER_TIMEOUT_MS = 120_000

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})
async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "slw-render-pulse-"))
  dirs.push(dir)
  return dir
}

/** 16-bit stereo 44 100 Hz WAV. */
function wav(aSeconds: number): Buffer {
  const frames = Math.round(aSeconds * 44100)
  const data = Buffer.alloc(frames * 4)
  for (let i = 0; i < frames * 2; i++) data.writeInt16LE(Math.round(6000 * Math.sin(i / 17)), i * 2)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + data.length, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(44100, 24)
  header.writeUInt32LE(176400, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const entry = (aDuration: number, aBeat: number, aBase: number, aVol = 0.05): string =>
  `<entry duration="${aDuration}" volume_left="${aVol}" volume_right="${aVol}" beatfreq="${aBeat}" basefreq="${aBase}"/>`

const voice = (aId: number, aType: number, aDescription: string, aEntries: string): string =>
  `<voice><id>${aId}</id><type>${aType}</type><description>${aDescription}</description>` +
  `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${aEntries}</entries></voice>`

const scheduleXml = (aVoices: readonly string[], aLoops = 1): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>SLW1.3</title><author>test</author>' +
  `<schedule_description>render pulse lock</schedule_description><loops>${aLoops}</loops>` +
  "<overallvolume_left>1.0</overallvolume_left><overallvolume_right>1.0</overallvolume_right>" +
  `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>\n`

/**
 * Параллельный путь (бинауральные + PCM, одна петля), 10 минут: рендер идёт несколько секунд, чтобы
 * счёт строк по времени что-то значил. Две PCM-строки «PCM mapped» печатаются при загрузке — под пульсом.
 */
async function parallelSchedule(aDir: string): Promise<string> {
  await writeFile(join(aDir, "a.wav"), wav(3))
  await writeFile(join(aDir, "b.wav"), wav(2))
  const voices: string[] = []
  for (let v = 0; v < 16; v++) voices.push(voice(v, 0, `b${v}`, entry(300, 4 + v * 0.25, 120 + v * 9) + entry(300, 6, 200 + v * 3)))
  voices.push(voice(16, 2, "a.wav", entry(600, 0, 0, 0.5)))
  voices.push(voice(17, 2, "b.wav", entry(600, 0, 0, 0.5)))
  const path = join(aDir, "parallel.gnaural")
  await writeFile(path, scheduleXml(voices))
  return path
}

type Line = { readonly text: string }
type Run = { readonly code: number; readonly ms: number; readonly lines: readonly Line[]; readonly stderr: string }

async function runExe(aArgs: readonly string[]): Promise<Run> {
  const t0 = performance.now()
  const proc = Bun.spawn([gnauralExePath, ...aArgs], { cwd: gnauralCwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  const ms = performance.now() - t0
  const lines = stdout.split("\n").map((l) => l.replace(/\r$/u, "")).filter((l, i, all) => !(i === all.length - 1 && l === ""))
  return { code, ms, lines: lines.map((text) => ({ text })), stderr }
}

const PULSE = /^Pulse: stage=(load|generator|synth|end) done=(-?\d+) total=(-?\d+) serial=(\d+) what=(.+)$/u
type Pulse = { readonly index: number; readonly stage: string; readonly done: number; readonly total: number; readonly serial: number; readonly what: string }

function pulsesOf(aRun: Run): Pulse[] {
  const out: Pulse[] = []
  aRun.lines.forEach((line, index) => {
    const m = PULSE.exec(line.text)
    if (m !== null) out.push({ index, stage: m[1]!, done: Number(m[2]), total: Number(m[3]), serial: Number(m[4]), what: m[5]! })
  })
  return out
}

/** Общие инварианты любой строки вывода рендера в файл (и успешного, и нет). */
function expectWellFormed(aRun: Run): Pulse[] {
  expect(aRun.lines[0]?.text ?? "").toMatch(/^Pulse: stage=load done=0 total=-1 serial=0 what=schedule \S/u)
  expect(aRun.lines[1]?.text ?? "").toStartWith("Loading: ")
  for (const line of aRun.lines) {
    // Ни одной склейки: «Pulse:» встречается только как целая строка пульса с её начала.
    if (line.text.includes("Pulse:")) expect(line.text).toMatch(PULSE)
    if (/PCM (mapped|copied|skipped)/u.test(line.text)) expect(line.text).toMatch(/^ {2}PCM (mapped|copied): .+ \(\d+ samples, \d+s\)$|^ {2}PCM skipped \(muted\): .+$/u)
  }
  const pulses = pulsesOf(aRun)
  const periodic = pulses.filter((p) => p.stage !== "end")
  expect(Math.abs(periodic.length - Math.floor(aRun.ms / 1000))).toBeLessThanOrEqual(1)
  let total: number | null = null
  for (let i = 0; i < pulses.length; i++) {
    const p = pulses[i]!
    expect(p.what.trim()).not.toBe("")
    if (i > 0) {
      expect(p.serial).toBeGreaterThanOrEqual(pulses[i - 1]!.serial)
      expect(p.done).toBeGreaterThanOrEqual(pulses[i - 1]!.done)
    }
    if (p.stage === "synth" || p.stage === "end") {
      expect(p.total).toBeGreaterThan(0)
      expect(p.done).toBeLessThanOrEqual(p.total)
      if (total === null) total = p.total
      expect(p.total).toBe(total)
    }
  }
  return pulses
}

async function wavDataFrames(aPath: string): Promise<number> {
  const f = await open(aPath, "r")
  try {
    const head = Buffer.alloc(44)
    await f.read(head, 0, 44, 0)
    expect(head.toString("ascii", 36, 40)).toBe("data")
    return head.readUInt32LE(40) / 4
  } finally {
    await f.close()
  }
}

/** Успешный рендер: одна строка end перед итоговыми, после итоговых пульса нет, итог = кадрам файла. */
async function expectWritten(aRun: Run, aDataFrames: number): Promise<Pulse> {
  expect(aRun.stderr).toBe("")
  expect(aRun.code).toBe(0)
  const pulses = expectWellFormed(aRun)
  const ends = pulses.filter((p) => p.stage === "end")
  expect(ends.length).toBe(1)
  const end = ends[0]!
  expect(end.index).toBe(pulses[pulses.length - 1]!.index)
  const finalAt = aRun.lines.findIndex((l) => /^(Range:|Render stats|Done\.)/u.test(l.text))
  expect(finalAt).toBe(end.index + 1)
  expect(aRun.lines[aRun.lines.length - 1]!.text).toStartWith("Done. ")
  expect(end.serial).toBeGreaterThan(0)
  expect({ done: end.done, total: end.total }).toEqual({ done: aDataFrames, total: aDataFrames })
  return end
}

/** Отказ или исключение: процесс вышел, строки end нет, пульс — только до выхода, без склеек. */
function expectStoppedWithoutEnd(aRun: Run): void {
  const pulses = expectWellFormed(aRun)
  expect(pulses.some((p) => p.stage === "end")).toBe(false)
  expect(aRun.lines.some((l) => /^(Range:|Render stats|Done\.)/u.test(l.text))).toBe(false)
}

describe.if(canRun)("SLW1.3: строка пульса движка (настоящий Gnaural.exe)", () => {
  test("-o, параллельный путь: пульс с начала до конца, итог = кадрам файла, предмет — голос", async () => {
    const dir = await workDir()
    const schedule = await parallelSchedule(dir)
    const out = join(dir, "full.wav")
    const run = await runExe([schedule, "-o", out])
    const frames = await wavDataFrames(out)
    await expectWritten(run, frames)
    const synth = pulsesOf(run).filter((p) => p.stage === "synth")
    // Несколько секунд синтеза: строки synth есть, и в них предмет — голос самой старой единицы или блок сведения.
    expect(synth.length).toBeGreaterThanOrEqual(1)
    for (const p of synth) expect(p.what).toMatch(/^voice #\d+ id=\d+ \S|^mix block at frame \d+$|^start of synthesis$|^tail \(sequential\)$/u)
    expect(run.lines.filter((l) => /^ {2}PCM (?:mapped|copied): /u.test(l.text)).length).toBe(2)
  }, RENDER_TIMEOUT_MS)

  test("--range: окно внутри балка и окно, задевающее хвост — итог = frameCount = кадрам файла, Range: после end", async () => {
    const dir = await workDir()
    const schedule = await parallelSchedule(dir)
    for (const [from, to] of [["100", "101.5"], ["590", "700"]] as const) {
      const out = join(dir, `range-${from}.wav`)
      const run = await runExe([schedule, "-o", out, "--range", from, to])
      const frames = await wavDataFrames(out)
      const end = await expectWritten(run, frames)
      const range = /^Range: firstFrame=(\d+) frameCount=(\d+)$/u.exec(run.lines[end.index + 1]!.text)
      expect(range).not.toBeNull()
      expect(Number(range![2])).toBe(frames)
    }
  }, RENDER_TIMEOUT_MS)

  test("--range последовательным окном (розовый шум) — итог = кадрам файла", async () => {
    const dir = await workDir()
    const schedule = join(dir, "pink.gnaural")
    await writeFile(schedule, scheduleXml([voice(0, 1, "pink", entry(20, 0, 0, 0.2) + entry(20, 0, 0, 0.4)), voice(1, 0, "b", entry(40, 5, 150))]))
    const out = join(dir, "pink-range.wav")
    const run = await runExe([schedule, "-o", out, "--range", "10", "12"])
    await expectWritten(run, await wavDataFrames(out))
  }, RENDER_TIMEOUT_MS)

  test("<loops> 3 (последовательный путь) и --fallback-duration — итог = кадрам файла", async () => {
    const dir = await workDir()
    const looped = join(dir, "looped.gnaural")
    await writeFile(looped, scheduleXml([voice(0, 0, "b", entry(1.3, 5, 150) + entry(1.2, 7, 160))], 3))
    const loopedOut = join(dir, "looped.wav")
    await expectWritten(await runExe([looped, "-o", loopedOut]), await wavDataFrames(loopedOut))

    // Без длительности (одна точка): длину приносит флаг, и пишется ровно она.
    const endless = join(dir, "endless.gnaural")
    await writeFile(endless, scheduleXml([voice(0, 0, "b", entry(0, 5, 150))]))
    const endlessOut = join(dir, "endless.wav")
    await expectWritten(await runExe([endless, "-o", endlessOut, "--fallback-duration", "3.3"]), Math.round(3.3 * 44100))
    expect(await wavDataFrames(endlessOut)).toBe(Math.round(3.3 * 44100))
  }, RENDER_TIMEOUT_MS)

  test("экспорт во FLAC — итог = кадрам файла (их считает тот же движок обратной конвертацией)", async () => {
    const dir = await workDir()
    const schedule = join(dir, "flac.gnaural")
    await writeFile(schedule, scheduleXml([voice(0, 0, "b", entry(2.5, 5, 150) + entry(2.5, 7, 170))]))
    const flac = join(dir, "out.flac")
    const run = await runExe([schedule, "-o", flac])
    const back = join(dir, "back.wav")
    const convert = await runExe(["--convert-audio", flac, back])
    expect(convert.code).toBe(0)
    // --convert-audio пульса не печатает (SLW-D12).
    expect(convert.lines.some((l) => l.text.includes("Pulse:"))).toBe(false)
    await expectWritten(run, await wavDataFrames(back))
  }, RENDER_TIMEOUT_MS)

  test("отказ кодом 2, исключение писателя, исключение загрузки: строки end нет, процесс выходит", async () => {
    const dir = await workDir()
    const endless = join(dir, "endless.gnaural")
    await writeFile(endless, scheduleXml([voice(0, 0, "b", entry(0, 5, 150))]))
    const refused = await runExe([endless, "-o", join(dir, "r.wav"), "--range", "0", "1", "--fallback-duration", "3"])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain("--range is not supported for this schedule")
    expectStoppedWithoutEnd(refused)

    const short = join(dir, "short.gnaural")
    await writeFile(short, scheduleXml([voice(0, 0, "b", entry(1, 5, 150))]))
    const writerThrows = await runExe([short, "-o", join(dir, "out.mp3")])
    expect(writerThrows.code).toBe(1)
    expect(writerThrows.stderr).toContain("Unsupported audio output format")
    expectStoppedWithoutEnd(writerThrows)

    const broken = join(dir, "broken.gnaural")
    await writeFile(broken, "<gnaural><voice>")
    const loadThrows = await runExe([broken, "-o", join(dir, "b.wav")])
    expect(loadThrows.code).toBe(255)
    expectStoppedWithoutEnd(loadThrows)
  }, RENDER_TIMEOUT_MS)
})
