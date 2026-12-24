// GAF2.2: файл, который называет запрос, — параметр `path`, корни доступа, есть ли он на диске.
import { resolveAllowedAudioFilePath, type ResolvedAudioFile } from "../audio-file-utils"
import { ensureFile } from "../audio-render"
import type { AudioFileKind } from "../protocol"
import { refuse } from "./route-kit"

export const FILE_OUTSIDE_ROOTS = "Requested audio file is outside the allowed roots or has an unsupported type"
export const FILE_NOT_FOUND = "Audio file not found"

/** Параметр `path` запроса; пустой — 400. */
export const requirePathQuery = (aUrl: URL): string => {
  const path = aUrl.searchParams.get("path")
  return path === null || path.trim() === "" ? refuse(400, "path query parameter is required") : path
}

/**
 * Файл из параметра `path`: корни доступа (403), подходящий ли вид (400, текст — у ручки), есть ли на диске (404).
 * `aWrongKind` — отказ по виду файла или null; спрашивается до обращения к диску.
 */
export const requireAudioFile = async (
  aUrl: URL,
  aAccessRoots: () => Promise<readonly string[]>,
  aWrongKind: (aKind: AudioFileKind) => string | null = () => null,
): Promise<ResolvedAudioFile> => {
  const requestedPath = requirePathQuery(aUrl)
  const resolvedFile = resolveAllowedAudioFilePath(requestedPath, await aAccessRoots())
  if (resolvedFile === null) return refuse(403, FILE_OUTSIDE_ROOTS)
  const wrongKind = aWrongKind(resolvedFile.fileKind)
  if (wrongKind !== null) return refuse(400, wrongKind)
  if (!(await ensureFile(resolvedFile.filePath))) return refuse(404, FILE_NOT_FOUND)
  return resolvedFile
}
