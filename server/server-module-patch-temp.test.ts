// loopback-guard-patch-temp LGT2.2 (F-0104, QA-I81, LGT-D6/LGT-D7): МОДУЛЬ GNAURALCORE НЕ ОСТАВЛЯЕТ
// ВРЕМЕННЫХ КУСКОВ НИ ПРИ КАКОМ ЗАВЕРШЕНИИ.
//
//   - старт модуля подбирает каталоги процессов, которых больше нет (смерть по `taskkill /F` не перехватить);
//   - штатный выход (`dispose` модуля — его зовёт цепочка останова каркаса на SIGINT/SIGTERM/restart-bun)
//     закрывает сессии спектрограммы ВСЕХ открытых сокетов — до LGT2.2 их закрывал только ws close — и
//     убирает каталог процесса целиком; новых сессий после этого не заводится.
//
// Модуль настоящий (`createGnauralServerModule`), ws — его собственный обработчик с поддельным сокетом, как
// в server-module.test.ts. Корень данных — во временном каталоге: %LOCALAPPDATA% не трогается.

import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { HostSocket } from "../../HostKitCore/server/start"
import { waitFor } from "./gnaural-fake-engine"
import { createGnauralSettingsStore } from "./gnaural-settings"
import { checkNewProjectDefaults } from "./noname-template"
import { currentProcessTag, liveProcessStartStamp } from "./process-identity"
import { createGnauralServerModule } from "./server-module"
import { SpectrogramSession } from "./spectrogram-session"

const root = mkdtempSync(join(tmpdir(), "lgt22-module-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("LGT2.2: модуль убирает временные куски при старте и штатном выходе (F-0104)", () => {
  test("старт подбирает каталог мёртвого процесса; dispose закрывает сессии всех сокетов и убирает каталог процесса", async () => {
    const runtimeDir = join(root, "runtime")
    const diagnosticsDir = join(root, "diag")
    const filesDir = join(root, "files")
    const userDataRoot = join(root, "userdata")
    for (const dir of [runtimeDir, diagnosticsDir, filesDir, userDataRoot]) mkdirSync(dir, { recursive: true })
    const tempRoot = join(userDataRoot, "cache", "spectrogram-chunk-temp")

    // Оставленное процессом, убитым по PID: его метка снята, пока он был жив.
    const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
    const stamp = liveProcessStartStamp(child.pid)
    child.stdin.end()
    await child.exited
    expect(stamp).not.toBeNull()
    const deadDir = join(tempRoot, `${child.pid}-${stamp}`)
    mkdirSync(join(deadDir, "ir82-patch-old"), { recursive: true })
    writeFileSync(join(deadDir, "ir82-patch-old", "chunk-0.wav"), "left behind")

    const settings = createGnauralSettingsStore({ runtimeDir, checkNewProjectDefaults })
    settings.write({ userDataRoot, newProjectDefaults: null })
    const gnaural = createGnauralServerModule({
      runtimeDir,
      diagnosticsDir,
      userDataRootName: "GnauralModulePatchTempTest",
      writeFenceRoot: filesDir,
      dev: false,
      publish: () => undefined,
      settings,
    })

    const disposed: SpectrogramSession[] = []
    const realDispose = SpectrogramSession.prototype.dispose
    SpectrogramSession.prototype.dispose = function (this: SpectrogramSession) {
      disposed.push(this)
      return realDispose.call(this)
    }
    try {
      await waitFor(() => !existsSync(deadDir), "старт модуля убрал каталог мёртвого процесса")

      // Свой каталог процесса — с куском, как его держит сессия без кэша.
      const ownDir = join(tempRoot, currentProcessTag())
      mkdirSync(join(ownDir, "ir82-patch-live"), { recursive: true })
      writeFileSync(join(ownDir, "ir82-patch-live", "chunk-0.wav"), "in use")

      // Два открытых сокета, у каждого — своя сессия спектрограммы.
      const sent: string[] = []
      const socket = (aIp: string): HostSocket =>
        ({ data: { kind: "ui", clientIp: aIp }, send: (aText: string) => { sent.push(aText) } }) as unknown as HostSocket
      const sockets = [socket("127.0.0.1"), socket("127.0.0.1")]
      const close = (aRequestId: string) => JSON.stringify({ type: "spectrogram:close", requestId: aRequestId, analysisId: "none" })
      for (const [index, aSocket] of sockets.entries()) await gnaural.ws.message(aSocket, close(`r${index}`))
      expect(sent.map((aText) => JSON.parse(aText).type)).toEqual(["spectrogram:closed", "spectrogram:closed"])
      expect(existsSync(ownDir)).toBe(true) // старт не тронул свой каталог

      await gnaural.dispose?.()
      expect(disposed.length).toBe(2)
      expect(existsSync(ownDir)).toBe(false)

      // Процесс выходит: новая сессия не заводится и ничего не отвечает.
      await gnaural.ws.message(sockets[0]!, close("late"))
      expect(sent.length).toBe(2)
      expect(disposed.length).toBe(2)
      expect(existsSync(ownDir)).toBe(false)
    } finally {
      SpectrogramSession.prototype.dispose = realDispose
      await gnaural.dispose?.()
    }
  })
})
