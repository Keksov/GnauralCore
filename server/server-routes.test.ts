// ЗАМОК GAF2.1 (gnauralcore-audit-fixes, GAF-D5, GAF-D6) — ОТВЕТЫ ВСЕХ HTTP-РУЧЕК КОМПОНЕНТА.
//
// Написан и позеленел на коде ДО разбора `server-routes.ts` на таблицу и файлы по темам: разбор не меняет
// ни кода ответа, ни заголовков, ни тела. Каждая ручка проходит свою цепочку: чужой метод → негодный
// запрос → отказ доступа → нет файла или проекта → успех → сбой. Ответ сверяется целиком; изменчивое
// (время, хеши, временный каталог, id проекта) заменено именами.
//
// НАСТОЯЩИЕ — хранилище проектов, журнал версий, настройки, манифест кэша, чтение документа редактором, всё
// во временном каталоге. ПОДСТАВНЫЕ — то, что требует движка: сессия, рендер, сводка клипа, уровни, дамп,
// проверка кандидата, запись редактора; их вызовы записываются, и с какими аргументами ручка их зовёт —
// часть замка. Правила самих хранилищ стерегут их тесты, охранник loopback и сборку модуля —
// `server-module.test.ts`, срок ответа уровней — `solo-levels-deadline.test.ts`.
//
// Полнота: последний тест берёт маршруты из исходника и сверяет со списком ROUTES; каждая ручка ROUTES
// обязана отвечать на чужой метод 405.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AudioCacheManifest } from "./audio-cache-manifest"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import { createGnauralEditorStore, type GnauralEditorStore } from "./gnaural-editor-store"
import type { GnauralSession } from "./gnaural-session"
import { createGnauralSettingsStore } from "./gnaural-settings"
import { checkNewProjectDefaults } from "./noname-template"
import { createProjectStore, projectDirName, resolveProjectLogDir } from "./project-store"
import { RenderStoppedError } from "./render-pass"
import { revealCommand } from "./routes/projects"
import { createGnauralApiHandler } from "./server-routes"
import { createUiProfileStore } from "./ui-profile-store"
import { createUiViewSwitch } from "./ui-view-switch"
import { createVersionLogStore } from "./version-log-store"

/** Ручки компонента и их методы; `*` — любой хвост. */
const ROUTES: Readonly<Record<string, readonly string[]>> = {
  "analysis-memory": ["GET", "PUT"],
  "audio/cache": ["DELETE", "GET"],
  "audio/clip-summary": ["GET"],
  "audio/editor": ["GET"],
  "audio/editor/save": ["POST"],
  "audio/editor/validate": ["POST"],
  "audio/file": ["GET"],
  "audio/schedule": ["GET"],
  "audio/schedule/voice-state": ["POST"],
  "audio/solo-levels": ["GET"],
  "audio/voice-mute": ["POST"],
  "new-project-defaults": ["GET", "PUT"],
  "project-settings": ["GET", "PATCH"],
  "projects": ["DELETE", "GET"],
  "projects/copy": ["POST"],
  "projects/create-default": ["POST"],
  "projects/export": ["GET"],
  "projects/import": ["POST"],
  "projects/info": ["GET"],
  "projects/open": ["POST"],
  "projects/relink": ["POST"],
  "projects/rename": ["POST"],
  "projects/reset-default": ["POST"],
  "projects/reveal": ["POST"],
  "projects/section": ["GET", "POST"],
  "projects/shadow": ["GET", "POST"],
  "projects/undo-log": ["GET"],
  "projects/undo-log/*": ["POST"],
  "projects/undo-log/append": ["POST"],
  "projects/undo-log/branches": ["GET"],
  "projects/undo-log/clear": ["POST"],
  "projects/undo-log/delete-branch": ["POST"],
  "projects/undo-log/refs": ["POST"],
  "ui-diag": ["GET", "POST", "PUT"],
  "ui-profiles": ["DELETE", "GET"],
  "ui-profiles/default": ["DELETE", "GET", "POST"],
  "ui-profiles/file": ["GET"],
  "ui-profiles/rename": ["POST"],
  "ui-profiles/save": ["POST"],
  "ui-profiles/switch": ["GET", "POST"],
  "ui-profiles/switch/give-back": ["POST"],
  "ui-profiles/switch/resume": ["POST"],
  "ui-profiles/switch/settle": ["POST"],
}

// ── Каталоги и зависимости ──────────────────────────────────────────────────────────────────────

const root = mkdtempSync(join(tmpdir(), "gaf21-routes-"))
const runtimeDir = join(root, "runtime")
const filesDir = join(root, "files")
const dataRoot = join(root, "data")
const cacheDir = join(root, "cache")
const diagDir = join(root, "diag")
const settingsFile = join(runtimeDir, "var", "gnaural-settings.json")
for (const dir of [runtimeDir, filesDir, dataRoot, cacheDir, diagDir, join(root, "outside"), join(filesDir, "other-root")]) mkdirSync(dir, { recursive: true })

const doc = (aTitle: string): string =>
  `<?xml version="1.0"?>\n<schedule>\n<title>${aTitle}</title>\n<voicecount>0</voicecount>\n</schedule>\n`
const file = (aName: string): string => join(filesDir, aName)
writeFileSync(file("a.gnaural"), doc("a"))
writeFileSync(file("b.gnaural"), doc("b"))
writeFileSync(file("clip.wav"), "RIFF")
writeFileSync(join(root, "outside", "x.gnaural"), doc("x"))
const outside = join(root, "outside", "x.gnaural")

/** Вызовы подставных служб, по порядку. */
const calls: string[] = []
/** Сбой, который отдаст ближайший вызов названной службы. */
const failures = new Map<string, unknown>()
const called = (aName: string, ...aArgs: readonly unknown[]): void => {
  calls.push(`${aName}(${aArgs.map((aArg) => tidy(JSON.stringify(aArg) ?? "undefined")).join(", ")})`)
  if (!failures.has(aName)) return
  const failure = failures.get(aName)
  failures.delete(aName)
  throw failure
}

const settings = createGnauralSettingsStore({ runtimeDir, checkNewProjectDefaults })
settings.write({ userDataRoot: dataRoot, newProjectDefaults: null })
const versionLogStore = createVersionLogStore()
const realProjects = createProjectStore({ resolveUserDataRoot: () => settings.getProjectSettings().userDataRoot, versionLog: versionLogStore })
/** Настоящее хранилище; метод, названный в `failures` (`<имя>.<метод>`), один раз отказывает. */
const breakable = <T extends object>(aName: string, aStore: T): T => new Proxy(aStore, {
  get: (aTarget, aMember) => {
    const member = Reflect.get(aTarget, aMember) as unknown
    if (typeof member !== "function") return member
    return (...aArgs: unknown[]): unknown => {
      const key = `${aName}.${String(aMember)}`
      if (failures.has(key)) {
        const failure = failures.get(key)
        failures.delete(key)
        throw failure
      }
      return (member as (...a: unknown[]) => unknown).apply(aTarget, aArgs)
    }
  },
})

const sessionState = { transportState: "idle", filePath: null as string | null, voices: null as { id: number }[] | null }
const gnauralSession = {
  getStatus: () => ({ transportState: sessionState.transportState, filePath: sessionState.filePath }),
  getLoadedSchedule: () => (sessionState.voices === null ? null : { voices: sessionState.voices }),
  setVoiceMute: (aIndex: number, aMuted: boolean) => called("session.setVoiceMute", aIndex, aMuted),
} as unknown as GnauralSession

const realEditor = createGnauralEditorStore(runtimeDir)
const gnauralEditorStore = {
  loadDocument: (aPath: string, aRoots: readonly string[]) => realEditor.loadDocument(aPath, aRoots),
  saveDocument: async (aRequest: unknown, aRoots: unknown) => {
    called("editor.save", aRequest, aRoots)
    return { filePath: file("a.gnaural"), saved: true }
  },
  patchVoiceState: async (aPatch: { path: string }, aRoots: unknown) => {
    called("editor.patchVoiceState", aPatch, aRoots)
    return { filePath: aPatch.path, voiceIndex: 4, changed: true }
  },
  patchVoiceStates: async (aPatches: readonly { path: string; voiceId: number }[], aRoots: unknown) => {
    called("editor.patchVoiceStates", aPatches, aRoots)
    return { filePath: aPatches[0]!.path, items: aPatches.map((aPatch) => ({ voiceId: aPatch.voiceId, voiceIndex: aPatch.voiceId + 10, changed: true })) }
  },
} as unknown as GnauralEditorStore

const audioCacheManifest = new AudioCacheManifest(join(cacheDir, "manifest.json"), [cacheDir])
const accessRoots = [filesDir]

const handle = createGnauralApiHandler({
  gnauralSession,
  gnauralSettings: breakable("settings", settings),
  gnauralEditorStore,
  projectStore: breakable("projects", realProjects),
  versionLogStore: breakable("log", versionLogStore),
  uiProfiles: createUiProfileStore({ resolveUserDataRoot: () => settings.getProjectSettings().userDataRoot }),
  uiViewSwitch: createUiViewSwitch({ resolveUserDataRoot: () => settings.getProjectSettings().userDataRoot, projectStore: realProjects }),
  audioCacheManifest: breakable("cache", audioCacheManifest),
  writeFenceRoot: root,
  resolveDefaultUserDataRoot: () => root,
  resolveEffectiveUserDataRoot: () => settings.getProjectSettings().userDataRoot,
  rememberNewProjectDefaults: (aValue) => {
    const checked = checkNewProjectDefaults(aValue)
    if (checked.ok) settings.updateNewProjectDefaults(checked.defaults)
    return checked
  },
  resolveUndoLogDir: async (aProjectId) => {
    if (failures.delete("logDir")) return null
    const info = await realProjects.getProject(aProjectId)
    return info === null ? null : resolveProjectLogDir(info.dir)
  },
  getAudioAccessRoots: async () => {
    if (failures.has("roots")) called("roots")
    return accessRoots
  },
  journalSrvDiag: (aWhat, aFields) => {
    const { ms: _ms, ...fields } = aFields
    calls.push(`journal ${aWhat} ${JSON.stringify(fields)}`)
  },
  createAudioFileResponse: async (aPath, aKind, aFormat, aSingleLoop, aSignal) => {
    called("render.file", aPath, aKind, aFormat, aSingleLoop ?? "нет", aSignal instanceof AbortSignal)
    return new Response("bytes", { headers: { "content-type": "audio/wav", "x-render": "1" } })
  },
  clipSummary: {
    get: async (aPath: string) => {
      called("clip.get", aPath)
      return { ok: true, durationSec: 1 }
    },
  } as never,
  soloLevels: {
    get: async (aPath: string, aSolo: readonly number[]) => {
      called("solo.get", aPath, aSolo)
      return { ok: true, solo: aSolo }
    },
  } as never,
  dumpGnauralSchedule: async (aPath) => {
    called("dump", aPath)
    return Response.json({ dump: true })
  },
  validateGnauralCandidate: async (aPath, aContent, aWithSchedule) => {
    called("validate", aPath, aContent, aWithSchedule)
    return Response.json({ valid: true })
  },
  beforeProjectRename: async (aOldPath) => called("beforeRename", aOldPath),
})

// ── Запись ответа ───────────────────────────────────────────────────────────────────────────────

const escaped = (aText: string): string => JSON.stringify(aText).slice(1, -1)
/** Временный каталог и id проектов (в них хеш пути) — именами. */
const tidy = (aText: string): string => aText
  .replaceAll(escaped(escaped(root)), "<корень>").replaceAll(escaped(root), "<корень>").replaceAll(root, "<корень>").replaceAll(escaped(tmpdir()), "<temp>").replaceAll("\\\\", "/")
  .replace(/\(JSON Parse error[^)]*\)/gu, "(<разбор>)")
  .replace(/\b(a|b|a-copy|a-new|noname|x|moved)-[0-9a-f]{8}\b/gu, "<id $1>")
const VOLATILE = new Set(["createdAt", "updatedAt", "mtimeMs", "hash", "sourceHash", "currentHash", "savedAtMs", "exportedAt", "modifiedAtMs", "projectBytes", "undoJournalBytes"])
const body = (aText: string): string => {
  let parsed: unknown
  try {
    parsed = JSON.parse(aText)
  } catch {
    return aText
  }
  const compact = JSON.stringify(parsed)
  const form = compact === aText ? "" : aText === `${JSON.stringify(parsed, null, 2)}\n` ? "(с отступами) " : "(иная форма) "
  return form + tidy(JSON.stringify(parsed, (aKey, aValue: unknown) => (VOLATILE.has(aKey) && aValue !== null ? `<${aKey}>` : aValue)))
}
/** `код тело`; заголовки — только если они не обычные для JSON-ответа. */
async function answer(aMethod: string, aPath: string, aBody?: unknown): Promise<string> {
  const init: RequestInit = { method: aMethod }
  if (aBody !== undefined) init.body = typeof aBody === "string" ? aBody : JSON.stringify(aBody)
  let response: Response | null
  try {
    response = await handle(new Request(`http://127.0.0.1:3391${aPath}`, init))
  } catch (error) {
    return `исключение: ${tidy(String(error))}`
  }
  if (response === null) return "null"
  const headers = [...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).sort().join("; ")
  const usual = headers === "cache-control: no-store; content-type: application/json; charset=utf-8"
  return `${response.status}${usual ? "" : ` [${tidy(headers)}]`} ${body(await response.text())}`.trimEnd()
}

type Step = readonly [aMethod: string, aPath: string, aBody: unknown, aExpected: string] | (() => void)
async function run(aSteps: readonly Step[]): Promise<void> {
  const actual: string[] = []
  const expected: string[] = []
  for (const step of aSteps) {
    if (typeof step === "function") {
      step()
      continue
    }
    const [method, path, requestBody, wanted] = step
    const title = `${method} ${tidy(decodeURIComponent(path))}${requestBody === undefined ? "" : ` ${tidy(typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody))}`} → `
    actual.push(title + await answer(method, path, requestBody))
    expected.push(title + wanted)
  }
  expect(actual).toEqual(expected)
}
const fail = (aName: string, aFailure: unknown) => (): void => void failures.set(aName, aFailure)
const callsSince = (aFrom: number): string[] => calls.slice(aFrom)

const q = encodeURIComponent
const A = file("a.gnaural")
const B = file("b.gnaural")
/** Id проектов известны только после открытия: их хвост — хеш пути. */
const ids = { a: "", b: "" }
const originalSpawn = Bun.spawn
const originalLog = console.log
const DEFAULTS = { durationSec: 60, baseFreq: 200, beatFreq: 10, volL: 0.5, volR: 0.5, voiceTypeIndex: 0 }

beforeAll(async () => {
  configureDiagnosticsDir(diagDir)
  console.log = () => { /* уборка рабочих копий говорит о себе */ }
  ids.a = (await realProjects.openProject(A)).id
  ids.b = (await realProjects.openProject(B)).id
})

afterAll(() => {
  Bun.spawn = originalSpawn
  console.log = originalLog
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

// ── Настройки ───────────────────────────────────────────────────────────────────────────────────

describe("GAF2.1: настройки", () => {
  test("project-settings", async () => {
    const other = join(filesDir, "other-root")
    await run([
      ["GET", "/api/project-settings", undefined, "200 {\"userDataRoot\":\"<корень>/data\",\"effectiveUserDataRoot\":\"<корень>/data\"}"],
      ["POST", "/api/project-settings", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["PATCH", "/api/project-settings", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["PATCH", "/api/project-settings", {}, "400 {\"error\":\"userDataRoot must be provided as a string\"}"],
      ["PATCH", "/api/project-settings", { userDataRoot: join(root, "absent") }, "400 {\"error\":\"userDataRoot must point to an existing directory\"}"],
      ["PATCH", "/api/project-settings", { userDataRoot: tmpdir() }, "403 {\"error\":\"userDataRoot is outside the sandbox write fence (HK_WRITE_FENCE): <temp>\"}"],
      ["PATCH", "/api/project-settings", { userDataRoot: ` ${other} `, migrate: true }, "200 {\"userDataRoot\":\"<корень>/files/other-root\",\"effectiveUserDataRoot\":\"<корень>/files/other-root\",\"migrated\":{\"copied\":2,\"skipped\":0}}"],
      ["PATCH", "/api/project-settings", { userDataRoot: dataRoot }, "200 {\"userDataRoot\":\"<корень>/data\",\"effectiveUserDataRoot\":\"<корень>/data\"}"],
    ])
  })

  test("ui-profiles; перенос корня данных берёт их с собой", async () => {
    const other = join(filesDir, "profiles-root")
    mkdirSync(other)
    const profile = { name: "Дом", savedAt: "2027-01-02T10:00:00.000Z", values: { "gtrack-base-scale": "log", "follow-viewport": 5 } }
    await run([
      ["GET", "/api/ui-profiles", undefined, "200 {\"profiles\":[],\"default\":\"none\",\"defaultIsOwn\":false}"],
      ["GET", "/api/ui-profiles/default", undefined, "200 {\"state\":\"none\"}"],
      ["POST", "/api/ui-profiles/default", {}, "400 {\"error\":\"profile must have a name, savedAt and values\"}"],
      ["POST", "/api/ui-profiles/default", { profile }, "404 {\"error\":\"This host has no default profile\"}"],
      ["DELETE", "/api/ui-profiles/default", undefined, "404 {\"error\":\"There is no default profile of one's own\"}"],
      ["GET", "/api/ui-profiles/save", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/ui-profiles/save", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/ui-profiles/save", { profile: { name: "Дом" } }, "400 {\"error\":\"profile must have a name, savedAt and values\"}"],
      ["POST", "/api/ui-profiles/save", { profile }, "200 {\"profile\":{\"name\":\"Дом\",\"savedAt\":\"2027-01-02T10:00:00.000Z\",\"values\":{\"gtrack-base-scale\":\"log\"}}}"],
      ["POST", "/api/ui-profiles/save", { profile }, "409 {\"error\":\"A profile with this name already exists: Дом\"}"],
      ["GET", "/api/ui-profiles/file", undefined, "400 {\"error\":\"name is required\"}"],
      ["GET", "/api/ui-profiles/file?name=x", undefined, "404 {\"error\":\"No such profile: x\"}"],
      ["POST", "/api/ui-profiles/rename", { name: "Дом" }, "400 {\"error\":\"name and newName must be provided as strings\"}"],
      ["POST", "/api/ui-profiles/rename", { name: "Дом", newName: "Студия" }, "200 {\"profile\":{\"name\":\"Студия\",\"savedAt\":\"2027-01-02T10:00:00.000Z\",\"values\":{\"gtrack-base-scale\":\"log\"}}}"],
      ["PATCH", "/api/project-settings", { userDataRoot: other, migrate: true }, "200 {\"userDataRoot\":\"<корень>/files/profiles-root\",\"effectiveUserDataRoot\":\"<корень>/files/profiles-root\",\"migrated\":{\"copied\":2,\"skipped\":0}}"],
      ["GET", "/api/ui-profiles", undefined, "200 {\"profiles\":[{\"name\":\"Студия\",\"savedAt\":\"2027-01-02T10:00:00.000Z\",\"problem\":null}],\"default\":\"none\",\"defaultIsOwn\":false}"],
      ["DELETE", `/api/ui-profiles?name=${encodeURIComponent("Студия")}`, undefined, "204 []"],
      ["GET", "/api/ui-profiles", undefined, "200 {\"profiles\":[],\"default\":\"none\",\"defaultIsOwn\":false}"],
      ["PATCH", "/api/project-settings", { userDataRoot: dataRoot }, "200 {\"userDataRoot\":\"<корень>/data\",\"effectiveUserDataRoot\":\"<корень>/data\"}"],
    ])
  })

  test("ui-profiles/switch: применение вида и возврат (сама операция — ui-view-switch.test.ts)", async () => {
    const body = { scope: "none", target: { name: "Дом", values: { "follow-viewport": "off" } }, previous: {} }
    const nothing = "404 {\"error\":\"There is no previous view to go back to\"}"
    await run([
      ["GET", "/api/ui-profiles/switch", undefined, "200 {\"state\":\"none\"}"],
      ["POST", "/api/ui-profiles/switch/resume", undefined, nothing],
      ["POST", "/api/ui-profiles/switch/give-back", undefined, nothing],
      ["POST", "/api/ui-profiles/switch", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/ui-profiles/switch", { ...body, scope: "project" }, "400 {\"error\":\"scope, target and previous are required\"}"],
      ["POST", "/api/ui-profiles/switch/settle", { outcome: "done", takenAt: "x" }, "400 {\"error\":\"outcome must be applied or returned\"}"],
    ])
    const post = async (aPath: string, aBody?: unknown): Promise<{ status: number; body: string }> => {
      const url = `http://127.0.0.1:3391/api/ui-profiles/${aPath}`
      const response = await handle(new Request(url, { method: "POST", body: JSON.stringify(aBody) }))
      return { status: response!.status, body: await response!.text() }
    }
    const begun = await post("switch", body)
    const { takenAt, skipped } = JSON.parse(begun.body) as { takenAt: string; skipped: number }
    expect({ status: begun.status, skipped }).toEqual({ status: 200, skipped: 0 })
    expect((await post("switch", body)).status).toBe(409)
    expect(await post("switch/resume")).toEqual({ status: 200, body: begun.body })
    expect(await post("switch/give-back")).toEqual({ status: 200, body: begun.body })
    expect(await post("switch/settle", { outcome: "returned", takenAt })).toEqual({ status: 204, body: "" })
    await run([["GET", "/api/ui-profiles/switch", undefined, "200 {\"state\":\"none\"}"]])
  })

  test("new-project-defaults", async () => {
    await run([
      ["GET", "/api/new-project-defaults", undefined, "200 {\"defaults\":null}"],
      ["POST", "/api/new-project-defaults", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["PUT", "/api/new-project-defaults", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["PUT", "/api/new-project-defaults", [], "400 {\"error\":\"new-project defaults: a `defaults` object is required (the client's Settings own them, NP-D16)\"}"],
      ["PUT", "/api/new-project-defaults", { defaults: { ...DEFAULTS, volL: 2 } }, "400 {\"error\":\"new-project defaults: volL must be within [0, 1]\"}"],
      ["PUT", "/api/new-project-defaults", { defaults: DEFAULTS }, "200 {\"defaults\":{\"durationSec\":60,\"baseFreq\":200,\"beatFreq\":10,\"volL\":0.5,\"volR\":0.5,\"voiceTypeIndex\":0}}"],
      ["GET", "/api/new-project-defaults/", undefined, "200 {\"defaults\":{\"durationSec\":60,\"baseFreq\":200,\"beatFreq\":10,\"volL\":0.5,\"volR\":0.5,\"voiceTypeIndex\":0}}"],
    ])
  })

  test("analysis-memory", async () => {
    await run([
      ["GET", "/api/analysis-memory", undefined, "200 {\"analysisMemory\":{\"keepClosedShown\":false,\"budgetGb\":3}}"],
      ["POST", "/api/analysis-memory", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["PUT", "/api/analysis-memory", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["PUT", "/api/analysis-memory", {}, "400 {\"error\":\"analysis memory: settings must be an object\"}"],
      ["PUT", "/api/analysis-memory", { analysisMemory: { keepClosedShown: true, budgetGb: 4 } }, "200 {\"analysisMemory\":{\"keepClosedShown\":true,\"budgetGb\":4}}"],
    ])
  })

  test("сбой, не похожий на отказ настроек: чтение — 500, запись — 400; безымянный — своим текстом", async () => {
    const analysisMemory = { keepClosedShown: false, budgetGb: 3 }
    await run([
      fail("settings.getProjectSettings", new Error("read died")),
      ["GET", "/api/project-settings", undefined, "500 {\"error\":\"read died\"}"],
      fail("settings.getProjectSettings", "не ошибка"),
      ["GET", "/api/project-settings", undefined, "500 {\"error\":\"Project settings are unavailable\"}"],
      fail("settings.updateUserDataRoot", new Error("write died")),
      ["PATCH", "/api/project-settings", { userDataRoot: dataRoot }, "400 {\"error\":\"write died\"}"],
      fail("settings.updateUserDataRoot", "не ошибка"),
      ["PATCH", "/api/project-settings", { userDataRoot: dataRoot }, "400 {\"error\":\"Invalid project settings payload\"}"],
      fail("settings.getNewProjectDefaults", new Error("read died")),
      ["GET", "/api/new-project-defaults", undefined, "500 {\"error\":\"read died\"}"],
      fail("settings.getNewProjectDefaults", "не ошибка"),
      ["GET", "/api/new-project-defaults", undefined, "500 {\"error\":\"New-project defaults are unavailable\"}"],
      fail("settings.getNewProjectDefaults", new Error("read died")),
      ["PUT", "/api/new-project-defaults", { defaults: DEFAULTS }, "400 {\"error\":\"read died\"}"],
      fail("settings.getNewProjectDefaults", "не ошибка"),
      ["PUT", "/api/new-project-defaults", { defaults: DEFAULTS }, "400 {\"error\":\"Invalid new-project defaults payload\"}"],
      // У analysis-memory и чтение отвечает 400 — так было всегда.
      fail("settings.getAnalysisMemory", new Error("read died")),
      ["GET", "/api/analysis-memory", undefined, "400 {\"error\":\"read died\"}"],
      fail("settings.updateAnalysisMemory", "не ошибка"),
      ["PUT", "/api/analysis-memory", { analysisMemory }, "400 {\"error\":\"Invalid analysis-memory payload\"}"],
    ])
  })

  test("файл настроек испорчен: каждая ручка называет его своим кодом, а не винит запрос", async () => {
    const good = readFileSync(settingsFile, "utf8")
    await run([
      () => writeFileSync(settingsFile, "{broken"),
      ["GET", "/api/project-settings", undefined, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      ["PATCH", "/api/project-settings", { userDataRoot: dataRoot }, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      ["GET", "/api/new-project-defaults", undefined, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      ["PUT", "/api/new-project-defaults", { defaults: DEFAULTS }, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      ["GET", "/api/analysis-memory", undefined, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      ["GET", "/api/projects", undefined, "500 {\"error\":\"Gnaural settings file <корень>/runtime/var/gnaural-settings.json is not valid JSON (<разбор>). The server does not fall back to the defaults (that would silently switch the user-data root); fix the file or move it aside.\"}"],
      () => writeFileSync(settingsFile, good),
      ["GET", "/api/analysis-memory", undefined, "200 {\"analysisMemory\":{\"keepClosedShown\":true,\"budgetGb\":4}}"],
    ])
  })
})

// ── Проекты ─────────────────────────────────────────────────────────────────────────────────────

describe("GAF2.1: проекты", () => {
  test("список, сведения, открытие", async () => {
    await run([
      ["PUT", "/api/projects", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects", undefined, "200 {\"projects\":[{\"id\":\"<id b>\",\"dir\":\"<корень>/data/projects/<id b>\",\"source\":{\"path\":\"<корень>/files/b.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"},{\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}]}"],
      fail("projects.listProjects", new Error("disk is gone")),
      ["GET", "/api/projects", undefined, "500 {\"error\":\"disk is gone\"}"],
      fail("projects.listProjects", "не ошибка"),
      ["GET", "/api/projects", undefined, "500 {\"error\":\"Project request failed\"}"],
      ["DELETE", "/api/projects", undefined, "400 {\"error\":\"Invalid project id\"}"],
      ["DELETE", "/api/projects?id=nope-0123abcd", undefined, "404 {\"error\":\"Project not found\"}"],
      ["POST", "/api/projects/info", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects/info", undefined, "400 {\"error\":\"Invalid project id\"}"],
      ["GET", "/api/projects/info?id=nope-0123abcd", undefined, "404 {\"error\":\"Project not found\"}"],
      ["GET", `/api/projects/info?id=${ids.a}`, undefined, "200 {\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
      fail("projects.getProject", new Error("disk is gone")),
      ["GET", `/api/projects/info?id=${ids.a}`, undefined, "500 {\"error\":\"disk is gone\"}"],
      ["GET", "/api/projects/open", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/projects/open", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/projects/open", { path: 1 }, "400 {\"error\":\"path must be provided as a string\"}"],
      ["POST", "/api/projects/open", { path: file("absent.gnaural") }, "404 {\"error\":\"Source file not found\"}"],
      ["POST", "/api/projects/open", { path: A }, "200 {\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
      ["POST", "//api/projects//open/", { path: A }, "200 {\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
    ])
  })

  test("секции", async () => {
    await run([
      ["DELETE", "/api/projects/section", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects/section", undefined, "400 {\"error\":\"Invalid section name\"}"],
      ["GET", `/api/projects/section?id=${ids.a}`, undefined, "400 {\"error\":\"Invalid section name\"}"],
      ["GET", `/api/projects/section?id=${ids.a}&name=waveform`, undefined, "200 {\"id\":\"<id a>\",\"name\":\"waveform\",\"value\":null}"],
      ["POST", "/api/projects/section", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/projects/section", { id: ids.a }, "400 {\"error\":\"id and name must be provided as strings\"}"],
      ["POST", "/api/projects/section", { id: "nope-0123abcd", name: "waveform", value: 1 }, "404 {\"error\":\"Project not found\"}"],
      ["POST", "/api/projects/section", { id: ids.a, name: "1bad", value: 1 }, "400 {\"error\":\"Invalid section name\"}"],
      ["POST", "/api/projects/section", { id: ids.a, name: "waveform", value: { mode: "both" } }, "200 {\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[\"waveform\"],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
      ["GET", `/api/projects/section?id=${ids.a}&name=waveform`, undefined, "200 {\"id\":\"<id a>\",\"name\":\"waveform\",\"value\":{\"mode\":\"both\"}}"],
      ["POST", "/api/projects/section", { id: ids.a, name: "waveform" }, "200 {\"id\":\"<id a>\",\"dir\":\"<корень>/data/projects/<id a>\",\"source\":{\"path\":\"<корень>/files/a.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
      ["GET", `/api/projects/section?id=${ids.a}&name=waveform`, undefined, "200 {\"id\":\"<id a>\",\"name\":\"waveform\",\"value\":null}"],
    ])
  })

  test("тень расписания", async () => {
    await run([
      ["DELETE", "/api/projects/shadow", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects/shadow?id=nope-0123abcd", undefined, "404 {\"error\":\"Unknown project\"}"],
      ["GET", `/api/projects/shadow?id=${ids.a}`, undefined, "200 {\"id\":\"<id a>\",\"shadow\":null,\"currentHash\":\"<currentHash>\",\"currentBytes\":89,\"matchesSource\":false}"],
      ["POST", "/api/projects/shadow", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/projects/shadow", {}, "400 {\"error\":\"id must be provided as a string\"}"],
      ["POST", "/api/projects/shadow", { id: "nope-0123abcd" }, "404 {\"error\":\"Unknown project\"}"],
      ["POST", "/api/projects/shadow", { id: ids.a, schedule: { voices: [] } }, "200 {\"id\":\"<id a>\",\"sourceHash\":\"<sourceHash>\"}"],
      ["GET", `/api/projects/shadow?id=${ids.a}`, undefined, "200 {\"id\":\"<id a>\",\"shadow\":{\"sourceHash\":\"<sourceHash>\",\"savedAtMs\":\"<savedAtMs>\",\"schedule\":{\"voices\":[]}},\"currentHash\":\"<currentHash>\",\"currentBytes\":89,\"matchesSource\":true}"],
      ["POST", "/api/projects/shadow", { id: ids.a, schedule: null }, "200 {\"id\":\"<id a>\",\"sourceHash\":null}"],
      ["GET", `/api/projects/shadow?id=${ids.a}`, undefined, "200 {\"id\":\"<id a>\",\"shadow\":null,\"currentHash\":\"<currentHash>\",\"currentBytes\":89,\"matchesSource\":false}"],
      fail("projects.getProject", new Error("disk is gone")),
      ["GET", `/api/projects/shadow?id=${ids.a}`, undefined, "500 {\"error\":\"disk is gone\"}"],
      fail("projects.getProject", new Error("disk is gone")),
      ["POST", "/api/projects/shadow", { id: ids.a }, "500 {\"error\":\"disk is gone\"}"],
    ])
  })

  test("проект по умолчанию: создать, очистить; умолчания запоминаются", async () => {
    await run([
      ["GET", "/api/projects/create-default", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects/reset-default", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/projects/create-default", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/projects/create-default", {}, "400 {\"error\":\"new-project defaults: a `defaults` object is required (the client's Settings own them, NP-D16)\"}"],
      ["POST", "/api/projects/reset-default", [], "400 {\"error\":\"new-project defaults: a `defaults` object is required (the client's Settings own them, NP-D16)\"}"],
      ["POST", "/api/projects/create-default", { defaults: { ...DEFAULTS, durationSec: 90 } }, "200 {\"path\":\"<корень>/data/documents/noname.gnaural\",\"project\":{\"id\":\"<id noname>\",\"dir\":\"<корень>/data/projects/<id noname>\",\"source\":{\"path\":\"<корень>/data/documents/noname.gnaural\",\"sizeBytes\":698,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"},\"created\":true}"],
      ["GET", "/api/new-project-defaults", undefined, "200 {\"defaults\":{\"durationSec\":90,\"baseFreq\":200,\"beatFreq\":10,\"volL\":0.5,\"volR\":0.5,\"voiceTypeIndex\":0}}"],
      ["POST", "/api/projects/create-default", { defaults: DEFAULTS }, "200 {\"path\":\"<корень>/data/documents/noname.gnaural\",\"project\":{\"id\":\"<id noname>\",\"dir\":\"<корень>/data/projects/<id noname>\",\"source\":{\"path\":\"<корень>/data/documents/noname.gnaural\",\"sizeBytes\":698,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"},\"created\":false}"],
      ["POST", "/api/projects/reset-default", { defaults: DEFAULTS }, "200 {\"path\":\"<корень>/data/documents/noname.gnaural\",\"project\":{\"id\":\"<id noname>\",\"dir\":\"<корень>/data/projects/<id noname>\",\"source\":{\"path\":\"<корень>/data/documents/noname.gnaural\",\"sizeBytes\":698,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}}"],
      ["GET", "/api/new-project-defaults", undefined, "200 {\"defaults\":{\"durationSec\":60,\"baseFreq\":200,\"beatFreq\":10,\"volL\":0.5,\"volR\":0.5,\"voiceTypeIndex\":0}}"],
    ])
  })

  test("перепривязка, копия, переименование, показ папки", async () => {
    const from = calls.length
    const spawned: string[] = []
    ;(Bun as { spawn: unknown }).spawn = (aCommand: readonly string[]) => {
      spawned.push(tidy(aCommand.join(" ")))
      return {}
    }
    try {
      await run([
        ["GET", "/api/projects/copy", undefined, "405 {\"error\":\"Method not allowed\"}"],
        ["POST", "/api/projects/copy", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
        ["POST", "/api/projects/copy", { id: ids.a }, "400 {\"error\":\"id and targetPath must be provided as strings\"}"],
        ["POST", "/api/projects/copy", { id: "nope-0123abcd", targetPath: file("a-copy.gnaural") }, "404 {\"error\":\"Project not found\"}"],
        ["POST", "/api/projects/copy", { id: ids.a, targetPath: B }, "409 {\"error\":\"Cannot save a copy: a file already exists at <корень>/files/b.gnaural\"}"],
        ["POST", "/api/projects/copy", { id: ids.a, targetPath: file("a-copy.gnaural") }, "200 {\"path\":\"<корень>/files/a-copy.gnaural\",\"project\":{\"id\":\"<id a-copy>\",\"dir\":\"<корень>/data/projects/<id a-copy>\",\"source\":{\"path\":\"<корень>/files/a-copy.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}}"],
        ["GET", "/api/projects/relink", undefined, "405 {\"error\":\"Method not allowed\"}"],
        ["POST", "/api/projects/relink", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
        ["POST", "/api/projects/relink", { id: ids.b }, "400 {\"error\":\"id and path must be provided as strings\"}"],
        ["POST", "/api/projects/relink", { id: "nope-0123abcd", path: B }, "404 {\"error\":\"Project not found\"}"],
        ["POST", "/api/projects/relink", { id: ids.b, path: B }, "200 {\"id\":\"<id b>\",\"dir\":\"<корень>/data/projects/<id b>\",\"source\":{\"path\":\"<корень>/files/b.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
        ["GET", "/api/projects/rename", undefined, "405 {\"error\":\"Method not allowed\"}"],
        ["POST", "/api/projects/rename", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
        ["POST", "/api/projects/rename", { id: ids.a }, "400 {\"error\":\"id and newName must be provided as strings\"}"],
        ["POST", "/api/projects/rename", { id: "nope-0123abcd", newName: "a-new.gnaural" }, "404 {\"error\":\"Project not found\"}"],
        ["GET", "/api/projects/reveal", undefined, "405 {\"error\":\"Method not allowed\"}"],
        ["POST", "/api/projects/reveal", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
        ["POST", "/api/projects/reveal", {}, "400 {\"error\":\"id must be provided as a string\"}"],
        ["POST", "/api/projects/reveal", { id: "nope-0123abcd" }, "404 {\"error\":\"Project not found\"}"],
        ["POST", "/api/projects/reveal", { id: ids.a }, "204 []"],
      ])
      const copyId = (await realProjects.openProject(file("a-copy.gnaural"))).id
      const newId = projectDirName(file("a-new.gnaural"))
      await run([
        ["POST", "/api/projects/rename", { id: copyId, newName: "a-new.gnaural" }, "200 {\"path\":\"<корень>/files/a-new.gnaural\",\"project\":{\"id\":\"<id a-new>\",\"dir\":\"<корень>/data/projects/<id a-new>\",\"source\":{\"path\":\"<корень>/files/a-new.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}}"],
        ["DELETE", `/api/projects?id=${newId}`, undefined, "204 []"],
        ["GET", `/api/projects/info?id=${newId}`, undefined, "404 {\"error\":\"Project not found\"}"],
      ])
    } finally {
      Bun.spawn = originalSpawn
    }
    expect(callsSince(from)).toEqual(["beforeRename(\"<корень>/files/a-copy.gnaural\")"])
    expect(existsSync(file("a-new.gnaural"))).toBe(true)
    expect(spawned).toEqual([tidy(revealCommand(process.platform, (await realProjects.getProject(ids.a))!.dir).join(" "))])
  })

  test("выгрузка и загрузка", async () => {
    const bundle = JSON.parse(JSON.stringify(await realProjects.exportProject(ids.b))) as unknown
    await run([
      ["POST", "/api/projects/export", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/projects/export?id=nope-0123abcd", undefined, "404 {\"error\":\"Project not found\"}"],
      ["GET", `/api/projects/export?id=${ids.b}`, undefined, "200 [cache-control: no-store; content-disposition: attachment; filename=\"<id b>.scpexport.json\"; content-type: application/json; charset=utf-8] (с отступами) {\"schemaVersion\":1,\"kind\":\"SoundCoreProjectExport\",\"exportedAt\":\"<exportedAt>\",\"project\":{\"schemaVersion\":1,\"kind\":\"SoundCoreProject\",\"source\":{\"path\":\"<корень>/files/b.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":{}},\"undoLog\":null}"],
      ["GET", "/api/projects/import", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/projects/import", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/projects/import", {}, "400 {\"error\":\"bundle must be provided\"}"],
      ["POST", "/api/projects/import", { bundle: {} }, "400 {\"error\":\"Not a SoundCoreProject export bundle\"}"],
      ["POST", "/api/projects/import", { bundle }, "409 {\"error\":\"A project for this source file already exists\"}"],
      ["POST", "/api/projects/import", { bundle, overwrite: true }, "200 {\"id\":\"<id b>\",\"dir\":\"<корень>/data/projects/<id b>\",\"source\":{\"path\":\"<корень>/files/b.gnaural\",\"sizeBytes\":89,\"modifiedAtMs\":\"<modifiedAtMs>\"},\"sourceStatus\":\"ok\",\"createdAt\":\"<createdAt>\",\"updatedAt\":\"<updatedAt>\",\"sections\":[],\"undoJournalBytes\":null,\"projectBytes\":\"<projectBytes>\"}"],
    ])
  })
})

// ── Журнал ──────────────────────────────────────────────────────────────────────────────────────

describe("GAF2.1: журнал версий", () => {
  const commit = (aCid: string, aParent: string | null) => ({ cid: aCid, parent: aParent, type: aParent === null ? "snapshot" : "delta", atMs: 1, payload: {} })
  const log = "/api/projects/undo-log"

  test("запись, указатели, чтение, ветки, удаление", async () => {
    const id = ids.a
    const from = calls.length
    await run([
      ["GET", `${log}/append`, undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", `${log}/append`, "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", `${log}/append`, {}, "400 {\"error\":\"id must be provided as a string\"}"],
      ["POST", `${log}/append`, { id: "nope-0123abcd" }, "404 {\"error\":\"Project not found\"}"],
      fail("logDir", null),
      ["POST", `${log}/append`, { id, commits: [] }, "400 {\"error\":\"Invalid log name\"}"],
      ["POST", `${log}/append`, { id }, "400 {\"error\":\"commits must be an array\"}"],
      ["POST", `${log}/append`, { id, commits: [{ cid: "" }] }, "400 {\"error\":\"Invalid commit shape\"}"],
      ["POST", `${log}/append`, { id, advanceMain: true, commits: [commit("c0", null), commit("c1", "c0")] }, "200 {\"id\":\"<id a>\",\"appended\":2,\"skipped\":0,\"rejectedFrom\":null,\"refs\":{\"main\":\"c1\",\"head\":null,\"tags\":{}}}"],
      ["POST", `${log}/append`, { id, commits: [commit("c1", "c0"), commit("side", "c0")] }, "200 {\"id\":\"<id a>\",\"appended\":1,\"skipped\":1,\"rejectedFrom\":null,\"refs\":{\"main\":\"c1\",\"head\":null,\"tags\":{}}}"],
      ["POST", `${log}/append`, { id, commits: [commit("lost", "nowhere")], gc: { maxCommits: 100, maxAgeMs: "нет" } }, "409 {\"id\":\"<id a>\",\"appended\":0,\"skipped\":0,\"rejectedFrom\":\"lost\",\"refs\":{\"main\":\"c1\",\"head\":null,\"tags\":{}}}"],
      ["GET", `${log}/refs`, undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", `${log}/refs`, { id, main: 1 }, "400 {\"error\":\"main must be a cid string or null\"}"],
      ["POST", `${log}/refs`, { id, head: 1 }, "400 {\"error\":\"head must be a cid string or null\"}"],
      ["POST", `${log}/refs`, { id, tags: [] }, "200 {\"id\":\"<id a>\",\"refs\":{\"main\":\"c1\",\"head\":null,\"tags\":{}}}"],
      ["POST", `${log}/refs`, { id, tags: { t: 1 } }, "400 {\"error\":\"tags must be an object of name -> cid|null\"}"],
      ["POST", `${log}/refs`, { id, head: "unknown" }, "404 {\"error\":\"Unknown commit: unknown\"}"],
      ["POST", `${log}/refs`, { id, head: "c0", tags: { keep: "c1" } }, "200 {\"id\":\"<id a>\",\"refs\":{\"main\":\"c1\",\"head\":\"c0\",\"tags\":{\"keep\":\"c1\"}}}"],
      ["POST", log, {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", log, undefined, "400 {\"error\":\"Invalid project id\"}"],
      fail("logDir", null),
      ["GET", `${log}?id=${id}`, undefined, "400 {\"error\":\"Invalid log name\"}"],
      ["GET", `${log}?id=${id}&limit=-1`, undefined, "400 {\"error\":\"limit must be a non-negative number\"}"],
      ["GET", `${log}?id=${id}&limit=x`, undefined, "400 {\"error\":\"limit must be a non-negative number\"}"],
      ["GET", `${log}?id=${id}&untilType=x`, undefined, "400 {\"error\":\"untilType must be snapshot, delta or meta\"}"],
      ["GET", `${log}?id=${id}`, undefined, "200 {\"id\":\"<id a>\",\"commits\":[{\"cid\":\"c1\",\"parent\":\"c0\",\"type\":\"delta\",\"atMs\":1,\"payload\":{},\"seq\":2},{\"cid\":\"c0\",\"parent\":null,\"type\":\"snapshot\",\"atMs\":1,\"payload\":{},\"seq\":1}],\"refs\":{\"main\":\"c1\",\"head\":\"c0\",\"tags\":{\"keep\":\"c1\"}},\"hasMore\":false}"],
      ["GET", `${log}?id=${id}&from=head&limit=5&untilType=snapshot`, undefined, "200 {\"id\":\"<id a>\",\"commits\":[{\"cid\":\"c0\",\"parent\":null,\"type\":\"snapshot\",\"atMs\":1,\"payload\":{},\"seq\":1}],\"refs\":{\"main\":\"c1\",\"head\":\"c0\",\"tags\":{\"keep\":\"c1\"}},\"hasMore\":false}"],
      ["GET", `${log}?id=${id}&limit=1`, undefined, "200 {\"id\":\"<id a>\",\"commits\":[{\"cid\":\"c1\",\"parent\":\"c0\",\"type\":\"delta\",\"atMs\":1,\"payload\":{},\"seq\":2}],\"refs\":{\"main\":\"c1\",\"head\":\"c0\",\"tags\":{\"keep\":\"c1\"}},\"hasMore\":true}"],
      ["POST", `${log}/branches`, {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", `${log}/branches`, undefined, "400 {\"error\":\"Invalid project id\"}"],
      fail("logDir", null),
      ["GET", `${log}/branches?id=${id}`, undefined, "400 {\"error\":\"Invalid log name\"}"],
      ["GET", `${log}/branches?id=${id}`, undefined, "200 {\"id\":\"<id a>\",\"branches\":[{\"tip\":\"side\",\"forkParent\":\"c0\",\"commits\":1,\"exclusiveCommits\":1,\"fromMs\":1,\"toMs\":1,\"snapshots\":0,\"tags\":[]}]}"],
      ["GET", `${log}/delete-branch`, undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", `${log}/delete-branch`, { id }, "400 {\"error\":\"tip must be provided as a string\"}"],
      ["POST", `${log}/delete-branch`, { id, tip: "c0" }, "409 {\"error\":\"Not a branch tip: c0\"}"],
      ["POST", `${log}/delete-branch`, { id, tip: "nope" }, "404 {\"error\":\"Unknown commit: nope\"}"],
      ["POST", `${log}/delete-branch`, { id, tip: "side" }, "200 {\"id\":\"<id a>\",\"deleted\":1}"],
      ["POST", `${log}/nope`, { id }, "404 {\"error\":\"Unknown undo-log operation\"}"],
      ["POST", `${log}/nope`, {}, "400 {\"error\":\"id must be provided as a string\"}"],
      ["GET", `${log}/nope`, undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", `${log}/clear`, undefined, "405 {\"error\":\"Method not allowed\"}"],
      fail("log.readChain", new Error("disk is gone")),
      ["GET", `${log}?id=${id}`, undefined, "500 {\"error\":\"disk is gone\"}"],
      fail("log.clear", new Error("disk is gone")),
      ["POST", `${log}/clear`, { id }, "500 {\"error\":\"disk is gone\"}"],
      ["POST", `${log}/clear`, { id }, "204 []"],
      ["GET", `${log}?id=${id}`, undefined, "200 {\"id\":\"<id a>\",\"commits\":[],\"refs\":{\"main\":null,\"head\":null,\"tags\":{}},\"hasMore\":false}"],
    ])
    // Серверная половина журнального следа — договор: её строки читают сценарии uitest.
    expect(callsSince(from)).toEqual([
      "journal append IN {\"sent\":1,\"first\":\"\",\"advanceMain\":false}",
      "journal append IN {\"sent\":2,\"first\":\"c0\",\"advanceMain\":true}",
      "journal append {\"sent\":2,\"appended\":2,\"skipped\":0,\"rejectedFrom\":\"null\",\"advanceMain\":true,\"first\":\"c0\",\"refsMain\":\"c1\",\"refsHead\":\"null\"}",
      "journal append IN {\"sent\":2,\"first\":\"c1\",\"advanceMain\":false}",
      "journal append {\"sent\":2,\"appended\":1,\"skipped\":1,\"rejectedFrom\":\"null\",\"advanceMain\":false,\"first\":\"c1\",\"refsMain\":\"c1\",\"refsHead\":\"null\"}",
      "journal append IN {\"sent\":1,\"first\":\"lost\",\"advanceMain\":false}",
      "journal append {\"sent\":1,\"appended\":0,\"skipped\":0,\"rejectedFrom\":\"lost\",\"advanceMain\":false,\"first\":\"lost\",\"refsMain\":\"c1\",\"refsHead\":\"null\"}",
      "journal refs {\"main\":\"c1\",\"head\":\"null\",\"tags\":0}",
      "journal refs {\"main\":\"c1\",\"head\":\"c0\",\"tags\":1}",
      "journal chain read {\"commits\":2,\"hasMore\":false,\"main\":\"c1\",\"head\":\"c0\"}",
      "journal chain read {\"commits\":1,\"hasMore\":false,\"main\":\"c1\",\"head\":\"c0\"}",
      "journal chain read {\"commits\":1,\"hasMore\":true,\"main\":\"c1\",\"head\":\"c0\"}",
      "journal delete-branch {\"tip\":\"side\",\"deleted\":1}",
      "journal CLEAR (whole log deleted) {}",
      "journal chain read {\"commits\":0,\"hasMore\":false,\"main\":\"null\",\"head\":\"null\"}",
    ])
  })
})

// ── Аудио ───────────────────────────────────────────────────────────────────────────────────────

const DENIED_OR_BAD = [`path=${q(outside)}`, `path=${q(file("note.txt"))}`]

describe("GAF2.1: аудио", () => {
  test("file", async () => {
    const from = calls.length
    await run([
      ["POST", "/api/audio/file", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/file?format=mp3", undefined, "400 {\"error\":\"format must be wav or flac\"}"],
      ["GET", "/api/audio/file", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ["GET", "/api/audio/file?path=%20", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ...DENIED_OR_BAD.map((aQuery): Step => ["GET", `/api/audio/file?${aQuery}`, undefined, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"]),
      ["GET", `/api/audio/file?path=${q(file("absent.wav"))}`, undefined, "404 {\"error\":\"Audio file not found\"}"],
      ["GET", `/api/audio/file?path=${q(file("clip.wav"))}`, undefined, "200 [content-type: audio/wav; x-render: 1] bytes"],
      ["GET", `/api/audio/file?path=${q(A)}&format=flac&singleLoop=1`, undefined, "200 [content-type: audio/wav; x-render: 1] bytes"],
      ["GET", `/api/audio/file?path=${q(A)}&singleLoop=maybe`, undefined, "исключение: Error: favorite must be true/false or 1/0"],
      fail("render.file", new RenderStoppedError("key-1", "a.gnaural")),
      ["GET", `/api/audio/file?path=${q(A)}`, undefined, "409 {\"error\":\"render stopped by the user (a.gnaural)\",\"code\":\"render-stopped\",\"key\":\"key-1\"}"],
      fail("render.file", new Error("render died")),
      ["GET", `/api/audio/file?path=${q(A)}`, undefined, "500 {\"error\":\"render died\"}"],
      fail("render.file", "не ошибка"),
      ["GET", `/api/audio/file?path=${q(A)}`, undefined, "500 {\"error\":\"Failed to load audio file\"}"],
      fail("roots", new Error("roots died")),
      ["GET", `/api/audio/file?path=${q(A)}`, undefined, "исключение: Error: roots died"],
    ])
    expect(callsSince(from)).toEqual([
      "render.file(\"<корень>/files/clip.wav\", \"wav\", null, \"нет\", true)",
      "render.file(\"<корень>/files/a.gnaural\", \"gnaural\", \"flac\", true, true)",
      "render.file(\"<корень>/files/a.gnaural\", \"gnaural\", null, \"нет\", true)",
      "render.file(\"<корень>/files/a.gnaural\", \"gnaural\", null, \"нет\", true)",
      "render.file(\"<корень>/files/a.gnaural\", \"gnaural\", null, \"нет\", true)",
      "roots()",
    ])
  })

  test("clip-summary", async () => {
    await run([
      ["POST", "/api/audio/clip-summary", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/clip-summary", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ...DENIED_OR_BAD.map((aQuery): Step => ["GET", `/api/audio/clip-summary?${aQuery}`, undefined, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"]),
      ["GET", `/api/audio/clip-summary?path=${q(file("absent.gnaural"))}`, undefined, "400 {\"error\":\"clip summary is for audio clips (.wav, .flac), not schedules\"}"],
      ["GET", `/api/audio/clip-summary?path=${q(file("absent.wav"))}`, undefined, "404 {\"error\":\"Audio file not found\"}"],
      ["GET", `/api/audio/clip-summary?path=${q(file("clip.wav"))}`, undefined, "200 {\"ok\":true,\"durationSec\":1}"],
      fail("clip.get", new Error("engine died")),
      ["GET", `/api/audio/clip-summary?path=${q(file("clip.wav"))}`, undefined, "500 {\"error\":\"engine died\"}"],
      fail("clip.get", "не ошибка"),
      ["GET", `/api/audio/clip-summary?path=${q(file("clip.wav"))}`, undefined, "500 {\"error\":\"Failed to summarize the audio clip\"}"],
    ])
  })

  test("solo-levels", async () => {
    await run([
      ["POST", "/api/audio/solo-levels", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/solo-levels?solo=1", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ["GET", `/api/audio/solo-levels?path=${q(A)}`, undefined, "400 {\"error\":\"solo query parameter must be a non-empty list of voice ids\"}"],
      ["GET", `/api/audio/solo-levels?path=${q(A)}&solo=1,-2`, undefined, "400 {\"error\":\"solo query parameter must be a non-empty list of voice ids\"}"],
      ...DENIED_OR_BAD.map((aQuery): Step => ["GET", `/api/audio/solo-levels?${aQuery}&solo=1`, undefined, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"]),
      ["GET", `/api/audio/solo-levels?path=${q(file("clip.wav"))}&solo=1`, undefined, "400 {\"error\":\"solo levels are for schedules (.gnaural)\"}"],
      ["GET", `/api/audio/solo-levels?path=${q(file("absent.gnaural"))}&solo=1`, undefined, "404 {\"error\":\"Audio file not found\"}"],
      ["GET", `/api/audio/solo-levels?path=${q(A)}&solo=2,%201,`, undefined, "200 {\"ok\":true,\"solo\":[2,1]}"],
      fail("solo.get", new RenderStoppedError("key-2", "a.gnaural")),
      ["GET", `/api/audio/solo-levels?path=${q(A)}&solo=1`, undefined, "409 {\"error\":\"render stopped by the user (a.gnaural)\",\"code\":\"render-stopped\",\"key\":\"key-2\"}"],
      fail("solo.get", new Error("levels died")),
      ["GET", `/api/audio/solo-levels?path=${q(A)}&solo=1`, undefined, "500 {\"error\":\"levels died\"}"],
      fail("solo.get", "не ошибка"),
      ["GET", `/api/audio/solo-levels?path=${q(A)}&solo=1`, undefined, "500 {\"error\":\"Failed to measure the voice levels\"}"],
    ])
  })

  test("cache", async () => {
    const cached = join(cacheDir, "one.wav")
    writeFileSync(cached, "12345")
    await run([
      ["PUT", "/api/audio/cache", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/cache", undefined, "200 {\"totalBytes\":5,\"sources\":[],\"orphanBytes\":5,\"orphans\":[{\"cacheFile\":\"<корень>/cache/one.wav\",\"kind\":\"wav\",\"discriminator\":\"\",\"bytes\":5,\"createdAt\":null}]}"],
      ["DELETE", "/api/audio/cache", undefined, "400 {\"error\":\"DELETE requires one of: all=1, source, or cacheFile\"}"],
      ["DELETE", `/api/audio/cache?cacheFile=${q(A)}`, undefined, "400 {\"error\":\"cacheFile is not inside the cache directory\"}"],
      ["DELETE", `/api/audio/cache?cacheFile=${q(cached)}`, undefined, "200 {\"deleted\":1,\"failed\":[]}"],
      ["DELETE", `/api/audio/cache?source=${q(A)}`, undefined, "200 {\"deleted\":0,\"failed\":[]}"],
      ["DELETE", "/api/audio/cache?all=0", undefined, "400 {\"error\":\"DELETE requires one of: all=1, source, or cacheFile\"}"],
      ["DELETE", "/api/audio/cache?all=1", undefined, "200 {\"deleted\":1,\"failed\":[]}"],
    ])
    await run([
      fail("cache.summary", new Error("disk is gone")),
      ["GET", "/api/audio/cache", undefined, "исключение: Error: disk is gone"],
      fail("cache.clearAll", new Error("disk is gone")),
      ["DELETE", "/api/audio/cache?all=true", undefined, "исключение: Error: disk is gone"],
    ])
    expect(existsSync(A)).toBe(true)
    expect(existsSync(cached)).toBe(false)
  })

  test("voice-mute: только играющий файл, адрес — по составу, который загрузил движок", async () => {
    const from = calls.length
    const mute = (aItems: unknown): unknown => ({ path: A, items: aItems })
    await run([
      ["GET", "/api/audio/voice-mute", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/audio/voice-mute", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/audio/voice-mute", { path: A }, "400 {\"error\":\"path and items must be provided\"}"],
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0 }]), "400 {\"error\":\"items must be {voiceIndex: int >= 0, muted: boolean}\"}"],
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0, voiceId: -1, muted: true }]), "400 {\"error\":\"voiceId must be an int >= 0 when present\"}"],
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0, muted: true }]), "200 {\"applied\":0}"],
      () => Object.assign(sessionState, { transportState: "playing", filePath: A, voices: [{ id: 5 }, { id: 7 }] }),
      ["POST", "/api/audio/voice-mute", { path: B, items: [{ voiceIndex: 0, muted: true }] }, "200 {\"applied\":0}"],
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0, voiceId: 7, muted: true }, { voiceIndex: 1, voiceId: 99, muted: true }]), "200 {\"applied\":1}"],
      fail("session.setVoiceMute", new Error("engine died")),
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0, voiceId: 5, muted: false }]), "400 {\"error\":\"engine died\"}"],
      fail("session.setVoiceMute", "не ошибка"),
      ["POST", "/api/audio/voice-mute", mute([{ voiceIndex: 0, voiceId: 5, muted: false }]), "400 {\"error\":\"Invalid voice-mute payload\"}"],
      () => Object.assign(sessionState, { transportState: "idle", filePath: null, voices: null }),
    ])
    expect(callsSince(from)).toEqual([
      "session.setVoiceMute(1, true)",
      "session.setVoiceMute(0, false)",
      "session.setVoiceMute(0, false)",
    ])
  })
})

// ── Редактор ────────────────────────────────────────────────────────────────────────────────────

describe("GAF2.1: расписание и редактор", () => {
  test("schedule", async () => {
    await run([
      ["POST", "/api/audio/schedule", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/schedule", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ...DENIED_OR_BAD.map((aQuery): Step => ["GET", `/api/audio/schedule?${aQuery}`, undefined, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"]),
      ["GET", `/api/audio/schedule?path=${q(file("clip.wav"))}`, undefined, "400 {\"error\":\"Only .gnaural files support schedule export\"}"],
      ["GET", `/api/audio/schedule?path=${q(file("absent.gnaural"))}`, undefined, "404 {\"error\":\"Audio file not found\"}"],
      ["GET", `/api/audio/schedule?path=${q(A)}`, undefined, "200 [content-type: application/json;charset=utf-8] {\"dump\":true}"],
      fail("dump", new Error("dump died")),
      ["GET", `/api/audio/schedule?path=${q(A)}`, undefined, "исключение: Error: dump died"],
    ])
  })

  test("schedule/voice-state: один голос и пачка; играющему файлу приглушение сразу", async () => {
    const from = calls.length
    const route = "/api/audio/schedule/voice-state"
    await run([
      ["GET", route, undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", route, "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", route, { path: A, patches: [] }, "400 {\"error\":\"patches must be a non-empty array of valid voice-state patches\"}"],
      ["POST", route, { path: A, patches: [{ voiceId: 1, muted: true }, { voiceId: 2 }] }, "400 {\"error\":\"patches must be a non-empty array of valid voice-state patches\"}"],
      ["POST", route, { path: A, voiceId: 1.5 }, "400 {\"error\":\"path and integer voiceId are required\"}"],
      ["POST", route, { path: A, voiceId: 1, hidden: 1 }, "400 {\"error\":\"hidden must be a boolean\"}"],
      ["POST", route, { path: A, voiceId: 1, muted: 1 }, "400 {\"error\":\"muted must be a boolean\"}"],
      ["POST", route, { path: A, voiceId: 1, color: 1 }, "400 {\"error\":\"color must be a string\"}"],
      ["POST", route, { path: A, voiceId: 1 }, "400 {\"error\":\"At least one of hidden, muted, or color is required\"}"],
      ["POST", route, { path: A, voiceId: 1, muted: true }, "200 {\"filePath\":\"<корень>/files/a.gnaural\",\"voiceIndex\":4,\"changed\":true}"],
      () => Object.assign(sessionState, { transportState: "playing", filePath: A }),
      ["POST", route, { path: A, voiceId: 1, muted: true, color: "#fff" }, "200 {\"filePath\":\"<корень>/files/a.gnaural\",\"voiceIndex\":4,\"changed\":true}"],
      ["POST", route, { path: A, patches: [{ voiceId: 1, muted: false }, { voiceId: 2, hidden: true }] }, "200 {\"filePath\":\"<корень>/files/a.gnaural\",\"items\":[{\"voiceId\":1,\"voiceIndex\":11,\"changed\":true},{\"voiceId\":2,\"voiceIndex\":12,\"changed\":true}]}"],
      () => Object.assign(sessionState, { transportState: "idle", filePath: null }),
      fail("editor.patchVoiceState", new Error("write died")),
      ["POST", route, { path: A, voiceId: 1, muted: true }, "500 {\"error\":\"write died\"}"],
      fail("editor.patchVoiceState", "не ошибка"),
      ["POST", route, { path: A, voiceId: 1, muted: true }, "500 {\"error\":\"Audio editor request failed\"}"],
    ])
    expect(callsSince(from)).toEqual([
      "editor.patchVoiceState({\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":1,\"muted\":true}, [\"<корень>/files\"])",
      "editor.patchVoiceState({\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":1,\"muted\":true,\"color\":\"#fff\"}, [\"<корень>/files\"])",
      "session.setVoiceMute(4, true)",
      "editor.patchVoiceStates([{\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":1,\"muted\":false},{\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":2,\"hidden\":true}], [\"<корень>/files\"])",
      "session.setVoiceMute(11, false)",
      "editor.patchVoiceState({\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":1,\"muted\":true}, [\"<корень>/files\"])",
      "editor.patchVoiceState({\"path\":\"<корень>/files/a.gnaural\",\"voiceId\":1,\"muted\":true}, [\"<корень>/files\"])",
    ])
  })

  test("editor, editor/save, editor/validate", async () => {
    const from = calls.length
    const refusal = await realEditor.loadDocument(outside, accessRoots).then(() => null, (aError: unknown) => aError)
    await run([
      ["POST", "/api/audio/editor", {}, "405 {\"error\":\"Method not allowed\"}"],
      ["GET", "/api/audio/editor?path=", undefined, "400 {\"error\":\"path query parameter is required\"}"],
      ["GET", `/api/audio/editor?path=${q(outside)}`, undefined, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"],
      ["GET", `/api/audio/editor?path=${q(file("absent.gnaural"))}`, undefined, "404 {\"error\":\"Gnaural file not found\"}"],
      ["GET", `/api/audio/editor?path=${q(A)}`, undefined, "200 {\"filePath\":\"<корень>/files/a.gnaural\",\"content\":\"<?xml version=\\\"1.0\\\"?>\\n<schedule>\\n<title>a</title>\\n<voicecount>0</voicecount>\\n</schedule>\\n\",\"modifiedAtMs\":\"<modifiedAtMs>\"}"],
      ["GET", "/api/audio/editor/save", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/audio/editor/save", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/audio/editor/save", { path: A, content: "x" }, "400 {\"error\":\"path, content, and expectedModifiedAtMs are required\"}"],
      ["POST", "/api/audio/editor/save", { path: A, content: "x", expectedModifiedAtMs: 5, extra: 1 }, "200 {\"filePath\":\"<корень>/files/a.gnaural\",\"saved\":true}"],
      fail("editor.save", refusal),
      ["POST", "/api/audio/editor/save", { path: outside, content: "x", expectedModifiedAtMs: 5 }, "403 {\"error\":\"Requested audio file is outside the allowed roots or has an unsupported type\"}"],
      ["GET", "/api/audio/editor/validate", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/audio/editor/validate", "{nope", "400 {\"error\":\"Invalid JSON body\"}"],
      ["POST", "/api/audio/editor/validate", { path: A }, "400 {\"error\":\"path and content are required\"}"],
      ["POST", "/api/audio/editor/validate", { path: outside, content: "x" }, "403 {\"error\":\"Requested audio file is outside the allowed roots or is not a .gnaural\"}"],
      ["POST", "/api/audio/editor/validate", { path: file("clip.wav"), content: "x" }, "403 {\"error\":\"Requested audio file is outside the allowed roots or is not a .gnaural\"}"],
      ["POST", "/api/audio/editor/validate", { path: file("absent.gnaural"), content: "x" }, "200 [content-type: application/json;charset=utf-8] {\"valid\":true}"],
      ["POST", "/api/audio/editor/validate", { path: A, content: "x", withSchedule: true }, "200 [content-type: application/json;charset=utf-8] {\"valid\":true}"],
      fail("validate", new Error("engine died")),
      ["POST", "/api/audio/editor/validate", { path: A, content: "x" }, "500 {\"error\":\"engine died\"}"],
    ])
    expect(callsSince(from)).toEqual([
      "editor.save({\"path\":\"<корень>/files/a.gnaural\",\"content\":\"x\",\"expectedModifiedAtMs\":5}, [\"<корень>/files\"])",
      "editor.save({\"path\":\"<корень>/outside/x.gnaural\",\"content\":\"x\",\"expectedModifiedAtMs\":5}, [\"<корень>/files\"])",
      "validate(\"<корень>/files/absent.gnaural\", \"x\", false)",
      "validate(\"<корень>/files/a.gnaural\", \"x\", true)",
      "validate(\"<корень>/files/a.gnaural\", \"x\", false)",
    ])
  })
})

// ── След интерфейса ─────────────────────────────────────────────────────────────────────────────

describe("GAF2.1: ui-diag", () => {
  test("строки, сброс, негодное тело", async () => {
    await run([
      ["DELETE", "/api/ui-diag", undefined, "405 {\"error\":\"Method not allowed\"}"],
      ["POST", "/api/ui-diag", 1, "400 {\"error\":\"body must be an object\"}"],
      ["POST", "/api/ui-diag", [], "200 {\"written\":0}"],
      ["POST", "/api/ui-diag", {}, "200 {\"written\":0}"],
      ["POST", "/api/ui-diag", { reset: true, lines: ["one", 2, "two"] }, "200 {\"written\":2}"],
    ])
  })

  // Единственный ответ, намеренно сменившийся с GAF2.2 (GAF-D5): прежде — исключение мимо ручки (500 от Bun).
  test("битый JSON", async () => {
    await run([["POST", "/api/ui-diag", "{nope", "400 {\"error\":\"Invalid JSON body\"}"]])
  })
})

// ── Полнота и чужие пути ────────────────────────────────────────────────────────────────────────

/** Маршруты, как их называет исходник: цепочкой условий по сегментам — или таблицей `path: "…"` (GAF2.2). */
function routesInSource(): string[] {
  const routesDir = join(import.meta.dir, "routes")
  const files = [
    join(import.meta.dir, "server-routes.ts"),
    ...(existsSync(routesDir) ? readdirSync(routesDir).filter((aName) => aName.endsWith(".ts") && !aName.endsWith(".test.ts")).map((aName) => join(routesDir, aName)) : []),
  ]
  const found = new Set<string>()
  for (const path of files) {
    const text = readFileSync(path, "utf8")
    for (const match of text.matchAll(/^\s*(?:\{ )?path: "([^"]+)"/gmu)) found.add(match[1]!)
    for (const match of text.matchAll(/if \(\s*(segments\.length === (\d)[\s\S]*?)\) \{\n/gu)) {
      const named = [...match[1]!.matchAll(/segments\[(\d)\] === "([^"]+)"/gu)]
      const at = (aIndex: number): string[] => named.filter((aName) => Number(aName[1]) === aIndex).map((aName) => aName[2]!)
      let paths = at(1)
      for (let index = 2; index < Number(match[2]); index += 1) {
        // Хвост `undo-log/*` условием не назван: его слова — ветки внутри блока, прочее — «неизвестная операция».
        const words = at(index).length > 0 ? at(index) : ["*", ...[...text.matchAll(/if \(segments\[3\] === "([^"]+)"\)/gu)].map((aWord) => aWord[1]!)]
        paths = paths.flatMap((aPath) => words.map((aWord) => `${aPath}/${aWord}`))
      }
      for (const one of paths) found.add(one)
    }
  }
  return [...found].sort()
}

describe("GAF2.1: полнота", () => {
  test("список ручек замка — ровно маршруты исходника", () => {
    expect(routesInSource()).toEqual(Object.keys(ROUTES).sort())
  })

  test("каждая ручка узнаёт свой путь и отвечает 405 на все чужие методы — и с лишними слэшами", async () => {
    const wrong: string[] = []
    for (const [route, methods] of Object.entries(ROUTES)) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].filter((aMethod) => !methods.includes(aMethod))) {
        for (const path of [`/api/${route}`, `//api/${route.replaceAll("/", "//")}/`]) {
          const got = await answer(method, path)
          if (got !== "405 {\"error\":\"Method not allowed\"}") wrong.push(`${method} ${path} → ${got}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  test("чужой путь — null: ответит другой модуль или хвост каркаса", async () => {
    const foreign = ["/", "/api", "/apix/projects", "/api/nope", "/api/audio", "/api/audio/nope", "/api/audio/editor/nope", "/api/audio/schedule/nope",
      "/api/audio/file/x", "/api/projects/nope", "/api/projects/info/x", "/api/projects/undo-log/append/x", "/api/ui-diag/x", "/api/fs/info", "/api/logs"]
    const answers = []
    for (const path of foreign) for (const method of ["GET", "POST"]) answers.push(`${method} ${path} → ${await answer(method, path)}`)
    expect(answers).toEqual(foreign.flatMap((aPath) => [`GET ${aPath} → null`, `POST ${aPath} → null`]))
  })
})
