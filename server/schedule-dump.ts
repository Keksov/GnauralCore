// GCY3.6 (план gnauralcity, GCY-D25, шаг 6a): ДАМП РАСПИСАНИЯ И ПРОВЕРКА КАНДИДАТА ДВИЖКОМ — из
// `MindWaveCore/server/server.ts` (было `:750-993`) ДОСЛОВНО (GCY-D12): разбор вывода дампа остался
// функцией верхнего уровня, остальное обёрнуто в фабрику (отступ +2). exe движка и секция голосов
// проекта приходят зависимостями и разворачиваются в локальные переменные с прежними именами — тексты
// тел не тронуты. Без побочных эффектов при импорте.
//
// Хост: до шага 6b его зовёт `server.ts` (глубокий импорт, временно); с 6b — серверный модуль компонента.

import { unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename, dirname, join } from "node:path"
import type { Subprocess } from "bun"

import { errorResponse, jsonResponse } from "../../HostKitCore/server/http"
import { applyVoiceStateToDump, type ProjectVoiceState } from "./project-voice-state"

type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false }

const tryParseJsonText = (aText: string): JsonParseResult => {
  try {
    return {
      ok: true,
      value: JSON.parse(aText) as unknown,
    }
  } catch {
    return { ok: false }
  }
}

const parseGnauralScheduleDump = (aText: string): JsonParseResult => {
  const trimmed = aText.trim()
  if (trimmed === "") {
    return { ok: false }
  }

  const directResult = tryParseJsonText(trimmed)
  if (directResult.ok) {
    return directResult
  }

  const objectIndex = trimmed.indexOf("{")
  const arrayIndex = trimmed.indexOf("[")
  const jsonStartIndex = objectIndex === -1
    ? arrayIndex
    : arrayIndex === -1
      ? objectIndex
      : Math.min(objectIndex, arrayIndex)

  if (jsonStartIndex < 0) {
    return { ok: false }
  }

  const candidate = trimmed.slice(jsonStartIndex).trim()
  const candidateResult = tryParseJsonText(candidate)
  if (candidateResult.ok) {
    if (jsonStartIndex > 0) {
      console.warn("[server] Ignoring non-JSON schedule dump prefix emitted by Gnaural")
    }

    return candidateResult
  }

  const closingMarker = candidate.startsWith("{")
    ? "}"
    : candidate.startsWith("[")
      ? "]"
      : ""

  if (closingMarker === "") {
    return { ok: false }
  }

  const closingMarkerIndex = candidate.lastIndexOf(closingMarker)
  if (closingMarkerIndex < 0) {
    return { ok: false }
  }

  const boundedCandidate = candidate.slice(0, closingMarkerIndex + 1)
  const boundedResult = tryParseJsonText(boundedCandidate)
  if (boundedResult.ok) {
    console.warn("[server] Ignoring non-JSON schedule dump output emitted by Gnaural")
    return boundedResult
  }

  return { ok: false }
}

/** Что получает от хоста (до GCY3.6 — переменные модуля `server.ts` с теми же именами). */
export interface ScheduleDumperDeps {
  readonly gnauralExePath: string
  readonly gnauralCwd: string
  /** ЕДИНСТВЕННЫЙ читатель секции голосов проекта (VSD2.1): дамп и рендер читают её одинаково. */
  readonly projectVoiceStateMap: (aSourceFilePath: string) => Promise<Map<number, ProjectVoiceState>>
}

export interface ScheduleDumper {
  /** Ответ ручки `GET /api/audio/schedule` (дамп с наложенной секцией голосов проекта). */
  readonly dumpGnauralSchedule: (aFilePath: string, aVoiceStateSourcePath?: string) => Promise<Response>
  /** Ответ ручки `POST /api/audio/editor/validate`. */
  readonly validateGnauralCandidate: (aFilePath: string, aContent: string, aWithSchedule: boolean) => Promise<Response>
}

export const createScheduleDumper = (aDeps: ScheduleDumperDeps): ScheduleDumper => {
  const { gnauralExePath, gnauralCwd, projectVoiceStateMap } = aDeps

  /**
   * VSD2.1 (F-0037, QA-I44, слово владельца «На сервере, в дампе»): THE schedule dump the UI reads,
   * and the place the project's voiceState is overlaid onto it. Before this, the dump carried the
   * file's own — stale by construction (PR2.4) — `voice_mute` / `mindwave_hidden` / `mindwave_color`,
   * so a muted voice went on sounding muted while the toggle said otherwise: any schedule reload wiped
   * the optimistic in-memory overlay that was the only thing making the state visible.
   *
   * `aVoiceStateSourcePath` names WHOSE project owns the voice state. It differs from `aFilePath` for
   * exactly one caller — validateGnauralCandidate hands Gnaural a throwaway probe copy, and keying the
   * section on that path would find-or-CREATE a project folder per keystroke. The candidate is the
   * real file's content, so the real file's project is the right owner.
   */
  const dumpGnauralSchedule = async (aFilePath: string, aVoiceStateSourcePath: string = aFilePath): Promise<Response> => {
    let child: Subprocess<"ignore", "pipe", "pipe">

    try {
      child = Bun.spawn([
        gnauralExePath,
        "--dump-schedule",
        aFilePath,
      ], {
        cwd: gnauralCwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to spawn Gnaural schedule dump process"
      return errorResponse(500, message)
    }

    let stdoutText: string
    let stderrText: string
    let exitCode: number

    try {
      [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : "Failed to read Gnaural schedule dump output"
      return errorResponse(500, message)
    }

    if (exitCode !== 0) {
      const errorMessage = stderrText.trim() || `Gnaural schedule dump failed with exit code ${exitCode}`
      return errorResponse(500, errorMessage)
    }

    if (stdoutText.trim() === "") {
      return errorResponse(500, "Gnaural schedule dump returned empty output")
    }

    const parsedDump = parseGnauralScheduleDump(stdoutText)
    if (!parsedDump.ok) {
      const stderrMessage = stderrText.trim()
      const stdoutPreview = stdoutText.trim().split(/\r?\n/u, 1)[0] ?? ""
      const diagnostic = stderrMessage || stdoutPreview

      return errorResponse(
        500,
        diagnostic === ""
          ? "Gnaural schedule dump returned invalid JSON output"
          : `Gnaural schedule dump returned invalid JSON output: ${diagnostic}`,
      )
    }

    return jsonResponse(applyVoiceStateToDump(parsedDump.value, await projectVoiceStateMap(aVoiceStateSourcePath)))
  }

  /**
   * track-editor TE5.1 (TE-D12): validate a CANDIDATE document by handing it to Gnaural.exe, without
   * touching the real file. The probe is written NEXT TO the original (same directory) because a
   * .gnaural may reference resources relative to itself, and it is removed whatever happens.
   *
   * A parse failure here is the USER's XML being wrong, so it answers 400 with Gnaural's own diagnostic
   * — unlike the read path above, where a failed dump means the stored file or the exe is broken (500).
   * On success the parsed schedule comes back: one round-trip validates the text and yields the voice.
   */
  /**
   * track-editor TE5.5 (owner 2026-07-31: «Добавь --validate-strict в gnaural»): the STRICT pass, run by
   * Gnaural itself. It reports what the lenient parser swallows — a stale <entrycount>, a non-numeric
   * attribute, a value out of the editor's range — as issues naming the voice and the entry INDEX. Lines
   * are the caller's business: the editor has the text and maps index to line.
   *
   * No schedule is loaded and no generator is run, so this is cheap enough to call while the user types.
   */
  const runGnauralStrictValidation = async (aFilePath: string): Promise<{
    readonly ok: boolean
    readonly issues: readonly unknown[]
    readonly error?: string
  }> => {
    let child: Subprocess<"ignore", "pipe", "pipe">
    try {
      child = Bun.spawn([gnauralExePath, "--validate-strict", aFilePath], {
        cwd: gnauralCwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
    } catch (error) {
      return { ok: false, issues: [], error: error instanceof Error ? error.message : "Failed to spawn Gnaural" }
    }

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    // Malformed XML: Gnaural's own message, with line and position — the client maps it to its block.
    if (exitCode !== 0) {
      return { ok: false, issues: [], error: stderrText.trim() || `Gnaural strict validation failed (${exitCode})` }
    }

    try {
      const parsed = JSON.parse(stdoutText) as { ok?: unknown; issues?: unknown }
      const issues = Array.isArray(parsed.issues) ? parsed.issues : []
      return { ok: parsed.ok === true, issues }
    } catch {
      return { ok: false, issues: [], error: "Gnaural strict validation returned invalid JSON" }
    }
  }

  const validateGnauralCandidate = async (
    aFilePath: string,
    aContent: string,
    aWithSchedule: boolean,
  ): Promise<Response> => {
    const probePath = join(dirname(aFilePath), `.${basename(aFilePath)}.probe-${randomUUID()}.gnaural`)
    // Gnaural reports the path as a file:/// URL with forward slashes — both spellings get rewritten.
    // A POSIX path brings the third slash itself.
    const probeUrl = `file://${probePath.startsWith("/") ? probePath : `/${probePath.split("\\").join("/")}`}`
    try {
      await Bun.write(probePath, aContent)

      // TE5.5: the strict pass FIRST — it is the cheaper of the two (no schedule, no generators) and it
      // is the one the editor asks for while typing. `withSchedule` separates the two uses: linting wants
      // issues only, accepting the text also wants the parsed voice.
      const strict = await runGnauralStrictValidation(probePath)
      if (strict.error !== undefined) {
        const text = strict.error.split(probePath).join(basename(aFilePath)).split(probeUrl).join(basename(aFilePath))
        return errorResponse(400, text.trim() === "" ? "Gnaural rejected the edited XML" : text)
      }
      if (!aWithSchedule || strict.issues.length > 0) {
        return jsonResponse({ issues: strict.issues })
      }

      // Волю проекта берём у НАСТОЯЩЕГО файла, а не у одноразовой копии-пробы: у копии проекта нет, и
      // ключ по её пути завёл бы новую папку проекта на каждую проверку набранного текста.
      const dumped = await dumpGnauralSchedule(probePath, aFilePath)
      if (dumped.status === 200) return jsonResponse({ issues: [], schedule: await dumped.json() })
      // Unwrap the read path's error envelope so the client shows Gnaural's own words, not a 500 body.
      const body = await dumped.json().catch(() => null) as { error?: unknown } | null
      const raw = typeof body?.error === "string" ? body.error : ""
      // Gnaural names the file it choked on, which here is our throwaway probe. The user pasted XML for
      // THEIR file, so say so — a dotfile with a uuid in it is noise they cannot act on.
      const message = raw.split(probePath).join(basename(aFilePath)).split(probeUrl).join(basename(aFilePath))
      return errorResponse(400, message.trim() === "" ? "Gnaural rejected the edited XML" : message)
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to validate the edited XML"
      return errorResponse(500, message)
    } finally {
      await unlink(probePath).catch(() => {
        // Ignore probe cleanup failures — a stray dotfile is better than a failed validation.
      })
    }
  }

  return { dumpGnauralSchedule, validateGnauralCandidate }
}
