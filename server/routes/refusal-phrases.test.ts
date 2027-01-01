// ЗАМОК GAF2.2 (GAF-D8) — ФРАЗЫ И КОДЫ ОТКАЗОВ, ПО КОТОРЫМ ИНТЕРФЕЙС УЗНАЁТ ПРИЧИНУ, ШЛЁТ НАСТОЯЩАЯ РУЧКА.
//
// Интерфейс разбирает отказ сервера по тексту и коду (ui/settings/project-settings-failure.ts, QF9 F-0074 и
// QF11 F-0079). До GAF2.2 соответствие сверялось поиском строк в исходнике `server-routes.ts` — двумя тестами
// ui/settings; теперь ручка вызывается, и её ответ проходит через разбор интерфейса. Здесь, а не в ui:
// программа типов браузера не держит серверных файлов движка, а серверная модули интерфейса держит.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "bun:test"

import { ProjectApiError } from "../../ui/project-api"
import {
  projectSettingsFailureReason,
  SERVER_DEFAULTS_REJECTED_PREFIX,
  SERVER_IMPORT_EXISTS_PHRASE,
  SERVER_MISSING_FOLDER_PHRASE,
  SERVER_NOT_A_BUNDLE_PHRASE,
  SERVER_PROJECT_GONE_PHRASE,
  SERVER_SOURCE_EMPTY_PHRASE,
  SERVER_SOURCE_MISSING_PHRASE,
  SERVER_SOURCE_NOT_FILE_PHRASE,
} from "../../ui/settings/project-settings-failure"
import { checkNewProjectDefaults } from "../noname-template"
import { ProjectStoreError } from "../project-store"
import { createProjectRoutes, type ProjectRoutesDeps } from "./projects"
import { createRouteHandler, type Route } from "./route-kit"
import { createSettingsRoutes, type SettingsRoutesDeps } from "./settings"

const workDir = mkdtempSync(join(tmpdir(), "gaf22-phrases-"))
afterAll(() => rmSync(workDir, { recursive: true, force: true }))

/** Отказ ручки — той ошибкой, какой его увидит клиент. */
async function refusalOf(aRoutes: readonly Route[], aMethod: string, aPath: string, aBody: unknown): Promise<ProjectApiError> {
  const response = await createRouteHandler(aRoutes)(new Request(`http://127.0.0.1${aPath}`, { method: aMethod, body: JSON.stringify(aBody) }))
  if (response === null || response.ok) throw new Error(`${aMethod} ${aPath}: ручка не отказала (${response?.status ?? "не её путь"})`)
  return new ProjectApiError(((await response.json()) as { error: string }).error, response.status)
}

/** Ручки настроек; корень данных — во временном каталоге. */
const settingsRoutes = (aFence = "", aCurrentRoot = workDir): readonly Route[] => {
  let root = aCurrentRoot
  return createSettingsRoutes({
    gnauralSettings: {
      getProjectSettings: () => ({ userDataRoot: root }),
      updateUserDataRoot: (aRoot: string) => { root = aRoot },
    } as unknown as SettingsRoutesDeps["gnauralSettings"],
    writeFenceRoot: aFence,
    resolveDefaultUserDataRoot: () => workDir,
    resolveEffectiveUserDataRoot: () => root,
    rememberNewProjectDefaults: checkNewProjectDefaults,
  })
}
const setRoot = (aRoutes: readonly Route[], aBody: unknown): Promise<ProjectApiError> => refusalOf(aRoutes, "PATCH", "/api/project-settings", aBody)

/** Ручки проектов над хранилищем, у которого есть только названное. */
const projectRoutes = (aStore: Partial<ProjectRoutesDeps["projectStore"]>): readonly Route[] => createProjectRoutes({
  projectStore: aStore as ProjectRoutesDeps["projectStore"],
  rememberNewProjectDefaults: () => undefined,
  beforeProjectRename: async () => undefined,
})

describe("project-settings (QF9, F-0074)", () => {
  const show = (aError: ProjectApiError): unknown => ({ status: aError.status, text: aError.message, reasonKey: projectSettingsFailureReason(aError).reasonKey })

  test("«нет папки» — под 400", async () => {
    expect(show(await setRoot(settingsRoutes(), { userDataRoot: join(workDir, "absent") })))
      .toEqual({ status: 400, text: SERVER_MISSING_FOLDER_PHRASE, reasonKey: "settings.projectsRootReasonMissing" })
  })

  test("403 у ручки один — забор песочницы; по коду его и узнаём", async () => {
    const fence = join(workDir, "fence")
    mkdirSync(fence, { recursive: true })
    expect(show(await setRoot(settingsRoutes(fence), { userDataRoot: workDir })))
      .toEqual({ status: 403, text: `userDataRoot is outside the sandbox write fence (HK_WRITE_FENCE): ${workDir}`, reasonKey: "settings.projectsRootReasonFence" })
    // «Один» вызовом не доказать — это свойство текста ручек настроек.
    expect(readFileSync(join(import.meta.dir, "settings.ts"), "utf8").match(/\b403\b[^\n]*/gu)).toEqual(["403, fenceProblem)"])
  })

  test("сбой переноса проектов — под 400 текстом исключения, причина — по коду fs", async () => {
    const from = join(workDir, "from")
    const to = join(workDir, "to")
    mkdirSync(join(from, "projects", "a-0123abcd"), { recursive: true })
    mkdirSync(to, { recursive: true })
    writeFileSync(join(to, "projects"), "файл на месте папки проектов")
    const refusal = await setRoot(settingsRoutes("", from), { userDataRoot: to, migrate: true })
    expect(refusal.status).toBe(400)
    expect(refusal.message).toMatch(/^E[A-Z]+: /u)
    expect(projectSettingsFailureReason(refusal).reasonKey).toBe("audio.projectNameReasonNotFolder")
  })
})

describe("прочие отказы (QF11, F-0079)", () => {
  test("«значения не приняты» — под 400, фразой правила умолчаний", async () => {
    const defaults = { durationSec: -1, baseFreq: 200, beatFreq: 10, volL: 1, volR: 1, voiceTypeIndex: 0 }
    const refusal = await refusalOf(settingsRoutes(), "PUT", "/api/new-project-defaults", { defaults })
    expect({ status: refusal.status, text: refusal.message })
      .toEqual({ status: 400, text: `${SERVER_DEFAULTS_REJECTED_PREFIX}durationSec must be greater than 0` })
  })

  test("«Открыть папку»: 404 «проекта нет» пишет сама ручка — той же фразой, что хранилище", async () => {
    const refusal = await refusalOf(projectRoutes({ getProject: async () => null }), "POST", "/api/projects/reveal", { id: "a-0123abcd" })
    expect({ status: refusal.status, text: refusal.message }).toEqual({ status: 404, text: SERVER_PROJECT_GONE_PHRASE })
  })

  // Что хранилище бросает именно их и под этими кодами — ui/settings/project-settings-failure.test.ts.
  test("отказ хранилища доходит до клиента как есть — статус и текст", async () => {
    for (const [status, text] of [
      [404, SERVER_PROJECT_GONE_PHRASE], [404, SERVER_SOURCE_MISSING_PHRASE], [400, SERVER_SOURCE_NOT_FILE_PHRASE],
      [400, SERVER_SOURCE_EMPTY_PHRASE], [400, SERVER_NOT_A_BUNDLE_PHRASE], [409, SERVER_IMPORT_EXISTS_PHRASE],
    ] as const) {
      const routes = projectRoutes({ importProject: async () => { throw new ProjectStoreError(status, text) } })
      const refusal = await refusalOf(routes, "POST", "/api/projects/import", { bundle: {} })
      expect({ status: refusal.status, text: refusal.message }).toEqual({ status, text })
    }
  })
})
