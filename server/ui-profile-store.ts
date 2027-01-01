// ui-profiles UIP2.1 (UIP-D4, UIP-D9): view profiles on disk, `<user data>/ui-profiles/<name>.json`, and the default one,
// a file of the host that is only read.
//
// The file's name IS the profile's name: what stands inside is written along and not trusted on reading, so a file
// renamed or copied by hand shows under the name the person gave it. Two names that differ only in case are one name on
// every system — the folder travels between them. A file that cannot be understood stays in the list with its reason.
//
// The folder is under the user-data root, and that root is fenced in a sandbox where it is chosen (write-fence.ts) —
// the same as the project store.
import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"

import { appendToLog } from "../../HostKitCore/server/log-file"
import { parseUiProfileFile, serializeUiProfile } from "../ui/ui-profiles/profile-file"
import { diagnosticsLogPath } from "./diagnostics-dir"
import { localFolderNameProblem } from "./local-name-rule"
import { pathCaseKey } from "./path-platform"
import { writeTextFileAtomic } from "./project-store"
import type { UiProfile, UiProfileDefaultResponse, UiProfileListEntry, UiProfileListResponse } from "./protocol"

export const UI_PROFILES_DIR_NAME = "ui-profiles"
/** The copies of the previous view (ui-view-switch.ts) lie next to the profiles; their extension keeps them out of the list. */
export const UNFINISHED_COPY_NAME = "previous-view.unfinished"
export const FINISHED_COPY_NAME = "previous-view.finished"
const FILE_EXTENSION = ".json"
/** Room for the extension and the temp file's suffix within the system's limit, in any alphabet. */
const NAME_MAX_LENGTH = 100
const LOG_FILE_NAME = "ui-profiles.log"

export class UiProfileStoreError extends Error {
  constructor(readonly status: number, aMessage: string) {
    super(aMessage)
    this.name = "UiProfileStoreError"
  }
}

export interface UiProfileStoreOptions {
  /** Asked on every operation, as in the project store: a change of the setting needs no restart. */
  readonly resolveUserDataRoot: () => string
  /** The host's default profile, a full path; undefined — this host has none. */
  readonly defaultProfilePath?: string | undefined
}

export interface UiProfileStore {
  readonly list: () => Promise<UiProfileListResponse>
  readonly read: (aName: string) => Promise<UiProfile>
  readonly readDefault: () => Promise<UiProfileDefaultResponse>
  readonly save: (aProfile: UiProfile, aOverwrite: boolean) => Promise<UiProfile>
  readonly rename: (aName: string, aNewName: string) => Promise<UiProfile>
  readonly remove: (aName: string) => Promise<void>
}

const isMissing = (aError: unknown): boolean => (aError as { code?: unknown }).code === "ENOENT"
/** One name for two spellings; NFC, for macOS hands out decomposed letters. */
const nameKey = (aName: string): string => aName.normalize("NFC").toLowerCase()

/** The names of the profiles in `aDir`; no folder — none. */
const profileNames = async (aDir: string): Promise<string[]> => {
  try {
    const entries = await readdir(aDir, { withFileTypes: true })
    return entries
      .filter((aEntry) => aEntry.isFile() && aEntry.name.endsWith(FILE_EXTENSION))
      .map((aEntry) => aEntry.name.slice(0, -FILE_EXTENSION.length))
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

const requireName = (aName: string): string => {
  const name = aName.trim().normalize("NFC")
  const problem = name.length > NAME_MAX_LENGTH
    ? `the name is longer than ${NAME_MAX_LENGTH} characters`
    : name === "" ? localFolderNameProblem(name) : localFolderNameProblem(`${name}${FILE_EXTENSION}`)
  if (problem !== null) throw new UiProfileStoreError(400, `Invalid profile name: ${problem}`)
  return name
}

export const createUiProfileStore = (aOptions: UiProfileStoreOptions): UiProfileStore => {
  const dir = (): string => join(resolve(aOptions.resolveUserDataRoot()), UI_PROFILES_DIR_NAME)
  const pathOf = (aName: string): string => join(dir(), `${aName}${FILE_EXTENSION}`)

  /** The name on disk that is `aName` but for its case; null — there is none. */
  const findName = async (aName: string): Promise<string | null> => {
    const names = await profileNames(dir())
    return names.find((aOther) => nameKey(aOther) === nameKey(aName)) ?? null
  }
  const requireExisting = async (aName: string): Promise<string> => {
    const found = await findName(aName)
    if (found === null) throw new UiProfileStoreError(404, `No such profile: ${aName}`)
    return found
  }

  const readNamed = async (aName: string): Promise<UiProfile> => {
    const reading = parseUiProfileFile(await readFile(pathOf(aName), "utf8"))
    if (!reading.ok) throw new UiProfileStoreError(422, `Not a readable profile (${reading.reason}): ${pathOf(aName)}`)
    return { ...reading.profile, name: aName }
  }

  const describe = async (aName: string): Promise<UiProfileListEntry> => {
    try {
      const reading = parseUiProfileFile(await readFile(pathOf(aName), "utf8"))
      return reading.ok
        ? { name: aName, savedAt: reading.profile.savedAt, problem: null }
        : { name: aName, savedAt: null, problem: reading.reason }
    } catch {
      return { name: aName, savedAt: null, problem: "unreadable" }
    }
  }

  // The reason goes to the console and to a file: an installed program has no console to look at. Once per reason.
  let reportedProblem: string | null = null
  const readDefault = async (): Promise<UiProfileDefaultResponse> => {
    const path = aOptions.defaultProfilePath
    if (path === undefined) return { state: "none" }
    let problem: string
    try {
      const reading = parseUiProfileFile(await readFile(path, "utf8"))
      if (reading.ok) return { state: "ready", profile: reading.profile }
      problem = reading.reason
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
    }
    if (problem !== reportedProblem) {
      reportedProblem = problem
      const line = `the default view profile cannot be read: ${path}: ${problem}`
      console.error(`[ui-profiles] ${line}`)
      void appendToLog(diagnosticsLogPath(LOG_FILE_NAME), `${new Date().toISOString()} ${line}\n`)
    }
    return { state: "unreadable" }
  }

  // One change at a time: «is the name free» and the write that follows must not interleave with another's.
  let changes: Promise<unknown> = Promise.resolve()
  const changing = <T>(aJob: () => Promise<T>): Promise<T> => {
    const next = changes.then(aJob, aJob)
    changes = next.catch(() => undefined)
    return next
  }

  /** Put `aProfile` under its name; `aExisting` — the same profile's present name, which it replaces. */
  const put = async (aProfile: UiProfile, aExisting: string | null): Promise<UiProfile> => {
    // First the file moves, then it is rewritten: a failure in between leaves one whole profile, not two or none.
    if (aExisting !== null && aExisting !== aProfile.name) await rename(pathOf(aExisting), pathOf(aProfile.name))
    await writeTextFileAtomic(pathOf(aProfile.name), serializeUiProfile(aProfile))
    return aProfile
  }

  return {
    list: async () => {
      const names = (await profileNames(dir())).sort((a, b) => nameKey(a) < nameKey(b) ? -1 : 1)
      return { profiles: await Promise.all(names.map(describe)), default: (await readDefault()).state }
    },
    read: async (aName) => readNamed(await requireExisting(aName)),
    readDefault,
    save: (aProfile, aOverwrite) => changing(async () => {
      const name = requireName(aProfile.name)
      const existing = await findName(name)
      if (existing !== null && !aOverwrite) throw new UiProfileStoreError(409, `A profile with this name already exists: ${existing}`)
      return put({ ...aProfile, name }, existing)
    }),
    rename: (aName, aNewName) => changing(async () => {
      const newName = requireName(aNewName)
      const name = await requireExisting(aName)
      const other = await findName(newName)
      if (other !== null && other !== name) throw new UiProfileStoreError(409, `A profile with this name already exists: ${other}`)
      return put({ ...await readNamed(name), name: newName }, name)
    }),
    remove: (aName) => changing(async () => {
      await rm(pathOf(await requireExisting(aName)))
    }),
  }
}

/**
 * C17: the profiles move to another user-data root together with the projects, by the same rule as
 * `copyProjectsTree`: a name already taken there is left as it is, the old root is not touched.
 */
export const copyUiProfiles = async (aFromRoot: string, aToRoot: string): Promise<void> => {
  const fromDir = join(resolve(aFromRoot), UI_PROFILES_DIR_NAME)
  const toDir = join(resolve(aToRoot), UI_PROFILES_DIR_NAME)
  if (pathCaseKey(fromDir) === pathCaseKey(toDir)) return
  const names = await profileNames(fromDir)
  const copies = [UNFINISHED_COPY_NAME, FINISHED_COPY_NAME].filter((aName) => existsSync(join(fromDir, aName)) && !existsSync(join(toDir, aName)))
  if (names.length === 0 && copies.length === 0) return
  await mkdir(toDir, { recursive: true })
  for (const name of copies) await copyFile(join(fromDir, name), join(toDir, name))
  const taken = new Set((await profileNames(toDir)).map(nameKey))
  for (const name of names) {
    if (!taken.has(nameKey(name))) await copyFile(join(fromDir, `${name}${FILE_EXTENSION}`), join(toDir, `${name}${FILE_EXTENSION}`))
  }
}
