// gnauralcity GCY3.1 (GCY-D23): часть протокола GnauralCore (точка входа — `./index.ts`) —
// сущность «Проект»: папка, секции, тень расписания, перепривязка, импорт, корень данных.
// Перенесено из прежнего общего `SharedPasCore/ts/protocol.ts` без изменения кода.

// project-store (PR-D5): the "Project" entity — a per-source-file folder under the user-data root
// holding subsystem-owned sections (project.scp.json) and the undo-log commit log. Server core is
// MindWaveCore/server/project-store.ts; the UI talks REST /api/projects*. Defined once here so
// server and UI never drift.
export type ProjectSourceStatus = "ok" | "missing"

export interface ProjectSourceInfo {
  readonly path: string
  readonly sizeBytes: number | null
  readonly modifiedAtMs: number | null
}

export interface ProjectInfo {
  readonly id: string
  readonly dir: string
  readonly source: ProjectSourceInfo
  readonly sourceStatus: ProjectSourceStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly sections: readonly string[]
  /** undo-global-journal UG4.2 (req 6) + undo-legacy-removal UR-D3: on-disk size of the
   *  project's undo-log/ folder (null = none). */
  readonly undoJournalBytes: number | null
  /** project-temp-files PTF3.1 (owner 2026-08-10: «их размер учитывался при подсчёте места,
   *  занимаемого проектом»): the project folder on disk, recursively — journal, shadow, sections AND
   *  the render working copies that now live in its `tmp/`. The caches keyed by the same source live
   *  elsewhere and are added by the caller, which already holds the cache summary. */
  readonly projectBytes: number
  /** ui-profiles UIP-D15: the project's own view (section `ownView`), key name → stored string. Absent — it has none. */
  readonly ownView?: Readonly<Record<string, string>>
}

export interface ProjectOpenRequest {
  readonly path: string
}

export interface ProjectListResponse {
  readonly projects: readonly ProjectInfo[]
}

export interface ProjectSectionResponse {
  readonly id: string
  readonly name: string
  readonly value: unknown
}

export interface ProjectSectionPutRequest {
  readonly id: string
  readonly name: string
  /** null removes the section (a project stores only its own overrides, PR-D13). */
  readonly value: unknown
}

// shadow-model (SM2.1, SM-D6): the schedule SHADOW — a per-project sidecar carrying the schedule
// WITH point ids, so ids survive a restart without being re-minted and positionally re-attached.
// The shadow is authoritative for IDENTITY and HISTORY; the `.gnaural` stays authoritative for
// CONTENT (SM-D1), and `sourceHash` is what tells the two apart.
export interface ProjectShadowResponse {
  readonly id: string
  /** Stored shadow, or null when there is none (fresh machine, first open). */
  readonly shadow: { readonly sourceHash: string; readonly savedAtMs: number; readonly schedule: unknown } | null
  /** Hash of the source file right now — null when the file is gone. */
  readonly currentHash: string | null
  readonly currentBytes: number | null
  /** true = the shadow describes the file's CURRENT content, so its ids may be used as they are. */
  readonly matchesSource: boolean
}

export interface ProjectShadowPutRequest {
  readonly id: string
  /** The schedule in `toScheduleWithIds()` shape; null clears the shadow. */
  readonly schedule: unknown
}

export interface ProjectShadowPutResponse {
  readonly id: string
  /** The hash the shadow was stamped with — null when the source file could not be read. */
  readonly sourceHash: string | null
}

export interface ProjectRelinkRequest {
  readonly id: string
  readonly path: string
}

/** PR5.2 (PR-D10): import a text export bundle; the bundle shape is validated server-side. */
export interface ProjectImportRequest {
  readonly bundle: unknown
  /** Replace an existing project for the same source file (the 409-conflict escape hatch). */
  readonly overwrite?: boolean
}

export interface ProjectSettings {
  readonly userDataRoot: string
}

export interface ProjectsMigrationSummary {
  readonly copied: number
  readonly skipped: number
}

export interface ProjectSettingsPatchRequest {
  /** '' resets to the built-in default (%LOCALAPPDATA%\KKSoundCore). */
  readonly userDataRoot: string
  /** PR3.2: copy the projects tree from the previous root into the new one before switching.
   *  Existing destination folders are skipped; the old root is never deleted. */
  readonly migrate?: boolean
}

export interface ProjectSettingsResponse {
  readonly userDataRoot: string
  /** The root the server actually uses: the configured value, or the built-in default when unset. */
  readonly effectiveUserDataRoot: string
  /** Present when the PATCH ran a migration. */
  readonly migrated?: ProjectsMigrationSummary
}
