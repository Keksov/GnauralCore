// GAF2.2: ручки звука — байты файла, сводка клипа, уровни набора голосов, кэш, приглушение играющего голоса.
// Доступ к файлу у всех один (корни доступа 403, существование 404 — `requireAudioFile`); loopback-охранник —
// в `fetch` модуля (`server-module.ts`).
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, jsonResponse, parseBooleanQuery, parseJsonBody } from "../../../HostKitCore/server/http"
import type { AudioCacheManifest } from "../audio-cache-manifest"
import { resolveAllowedAudioFilePath, type ResolvedAudioFile } from "../audio-file-utils"
import { ensureFile, parseRequestedAudioFormat, type AudioRenderer, type LocalAudioFileKind } from "../audio-render"
import type { ClipSummaryService } from "../clip-summary"
import type { GnauralSession } from "../gnaural-session"
import { resolveVoiceMuteTargets } from "../project-voice-state"
import type { AudioVoiceMuteItem, AudioVoiceMuteResponse, RenderStoppedRefusal } from "../protocol"
import { SOLO_LEVELS_POLL_MS } from "../protocol"
import { RenderStoppedError } from "../render-pass"
import type { SoloLevelsService } from "../solo-levels"
import { uiDiagAppend } from "../ui-diag-log"
import { FILE_NOT_FOUND, FILE_OUTSIDE_ROOTS, requireAudioFile, requirePathQuery } from "./route-files"
import { errorText, refuse, withErrors, type Route, type RouteHandler } from "./route-kit"

export interface AudioRoutesDeps {
  readonly gnauralSession: GnauralSession
  readonly audioCacheManifest: AudioCacheManifest
  readonly getAudioAccessRoots: () => Promise<readonly string[]>
  readonly createAudioFileResponse: AudioRenderer["createAudioFileResponse"]
  /** pcm-viz PCV1.1 (PCV-D3): сводка аудиофрагмента по выходу движка (`GET /api/audio/clip-summary`). */
  readonly clipSummary: ClipSummaryService
  /** pcm-viz PCV3.3 (PCV-D21): уровни набора голосов по рендеру движка (`GET /api/audio/solo-levels`). */
  readonly soloLevels: SoloLevelsService
}

/** SLW-D6: запас срока ответа опроса уровней сверх P — здоровый полный путь (удержание P) укладывается в него. */
export const SOLO_LEVELS_DEADLINE_SLACK_MS = 250

/** SLW-D6: строка следа опроса уровней — след не имеет права уронить ответ (каталог диагностики не задан и т. п.). */
const traceSoloLevels = (aLine: string): void => {
  try {
    uiDiagAppend([`${new Date().toISOString()} server | ${aLine}`])
  } catch {
    // без следа
  }
}

/**
 * Сбой рендера. score-levels-wait SLW-D13: «рендер остановлен пользователем» — не 2xx (409) с кодом и ключом
 * содержимого: клиент кладёт запись в отказ (а не в «готово») и узнаёт по ключу свой `render_status` `cleared`.
 */
const renderError = (aFallback: string) => (aError: unknown): Response => {
  if (aError instanceof RenderStoppedError) {
    const body: RenderStoppedRefusal = { error: aError.message, code: aError.code, key: aError.key }
    return jsonResponse(body, 409)
  }
  return errorResponse(500, errorText(aError, aFallback))
}

const parseVoiceMuteItem = (aRaw: unknown): AudioVoiceMuteItem => {
  if (
    !isRecord(aRaw) ||
    typeof aRaw.voiceIndex !== "number" ||
    !Number.isInteger(aRaw.voiceIndex) ||
    aRaw.voiceIndex < 0 ||
    typeof aRaw.muted !== "boolean"
  ) {
    return refuse(400, "items must be {voiceIndex: int >= 0, muted: boolean}")
  }

  // new-project NP2.7 (NP-D24): `voiceId` НЕОБЯЗАТЕЛЕН — старый клиент шлёт только индекс, — но
  // если пришёл, то обязан быть настоящим адресом: мусор здесь молча увёл бы mute на чужой
  // голос, то есть ровно в ту находку, ради которой поле и заведено.
  if (aRaw.voiceId === undefined) return { voiceIndex: aRaw.voiceIndex, muted: aRaw.muted }
  if (typeof aRaw.voiceId !== "number" || !Number.isInteger(aRaw.voiceId) || aRaw.voiceId < 0) {
    return refuse(400, "voiceId must be an int >= 0 when present")
  }
  return { voiceIndex: aRaw.voiceIndex, voiceId: aRaw.voiceId, muted: aRaw.muted }
}

export const createAudioRoutes = (aDeps: AudioRoutesDeps): readonly Route[] => {
  const { gnauralSession, audioCacheManifest, getAudioAccessRoots, createAudioFileResponse, clipSummary, soloLevels } = aDeps

  // project-store PR2.4 (owner req 9): live in-memory mute for the running engine. Persistence
  // lives in the project's voiceState section; this endpoint only touches the active session.
  const voiceMute = withErrors((aError) => errorResponse(400, errorText(aError, "Invalid voice-mute payload")), async ({ request }) => {
    const body = await parseJsonBody(request)
    if (!isRecord(body) || typeof body.path !== "string" || !Array.isArray(body.items)) {
      return errorResponse(400, "path and items must be provided")
    }
    const items = body.items.map(parseVoiceMuteItem)

    const audioStatus = gnauralSession.getStatus()
    let applied = 0
    if (audioStatus.transportState !== "idle" && audioStatus.filePath === body.path) {
      // new-project NP2.7 (NP-D24): адрес считается по составу голосов, который ЗАГРУЗИЛ движок, а
      // не по дампу файла, с которого считал клиент, — правило и его четыре случая живут в
      // project-voice-state (resolveVoiceMuteTargets) и заперты там юнитами; здесь остаётся
      // ввод-вывод. `applied` считает ФАКТИЧЕСКИ применённое: элемент про голос, которого в
      // играющем составе нет, отброшен и в счёт не идёт.
      const loadedVoices = gnauralSession.getLoadedSchedule()?.voices ?? null
      for (const target of resolveVoiceMuteTargets(items, loadedVoices)) {
        gnauralSession.setVoiceMute(target.voiceIndex, target.muted)
        applied += 1
      }
    }

    const payload: AudioVoiceMuteResponse = { applied }
    return jsonResponse(payload)
  })

  const audioFile: RouteHandler = async ({ request, url }) => {
    let requestedFormat: LocalAudioFileKind | null
    try {
      requestedFormat = parseRequestedAudioFormat(url.searchParams.get("format"))
    } catch (error) {
      return errorResponse(400, errorText(error, "Invalid format query"))
    }
    const file = await requireAudioFile(url, getAudioAccessRoots)
    const singleLoop = parseBooleanQuery(url.searchParams.get("singleLoop"))
    try {
      // SLW-D9, D12: обрыв запроса — предикат зрителя рендера (застой без зрителя гасится без повтора).
      return await createAudioFileResponse(file.filePath, file.fileKind, requestedFormat, singleLoop, request.signal)
    } catch (error) {
      return renderError("Failed to load audio file")(error)
    }
  }

  // pcm-viz PCV1.1 (PCV-D3): сводка аудиофрагмента PCM-голоса по выходу движка. Доступ — как у
  // `audio/file`: корни доступа (403), существование (404), loopback-охранник модуля. Расписание
  // клипом не бывает — 400. Отказ движка загрузить файл — 200 `{ok:false, reason}`: это данные
  // (линт «движок не загрузит файл», PCV-D7), а не сбой ручки; 500 — только сбой самого сервера.
  const clipSummaryOf: RouteHandler = async ({ url }) => {
    const file = await requireAudioFile(url, getAudioAccessRoots, (aKind) =>
      aKind === "gnaural" ? "clip summary is for audio clips (.wav, .flac), not schedules" : null)
    try {
      return jsonResponse(await clipSummary.get(file.filePath))
    } catch (error) {
      return errorResponse(500, errorText(error, "Failed to summarize the audio clip"))
    }
  }

  // GT6.1 (owner req. 13, GT-D11): audio cache management. GET = summary (total + per-source +
  // orphans); DELETE = remove by entry (cacheFile), by source, or all. Deletions are guarded to the
  // cache dirs, so no arbitrary path can be removed.
  const deleteCached: RouteHandler = async ({ url }) => {
    const all = url.searchParams.get("all")
    const source = url.searchParams.get("source")
    const cacheFile = url.searchParams.get("cacheFile")
    // QF11 (F-0078): the answer is what the delete actually did — `{deleted, failed: [{cacheFile, code}]}`.
    // A file another program holds is NOT reported as deleted any more; the client names the reason.
    if (all === "1" || all === "true") return jsonResponse(await audioCacheManifest.clearAll())
    if (source !== null && source.trim() !== "") return jsonResponse(await audioCacheManifest.deleteBySource(source))
    if (cacheFile !== null && cacheFile.trim() !== "") {
      const result = await audioCacheManifest.deleteEntry(cacheFile)
      return result !== null ? jsonResponse(result) : errorResponse(400, "cacheFile is not inside the cache directory")
    }
    return errorResponse(400, "DELETE requires one of: all=1, source, or cacheFile")
  }

  return [
    { path: "audio/voice-mute", methods: { POST: voiceMute } },
    { path: "audio/file", methods: { GET: audioFile } },
    { path: "audio/clip-summary", methods: { GET: clipSummaryOf } },
    { path: "audio/solo-levels", methods: { GET: createSoloLevelsHandler(soloLevels, getAudioAccessRoots) } },
    { path: "audio/cache", methods: { GET: async () => jsonResponse(await audioCacheManifest.summary()), DELETE: deleteCached } },
  ]
}

/**
 * pcm-viz PCV3.3 (PCV-D21, владелец п. 18): уровни набора голосов расписания по рендеру движка — для кривых
 * слоёв партитуры, без анализа спектрограммы. Доступ — как у сводки клипа (корни доступа 403, существование
 * 404, loopback-охранник модуля). Только расписание (400), набор — непустой список id (400): пустой набор у
 * рендера означает ВЕСЬ микс, и пустой слой молча стал бы «всем». score-levels-wait SLW-D2/D6 (F-0144): уровни
 * не готовы за `SOLO_LEVELS_POLL_MS` — 200 `{ ok: true, pending: true, progress }`, работа идёт дальше
 * (solo-levels.ts); рендер остановлен пользователем — 409 `{ error, code: "render-stopped", key }` (SLW-D13).
 */
const createSoloLevelsHandler = (
  aSoloLevels: SoloLevelsService,
  aAccessRoots: () => Promise<readonly string[]>,
): RouteHandler => {
  // score-levels-wait SLW-D6: запрошенный путь расписания → проверенный (доступ, тип, существование) — для ответа опроса
  // уровней из памяти по сроку P (ниже). Пополняется только успешной проверкой.
  const checkedPaths = new Map<string, string>()
  const resolvedPaths = new Map<string, ResolvedAudioFile>()

  const measure = async (aRequestedPath: string, aSolo: readonly number[]): Promise<Response> => {
    const startedAt = Date.now()
    const phases: string[] = []
    const mark = (aName: string, aSince: number): number => {
      const at = Date.now()
      phases.push(`${aName}=${at - aSince}`)
      return at
    }
    try {
      const roots = await aAccessRoots()
      let at = mark("корни", startedAt)
      // Проверка пути с ограниченными корнями зовёт realpathSync (audio-file-utils.ts) — СИНХРОННО: при диске, занятом
      // рендерами, она стояла до секунды и держала весь цикл событий сервера. Опрос раз в P проверенного пути при тех
      // же корнях берёт результат прошлой проверки; другие корни (Настройки) — проверка заново.
      const checkKey = `${JSON.stringify(roots)}\u0000${aRequestedPath}`
      const resolvedFile = resolvedPaths.get(checkKey) ?? resolveAllowedAudioFilePath(aRequestedPath, roots)
      at = mark("путь", at)
      if (resolvedFile === null) return errorResponse(403, FILE_OUTSIDE_ROOTS)
      if (resolvedFile.fileKind !== "gnaural") return errorResponse(400, "solo levels are for schedules (.gnaural)")
      const exists = await ensureFile(resolvedFile.filePath)
      at = mark("файл", at)
      if (!exists) return errorResponse(404, FILE_NOT_FOUND)
      checkedPaths.set(aRequestedPath, resolvedFile.filePath)
      resolvedPaths.set(checkKey, resolvedFile)
      try {
        const answer = await aSoloLevels.get(resolvedFile.filePath, aSolo)
        mark("работа", at)
        return jsonResponse(answer)
      } catch (error) {
        mark("работа", at)
        return renderError("Failed to measure the voice levels")(error)
      }
    } finally {
      const total = Date.now() - startedAt
      if (total > SOLO_LEVELS_POLL_MS + 500) {
        traceSoloLevels(`solo-levels медленный ответ ms=${total} ${phases.join(" ")} solo=${aSolo.join(",")}`)
      }
    }
  }

  return async ({ url }) => {
    const requestedPath = requirePathQuery(url)
    const solo = (url.searchParams.get("solo") ?? "").split(",").map((aPart) => aPart.trim()).filter((aPart) => aPart !== "").map((aPart) => Number(aPart))
    if (solo.length === 0 || solo.some((aId) => !Number.isInteger(aId) || aId < 0)) {
      return errorResponse(400, "solo query parameter must be a non-empty list of voice ids")
    }
    // score-levels-wait SLW-D6: ответ обещан не позже P (+ доставка); ответ дольше P + 500 мс — строка следа с
    // разбивкой по фазам (корни доступа, путь, файл, работа службы): что держало опрос, когда диск занят рендерами.
    // Пробник A2 (SLW1.5) мерил до 13 с: чтение расписания для ключа работы и проверки файла ждали диск, занятый
    // тремя рендерами по 2,5 ГБ. Поэтому опрос пары, чей файл уже проверен (`checkedPaths`), ограничен
    // сроком P (+ `SOLO_LEVELS_DEADLINE_SLACK_MS`: на здоровом диске полный путь сам отвечает в P и этот срок не
    // срабатывает): не уложился — ответ «ещё считается» из памяти службы (`pendingNow`), полный путь доходит в
    // фоне. Первый запрос пары (идущей работы нет) ждёт полный путь, как прежде.
    const checkedPath = checkedPaths.get(requestedPath)
    const full = measure(requestedPath, solo)
    if (checkedPath === undefined || aSoloLevels.pendingNow === undefined) return await full
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>((aResolve) => {
      deadlineTimer = setTimeout(() => aResolve(null), SOLO_LEVELS_POLL_MS + SOLO_LEVELS_DEADLINE_SLACK_MS)
    })
    const first = await Promise.race([full, deadline])
    clearTimeout(deadlineTimer)
    if (first !== null) return first
    const now = aSoloLevels.pendingNow(checkedPath, solo)
    if (now === null) return await full
    // Полный путь доходит в фоне; его отказ уже некому отдавать — не дать ему стать необработанным.
    full.catch(() => undefined)
    traceSoloLevels(`solo-levels ответ из памяти по сроку P solo=${solo.join(",")}`)
    return jsonResponse(now)
  }
}
