// СТЕНД (linux-macos LMX4.1; полный GPR0.3, QA-I65): как движок запускает программу-генератор — `runExternalCommand`
// в cli/core/GnauralExternalCommand.pas. НАСТОЯЩИЙ Gnaural.exe и настоящий генератор, который умеет всё, чего не умеет
// examples/circle: отказать, повиснуть, прочитать stdin, завалить обе трубы.
//
// ЗАЧЕМ. LMX4.2 заменил WinAPI на TProcess. У RTL слабее цитирование аргументов, stdin ребёнка — живая труба, буфер
// трубы меньше, класс приоритета назван явно, а на unix пустой аргумент обрывает argv, отказ запуска выглядит кодом
// 127, смерть от сигнала — кодом 0. Стенд описывает поведение ДО замены (приоритет дописан в LMX4.2 и проверен на
// прежнем движке) и обязан проходить на Linux и macOS (LMX4.6, LMX4.7).
//
// Срок генератора под нехваткой процессора — gnaural-generator-deadline.test.ts; кириллица в пути через `load` и
// `loaded.file` — gnaural-cyrillic-path.test.ts (T-107).
//
// Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { constants, tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-external-command.test.ts")

const EXE = process.platform === "win32" ? ".exe" : ""
/** Срок генератора, уснувшего навсегда. Остальным случаям срок не укорачиваем: у движка он 30 с. */
const HANG_TIMEOUT_MS = 2_000
/** Больше любого буфера трубы: у Windows 4 КБ, у TProcess 1 КБ, у Linux 64 КБ. */
const FLOOD_BYTES = 1 << 20
const FLOOD_ENTRIES = 5_000

const root = mkdtempSync(join(tmpdir(), "lmx41-generator-"))
/** Пробел и кириллица сразу — и в каталоге, и в именах генератора и расписания. */
const dir = join(root, "каталог с пробелом")
const generatorExe = join(dir, `мой генератор${EXE}`)
const asleepReport = join(dir, "отчёт asleep.json")

const report = <T>(aPath: string): T => JSON.parse(readFileSync(aPath, "utf8")) as T

const alive = (aPid: number): boolean => {
  try {
    process.kill(aPid, 0)
    return true
  } catch {
    return false
  }
}

afterAll(async () => {
  // Движок, который не гасит уснувший генератор, краснит свой тест по сроку; сам генератор жить не остаётся.
  if (existsSync(asleepReport)) {
    const { pid } = report<{ pid: number }>(asleepReport)
    if (alive(pid)) process.kill(pid, "SIGKILL")
  }
  // Файл только что погашенного генератора Windows отпускает не сразу.
  for (let i = 0; ; i += 1) {
    try {
      return rmSync(root, { recursive: true, force: true })
    } catch (error) {
      if (i === 30) throw error
      await Bun.sleep(100)
    }
  }
})

beforeAll(async () => {
  if (!canRun) return
  mkdirSync(dir)
  const source = join(root, "generator.js")
  writeFileSync(
    source,
    `import { readSync, writeFileSync, writeSync } from "node:fs"
import { getPriority } from "node:os"
const argv = process.argv.slice(2)
const value = (aName) => argv[argv.indexOf("--" + aName) + 1]
const report = (aData) => writeFileSync(value("report"), JSON.stringify(aData))
// Запись до конца: при полной трубе writeSync пишет часть или отвечает EAGAIN.
const put = (aFd, aText) => {
  const bytes = Buffer.from(aText)
  for (let at = 0; at < bytes.length; ) {
    try { at += writeSync(aFd, bytes, at) } catch (error) { if (error.code !== "EAGAIN") throw error }
  }
}
const entry = '<entry duration="1" volume_left="0.1" volume_right="0.1" beatfreq="4" basefreq="200"/>\\n'
const flood = (aMark) => ("x".repeat(99) + "\\n").repeat(${FLOOD_BYTES / 100}) + aMark
switch (value("role")) {
  case "args":
    report(argv)
    put(1, entry)
    break
  case "refuse":
    put(1, value("out"))
    put(2, value("err"))
    process.exitCode = Number(value("code"))
    break
  case "stdin": {
    let bytes = 0
    const chunk = Buffer.alloc(64)
    try {
      for (let n; (n = readSync(0, chunk)) > 0; ) bytes += n
    } catch (error) {
      if (error.code !== "EOF") throw error
    }
    report({ bytes })
    put(1, entry)
    break
  }
  case "priority":
    report({ priority: getPriority() })
    put(1, entry)
    break
  case "killed":
    put(1, entry)
    process.kill(process.pid, "SIGKILL")
    break
  case "flood-err-first":
    put(2, flood("КОНЕЦ-STDERR"))
    put(1, entry.repeat(${FLOOD_ENTRIES}))
    process.exitCode = Number(value("code"))
    break
  case "flood-out-first":
    put(1, entry.repeat(${FLOOD_ENTRIES}))
    put(2, flood("КОНЕЦ-STDERR"))
    break
  case "asleep":
    report({ pid: process.pid })
    setInterval(() => {}, 1 << 30)
}
`,
  )
  const built = join(root, `generator${EXE}`)
  const build = Bun.spawn([process.execPath, "build", "--compile", source, "--outfile", built], { cwd: root, stdout: "ignore", stderr: "pipe" })
  const stderr = await new Response(build.stderr).text()
  if ((await build.exited) !== 0) throw new Error(`генератор не собран: ${stderr}`)
  copyFileSync(built, generatorExe)
}, 60_000)

interface Run {
  readonly code: number
  readonly stderr: string
  readonly entries: number
  readonly schedule: string
  readonly ms: number
}

const xml = (aValue: string): string =>
  aValue.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\t/g, "&#9;")

/** Дамп расписания, единственная точка которого — вызов генератора с атрибутами aAttributes. */
const dump = async (
  aName: string,
  aAttributes: Readonly<Record<string, string>>,
  aOptions: { readonly generator?: string; readonly env?: Readonly<Record<string, string>>; readonly launcher?: readonly string[] } = {},
): Promise<Run> => {
  const schedule = join(dir, `${aName} расписание.gnaural`)
  const attributes = Object.entries(aAttributes).map(([aKey, aValue]) => `${aKey}="${xml(aValue)}"`)
  writeFileSync(
    schedule,
    '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>lmx41</title><loops>1</loops><overallvolume_left>1</overallvolume_left>' +
      "<overallvolume_right>1</overallvolume_right><stereoswap>0</stereoswap><voice><id>0</id><type>0</type><description>v</description>" +
      `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries><entry type="preparse" generator="${xml(aOptions.generator ?? generatorExe)}" ` +
      `${attributes.join(" ")}/></entries></voice></gnaural>\n`,
  )
  const from = performance.now()
  // stdin движка — открытая труба с данными, как у `--server`: генератору она достаться не должна.
  const engine = Bun.spawn([...(aOptions.launcher ?? []), gnauralExePath, "--dump-schedule", schedule], {
    cwd: gnauralCwd,
    env: { ...process.env, ...aOptions.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  engine.stdin.write("команда движку\n")
  void engine.stdin.flush()
  const [stdout, stderr, code] = await Promise.all([new Response(engine.stdout).text(), new Response(engine.stderr).text(), engine.exited])
  const ms = performance.now() - from
  const entries = code === 0 ? (JSON.parse(stdout) as { voices: { entryCount: number }[] }).voices[0]!.entryCount : 0
  return { code, stderr, entries, schedule, ms }
}

describe.if(canRun)("LMX4.1: движок запускает программу-генератор (настоящий Gnaural.exe)", () => {
  test("успех: пробел и кириллица в путях, каждый аргумент доходит буквально", async () => {
    const reportPath = join(dir, "отчёт args.json")
    const tricky = {
      role: "args",
      report: reportPath,
      empty: "",
      space: "два слова",
      tab: "до\tпосле",
      quote: 'он сказал "да"',
      slash_quote: 'путь\\"кавычка',
      slashes_quote: 'два\\\\" и пробел',
      tail_slash: "C:\\каталог с пробелом\\",
      tail_slash_plain: "C:\\temp\\",
      shell: "%PATH% $HOME *.* 'a' & b | c > d ^ `e`",
      emoji: "звук 🎧",
    }
    const run = await dump("args", tricky)
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(run.entries).toBe(1)

    const argv = report<string[]>(reportPath)
    expect(argv.slice(0, 2)).toEqual(["--gnaural_file", run.schedule])
    expect(argv[2]).toBe("--line_no")
    // Порядок атрибутов — дело разборщика XML; пара «имя, значение» обязана дойти вся.
    const got = Object.fromEntries(Array.from({ length: (argv.length - 4) / 2 }, (_, i) => [argv[4 + i * 2], argv[5 + i * 2]]))
    expect(got).toEqual(Object.fromEntries(Object.entries(tricky).map(([aKey, aValue]) => [`--${aKey}`, aValue])))
  }, 30_000)

  test("ненулевой код — отказ; причина берётся из stderr, без него из stdout, без обоих — код", async () => {
    const [both, onlyOut, silent] = await Promise.all([
      dump("refuse-err", { role: "refuse", code: "3", out: "строка stdout", err: "причина отказа" }),
      dump("refuse-out", { role: "refuse", code: "1", out: "причина в stdout", err: "" }),
      dump("refuse-silent", { role: "refuse", code: "127", out: "", err: "" }),
    ])
    for (const run of [both, onlyOut, silent]) expect(run.code).not.toBe(0)
    expect(both.stderr).toContain("причина отказа")
    expect(both.stderr).not.toContain("строка stdout")
    expect(onlyOut.stderr).toContain("причина в stdout")
    expect(silent.stderr).toContain("Preparse generator failed with exit code 127")
  }, 30_000)

  test("генератор читает stdin — сразу конец файла, команды движка ему не достаются", async () => {
    const reportPath = join(dir, "отчёт stdin.json")
    const run = await dump("stdin", { role: "stdin", report: reportPath })
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(run.entries).toBe(1)
    expect(report<{ bytes: number }>(reportPath)).toEqual({ bytes: 0 })
  }, 40_000)

  test("вывод больше буфера трубы: оба потока, в любом порядке, доходят целиком", async () => {
    const [errFirst, outFirst, refused] = await Promise.all([
      dump("flood-err", { role: "flood-err-first", code: "0" }),
      dump("flood-out", { role: "flood-out-first" }),
      dump("flood-refused", { role: "flood-err-first", code: "5" }),
    ])
    expect([errFirst.code, errFirst.entries]).toEqual([0, FLOOD_ENTRIES])
    expect([outFirst.code, outFirst.entries]).toEqual([0, FLOOD_ENTRIES])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr.length).toBeGreaterThan(FLOOD_BYTES * 0.99)
    expect(refused.stderr).toContain("КОНЕЦ-STDERR")
  }, 40_000)

  test("генератор завис — отказ по сроку, и сам он погашен", async () => {
    const run = await dump("asleep", { role: "asleep", report: asleepReport }, { env: { GNAURAL_GENERATOR_TIMEOUT_MS: String(HANG_TIMEOUT_MS) } })
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain(`Preparse generator timed out after 2 seconds: ${generatorExe}`)
    expect(run.ms).toBeGreaterThan(HANG_TIMEOUT_MS - 100)
    const { pid } = report<{ pid: number }>(asleepReport)
    for (let i = 0; i < 30 && alive(pid); i += 1) await Bun.sleep(100)
    expect(alive(pid)).toBe(false)
  }, 30_000)

  test("генератор фонового рендера остаётся фоновым: приоритет движка достаётся и ему", async () => {
    // Движок обязан РОДИТЬСЯ с низким приоритетом — иначе генератор успел бы стартовать раньше смены. Поэтому его
    // запускает посредник, который сначала понизил себя.
    const launcher = join(root, "launcher.js")
    writeFileSync(
      launcher,
      `import { spawnSync } from "node:child_process"
import { setPriority } from "node:os"
setPriority(0, ${constants.priority.PRIORITY_LOW})
const [exe, ...args] = process.argv.slice(2)
process.exitCode = spawnSync(exe, args, { stdio: "inherit" }).status ?? 1
`,
    )
    const reportPath = join(dir, "отчёт priority.json")
    const run = await dump("priority", { role: "priority", report: reportPath }, { launcher: [process.execPath, launcher] })
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(report<{ priority: number }>(reportPath)).toEqual({ priority: constants.priority.PRIORITY_LOW })
  }, 30_000)

  // Под Windows сигналов нет: там это обычный ненулевой код.
  test.if(process.platform !== "win32")("генератор убит сигналом — отказ, хотя вывод он уже отдал", async () => {
    const run = await dump("killed", { role: "killed" })
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain(`Preparse generator was killed by signal 9: ${generatorExe}`)
  }, 30_000)

  test("файл есть, но не программа — ошибка запуска называет путь; файла нет — «not found»", async () => {
    const notProgram = join(dir, `не программа${EXE}`)
    writeFileSync(notProgram, "это текст\n")
    // Под unix это два разных отказа: нет права на исполнение и право есть, а формат чужой. Под Windows — один.
    const executable = join(dir, `не программа с правом${EXE}`)
    writeFileSync(executable, "это текст\n")
    chmodSync(executable, 0o755)
    const missing = join(dir, `нет такого${EXE}`)
    expect(existsSync(missing)).toBe(false)
    const [refused, foreign, absent] = await Promise.all([
      dump("not-program", { role: "args" }, { generator: notProgram }),
      dump("foreign", { role: "args" }, { generator: executable }),
      dump("missing", { role: "args" }, { generator: missing }),
    ])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain(`Failed to start preparse generator process: ${notProgram} (error code `)
    expect(foreign.code).not.toBe(0)
    expect(foreign.stderr).toContain(`Failed to start preparse generator process: ${executable} (error code `)
    expect(absent.code).not.toBe(0)
    expect(absent.stderr).toContain(`Preparse generator not found: ${missing}`)
  }, 30_000)
})
