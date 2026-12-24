// undo-versioned-log VL3.1 (VL-D4): the append-only commit log. Thin 1:1 mapping onto
// version-log-store — the routes validate transport shapes only, all semantics live (and are
// spec-tested) in the store.
import { isRecord } from "../../../SharedPasCore/ts/json-line"
import { jsonResponse } from "../../../HostKitCore/server/http"
import type { ProjectStore } from "../project-store"
import type {
  ProjectUndoLogAppendResponse,
  ProjectUndoLogBranchesResponse,
  ProjectUndoLogChainResponse,
  ProjectUndoLogDeleteBranchResponse,
  ProjectUndoLogRefsResponse,
} from "../protocol"
import { perfLog, perfNow } from "../undo-log-perf-log"
import type { VersionLogCommitInput, VersionLogGcPolicy, VersionLogRefsPatch, VersionLogStore } from "../version-log-store"
import { mapProjectStoreError } from "./route-errors"
import { readStringFields, refuse, withErrors, type Route, type RouteHandler } from "./route-kit"

export interface UndoLogRoutesDeps {
  readonly projectStore: ProjectStore
  readonly versionLogStore: VersionLogStore
  readonly resolveUndoLogDir: (aProjectId: string) => Promise<string | null>
  readonly journalSrvDiag: (aWhat: string, aFields: Record<string, string | number | boolean>) => void
}

/** Операция над журналом известного проекта. */
interface UndoLogOperation {
  readonly id: string
  readonly logDir: string
  readonly perfStart: number
  readonly url: URL
  /** Тело POST-операции; у чтения — пустое. */
  readonly body: Readonly<Record<string, unknown>>
}

const TAGS_SHAPE = "tags must be an object of name -> cid|null"

const gcPolicyOf = (aRaw: unknown): VersionLogGcPolicy | undefined =>
  isRecord(aRaw)
    ? {
        ...(typeof aRaw.maxCommits === "number" ? { maxCommits: aRaw.maxCommits } : {}),
        ...(typeof aRaw.maxAgeMs === "number" ? { maxAgeMs: aRaw.maxAgeMs } : {}),
        ...(typeof aRaw.maxBytes === "number" ? { maxBytes: aRaw.maxBytes } : {}),
      }
    : undefined

/** Указатель из тела: нет поля — «не менять», null — снять. */
const refOf = (aBody: Readonly<Record<string, unknown>>, aName: "main" | "head"): Partial<Record<"main" | "head", string | null>> => {
  if (!(aName in aBody)) return {}
  const cid = aBody[aName]
  return cid === null || typeof cid === "string" ? { [aName]: cid } : refuse(400, `${aName} must be a cid string or null`)
}

const tagsOf = (aRaw: unknown): Record<string, string | null> | undefined => {
  if (aRaw === undefined) return undefined
  if (!isRecord(aRaw)) return refuse(400, TAGS_SHAPE)
  const tags: Record<string, string | null> = {}
  for (const [name, cid] of Object.entries(aRaw)) {
    if (cid !== null && typeof cid !== "string") return refuse(400, TAGS_SHAPE)
    tags[name] = cid
  }
  return tags
}

export const createUndoLogRoutes = (aDeps: UndoLogRoutesDeps): readonly Route[] => {
  const { projectStore, versionLogStore, resolveUndoLogDir, journalSrvDiag } = aDeps

  const requireLogDir = async (aId: string): Promise<string> => {
    if ((await projectStore.getProject(aId)) === null) refuse(404, "Project not found")
    return (await resolveUndoLogDir(aId)) ?? refuse(400, "Invalid log name")
  }
  /** Чтение: id проекта — в запросе. */
  const reading = (aAct: (aOperation: UndoLogOperation) => Promise<Response>): RouteHandler => withErrors(mapProjectStoreError, async ({ url }) => {
    const perfStart = perfNow()
    const id = url.searchParams.get("id") ?? ""
    return await aAct({ id, logDir: await requireLogDir(id), perfStart, url, body: {} })
  })
  /** Операция: id проекта — в теле. */
  const writing = (aAct: (aOperation: UndoLogOperation) => Promise<Response>): RouteHandler => withErrors(mapProjectStoreError, async ({ request, url }) => {
    const perfStart = perfNow()
    const body = await readStringFields(request, ["id"], "id must be provided as a string")
    return await aAct({ id: body.id, logDir: await requireLogDir(body.id), perfStart, url, body })
  })

  const readChain = reading(async ({ id, logDir, perfStart, url }) => {
    const from = url.searchParams.get("from") ?? "main"
    const limitRaw = url.searchParams.get("limit")
    const limit = limitRaw === null ? undefined : Number(limitRaw)
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) refuse(400, "limit must be a non-negative number")

    const untilType = url.searchParams.get("untilType")
    if (untilType !== null && untilType !== "snapshot" && untilType !== "delta" && untilType !== "meta") {
      return refuse(400, "untilType must be snapshot, delta or meta")
    }

    const chain = await versionLogStore.readChain(logDir, {
      from,
      ...(limit === undefined ? {} : { limit }),
      ...(untilType === null ? {} : { untilType }),
    })
    const payload: ProjectUndoLogChainResponse = { id, commits: chain.commits, refs: chain.refs, hasMore: chain.hasMore }
    perfLog("GET undo-log (handler)", perfStart, { commits: chain.commits.length })
    journalSrvDiag("chain read", { commits: chain.commits.length, hasMore: chain.hasMore, main: String(chain.refs.main), head: String(chain.refs.head) })
    return jsonResponse(payload)
  })

  // undo-orphan-branches (OB-D5): the abandoned-branches listing is the one GET sub-verb.
  const listBranches = reading(async ({ id, logDir, perfStart }) => {
    const branches = await versionLogStore.listBranches(logDir)
    const payload: ProjectUndoLogBranchesResponse = { id, branches }
    perfLog("GET undo-log/branches (handler)", perfStart, { branches: branches.length })
    return jsonResponse(payload)
  })

  const append = writing(async ({ id, logDir, perfStart, body }) => {
    if (!Array.isArray(body.commits)) return refuse(400, "commits must be an array")
    const commits = body.commits as VersionLogCommitInput[]
    const advanceMain = body.advanceMain === true
    const first = String((commits as { cid?: string }[])[0]?.cid)

    // JLR1.1 (JLR-D2): the IN line. Without it a request that reached the handler and hung is
    // indistinguishable from one that never left the client — exactly the gap that kept the
    // F-0024 root cause a guess. Paired with the OUT line below by cid of the first commit.
    journalSrvDiag("append IN", { sent: commits.length, first, advanceMain })

    const gc = gcPolicyOf(body.gc)
    const result = await versionLogStore.append(logDir, commits, { advanceMain, ...(gc === undefined ? {} : { gc }) })
    const payload: ProjectUndoLogAppendResponse = {
      id,
      appended: result.appended,
      skipped: result.skipped,
      rejectedFrom: result.rejectedFrom,
      refs: result.refs,
    }
    perfLog("POST undo-log/append (handler)", perfStart, { commits: commits.length, appended: result.appended })
    // JF7.5 (owner: «протоколировать… события в бекэнде»): the journal's server half, in the
    // same trail as the client's — so one file answers «did the edit reach the log».
    journalSrvDiag("append", {
      sent: commits.length,
      appended: result.appended,
      skipped: result.skipped,
      rejectedFrom: String(result.rejectedFrom),
      advanceMain,
      first,
      refsMain: String(result.refs.main),
      refsHead: String(result.refs.head),
      ms: Math.round(perfNow() - perfStart),
    })
    // S3: the accepted prefix IS persisted — a cut batch answers 409 with the same body.
    return jsonResponse(payload, result.rejectedFrom === null ? 200 : 409)
  })

  const putRefs = writing(async ({ id, logDir, perfStart, body }) => {
    const main = refOf(body, "main")
    const head = refOf(body, "head")
    const tags = tagsOf(body.tags)
    const patch: VersionLogRefsPatch = { ...main, ...head, ...(tags === undefined ? {} : { tags }) }
    const refs = await versionLogStore.putRefs(logDir, patch)
    const payload: ProjectUndoLogRefsResponse = { id, refs }
    perfLog("POST undo-log/refs (handler)", perfStart)
    journalSrvDiag("refs", { main: String(refs.main), head: String(refs.head), tags: Object.keys(refs.tags ?? {}).length })
    return jsonResponse(payload)
  })

  const clear = writing(async ({ logDir, perfStart }) => {
    await versionLogStore.clear(logDir)
    perfLog("POST undo-log/clear (handler)", perfStart)
    journalSrvDiag("CLEAR (whole log deleted)", {})
    return new Response(null, { status: 204 })
  })

  const deleteBranch = writing(async ({ id, logDir, perfStart, body }) => {
    if (typeof body.tip !== "string") return refuse(400, "tip must be provided as a string")
    // OB-D3: 409 when the tip is not a branch tip or a tag protects its exclusive suffix.
    const deleted = await versionLogStore.deleteBranch(logDir, body.tip)
    const payload: ProjectUndoLogDeleteBranchResponse = { id, deleted }
    journalSrvDiag("delete-branch", { tip: body.tip, deleted })
    perfLog("POST undo-log/delete-branch (handler)", perfStart, { deleted })
    return jsonResponse(payload)
  })

  return [
    { path: "projects/undo-log", methods: { GET: readChain } },
    { path: "projects/undo-log/branches", methods: { GET: listBranches } },
    { path: "projects/undo-log/append", methods: { POST: append } },
    { path: "projects/undo-log/refs", methods: { POST: putRefs } },
    { path: "projects/undo-log/clear", methods: { POST: clear } },
    { path: "projects/undo-log/delete-branch", methods: { POST: deleteBranch } },
    // Незнакомая операция (клиент новее сервера) — отказ этой ручки, а не «маршрута нет»; запрос проверяется тем же порядком.
    { path: "projects/undo-log/*", methods: { POST: writing(async () => refuse(404, "Unknown undo-log operation")) } },
  ]
}
