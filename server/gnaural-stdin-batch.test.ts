// ЗАМОК (ESD1.1, план MindWaveCore/docs/engine-stdin-drain) — инвариант QA-I45: доставленная команда
// обязана быть обработана. «В трубе пусто» не значит «читать нечего».
//
// ЧТО СТЕРЕЖЁТСЯ. Управляющая сторона шлёт команды ПАЧКАМИ: mute целой дорожки — это по одной
// команде на голос, солирование — тоже, batch-патч состояния голосов — тоже. Движок обязан обработать
// пачку ЦЕЛИКОМ, а не «сколько влезло в трубу».
//
// ПОЧЕМУ ИМЕННО ПАЧКА (ESD-D1). Одиночная команда не залипает по построению: она всегда приходит в
// трубу последней, и цикл её видит. Замок на одиночной зеленел бы и на сломанном движке — то есть не
// стерёг бы ничего. Пачка здесь заведомо длиннее текстового буфера FPC (TextRecBufSize = 256 байт,
// около пяти таких команд), иначе красного не увидеть и на сломанном движке (риск из §5 плана).
//
// ПОЧЕМУ БЕЗ ВОСПРОИЗВЕДЕНИЯ (ESD-D4). Залипание живёт в цикле чтения, а не в звуке: команды идут
// сразу после `load`, движок их подтверждает, и считать подтверждения можно точно — в отличие от
// слышимости, которой в headless нет. Поэтому замок идёт на любой машине без звукового устройства.
//
// КРАСНЫЙ ДО ПОЧИНКИ: 27 подтверждений из 31 — и через 6 с, и через 21 с, — а одна любая следующая
// команда выпускает оставшиеся мгновенно (F-0038, измерено на ForestMeditation и воспроизведено
// здесь на `circle`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled, requireTrackedFixture } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FIXTURE = requireTrackedFixture(resolve(import.meta.dir, "../examples/circle/circle.gnaural"))
const canRun = gnauralExeLocksEnabled("gnaural-stdin-batch.test.ts")

/** Заведомо длиннее буфера: 40 строк по ~45 байт — около 1.8 КБ против 256 байт TextRecBufSize. */
const BATCH = 40
const SETTLE_MS = 4000

interface Engine {
  readonly send: (aCommand: Record<string, unknown>) => void
  readonly acks: (aCmd: string) => number
  readonly waitFor: (aPredicate: () => boolean, aMs: number) => Promise<boolean>
  readonly kill: () => void
}

let running: ChildProcessWithoutNullStreams | null = null
afterEach(() => {
  running?.kill()
  running = null
})

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

const startEngine = (): Engine => {
  const child = spawn(gnauralExePath, ["--server"], { cwd: gnauralCwd, stdio: ["pipe", "pipe", "pipe"] })
  running = child
  const lines: string[] = []
  let buffered = ""
  child.stdout.on("data", (aChunk: Buffer) => {
    buffered += aChunk.toString("utf8")
    const parts = buffered.split("\n")
    buffered = parts.pop() ?? ""
    for (const part of parts) if (part.trim() !== "") lines.push(part.trim())
  })

  const waitFor = async (aPredicate: () => boolean, aMs: number): Promise<boolean> => {
    const deadline = Date.now() + aMs
    for (;;) {
      if (aPredicate()) return true
      if (Date.now() >= deadline) return false
      await sleep(50)
    }
  }

  return {
    send: (aCommand) => { child.stdin.write(JSON.stringify(aCommand) + "\n") },
    acks: (aCmd) => lines.filter((aLine) => aLine.includes('"stdio_ack"') && aLine.includes(`"${aCmd}"`)).length,
    waitFor,
    kill: () => child.kill(),
  }
}

const loadFixture = async (aEngine: Engine): Promise<void> => {
  aEngine.send({ cmd: "load", file: FIXTURE })
  const loaded = await aEngine.waitFor(() => aEngine.acks("load") > 0, 30_000)
  expect(loaded).toBe(true)
}

describe.if(canRun)("QA-I45: пачка команд обрабатывается целиком", () => {
  test("ПАЧКА из 40 команд подтверждается вся, без второй команды-толкача", async () => {
    const engine = startEngine()
    await loadFixture(engine)

    for (let i = 0; i < BATCH; i += 1) {
      // voice_id 0 существует в любой фикстуре; предмет замка — доставка, а не адресация.
      engine.send({ cmd: "mute_voice", voice_id: 0, muted: i % 2 === 0 })
    }

    const all = await engine.waitFor(() => engine.acks("mute_voice") >= BATCH, SETTLE_MS)
    const settled = engine.acks("mute_voice")

    // Диагностика, ради которой замок и красен ПО ДЕЛУ: показать, что оставшиеся не потеряны, а
    // залипли — их выпускает одна любая следующая команда.
    if (!all) {
      engine.send({ cmd: "set_volume", left: 1, right: 1 })
      await engine.waitFor(() => engine.acks("mute_voice") >= BATCH, SETTLE_MS)
      const afterNudge = engine.acks("mute_voice")
      throw new Error(
        `подтверждено ${settled} из ${BATCH} за ${SETTLE_MS} мс; ` +
          `после ОДНОЙ следующей команды стало ${afterNudge} — команды не потеряны, а залипли в буфере stdin`,
      )
    }

    expect(settled).toBeGreaterThanOrEqual(BATCH)
  }, 60_000)

  test("КОНТРОЛЬ: одиночные команды подтверждаются и на сломанном движке — поэтому замок стоит на пачке", async () => {
    const engine = startEngine()
    await loadFixture(engine)

    for (let i = 0; i < 5; i += 1) {
      engine.send({ cmd: "mute_voice", voice_id: 0, muted: true })
      // eslint-disable-next-line no-await-in-loop -- по одной, с паузой: в этом и смысл контроля
      await sleep(150)
    }

    expect(await engine.waitFor(() => engine.acks("mute_voice") >= 5, SETTLE_MS)).toBe(true)
  }, 60_000)
})
