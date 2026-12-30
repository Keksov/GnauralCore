// Builds the engine and the generators of the examples on Windows x64, Linux x86_64 and macOS arm64.
// Plan linux-macos, LMX4.5 and LMX8.3 (LMX-D8, LMX-D22).
//
//   bun build.ts [clean]        clean: removes build/<platform> and builds nothing; on Windows also build_x64.bat [clean]
//
// The engine goes to build/<platform>/, where the hosts look for it (server/gnaural-path.ts); a generator goes beside its
// example, because a schedule names it by a relative path. Every compiler call takes no config but the one named here (-n).
// Exit codes: 1 wrong arguments      2 not a platform of the workspace      3 no toolchain      4 a program was not built
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"
import { gnauralBuildDirName, gnauralExecutableName } from "../server/gnaural-path.ts"

const CLI_DIR = import.meta.dir
const EXAMPLES_DIR = resolve(CLI_DIR, "..", "examples")
const TOOLCHAIN_DIR = resolve(CLI_DIR, "..", "..", "VendorsCore", "fpc", "fpc-main")
const GENERATORS = ["circle", "hypnosis", "solfeggio"] as const

/** The libraries Windows has no system copy of; elsewhere they are the system's (LMX-D4). */
const WINDOWS_LIBRARIES = [
  "portaudio.dll", "sndfile.dll", "ogg.dll", "vorbis.dll", "vorbisfile.dll", "vorbisenc.dll", "FLAC.dll", "opus.dll",
] as const

export interface BuildTarget {
  /** FPC's own name of the platform: bin/<name>, units/<name>. */
  readonly fpc: string
  readonly engineConfig: string
  /** From the folder of an example, where the compiler runs. */
  readonly generatorConfig: string
}

export const BUILD_TARGETS: Readonly<Record<string, BuildTarget>> = {
  "win32-x64": { fpc: "x86_64-win64", engineConfig: "fpc-x64.cfg", generatorConfig: "fpc-x64.cfg" },
  "linux-x64": { fpc: "x86_64-linux", engineConfig: "fpc-linux-x86_64.cfg", generatorConfig: "../fpc-linux-x86_64.cfg" },
  "darwin-arm64": { fpc: "aarch64-darwin", engineConfig: "fpc-macos-arm64.cfg", generatorConfig: "../fpc-macos-arm64.cfg" },
}

export interface Compilation {
  readonly cwd: string
  /** What must be there afterwards. */
  readonly output: string
  readonly args: readonly string[]
}

/** The engine first, then the generators. */
export const compilations = (aPlatform: string, aArch: string): readonly Compilation[] => {
  const target = BUILD_TARGETS[`${aPlatform}-${aArch}`]
  if (target === undefined) return []
  const suffix = aPlatform === "win32" ? ".exe" : ""
  return [
    {
      cwd: CLI_DIR,
      output: join(CLI_DIR, "build", gnauralBuildDirName(aPlatform, aArch), gnauralExecutableName(aPlatform)),
      args: ["-n", `@${target.engineConfig}`, "Gnaural.pas"],
    },
    ...GENERATORS.map((aName): Compilation => {
      const cwd = join(EXAMPLES_DIR, aName)
      return { cwd, output: join(cwd, aName + suffix), args: ["-n", `@${target.generatorConfig}`, `-o${aName}${suffix}`, `${aName}.pas`] }
    }),
  ]
}

const say = (aText: string): void => { console.log(`[gnaural-build] ${aText}`) }

/** macOS keeps the system libraries of the linker in the SDK, whose place only xcrun knows. */
const sdkArgs = (aPlatform: string): readonly string[] | null => {
  if (aPlatform !== "darwin") return []
  const result = spawnSync("xcrun", ["--show-sdk-path"], { encoding: "utf8" })
  const path = result.status === 0 ? result.stdout.trim() : ""
  return path === "" ? null : [`-XR${path}`]
}

const build = (): number => {
  const target = BUILD_TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) {
    say(`${process.platform}-${process.arch}: the engine is built on ${Object.keys(BUILD_TARGETS).join(", ")}`)
    return 2
  }
  const binDir = join(TOOLCHAIN_DIR, "bin", target.fpc)
  const compiler = (process.platform === "win32" && process.env.FPC_EXE_x64) || join(binDir, process.platform === "win32" ? "fpc.exe" : "fpc")
  const systemUnit = join(TOOLCHAIN_DIR, "units", target.fpc, "rtl", "system.ppu")
  for (const path of [compiler, systemUnit]) {
    if (existsSync(path)) continue
    say(`Failed: no ${path}. The toolchain is put there by the bootstrap of the workspace`)
    return 3
  }
  const sdk = sdkArgs(process.platform)
  if (sdk === null) {
    say("Failed: xcrun names no macOS SDK. Install the Command Line Tools: xcode-select --install")
    return 3
  }
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` }
  const buildDir = join(CLI_DIR, "build", gnauralBuildDirName(process.platform, process.arch))
  mkdirSync(join(buildDir, "dcu"), { recursive: true })

  for (const { cwd, output, args } of compilations(process.platform, process.arch)) {
    // Without it a failure that the compiler does not report would leave the previous program in place of the new one.
    try {
      rmSync(output, { force: true })
    } catch (error) {
      say(`Failed: ${output} is not replaceable, a running program holds it? ${error instanceof Error ? error.message : String(error)}`)
      return 4
    }
    const [noConfig = "", ...rest] = args
    const result = spawnSync(compiler, [noConfig, ...sdk, ...rest], { cwd, env, stdio: "inherit", windowsHide: true })
    if (result.error !== undefined || result.status !== 0 || !existsSync(output)) {
      say(`Failed: ${output} -- ${result.error?.message ?? result.signal ?? `exit code ${result.status}`}`)
      return 4
    }
    say(`Built ${output}`)
  }
  if (process.platform === "win32") {
    for (const name of WINDOWS_LIBRARIES) copyFileSync(join(CLI_DIR, name), join(buildDir, name))
  }
  return 0
}

if (import.meta.main) {
  const [option, ...extra] = process.argv.slice(2)
  if (extra.length > 0 || (option !== undefined && option !== "clean")) {
    say(`Unknown argument: ${process.argv.slice(2).join(" ")}. Usage: bun build.ts [clean]`)
    process.exitCode = 1
  } else if (option === "clean") {
    const dir = join(CLI_DIR, "build", gnauralBuildDirName(process.platform, process.arch))
    rmSync(dir, { recursive: true, force: true })
    say(`Removed ${dir}`)
  } else {
    process.exitCode = build()
  }
}
