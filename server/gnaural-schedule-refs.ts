// project-temp-files PTF1.1 (PTF-D2/PTF-D3, owner 2026-08-10: «нужно сделать так чтобы все временные
// файлы сохранялись в папке проекта»).
//
// Рабочая копия расписания до сих пор обязана была лежать РЯДОМ с исходником, потому что Gnaural
// резолвит две ссылки относительно папки самого расписания. Обе, однако, принимают и абсолютный путь
// — это измерено по нашему же паскалю, а не выведено из общих соображений
// (GnauralCore/cli/core/GnauralSchedule.pas):
//
//   * preparse-генератор, строки 337-343: путь с буквой диска берётся КАК ЕСТЬ; иначе FbaseDir + путь
//     с проверкой вложенности;
//   * wav PCM-голоса, строки 790-806: путь с буквой диска берётся КАК ЕСТЬ; иначе FbaseDir + путь
//     с проверкой вложенности и существования.
//
// Значит копию можно писать где угодно, если ПЕРЕД записью переписать эти две ссылки в абсолютные
// относительно ИСХОДНОЙ папки. Больше в расписании от папки ничего не зависит (список измерен там же).
//
// Чистый строковый преобразователь, без DOM — как gnaural-solo-render.ts: он стоит в горячем пути
// рендера. Ошибка здесь не падает, а ЗВУЧИТ ТИШИНОЙ (PCM-голос с ненайденным файлом просто молчит,
// GnauralSchedule.pas:806), поэтому функция консервативна: всё, в чём она не уверена, остаётся как было.

import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { HOST_PATHS, type PathPlatform } from "./path-platform"

const VOICE_BLOCK = /<voice\b[^>]*>[\s\S]*?<\/voice>/g
const VOICE_TYPE = /<type>\s*(-?\d+)\s*<\/type>/
const VOICE_DESCRIPTION = /<description>([^<]*)<\/description>/
/** vtPCM в GnauralSchedule.pas: у такого голоса <description> — это ПУТЬ К WAV, а не подпись. */
const PCM_VOICE_TYPE = 2
const PREPARSE_ENTRY = /<entry\b[^>]*\btype="preparse"[^>]*>/gi
const GENERATOR_ATTR = /(\bgenerator=")([^"]*)(")/i

/** Уже абсолютный путь: с буквой диска (C:\…, C:/…) или UNC (\\сервер\…). Ровно то, что паскаль
 *  считает абсолютным через ExtractFileDrive. Под Linux и macOS абсолютен ведущий «/» (LMX-D17), а путь
 *  Windows остаётся как написан: файла по нему нет, и ссылка видна битой, а не склеенной с чужой папкой. */
function isAbsolutePath(aPath: string, aPaths: PathPlatform): boolean {
  if (!aPaths.windows && aPath.startsWith("/")) return true
  return /^[a-z]:[\\/]/i.test(aPath) || aPath.startsWith("\\\\")
}

const XML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }
const escapeXml = (aValue: string): string => aValue.replace(/[&<>"]/g, (aChar) => XML_ESCAPES[aChar] as string)
const unescapeXml = (aValue: string): string =>
  aValue.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&")

/** `aBaseDir` + относительный путь, между ними — разделитель ОС (внутри ссылки Gnaural принимает и те и те). */
function joinBase(aBaseDir: string, aRelative: string, aPaths: PathPlatform): string {
  const base = aBaseDir.replace(aPaths.windows ? /[\\/]+$/ : /\/+$/, "")
  return `${base}${aPaths.path.sep}${aRelative.replace(/^[\\/]+/, "")}`
}

/**
 * Вернуть `aXml`, в котором ссылки, резолвящиеся относительно папки расписания, переписаны в
 * абсолютные относительно `aBaseDir` — папки ИСХОДНОГО файла. Нужно, когда рабочая копия пишется не
 * рядом с исходником (PTF-D1: в папку проекта).
 *
 * Не трогает: уже абсолютные пути, пустые значения, голоса без `<type>`, не-PCM голоса (у них
 * `<description>` — человеческая подпись, и превращать её в путь нельзя). Идемпотентна: повторный
 * вызов с тем же `aBaseDir` ничего не меняет.
 */
export function absolutizeScheduleRefs(aXml: string, aBaseDir: string, aPaths: PathPlatform = HOST_PATHS): string {
  if (aBaseDir.trim() === "") return aXml

  const withVoices = aXml.replace(VOICE_BLOCK, (aBlock) => {
    const typeMatch = VOICE_TYPE.exec(aBlock)
    if (typeMatch === null || Number(typeMatch[1]) !== PCM_VOICE_TYPE) return aBlock
    const descriptionMatch = VOICE_DESCRIPTION.exec(aBlock)
    if (descriptionMatch === null) return aBlock
    const raw = unescapeXml(descriptionMatch[1] ?? "").trim()
    if (raw === "" || isAbsolutePath(raw, aPaths)) return aBlock
    const absolute = escapeXml(joinBase(aBaseDir, raw, aPaths))
    return aBlock.replace(VOICE_DESCRIPTION, `<description>${absolute}</description>`)
  })

  return withVoices.replace(PREPARSE_ENTRY, (aTag) => {
    const attrMatch = GENERATOR_ATTR.exec(aTag)
    if (attrMatch === null) return aTag
    const raw = unescapeXml(attrMatch[2] ?? "").trim()
    if (raw === "" || isAbsolutePath(raw, aPaths)) return aTag
    const absolute = escapeXml(joinBase(aBaseDir, raw, aPaths))
    return aTag.replace(GENERATOR_ATTR, `$1${absolute}$3`)
  })
}

/** PTF1.2: «где держать рабочую копию для этого исходника»; null — рядом с исходником, как раньше. */
export type ScheduleTempDirFn = (aFilePath: string) => Promise<string | null>

/**
 * project-temp-files PTF2.1. Записать рабочую копию расписания и вернуть её путь.
 *
 * ОДНА функция на оба репозитория: копии пишут и GnauralCore (рендер спектра), и MindWaveCore
 * (однопроходный рендер, предпрослушивание). Две копии этой логики разошлись бы в первый же раз,
 * когда правило размещения поменяется, а расхождение здесь не падает — оно ЗВУЧИТ ТИШИНОЙ.
 *
 * Копия уезжает в папку, которую вернул `aTempDirFor` (папка проекта), и тогда ссылки в ней
 * переписываются в абсолютные относительно ИСХОДНОЙ папки. Вернулся null — пишем рядом с
 * исходником и не трогаем содержимое: учёт места не стоит того, чтобы из-за него падал рендер
 * (PTF-D1).
 */
export async function writeScheduleWorkCopy(
  aSourcePath: string,
  aContent: string,
  aPrefix: string,
  aTempDirFor: ScheduleTempDirFn,
): Promise<string> {
  const sourceDir = dirname(aSourcePath)
  const tempDir = (await aTempDirFor(aSourcePath).catch(() => null)) ?? sourceDir
  const content = tempDir === sourceDir ? aContent : absolutizeScheduleRefs(aContent, sourceDir)
  const path = join(tempDir, `.${aPrefix}-${process.pid}-${randomUUID()}.gnaural`)
  await writeFile(path, content)
  return path
}
