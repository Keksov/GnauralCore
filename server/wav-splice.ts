// wav-splice-assembly SA2.1 (F-0032): собрать полный WAV новой ревизии ИЗ БАЙТОВ, а не синтезом.
//
// Основание — IR2.1: диапазонный рендер байт-в-байт равен тому же участку полного. Значит новый
// полный WAV = прошлый полный WAV (неизменившееся начало и всё вне изменённых окон) + уже готовые
// куски заплатки графика (изменившиеся участки, каждый со СВОИМ фактическим окном рендерера,
// SA-D3). Это дисковое копирование (~1-2 с на 264 МБ) вместо 6-12 с второго запуска Gnaural на ту
// же правку.
//
// Функция ЧИСТАЯ: пути на входе, файл на выходе, ни сети, ни сессий. Любое сомнение — throw:
// вызывающий (SpectrogramAudioSource.createEntry) откатывается на честный полный синтез (SA-D2),
// а недособранный файл не имеет права притвориться готовым.
//
// Формат данных: s16le, 2 канала, 44100 Гц — 4 байта на кадр (SA-D3). Заголовок куска при склейке
// отбрасывается — копируются только данные его чанка `data`.
import { copyFile, open, stat } from "node:fs/promises"

/** Кусок заплатки: WAV с ФАКТИЧЕСКИМ окном рендерера (IR9.4 — окно живёт в имени файла кэша). */
export interface WavSpliceChunk {
  readonly path: string
  /** Первый кадр окна в координатах полного файла. */
  readonly firstFrame: number
  /** Длина окна в кадрах; данных в куске обязано быть ровно frameCount*4 байт. */
  readonly frameCount: number
}

export interface WavSpliceRecipe {
  /** Полный WAV непосредственно предыдущей ревизии этого же набора «соло». */
  readonly previousWavPath: string
  readonly chunks: readonly WavSpliceChunk[]
}

const BYTES_PER_FRAME = 4 // s16le stereo
const COPY_BLOCK_BYTES = 8 * 1024 * 1024

export interface WavDataRegion {
  /** Смещение первого байта чанка `data` от начала файла. */
  readonly dataOffset: number
  readonly dataBytes: number
}

/**
 * Разобрать заголовок WAV и найти чанк `data`, проверив формат по делу: PCM, 2 канала, 44100 Гц,
 * 16 бит. Кэш пишет 44-байтовые заголовки, но резать по константе 44 значило бы молча склеить
 * мусор из файла с нестандартным заголовком — разбор дешевле последствий.
 *
 * pcm-viz PCV1.1: тот же разбор читает выход `--convert-audio` для сводки клипа (clip-summary.ts) —
 * формат выхода движка один, второго читателя заголовка нет.
 */
export const readWavDataRegion = async (aPath: string): Promise<WavDataRegion> => {
  const fileBytes = (await stat(aPath)).size
  const handle = await open(aPath, "r")
  try {
    const head = Buffer.alloc(Math.min(fileBytes, 64 * 1024))
    await handle.read(head, 0, head.length, 0)
    if (head.length < 12 || head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error(`${aPath}: не WAV (нет RIFF/WAVE)`)
    }
    let offset = 12
    let fmtSeen = false
    while (offset + 8 <= head.length) {
      const chunkId = head.toString("ascii", offset, offset + 4)
      const chunkSize = head.readUInt32LE(offset + 4)
      if (chunkId === "fmt ") {
        if (chunkSize < 16) throw new Error(`${aPath}: чанк fmt короче 16 байт`)
        const audioFormat = head.readUInt16LE(offset + 8)
        const channels = head.readUInt16LE(offset + 10)
        const sampleRate = head.readUInt32LE(offset + 12)
        const bitsPerSample = head.readUInt16LE(offset + 22)
        if (audioFormat !== 1 || channels !== 2 || sampleRate !== 44100 || bitsPerSample !== 16) {
          throw new Error(
            `${aPath}: формат не s16le/stereo/44100 (format=${audioFormat} ch=${channels} rate=${sampleRate} bits=${bitsPerSample})`,
          )
        }
        fmtSeen = true
      } else if (chunkId === "data") {
        if (!fmtSeen) throw new Error(`${aPath}: чанк data раньше fmt`)
        const dataOffset = offset + 8
        // Размер в заголовке обязан помещаться в файл: обрезанный файл (недокачанный кэш, гонка с
        // чисткой) склеивать нельзя.
        if (dataOffset + chunkSize > fileBytes) {
          throw new Error(`${aPath}: чанк data (${chunkSize} байт) выходит за конец файла (${fileBytes} байт)`)
        }
        return { dataOffset, dataBytes: chunkSize }
      }
      offset += 8 + chunkSize + (chunkSize % 2) // чанки RIFF выровнены по 2 байта
    }
    throw new Error(`${aPath}: чанк data не найден`)
  } finally {
    await handle.close()
  }
}

/** Перелить aBytes байт из aFrom (с aFromOffset) в aTo (с aToOffset) блоками, без чтения целиком. */
const copyRegion = async (
  aFromPath: string,
  aFromOffset: number,
  aToHandle: Awaited<ReturnType<typeof open>>,
  aToOffset: number,
  aBytes: number,
): Promise<void> => {
  const from = await open(aFromPath, "r")
  try {
    const block = Buffer.alloc(Math.min(aBytes, COPY_BLOCK_BYTES))
    let copied = 0
    while (copied < aBytes) {
      const want = Math.min(block.length, aBytes - copied)
      const { bytesRead } = await from.read(block, 0, want, aFromOffset + copied)
      if (bytesRead !== want) {
        throw new Error(`${aFromPath}: прочитано ${bytesRead} байт вместо ${want}`)
      }
      await aToHandle.write(block, 0, want, aToOffset + copied)
      copied += want
    }
  } finally {
    await from.close()
  }
}

/**
 * Собрать полный WAV новой ревизии в aOutWavPath: копия прошлого файла, поверх которой в каждое
 * фактическое окно вписаны данные его куска. Бросает при любом несоответствии — вызывающий обязан
 * откатиться на полный синтез, а не глотать ошибку.
 */
export const spliceWavFromRecipe = async (
  aRecipe: WavSpliceRecipe,
  aOutWavPath: string,
): Promise<void> => {
  if (aRecipe.chunks.length === 0) {
    throw new Error("рецепт сборки без единого куска — собирать нечего")
  }
  const previous = await readWavDataRegion(aRecipe.previousWavPath)
  if (previous.dataBytes % BYTES_PER_FRAME !== 0) {
    throw new Error(`${aRecipe.previousWavPath}: данные не делятся на кадры (${previous.dataBytes} байт)`)
  }
  const totalFrames = previous.dataBytes / BYTES_PER_FRAME

  // Сначала проверить ВСЕ куски, потом копировать: отказ после начала записи оставил бы в
  // aOutWavPath полусобранный файл, который вызывающий мог бы не успеть убрать.
  const validated: { readonly chunk: WavSpliceChunk; readonly region: WavDataRegion }[] = []
  for (const chunk of aRecipe.chunks) {
    if (!Number.isInteger(chunk.firstFrame) || !Number.isInteger(chunk.frameCount) ||
        chunk.firstFrame < 0 || chunk.frameCount <= 0) {
      throw new Error(`${chunk.path}: бессмысленное окно ${chunk.firstFrame}+${chunk.frameCount}`)
    }
    if (chunk.firstFrame + chunk.frameCount > totalFrames) {
      // Окно за концом файла означает, что длительность изменилась — а смена длительности обязана
      // была уйти в «full» ещё в расчёте изменений (SA-D2), и рецепта бы не было.
      throw new Error(
        `${chunk.path}: окно ${chunk.firstFrame}+${chunk.frameCount} выходит за ${totalFrames} кадров прошлого WAV`,
      )
    }
    const region = await readWavDataRegion(chunk.path)
    if (region.dataBytes !== chunk.frameCount * BYTES_PER_FRAME) {
      throw new Error(
        `${chunk.path}: в куске ${region.dataBytes} байт данных, окно требует ${chunk.frameCount * BYTES_PER_FRAME}`,
      )
    }
    validated.push({ chunk, region })
  }

  await copyFile(aRecipe.previousWavPath, aOutWavPath)
  const out = await open(aOutWavPath, "r+")
  try {
    for (const { chunk, region } of validated) {
      await copyRegion(
        chunk.path,
        region.dataOffset,
        out,
        previous.dataOffset + chunk.firstFrame * BYTES_PER_FRAME,
        region.dataBytes,
      )
    }
  } finally {
    await out.close()
  }
}
