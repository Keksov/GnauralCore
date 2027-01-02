// ui-profiles UIP2.2 (UIP-D5, UIP-D6, UIP-D7): the server's part of applying a view profile — take the projects' own
// view away, keeping a copy, and give it back.
//
// The page applies a profile by reloading itself, so an application has two halves, and anything may happen between
// them. Hence the copy has two files, never one with a mark inside:
//
//   previous-view.unfinished — written BEFORE the first project is touched; while it exists, a new application is
//                              refused, and the page asks: carry on or go back;
//   previous-view.finished   — the same file renamed once the page has come up with the new view: «Return the previous
//                              view». Renaming it replaces the copy of the application before, so that one is lost only
//                              when the next has really finished.
//
// No copy — nothing is taken away. Every operation can be repeated: an interrupted one is carried on by asking again.
import { readFile, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"

import { isRecord } from "../../SharedPasCore/ts/json-line"
import { isProjectStoreError, projectIdentityKey, renameOverBusyTarget, writeTextFileAtomic, type ProjectStore } from "./project-store"
import type { UiViewSwitchRequest, UiViewSwitchResult, UiViewSwitchState, UiViewSwitchTarget, UiViewValues } from "./protocol"
import { FINISHED_COPY_NAME, UI_PROFILES_DIR_NAME, UiProfileStoreError, UNFINISHED_COPY_NAME } from "./ui-profile-store"

/** The sections of a project that are its own view; everything else in the project is not touched. */
// `ownView` (UIP-D15) — the values of the common view's keys the project has for itself; the rest work over it.
export const OWN_VIEW_SECTIONS = ["ownView", "panelLayout", "waveform", "overallGraphs"] as const

const COPY_KIND = "gnaural-previous-ui-view"
const COPY_SCHEMA_VERSION = 1

interface SavedProjectView {
  readonly id: string
  readonly sourcePath: string
  /**
   * Only the sections it had; none of the others may be there after the return. Empty for a project that had no view of
   * its own: one opened since the application has been given the new view as its own, and the return must take it away.
   */
  readonly sections: Readonly<Record<string, unknown>>
}

interface PreviousView {
  readonly kind: typeof COPY_KIND
  readonly schemaVersion: typeof COPY_SCHEMA_VERSION
  readonly takenAt: string
  readonly target: UiViewSwitchTarget
  /** The common view before the application, by key names. */
  readonly previous: UiViewValues
  readonly projects: readonly SavedProjectView[]
  /** Projects that could not be read when the copy was taken: their view stays theirs. */
  readonly unread: number
  /**
   * UIP-D15: applied to one project — the view it is given as its own, and the common view is not touched. Absent: the
   * common view is replaced (also in the copies written before UIP-D15, whatever their scope was).
   */
  readonly ownView?: UiViewValues
}

export interface UiViewSwitch {
  readonly state: () => Promise<UiViewSwitchState>
  /** Write the copy, then take the own view of one project, of all, or of none. Answers how many were left out. */
  readonly begin: (aRequest: UiViewSwitchRequest) => Promise<UiViewSwitchResult>
  /** Carry on an interrupted application: take away what is still there. */
  readonly resume: () => Promise<UiViewSwitchResult>
  /** Give the projects their view back from the newest copy; the copy stays until `settle`. */
  readonly giveBack: () => Promise<UiViewSwitchResult>
  /**
   * The page has come up: with the new view (`applied`) or with the previous one (`returned`). The copy is named by its
   * time, so that a request sent twice cannot take the next copy for its own.
   */
  readonly settle: (aOutcome: "applied" | "returned", aTakenAt: string) => Promise<void>
}

export interface UiViewSwitchOptions {
  readonly resolveUserDataRoot: () => string
  readonly projectStore: Pick<ProjectStore, "readOwnSections" | "swapSections">
}

const isValues = (aValue: unknown): aValue is UiViewValues =>
  isRecord(aValue) && Object.values(aValue).every((aItem) => typeof aItem === "string")

const isTarget = (aValue: unknown): aValue is UiViewSwitchTarget =>
  isRecord(aValue) && (aValue.name === null || typeof aValue.name === "string") && isValues(aValue.values)

/** The body of `begin`; null — not that shape. */
export const checkUiViewSwitchRequest = (aRaw: unknown): UiViewSwitchRequest | null => {
  if (!isRecord(aRaw) || !isTarget(aRaw.target) || !isValues(aRaw.previous)) return null
  const { scope, projectId } = aRaw
  if (scope === "project" ? typeof projectId !== "string" || !isValues(aRaw.ownView) : scope !== "all" && scope !== "none") return null
  return {
    target: { name: aRaw.target.name, values: aRaw.target.values },
    previous: aRaw.previous,
    ...(scope === "project"
      ? { scope, projectId: projectId as string, ownView: aRaw.ownView as UiViewValues }
      : { scope: scope as "all" | "none" }),
  }
}

const isPreviousView = (aValue: unknown): aValue is PreviousView =>
  isRecord(aValue) && aValue.kind === COPY_KIND && aValue.schemaVersion === COPY_SCHEMA_VERSION &&
  typeof aValue.takenAt === "string" && isTarget(aValue.target) && isValues(aValue.previous) && typeof aValue.unread === "number" &&
  (aValue.ownView === undefined || isValues(aValue.ownView)) &&
  Array.isArray(aValue.projects) &&
  aValue.projects.every((aItem) => isRecord(aItem) && typeof aItem.id === "string" && typeof aItem.sourcePath === "string" && isRecord(aItem.sections))

export const createUiViewSwitch = (aOptions: UiViewSwitchOptions): UiViewSwitch => {
  const { projectStore } = aOptions
  const pathOf = (aName: string): string => join(resolve(aOptions.resolveUserDataRoot()), UI_PROFILES_DIR_NAME, aName)

  /** A copy, or null when there is none. One that is not ours or is spoilt is put aside: it must not lock the profiles forever. */
  const readCopy = async (aName: string): Promise<PreviousView | null> => {
    const path = pathOf(aName)
    let text: string
    try {
      text = await readFile(path, "utf8")
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return null
      throw error
    }
    try {
      const value = JSON.parse(text) as unknown
      if (isPreviousView(value)) return value
    } catch {
      // Falls through: not JSON is the same as not a copy.
    }
    const aside = `${path}.broken-${Date.now()}`
    console.error(`[ui-profiles] the copy of the previous view cannot be understood, moved to ${aside}`)
    await rename(path, aside)
    return null
  }

  const requireCopy = async (...aNames: readonly string[]): Promise<PreviousView> => {
    for (const name of aNames) {
      const copy = await readCopy(name)
      if (copy !== null) return copy
    }
    throw new UiProfileStoreError(404, "There is no previous view to go back to")
  }

  const none = (): Record<string, null> => Object.fromEntries(OWN_VIEW_SECTIONS.map((aName) => [aName, null]))

  /** Run `aJob` for every project, one after another; a project that refuses is counted and does not stop the rest. */
  const countRefusals = async (aProjects: readonly SavedProjectView[], aJob: (aProject: SavedProjectView) => Promise<void>): Promise<number> => {
    let refused = 0
    for (const project of aProjects) {
      try {
        await aJob(project)
      } catch (error) {
        refused += 1
        console.warn(`[ui-profiles] project ${project.id} is left as it is: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return refused
  }

  /**
   * UIP-D15: the one project it is all about could not be changed. Counted among the skipped, it would look applied; not
   * 409 — the page reads that as «an earlier application is not finished».
   */
  const refuseOne = (aError: unknown): never => {
    throw new UiProfileStoreError(503, `The project could not be changed: ${aError instanceof Error ? aError.message : String(aError)}`)
  }

  const takeAway = async (aCopy: PreviousView): Promise<UiViewSwitchResult> => {
    const { takenAt, unread, ownView, projects } = aCopy
    if (ownView === undefined) {
      return { takenAt, skipped: unread + await countRefusals(projects, (aProject) => projectStore.swapSections(aProject.id, none())) }
    }
    let gone = 0
    for (const project of projects) {
      try {
        await projectStore.swapSections(project.id, { ...none(), ownView })
      } catch (error) {
        // Deleted since: nothing to wait for, and the copy must not lock the profiles.
        if (!isProjectStoreError(error) || error.status !== 404) refuseOne(error)
        gone += 1
      }
    }
    return { takenAt, skipped: gone }
  }

  // One operation at a time: a second page's request waits and then meets the copy of the first.
  let running: Promise<unknown> = Promise.resolve()
  const alone = <T>(aJob: () => Promise<T>): Promise<T> => {
    const next = running.then(aJob, aJob)
    running = next.catch(() => undefined)
    return next
  }

  return {
    state: () => alone(async () => {
      for (const [name, state] of [[UNFINISHED_COPY_NAME, "unfinished"], [FINISHED_COPY_NAME, "finished"]] as const) {
        const copy = await readCopy(name)
        if (copy !== null) {
          return { state, takenAt: copy.takenAt, target: copy.target, previous: copy.previous, commonKept: copy.ownView !== undefined }
        }
      }
      return { state: "none" }
    }),

    begin: (aRequest) => alone(async () => {
      if (await readCopy(UNFINISHED_COPY_NAME) !== null) {
        throw new UiProfileStoreError(409, "The previous application of a view profile is not finished")
      }
      const { projects, unread } = aRequest.scope === "none"
        ? { projects: [], unread: 0 }
        : await projectStore.readOwnSections(OWN_VIEW_SECTIONS, aRequest.scope === "project" ? aRequest.projectId : undefined)
      const ownView = aRequest.scope === "project" ? aRequest.ownView : undefined
      if (ownView !== undefined && projects.length === 0) refuseOne("it cannot be read")
      const copy: PreviousView = {
        kind: COPY_KIND,
        schemaVersion: COPY_SCHEMA_VERSION,
        takenAt: new Date().toISOString(),
        target: aRequest.target,
        previous: aRequest.previous,
        projects,
        unread,
        ...(ownView === undefined ? {} : { ownView }),
      }
      await writeTextFileAtomic(pathOf(UNFINISHED_COPY_NAME), `${JSON.stringify(copy, null, 2)}\n`)
      try {
        return await takeAway(copy)
      } catch (error) {
        // Refused, hence unchanged: nothing to carry on and nothing to go back to.
        await rm(pathOf(UNFINISHED_COPY_NAME), { force: true })
        throw error
      }
    }),

    resume: () => alone(async () => takeAway(await requireCopy(UNFINISHED_COPY_NAME))),

    giveBack: () => alone(async () => {
      const copy = await requireCopy(UNFINISHED_COPY_NAME, FINISHED_COPY_NAME)
      // By id, then by the file's path: a project deleted and opened again, or imported, has the same path.
      const present = await projectStore.readOwnSections([])
      const idByPath = new Map(present.projects.map((aProject) => [projectIdentityKey(aProject.sourcePath), aProject.id]))
      const ids = new Set(present.projects.map((aProject) => aProject.id))
      let oneRefusal: unknown
      const refused = await countRefusals(copy.projects, async (aProject) => {
        const id = ids.has(aProject.id) ? aProject.id : idByPath.get(projectIdentityKey(aProject.sourcePath))
        // Gone, and it had no view of its own: nothing is lost, nothing to count.
        if (id === undefined && Object.keys(aProject.sections).length === 0) return
        const swap = projectStore.swapSections(id ?? aProject.id, { ...none(), ...aProject.sections })
        // The only one there is to give back to (UIP-D15): a busy file is a refusal, the copy stays for another try.
        await (copy.ownView === undefined || id === undefined ? swap : swap.catch((aError: unknown) => { oneRefusal = aError }))
      })
      if (oneRefusal !== undefined) refuseOne(oneRefusal)
      return { takenAt: copy.takenAt, skipped: refused }
    }),

    settle: (aOutcome, aTakenAt) => alone(async () => {
      const isUnfinished = (await readCopy(UNFINISHED_COPY_NAME))?.takenAt === aTakenAt
      if (aOutcome === "applied") {
        if (isUnfinished) await renameOverBusyTarget(pathOf(UNFINISHED_COPY_NAME), pathOf(FINISHED_COPY_NAME))
      } else if (isUnfinished) {
        // The copy of the application before this one stays: it is true again.
        await rm(pathOf(UNFINISHED_COPY_NAME), { force: true })
      } else if ((await readCopy(FINISHED_COPY_NAME))?.takenAt === aTakenAt) {
        await rm(pathOf(FINISHED_COPY_NAME), { force: true })
      }
    }),
  }
}
