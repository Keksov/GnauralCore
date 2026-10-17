// loopback-guard-patch-temp LGT2.1 (F-0104, QA-I81, LGT-D4/LGT-D5): ВРЕМЕННЫЙ КУСОК ЗАПЛАТКИ НЕ ЖИВЁТ
// ДОЛЬШЕ НУЖНОГО.
//
// Кусок отредактированного отрезка (IR8.8) синтезируется во временный каталог и публикуется в дисковый кэш
// кусков (IR9.4). До LGT2.1 каталог жил в %TEMP% до закрытия сокета, после публикации — тоже, и смерть
// процесса оставляла его навсегда: 864 каталога, 2,4 ГБ за два с половиной месяца. Здесь заперто:
//   - опубликованный в кэш кусок не держит временный оригинал;
//   - отказ рендера и сбой рендера убирают свой каталог сразу;
//   - без кэша кусок и есть результат — живёт до вытеснения из LRU или dispose, и вытеснение убирает
//     именно его каталог; с кэшем вытеснение не трогает кэш (у опубликованного куска dirname — сам кэш);
//   - dispose посреди рендера: каталог убирает выход рендера, сессия его не теряет;
//   - каталог — тот, что дал хост (`chunkTempDir`), а не %TEMP%.
//
// Синтез подменён заглушкой источника звука: предмет замка — жизнь файлов, а не звук; ветки, где решается,
// что удалить, — те же, что у настоящего рендера (`renderChunkOnce`, его зовёт путь заплатки). Сквозной
// путь с настоящим Gnaural.exe и воркером — сценарий uitest замка F-0104 и T-48/T-51.

import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import type { SpectrogramAudioSource } from "./spectrogram-audio-source"
import type { SpectrogramWorkerManager } from "./spectrogram-bridge"
import { SpectrogramSession } from "./spectrogram-session"

const root = mkdtempSync(join(tmpdir(), "lgt21-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

type Window = { readonly firstFrame: number; readonly frameCount: number }
type Renderer = (aOutPath: string, aStartSec: number) => Promise<Window | null>

/** Рендерит «кусок»: пишет файл по пути, который дала сессия, и отвечает окном — как настоящий источник. */
const writes: Renderer = async (aOutPath, aStartSec) => {
  writeFileSync(aOutPath, Buffer.alloc(64, 1))
  return { firstFrame: Math.round(aStartSec * 44100), frameCount: 100 }
}

let caseSeq = 0
const setup = (aRenderer: Renderer, aOptions: { readonly cache: boolean }) => {
  caseSeq += 1
  const caseDir = join(root, `case-${caseSeq}`)
  const chunkTempDir = join(caseDir, "spectrogram-chunk-temp", "4242-1")
  const chunkCacheDir = aOptions.cache ? join(caseDir, "spectrogram-chunks") : ""
  const audioSource = {
    renderRangeToWav: (_file: string, _solo: readonly number[], aStartSec: number, _end: number, aOutPath: string) =>
      aRenderer(aOutPath, aStartSec),
    dispose: async () => undefined,
  } as unknown as SpectrogramAudioSource
  const session = new SpectrogramSession({
    resolveSource: async () => ({ filePath: "x.gnaural", fileKind: "gnaural" }),
    workerManager: {} as unknown as SpectrogramWorkerManager,
    audioSource,
    ownsDependencies: false,
    chunkCacheDir,
    chunkTempDir,
  })
  // Тот же вход, что у пути заплатки: (файл, соло, хеш содержимого, интервал кадров, номер куска).
  const renderChunk = (aStartFrame: number, aHash = "h"): Promise<{ readonly path: string; readonly window: Window | null }> =>
    (session as unknown as {
      renderChunkOnce: (
        aFilePath: string,
        aSolo: readonly number[],
        aContentHash: string,
        aInterval: { readonly startFrame: number; readonly endFrame: number },
        aIndex: number,
      ) => Promise<{ readonly path: string; readonly window: Window | null }>
    }).renderChunkOnce("x.gnaural", [], aHash, { startFrame: aStartFrame, endFrame: aStartFrame + 44100 }, 0)
  const tempEntries = (): string[] => (existsSync(chunkTempDir) ? readdirSync(chunkTempDir) : [])
  const cacheEntries = (): string[] => (chunkCacheDir !== "" && existsSync(chunkCacheDir) ? readdirSync(chunkCacheDir) : [])
  return { session, renderChunk, chunkTempDir, chunkCacheDir, tempEntries, cacheEntries }
}

describe("LGT2.1: временный кусок заплатки не живёт дольше нужного (F-0104)", () => {
  test("опубликованный в кэш кусок не держит временный оригинал; каталог — тот, что дал хост", async () => {
    const seen: string[] = []
    const { session, renderChunk, chunkCacheDir, chunkTempDir, tempEntries, cacheEntries } = setup(async (aOut, aStart) => {
      seen.push(aOut)
      return writes(aOut, aStart)
    }, { cache: true })
    const result = await renderChunk(0)
    expect(dirname(dirname(seen[0]!))).toBe(chunkTempDir) // рендер шёл в каталог хоста, не в %TEMP%
    expect(dirname(result.path)).toBe(chunkCacheDir)
    expect(existsSync(result.path)).toBe(true)
    expect(cacheEntries()).toEqual(["h_0-44100__0-100.wav"])
    expect(tempEntries()).toEqual([])
    await session.dispose()
    expect(existsSync(result.path)).toBe(true) // кэш переживает сессию — на то он и кэш
  })

  test("тот же кусок уже в кэше от соседа — свой временный убирается, кэш не перезаписывается", async () => {
    let neighbour = ""
    const { session, renderChunk, chunkCacheDir, tempEntries } = setup(async (aOut, aStart) => {
      // Сосед опубликовал тот же кусок, пока мы его рендерили (после нашего промаха кэша).
      neighbour = join(chunkCacheDir, "h_0-44100__0-100.wav")
      await Bun.write(neighbour, "neighbour")
      return writes(aOut, aStart)
    }, { cache: true })
    const result = await renderChunk(0)
    expect(result.path).toBe(neighbour)
    expect(await Bun.file(neighbour).text()).toBe("neighbour")
    expect(tempEntries()).toEqual([])
    await session.dispose()
  })

  test("отказ рендера (диапазон не поддержан) убирает свой каталог сразу", async () => {
    let out = ""
    const { session, renderChunk, chunkTempDir, tempEntries, cacheEntries } = setup(async (aOut) => {
      out = aOut
      writeFileSync(aOut, "partial") // рендер мог успеть что-то написать
      return null
    }, { cache: true })
    expect((await renderChunk(0)).window).toBeNull()
    // Пустота проверяется там, где рендер действительно писал, — иначе она истинна сама по себе.
    expect(dirname(dirname(out))).toBe(chunkTempDir)
    expect(existsSync(dirname(out))).toBe(false)
    expect(tempEntries()).toEqual([])
    expect(cacheEntries()).toEqual([])
    await session.dispose()
  })

  test("сбой рендера убирает свой каталог сразу", async () => {
    let out = ""
    const { session, renderChunk, chunkTempDir, tempEntries } = setup(async (aOut) => {
      out = aOut
      writeFileSync(aOut, "partial")
      throw new Error("render crashed")
    }, { cache: true })
    await expect(renderChunk(0)).rejects.toThrow("render crashed")
    expect(dirname(dirname(out))).toBe(chunkTempDir)
    expect(existsSync(dirname(out))).toBe(false)
    expect(tempEntries()).toEqual([])
    await session.dispose()
  })

  test("без кэша кусок и есть результат: живёт, вытеснение убирает именно его каталог, dispose — остальные", async () => {
    const { session, renderChunk, chunkTempDir, tempEntries } = setup(writes, { cache: false })
    const first = await renderChunk(0)
    expect(dirname(dirname(first.path))).toBe(chunkTempDir)
    expect(existsSync(first.path)).toBe(true)
    // CHUNK_RENDER_MAX = 8: девятый кусок вытесняет первый.
    const rest = []
    for (let k = 1; k <= 8; k += 1) rest.push(await renderChunk(k * 44100))
    expect(existsSync(first.path)).toBe(false)
    expect(existsSync(dirname(first.path))).toBe(false)
    expect(rest.every((aChunk) => existsSync(aChunk.path))).toBe(true)
    expect(tempEntries().length).toBe(8)
    await session.dispose()
    expect(tempEntries()).toEqual([])
  })

  test("с кэшем вытеснение не трогает кэш (dirname опубликованного куска — сам кэш)", async () => {
    const { session, renderChunk, cacheEntries, tempEntries } = setup(writes, { cache: true })
    for (let k = 0; k <= 8; k += 1) await renderChunk(k * 44100)
    expect(cacheEntries().length).toBe(9)
    expect(tempEntries()).toEqual([])
    await session.dispose()
    expect(cacheEntries().length).toBe(9)
  })

  test("dispose посреди рендера: каталог куска убирает выход рендера", async () => {
    let release: (aWindow: Window | null) => void = () => undefined
    let started: () => void = () => undefined
    const renderStarted = new Promise<void>((aResolve) => {
      started = aResolve
    })
    const { session, renderChunk, tempEntries } = setup(async (aOut) => {
      writeFileSync(aOut, Buffer.alloc(64, 1))
      started()
      return await new Promise<Window | null>((aResolve) => {
        release = aResolve
      })
    }, { cache: true })
    const pending = renderChunk(0)
    await renderStarted
    expect(tempEntries().length).toBe(1)
    await session.dispose()
    release({ firstFrame: 0, frameCount: 100 })
    await expect(pending).rejects.toThrow("session is disposed")
    expect(tempEntries()).toEqual([])
  })
})
