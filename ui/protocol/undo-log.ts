// gnauralcity GCY3.1 (GCY-D23): часть протокола GnauralCore (точка входа — `./index.ts`) —
// журнал правок проекта (undo-log) — коммиты, ссылки, ветки, GC.
// Перенесено из прежнего общего `SharedPasCore/ts/protocol.ts` без изменения кода.

// undo-versioned-log (VL3.1, VL-D4): the per-project append-only commit log — the versioned
// replacement for the whole-journal undo.json transport (fully removed at undo-legacy-removal).
// Server core is MindWaveCore/server/version-log-store.ts; REST /api/projects/undo-log*.
// A commit is content-opaque for the server: payload semantics live in the editor (VL-D1).
export type ProjectUndoLogCommitType = "snapshot" | "delta" | "meta"

export interface ProjectUndoLogCommitInput {
  readonly cid: string
  /** cid of the parent commit; null only for the root of an empty log (S3). */
  readonly parent: string | null
  readonly type: ProjectUndoLogCommitType
  readonly atMs: number
  readonly payload: unknown
}

export interface ProjectUndoLogCommit extends ProjectUndoLogCommitInput {
  /** Server-assigned, strictly increasing in write order (S4). */
  readonly seq: number
}

export interface ProjectUndoLogRefs {
  readonly main: string | null
  readonly head: string | null
  readonly tags: Readonly<Record<string, string>>
}

/** GC limits (VL-D6): 0/absent = unlimited; the client forwards the editor's undo settings. */
export interface ProjectUndoLogGcPolicy {
  readonly maxCommits?: number
  readonly maxAgeMs?: number
  readonly maxBytes?: number
}

// journal-first JF4.2 (JF-D23): a call used to be able to address a SECOND log — the per-track
// editor's draft journal in `<project>/track-drafts/<name>/` — through a `log` parameter. Drafts are
// gone (one document, one journal), so the parameter went with them: a project has exactly one undo
// log, and there is no name to give.
export interface ProjectUndoLogAppendRequest {
  readonly id: string
  readonly commits: readonly ProjectUndoLogCommitInput[]
  /** Move refs.main to the last batch commit present in the log after the call (S5). */
  readonly advanceMain?: boolean
  readonly gc?: ProjectUndoLogGcPolicy
}

/** 200 on full acceptance; 409 with the SAME body when the batch was cut at rejectedFrom (S3 —
 *  the accepted prefix IS persisted, the client reconciles by re-reading the chain). */
export interface ProjectUndoLogAppendResponse {
  readonly id: string
  readonly appended: number
  readonly skipped: number
  readonly rejectedFrom: string | null
  readonly refs: ProjectUndoLogRefs
}

export interface ProjectUndoLogChainResponse {
  readonly id: string
  /** Newest-first: commits[0] is `from`, each next one is the parent of the previous. */
  readonly commits: readonly ProjectUndoLogCommit[]
  readonly refs: ProjectUndoLogRefs
  readonly hasMore: boolean
}

export interface ProjectUndoLogRefsRequest {
  readonly id: string
  readonly main?: string | null
  readonly head?: string | null
  /** name -> cid to set, name -> null to delete the tag (VL-D9). */
  readonly tags?: Readonly<Record<string, string | null>>
}

export interface ProjectUndoLogRefsResponse {
  readonly id: string
  readonly refs: ProjectUndoLogRefs
}

export interface ProjectUndoLogClearRequest {
  readonly id: string
}

// undo-orphan-branches (OB-D1/OB-D5): abandoned lines of the log — flat tips, newest first.
// GET /api/projects/undo-log/branches lists them; the branch content itself is read with the
// ordinary chain GET (from=tip&limit=commits). POST /api/projects/undo-log/delete-branch removes
// exactly the tip's exclusive suffix (409 when a tag protects it).
export interface ProjectUndoLogBranch {
  readonly tip: string
  /** Nearest {main, head}-reachable ancestor, or null (graft/cut root); not part of the chain. */
  readonly forkParent: string | null
  /** Chain length above forkParent. */
  readonly commits: number
  /** What delete-branch would remove — the suffix owned by this tip alone. */
  readonly exclusiveCommits: number
  readonly fromMs: number
  readonly toMs: number
  readonly snapshots: number
  /** Tag names pointing into the chain (GC-protection badges; they also block deletion). */
  readonly tags: readonly string[]
}

export interface ProjectUndoLogBranchesResponse {
  readonly id: string
  readonly branches: readonly ProjectUndoLogBranch[]
}

export interface ProjectUndoLogDeleteBranchRequest {
  readonly id: string
  readonly tip: string
}

export interface ProjectUndoLogDeleteBranchResponse {
  readonly id: string
  readonly deleted: number
}
