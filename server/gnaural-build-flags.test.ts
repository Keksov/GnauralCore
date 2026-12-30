// Замок флагов сборки движка (план MindWaveCore/docs/gnaural-render-speed, GRS-D2).
//
// `-O2` ускоряет рендер, а звук оставляет прежним до бита; пропажа флага не видна ничем, кроме времени. `-B` обязателен
// вместе с ним: FPC не пересобирает готовые .ppu при смене `-O` и молча собирает смешанный бинарь (замер 2026-12-27).
//
// LMX4.5 (план linux-macos): то же держат конфиги Linux и macOS, а cli/build.ts и хосты знают одну и ту же папку сборки.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { BUILD_TARGETS, compilations } from "../cli/build.ts"
import { gnauralBuildDirName, resolveGnauralExecutablePath } from "./gnaural-path"

const CLI = join(import.meta.dir, "..", "cli")
const EXAMPLES = join(import.meta.dir, "..", "examples")
const flagsOf = (aPath: string): readonly string[] => readFileSync(aPath, "utf8")
  .split(/\r?\n/u)
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"))
const flags = flagsOf(join(CLI, "fpc-x64.cfg"))

describe("сборка Gnaural.exe", () => {
  test("cli/fpc-x64.cfg: ровно один уровень оптимизации, -O2", () => {
    expect(flags.filter((flag) => /^-O/u.test(flag))).toEqual(["-O2"])
  })

  test("cli/fpc-x64.cfg: -B — юниты собираются заново", () => {
    expect(flags).toContain("-B")
  })

  test("сборка идёт с этим конфигом и своих флагов оптимизации не добавляет; build_x64.bat только зовёт build.ts", () => {
    for (const { args } of compilations("win32", "x64")) expect(args.filter((arg) => /^-O/u.test(arg))).toEqual([])
    expect(compilations("win32", "x64")[0]!.args).toEqual(["-n", "@fpc-x64.cfg", "Gnaural.pas"])
    const bat = readFileSync(join(CLI, "build_x64.bat"), "utf8")
    expect(bat).toContain("build.ts")
    expect(bat).not.toContain("fpc")
  })
})

describe("сборка движка на трёх системах (cli/build.ts)", () => {
  const PLATFORMS = [["win32", "x64"], ["linux", "x64"], ["darwin", "arm64"]] as const
  /** Конфиг без имён платформы, папок и разделителей: то, что обязано совпадать. */
  const neutral = (aFlags: readonly string[]): readonly string[] => aFlags
    .map((flag) => flag.replaceAll("\\", "/").replace(/x86_64-win64|x86_64-linux|aarch64-darwin/u, "<fpc>")
      .replace(/build\/(?:x64|linux-x86_64|macos-arm64)/u, "build/<platform>"))
    .filter((flag) => !/^-[TP]/u.test(flag) && !flag.startsWith("-FD") && !flag.endsWith("/pthreads"))

  test("конфиги Linux и macOS отличаются от Windows только платформой: те же флаги, юниты и порядок", () => {
    for (const [platform, arch] of PLATFORMS) {
      const target = BUILD_TARGETS[`${platform}-${arch}`]!
      expect(neutral(flagsOf(join(CLI, target.engineConfig)))).toEqual(neutral(flags))
    }
    expect(flagsOf(join(CLI, "fpc-linux-x86_64.cfg")).slice(0, 2)).toEqual(["-Tlinux", "-Px86_64"])
    expect(flagsOf(join(CLI, "fpc-macos-arm64.cfg")).slice(0, 2)).toEqual(["-Tdarwin", "-Paarch64"])
  })

  test("движок выходит туда, где его ищут хосты; генератор — рядом с примером, под unix без .exe", () => {
    for (const [platform, arch] of PLATFORMS) {
      const target = BUILD_TARGETS[`${platform}-${arch}`]!
      const [engine, ...generators] = compilations(platform, arch)
      const suffix = platform === "win32" ? ".exe" : ""
      const dir = gnauralBuildDirName(platform, arch)
      expect(engine!.output).toBe(join(CLI, "build", dir, `Gnaural${suffix}`))
      expect(flagsOf(join(CLI, target.engineConfig)).map((flag) => flag.replaceAll("\\", "/"))).toContain(`-FEbuild/${dir}`)
      expect(generators.map((aStep) => aStep.output)).toEqual(
        ["circle", "hypnosis", "solfeggio"].map((name) => join(EXAMPLES, name, name + suffix)))
      for (const step of compilations(platform, arch)) {
        expect(step.args[0]).toBe("-n")
        expect(existsSync(join(step.cwd, step.args[1]!.slice(1)))).toBe(true)
        expect(existsSync(join(step.cwd, step.args.at(-1)!))).toBe(true)
      }
    }
    const here = compilations(process.platform, process.arch)[0]!.output
    if ((process.env.GNAURAL_EXE ?? "").trim() === "") expect(resolveGnauralExecutablePath().gnauralExePath).toBe(here)
  })

  test("собранный генератор git не видит ни под одной системой", () => {
    for (const name of ["circle", "hypnosis", "solfeggio"]) {
      const ignored = readFileSync(join(EXAMPLES, name, ".gitignore"), "utf8").split(/\r?\n/u)
      expect(ignored).toContain(`${name}.exe`)
      expect(ignored).toContain(`/${name}`)
    }
  })
})
