// wav-splice-assembly SA2.1 (SA-D4): собранный из прошлого WAV + кусков файл БАЙТ-В-БАЙТ равен
// полному рендеру новой ревизии.
//
// Точное равенство здесь законно и обязательно: байты КОПИРУЮТСЯ, а не вычисляются заново — в
// отличие от сравнения вычисленных величин (урок F-0030, exact-equality-on-float-pixels). «Полный
// рендер новой ревизии» в юните определён конструкцией: B строится целиком, «прошлый» A равен B
// всюду, кроме изменённых окон (ровно это гарантирует IR2.1 настоящему рендеру), кусок — срез B по
// фактическому окну.
//
// Отказные ветки не менее важны (SA-D2): любой отказ сборщика обязан быть БРОСКОМ до первого
// записанного байта — вызывающий откатывается на честный полный синтез, а полусобранный файл не
// имеет права существовать.
import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { spliceWavFromRecipe } from "./wav-splice"

let dir = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "wav-splice-test-"))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

const BYTES_PER_FRAME = 4

/** s16le stereo 44100 с классическим 44-байтовым заголовком — форма файлов кэша. */
const wavBytes = (aPcm: Buffer, aExtraChunkBeforeData = false): Buffer => {
  const extra = aExtraChunkBeforeData
    ? Buffer.concat([Buffer.from("LIST"), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(6); return b })(), Buffer.from("INFOab")])
    : Buffer.alloc(0)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + extra.length + aPcm.length, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(2, 22) // stereo
  header.writeUInt32LE(44100, 24)
  header.writeUInt32LE(44100 * BYTES_PER_FRAME, 28)
  header.writeUInt16LE(BYTES_PER_FRAME, 32)
  header.writeUInt16LE(16, 34)
  // extra-чанк ВСТАВЛЯЕТСЯ перед data: заголовок перестаёт быть 44-байтовым — сборщик обязан
  // резать по разбору, а не по константе.
  const dataHead = Buffer.alloc(8)
  dataHead.write("data", 0, "ascii")
  dataHead.writeUInt32LE(aPcm.length, 4)
  return Buffer.concat([header.subarray(0, 36), extra, dataHead, aPcm])
}

/** Детерминированный «звук ревизии»: у каждой ревизии свои сэмплы, различимые в каждом кадре. */
const pcmOf = (aRevision: number, aFrameCount: number): Buffer => {
  const pcm = Buffer.alloc(aFrameCount * BYTES_PER_FRAME)
  for (let frame = 0; frame < aFrameCount; frame += 1) {
    pcm.writeInt16LE(((frame * 7 + aRevision * 131 + 11) % 65536) - 32768, frame * BYTES_PER_FRAME)
    pcm.writeInt16LE(((frame * 13 + aRevision * 257 + 29) % 65536) - 32768, frame * BYTES_PER_FRAME + 2)
  }
  return pcm
}

interface Fixture {
  readonly prevPath: string
  readonly fullNewBytes: Buffer
  readonly chunks: { readonly path: string; readonly firstFrame: number; readonly frameCount: number }[]
}

/** Построить «прошлый WAV» + куски так, как их гарантирует IR2.1 (см. шапку). */
const makeFixture = async (
  aName: string,
  aFrameCount: number,
  aWindows: readonly { readonly firstFrame: number; readonly frameCount: number }[],
  aOptions: { readonly chunkExtraHeader?: boolean } = {},
): Promise<Fixture> => {
  const oldPcm = pcmOf(1, aFrameCount)
  const newPcm = pcmOf(2, aFrameCount)
  // Прошлый файл: НОВЫЙ звук всюду, кроме окон, где остался старый — то есть правка изменила
  // ровно окна, остальное не менялось.
  const prevPcm = Buffer.from(newPcm)
  for (const window of aWindows) {
    oldPcm.copy(prevPcm, window.firstFrame * BYTES_PER_FRAME,
      window.firstFrame * BYTES_PER_FRAME, (window.firstFrame + window.frameCount) * BYTES_PER_FRAME)
  }
  const prevPath = join(dir, `${aName}-prev.wav`)
  await writeFile(prevPath, wavBytes(prevPcm))
  const chunks: Fixture["chunks"] = []
  for (const [index, window] of aWindows.entries()) {
    const chunkPcm = newPcm.subarray(
      window.firstFrame * BYTES_PER_FRAME,
      (window.firstFrame + window.frameCount) * BYTES_PER_FRAME,
    )
    const path = join(dir, `${aName}-chunk${index}.wav`)
    await writeFile(path, wavBytes(Buffer.from(chunkPcm), aOptions.chunkExtraHeader ?? false))
    chunks.push({ path, ...window })
  }
  return { prevPath, fullNewBytes: wavBytes(newPcm), chunks }
}

describe("spliceWavFromRecipe: собранное байт-в-байт равно полному рендеру (SA-D4)", () => {
  test("окно до конца файла — случай владельца (фаза-аккумулятор тянет правку до хвоста)", async () => {
    const fixture = await makeFixture("tail", 1000, [{ firstFrame: 600, frameCount: 400 }])
    const out = join(dir, "tail-out.wav")
    await spliceWavFromRecipe({ previousWavPath: fixture.prevPath, chunks: fixture.chunks }, out)
    expect(Buffer.compare(await readFile(out), fixture.fullNewBytes)).toBe(0)
  })

  test("окно в середине файла", async () => {
    const fixture = await makeFixture("mid", 1000, [{ firstFrame: 200, frameCount: 300 }])
    const out = join(dir, "mid-out.wav")
    await spliceWavFromRecipe({ previousWavPath: fixture.prevPath, chunks: fixture.chunks }, out)
    expect(Buffer.compare(await readFile(out), fixture.fullNewBytes)).toBe(0)
  })

  test("несколько окон — каждый кусок ложится в своё", async () => {
    const fixture = await makeFixture("multi", 2000, [
      { firstFrame: 100, frameCount: 250 },
      { firstFrame: 1500, frameCount: 500 },
    ])
    const out = join(dir, "multi-out.wav")
    await spliceWavFromRecipe({ previousWavPath: fixture.prevPath, chunks: fixture.chunks }, out)
    expect(Buffer.compare(await readFile(out), fixture.fullNewBytes)).toBe(0)
  })

  test("кусок с нестандартным заголовком (LIST перед data) режется по разбору, не по константе 44", async () => {
    const fixture = await makeFixture("hdr", 800, [{ firstFrame: 300, frameCount: 500 }], { chunkExtraHeader: true })
    const out = join(dir, "hdr-out.wav")
    await spliceWavFromRecipe({ previousWavPath: fixture.prevPath, chunks: fixture.chunks }, out)
    expect(Buffer.compare(await readFile(out), fixture.fullNewBytes)).toBe(0)
  })
})

describe("spliceWavFromRecipe: отказы — бросок ДО первого записанного байта (SA-D2)", () => {
  test("нет прошлого WAV", async () => {
    const fixture = await makeFixture("no-prev", 100, [{ firstFrame: 50, frameCount: 50 }])
    const out = join(dir, "no-prev-out.wav")
    await expect(spliceWavFromRecipe(
      { previousWavPath: join(dir, "vanished.wav"), chunks: fixture.chunks }, out,
    )).rejects.toThrow()
    expect(existsSync(out)).toBe(false)
  })

  test("нет куска", async () => {
    const fixture = await makeFixture("no-chunk", 100, [{ firstFrame: 50, frameCount: 50 }])
    const out = join(dir, "no-chunk-out.wav")
    await expect(spliceWavFromRecipe({
      previousWavPath: fixture.prevPath,
      chunks: [{ path: join(dir, "vanished-chunk.wav"), firstFrame: 50, frameCount: 50 }],
    }, out)).rejects.toThrow()
    expect(existsSync(out)).toBe(false)
  })

  test("рецепт без кусков — собирать нечего", async () => {
    const fixture = await makeFixture("empty", 100, [{ firstFrame: 0, frameCount: 100 }])
    const out = join(dir, "empty-out.wav")
    await expect(spliceWavFromRecipe(
      { previousWavPath: fixture.prevPath, chunks: [] }, out,
    )).rejects.toThrow("без единого куска")
    expect(existsSync(out)).toBe(false)
  })

  test("в куске не столько данных, сколько требует окно", async () => {
    const fixture = await makeFixture("short", 200, [{ firstFrame: 100, frameCount: 100 }])
    const out = join(dir, "short-out.wav")
    await expect(spliceWavFromRecipe({
      previousWavPath: fixture.prevPath,
      // Окно врёт о длине: кусок несёт 100 кадров, окно требует 150.
      chunks: [{ path: fixture.chunks[0]!.path, firstFrame: 50, frameCount: 150 }],
    }, out)).rejects.toThrow("окно требует")
    expect(existsSync(out)).toBe(false)
  })

  test("окно выходит за конец прошлого WAV (смена длительности обязана была уйти в full)", async () => {
    const fixture = await makeFixture("beyond", 200, [{ firstFrame: 150, frameCount: 50 }])
    const out = join(dir, "beyond-out.wav")
    await expect(spliceWavFromRecipe({
      previousWavPath: fixture.prevPath,
      chunks: [{ path: fixture.chunks[0]!.path, firstFrame: 180, frameCount: 50 }],
    }, out)).rejects.toThrow("выходит за")
    expect(existsSync(out)).toBe(false)
  })

  test("кусок не s16le/stereo/44100 — склейка отказывает", async () => {
    const fixture = await makeFixture("fmt", 100, [{ firstFrame: 0, frameCount: 100 }])
    const monoPath = join(dir, "fmt-mono.wav")
    const mono = wavBytes(pcmOf(2, 100))
    mono.writeUInt16LE(1, 22) // channels=1
    await writeFile(monoPath, mono)
    const out = join(dir, "fmt-out.wav")
    await expect(spliceWavFromRecipe({
      previousWavPath: fixture.prevPath,
      chunks: [{ path: monoPath, firstFrame: 0, frameCount: 100 }],
    }, out)).rejects.toThrow("формат")
    expect(existsSync(out)).toBe(false)
  })

  test("обрезанный файл (заголовок обещает больше, чем лежит на диске) — склейка отказывает", async () => {
    const fixture = await makeFixture("trunc", 100, [{ firstFrame: 0, frameCount: 100 }])
    const truncatedPath = join(dir, "trunc-chunk.wav")
    await writeFile(truncatedPath, wavBytes(pcmOf(2, 100)).subarray(0, 44 + 50 * BYTES_PER_FRAME))
    const out = join(dir, "trunc-out.wav")
    await expect(spliceWavFromRecipe({
      previousWavPath: fixture.prevPath,
      chunks: [{ path: truncatedPath, firstFrame: 0, frameCount: 100 }],
    }, out)).rejects.toThrow("выходит за конец файла")
    expect(existsSync(out)).toBe(false)
  })
})
