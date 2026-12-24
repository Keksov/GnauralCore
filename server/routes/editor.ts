// GAF2.2: ручки расписания и редактора — дамп, состояние голосов в файле, чтение, запись и проверка документа.
//
// track-editor TE1.2 (TE-D1): /api/audio/editor/{autosave,history,history/content,history/restore}
// are gone with the `.history` subsystem. /api/audio/editor and /api/audio/editor/save stay —
// the VISUAL editor's Save uses them (fetch → patchGnauralXml → save → loadGnauralSchedule).
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import { resolveAllowedAudioFilePath } from "../audio-file-utils"
import type { GnauralEditorStore } from "../gnaural-editor-store"
import type { GnauralSession } from "../gnaural-session"
import type { ScheduleDumper } from "../schedule-dump"
import { mapGnauralEditorError } from "./route-errors"
import { requireAudioFile, requirePathQuery } from "./route-files"
import { readStringFields, refuse, withErrors, type Route, type RouteHandler } from "./route-kit"

export interface EditorRoutesDeps {
  readonly gnauralSession: GnauralSession
  readonly gnauralEditorStore: GnauralEditorStore
  readonly getAudioAccessRoots: () => Promise<readonly string[]>
  readonly dumpGnauralSchedule: ScheduleDumper["dumpGnauralSchedule"]
  readonly validateGnauralCandidate: ScheduleDumper["validateGnauralCandidate"]
}

interface VoicePatch {
  readonly voiceId: number
  readonly hidden?: boolean
  readonly muted?: boolean
  readonly color?: string
}

interface VoiceBatchPatchResponse {
  readonly filePath: string
  readonly modifiedAtMs: number
  readonly savedAt: string
  readonly changed: boolean
  readonly items: readonly {
    readonly voiceId: number
    readonly voiceIndex: number
    readonly changed: boolean
  }[]
}

const PATCH_FIELDS = [["hidden", "boolean"], ["muted", "boolean"], ["color", "string"]] as const

/** Правка голоса из тела запроса — или слова, чем она негодна. */
const parseVoicePatch = (aValue: unknown): VoicePatch | string => {
  if (!isRecord(aValue) || typeof aValue.voiceId !== "number" || !Number.isInteger(aValue.voiceId)) return "path and integer voiceId are required"
  for (const [field, type] of PATCH_FIELDS) {
    if (aValue[field] !== undefined && typeof aValue[field] !== type) return `${field} must be a ${type}`
  }
  if (PATCH_FIELDS.every(([field]) => aValue[field] === undefined)) return "At least one of hidden, muted, or color is required"
  const { voiceId, hidden, muted, color } = aValue as unknown as VoicePatch
  return { voiceId, hidden, muted, color }
}

export const createEditorRoutes = (aDeps: EditorRoutesDeps): readonly Route[] => {
  const { gnauralSession, gnauralEditorStore, getAudioAccessRoots, dumpGnauralSchedule, validateGnauralCandidate } = aDeps
  const editor = (aHandler: RouteHandler): RouteHandler => withErrors(mapGnauralEditorError, aHandler)

  /** Файл играет — приглушение доходит до движка сразу, а не со следующей загрузкой. */
  const applyLiveVoiceMuteUpdates = (
    aFilePath: string,
    aPatches: readonly VoicePatch[],
    aItems: readonly { readonly voiceIndex: number }[],
  ): void => {
    const audioStatus = gnauralSession.getStatus()
    if (audioStatus.transportState === "idle" || audioStatus.filePath !== aFilePath) return
    for (const [index, patch] of aPatches.entries()) {
      const item = aItems[index]
      if (patch.muted === undefined || item === undefined) continue
      gnauralSession.setVoiceMute(item.voiceIndex, patch.muted)
    }
  }

  const patchVoiceState = editor(async ({ request }) => {
    const body = await parseJsonBody(request)
    if (!isRecord(body) || typeof body.path !== "string") return errorResponse(400, "path and integer voiceId are required")
    const path = body.path

    if (Array.isArray(body.patches)) {
      const patches = body.patches.map(parseVoicePatch).filter((aPatch): aPatch is VoicePatch => typeof aPatch !== "string")
      if (patches.length !== body.patches.length || patches.length === 0) {
        return errorResponse(400, "patches must be a non-empty array of valid voice-state patches")
      }
      const result = await gnauralEditorStore.patchVoiceStates(
        patches.map((aPatch) => ({ path, ...aPatch })),
        await getAudioAccessRoots(),
      ) as VoiceBatchPatchResponse
      applyLiveVoiceMuteUpdates(result.filePath, patches, result.items)
      return jsonResponse(result)
    }

    const patch = parseVoicePatch(body)
    if (typeof patch === "string") return errorResponse(400, patch)
    const result = await gnauralEditorStore.patchVoiceState({ path, ...patch }, await getAudioAccessRoots())
    applyLiveVoiceMuteUpdates(result.filePath, [patch], [result])
    return jsonResponse(result)
  })

  const saveDocument = editor(async ({ request }) => {
    const required = "path, content, and expectedModifiedAtMs are required"
    const { path, content, expectedModifiedAtMs } = await readStringFields(request, ["path", "content"], required)
    if (typeof expectedModifiedAtMs !== "number" || !Number.isFinite(expectedModifiedAtMs)) return refuse(400, required)
    return jsonResponse(await gnauralEditorStore.saveDocument({ path, content, expectedModifiedAtMs }, await getAudioAccessRoots()))
  })

  // track-editor TE5.1 (TE-D12): validate the per-voice XML escape hatch WITHOUT writing the file.
  // The client splices the user's <voice> block into the current document and sends the whole
  // candidate; Gnaural.exe is the judge, and its parsed schedule is what comes back on success.
  const validateDocument = editor(async ({ request }) => {
    const { path, content, withSchedule } = await readStringFields(request, ["path", "content"], "path and content are required")
    // The same roots gate as every other file route: a candidate is validated only for a file the
    // caller is allowed to touch, and only where a .gnaural may live.
    const resolvedFile = resolveAllowedAudioFilePath(path, await getAudioAccessRoots())
    if (resolvedFile === null || resolvedFile.fileKind !== "gnaural") {
      return errorResponse(403, "Requested audio file is outside the allowed roots or is not a .gnaural")
    }
    return await validateGnauralCandidate(resolvedFile.filePath, content, withSchedule === true)
  })

  return [
    {
      path: "audio/schedule",
      methods: {
        GET: async ({ url }) => {
          const file = await requireAudioFile(url, getAudioAccessRoots, (aKind) =>
            aKind === "gnaural" ? null : "Only .gnaural files support schedule export")
          return await dumpGnauralSchedule(file.filePath)
        },
      },
    },
    { path: "audio/schedule/voice-state", methods: { POST: patchVoiceState } },
    {
      path: "audio/editor",
      methods: {
        GET: editor(async ({ url }) => jsonResponse(await gnauralEditorStore.loadDocument(requirePathQuery(url), await getAudioAccessRoots()))),
      },
    },
    { path: "audio/editor/save", methods: { POST: saveDocument } },
    { path: "audio/editor/validate", methods: { POST: validateDocument } },
  ]
}
