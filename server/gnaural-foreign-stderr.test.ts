// F-0187: чужие библиотеки пишут в stderr движка, и это не ошибки воспроизведения. На Linux каждый Пуск приносил странице
// девятнадцать «ошибок» ALSA и JACK о необязательных устройствах, хотя звук играл. Свои отказы движка доходят по-прежнему
// сразу, а чужие строки — только если движок умер: тогда они и есть объяснение.
import { afterEach, describe, expect, test } from "bun:test"

import { EXAMPLES_ROOT, FIXTURE_A, type Harness, makeHarness, restoreInstalledEngine, waitFor } from "./gnaural-fake-engine"

const realWarn = console.warn
afterEach(() => {
  restoreInstalledEngine()
  console.warn = realWarn
})

/** Снято со стенда kkmw-ubuntu 2026-12-31. */
const NOISE = [
  "ALSA lib pcm.c:2721:(snd_pcm_open_noupdate) Unknown PCM cards.pcm.rear",
  "ALSA lib setup.c:547:(add_elem) Cannot obtain info for CTL elem (MIXER,'IEC958 Playback Default',0,0,0): No such file or directory",
  "Cannot connect to server socket err = No such file or directory",
  "jack server is not running or cannot be started",
  "JackShmReadWritePtr::~JackShmReadWritePtr - Init not done for -1, skipping unlock",
]

const errorsOf = (aHarness: Harness): string[] =>
  aHarness.events().flatMap((aEvent) => (aEvent.type === "audio_error" ? [aEvent.message] : []))

/** Пуск, движок ждёт подтверждения `start`; строки, ушедшие в вывод сервера, — в `logged`. */
const starting = async (): Promise<{ harness: Harness; logged: string[] }> => {
  const logged: string[] = []
  console.warn = (...aArgs: unknown[]) => { logged.push(aArgs.join(" ")) }
  const harness = makeHarness()
  harness.engine.closeAckGate()
  await harness.session.start(FIXTURE_A, [EXAMPLES_ROOT])
  expect(harness.engine.ackOne()).toBe("load")
  await waitFor(() => harness.engine.commands().includes("start"), "start ушёл в движок")
  return { harness, logged }
}

describe("F-0187: stderr движка", () => {
  test("строки чужих библиотек странице не уходят, но в выводе сервера остаются", async () => {
    const { harness, logged } = await starting()
    for (const line of NOISE) harness.engine.emitStderr(line)
    await waitFor(() => logged.length === NOISE.length, "сервер прочёл весь шум")
    expect(harness.engine.ackOne()).toBe("start")
    await waitFor(() => harness.published().at(-1) === "playing", "движок заиграл")
    expect(errorsOf(harness)).toEqual([])
    expect(logged).toEqual(NOISE.map((aLine) => `[gnaural:stderr] ${aLine}`))
  })

  test("отказ самого движка доходит сразу", async () => {
    const { harness } = await starting()
    const own = ["fatal: stdin reader thread exited without EOF/fatal marker", "ERROR: File not found: x", "  WARNING: PCM voice has no audio file; will be silent"]
    for (const line of own) harness.engine.emitStderr(line)
    await waitFor(() => errorsOf(harness).length === own.length, "отказы движка дошли")
    expect(errorsOf(harness).map((aText) => aText.trim())).toEqual(own.map((aText) => aText.trim()))
  })

  test("движок умер, не заиграв, — последние строки объясняют причину", async () => {
    const { harness } = await starting()
    const reason = "Gnaural: error while loading shared libraries: libportaudio.so.2: cannot open shared object file"
    for (const line of [...NOISE, reason]) harness.engine.emitStderr(line)
    harness.engine.killProcess()
    await waitFor(() => errorsOf(harness).length === 1, "причина дошла")
    expect(errorsOf(harness)[0]?.split("\n").at(-1)).toBe(reason)
    expect(errorsOf(harness)[0]?.split("\n").length).toBe(5)
    expect(harness.published().at(-1)).toBe("idle")
  })

  test("движок умер, уже играя, — шум запуска причиной не назван", async () => {
    const { harness, logged } = await starting()
    for (const line of NOISE) harness.engine.emitStderr(line)
    await waitFor(() => logged.length === NOISE.length, "сервер прочёл весь шум")
    harness.engine.ackOne()
    await waitFor(() => harness.published().at(-1) === "playing", "движок заиграл")
    harness.engine.emitStderr("Segmentation fault")
    harness.engine.killProcess()
    await waitFor(() => errorsOf(harness).length === 1, "причина дошла")
    expect(errorsOf(harness)).toEqual(["Segmentation fault"])
  })
})
