// GAF2.2: ручки настроек компонента — корень данных, умолчания нового проекта, память анализов спектра.
import { stat } from "node:fs/promises"

import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import { checkAnalysisMemory, type AnalysisMemorySettings } from "../../ui/settings/analysis-memory"
import type { GnauralSettingsStore } from "../gnaural-settings"
import type { checkNewProjectDefaults, NewProjectDefaults } from "../noname-template"
import { copyProjectsTree, type ProjectsMigrationSummary } from "../project-store"
import type { ProjectSettingsResponse } from "../protocol"
import { copyUiProfiles } from "../ui-profile-store"
import { userDataRootFenceProblem } from "../write-fence"
import { gnauralSettingsFailure } from "./route-errors"
import { errorText, readStringFields, refuse, withErrors, type Route } from "./route-kit"

export interface SettingsRoutesDeps {
  readonly gnauralSettings: GnauralSettingsStore
  readonly writeFenceRoot: string
  readonly resolveDefaultUserDataRoot: () => string
  readonly resolveEffectiveUserDataRoot: () => string
  readonly rememberNewProjectDefaults: (aValue: unknown) => ReturnType<typeof checkNewProjectDefaults>
}

const ensureDirectory = async (aPath: string): Promise<boolean> => {
  try {
    return (await stat(aPath)).isDirectory()
  } catch {
    return false
  }
}

/** Отказ стора настроек — его кодом; прочий сбой — `aStatus` с текстом исключения или `aFallback`. */
const settingsError = (aStatus: number, aFallback: string) => (aError: unknown): Response =>
  gnauralSettingsFailure(aError) ?? errorResponse(aStatus, errorText(aError, aFallback))

export const createSettingsRoutes = (aDeps: SettingsRoutesDeps): readonly Route[] => {
  const { gnauralSettings, writeFenceRoot, resolveEffectiveUserDataRoot, rememberNewProjectDefaults } = aDeps

  const projectSettings = (): ProjectSettingsResponse => ({
    ...gnauralSettings.getProjectSettings(),
    effectiveUserDataRoot: resolveEffectiveUserDataRoot(),
  })
  const newProjectDefaults = (): { defaults: NewProjectDefaults | null } => ({ defaults: gnauralSettings.getNewProjectDefaults() })

  return [
    // project-store PR3.1 (PR-D6): the user-data root setting behind the editor settings UI.
    {
      path: "project-settings",
      methods: {
        GET: withErrors(settingsError(500, "Project settings are unavailable"), async () => jsonResponse(projectSettings())),
        PATCH: withErrors(settingsError(400, "Invalid project settings payload"), async ({ request }) => {
          const body = await readStringFields(request, ["userDataRoot"], "userDataRoot must be provided as a string")
          const userDataRoot = body.userDataRoot.trim()
          if (userDataRoot !== "" && !(await ensureDirectory(userDataRoot))) {
            refuse(400, "userDataRoot must point to an existing directory")
          }

          // QF3 (F-0071, замечание 2 критика): в песочнице корень данных не уводится за забор — иначе
          // перенос дерева проектов ниже, noname, папки проектов и журнал пишут в любую папку машины.
          const fenceProblem = userDataRootFenceProblem(writeFenceRoot, userDataRoot)
          if (fenceProblem !== null) refuse(403, fenceProblem)

          // PR3.2: optionally copy the projects tree from the previous root before switching. The old
          // root is never deleted (manual fallback stays available).
          let migrated: ProjectsMigrationSummary | undefined
          if (body.migrate === true) {
            const previousRoot = resolveEffectiveUserDataRoot()
            const nextRoot = userDataRoot !== "" ? userDataRoot : aDeps.resolveDefaultUserDataRoot()
            migrated = await copyProjectsTree(previousRoot, nextRoot)
            await copyUiProfiles(previousRoot, nextRoot)
          }

          gnauralSettings.updateUserDataRoot(userDataRoot)
          const payload: ProjectSettingsResponse = { ...projectSettings(), ...(migrated !== undefined ? { migrated } : {}) }
          return jsonResponse(payload)
        }),
      },
    },

    // new-project NP2.5 (NP-D20, допущение к решению): ручка ПРИЁМА умолчаний нового проекта.
    //
    // Умолчания принадлежат клиентским Настройкам (NP-D16) — сервер их не придумывает и не правит, он
    // их ЗАПОМИНАЕТ, чтобы было чем подставить `--fallback-duration` в рендер расписания без
    // собственного конца. Клиент шлёт их при старте и при каждой смене Настроек; ту же форму и ту же
    // запись используют `create-default`/`reset-default`, так что «сервер видел умолчания» наступает
    // уже на старте программы, а не только после захода в Настройки.
    //
    // GET отвечает `{defaults: null}`, когда их ещё не присылали. Именно null, а не подставленный
    // объект: «сервер умолчаний не знает» — это состояние, о котором клиенту надо знать правду.
    {
      path: "new-project-defaults",
      methods: {
        GET: withErrors(settingsError(500, "New-project defaults are unavailable"), async () => jsonResponse(newProjectDefaults())),
        PUT: withErrors(settingsError(400, "Invalid new-project defaults payload"), async ({ request }) => {
          const body = await parseJsonBody(request)
          const checked = rememberNewProjectDefaults(isRecord(body) ? body.defaults : undefined)
          if (!checked.ok) return errorResponse(400, checked.message)
          // Ответ читается из ХРАНИЛИЩА, а не из тела запроса: так ручка отвечает тем, что сервер
          // теперь действительно подставит в рендер, а не тем, что у него попросили записать.
          return jsonResponse(newProjectDefaults())
        }),
      },
    },

    // analysis-memory AMS1.2 (F-0131, AMS-D2): настройка памяти анализов спектра — «не освобождать закрытые
    // анализы показанного трека» и порог в ГБ. GET — действующее значение (нет в файле — умолчания); PUT
    // `{analysisMemory}` — строгая проверка формы (AMS-D4: целое 1..64, иначе 400 со словами), запись, ответ из
    // ХРАНИЛИЩА. Сессии спектрограммы читают стор в момент вытеснения — перезапуск не нужен.
    {
      path: "analysis-memory",
      methods: {
        GET: withErrors(settingsError(400, "Invalid analysis-memory payload"), async () => {
          const payload: { analysisMemory: AnalysisMemorySettings } = { analysisMemory: gnauralSettings.getAnalysisMemory() }
          return jsonResponse(payload)
        }),
        PUT: withErrors(settingsError(400, "Invalid analysis-memory payload"), async ({ request }) => {
          const body = await parseJsonBody(request)
          const checked = checkAnalysisMemory(isRecord(body) ? body.analysisMemory : undefined)
          if (!checked.ok) return errorResponse(400, checked.message)
          const payload: { analysisMemory: AnalysisMemorySettings } = { analysisMemory: gnauralSettings.updateAnalysisMemory(checked.settings) }
          return jsonResponse(payload)
        }),
      },
    },
  ]
}
