// gnaural-render-speed GRS3.2 (GRS-D3, GRS-D4): полный рендер, поделённый по времени, на НАСТОЯЩЕМ Gnaural.exe.
//
// Движок режет рендер на отрезки по 65536 кадров: «разведчик» идёт по расписанию без звука и на границе отрезка
// отдаёт состояние, рабочие потоки считают отрезки. Файл обязан совпасть с рендером в один поток до бита.
// Поле состояния, которое разведчик ведёт неверно, слышно только на своём типе голоса, поэтому расписаний много:
//   - каждый тип голоса отдельно и все вместе, на трёх петлях, с голосами короче петли (они замолкают);
//   - «Шум» с движением и своей волной у каждого уха — без движения положение волны не слышно;
//   - изохронный голос с почти неизменным биением — только на нём слышно прежнее биение и длину полупериода;
//   - одна точка, пустой, заглушённый, «Моно», обмен каналов, расписание без длительности.
// Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-time-render.test.ts")
const TEST_TIMEOUT_MS = 60_000
const THREADS = [2, 3, 8, 15] as const
/** Семь с лишним секунд — пять целых отрезков и хвост. */
const LENGTH_SEC = 7.7

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)))
})

function wav(aSeconds: number): Buffer {
  const frames = Math.round(aSeconds * 44100)
  const file = Buffer.alloc(44 + frames * 4)
  file.write("RIFF", 0, "ascii")
  file.writeUInt32LE(36 + frames * 4, 4)
  file.write("WAVEfmt ", 8, "ascii")
  file.writeUInt32LE(16, 16)
  file.writeUInt16LE(1, 20)
  file.writeUInt16LE(2, 22)
  file.writeUInt32LE(44100, 24)
  file.writeUInt32LE(176400, 28)
  file.writeUInt16LE(4, 32)
  file.writeUInt16LE(16, 34)
  file.write("data", 36, "ascii")
  file.writeUInt32LE(frames * 4, 40)
  for (let i = 0; i < frames; i++) {
    file.writeInt16LE(Math.round(6000 * Math.sin(i / 17)), 44 + i * 4)
    file.writeInt16LE(Math.round(5000 * Math.sin(i / 31)), 46 + i * 4)
  }
  return file
}

const entry = (aDuration: number, aBase: number, aBeat: number, aVol: number, aExtra = ""): string =>
  `<entry duration="${aDuration}" basefreq="${aBase}" beatfreq="${aBeat}" volume_left="${aVol}" volume_right="${aVol * 0.7}" ${aExtra}/>`

type VoiceOptions = { readonly mute?: boolean; readonly mono?: boolean; readonly tags?: string }
let nextId = 1
const rawVoice = (aType: number, aEntries: string, aOptions: VoiceOptions = {}): string =>
  `<voice><id>${nextId++}</id><type>${aType}</type><description>${aType === 2 ? "clip.wav" : "v"}</description>` +
  `<voice_mute>${aOptions.mute === true ? 1 : 0}</voice_mute><voice_mono>${aOptions.mono === true ? 1 : 0}</voice_mono>` +
  `${aOptions.tags ?? ""}<entries>${aEntries}</entries></voice>`

/** Основа и биение по типу голоса; у капель и дождя это частота падения и число капель. */
const PITCH: Readonly<Record<number, readonly [number, number]>> = {
  0: [200, 10], 1: [0, 0], 2: [0, 0], 3: [180, 7], 4: [180, 9], 5: [0.5, 20], 6: [0.6, 40], 7: [200, 2], 8: [0, 0],
}
const TYPES = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const
const NAMES = ["бинауральный", "розовый шум", "PCM", "изохронный", "изохронный попеременный", "капли", "дождь", "SAM", "«Шум»"] as const

/** Голос из двух точек с меняющимися значениями: доли длины 0,37 и 0,63. */
function voice(aType: number, aSeconds: number, aOptions: VoiceOptions = {}): string {
  const [base, beat] = PITCH[aType]!
  const noise = (aFlow: number, aRate: number, aWidth: number): string =>
    aType !== 8 ? "" : `mindwave_noise_flow="${aFlow}" mindwave_noise_flow_rate="${aRate}" mindwave_noise_width="${aWidth}"`
  const tags = aType !== 8 ? "" : "<mindwave_noise_color>brown</mindwave_noise_color><mindwave_noise_flow_kind>both</mindwave_noise_flow_kind>" +
    "<mindwave_noise_flow_ears>separate</mindwave_noise_flow_ears>"
  return rawVoice(aType, entry(aSeconds * 0.37, base, beat, 0.3, noise(80, 25, 40)) + entry(aSeconds * 0.63, base * 1.3, beat * 1.7, 0.2, noise(100, 7, 90)), { tags, ...aOptions })
}

const schedule = (aVoices: readonly string[], aLoops = 1, aSwap = 0): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>t</title><author>a</author><schedule_description>d</schedule_description><loops>${aLoops}</loops>` +
  `<overallvolume_left>0.9</overallvolume_left><overallvolume_right>1.0</overallvolume_right><stereoswap>${aSwap}</stereoswap>${aVoices.join("")}</gnaural>\n`

const HALF_PERIOD_LOW = 22050 / 4410.499
const HALF_PERIOD_HIGH = 22050 / 4410.501

type Case = { readonly name: string; readonly xml: string; readonly args?: readonly string[] }
const CASES: readonly Case[] = [
  ...TYPES.map((t): Case => ({ name: NAMES[t], xml: schedule([voice(t, LENGTH_SEC)]) })),
  // Голос короче петли замолкает и на следующей играет снова; длинный держит петлю.
  ...TYPES.map((t): Case => ({ name: `${NAMES[t]}: три петли, короткий рядом с длинным`, xml: schedule([voice(t, LENGTH_SEC * 0.31), voice(0, LENGTH_SEC), voice(t, LENGTH_SEC * 0.77)], 3) })),
  { name: "все типы, три петли, обмен каналов", xml: schedule(TYPES.map((t) => voice(t, LENGTH_SEC)), 3, 1) },
  { name: "розовые голоса разной длины", xml: schedule([0.4, 1, 0.7, 0.95].map((part) => voice(1, LENGTH_SEC * part)), 2) },
  { name: "заглушённые и «Моно»", xml: schedule([voice(1, LENGTH_SEC, { mute: true }), voice(1, LENGTH_SEC, { mono: true }), voice(5, LENGTH_SEC, { mono: true }), voice(3, LENGTH_SEC, { mute: true }), voice(4, LENGTH_SEC, { mono: true }), voice(8, LENGTH_SEC, { mute: true })]) },
  { name: "одна точка и пустой голос рядом с обычным", xml: schedule([rawVoice(0, entry(0, 150, 5, 0.3)), rawVoice(1, ""), voice(3, LENGTH_SEC), rawVoice(1, entry(0, 0, 0, 0.2)), rawVoice(3, entry(0, 150, 5, 0.3)), rawVoice(8, entry(0, 0, 0, 0.2))]) },
  // Полупериоды 4410,499 и 4410,501 отсчёта: биение меняется меньше чем на 1e-9 за шаг, и счётчик не пересчитывается —
  // его длина помнит начало записи.
  { name: "изохронный с почти неизменным биением", xml: schedule([rawVoice(3, entry(LENGTH_SEC / 2, 150, HALF_PERIOD_LOW, 0.3) + entry(LENGTH_SEC / 2, 150, HALF_PERIOD_HIGH, 0.3)), rawVoice(4, entry(LENGTH_SEC / 2, 170, HALF_PERIOD_LOW, 0.3) + entry(LENGTH_SEC / 2, 170, HALF_PERIOD_HIGH, 0.3))]) },
  { name: "без длительности", args: ["--fallback-duration", "7.123"], xml: schedule([rawVoice(0, entry(0, 150, 5, 0.3)), rawVoice(1, entry(0, 0, 0, 0.2)), rawVoice(3, entry(0, 150, 5, 0.3)), rawVoice(5, entry(0, 0.5, 20, 0.3)), rawVoice(8, entry(0, 0, 0, 0.2)), rawVoice(7, entry(0, 190, 3, 0.2)), rawVoice(2, entry(0, 0, 0, 0.2))]) },
]

async function renderFile(aSchedule: string, aOut: string, aThreads: number, aArgs: readonly string[] = []): Promise<string> {
  const proc = Bun.spawn([gnauralExePath, aSchedule, "-o", aOut, ...aArgs], {
    cwd: gnauralCwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GNAURAL_RENDER_THREADS: String(aThreads) },
  })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  expect(stderr).toBe("")
  expect(code).toBe(0)
  return stdout
}

async function render(aSchedule: string, aOut: string, aThreads: number, aArgs: readonly string[] = []): Promise<string> {
  const stdout = await renderFile(aSchedule, aOut, aThreads, aArgs)
  // Путь доказан счётом единиц работы (один поток — по единице на 4096 кадров): молчаливый отказ делить дал бы равенство сам собой.
  const pulse = /^Pulse: stage=end done=(\d+) total=\d+ serial=(\d+) /mu.exec(stdout)
  expect(pulse).not.toBeNull()
  const chunks = Number(pulse![1]) / 4096
  if (aThreads === 1) expect(Number(pulse![2])).toBeGreaterThanOrEqual(chunks)
  else expect(Number(pulse![2])).toBeLessThan(chunks * 0.7)
  const bytes = await readFile(aOut)
  await rm(aOut)
  return createHash("sha256").update(bytes).digest("hex")
}

describe.if(canRun)("рендер, поделённый по времени, равен рендеру в один поток", () => {
  async function workDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "grs-time-render-"))
    dirs.push(dir)
    await writeFile(join(dir, "clip.wav"), wav(3))
    return dir
  }

  for (const c of CASES) {
    test(c.name, async () => {
      const dir = await workDir()
      const path = join(dir, "s.gnaural")
      await writeFile(path, c.xml)
      const single = await render(path, join(dir, "1.wav"), 1, c.args)
      const parallel = await Promise.all(THREADS.map((n) => render(path, join(dir, `${n}.wav`), n, c.args)))
      expect(parallel).toEqual(THREADS.map(() => single))
    }, TEST_TIMEOUT_MS)
  }

  test("FLAC: все типы, три петли", async () => {
    const dir = await workDir()
    const path = join(dir, "s.gnaural")
    await writeFile(path, schedule(TYPES.map((t) => voice(t, LENGTH_SEC)), 3))
    const single = await render(path, join(dir, "1.flac"), 1)
    const parallel = await Promise.all(THREADS.map((n) => render(path, join(dir, `${n}.flac`), n)))
    expect(parallel).toEqual(THREADS.map(() => single))
  }, TEST_TIMEOUT_MS)

  // Окно --range считают те же отрезки, и оно обязано быть куском полного рендера в один поток. Границы: сетка в 16 кадров,
  // окно короче отрезка, начало прямо перед хвостом (он пишется кусками по 4096 от своего начала) и окно за концом.
  const TAIL_START_SEC = ((Math.floor((LENGTH_SEC * 44100) / 65536) - 1) * 65536) / 44100
  const WINDOWS: readonly (readonly [number, number])[] = [
    [0, 1], [0.0003, 5.3], [2.2, 2.21], [1.4, 4.7], [TAIL_START_SEC - 0.02, TAIL_START_SEC], [TAIL_START_SEC - 0.02, LENGTH_SEC], [LENGTH_SEC - 0.1, LENGTH_SEC + 5],
  ]
  for (const pink of [false, true]) {
    test(`--range: ${pink ? "с розовым шумом" : "без розового шума"}`, async () => {
      const dir = await workDir()
      const path = join(dir, "s.gnaural")
      const types = pink ? [0, 1, 2, 7, 8, 1] : [0, 2, 7, 8]
      await writeFile(path, schedule(types.map((t, i) => voice(t, LENGTH_SEC * (i === 0 ? 1 : 1 - i * 0.13)))))
      const fullPath = join(dir, "full.wav")
      await renderFile(path, fullPath, 1)
      const full = await readFile(fullPath)
      for (const [from, to] of WINDOWS) {
        await Promise.all(THREADS.map(async (n) => {
          const out = join(dir, `r${n}.wav`)
          const stdout = await renderFile(path, out, n, ["--range", String(from), String(to)])
          const range = /^Range: firstFrame=(\d+) frameCount=(\d+)\r?$/mu.exec(stdout)
          expect(range).not.toBeNull()
          const [first, count] = [Number(range![1]), Number(range![2])]
          expect(first).toBeLessThanOrEqual(Math.round(from * 44100))
          expect(first + count).toBeGreaterThanOrEqual(Math.min(Math.round(to * 44100), Math.round(LENGTH_SEC * 44100)))
          const part = await readFile(out)
          expect({ from, n, bytes: part.length - 44 }).toEqual({ from, n, bytes: count * 4 })
          expect({ from, n, same: part.subarray(44).equals(full.subarray(44 + first * 4, 44 + (first + count) * 4)) }).toEqual({ from, n, same: true })
        }))
      }
    }, TEST_TIMEOUT_MS)
  }
})
