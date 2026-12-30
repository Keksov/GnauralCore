// GAF2.2: ручки проектов — project-store PR1.4 (PR-D5): the "Project" entity REST surface over projectStore.
// Журнал версий проекта — `undo-log.ts`. Отказы хранилища отвечает `mapProjectStoreError`: ручка их не разбирает.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { errorResponse, jsonResponse, parseJsonBody } from "../../../HostKitCore/server/http"
import type { ProjectStore } from "../project-store"
import type { ProjectListResponse, ProjectSectionResponse, ProjectShadowPutResponse, ProjectShadowResponse } from "../protocol"
import { clearScheduleShadow, readScheduleShadow, writeScheduleShadow } from "../schedule-shadow"
import { sweepStaleRenderTemps } from "../stale-render-temps"
import { mapProjectStoreError } from "./route-errors"
import { readStringFields, refuse, withErrors, type Route, type RouteHandler } from "./route-kit"

/** Показать папку в файловом менеджере системы, где идёт сервер. */
export const revealCommand = (aPlatform: string, aDir: string): [string, string] => [
  aPlatform === "win32" ? "explorer.exe" : aPlatform === "darwin" ? "open" : "xdg-open", aDir,
]

export interface ProjectRoutesDeps {
  readonly projectStore: ProjectStore
  readonly rememberNewProjectDefaults: (aValue: unknown) => unknown
  /** Хук ручки rename: отпустить держателей старого пути в этом процессе (до первого `fs.rename`). */
  readonly beforeProjectRename: (aOldPath: string) => Promise<void>
}

const query = (aUrl: URL, aName: string): string => aUrl.searchParams.get(aName) ?? ""

export const createProjectRoutes = (aDeps: ProjectRoutesDeps): readonly Route[] => {
  const { projectStore, rememberNewProjectDefaults, beforeProjectRename } = aDeps
  const projects = (aHandler: RouteHandler): RouteHandler => withErrors(mapProjectStoreError, aHandler)

  /**
   * F-0011: opening a schedule is also the moment to collect the render pipeline's own
   * leftovers next to it. Its working copies must live in the source directory (Gnaural
   * resolves generators and PCM relative to the schedule), and the `finally` that deletes them
   * does not run when the app is killed mid-render — the owner's folder had ~14 of them.
   * Fire-and-forget and deliberately narrow (see sweepStaleRenderTemps): only our own
   * `<prefix>-<pid>-<uuid>.gnaural` shape, only older than the grace period, never the editor's
   * atomic-save temp.
   * PTF2.2: с переездом копий подметается и <папка проекта>/tmp — а папка исходника продолжает
   * подметаться всегда: там лежит наследие прошлых версий и запасной путь PTF-D1.
   */
  const sweepRenderTemps = (aSourcePath: string): void => {
    void projectStore.resolveTempDir(aSourcePath)
      .catch(() => null)
      .then((aProjectTempDir) => sweepStaleRenderTemps(aSourcePath, Date.now(), undefined, aProjectTempDir))
      .then((aSwept) => {
        if (aSwept.removed > 0) {
          console.log(`[render-temps] collected ${aSwept.removed} stale working cop(ies), freed ${Math.round(aSwept.freedBytes / 1024)} KiB`)
        }
      })
      .catch(() => undefined)
  }

  // shadow-model SM2.1 (SM-D1/SM-D6): the schedule shadow. Thin mapping onto schedule-shadow.ts —
  // the route resolves the project and hands over its dir and source path, nothing else. The hash
  // is computed server-side on both read and write, so «is this the same file» has exactly one
  // definition (SM-D3).
  const requireShadowTarget = async (aId: string): Promise<{ dir: string; source: string }> => {
    const info = await projectStore.getProject(aId)
    return info === null ? refuse(404, "Unknown project") : { dir: info.dir, source: info.source.path }
  }

  // new-project NP2.1 (NP-D2, NP-D3): проект по умолчанию. `create-default` — старт программы:
  // создаёт noname из заготовки, если файла нет, и в любом случае отдаёт путь, который клиент
  // открывает через selectExternalPath. `reset-default` — «Очистить» из Проект→Новый: сносит папку
  // проекта вместе с журналом и переписывает файл той же заготовкой.
  //
  // Умолчания нового проекта живут в клиентских Настройках (NP-D16) и приходят В ТЕЛЕ запроса
  // ОДНИМ объектом `defaults` — сервер своих не знает и ничего не подставляет; форму проверяет
  // projectStore (400 на любое отсутствующее или негодное поле). Ту же форму NP2.5 переиспользует
  // для хранимых умолчаний под `--fallback-duration`, поэтому поле одно и называется так же.
  const defaultProject = (aAct: (aDefaults: unknown) => Promise<unknown>): RouteHandler => projects(async ({ request }) => {
    const body = await parseJsonBody(request)
    const defaults = isRecord(body) ? body.defaults : undefined
    // NP2.5 (NP-D20): «та же ручка, что кормит create-default». Умолчания запоминаются ЗДЕСЬ, до
    // обращения к стору: клиент присылает их на старте программы, и это самый ранний момент, в
    // который у сервера вообще появляется чем подставить `--fallback-duration`. Негодная форма
    // не пишется (rememberNewProjectDefaults молчит) и отказом станет ниже — своим, из стора, с
    // его сообщением: двух разных 400 на одну и ту же проверку быть не должно.
    rememberNewProjectDefaults(defaults)
    return jsonResponse(await aAct(defaults))
  })

  return [
    {
      path: "projects",
      methods: {
        GET: projects(async () => {
          const payload: ProjectListResponse = { projects: await projectStore.listProjects() }
          return jsonResponse(payload)
        }),
        DELETE: projects(async ({ url }) => {
          await projectStore.deleteProject(query(url, "id"))
          return new Response(null, { status: 204 })
        }),
      },
    },
    {
      path: "projects/open",
      methods: {
        POST: projects(async ({ request }) => {
          const { path } = await readStringFields(request, ["path"], "path must be provided as a string")
          const opened = await projectStore.openProject(path)
          sweepRenderTemps(path)
          return jsonResponse(opened)
        }),
      },
    },
    { path: "projects/create-default", methods: { POST: defaultProject((aDefaults) => projectStore.createDefaultProject(aDefaults)) } },
    { path: "projects/reset-default", methods: { POST: defaultProject((aDefaults) => projectStore.resetDefaultProject(aDefaults)) } },
    {
      path: "projects/info",
      methods: {
        GET: projects(async ({ url }) => {
          const info = await projectStore.getProject(query(url, "id"))
          return info === null ? errorResponse(404, "Project not found") : jsonResponse(info)
        }),
      },
    },
    {
      path: "projects/section",
      methods: {
        GET: projects(async ({ url }) => {
          const id = query(url, "id")
          const name = query(url, "name")
          const payload: ProjectSectionResponse = { id, name, value: await projectStore.getSection(id, name) }
          return jsonResponse(payload)
        }),
        POST: projects(async ({ request }) => {
          const body = await readStringFields(request, ["id", "name"], "id and name must be provided as strings")
          return jsonResponse(await projectStore.putSection(body.id, body.name, body.value ?? null))
        }),
      },
    },
    {
      path: "projects/shadow",
      methods: {
        GET: projects(async ({ url }) => {
          const id = query(url, "id")
          const target = await requireShadowTarget(id)
          const state = await readScheduleShadow(target.dir, target.source)
          const payload: ProjectShadowResponse = {
            id,
            shadow: state.shadow === null
              ? null
              : { sourceHash: state.shadow.sourceHash, savedAtMs: state.shadow.savedAtMs, schedule: state.shadow.schedule },
            currentHash: state.currentHash,
            currentBytes: state.currentBytes,
            matchesSource: state.matchesSource,
          }
          return jsonResponse(payload)
        }),
        POST: projects(async ({ request }) => {
          const { id, schedule } = await readStringFields(request, ["id"], "id must be provided as a string")
          const target = await requireShadowTarget(id)
          if (schedule === null || schedule === undefined) {
            await clearScheduleShadow(target.dir)
            const cleared: ProjectShadowPutResponse = { id, sourceHash: null }
            return jsonResponse(cleared)
          }
          const written = await writeScheduleShadow(target.dir, target.source, schedule)
          const payload: ProjectShadowPutResponse = { id, sourceHash: written.sourceHash }
          return jsonResponse(payload)
        }),
      },
    },
    {
      path: "projects/relink",
      methods: {
        POST: projects(async ({ request }) => {
          const { id, path } = await readStringFields(request, ["id", "path"], "id and path must be provided as strings")
          return jsonResponse(await projectStore.relinkProject(id, path))
        }),
      },
    },
    // new-project NP2.2 (NP-D4): «Сохранить как» — копия документа И папки проекта под новым путём.
    // Форма тела та же, что у relink (`id` в теле), только вместо нового имени ИСТОЧНИКА приходит
    // путь копии. Каталог по умолчанию (`documents/`) предлагает КЛИЕНТ (NP-D1) — сервер принимает
    // любой абсолютный путь и своего не подставляет; всё остальное (расширение, скрытое имя,
    // коллизии файла и папки проекта) проверяет projectStore, маршрут только раскладывает статусы.
    {
      path: "projects/copy",
      methods: {
        POST: projects(async ({ request }) => {
          const { id, targetPath } = await readStringFields(request, ["id", "targetPath"], "id and targetPath must be provided as strings")
          return jsonResponse(await projectStore.copyProject(id, targetPath))
        }),
      },
    },
    // new-project NP2.3 (NP-D5): «Переименовать» — документ И папка проекта под новым именем одной
    // серверной операцией. Форму имени, коллизии и порядок шагов проверяет projectStore; маршрут
    // отвечает ровно за то, чего стор знать не может, — за держателей СТАРОГО пути в этом процессе.
    // Они отпускаются в хуке, до первого `fs.rename`, иначе Windows отвечает EPERM/EBUSY.
    // GCY3.6 (GCY-D25): держатели — сессия движка, вотчер расписания и запись редактора — живут в модуле
    // (server-module.ts, beforeProjectRename), в одной области с обработчиком событий сессии, который
    // делит с ними `sessionWatchedPath`.
    {
      path: "projects/rename",
      methods: {
        POST: projects(async ({ request }) => {
          const { id, newName } = await readStringFields(request, ["id", "newName"], "id and newName must be provided as strings")
          return jsonResponse(await projectStore.renameProject(id, newName, { beforeRename: beforeProjectRename }))
        }),
      },
    },
    // project-store PR5.1 (PR-D10): the whole project as one portable text bundle.
    {
      path: "projects/export",
      methods: {
        GET: projects(async ({ url }) => {
          const id = query(url, "id")
          const bundle = await projectStore.exportProject(id)
          return new Response(`${JSON.stringify(bundle, null, 2)}\n`, {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "content-disposition": `attachment; filename="${encodeURIComponent(id)}.scpexport.json"`,
            },
          })
        }),
      },
    },
    // project-store PR5.2 (PR-D10): import a bundle; conflict -> 409 unless overwrite.
    {
      path: "projects/import",
      methods: {
        POST: projects(async ({ request }) => {
          const body = await parseJsonBody(request)
          if (!isRecord(body) || body.bundle === undefined) return errorResponse(400, "bundle must be provided")
          return jsonResponse(await projectStore.importProject(body.bundle, body.overwrite === true))
        }),
      },
    },
    // project-store PR4.3: reveal the project folder in the OS file manager (local desktop host).
    {
      path: "projects/reveal",
      methods: {
        POST: projects(async ({ request }) => {
          const { id } = await readStringFields(request, ["id"], "id must be provided as a string")
          const info = await projectStore.getProject(id)
          if (info === null) return errorResponse(404, "Project not found")
          const command = revealCommand(process.platform, info.dir)
          try {
            // explorer.exe exits non-zero even on success — fire and forget.
            Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
          } catch {
            return errorResponse(501, `No file manager to show the folder with: ${command[0]} did not start`)
          }
          return new Response(null, { status: 204 })
        }),
      },
    },
  ]
}
