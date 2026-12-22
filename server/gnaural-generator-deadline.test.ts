// ЗАМОК load-aware-deadlines LAD2.3 (F-0151, QA-I122; LAD-D1, LAD-D8): срок программы-генератора в движке считает только
// время, когда ей было на чём работать. НАСТОЯЩИЙ Gnaural.exe, настоящий генератор (bun), настоящая нехватка процессора.
//
//   * Голод: генератор прибит к ядру, которое целиком занято процессом выше приоритетом. Срок 2 с, голод 7 с — движок ждёт,
//     и рендер доходит. До правки генератор гасился по обычным часам: «Preparse generator timed out».
//   * Обёртка: генератор сам ничего не считает, голодает его дочерний процесс, — то же самое.
//   * Обратная сторона: генератор уснул навсегда — гасится в прежний срок.
//
// Срок укорочен ручкой GNAURAL_GENERATOR_TIMEOUT_MS: умолчание движка — 30 с, в наборе его не выждать. Остальные ядра
// машины свободны; занятое ядро освобождается само по сроку, даже если тест оборвут.
// Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { cpus, tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-generator-deadline.test.ts") && process.platform === "win32"

const TIMEOUT_MS = 2_000
const STARVED_MS = 7_000
/** Последнее ядро: `process.kill`, планировщик и соседи чаще живут на первых. */
const CORE = Math.min(cpus().length, 31) - 1

const dir = mkdtempSync(join(tmpdir(), "lad23-generator-"))
afterAll(async () => {
  // Файл только что погашенного генератора Windows отпускает не сразу.
  for (let i = 0; ; i += 1) {
    try {
      return rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      if (i === 30) throw error
      await Bun.sleep(100)
    }
  }
})

// Генератору движок сам передаёт первыми «--gnaural_file <путь>», поэтому bun.exe со скриптом им быть не может — собирается
// один exe на все роли; роль — атрибут расписания `role`.
const generatorExe = join(dir, "generator.exe")
beforeAll(async () => {
  if (!canRun) return
  const source = join(dir, "generator.js")
  writeFileSync(
    source,
    `import { dlopen } from "bun:ffi"
const role = process.argv[process.argv.indexOf("--role") + 1]
const pin = (aPriorityClass) => {
  const { symbols: k } = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "ptr" },
    SetProcessAffinityMask: { args: ["ptr", "u64"], returns: "i32" },
    SetPriorityClass: { args: ["ptr", "u32"], returns: "i32" },
  })
  if (k.SetProcessAffinityMask(k.GetCurrentProcess(), ${1n << BigInt(CORE)}n) === 0) throw new Error("ядро не назначено")
  k.SetPriorityClass(k.GetCurrentProcess(), aPriorityClass)
}
if (role === "hog") {
  pin(0x80) // HIGH_PRIORITY_CLASS: занять ядро на заданное время
  console.log("занято")
  const until = performance.now() + ${STARVED_MS}
  while (performance.now() < until) {}
} else if (role === "starving") {
  pin(0x20)
  // Половина секунды счёта — столько голодающему не достаётся, пока ядро занято.
  const cpu = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1000 }
  const from = cpu()
  while (cpu() - from < 500) {}
  console.log('<entry duration="1" volume_left="0.1" volume_right="0.1" beatfreq="4" basefreq="200"/>')
} else if (role === "wrapper") {
  process.stdout.write(Bun.spawnSync([process.execPath, "--role", "starving"]).stdout)
} else {
  setInterval(() => {}, 1 << 30)
}
`,
  )
  const build = Bun.spawn([process.execPath, "build", "--compile", source, "--outfile", generatorExe], { cwd: dir, stdout: "ignore", stderr: "pipe" })
  const stderr = await new Response(build.stderr).text()
  if ((await build.exited) !== 0) throw new Error(`генератор не собран: ${stderr}`)
}, 60_000)

const render = async (aRole: "starving" | "wrapper" | "asleep"): Promise<{ readonly code: number; readonly stderr: string; readonly ms: number }> => {
  const schedule = join(dir, `${aRole}.gnaural`)
  writeFileSync(
    schedule,
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>lad23</title><loops>1</loops><overallvolume_left>1</overallvolume_left>' +
      "<overallvolume_right>1</overallvolume_right><stereoswap>0</stereoswap><voice><id>0</id><type>0</type><description>v</description>" +
      `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries><entry type="preparse" generator="${generatorExe}" ` +
      `role="${aRole}"/></entries></voice></gnaural>\n`,
  )
  const from = performance.now()
  const engine = Bun.spawn([gnauralExePath, schedule, "-o", join(dir, `${aRole}.wav`)], {
    cwd: gnauralCwd,
    env: { ...process.env, GNAURAL_GENERATOR_TIMEOUT_MS: String(TIMEOUT_MS) },
    stdout: "ignore",
    stderr: "pipe",
  })
  const [stderr, code] = await Promise.all([new Response(engine.stderr).text(), engine.exited])
  return { code, stderr, ms: performance.now() - from }
}

/** Рендер, пока ядро генератора занято чужим процессом. */
const renderStarved = async (aRole: "starving" | "wrapper"): Promise<Awaited<ReturnType<typeof render>>> => {
  const busy = Bun.spawn([generatorExe, "--role", "hog"], { stdout: "pipe", stderr: "inherit" })
  const { value } = await busy.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toContain("занято")
  try {
    return await render(aRole)
  } finally {
    busy.kill()
    await busy.exited
  }
}

describe.if(canRun)("LAD2.3: срок генератора — на умных часах (настоящий Gnaural.exe)", () => {
  test("генератору не дают процессор втрое дольше срока — движок ждёт, рендер доходит", async () => {
    const run = await renderStarved("starving")
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    // Голод был: на свободном ядре весь рендер занимает около секунды.
    expect(run.ms).toBeGreaterThan(TIMEOUT_MS + 2_000)
  }, 60_000)

  test("голодает потомок генератора-обёртки — то же самое", async () => {
    const run = await renderStarved("wrapper")
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(run.ms).toBeGreaterThan(TIMEOUT_MS + 2_000)
  }, 60_000)

  test("генератор уснул — погашен в прежний срок", async () => {
    const run = await render("asleep")
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain("Preparse generator timed out after 2 seconds")
    expect(run.ms).toBeGreaterThan(TIMEOUT_MS - 100)
    expect(run.ms).toBeLessThan(TIMEOUT_MS + 3_000)
  }, 60_000)
})
