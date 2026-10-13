// shadow-model SM2.1 (SM-D1/SM-D2/SM-D6): теневая копия расписания — истина для ТОЖДЕСТВА и
// ИСТОРИИ, тогда как сам `.gnaural` остаётся истиной для СОДЕРЖИМОГО.
//
// Зачем она вообще: в файле нет идентификаторов точек, поэтому каждый разбор чеканит их заново, а
// прежние сажаются обратно позиционными перепривязками, у каждой из которых есть тихий аварийный
// выход. Из этой развилки выросла находка F-0003. Тень убирает саму перечеканку.
//
// Почему отдельным файлом, а не секцией проекта (SM-D6): расписание с id для ForestMeditation —
// 145.9 КБ при исходнике в 62 КБ, а project.scp.json там уже 52 КБ; секция переписывается целиком
// на каждую отложенную запись.
//
// Хеш считается ЗДЕСЬ, а не на клиенте: сервер и так держит путь исходника, а клиенту остаётся
// сравнить две строки. Одно место, где известно, что значит «файл тот же самый».
import { createHash } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Имя файла тени внутри каталога проекта. */
export const SHADOW_FILE_NAME = "schedule-shadow.json"

export interface ScheduleShadow {
  readonly schemaVersion: 1
  /** Путь исходника на момент записи — для опознания перенесённой тени. */
  readonly sourcePath: string
  /** sha256 байтов `.gnaural` СРАЗУ ПОСЛЕ нашей записи: признак «файл с тех пор не трогали». */
  readonly sourceHash: string
  readonly sourceBytes: number
  readonly savedAtMs: number
  /** Расписание в форме toScheduleWithIds() — ровно то, что кладут снимки журнала. */
  readonly schedule: unknown
}

export interface ScheduleShadowState {
  /** Сохранённая тень, или null если её нет (новая машина, первое открытие). */
  readonly shadow: ScheduleShadow | null
  /** Хеш исходника ПРЯМО СЕЙЧАС, или null если файла нет. */
  readonly currentHash: string | null
  readonly currentBytes: number | null
  /**
   * Тень описывает нынешнее содержимое файла? Только при true её идентификаторы можно брать
   * напрямую. Ложь означает «файл трогали снаружи» — содержимое берём из файла (SM-D1).
   */
  readonly matchesSource: boolean
}

const hashOf = async (aPath: string): Promise<{ hash: string; bytes: number } | null> => {
  try {
    const data = await readFile(aPath)
    return { hash: createHash("sha256").update(data).digest("hex"), bytes: data.byteLength }
  } catch {
    return null // файла нет или он недоступен — это законный исход, не ошибка
  }
}

const shadowPath = (aProjectDir: string): string => join(aProjectDir, SHADOW_FILE_NAME)

/** Прочитать тень и сверить её с текущим состоянием исходника. Никогда не бросает. */
export const readScheduleShadow = async (
  aProjectDir: string,
  aSourcePath: string,
): Promise<ScheduleShadowState> => {
  const current = await hashOf(aSourcePath)
  let shadow: ScheduleShadow | null = null
  try {
    const raw = await readFile(shadowPath(aProjectDir), "utf8")
    const parsed = JSON.parse(raw) as ScheduleShadow
    // Читаем только то, что понимаем: чужая или будущая версия — как будто тени нет.
    if (parsed.schemaVersion === 1 && typeof parsed.sourceHash === "string" && parsed.schedule !== undefined) {
      shadow = parsed
    }
  } catch {
    shadow = null
  }
  return {
    shadow,
    currentHash: current?.hash ?? null,
    currentBytes: current?.bytes ?? null,
    matchesSource: shadow !== null && current !== null && shadow.sourceHash === current.hash,
  }
}

/**
 * Записать тень для текущего состояния файла. Хеш снимается С ФАЙЛА В ЭТОТ МОМЕНТ, поэтому вызывать
 * СТРОГО ПОСЛЕ записи `.gnaural` — иначе тень будет помечена хешем предыдущего содержимого и на
 * следующем открытии сойдёт за устаревшую.
 */
export const writeScheduleShadow = async (
  aProjectDir: string,
  aSourcePath: string,
  aSchedule: unknown,
): Promise<{ sourceHash: string | null }> => {
  const current = await hashOf(aSourcePath)
  if (current === null) return { sourceHash: null } // исходника нет — писать тень не о чем
  const shadow: ScheduleShadow = {
    schemaVersion: 1,
    sourcePath: aSourcePath,
    sourceHash: current.hash,
    sourceBytes: current.bytes,
    savedAtMs: Date.now(),
    schedule: aSchedule,
  }
  await writeFile(shadowPath(aProjectDir), JSON.stringify(shadow), "utf8")
  return { sourceHash: current.hash }
}

/** Убрать тень (смена источника, сброс истории). Отсутствие файла — не ошибка. */
export const clearScheduleShadow = async (aProjectDir: string): Promise<void> => {
  await rm(shadowPath(aProjectDir), { force: true }).catch(() => undefined)
}
