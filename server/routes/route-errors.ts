// GAF2.2: сбой хранилища → код и текст ответа. Одно место на все ручки: код отказа — у самого хранилища,
// «тело не JSON» — 400, прочее — 500 с текстом исключения.
import { errorResponse, isInvalidJsonBodyError } from "../../../HostKitCore/server/http"
import { isGnauralEditorStoreError } from "../gnaural-editor-store"
import { isGnauralSettingsError } from "../gnaural-settings"
import { isProjectStoreError } from "../project-store"
import { isVersionLogError } from "../version-log-store"
import { errorText } from "./route-kit"

export const mapGnauralEditorError = (aError: unknown): Response => {
  if (isGnauralEditorStoreError(aError)) return errorResponse(aError.status, aError.message)
  if (isInvalidJsonBodyError(aError)) return errorResponse(400, aError.message)
  return errorResponse(500, errorText(aError, "Audio editor request failed"))
}

/** GCY3.4 (GCY-D24): a refusal of the component's settings store (a broken or foreign settings file, a
 *  failed write) keeps its status and its text with the file's path — never a 400 that would blame the
 *  request. null — not such a refusal. */
export const gnauralSettingsFailure = (aError: unknown): Response | null =>
  isGnauralSettingsError(aError) ? errorResponse(aError.status, aError.message) : null

export const mapProjectStoreError = (aError: unknown): Response => {
  if (isProjectStoreError(aError) || isVersionLogError(aError)) return errorResponse(aError.status, aError.message)
  // GCY3.4: the user-data root is read from the component's settings file on every project operation;
  // a broken file answers with its own status and a message that names the file.
  const settingsFailure = gnauralSettingsFailure(aError)
  if (settingsFailure !== null) return settingsFailure
  if (isInvalidJsonBodyError(aError)) return errorResponse(400, aError.message)
  return errorResponse(500, errorText(aError, "Project request failed"))
}
