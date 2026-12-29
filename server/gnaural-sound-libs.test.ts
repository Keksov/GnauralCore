// linux-macos LMX4.4: где движок берёт PortAudio и libsndfile (cli/core/GnauralSoundLibs.pas) — на НАСТОЯЩЕМ Gnaural.exe.
//
// Рендер в WAV этих библиотек не грузит, поэтому их пропажу не видит ни один замок рендера (LMX-D11). Здесь: FLAC
// пишется и читается; движок берёт библиотеку рядом с собой, а не рядом с тем, кто его запустил; нет её или файл
// битый — отказ называет имя, места и причину; имя файла FLAC не ограничено кодовой страницей (F-0185). Звука нет: воспроизведение запускается только там, где PortAudio
// заведомо не найдётся. Открытие устройства — звуковые замки (GNAURAL_AUDIO_TESTS=1).
//
// Случаи «библиотеки нет» — только Windows: на Linux и macOS её вправе дать система, и движок обязан её взять.
// Нет exe — файл красный; громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-sound-libs.test.ts")
const windows = process.platform === "win32"

const root = mkdtempSync(join(tmpdir(), "lmx44-sound-libs-"))
/** Каталог запуска: пустой, чтобы ни одна библиотека не нашлась случайно. */
const empty = join(root, "пусто")
const source = join(root, "source.wav")
const flac = join(root, "source.flac")
const schedule = join(root, "short.gnaural")

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }))

interface Run {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const run = async (aExe: string, aArgs: readonly string[]): Promise<Run> => {
  // PATH машины владельца чужую sndfile.dll содержать вправе; исход от неё зависеть не должен.
  const env = windows ? { SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(), PATH: join(process.env.SystemRoot ?? "", "System32") } : process.env
  const child = Bun.spawn([aExe, ...aArgs], { cwd: empty, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

/** Копия движка в своей папке (пробел и кириллица в пути); aFiles — что положить рядом. */
const engineCopy = (aName: string, aFiles: Readonly<Record<string, string | Buffer>> = {}): { readonly exe: string; readonly dir: string } => {
  const dir = join(root, `движок ${aName}`)
  mkdirSync(dir)
  const exe = join(dir, basename(gnauralExePath))
  copyFileSync(gnauralExePath, exe)
  for (const [name, content] of Object.entries(aFiles)) writeFileSync(join(dir, name), content)
  return { exe, dir }
}

/** Секунда стерео 44100 Гц, 16 бит. */
const wav = (): Buffer => {
  const frames = 44_100
  const out = Buffer.alloc(44 + frames * 4)
  out.write("RIFF", 0, "latin1")
  out.writeUInt32LE(out.length - 8, 4)
  out.write("WAVEfmt ", 8, "latin1")
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(2, 22)
  out.writeUInt32LE(44_100, 24)
  out.writeUInt32LE(176_400, 28)
  out.writeUInt16LE(4, 32)
  out.writeUInt16LE(16, 34)
  out.write("data", 36, "latin1")
  out.writeUInt32LE(frames * 4, 40)
  for (let i = 0; i < frames; i += 1) {
    out.writeInt16LE(Math.round(6000 * Math.sin(i / 17)), 44 + i * 4)
    out.writeInt16LE(Math.round(5000 * Math.sin(i / 23)), 46 + i * 4)
  }
  return out
}

describe.if(canRun)("LMX4.4: звуковые библиотеки движка (настоящий Gnaural.exe)", () => {
  beforeAll(async () => {
    mkdirSync(empty)
    writeFileSync(source, wav())
    writeFileSync(
      schedule,
      '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>lmx44</title><loops>1</loops><overallvolume_left>0</overallvolume_left>' +
        "<overallvolume_right>0</overallvolume_right><stereoswap>0</stereoswap><voice><id>0</id><type>0</type><description>v</description>" +
        '<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries><entry duration="0.1" volume_left="0" volume_right="0" ' +
        'beatfreq="4" basefreq="200"/></entries></voice></gnaural>\n',
    )
    const made = await run(gnauralExePath, ["--convert-audio", source, flac])
    if (made.code !== 0) throw new Error(`FLAC не записан: ${made.stderr}`)
  })

  test("FLAC пишется и читается без потерь; каталог запуска — чужой", async () => {
    expect(readFileSync(flac).subarray(0, 4).toString("latin1")).toBe("fLaC")
    const back = join(root, "back.wav")
    const read = await run(gnauralExePath, ["--convert-audio", flac, back])
    expect([read.stderr, read.code]).toEqual(["", 0])
    expect(readFileSync(back).equals(readFileSync(source))).toBe(true)
  }, 30_000)

  test("F-0185: имя файла — любое: FLAC с кириллицей и эмодзи пишется под своим именем, читается и звучит в PCM-голосе", async () => {
    const dir = join(root, "записи 🎧")
    mkdirSync(dir)
    const named = join(dir, "голос 🎧.flac")
    const written = await run(gnauralExePath, ["--convert-audio", source, named])
    expect([written.stderr, written.code]).toEqual(["", 0])
    // Искажённое имя — не отказ: код 0, а файл лежит под чужим.
    expect(readdirSync(dir)).toEqual(["голос 🎧.flac"])
    expect(readFileSync(named).equals(readFileSync(flac))).toBe(true)

    const back = join(root, "named-back.wav")
    const read = await run(gnauralExePath, ["--convert-audio", named, back])
    expect([read.stderr, read.code]).toEqual(["", 0])
    expect(readFileSync(back).equals(readFileSync(source))).toBe(true)

    // Голос с нечитаемым файлом молчит при коде 0, поэтому сверяется звук: тот же клип под латинским именем.
    const voiced = async (aName: string, aClip: string): Promise<Buffer> => {
      const file = join(root, `${aName}.gnaural`)
      writeFileSync(
        file,
        '<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>f0185</title><loops>1</loops><overallvolume_left>1</overallvolume_left>' +
          "<overallvolume_right>1</overallvolume_right><stereoswap>0</stereoswap><voice><id>0</id><type>2</type>" +
          `<description>${aClip}</description><voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries><entry duration="1" ` +
          'volume_left="0.5" volume_right="0.5" beatfreq="0" basefreq="0"/></entries></voice></gnaural>\n',
      )
      const out = join(root, `${aName}.wav`)
      const rendered = await run(gnauralExePath, [file, "-o", out])
      expect([rendered.stderr, rendered.code]).toEqual(["", 0])
      return readFileSync(out)
    }
    const [plain, cyrillic] = await Promise.all([voiced("voice-plain", flac), voiced("voice-named", named)])
    expect(plain.subarray(44).some((aByte) => aByte !== 0)).toBe(true)
    expect(cyrillic.equals(plain)).toBe(true)
  }, 30_000)

  test("справка и отказы не называют чужих имён: ни .exe, ни .dll", async () => {
    const help = await run(gnauralExePath, [])
    expect(help.stdout).toContain("Usage: gnaural <file.gnaural> [options]")
    expect(help.stdout).toContain("PortAudio")
    expect(help.stdout).not.toMatch(/\.exe|\.dll/iu)
  }, 30_000)

  test.if(windows)("библиотеки берутся рядом с движком: копия с ними читает FLAC, копия без них — отказ с именем, местом и причиной", async () => {
    const dlls = Object.fromEntries(
      readdirSync(gnauralCwd).filter((aName) => /\.dll$/iu.test(aName) && !/^portaudio/iu.test(aName)).map((aName) => [aName, readFileSync(join(gnauralCwd, aName))]),
    )
    expect(Object.keys(dlls)).toContain("sndfile.dll")
    const whole = engineCopy("с библиотеками", dlls)
    const bare = engineCopy("без библиотек")
    const broken = engineCopy("с битой", { "sndfile.dll": "это не библиотека\n" })
    const out = join(root, "whole.wav")
    const [read, missing, damaged] = await Promise.all([
      run(whole.exe, ["--convert-audio", flac, out]),
      run(bare.exe, ["--convert-audio", flac, join(root, "bare.wav")]),
      run(broken.exe, ["--convert-audio", flac, join(root, "broken.wav")]),
    ])
    expect([read.stderr, read.code]).toEqual(["", 0])
    expect(readFileSync(out).equals(readFileSync(source))).toBe(true)
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain(`Failed to load sndfile.dll; ${join(bare.dir, "sndfile.dll")} - no such file; system search - `)
    expect(damaged.code).not.toBe(0)
    expect(damaged.stderr).toContain(`${join(broken.dir, "sndfile.dll")} - error code 193; system search - `)
  }, 30_000)

  test.if(windows)("нет PortAudio — воспроизведение отказывает с именем и местом", async () => {
    const bare = engineCopy("без portaudio")
    const played = await run(bare.exe, [schedule])
    expect(played.code).not.toBe(0)
    expect(played.stderr).toContain(`Failed to load portaudio.dll; ${join(bare.dir, "portaudio.dll")} - no such file; system search - `)
  }, 30_000)
})
